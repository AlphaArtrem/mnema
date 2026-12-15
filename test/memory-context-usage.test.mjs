import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readContextUsage, readOpenCodeContextUsage } from '../lib/memory/context-usage.mjs';

const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const withDir = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'mnema-ctx-'));
  try { return await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};

test('claude sidechain usage is skipped by default and read with includeSidechain', async () => withDir(async (dir) => {
  const file = join(dir, 't.jsonl');
  writeFileSync(file, jsonl([
    { type: 'assistant', message: { usage: { input_tokens: 10, cache_read_input_tokens: 90 } } },
    { type: 'assistant', isSidechain: true, message: { usage: { input_tokens: 5, cache_creation_input_tokens: 5 } } },
  ]));
  assert.equal((await readContextUsage(file)).ctx, 100);
  const side = await readContextUsage(file, { includeSidechain: true });
  assert.equal(side.ctx, 10);
  assert.equal(side.app, 'claude');
}));

test('copilot usage_record gives latest context and compaction resets it', async () => withDir(async (dir) => {
  const file = join(dir, 'events.jsonl');
  const usage = (n) => ({ type: 'session.usage_record', data: { usage: { inputTokens: n, cacheReadTokens: 1 } } });
  writeFileSync(file, jsonl([usage(100), usage(250)]));
  assert.deepEqual(await readContextUsage(file), { ctx: 250, window: null, app: 'copilot', estimated: false });
  writeFileSync(file, jsonl([usage(250), { type: 'session.compaction_complete', data: { success: true, postCompactionTokens: 40 } }]));
  assert.equal((await readContextUsage(file)).ctx, 40);
}));

test('opencode session_v2 tokens are summed; failures return null', async (t) => withDir(async (dir) => {
  let DatabaseSync;
  try { ({ DatabaseSync } = await import('node:sqlite')); } catch { t.skip('node:sqlite unavailable'); return; }
  const dbPath = join(dir, 'opencode.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE session_v2 (id TEXT PRIMARY KEY, tokens_input INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER)');
  db.prepare('INSERT INTO session_v2 VALUES (?,?,?,?)').run('ses_1', 100, 200, 30);
  db.close();
  assert.deepEqual(await readOpenCodeContextUsage('ses_1', { dbPath }), { ctx: 330, window: null, app: 'opencode', estimated: false });
  assert.equal(await readOpenCodeContextUsage('missing', { dbPath }), null);
  assert.equal(await readOpenCodeContextUsage('ses_1', { dbPath: join(dir, 'nope.db') }), null);
}));
