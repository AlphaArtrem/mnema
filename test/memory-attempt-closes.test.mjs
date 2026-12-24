import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { readMemoryLedger } from '../lib/memory/store.mjs';

const execFile = promisify(execFileCallback);

async function cli(root, ...args) {
  return execFile(process.execPath, [fromRepoRoot('bin', 'mnema.mjs'), ...args, '--root', root], {
    env: { ...process.env, MNEMA_DISCOVERY: 'off', MNEMA_SCHEDULE: 'off' },
  });
}

async function attempt(root, idea, thread, verdict, ...args) {
  const { stdout } = await cli(root, 'attempt', idea, '--thread', thread, '--verdict', verdict, '--json', ...args);
  return JSON.parse(stdout);
}

test('--closes supersedes a differently named running attempt along with the same-idea record', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mnema-attempt-closes-'));
  const old = await attempt(root, 'measure cached requests', 'cache', 'running');
  const same = await attempt(root, 'measure cached requests locally', 'cache', 'confirmed', '--result', '12 ms');
  const done = await attempt(root, same.attempt.idea, 'cache', 'confirmed', '--result', '12 ms', '--closes', old.attempt.id);
  assert.equal(done.changed, true);
  assert.equal(done.superseded, same.attempt.id);
  assert.equal(done.closed, old.attempt.id);
  assert.ok(done.warnings.every((warning) => !warning.includes(old.attempt.id)));
  const { records } = await readMemoryLedger(root);
  assert.deepEqual(new Set(records.at(-1).supersedes), new Set([same.attempt.id, old.attempt.id]));
  assert.deepEqual(records.map(({ status }) => status), ['superseded', 'superseded', 'accepted']);
});

test('--closes rejects missing, superseded, finished and cross-thread targets without appending', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mnema-attempt-closes-'));
  const running = await attempt(root, 'measure cached requests', 'cache', 'running');
  const done = await attempt(root, running.attempt.idea, 'cache', 'confirmed', '--result', '12 ms');
  const other = await attempt(root, 'measure remote requests', 'network', 'running');
  const events = join(root, '.mnema', 'events.jsonl');
  const before = await readFile(events, 'utf8');
  for (const id of ['mem_attempt_missing', running.attempt.id, done.attempt.id, other.attempt.id]) {
    await assert.rejects(attempt(root, 'different idea', 'cache', 'running', '--closes', id), /--closes.*current running attempt.*same thread/);
    assert.equal(await readFile(events, 'utf8'), before);
  }
});

test('--closes with no ledger fails without creating one', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mnema-attempt-closes-'));
  await assert.rejects(attempt(root, 'different idea', 'cache', 'running', '--closes', 'mem_attempt_missing'),
    /--closes.*current running attempt.*same thread/);
  await assert.rejects(readFile(join(root, '.mnema', 'events.jsonl')), { code: 'ENOENT' });
});

test('similarity warning names the option and id of a running attempt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mnema-attempt-closes-'));
  const running = await attempt(root, 'measure cached requests', 'cache', 'running');
  const similar = await attempt(root, 'measure cached requests locally', 'cache', 'confirmed', '--result', '12 ms');
  assert.match(similar.warnings.join('\n'), new RegExp(`--closes ${running.attempt.id}`));
});
