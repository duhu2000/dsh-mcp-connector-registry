import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const card = JSON.parse(readFileSync(new URL('../connectors/parallel-mcp.json', import.meta.url)));

test('Parallel requests only anonymous read-only tools', () => {
  assert.deepEqual(card.auth, { mode: 'none' });
  assert.equal(card.servers.length, 1);
  const [server] = card.servers;
  assert.equal(server.transport, 'streamable-http');
  assert.equal(server.oauthResource, undefined);
  assert.deepEqual(server.headers, { Accept: 'application/json, text/event-stream' });

  // The unfiltered endpoint also advertises send_feedback, which writes to Parallel.
  const url = new URL(server.url);
  assert.equal(url.origin + url.pathname, 'https://mcp.parallel.ai/mcp');
  assert.deepEqual([...url.searchParams.keys()], ['tools']);
  assert.deepEqual(url.searchParams.get('tools').split(',').sort(), [
    'find_verticals', 'image_search', 'search_vertical', 'web_decisions', 'web_fetch', 'web_search',
  ]);
  for (const prompt of card.prompts) {
    assert.equal(prompt.server, server.serverKey);
    assert.doesNotMatch(prompt.text, /web_research|send_feedback|advanced/);
  }
});
