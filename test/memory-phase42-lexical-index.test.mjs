// The SQLite lexical index is gone: it only confirmed the in-memory ranking. The policy
// key, the flag and the command stay accepted, and an index file left behind is deleted.
import { execFile as execFileCallback } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { runMaintenance, searchMemory } from '../lib/memory/operations.mjs';
import { runUpkeep } from '../lib/memory/upkeep.mjs';
import { parsePolicyText } from '../lib/memory/policy.mjs';
import { fromRepoRoot } from './helpers/paths.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const fixture = fromRepoRoot('test', 'fixtures', 'evals', 'fixtures', 'research-heavy.events.jsonl');

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function project(retrieval) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-lexindex-'));
  await execFile(process.execPath, [cliPath, 'init', '--root', root]);
  const records = (await readFile(fixture, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const jsonl = (list) => `${list.map((record) => JSON.stringify(record)).join('\n')}\n`;
  await writeFile(join(root, '.mnema', 'events.jsonl'), jsonl(records.filter((record) => record.status !== 'candidate')), 'utf8');
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), jsonl(records.filter((record) => record.status === 'candidate')), 'utf8');
  await writeFile(join(root, '.mnema', 'policy.yaml'), `${JSON.stringify({ version: 1, retrieval }, null, 2)}\n`, 'utf8');
  return root;
}

const indexFile = (root) => join(root, '.mnema', 'cache', 'memory.sqlite');
const search = (root) => searchMemory(root, 'wallet qualification', { includeCandidates: true, explain: true, includeArchive: false, rerank: false });
const ids = (result) => result.records.map((record) => record.id);
const lexicalDetail = (result) => result.retrieval.adapters.find((adapter) => adapter.name === 'sqlite-fts').detail;

test('a search builds no index file, whatever the policy key says', async () => {
  const off = await project({});
  const on = await project({ lexical_index: true });
  const offResult = await search(off);
  const onResult = await search(on);

  assert.equal(await exists(indexFile(off)), false);
  assert.equal(await exists(indexFile(on)), false);
  assert.equal(lexicalDetail(onResult), 'in-memory lexical scoring');
  assert.ok(ids(offResult).length > 0);
  assert.deepEqual(ids(offResult), ids(onResult));
});

test('maintenance removes an existing index once and reports it', async () => {
  const root = await project({});
  const cache = join(root, '.mnema', 'cache');
  await mkdir(cache, { recursive: true });
  for (const suffix of ['', '-wal', '-shm', '-journal']) await writeFile(`${indexFile(root)}${suffix}`, 'x', 'utf8');

  const first = await runMaintenance(root);
  const step = first.steps.find((item) => item.name === 'index');
  assert.equal(step.detail, 'removed the unused SQLite index');
  for (const suffix of ['', '-wal', '-shm', '-journal']) assert.equal(await exists(`${indexFile(root)}${suffix}`), false);

  const second = await runMaintenance(root);
  assert.notEqual(second.steps.find((item) => item.name === 'index').detail, step.detail);
});

test('upkeep removes an index file, also with the key on', async () => {
  const root = await project({ lexical_index: true });
  await mkdir(join(root, '.mnema', 'cache'), { recursive: true });
  await writeFile(indexFile(root), 'x', 'utf8');
  assert.equal((await runUpkeep(root, { env: { ...process.env, MNEMA_DISCOVERY: 'off' } })).ok, true);
  assert.equal(await exists(indexFile(root)), false);
});

test('mnema index rebuild still succeeds and says there is nothing to rebuild', async () => {
  const root = await project({});
  const { stdout } = await execFile(process.execPath, [cliPath, 'index', 'rebuild', '--root', root]);
  assert.equal(await exists(indexFile(root)), false);
  assert.match(stdout, /Nothing to rebuild/);
});

test('policy validation accepts booleans and rejects other values', () => {
  for (const value of [true, false]) {
    const parsed = parsePolicyText(JSON.stringify({ version: 1, retrieval: { lexical_index: value } }));
    assert.equal(parsed.diagnostics.length, 0);
    assert.equal(parsed.policy.retrieval.lexical_index, value);
  }
  for (const value of ['yes', 1, null]) {
    const parsed = parsePolicyText(JSON.stringify({ version: 1, retrieval: { lexical_index: value } }));
    assert.equal(parsed.diagnostics.length > 0, true);
    assert.ok(parsed.diagnostics.some((item) => item.path.endsWith('.retrieval.lexical_index')));
  }
});
