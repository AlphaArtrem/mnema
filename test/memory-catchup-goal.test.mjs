// What a session that joins a thread is really told: the final hook output, not the note builder.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runHook } from '../lib/memory/hooks.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { appendThreadEvent, createThread } from '../lib/memory/threads.mjs';

const env = { MNEMA_DISCOVERY: 'off' };
const spawnImpl = () => ({ on() {}, unref() {} });
const DAY = 24 * 60 * 60 * 1000;

async function threadWith(t, events) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mnema-goal-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await initMemoryProject(root, { setup: false });
  const { thread } = await createThread(root, { title: 'Parser work' });
  for (const { ageDays = 0, ...event } of events) {
    await appendThreadEvent(root, thread.id, event, { now: new Date(Date.now() - ageDays * DAY - 60_000) });
  }
  return { root, thread };
}
const context = (result) => (result.stdout ? JSON.parse(result.stdout).hookSpecificOutput?.additionalContext ?? '' : '');
const joinThread = async ({ root, thread }, session = 'sess-goal-0001') => context(await runHook('user-prompt-submit',
  JSON.stringify({ session_id: session, cwd: root, prompt: `resume ${thread.id}` }), { root, env, spawnImpl }));
const checkpoint = (n, extra = {}) => ({ kind: 'checkpoint', session: `other-${n}`, text: `checkpoint ${n} ${'texts '.repeat(60)}`, ...extra });

test('a long busy thread still leads with its goal, then the newest notes, and counts what is left out', async (t) => {
  const seeded = await threadWith(t, [
    { text: 'GOAL: make the parser stream', ageDays: 30 },
    ...Array.from({ length: 230 }, (_, n) => (n % 10 === 0 ? { text: `note ${n} ${'texts '.repeat(60)}` } : checkpoint(n))),
    { text: 'NEWEST: the lexer is done, start on the tokens' },
  ]);
  const text = await joinThread(seeded);
  assert.match(text, /GOAL: make the parser stream/);
  assert.match(text, /NEWEST: the lexer is done/);
  assert.ok(text.indexOf('GOAL:') < text.indexOf('NEWEST:'), 'the goal comes first');
  assert.match(text, /checkpoint 229/, 'the newest work is there too');
  assert.match(text, new RegExp(`\\d+ more not shown\\. Whole thread: \`\\S+ resume ${seeded.thread.id}\`\\.$`), 'the closing line is whole');
  assert.ok(text.length <= 2500, `length ${text.length}`);
});

test('a thread with only old work shows its newest checkpoint', async (t) => {
  const seeded = await threadWith(t, [checkpoint(1, { ageDays: 40 }), checkpoint(2, { ageDays: 20 })]);
  const text = await joinThread(seeded);
  assert.match(text, /checkpoint 2 /);
  assert.doesNotMatch(text, /checkpoint 1 /);
});

test('a thread with only a note hands that note over', async (t) => {
  assert.match(await joinThread(await threadWith(t, [{ text: 'GOAL: make the parser stream' }])), /GOAL: make the parser stream/);
});

test('after a compaction the session is told which thread it is on', async (t) => {
  const seeded = await threadWith(t, [{ text: 'GOAL: make the parser stream' }]);
  await joinThread(seeded);
  const card = context(await runHook('session-start', JSON.stringify({ session_id: 'sess-goal-0001', cwd: seeded.root, source: 'compact' }), { root: seeded.root, env, spawnImpl }));
  assert.match(card, new RegExp(seeded.thread.id));
});
