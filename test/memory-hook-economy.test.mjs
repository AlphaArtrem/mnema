import fs, { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { sessionStartHook, sessionCaptureHook, userPromptSubmitHook } from '../lib/memory/hooks.mjs';
import { readHookState, updateHookSession } from '../lib/memory/hook-state.mjs';
import { appendMemoryRecords, initMemoryProject, memoryPaths } from '../lib/memory/store.mjs';
import { appendThreadEvent, createThread } from '../lib/memory/threads.mjs';

process.env.MNEMA_DISCOVERY = 'off';

async function project(t) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-economy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await initMemoryProject(root, { setup: false });
  return root;
}

function stubFs(t, name, replacement) {
  const mocked = t.mock.method(fs, name, replacement);
  syncBuiltinESMExports();
  return () => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  };
}

const context = (result) => result.stdout ? JSON.parse(result.stdout).hookSpecificOutput?.additionalContext ?? '' : '';
const env = { ...process.env, MNEMA_CLI_NAME: 'aw-memory' };
const codex = { app: 'codex', env };
const task = (root, prompt, options = codex) => userPromptSubmitHook(root, { session_id: 'session', prompt }, options);

async function seed(root, topics, { subject = (topic) => topic } = {}) {
  await appendMemoryRecords(root, topics.map((topic) => ({
    schema_version: 'project-memory.event.v1',
    id: `mem_${topic}`, type: 'trap', scope: 'project',
    subject: subject(topic), statement: `${topic} ${'details '.repeat(30)}`,
    status: 'accepted', valid_from: '2026-01-01T00:00:00Z', valid_until: null,
    supersedes: [], superseded_by: [],
    evidence: [{ kind: 'file', ref: 'src/parser.mjs', quote: 'parser detail', observed_at: '2026-01-01T00:00:00Z' }],
    confidence: 'high', review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: '2026-01-01T00:00:00Z' },
    tags: [], created_by: 'human', created_at: '2026-01-01T00:00:00Z',
  })));
}

test('prompt memory remembers multiple emitted topics until compact or clear', async (t) => {
  const root = await project(t);
  await seed(root, ['quartzparser', 'cobaltcache']);
  const marker = /Project memory relevant to this request/;
  assert.match(context(await task(root, 'quartzparser')), marker);
  assert.match(context(await task(root, 'cobaltcache')), marker);
  assert.doesNotMatch(context(await task(root, 'quartzparser')), marker);
  for (const source of ['compact', 'clear']) {
    await sessionStartHook(root, { session_id: 'session', source }, { env });
    assert.match(context(await task(root, 'quartzparser')), marker);
  }
});

test('first-prompt status retries when catch-up and task memory consume its space', async (t) => {
  const root = await project(t);
  await seed(root, ['quartzparser', 'quartzbindings'], { subject: (topic) => `${topic} ${'specifics '.repeat(14)}`.trim() });
  const { thread } = await createThread(root, { title: 'Parser' });
  // The catch-up fills its own 2,200 characters, and two full task lines take the rest of the 3,000.
  await appendThreadEvent(root, thread.id, { text: 'goal of the work '.repeat(40) });
  for (const session of ['a', 'b', 'c']) {
    await appendThreadEvent(root, thread.id, { kind: 'checkpoint', session, text: 'prior work '.repeat(66) });
  }
  await updateHookSession(root, 'session', (entry) => ({ ...entry, thread: thread.id }));
  await writeFile(memoryPaths(root).inbox, await fs.readFile(memoryPaths(root).events));
  const first = context(await task(root, 'quartzparser quartzbindings'));
  assert.match(first, /Recent work on this thread/);
  assert.match(first, /Project memory relevant to this request/);
  assert.ok(first.length > 2900, `the budget is used up (${first.length})`);
  assert.doesNotMatch(first, /^Memory: .*candidates\.$/m);
  const next = context(await task(root, 'unrelated'));
  assert.match(next, /^Memory: .*candidates\.$/m);
  assert.doesNotMatch(next, /Recent work on this thread/);
});

test('resume retries a failed binding write and announces only persisted bindings', async (t) => {
  const root = await project(t);
  const { thread } = await createThread(root, { title: 'Parser' });
  const rename = fs.rename;
  let remaining = 1;
  const restore = stubFs(t, 'rename', async (from, to) => {
    if (to.endsWith('/hook-state.json') && Object.values(JSON.parse(await fs.readFile(from, 'utf8')).sessions).some((entry) => entry.resumed_thread)) {
      if (remaining > 0) {
        remaining -= 1;
        throw new Error('binding write failed');
      }
    }
    return rename(from, to);
  });
  try {
    const prompt = `resume ${thread.id}`;
    assert.match(context(await task(root, prompt)), /Resumed thread/);
    assert.equal((await readHookState(root)).sessions.session.resumed_thread, thread.id);
    remaining = Infinity;
    const other = await userPromptSubmitHook(root, { session_id: 'other', prompt });
    assert.doesNotMatch(context(other), /Resumed thread/);
  } finally {
    restore();
  }
});

test('swarm workers receive read-only startup instructions', async (t) => {
  const root = await project(t);
  const result = await sessionStartHook(root, { session_id: 'session', source: 'compact' }, {
    env: { ...env, AW_SWARM_WORKER: '1' },
  });
  assert.match(context(result), /search/);
  assert.doesNotMatch(context(result), /Write:|Record each|record those items|handoff --stdin|stage "<where/);
});

test('swarm worker Stop sends no reminder after material work', async (t) => {
  const root = await project(t);
  const transcript = join(root, 'session.jsonl');
  await writeFile(transcript, [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: join(root, 'parser.mjs') } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'e1', content: 'ok' }] } },
  ].map(JSON.stringify).join('\n') + '\n');
  const input = { session_id: 'session', transcript_path: transcript };
  const options = { collectGitState: false, recover: false };
  const worker = await sessionCaptureHook(root, input, 'stop', { ...options, env: { ...env, AW_SWARM_WORKER: '1' } });
  assert.equal(worker.stdout, '');
  const normal = await sessionCaptureHook(root, { ...input, session_id: 'normal' }, 'stop', options);
  assert.equal(JSON.parse(normal.stdout).decision, 'block');
});
