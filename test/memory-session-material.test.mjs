// What a session, a subagent and a swarm worker leave behind: the "work not
// recorded" flag, the checkpoint's files and the cards workers start with.
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { sessionCaptureHook, sessionStartHook, subagentStopHook, userPromptSubmitHook } from '../lib/memory/hooks.mjs';
import { readHookState, updateHookSession } from '../lib/memory/hook-state.mjs';
import { closeSession } from '../lib/memory/operations.mjs';
import { readSessionGitState } from '../lib/memory/session-close.mjs';
import { appendMemoryRecords, initMemoryProject } from '../lib/memory/store.mjs';

process.env.MNEMA_DISCOVERY = 'off';
const worker = { ...process.env, AW_SWARM_WORKER: '1' };
const now = new Date('2026-12-20T10:00:00Z');

function git(root, ...args) {
  return execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' });
}

async function repo(t) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-material-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  git(root, 'init', '-q');
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src', 'a.mjs'), 'export const a = 1;\n');
  await initMemoryProject(root, { setup: false });
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'init');
  return root;
}

const line = (type, content) => JSON.stringify({ type, isSidechain: false, message: { role: type, content } });
const call = (id, name, input) => line('assistant', [{ type: 'tool_use', id, name, input }]);
const result = (id, content = 'ok', isError = false) => line('user', [{ type: 'tool_result', tool_use_id: id, is_error: isError, content }]);
const shell = (id, command, content, isError) => [call(id, 'Bash', { command }), result(id, content, isError)];
const edit = (root, id, path = 'src/a.mjs') => [call(id, 'Edit', { file_path: join(root, path) }), result(id)];
const text = (lines) => `${lines.join('\n')}\n`;
const session = async (root, id = 's') => (await readHookState(root)).sessions[id] ?? {};
const ledger = async (root, file) => (await readFile(join(root, '.mnema', file), 'utf8').catch(() => '')).split('\n').filter(Boolean).map((row) => JSON.parse(row));
const card = (response) => (response.stdout ? JSON.parse(response.stdout).hookSpecificOutput?.additionalContext ?? '' : '');

async function stop(root, path, options = {}) {
  return sessionCaptureHook(root, { session_id: 's', transcript_path: path }, 'stop', { now, recover: false, requestFollowUp: false, ...options });
}

async function transcript(root, lines, name = 'session.jsonl') {
  const path = join(root, '.mnema', name);
  await writeFile(path, text(lines));
  return path;
}

test('a commit of work that was recorded at an earlier stop is not new work; a later edit is', async (t) => {
  const root = await repo(t);
  const path = await transcript(root, [...edit(root, 'e1'), ...shell('r1', 'mnema record result --subject x', 'Accepted')]);
  await stop(root, path);
  assert.equal((await session(root)).recorded_at, now.toISOString());
  await appendFile(path, text(shell('g1', 'git commit -m x', 'done')));
  await stop(root, path);
  assert.notEqual((await session(root)).material_work_unrecorded, true);
  await appendFile(path, text(edit(root, 'e2')));
  await stop(root, path);
  assert.equal((await session(root)).material_work_unrecorded, true);
});

test('an automatic capture keeps the flag, and later stops do not capture it again', async (t) => {
  const root = await repo(t);
  await writeFile(join(root, 'package.json'), '{"scripts":{"test":"node --test"}}\n');
  const path = await transcript(root, [
    ...shell('a', 'npm test', 'Exit code 1\nError: a is wrong', true), ...edit(root, 'b'), ...shell('c', 'npm test', 'pass'),
  ]);
  await stop(root, path);
  const saved = async () => (await ledger(root, 'events.jsonl')).length + (await ledger(root, 'inbox.jsonl')).length;
  const count = await saved();
  assert.ok(count > 0, 'the fix is captured');
  assert.equal((await session(root)).material_work_unrecorded, true);
  await appendFile(path, text([line('user', 'thanks')]));
  const again = await stop(root, path);
  assert.equal(await saved(), count);
  assert.doesNotMatch(JSON.stringify(again), /duplicate/);
});

test('a swarm worker captures nothing itself, but keeps its checkpoint', async (t) => {
  const root = await repo(t);
  const fails = (id) => shell(id, 'npm run build', 'Exit code 1\nError: no module', true);
  const path = await transcript(root, [...fails('f1'), ...edit(root, 'e1'), ...fails('f2')]);
  await stop(root, path, { env: worker });
  assert.deepEqual([await ledger(root, 'events.jsonl'), await ledger(root, 'inbox.jsonl')], [[], []]);
  assert.deepEqual((await session(root)).files, ['src/a.mjs']);
});

test('a worker starts with the search line, stage and traps, not with write commands or a handoff', async (t) => {
  const root = await repo(t);
  const at = '2026-12-01T00:00:00Z';
  const record = (id, type, statement) => ({
    schema_version: 'project-memory.event.v1', id, type, scope: 'project', subject: id, statement, status: 'accepted', valid_from: at, valid_until: null,
    supersedes: [], superseded_by: [], evidence: [{ kind: 'file', ref: 'src/a.mjs', quote: 'a', observed_at: at }], confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: at }, tags: [], created_by: 'human', created_at: at,
  });
  const empty = card(await sessionStartHook(root, { session_id: 'w0', source: 'startup' }, { env: worker }));
  assert.match(empty, /search "/, 'also in an empty project');
  await appendMemoryRecords(root, [record('mem_trap_port', 'trap', 'Port 4000 is taken.'), record('mem_handoff_x', 'handoff', 'Next command: npm run secret-next')]);
  const shown = card(await sessionStartHook(root, { session_id: 'w1', source: 'startup' }, { env: worker }));
  assert.match(shown, /mem_trap_port/);
  assert.match(shown, /search "/);
  assert.doesNotMatch(shown, /secret-next|Write:|handoff --stdin/);
  assert.match(card(await sessionStartHook(root, { session_id: 'n1', source: 'startup' }, {})), /secret-next/);
});

test('files a subagent edited are listed once in the parent checkpoint, without setting its flag', async (t) => {
  const root = await repo(t);
  const agent = await transcript(root, [...edit(root, 'e1', 'src/by-agent.mjs')], 'agent.jsonl');
  const ended = (id, path) => subagentStopHook(root, { session_id: 's', agent_id: id, agent_transcript_path: path, stop_hook_active: true }, { now });
  await ended('one', agent);
  assert.deepEqual((await session(root)).agent_files, ['src/by-agent.mjs']);
  assert.notEqual((await session(root)).material_work_unrecorded, true);
  const path = await transcript(root, [line('user', 'go'), ...edit(root, 'e2')]);
  await stop(root, path);
  assert.deepEqual((await session(root)).files, ['src/a.mjs']);
  assert.deepEqual((await session(root)).agent_files, []);
  const { readdir } = await import('node:fs/promises');
  const written = [];
  for (const file of await readdir(join(root, '.mnema'), { recursive: true })) {
    if (/\.(?:jsonl|json|md)$/.test(file) && !/hook-state|agent\.jsonl/.test(file)) written.push(await readFile(join(root, '.mnema', file), 'utf8'));
  }
  assert.match(written.join('\n'), /src\/by-agent\.mjs/, 'the checkpoint names it');
});

test('a subagent transcript that was never written is logged once per session and does not stop the reminder', async (t) => {
  const root = await repo(t);
  const input = (id) => ({ session_id: 's', agent_id: id, agent_transcript_path: join(root, 'missing.jsonl') });
  const first = await subagentStopHook(root, input('a'), { now });
  assert.match(JSON.stringify(first), /wrote no subagent transcript/);
  assert.doesNotMatch(JSON.stringify(await subagentStopHook(root, input('b'), { now })), /transcript/);
  await updateHookSession(root, 's', (entry) => ({ ...entry, agents: { c: { material_work_unrecorded: true } } }), { now });
  assert.equal(JSON.parse((await subagentStopHook(root, input('c'), { now })).stdout).decision, 'block');
});

test('work an OpenCode session left unrecorded is mentioned once, in the next session', async (t) => {
  const root = await repo(t);
  const entry = { opencode_db_path: '/x/opencode.db', material_work_unrecorded: true, captured_at: now.toISOString() };
  await updateHookSession(root, 'oc', () => entry, { now });
  const ask = async (id, at = now) => card(await userPromptSubmitHook(root, { session_id: id, prompt: 'continue the parser' }, { now: at }));
  assert.match(await ask('n1'), /A recent OpenCode session changed this project and recorded nothing/);
  assert.doesNotMatch(await ask('n2'), /OpenCode/);
  await updateHookSession(root, 'old', () => entry, { now });
  assert.doesNotMatch(await ask('n3', new Date(now.getTime() + 25 * 3600_000)), /OpenCode/, 'older than a day');
});

test('a deleted file needs no file evidence, a file that came back does', async (t) => {
  const root = await repo(t);
  await writeFile(join(root, 'src', 'b.mjs'), 'export const b = 1;\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'b');
  git(root, 'rm', '-q', 'src/a.mjs', 'src/b.mjs');
  git(root, 'commit', '-qm', 'drop');
  assert.deepEqual((await readSessionGitState(root, { commits: 1 })).deleted_files.sort(), ['src/a.mjs', 'src/b.mjs']);
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'b.mjs'), 'export const b = 2;\n');
  const state = await readSessionGitState(root, { commits: 1 });
  assert.deepEqual(state.deleted_files, ['src/a.mjs']);
  assert.ok(state.code_changes.includes('src/a.mjs'), 'still a change');
  const closed = await closeSession(root, { decisions: ['Removed src/a.mjs.'], commits: 1 }, { semantic: false });
  assert.equal(closed.ok, true, JSON.stringify(closed.diagnostics));
});
