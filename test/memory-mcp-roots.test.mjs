import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRootTracker } from '../lib/memory/mcp-server.mjs';

// A tool call that checks settled() while the roots answer is still being
// applied (picking a root reads the disk) must wait for it, not run with the
// old root. This was a CI flake in the root-origin MCP test.
test('settled() waits until the roots/list answer has been applied', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mnema-roots-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const client = join(dir, 'client');
  await mkdir(join(client, '.mnema'), { recursive: true });
  const sent = [];
  const tracker = createRootTracker({ root: join(dir, 'cwd'), origin: 'cwd', explicit: false }, (message) => sent.push(message));
  await tracker.observe({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { capabilities: { roots: {} } } });
  await tracker.observe({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const request = sent.find((message) => message.method === 'roots/list');
  assert.ok(request, 'asked the client for its roots');

  const applying = tracker.observe({ jsonrpc: '2.0', id: request.id, result: { roots: [{ uri: pathToFileURL(client).href }] } });
  await tracker.settled();
  assert.equal(tracker.getRoot(), client);
  assert.equal(tracker.getOrigin(), 'client');
  await applying;
});
