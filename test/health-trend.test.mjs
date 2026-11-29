import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { syncThresholdIssue } from '../scripts/discovery/github-issue.mjs';
import { reconcileHealthIssue, renderHealthIssue, updateHealthState } from '../scripts/update-health-state.mjs';

const CHECKED_AT = '2026-08-30T00:00:00.000Z';

function report(status) {
  return { checkedAt: Date.parse(CHECKED_AT), results: [{ id: 'example', status }] };
}

test('health trend opens investigation at two failures and only flags manual review at three', () => {
  const first = updateHealthState(report('fail'), {}, { checkedAt: CHECKED_AT });
  assert.equal(first.connectors.example.consecutiveFailures, 1);
  assert.equal(first.summary.investigationCount, 0);

  const second = updateHealthState(report('fail'), first, { checkedAt: CHECKED_AT });
  assert.equal(second.connectors.example.consecutiveFailures, 2);
  assert.equal(second.summary.investigationCount, 1);
  assert.equal(second.summary.manualDelistReviewCount, 0);

  const third = updateHealthState(report('fail'), second, { checkedAt: CHECKED_AT });
  assert.equal(third.connectors.example.consecutiveFailures, 3);
  assert.equal(third.summary.manualDelistReviewCount, 1);
  assert.match(renderHealthIssue(third), /automation never removes a connector/);

  const recovered = updateHealthState(report('partial'), third, { checkedAt: CHECKED_AT });
  assert.equal(recovered.connectors.example.consecutiveFailures, 0);
  assert.equal(recovered.summary.investigationCount, 0);
});
function fakeGithub(existing = []) {
  const calls = { create: [], update: [], list: 0 };
  return {
    calls,
    paginate: async () => { calls.list += 1; return existing; },
    rest: {
      issues: {
        listForRepo: async () => ({ data: existing }),
        create: async (args) => { calls.create.push(args); return { data: { number: 9 } }; },
        update: async (args) => { calls.update.push(args); return { data: { number: args.issue_number } }; },
      },
    },
  };
}

test('health issue is absent after one failure, created at threshold, and closed on recovery', async () => {
  const marker = '<!-- health-threshold -->';
  const absentGithub = fakeGithub();
  const absent = await syncThresholdIssue({ github: absentGithub, owner: 'o', repo: 'r', title: 'Health', marker, body: 'one failure', active: false });
  assert.equal(absent.action, 'absent');
  assert.equal(absentGithub.calls.create.length, 0);

  const activeGithub = fakeGithub();
  const active = await syncThresholdIssue({ github: activeGithub, owner: 'o', repo: 'r', title: 'Health', marker, body: 'two failures', active: true });
  assert.equal(active.action, 'created');

  const recoveryGithub = fakeGithub([{ number: 9, title: 'Health', body: `${marker}\nold`, state: 'open' }]);
  const closed = await syncThresholdIssue({ github: recoveryGithub, owner: 'o', repo: 'r', title: 'Health', marker, body: 'recovered', active: false });
  assert.equal(closed.action, 'closed');
  assert.equal(recoveryGithub.calls.update[0].state, 'closed');
});

test('health workflow persists state and cannot automatically delist', async () => {
  const workflow = await readFile(new URL('../.github/workflows/health.yml', import.meta.url), 'utf8');
  assert.match(workflow, /actions: read/);
  assert.match(workflow, /issues: write/);
  assert.match(workflow, /unzip -p .* health-state\.json > /);
  assert.match(workflow, /registry-health-raw\.json" >\/dev\/null 2>&1/);
  assert.match(workflow, /update-health-state\.mjs/);
  assert.match(workflow, /reconcileHealthIssue/);
  assert.match(workflow, /continue-on-error: true/);
  assert.equal(workflow.match(/if: steps\.report\.outcome == 'success'/g)?.length, 2);
  const artifact = workflow.split('name: registry-probe-report')[1].split('Synchronize the threshold')[0];
  assert.match(artifact, /registry-health-public\/probe-report\.json/);
  assert.match(artifact, /registry-health-public\/health-state\.json/);
  assert.match(artifact, /registry-health-public\/health-issue\.md/);
  assert.doesNotMatch(artifact, /registry-health-raw/);
  assert.doesNotMatch(workflow, /git push|rm .*connectors|connectors\//);
});

const CATALOG = { connectors: [{ id: 'example', published: true }] };
const MARKER = '<!-- dsh-registry-health-threshold -->';
const TITLE = '[Health] Registry connectors need investigation';
const BOT = { number: 9, title: TITLE, body: MARKER, state: 'open', user: { login: 'github-actions[bot]' } };
const UNSAFE = 'synthetic raw note with https://fixture.invalid/private?signature=FAKE';

function rawReport(result) {
  return {
    mode: 'probe', ok: result.status !== 'fail', checkedAt: Date.parse(CHECKED_AT),
    results: [{ id: 'example', servers: [], ...result }],
  };
}

async function healthFixture(t, { raw, saved, catalog = CATALOG } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'registry-health-fixture-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'catalog.json'), JSON.stringify(catalog));
  if (raw !== undefined) await writeFile(join(root, 'raw.json'), typeof raw === 'string' ? raw : JSON.stringify(raw));
  if (saved !== undefined) await writeFile(join(root, 'previous.json'), typeof saved === 'string' ? saved : JSON.stringify(saved));
  const output = spawnSync(process.execPath, [
    fileURLToPath(new URL('../scripts/update-health-state.mjs', import.meta.url)),
    '--catalog', 'catalog.json', '--report', 'raw.json', '--previous', 'previous.json',
    '--public-report', 'public-report.json', '--output', 'health-state.json', '--issue-body', 'health-issue.md',
  ], { cwd: root, encoding: 'utf8' });
  assert.ifError(output.error);
  const publicFiles = ['public-report.json', 'health-state.json', 'health-issue.md'];
  return { output, publicFiles, root };
}

test('the health CLI emits fixed categories and only selected artifact fields', async (t) => {
  const first = updateHealthState(report('fail'));
  first.unexpected = UNSAFE;
  first.connectors.example.debug = UNSAFE;
  const raw = rawReport({
    status: 'fail',
    errors: [UNSAFE],
    icon: { ok: false, errorKind: 'dns', error: UNSAFE, url: UNSAFE },
    servers: [
      {
        httpStatus: 403, oauth: 'fail', oauthError: UNSAFE, errorKind: 'timeout', error: UNSAFE,
        tools: [{ internalNote: UNSAFE }], oauthMetadata: { tokenEndpoint: UNSAFE }, url: UNSAFE,
      },
      { httpStatus: 900, mcp: false, errorKind: UNSAFE, error: UNSAFE },
    ],
  });
  const { output, publicFiles, root } = await healthFixture(t, { raw, saved: first });
  assert.equal(output.status, 0, output.stderr);
  assert.equal(output.stderr, '');
  assert.match(output.stdout, /dns, mcp-check-failed, oauth-check-failed, probe-failed, timeout/);
  const [reportJson, stateJson, issue] = await Promise.all(publicFiles.map(path => readFile(join(root, path), 'utf8')));
  assert.doesNotMatch(output.stdout + reportJson + stateJson + issue, /fixture\.invalid|synthetic raw note|signature|oauthMetadata|internalNote/);
  assert.deepEqual(JSON.parse(reportJson).results, [{
    id: 'example', status: 'fail', checks: ['dns', 'mcp-check-failed', 'oauth-check-failed', 'probe-failed', 'timeout'],
    httpStatuses: [403],
  }]);
  assert.equal(JSON.parse(stateJson).connectors.example.consecutiveFailures, 2);
  assert.match(issue, /example.*\| 2 \| Investigate/);
});

test('unusable probe reports and previous states leave all public files unwritten', async (t) => {
  const fixture = rawReport({ status: 'pass' });
  const scenarios = [
    {},
    { raw: `{"error":"${UNSAFE}"` },
    { raw: { ...fixture, results: [] } },
    { raw: { ...fixture, results: [{ ...fixture.results[0], id: 'unknown' }] } },
    { raw: { ...fixture, checkedAt: UNSAFE } },
    { raw: { ...fixture, ok: false } },
    { raw: fixture, saved: `{"error":"${UNSAFE}"` },
    { raw: fixture, saved: { ...updateHealthState(report('fail')), summary: { fail: 1 } } },
    { raw: fixture, catalog: { connectors: [{ id: 'example', published: false }] } },
  ];
  for (const scenario of scenarios) {
    const { output, publicFiles, root } = await healthFixture(t, scenario);
    assert.equal(output.status, 1);
    assert.equal(output.stdout, '');
    assert.equal(output.stderr.trim(), 'Registry health report or previous state is missing or invalid.');
    for (const path of publicFiles) await assert.rejects(readFile(join(root, path)), { code: 'ENOENT' });
  }
});

test('reconciles the original bot issue for the first failure, threshold, update and both recoveries', async () => {
  const first = updateHealthState(report('fail'));
  const second = updateHealthState(report('fail'), first);
  const third = updateHealthState(report('fail'), second);
  const unrelated = [
    { ...BOT, number: 20, user: { login: 'other-user' } },
    { ...BOT, number: 21, pull_request: {} },
  ];
  const run = (state, issues) => {
    const github = fakeGithub(issues);
    return reconcileHealthIssue({ github, owner: 'o', repo: 'r', catalog: CATALOG, state }).then(result => [result, github.calls]);
  };
  const [absent, absentCalls] = await run(first, unrelated);
  assert.equal(absent.action, 'absent');
  assert.equal(absentCalls.update.length + absentCalls.create.length, 0);
  const [created, createCalls] = await run(second, unrelated);
  assert.equal(created.action, 'created');
  assert.match(createCalls.create[0].body, /example.*\| 2 \| Investigate/);
  const [updated, updateCalls] = await run(third, [...unrelated, BOT]);
  assert.equal(updated.action, 'updated');
  assert.equal(updateCalls.update[0].issue_number, 9);
  assert.match(updateCalls.update[0].body, /example.*\| 3 \| Manual delist review/);
  for (const status of ['pass', 'partial']) {
    const [closed, closeCalls] = await run(updateHealthState(report(status), third), [...unrelated, BOT]);
    assert.equal(closed.action, 'closed');
    assert.equal(closeCalls.update[0].issue_number, 9);
    assert.equal(closeCalls.update[0].state, 'closed');
    assert.match(closeCalls.update[0].body, /No connector currently meets the investigation threshold/);
  }
});

test('validates the generated state and recomputes the body before any Issue write', async () => {
  const good = updateHealthState(report('fail'), updateHealthState(report('fail')));
  const github = fakeGithub([BOT]);
  const cases = [
    undefined, {}, { ...good, checkedAt: UNSAFE },
    { ...good, connectors: {} },
    { ...good, connectors: { other: good.connectors.example } },
    { ...good, summary: { ...good.summary, investigationCount: 0 } },
    { ...good, connectors: { example: { ...good.connectors.example, investigationRequired: false } } },
    { ...good, connectors: { example: { ...good.connectors.example, consecutiveFailures: '2' } } },
  ];
  for (const state of cases) {
    const result = await reconcileHealthIssue({ github, owner: 'o', repo: 'r', catalog: CATALOG, state });
    assert.equal(result, null);
  }
  assert.deepEqual(github.calls, { create: [], update: [], list: 0 });

  const result = await reconcileHealthIssue({
    github, owner: 'o', repo: 'r', catalog: CATALOG, state: { ...good, body: UNSAFE },
  });
  assert.equal(result.action, 'updated');
  assert.doesNotMatch(github.calls.update[0].body, /fixture\.invalid|synthetic raw note/);
});
