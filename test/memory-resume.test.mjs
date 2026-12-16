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
import { buildResumeBrief, listResumable } from '../lib/memory/resume.mjs';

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
    assert.match(text, /- Codex, 1 h ago: "step 7" Changed: a\.js, b\.js, c\.js, d\.js \(\+2\)\. Ran: npm test\. Still failing: npm run lint\./);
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
    assert.match(list, new RegExp(`1\\. ${thread.id}  .*  Claude Code  CLI work`));
    assert.match(list, /Pick one: mnema resume <id> prints its brief; in another app send "resume <id>" as the first prompt\./);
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
