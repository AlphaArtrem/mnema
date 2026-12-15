import { execFile as execFileCallback } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { initMemoryProject, memoryPaths } from '../lib/memory/store.mjs';
import {
  appendThreadEvent,
  closeThread,
  createThread,
  forkThread,
  isThreadId,
  listThreads,
  newId,
  readThread,
  sweepThread,
  sweepThreads,
  threadForBranch,
} from '../lib/memory/threads.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');

async function withProject(fn) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mnema-threads-')));
  try {
    await initMemoryProject(root, { setup: false });
    return await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function mainEvents(root, id) {
  const text = await readFile(join(memoryPaths(root).cache, 'threads', `${id}.jsonl`), 'utf8');
  return text.trim() === '' ? [] : text.trim().split('\n').map((line) => JSON.parse(line));
}

test('ids are valid, prefixed, and sort by time', () => {
  const early = newId('thr', new Date('2026-01-01T00:00:00Z'));
  const late = newId('thr', new Date('2026-06-01T00:00:00Z'));
  assert.match(early, /^thr_[0-9A-HJKMNP-TV-Z]{18}$/);
  assert.match(newId('evt'), /^evt_[0-9A-HJKMNP-TV-Z]{18}$/);
  assert.ok(early < late);
  assert.equal(isThreadId(early), true);
});

test('create, list and show a thread', async () => {
  await withProject(async (root) => {
    const { thread } = await createThread(root, { title: 'Ship M3', branch: 'feat/m3', app: 'claude', session: 's1' });
    assert.equal(thread.status, 'open');
    await appendThreadEvent(root, thread.id, { kind: 'checkpoint', text: 'started', app: 'claude', session: 's1' });
    const listed = await listThreads(root);
    assert.deepEqual(listed.map((item) => item.id), [thread.id]);
    assert.equal(listed[0].events, 1);
    const shown = await readThread(root, thread.id);
    assert.equal(shown.events.length, 1);
    assert.equal(shown.events[0].text, 'started');
    assert.equal((await threadForBranch(root, 'feat/m3')).id, thread.id);
    await closeThread(root, thread.id);
    assert.equal((await listThreads(root, { status: 'open' })).length, 0);
    assert.equal(await threadForBranch(root, 'feat/m3'), null);
    const forked = await forkThread(root, thread.id, { title: 'Follow up' });
    assert.equal(forked.thread.branch, 'feat/m3');
    assert.equal((await readThread(root, forked.thread.id)).events[0].parent, thread.id);
  });
});

test('20 concurrent worker appends are all visible before and after a sweep', async () => {
  await withProject(async (root) => {
    const { thread } = await createThread(root, { title: 'swarm' });
    await Promise.all(Array.from({ length: 20 }, (_, index) => appendThreadEvent(
      root, thread.id, { text: `line ${index}`, app: 'codex' }, { worker: `w${index % 4}` },
    )));
    assert.equal((await readThread(root, thread.id)).events.length, 20);
    await sweepThread(root, thread.id);
    assert.equal((await mainEvents(root, thread.id)).length, 20);
    assert.equal((await readThread(root, thread.id)).events.length, 20);
    // A line appended after the sweep is folded by the next one, once.
    await appendThreadEvent(root, thread.id, { text: 'late' }, { worker: 'w0' });
    await sweepThread(root, thread.id);
    await sweepThread(root, thread.id);
    assert.equal((await mainEvents(root, thread.id)).length, 21);
    assert.equal((await listThreads(root))[0].events, 21);
  });
});

test('oversized worker events are shrunk under 4096 bytes', async () => {
  await withProject(async (root) => {
    const { thread } = await createThread(root, { title: 'big' });
    await appendThreadEvent(root, thread.id, { text: 'x'.repeat(10_000), files: Array.from({ length: 40 }, () => 'f'.repeat(300)) }, { worker: 'w' });
    const shard = await readFile(join(memoryPaths(root).cache, 'threads', thread.id, 'workers', 'w.jsonl'), 'utf8');
    assert.ok(Buffer.byteLength(shard) < 4096);
  });
});

test('a held lock sends the event to the spool and the sweep folds it exactly once', async () => {
  await withProject(async (root) => {
    const { thread } = await createThread(root, { title: 'busy' });
    const lockPath = join(memoryPaths(root).cache, 'threads', 'threads.lock');
    const { spawn } = await import('node:child_process');
    const holder = spawn(process.execPath, ['--input-type=module', '-e', `
      import { withFileLock } from ${JSON.stringify(fromRepoRoot('lib', 'memory', 'lock.mjs'))};
      await withFileLock(${JSON.stringify(lockPath)}, async () => { console.log('held'); await new Promise((r) => setTimeout(r, 1500)); }, {});
    `], { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      await new Promise((resolve) => holder.stdout.once('data', resolve));
      const result = await appendThreadEvent(root, thread.id, { text: 'spooled' }, { waitMs: 50 });
      assert.equal(result.via, 'spool');
      assert.equal((await mainEvents(root, thread.id)).length, 0);
      assert.equal((await readThread(root, thread.id)).events.length, 1);
      await new Promise((resolve) => holder.once('exit', resolve));
      await sweepThread(root, thread.id);
      await sweepThread(root, thread.id);
      assert.equal((await mainEvents(root, thread.id)).length, 1);
      const spool = join(memoryPaths(root).cache, 'threads', thread.id, 'spool');
      assert.deepEqual(await readdir(spool), []);
    } finally {
      holder.kill();
    }
  });
});

test('traversal and malformed ids are rejected before any path is built', async () => {
  await withProject(async (root) => {
    const { thread } = await createThread(root, { title: 'ids' });
    for (const bad of ['../x', 'thr_../../a', 'thr_', `${thread.id}/..`, 'thr_0123456789abcdefgh']) {
      await assert.rejects(readThread(root, bad), /invalid thread id/);
      await assert.rejects(appendThreadEvent(root, bad, { text: 'x' }), /invalid thread id/);
      await assert.rejects(sweepThread(root, bad), /invalid thread id/);
    }
    for (const worker of ['../w', 'a/b', '', 'x'.repeat(65)]) {
      await assert.rejects(appendThreadEvent(root, thread.id, { text: 'x' }, { worker }), /invalid worker id/);
    }
  });
});

test('retention removes threads idle for more than 30 days and keeps recent ones', async () => {
  await withProject(async (root) => {
    const now = new Date('2026-12-16T00:00:00Z');
    const old = await createThread(root, { title: 'old', now: new Date('2026-10-01T00:00:00Z') });
    const closedOld = await createThread(root, { title: 'closed', now: new Date('2026-10-02T00:00:00Z') });
    await closeThread(root, closedOld.thread.id, { now: new Date('2026-10-03T00:00:00Z') });
    const fresh = await createThread(root, { title: 'fresh', now: new Date('2026-12-10T00:00:00Z') });
    const result = await sweepThreads(root, { now });
    assert.equal(result.removed, 2);
    assert.deepEqual((await listThreads(root)).map((thread) => thread.id), [fresh.thread.id]);
    await assert.rejects(stat(join(memoryPaths(root).cache, 'threads', `${old.thread.id}.jsonl`)), { code: 'ENOENT' });
  });
});

test('an event appended after a partial last line is not glued onto it', async () => {
  await withProject(async (root) => {
    const { thread } = await createThread(root, { title: 'partial' });
    const main = join(memoryPaths(root).cache, 'threads', `${thread.id}.jsonl`);
    await appendFile(main, '{"id":"evt_X');
    await appendThreadEvent(root, thread.id, { text: 'after crash' });
    assert.deepEqual((await readThread(root, thread.id)).events.map((event) => event.text), ['after crash']);
    // The sweep appends through the same helper.
    await appendFile(main, '{"id":"evt_Y');
    await appendThreadEvent(root, thread.id, { text: 'shard' }, { worker: 'w' });
    await sweepThread(root, thread.id);
    assert.equal((await readThread(root, thread.id)).events.length, 2);
  });
});

test('a shard is read from its stored offset, not from the start', async () => {
  await withProject(async (root) => {
    const { thread } = await createThread(root, { title: 'offset' });
    await appendThreadEvent(root, thread.id, { text: 'one' }, { worker: 'w' });
    await sweepThread(root, thread.id);
    const workers = join(memoryPaths(root).cache, 'threads', thread.id, 'workers');
    const size = (await stat(join(workers, 'w.jsonl'))).size;
    // Overwrite the folded part with garbage of the same length: it must never be parsed.
    const text = await readFile(join(workers, 'w.jsonl'), 'utf8');
    await writeFile(join(workers, 'w.jsonl'), `${'#'.repeat(size - 1)}\n${text.slice(size)}`);
    await appendThreadEvent(root, thread.id, { text: 'two' }, { worker: 'w' });
    assert.deepEqual((await readThread(root, thread.id)).events.map((event) => event.text), ['one', 'two']);
    await sweepThread(root, thread.id);
    assert.equal((await mainEvents(root, thread.id)).length, 2);
  });
});

test('readThread returns the 200 newest events by default and honours limit', async () => {
  await withProject(async (root) => {
    const { thread } = await createThread(root, { title: 'many' });
    const base = Date.parse('2026-01-01T00:00:00Z');
    for (let index = 0; index < 205; index += 1) {
      await appendThreadEvent(root, thread.id, { text: `n${index}` }, { worker: 'w', now: new Date(base + index * 1000) });
    }
    const shown = await readThread(root, thread.id);
    assert.equal(shown.events.length, 200);
    assert.equal(shown.events.at(-1).text, 'n204');
    assert.equal((await readThread(root, thread.id, { limit: 3 })).events.length, 3);
    await assert.rejects(readThread(root, thread.id, { limit: 0 }), /limit/);
  });
});

test('retention keeps a thread something just arrived in and removes old orphan directories', async () => {
  await withProject(async (root) => {
    const threadsDir = join(memoryPaths(root).cache, 'threads');
    const old = await createThread(root, { title: 'old', now: new Date('2026-10-01T00:00:00Z') });
    // A shard written after the sweep read it keeps the thread alive.
    const workers = join(threadsDir, old.thread.id, 'workers');
    await mkdir(workers, { recursive: true });
    const shard = join(workers, 'w.jsonl');
    await writeFile(shard, '');
    const future = new Date(Date.now() + 60_000);
    await utimes(shard, future, future);
    const orphan = join(threadsDir, newId('thr', new Date('2026-09-01T00:00:00Z')));
    await mkdir(join(orphan, 'workers'), { recursive: true });
    const ancient = new Date('2026-09-01T00:00:00Z');
    await utimes(orphan, ancient, ancient);
    const result = await sweepThreads(root, { now: new Date('2026-12-16T00:00:00Z') });
    assert.equal(result.removed, 0);
    assert.equal((await listThreads(root)).length, 1);
    await assert.rejects(stat(orphan), { code: 'ENOENT' });
  });
});

test('reserved worker ids are rejected', async () => {
  await withProject(async (root) => {
    const { thread } = await createThread(root, { title: 'reserved' });
    for (const worker of ['__proto__', 'constructor', 'prototype', 'CON', 'nul', 'com1', 'LPT9']) {
      await assert.rejects(appendThreadEvent(root, thread.id, { text: 'x' }, { worker }), /invalid worker id/);
    }
  });
});

test('CLI round trip with --json', async () => {
  await withProject(async (root) => {
    const run = async (...args) => {
      const { stdout } = await execFile(process.execPath, [cliPath, 'thread', ...args, '--root', root, '--json'], { env: { ...process.env, MNEMA_DISCOVERY: 'off' } });
      return JSON.parse(stdout);
    };
    const created = await run('new', '--title', 'CLI thread');
    const id = created.thread.id;
    await run('note', id, '--text', 'hello');
    await run('note', id, '--text', 'from a worker', '--worker', 'w1');
    assert.equal((await run('show', id, '--limit', '1')).events.length, 1);
    const shown = await run('show', id);
    assert.deepEqual(shown.events.map((event) => event.text), ['hello', 'from a worker']);
    assert.equal((await run('list')).threads.length, 1);
    assert.equal((await run('sweep')).folded, 1);
    await run('close', id);
    assert.equal((await run('list')).threads.length, 0);
    assert.equal((await run('list', '--all')).threads.length, 1);
    const forked = await run('fork', id, '--title', 'next');
    assert.equal(forked.thread.title, 'next');
    await assert.rejects(execFile(process.execPath, [cliPath, 'thread', 'show', id, '--limit', '0', '--root', root], { env: { ...process.env, MNEMA_DISCOVERY: 'off' } }), /limit/);
    await assert.rejects(execFile(process.execPath, [cliPath, 'thread', 'show', '../x', '--root', root], { env: { ...process.env, MNEMA_DISCOVERY: 'off' } }), /invalid thread id/);
  });
});
