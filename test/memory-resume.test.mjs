import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { appendThreadEvent, closeThread, createThread } from '../lib/memory/threads.mjs';
import { buildResumeBrief, formatResumeList, listResumable } from '../lib/memory/resume.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const T0 = new Date('2026-06-01T10:00:00Z');
const at = (minutes) => new Date(T0.getTime() + minutes * 60_000);

async function withProject(fn) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mnema-resume-')));
  try {
    await initMemoryProject(root, { setup: false });
    return await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('listResumable orders by newest activity and skips closed threads', async () => {
  await withProject(async (root) => {
    const a = (await createThread(root, { title: 'A', app: 'claude', now: at(0) })).thread;
    const b = (await createThread(root, { title: 'B', app: 'codex', now: at(1) })).thread;
    const c = (await createThread(root, { title: 'C', app: 'cursor', now: at(2) })).thread;
    await appendThreadEvent(root, a.id, { kind: 'checkpoint', text: 'late work', app: 'claude' }, { now: at(30) });
    await closeThread(root, c.id, { app: 'cursor', now: at(31) });
    const rows = await listResumable(root, { now: at(60) });
    assert.deepEqual(rows.map((row) => row.id), [a.id, b.id]);
    assert.equal(rows[0].last_text, 'late work');
    assert.equal(rows[0].events, 1);
    assert.equal(rows[1].events, 0);
    assert.equal((await listResumable(root, { limit: 1, now: at(60) })).length, 1);
  });
});

test('buildResumeBrief lists checkpoints, failures and the resume line, within the cap', async () => {
  await withProject(async (root) => {
    const { thread } = await createThread(root, { title: 'Ship M3', branch: 'feat/m3', app: 'claude', now: at(0) });
    for (let i = 0; i < 8; i += 1) {
      await appendThreadEvent(root, thread.id, {
        kind: 'checkpoint', text: `step ${i}`, app: i % 2 ? 'codex' : 'claude',
        files: ['a.js', 'b.js', 'c.js', 'd.js', 'e.js', 'f.js'], commands: ['npm test', 'failed: npm run lint'],
      }, { now: at(i + 1) });
    }
    const { text } = await buildResumeBrief(root, thread.id, { now: at(125) });
    assert.match(text, /Ship M3/);
    assert.match(text, /feat\/m3/);
    assert.match(text, /Last prompt: "step 7"/);
    assert.match(text, /- Codex, 1 h ago: "step 7" Changed: a\.js, b\.js, c\.js, d\.js \(\+2\)\. Ran: npm test\. Recorded failures: npm run lint\./);
    assert.equal(text.split('\n').filter((line) => line.startsWith('- ')).length, 6);
    assert.ok(text.endsWith(`send as the first prompt: resume ${thread.id}`));
    const small = await buildResumeBrief(root, thread.id, { now: at(125), maxChars: 400 });
    assert.ok(small.text.length <= 400);
    assert.ok(small.text.endsWith(`resume ${thread.id}`));
  });
});

test('buildResumeBrief rejects unknown and invalid ids with a one-line error', async () => {
  await withProject(async (root) => {
    await assert.rejects(buildResumeBrief(root, 'thr_00000000000000000A'), /^Error: thread not found: thr_/);
    await assert.rejects(buildResumeBrief(root, 'nope'), { message: 'thread not found: nope' });
  });
});

test('mnema resume CLI lists, briefs, emits json and fails on a bad id', async () => {
  await withProject(async (root) => {
    const { thread } = await createThread(root, { title: 'CLI work', app: 'claude' });
    await appendThreadEvent(root, thread.id, { kind: 'checkpoint', text: 'did it', app: 'claude', files: ['x.js'] });
    const run = (...args) => execFile('node', [cliPath, 'resume', ...args, '--root', root], { env: { ...process.env, MNEMA_DISCOVERY: 'off' } });
    const list = (await run()).stdout;
    assert.match(list, new RegExp(`1\\. ${thread.id}  "CLI work"  \\(Claude Code, `));
    assert.match(list, /send this as the first prompt .* resume <id>/);
    const brief = (await run(thread.id)).stdout;
    assert.match(brief, /Changed: x\.js\./);
    assert.match(brief, new RegExp(`resume ${thread.id}`));
    assert.deepEqual((JSON.parse((await run('--json')).stdout)).threads.map((t) => t.id), [thread.id]);
    const json = JSON.parse((await run(thread.id, '--json')).stdout);
    assert.equal(json.ok, true);
    assert.equal(json.thread.id, thread.id);
    assert.match(json.brief, /CLI work/);
    await assert.rejects(run('thr_00000000000000000A'), (error) => error.code === 1 && /thread not found/.test(error.stderr));
  });
});

test('formatResumeList shows id, name, app, age and a one-line description, newest first', () => {
  const now = new Date('2026-12-16T12:00:00Z');
  const text = formatResumeList([
    { id: 'thr_A', title: 'fix the parser', app: 'claude', last_ts: '2026-12-16T11:55:00Z', last_text: 'now wire the parser\ninto the CLI' },
    { id: 'thr_B', title: 'cache layer', app: 'codex', last_ts: '2026-12-15T09:00:00Z', last_text: 'cache layer' },
    { id: 'thr_C', title: 'long', app: 'cursor', last_ts: '2026-12-16T11:00:00Z', last_text: 'x'.repeat(300) },
  ], { now });
  const lines = text.split('\n');
  assert.equal(lines[0], 'Threads you can resume, newest work first:');
  assert.equal(lines[1], '1. thr_A  "fix the parser"  (Claude Code, 5 min ago)');
  assert.equal(lines[2], '   last: now wire the parser into the CLI');
  assert.equal(lines[3], '2. thr_B  "cache layer"  (Codex, 1 d ago)', 'a description equal to the name is not repeated');
  assert.match(lines[5], /^   last: x{100}…$/);
  assert.match(lines.at(-1), /send this as the first prompt .* resume <id>$/);
  assert.equal(formatResumeList([]), 'No open threads to resume.');
});

test('the brief shows every hand-off note with its id, not only the newest', async () => {
  await withProject(async (root) => {
    const { thread } = await createThread(root, { title: 'Hand over' });
    const goal = await appendThreadEvent(root, thread.id, { kind: 'note', text: 'Goal: fix the parser' }, { now: at(1) });
    await appendThreadEvent(root, thread.id, { kind: 'checkpoint', text: 'Edited parser' }, { now: at(2) });
    await appendThreadEvent(root, thread.id, { kind: 'note', text: 'Result: 12 tests pass' }, { now: at(3) });
    const { text } = await buildResumeBrief(root, thread.id, { now: at(4) });
    assert.match(text, /Last prompt: "Edited parser"/);
    assert.match(text, new RegExp(`note ${goal.id}: "Goal: fix the parser"`));
    assert.match(text, /Result: 12 tests pass/);
  });
});

test('the newest hand-off note stays whole while older checkpoints make room, and a cut note says so', async () => {
  await withProject(async (root) => {
    const { thread } = await createThread(root, { title: 'Hand over' });
    for (let n = 1; n <= 5; n += 1) await appendThreadEvent(root, thread.id, { kind: 'checkpoint', text: 'p'.repeat(300) }, { now: at(n) });
    const note = 'n'.repeat(800);
    assert.equal((await appendThreadEvent(root, thread.id, { kind: 'note', text: note }, { now: at(6) })).cut, undefined);
    const { text } = await buildResumeBrief(root, thread.id, { now: at(7) });
    assert.ok(text.includes(note) && text.length <= 1800);
    await appendThreadEvent(root, thread.id, { kind: 'checkpoint', text: 'p'.repeat(300), commands: Array.from({ length: 6 }, (_, n) => `${n}`.repeat(290)) }, { now: at(8) });
    assert.ok((await buildResumeBrief(root, thread.id, { now: at(9) })).text.includes(note), 'a large checkpoint gives way to the note');
    assert.deepEqual((await appendThreadEvent(root, thread.id, { kind: 'note', text: 'x'.repeat(2100) })).cut, { kept: 2000, length: 2100 });
    assert.equal((await appendThreadEvent(root, thread.id, { kind: 'note', text: '界'.repeat(1900) }, { worker: 'w' })).cut.length, 1900);
  });
});

test('a long prompt leaves room for recent work and the latest recorded failure', async () => {
  await withProject(async (root) => {
    const { thread } = await createThread(root, { title: 'Continue parser work' });
    await appendThreadEvent(root, thread.id, {
      kind: 'checkpoint', text: 'Edited parser', commands: ['failed: npm run check'],
    }, { now: at(1) });
    await appendThreadEvent(root, thread.id, { kind: 'note', text: 'Continue '.repeat(220) }, { now: at(2) });
    const { text } = await buildResumeBrief(root, thread.id, { maxChars: 500 });
    assert.ok(text.length <= 500);
    assert.match(text, /Recent work:[\s\S]*Edited parser/);
    assert.match(text, /Recorded failures: npm run check/);
    assert.equal(text.match(/npm run check/g).length, 1);
    assert.ok(text.endsWith(`resume ${thread.id}`));
  });
});
