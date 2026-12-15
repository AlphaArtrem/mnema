// SEP-1865 resources, _meta pass-through, registerOverlay, and the mnema_boot
// self-heal root-source gate. Uses mkdtemp roots only.
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMcpHandler, JSON_RPC_ERRORS } from '../lib/memory/mcp-protocol.mjs';
import { callMemoryTool, findTool } from '../lib/memory/mcp-tools.mjs';
import { memoryPaths } from '../lib/memory/store.mjs';
import { SSOT_MIGRATION_FILENAME } from '../lib/memory/ssot-migration.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const UI_URI = 'ui://aw/panel';
const uiResource = () => ({
  uri: UI_URI,
  name: 'panel',
  title: 'Panel',
  mimeType: 'text/html;profile=mcp-app',
  _meta: { ui: { csp: {} } },
  read: async () => '<p>hi</p>',
});
const echoTool = () => ({
  name: 'aw_echo',
  title: 'Echo',
  description: 'Echoes text.',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
  _meta: { ui: { resourceUri: UI_URI } },
  handler: async (_root, args) => ({ content: [{ type: 'text', text: args.text }] }),
});
const rpc = (handler, method, params, id = 1) => handler({ jsonrpc: '2.0', id, method, params });

test('no resources capability until a resource is registered', async () => {
  const handler = createMcpHandler({ root: '/nonexistent' });
  assert.equal((await rpc(handler, 'initialize', {})).result.capabilities.resources, undefined);
  handler.registerOverlay({ resources: [uiResource()] });
  assert.deepEqual((await rpc(handler, 'initialize', {})).result.capabilities.resources, { listChanged: false });
});

test('resources/list and resources/read serve overlay resources with _meta', async () => {
  const handler = createMcpHandler({ root: '/nonexistent' });
  handler.registerOverlay({ resources: [uiResource()] });
  const listed = (await rpc(handler, 'resources/list')).result.resources;
  assert.deepEqual(listed, [{ uri: UI_URI, name: 'panel', title: 'Panel', mimeType: 'text/html;profile=mcp-app', _meta: { ui: { csp: {} } } }]);
  assert.equal('read' in listed[0], false);
  const read = (await rpc(handler, 'resources/read', { uri: UI_URI, _meta: { progressToken: 1 } })).result;
  assert.deepEqual(read.contents, [{ uri: UI_URI, mimeType: 'text/html;profile=mcp-app', text: '<p>hi</p>', _meta: { ui: { csp: {} } } }]);
});

test('resources/list is empty by default', async () => {
  const handler = createMcpHandler({ root: '/nonexistent' });
  assert.deepEqual((await rpc(handler, 'resources/list')).result, { resources: [] });
});

test('unknown uri is -32002 and does not echo the uri; bad params are -32602', async () => {
  const handler = createMcpHandler({ root: '/nonexistent' });
  const missing = await rpc(handler, 'resources/read', { uri: 'ui://secret/<script>' });
  assert.equal(missing.error.code, JSON_RPC_ERRORS.resourceNotFound);
  assert.equal(missing.error.code, -32002);
  assert.ok(!JSON.stringify(missing).includes('secret'));
  assert.equal((await rpc(handler, 'resources/read', {})).error.code, JSON_RPC_ERRORS.invalidParams);
});

test('a failing resource reader gives a safe internal error', async () => {
  const handler = createMcpHandler({ root: '/nonexistent' });
  handler.registerOverlay({ resources: [{ ...uiResource(), read: async () => { throw new Error('/private/path boom'); } }] });
  const response = await rpc(handler, 'resources/read', { uri: UI_URI });
  assert.equal(response.error.code, JSON_RPC_ERRORS.internalError);
  assert.ok(!JSON.stringify(response).includes('/private/path'));
});

test('overlay tools list with _meta, validate arguments, and pass _meta on results', async () => {
  const handler = createMcpHandler({ root: '/nonexistent' });
  handler.registerOverlay({ tools: [echoTool()] });
  const listed = (await rpc(handler, 'tools/list')).result.tools;
  const echo = listed.find((tool) => tool.name === 'aw_echo');
  assert.deepEqual(echo._meta, { ui: { resourceUri: UI_URI } });
  assert.equal('handler' in echo, false);
  assert.equal(listed.find((tool) => tool.name === 'mnema_boot')._meta, undefined);

  const ok = (await rpc(handler, 'tools/call', { name: 'aw_echo', arguments: { text: 'yo' }, _meta: { x: 1 } })).result;
  assert.equal(ok.content[0].text, 'yo');
  assert.deepEqual(ok._meta, { ui: { resourceUri: UI_URI } });

  const bad = (await rpc(handler, 'tools/call', { name: 'aw_echo', arguments: { text: 1, extra: true } })).result;
  assert.equal(bad.isError, true);
  assert.ok(bad.structuredContent.diagnostics.length >= 2);
});

test('registration clashes throw and change nothing', () => {
  const handler = createMcpHandler({ root: '/nonexistent' });
  assert.throws(() => handler.registerOverlay({ tools: [{ ...echoTool(), name: 'mnema_boot' }] }), /clashes/);
  handler.registerOverlay({ tools: [echoTool()], resources: [uiResource()] });
  assert.throws(() => handler.registerOverlay({ tools: [echoTool()] }), /clashes/);
  assert.throws(() => handler.registerOverlay({ tools: [{ ...echoTool(), name: 'fresh' }], resources: [uiResource()] }), /clashes/);
  assert.throws(() => handler.registerOverlay({ tools: [{ name: 'nohandler', inputSchema: { type: 'object' } }] }), /handler/);
  assert.throws(() => handler.registerOverlay({ resources: [{ uri: 'ui://x', name: 'x', mimeType: 'text/plain' }] }), /read\(\) or text/);
});

test('mnema_boot self-heal runs only for an operator-chosen root', async (t) => {
  const env = { ...process.env, MNEMA_AUTO_INIT_ALLOW_TMP: '1', MNEMA_DISCOVERY: 'off' };
  const stamped = async (rootOrigin) => {
    const root = await mkdtemp(join(tmpdir(), 'mnema-gate-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    execFileSync('git', ['init', '-q'], { cwd: root });
    const result = await callMemoryTool(root, findTool('mnema_boot'), { task: 'x' }, { env, rootOrigin });
    assert.ok(!result.isError, JSON.stringify(result));
    return access(join(memoryPaths(root).cache, SSOT_MIGRATION_FILENAME)).then(() => true, () => false);
  };
  assert.equal(await stamped('client'), false);
  assert.equal(await stamped('cwd'), false);
  assert.equal(await stamped('flag'), true);
  assert.equal(await stamped('env'), true);
});

test('the handler fails closed: no rootOrigin option means the root is untrusted', async (t) => {
  const env = { ...process.env, MNEMA_AUTO_INIT_ALLOW_TMP: '1', MNEMA_DISCOVERY: 'off' };
  const root = await mkdtemp(join(tmpdir(), 'mnema-gate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  const saved = { ...process.env };
  Object.assign(process.env, env);
  t.after(() => { for (const key of Object.keys(env)) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; } });
  const handler = createMcpHandler({ root });
  const response = await rpc(handler, 'tools/call', { name: 'mnema_boot', arguments: { task: 'x' } });
  assert.ok(!response.result.isError, JSON.stringify(response));
  const stamp = await access(join(memoryPaths(root).cache, SSOT_MIGRATION_FILENAME)).then(() => true, () => false);
  assert.equal(stamp, false);
});

test('headless reviewer refuses overlay tools unless they declare readOnlyHint: true', async () => {
  const env = { ...process.env, MNEMA_HEADLESS_REVIEWER: '1' };
  const undeclared = echoTool();
  const readOnly = { ...echoTool(), name: 'aw_read', annotations: { readOnlyHint: true } };
  const refused = await callMemoryTool('/nonexistent', undeclared, { text: 'a' }, { env });
  assert.equal(refused.isError, true);
  assert.equal(refused.structuredContent.diagnostics[0].code, 'review.headless_refused');
  const allowed = await callMemoryTool('/nonexistent', readOnly, { text: 'a' }, { env });
  assert.equal(allowed.isError, undefined);
  assert.equal(allowed.content[0].text, 'a');
  // Without the headless marker the undeclared tool still runs.
  assert.equal((await callMemoryTool('/nonexistent', undeclared, { text: 'a' }, { env: process.env })).isError, undefined);
});
