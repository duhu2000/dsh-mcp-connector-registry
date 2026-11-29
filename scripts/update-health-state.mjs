#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { syncThresholdIssue } from './discovery/github-issue.mjs';

const STATUSES = ['pass', 'partial', 'fail'];
const PROBE_ERROR_KINDS = new Set([
  'timeout', 'dns', 'tls', 'connection-reset', 'connection-refused',
  'network', 'auth', 'rate-limit', 'protocol', 'http', 'schema', 'invalid',
]);
const INVALID_HEALTH_INPUT = 'Registry health report or previous state is missing or invalid.';
const idPattern = /^[a-z0-9][a-z0-9_-]*$/;

function publicConnectorIds(catalog) {
  if (!Array.isArray(catalog?.connectors)) return null;
  const ids = catalog.connectors.filter(connector => connector?.published !== false).map(connector => connector?.id);
  const unique = new Set(ids);
  return ids.length && unique.size === ids.length && ids.every(id => typeof id === 'string' && idPattern.test(id))
    ? unique : null;
}

function publicDiagnostics(result) {
  const checks = new Set();
  const httpStatuses = new Set();
  if (Array.isArray(result.errors) && result.errors.length) checks.add('probe-failed');
  for (const server of result.servers) {
    if (Number.isInteger(server.httpStatus) && server.httpStatus >= 100 && server.httpStatus <= 599) {
      httpStatuses.add(server.httpStatus);
    }
    if (server.error || server.errorKind || server.mcp === false) {
      checks.add(PROBE_ERROR_KINDS.has(server.errorKind) ? server.errorKind : 'mcp-check-failed');
    }
    if (server.oauth === 'fail') checks.add('oauth-check-failed');
  }
  if (result.icon?.ok === false) {
    checks.add(PROBE_ERROR_KINDS.has(result.icon.errorKind) ? result.icon.errorKind : 'icon-check-failed');
  }
  if (result.status === 'fail' && !checks.size) checks.add('probe-failed');
  return { checks: [...checks].sort(), httpStatuses: [...httpStatuses].sort((a, b) => a - b) };
}

function publicProbeReport(report, allowedIds) {
  if (!allowedIds || report?.mode !== 'probe' || !Number.isSafeInteger(report.checkedAt)
      || !Number.isFinite(new Date(report.checkedAt).getTime())
      || !Array.isArray(report.results) || report.results.length !== allowedIds.size) return null;
  const seen = new Set();
  const results = [];
  for (const result of report.results) {
    if (!allowedIds.has(result?.id) || seen.has(result.id) || !STATUSES.includes(result.status)
        || !Array.isArray(result.servers) || result.servers.some(server => !server || typeof server !== 'object' || Array.isArray(server))) return null;
    seen.add(result.id);
    results.push({ id: result.id, status: result.status, ...publicDiagnostics(result) });
  }
  const ok = results.every(result => result.status !== 'fail');
  return report.ok === ok ? { ok, mode: 'probe', checkedAt: report.checkedAt, results } : null;
}

function summarizeHealthState(connectors) {
  const values = Object.values(connectors);
  return {
    connectorCount: values.length,
    pass: values.filter(item => item.status === 'pass').length,
    partial: values.filter(item => item.status === 'partial').length,
    fail: values.filter(item => item.status === 'fail').length,
    investigationCount: values.filter(item => item.investigationRequired).length,
    manualDelistReviewCount: values.filter(item => item.manualDelistReviewRequired).length,
  };
}

function isHealthTimestamp(value) {
  if (typeof value !== 'string') return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function publicHealthState(state, allowedIds = null) {
  if (state?.schemaVersion !== 1 || !isHealthTimestamp(state.checkedAt)
      || !state.connectors || typeof state.connectors !== 'object' || Array.isArray(state.connectors)) return null;
  const entries = Object.entries(state.connectors);
  if (!entries.length || (allowedIds && entries.length !== allowedIds.size)) return null;
  const connectors = {};
  for (const [id, item] of entries) {
    if (!idPattern.test(id) || (allowedIds && !allowedIds.has(id)) || !STATUSES.includes(item?.status)
        || !Number.isSafeInteger(item.consecutiveFailures) || item.lastCheckedAt !== state.checkedAt
        || (item.status === 'fail' ? item.consecutiveFailures < 1 : item.consecutiveFailures !== 0)) return null;
    const { status, consecutiveFailures } = item;
    const investigationRequired = consecutiveFailures >= 2;
    const manualDelistReviewRequired = consecutiveFailures >= 3;
    if (item.investigationRequired !== investigationRequired || item.manualDelistReviewRequired !== manualDelistReviewRequired) return null;
    connectors[id] = { status, consecutiveFailures, lastCheckedAt: state.checkedAt, investigationRequired, manualDelistReviewRequired };
  }
  const summary = summarizeHealthState(connectors);
  if (!Object.entries(summary).every(([key, count]) => state.summary?.[key] === count)) return null;
  return { schemaVersion: 1, checkedAt: state.checkedAt, summary, connectors };
}

export async function reconcileHealthIssue({ github, owner, repo, state, catalog }) {
  const allowedIds = publicConnectorIds(catalog);
  const safe = allowedIds && publicHealthState(state, allowedIds);
  if (!safe) return null;
  return syncThresholdIssue({
    github, owner, repo,
    title: '[Health] Registry connectors need investigation',
    marker: '<!-- dsh-registry-health-threshold -->',
    issueAuthor: 'github-actions[bot]',
    body: renderHealthIssue(safe),
    active: safe.summary.investigationCount > 0,
  });
}


export function updateHealthState(report, previous = {}, { checkedAt } = {}) {
  if (!Array.isArray(report?.results)) throw new Error('Probe report must contain a results array');
  const timestamp = checkedAt ?? new Date(report.checkedAt ?? Date.now()).toISOString();
  const prior = previous.connectors ?? {};
  const connectors = {};
  for (const result of [...report.results].sort((a, b) => String(a.id).localeCompare(String(b.id)))) {
    if (!result?.id || !STATUSES.includes(result.status)) throw new Error('Probe result requires id and pass/partial/fail status');
    const priorFailures = Object.hasOwn(prior, result.id) ? Number(prior[result.id]?.consecutiveFailures ?? 0) : 0;
    const consecutiveFailures = result.status === 'fail' ? priorFailures + 1 : 0;
    connectors[result.id] = {
      status: result.status,
      consecutiveFailures,
      lastCheckedAt: timestamp,
      investigationRequired: consecutiveFailures >= 2,
      manualDelistReviewRequired: consecutiveFailures >= 3,
    };
  }
  return {
    schemaVersion: 1,
    checkedAt: timestamp,
    summary: summarizeHealthState(connectors),
    connectors,
  };
}
export function renderHealthIssue(state) {
  const flagged = Object.entries(state.connectors)
    .filter(([, item]) => item.investigationRequired)
    .sort((a, b) => b[1].consecutiveFailures - a[1].consecutiveFailures || a[0].localeCompare(b[0]));
  const lines = [
    '# Registry health investigation',
    '',
    `Checked: ${state.checkedAt}`,
    '',
    `Pass ${state.summary.pass}; partial ${state.summary.partial}; fail ${state.summary.fail}; investigation ${state.summary.investigationCount}; manual delist review ${state.summary.manualDelistReviewCount}.`,
    '',
    '> One failure never triggers an issue or delisting. Two consecutive failures require investigation. Three consecutive failures require manual delist review only; automation never removes a connector.',
    '',
  ];
  if (flagged.length === 0) lines.push('No connector currently meets the investigation threshold.', '');
  else {
    lines.push('| Connector | Status | Consecutive failures | Required action |', '|---|---|---:|---|');
    for (const [id, item] of flagged) {
      lines.push(`| \`${id}\` | ${item.status} | ${item.consecutiveFailures} | ${item.manualDelistReviewRequired ? 'Manual delist review' : 'Investigate'} |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

function parseArgs(argv) {
  const options = { catalog: 'catalog.json', report: 'probe-report.json', output: 'health-state.json', issueBody: 'health-issue.md' };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--catalog') options.catalog = argv[++index];
    else if (argv[index] === '--report') options.report = argv[++index];
    else if (argv[index] === '--previous') options.previous = argv[++index];
    else if (argv[index] === '--public-report') options.publicReport = argv[++index];
    else if (argv[index] === '--output') options.output = argv[++index];
    else if (argv[index] === '--issue-body') options.issueBody = argv[++index];
    else throw new Error(`Unknown argument: ${argv[index]}`);
  }
  return options;
}

async function readJson(path) {
  return JSON.parse(await readFile(resolve(path), 'utf8'));
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const allowedIds = publicConnectorIds(await readJson(options.catalog));
  const report = publicProbeReport(await readJson(options.report), allowedIds);
  if (!report) throw new Error(INVALID_HEALTH_INPUT);
  let previous = {};
  if (options.previous) {
    const savedState = await readJson(options.previous).catch(error => {
      if (error?.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (savedState !== undefined) {
      previous = publicHealthState(savedState);
      if (!previous) throw new Error(INVALID_HEALTH_INPUT);
    }
  }
  const state = publicHealthState(updateHealthState(report, previous), allowedIds);
  if (!state) throw new Error(INVALID_HEALTH_INPUT);
  const outputs = [
    writeFile(resolve(options.output), `${JSON.stringify(state, null, 2)}\n`),
    writeFile(resolve(options.issueBody), renderHealthIssue(state)),
  ];
  if (options.publicReport) {
    outputs.push(writeFile(resolve(options.publicReport), `${JSON.stringify(report, null, 2)}\n`));
  }
  await Promise.all(outputs);
  console.log(`health trend: ${state.summary.fail} fail / ${state.summary.investigationCount} investigate / ${state.summary.manualDelistReviewCount} manual delist review`);
  const checks = [...new Set(report.results.flatMap(result => result.checks))].sort();
  if (checks.length) console.log(`health checks: ${checks.join(', ')}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => {
    console.error(INVALID_HEALTH_INPUT);
    process.exitCode = 1;
  });
}
