// Verified auto-capture (session-capture.mjs): material work is tracked by
// postToolUse, and Stop/pre-compact promote same-session ground truth directly
// to accepted records. Trivial turns must cost nothing.
import { execFile as execFileCallback } from 'node:child_process';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeToolEvent, postToolUseHook, preCompactHook, sessionCaptureHook } from '../lib/memory/hooks.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { readHookState, updateHookSession } from '../lib/memory/hook-state.mjs';
import { parseTranscript, resolvedFailures } from '../lib/memory/transcript.mjs';

process.env.MNEMA_DISCOVERY = 'off';
const execFile = promisify(execFileCallback);
const now = new Date('2026-12-15T10:00:00Z');
const dirs = [];
test.after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function git(cwd, ...args) {
  return execFile('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd });
}

async function repo() {
  const root = await mkdtemp(join(tmpdir(), 'mnema-capture-'));
  dirs.push(root);
  await git(root, 'init', '-q');
  await writeFile(join(root, 'README.md'), 'hi\n');
  await git(root, 'add', '.');
  await git(root, 'commit', '-qm', 'init');
  await initMemoryProject(root, { now, setup: false });
  return root;
}

const line = (type, content) => JSON.stringify({ type, isSidechain: false, message: { role: type, content } });
const call = (id, name, input) => line('assistant', [{ type: 'tool_use', id, name, input }]);
const result = (id, content, isError = false) => line('user', [{ type: 'tool_result', tool_use_id: id, is_error: isError, content }]);

async function transcript(root, name, lines) {
  const path = join(root, `${name}.jsonl`);
  await writeFile(path, `${[line('user', 'work'), ...lines].join('\n')}\n`);
  return path;
}

const read = async (root, file) => readFile(join(root, '.mnema', file), 'utf8').catch(() => '');
const records = async (root, file) => (await read(root, file)).split('\n').filter(Boolean).map((text) => JSON.parse(text));
const sessionState = async (root, id) => (await readHookState(root)).sessions[id] ?? {};

function tool(session, toolName, toolInput, extra = {}) {
  return normalizeToolEvent({ session_id: session, tool_name: toolName, tool_input: toolInput, ...extra });
}

async function stop(root, session, path, options = {}) {
  return sessionCaptureHook(root, { session_id: session, transcript_path: path, cwd: root }, 'stop', { now, collectGitState: true, recover: false, evidenceDir: root, ...options });
}

async function failFixTranscript(root, session) {
  await writeFile(join(root, 'app.js'), 'export const ok = 1;\n');
  return transcript(root, session, [
    call('a', 'Bash', { command: 'node check.mjs' }),
    result('a', 'Exit code 1\nError: app.js is broken', true),
    call('b', 'Edit', { file_path: join(root, 'app.js') }),
    result('b', 'The file has been updated.'),
    call('c', 'Bash', { command: 'node check.mjs' }),
    result('c', 'ok'),
  ]);
}

test('the parser pairs a failed command with its later pass and the files edited between', () => {
  const parsed = parseTranscript([
    call('a', 'Bash', { command: 'npm  test' }), result('a', 'Exit code 1\nFAIL x', true),
    call('b', 'Edit', { file_path: '/p/src/a.js' }), result('b', 'ok'),
    call('c', 'Bash', { command: 'npm test' }), result('c', 'ok'),
    call('d', 'Bash', { command: 'npm run lint' }), result('d', 'Exit code 1\nbad', true),
  ].join('\n'), { root: '/p' });
  assert.deepEqual(parsed.resolved, [{ command: 'npm test', error: 'FAIL x', files: ['src/a.js'] }]);
  assert.deepEqual(resolvedFailures([], []), []);
});

test('a read-only turn costs nothing: no state, no records, Stop output unchanged', async () => {
  const root = await repo();
  const path = await transcript(root, 'ro', [call('r', 'Read', { file_path: join(root, 'README.md') }), result('r', 'hi')]);
  for (const name of ['Read', 'Grep', 'Glob']) {
    const response = await postToolUseHook(root, tool('ro', name, { file_path: 'x' }), { now });
    assert.deepEqual([response.exitCode, response.stdout], [0, '']);
  }
  const before = [await read(root, 'events.jsonl'), await read(root, 'inbox.jsonl')];
  const response = await stop(root, 'ro', path);
  assert.equal(response.stdout, '', 'no extra turn requested');
  assert.equal((await sessionState(root, 'ro')).material_work_unrecorded, undefined);
  assert.deepEqual([await read(root, 'events.jsonl'), await read(root, 'inbox.jsonl')], before);

  // The same Stop without any post-tool-use events is byte-identical.
  const other = await stop(root, 'ro2', await transcript(root, 'ro2', [call('r', 'Read', { file_path: 'x' }), result('r', 'hi')]));
  assert.equal(other.stdout, response.stdout);
});

test('a failure that passes after edits is accepted directly with file evidence', async () => {
  const root = await repo();
  const path = await failFixTranscript(root, 'ff');
  await postToolUseHook(root, tool('ff', 'Edit', { file_path: join(root, 'app.js') }), { now });
  const state = await sessionState(root, 'ff');
  assert.equal(state.material_work_unrecorded, true);
  assert.deepEqual(state.material_reasons, ['edit:edit']);
  const response = await stop(root, 'ff', path, { requestFollowUp: false });
  assert.equal(response.stdout, '');
  const accepted = (await records(root, 'events.jsonl')).filter((record) => record.tags?.includes('session-verified'));
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0].type, 'result');
  assert.equal(accepted[0].accepted_by, 'agent-direct');
  assert.match(accepted[0].subject, /^fix: node check\.mjs/);
  assert.ok(accepted[0].evidence.some((entry) => entry.kind === 'file' && entry.ref === 'app.js'));
  assert.equal((await sessionState(root, 'ff')).material_work_unrecorded, false);
});

test('reading recorded work again after a failed checkpoint does not ask to record it', async () => {
  const root = await repo();
  const path = await failFixTranscript(root, 'again');
  await postToolUseHook(root, tool('again', 'Edit', { file_path: join(root, 'app.js') }), { now });
  await stop(root, 'again', path, { requestFollowUp: false });
  const recorded = await sessionState(root, 'again');
  assert.equal(recorded.material_work_unrecorded, false);
  // What a failed checkpoint leaves behind: the same lines are still to be read.
  await updateHookSession(root, 'again', (entry) => ({
    ...entry, size: 0, offset: 0, transcript_path: path, checkpoint_write: { path, start: 0, size: recorded.size },
  }), { now });
  await appendFile(path, `${line('user', 'thanks')}\n`);
  const response = await stop(root, 'again', path, { requestFollowUp: false, captureNudge: true });
  assert.equal(response.stdout, '');
  assert.equal((await sessionState(root, 'again')).material_work_unrecorded, false);
});

test('without git state (untrusted user-level hooks) nothing is accepted directly: captures are queued', async () => {
  const root = await repo();
  const path = await failFixTranscript(root, 'ug');
  await postToolUseHook(root, tool('ug', 'Edit', { file_path: join(root, 'app.js') }), { now, gitState: false });
  await postToolUseHook(root, tool('ug', 'Bash', { command: 'git commit -m x' }), { now, gitState: false });
  assert.equal((await sessionState(root, 'ug')).session_base_head, undefined, 'no git runs for an untrusted caller');
  await stop(root, 'ug', path, { requestFollowUp: false, collectGitState: false });
  const accepted = (await records(root, 'events.jsonl')).filter((record) => record.tags?.includes('session-verified'));
  assert.equal(accepted.length, 0);
  assert.match(await read(root, 'inbox.jsonl'), /fix: node check\.mjs/);
});

test('commits made after the base head become one accepted result citing the commit', async () => {
  const root = await repo();
  await postToolUseHook(root, tool('cm', 'Edit', { file_path: join(root, 'a.txt') }), { now });
  await writeFile(join(root, 'a.txt'), 'a\n');
  await git(root, 'add', '.');
  await git(root, 'commit', '-qm', 'feat: add a');
  const head = (await git(root, 'rev-parse', 'HEAD')).stdout.trim();
  await postToolUseHook(root, tool('cm', 'Bash', { command: 'git commit -m "feat: add a"' }, { tool_response: { exit_code: 0 } }), { now });
  const path = await transcript(root, 'cm', [call('r', 'Read', { file_path: 'a.txt' }), result('r', 'a')]);
  await stop(root, 'cm', path, { requestFollowUp: false });
  const accepted = (await records(root, 'events.jsonl')).filter((record) => record.tags?.includes('session-verified'));
  assert.equal(accepted.length, 1);
  assert.match(accepted[0].subject, /^session commits: /);
  assert.match(accepted[0].statement, /feat: add a/);
  assert.deepEqual(accepted[0].evidence.map((entry) => [entry.kind, entry.ref]), [['commit', head]]);
});

test('a pull with no ORIG_HEAD records no base, so upstream commits are never claimed', async () => {
  const root = await repo();
  // The first material event is a pull: HEAD~1 would be an upstream commit.
  await git(root, 'commit', '-q', '--allow-empty', '-m', 'upstream work');
  await postToolUseHook(root, tool('pl', 'Bash', { command: 'git pull --ff-only' }, { tool_response: { exit_code: 0 } }), { now });
  const state = await sessionState(root, 'pl');
  assert.equal(state.material_work_unrecorded, true);
  assert.equal(state.session_base_head, undefined, 'no base without ORIG_HEAD');
  const path = await transcript(root, 'pl', [call('r', 'Read', { file_path: 'README.md' }), result('r', 'hi')]);
  await stop(root, 'pl', path, { requestFollowUp: false });
  const accepted = (await records(root, 'events.jsonl')).filter((record) => record.tags?.includes('session-verified'));
  assert.equal(accepted.length, 0, 'upstream commits are not recorded as this session\'s work');
});

test('unverifiable evidence is queued as a candidate, never accepted', async () => {
  const root = await repo();
  const path = await failFixTranscript(root, 'uv');
  await postToolUseHook(root, tool('uv', 'Edit', { file_path: join(root, 'app.js') }), { now });
  await rm(join(root, 'app.js'));
  await stop(root, 'uv', path, { requestFollowUp: false });
  assert.equal((await records(root, 'events.jsonl')).filter((record) => record.tags?.includes('session-verified')).length, 0);
  const queued = (await records(root, 'inbox.jsonl')).filter((record) => record.tags?.includes('session-verified'));
  assert.equal(queued.length, 1);
  assert.equal((await sessionState(root, 'uv')).material_work_unrecorded, true, 'still unrecorded');
});

test('a successful record command clears the flag and Stop sends no nudge', async () => {
  const root = await repo();
  await postToolUseHook(root, tool('rc', 'Write', { file_path: 'x' }), { now });
  const failed = await postToolUseHook(root, tool('rc', 'Bash', { command: 'mnema record --type result' }, { tool_response: { exit_code: 1 } }), { now });
  assert.equal(failed.stdout, '');
  assert.equal((await sessionState(root, 'rc')).material_work_unrecorded, true, 'a failed record does not clear it');
  const ok = await postToolUseHook(root, tool('rc', 'Bash', { command: 'aw-memory close-session --summary x' }, { tool_response: { exit_code: 0 } }), { now });
  assert.equal(ok.stdout, '');
  const state = await sessionState(root, 'rc');
  assert.equal(state.material_work_unrecorded, false);
  assert.ok(state.recorded_at);
  const path = await transcript(root, 'rc', [call('r', 'Read', { file_path: 'x' }), result('r', 'x')]);
  assert.equal((await stop(root, 'rc', path)).stdout, '');
});

test('the nudge appears once per session, can be disabled, and is short', async () => {
  const root = await repo();
  const path = await transcript(root, 'nd', [call('r', 'Read', { file_path: 'x' }), result('r', 'x')]);
  await postToolUseHook(root, tool('nd', 'Write', { file_path: 'x' }), { now });
  const optOut = await stop(root, 'nd', path, { env: { ...process.env, MNEMA_CAPTURE_NUDGE: '0' } });
  assert.equal(optOut.stdout, '');
  await writeFile(path, `${await readFile(path, 'utf8')}${line('assistant', [{ type: 'text', text: 'more' }])}\n`);
  const first = await stop(root, 'nd', path);
  const body = JSON.parse(first.stdout);
  assert.equal(body.decision, 'block');
  assert.ok(body.reason.length <= 300);
  assert.match(body.reason, /record/);
  await writeFile(path, `${await readFile(path, 'utf8')}${line('assistant', [{ type: 'text', text: 'again' }])}\n`);
  assert.equal((await stop(root, 'nd', path)).stdout, '', 'never twice');
});

test('pre-compact with material work captures, exits 0, and never nudges', async () => {
  const root = await repo();
  const path = await failFixTranscript(root, 'pc');
  await postToolUseHook(root, tool('pc', 'Edit', { file_path: join(root, 'app.js') }), { now });
  const response = await preCompactHook(root, { session_id: 'pc', transcript_path: path, cwd: root }, { now, evidenceDir: root, instructions: false, backgroundLocal: true, recover: false });
  assert.equal(response.exitCode, 0);
  assert.equal(response.stdout, '');
  assert.equal((await records(root, 'events.jsonl')).filter((record) => record.tags?.includes('session-verified')).length, 1);
  assert.equal((await sessionState(root, 'pc')).capture_nudged, undefined);
});
