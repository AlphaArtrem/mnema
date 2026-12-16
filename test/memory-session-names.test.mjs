import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { renameAppSession } from '../lib/memory/session-names.mjs';

const SID = 'abcd1234-ef56-7890-abcd-ef1234567890';

async function makeHome(t) {
  const home = await mkdtemp(join(tmpdir(), 'session-names-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

// ---- copilot
async function copilotFile(home, name, userNamed) {
  const dir = join(home, '.copilot', 'session-state', SID);
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'workspace.yaml');
  await writeFile(file, `id: ${SID}\nname: ${name}\nuser_named: ${userNamed}\ncwd: /x/y\nsummary_count: 3\n`);
  return file;
}

test('copilot: auto-name is renamed, other lines kept, then unchanged', async (t) => {
  const home = await makeHome(t);
  const file = await copilotFile(home, 'Auto thing', false);
  assert.deepEqual(await renameAppSession({ app: 'copilot', sessionId: SID, title: 'Shared: thread', home }), { ok: true, reason: 'renamed' });
  assert.equal(await readFile(file, 'utf8'), `id: ${SID}\nname: "Shared: thread"\nuser_named: true\ncwd: /x/y\nsummary_count: 3\n`);
  assert.deepEqual(await renameAppSession({ app: 'copilot', sessionId: SID, title: 'Shared: thread', home }), { ok: true, reason: 'unchanged' });
});

test('copilot: user-named is untouched byte-for-byte', async (t) => {
  const home = await makeHome(t);
  const file = await copilotFile(home, 'Mine', true);
  const before = await readFile(file, 'utf8');
  assert.deepEqual(await renameAppSession({ app: 'copilot', sessionId: SID, title: 'Other', home }), { ok: false, reason: 'user-named' });
  assert.equal(await readFile(file, 'utf8'), before);
});

test('copilot: missing session is not-found', async (t) => {
  const home = await makeHome(t);
  assert.deepEqual(await renameAppSession({ app: 'copilot', sessionId: SID, title: 'T', home }), { ok: false, reason: 'not-found' });
});

// ---- codex
const indexPath = (home) => join(home, '.codex', 'session_index.jsonl');
async function codexIndex(home, lines) {
  await mkdir(join(home, '.codex'), { recursive: true });
  await writeFile(indexPath(home), lines.map((l) => `${JSON.stringify(l)}\n`).join(''));
}

test('codex: no line for the id appends a rename, then unchanged', async (t) => {
  const home = await makeHome(t);
  await codexIndex(home, [{ id: 'other-session-id', thread_name: 'Other', updated_at: '2026-01-01T00:00:00.000000Z' }]);
  assert.deepEqual(await renameAppSession({ app: 'codex', sessionId: SID, title: 'Thread name', home }), { ok: true, reason: 'renamed' });
  const lines = (await readFile(indexPath(home), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[1].id, SID);
  assert.equal(lines[1].thread_name, 'Thread name');
  assert.match(lines[1].updated_at, /^\d{4}-\d\d-\d\dT[\d:]+\.\d{6}Z$/);
  assert.deepEqual(await renameAppSession({ app: 'codex', sessionId: SID, title: 'Thread name', home }), { ok: true, reason: 'unchanged' });
});

test('codex: existing different name is user-named and the file is untouched', async (t) => {
  const home = await makeHome(t);
  await codexIndex(home, [{ id: SID, thread_name: 'Mine', updated_at: '2026-01-01T00:00:00.000000Z' }]);
  const before = await readFile(indexPath(home), 'utf8');
  assert.deepEqual(await renameAppSession({ app: 'codex', sessionId: SID, title: 'Other', home }), { ok: false, reason: 'user-named' });
  assert.equal(await readFile(indexPath(home), 'utf8'), before);
});

test('codex: missing index file still renames (no line means auto-name)', async (t) => {
  const home = await makeHome(t);
  await mkdir(join(home, '.codex'), { recursive: true });
  assert.deepEqual(await renameAppSession({ app: 'codex', sessionId: SID, title: 'T', home }), { ok: true, reason: 'renamed' });
});

// ---- cursor
function cursorDb(home, name, { blob = false } = {}) {
  const dir = join(home, '.cursor', 'chats', 'hash123', SID);
  return mkdir(dir, { recursive: true }).then(() => {
    const path = join(dir, 'store.db');
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value)');
    const hex = Buffer.from(JSON.stringify({ agentId: SID, name, mode: 'default' }), 'utf8').toString('hex');
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('0', blob ? Buffer.from(hex) : hex);
    db.close();
    return path;
  });
}

function readCursor(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('0');
    const hex = typeof row.value === 'string' ? row.value : Buffer.from(row.value).toString('utf8');
    return { type: typeof row.value, meta: JSON.parse(Buffer.from(hex, 'hex').toString('utf8')) };
  } finally {
    db.close();
  }
}

test('cursor: New Agent is renamed, other fields kept, then unchanged', async (t) => {
  const home = await makeHome(t);
  const path = await cursorDb(home, 'New Agent');
  assert.deepEqual(await renameAppSession({ app: 'cursor', sessionId: SID, title: 'Thread', home }), { ok: true, reason: 'renamed' });
  const { type, meta } = readCursor(path);
  assert.equal(type, 'string');
  assert.deepEqual(meta, { agentId: SID, name: 'Thread', mode: 'default' });
  assert.deepEqual(await renameAppSession({ app: 'cursor', sessionId: SID, title: 'Thread', home }), { ok: true, reason: 'unchanged' });
});

test('cursor: a blob value stays a blob', async (t) => {
  const home = await makeHome(t);
  const path = await cursorDb(home, 'New Agent', { blob: true });
  assert.equal((await renameAppSession({ app: 'cursor', sessionId: SID, title: 'Thread', home })).reason, 'renamed');
  const { type, meta } = readCursor(path);
  assert.equal(type, 'object');
  assert.equal(meta.name, 'Thread');
});

test('cursor: user-named leaves the value untouched', async (t) => {
  const home = await makeHome(t);
  const path = await cursorDb(home, 'My chat');
  assert.deepEqual(await renameAppSession({ app: 'cursor', sessionId: SID, title: 'Other', home }), { ok: false, reason: 'user-named' });
  assert.equal(readCursor(path).meta.name, 'My chat');
});

test('cursor: missing session is not-found', async (t) => {
  const home = await makeHome(t);
  assert.deepEqual(await renameAppSession({ app: 'cursor', sessionId: SID, title: 'T', home }), { ok: false, reason: 'not-found' });
});

// ---- shared validation
test('unsupported app', async (t) => {
  const home = await makeHome(t);
  assert.deepEqual(await renameAppSession({ app: 'claude', sessionId: SID, title: 'T', home }), { ok: false, reason: 'unsupported' });
  assert.deepEqual(await renameAppSession({ app: '__proto__', sessionId: SID, title: 'T', home }), { ok: false, reason: 'unsupported' });
});

test('bad session ids are rejected without touching the file system', async (t) => {
  const home = await makeHome(t);
  for (const sessionId of ['../x', '../../etc/passwd', '', 'short', 'a/b/c/d/e/f/g/h', undefined, 'x'.repeat(65)]) {
    for (const app of ['copilot', 'codex', 'cursor']) {
      const result = await renameAppSession({ app, sessionId, title: 'T', home });
      assert.equal(result.ok, false);
      assert.match(result.reason, /^error: /);
    }
  }
});

test('title is cleaned to one line and capped at 80 code points', async (t) => {
  const home = await makeHome(t);
  const file = await copilotFile(home, 'Auto', false);
  await renameAppSession({ app: 'copilot', sessionId: SID, title: 'line one\nline\ttwo‮\u0007', home });
  assert.match(await readFile(file, 'utf8'), /^name: "line one line two"$/m);

  const file2 = await copilotFile(home, 'Auto', false);
  await renameAppSession({ app: 'copilot', sessionId: SID, title: '😀'.repeat(200), home });
  const name = JSON.parse((await readFile(file2, 'utf8')).match(/^name: (.*)$/m)[1]);
  assert.equal(Array.from(name).length, 80);
  assert.ok(name.endsWith('…'));
});

test('an empty title is rejected', async (t) => {
  const home = await makeHome(t);
  await copilotFile(home, 'Auto', false);
  const result = await renameAppSession({ app: 'copilot', sessionId: SID, title: ' \n ', home });
  assert.equal(result.ok, false);
});
