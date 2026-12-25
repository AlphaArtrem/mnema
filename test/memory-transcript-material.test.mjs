// Material work read from the transcript (Claude, Codex and Cursor install no
// post-tool-use hook): parser tracking, Stop capture nudge and subagent-stop.
import { spawnSync, execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { isRecordCommand, parseTranscript } from '../lib/memory/transcript.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { readHookState } from '../lib/memory/hook-state.mjs';
import { ensureShim } from '../lib/memory/hook-install.mjs';

process.env.MNEMA_DISCOVERY = 'off';
const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const dirs = [];
test.after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

const jsonl = (lines) => `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`;
const claudeUse = (id, name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
const claudeResult = (id, isError = false) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: isError ? 'fatal: nope' : 'ok' }] } });
const claudeEdit = (id = 'e1') => [claudeUse(id, 'Edit', { file_path: '/p/a.js' }), claudeResult(id)];
const claudeShell = (id, command, isError = false) => [claudeUse(id, 'Bash', { command }), claudeResult(id, isError)];
const fullMaterial = (lines, root = null) => parseTranscript(jsonl(lines), { root }).material;
const material = (lines) => {
  const { commitOnly: _commitOnly, ...rest } = fullMaterial(lines);
  return rest;
};

test('claude: edit is unrecorded; a later record clears it; a later edit sets it again', () => {
  assert.deepEqual(material(claudeEdit()), { unrecorded: true, recorded: false, reasons: ['edit:edit'] });
  const recorded = material([...claudeEdit(), ...claudeShell('r1', 'mnema record --kind note')]);
  assert.equal(recorded.unrecorded, false);
  assert.equal(recorded.recorded, true);
  assert.equal(material([...claudeEdit(), ...claudeShell('r1', 'aw-memory attempt "idea" --thread x --verdict confirmed')]).recorded, true);
  assert.equal(material([...claudeEdit(), ...claudeShell('r1', 'aw-memory attempt "idea" --thread x \\\n  --verdict confirmed')]).recorded, true);
  assert.equal(material([...claudeEdit(), ...claudeShell('r1', 'aw-memory attempt --thread x\nls')]).recorded, false, 'only lists');
  assert.equal(material([...claudeEdit(), claudeUse('t1', 'mcp__mnema__mnema_record', {})]).recorded, true);
  assert.equal(material([...claudeEdit(), claudeUse('t1', 'mcp__aw-memory__aw_memory_record', {})]).recorded, true);
  const after = material([claudeUse('t1', 'mcp__mnema__mnema_record', {}), ...claudeEdit()]);
  assert.equal(after.unrecorded, true);
  assert.equal(after.recorded, false);
});

test('claude: a successful git commit is material, a failed one and reads are not', () => {
  assert.deepEqual(material(claudeShell('g1', 'git commit -m x')), { unrecorded: true, recorded: false, reasons: ['git:commit'] });
  assert.deepEqual(material(claudeShell('g1', 'git commit -m x', true)), { unrecorded: false, recorded: false, reasons: [] });
  const reads = material([claudeUse('r1', 'Read', { file_path: '/p/a.js' }), claudeResult('r1'), ...claudeShell('s1', 'git status')]);
  assert.deepEqual(reads, { unrecorded: false, recorded: false, reasons: [] });
});

const codexLine = (payload) => ({ type: 'response_item', payload });
const codexPatch = (id) => [
  codexLine({ type: 'custom_tool_call', name: 'apply_patch', call_id: id, input: '*** Begin Patch\n*** Update File: a.js\n@@\n-a\n+b\n*** End Patch\n' }),
  codexLine({ type: 'custom_tool_call_output', call_id: id, output: 'Exit code: 0\nok' }),
];
const codexExec = (id, cmd, code) => [
  codexLine({ type: 'function_call', name: 'exec_command', call_id: id, arguments: JSON.stringify({ cmd }) }),
  codexLine({ type: 'function_call_output', call_id: id, output: `Process exited with code ${code}\nout` }),
];

test('codex: apply_patch and git commit are material; record command clears; failed commit is not', () => {
  assert.equal(material(codexPatch('p1')).unrecorded, true);
  assert.equal(material(codexExec('c1', 'git commit -m x', 0)).unrecorded, true);
  assert.equal(material(codexExec('c1', 'git commit -m x', 1)).unrecorded, false);
  assert.equal(material([...codexPatch('p1'), ...codexExec('c2', 'mnema record --kind note', 0)]).recorded, true);
  assert.equal(material([...codexExec('c2', 'mnema record --kind note', 0), ...codexPatch('p1')]).unrecorded, true);
  assert.equal(material(codexExec('c1', 'ls', 0)).unrecorded, false);
});

const cursorUse = (name, input) => ({ role: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } });

test('cursor: calls without results count as made', () => {
  assert.equal(material([cursorUse('StrReplace', { path: '/p/a.js' })]).unrecorded, true);
  assert.equal(material([cursorUse('Shell', { command: 'git commit -m x' })]).unrecorded, true);
  assert.equal(material([cursorUse('Read', { path: '/p/a.js' })]).unrecorded, false);
  const done = material([cursorUse('Write', { path: '/p/a.js' }), cursorUse('Shell', { command: 'aw-memory record --kind note' })]);
  assert.deepEqual([done.unrecorded, done.recorded], [false, true]);
});

// Copilot CLI's apply_patch sends the raw patch text as its arguments.
const copilotStart = (id, toolName, args) => ({ type: 'tool.execution_start', data: { toolCallId: id, toolName, arguments: args } });
const copilotDone = (id, success = true) => ({ type: 'tool.execution_complete', data: { toolCallId: id, success, result: { content: success ? 'ok' : '' } } });
test('copilot: apply_patch with raw patch text is an edit; a failed patch is not', () => {
  const patch = '*** Begin Patch\n*** Update File: /p/a.txt\n@@\n-alpha\n+delta\n*** End Patch\n';
  const parsed = parseTranscript(jsonl([copilotStart('c1', 'apply_patch', patch), copilotDone('c1')]));
  assert.equal(parsed.material.unrecorded, true);
  assert.deepEqual(parsed.material.reasons, ['edit:apply_patch']);
  assert.deepEqual(parsed.files, ['/p/a.txt']);
  const failed = parseTranscript(jsonl([copilotStart('c2', 'apply_patch', patch), copilotDone('c2', false)]));
  assert.equal(failed.material.unrecorded, false);
});

test('git and record patterns: only command-start git writes count; listing attempts is not a record', () => {
  for (const command of ['git merge-base HEAD origin/main', 'grep -n "git commit" notes.txt', 'echo git commitish']) {
    assert.equal(material(claudeShell('g', command)).unrecorded, false, command);
  }
  for (const command of ['git commit -qm x', 'cd repo && git commit -m x', 'git -c core.hooksPath=/dev/null commit -m x', 'git -C /r merge feat', 'git --no-pager commit -m x', 'git -P -C /r rebase main', 'git --git-dir=/r/.git --work-tree=/r commit -m x']) {
    assert.equal(material(claudeShell('g', command)).unrecorded, true, command);
  }
  assert.equal(material([...claudeEdit(), ...claudeShell('a', 'aw-memory attempt --thread x')]).unrecorded, true, 'listing attempts records nothing');
  assert.equal(material([...claudeEdit(), ...claudeShell('a', 'aw-memory attempt "idea" --thread x --verdict confirmed --result n')]).unrecorded, false);
});

async function repo() {
  const root = await mkdtemp(join(tmpdir(), 'mnema-material-'));
  dirs.push(root);
  const git = (...args) => execFile('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: root });
  await git('init', '-q');
  await writeFile(join(root, 'README.md'), 'hi\n');
  await git('add', '.');
  await git('commit', '-qm', 'init');
  await initMemoryProject(root, { now: new Date('2026-12-15T10:00:00Z'), setup: false });
  return root;
}

function hook(root, event, input, flags = []) {
  const env = { ...process.env, MNEMA_SCHEDULE: 'off', MNEMA_DISCOVERY: 'off' };
  delete env.CLAUDE_PROJECT_DIR;
  delete env.MNEMA_BIN;
  delete env.MNEMA_CAPTURE_NUDGE;
  const result = spawnSync(process.execPath, [cliPath, 'hook', event, ...flags, '--root', root], { cwd: root, env, input: JSON.stringify(input), encoding: 'utf8' });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

test('stop: an edit with no record nudges once, without any post-tool-use call', async () => {
  const root = await repo();
  const transcript = join(root, 't.jsonl');
  await writeFile(transcript, jsonl(claudeEdit()));
  const input = { session_id: 's1', transcript_path: transcript, hook_event_name: 'Stop' };
  const first = hook(root, 'stop', input);
  assert.equal(first.code, 0);
  assert.equal(JSON.parse(first.stdout).decision, 'block');
  await writeFile(transcript, jsonl([...claudeEdit(), ...claudeEdit('e2')]));
  const second = hook(root, 'stop', input);
  assert.equal(second.stdout.includes('"decision":"block"'), false);
});

test('stop: an edit followed by a record does not nudge', async () => {
  const root = await repo();
  const transcript = join(root, 't.jsonl');
  await writeFile(transcript, jsonl([...claudeEdit(), ...claudeShell('r1', 'mnema record --kind note')]));
  const result = hook(root, 'stop', { session_id: 's2', transcript_path: transcript, hook_event_name: 'Stop' });
  assert.equal(result.stdout.includes('"decision":"block"'), false);
});

test('stop: a record seen in the transcript clears a saved flag, so a later Stop does not nudge', async () => {
  const root = await repo();
  const transcript = join(root, 't.jsonl');
  const input = { session_id: 's3', transcript_path: transcript, hook_event_name: 'Stop' };
  await writeFile(transcript, jsonl(claudeEdit()));
  // Another Stop hook already continued this run: the flag is saved, no nudge.
  assert.equal(hook(root, 'stop', { ...input, stop_hook_active: true }).stdout.includes('"decision":"block"'), false);
  await writeFile(transcript, jsonl([...claudeEdit(), ...claudeShell('r1', 'mnema record --kind note')]));
  assert.equal(hook(root, 'stop', input).stdout.includes('"decision":"block"'), false);
  await writeFile(transcript, jsonl([...claudeEdit(), ...claudeShell('r1', 'mnema record --kind note'), claudeUse('rd', 'Read', { file_path: '/p/a.js' }), claudeResult('rd')]));
  assert.equal(hook(root, 'stop', input).stdout.includes('"decision":"block"'), false, 'no nudge after the agent recorded');
});

test('subagent-stop: transcript edit blocks once; reads, missing file and stop_hook_active stay silent', async () => {
  const root = await repo();
  const edited = join(root, 'agent-edit.jsonl');
  const reads = join(root, 'agent-read.jsonl');
  // As Claude Code writes a subagent's own file: every line is marked isSidechain.
  const sidechain = (lines) => jsonl(lines.map((line) => ({ ...line, isSidechain: true, agentId: 'a3' })));
  await writeFile(edited, sidechain(claudeEdit()));
  assert.equal(parseTranscript(sidechain(claudeEdit())).material.unrecorded, false, 'not work of the main session');
  await writeFile(reads, jsonl([claudeUse('r1', 'Read', { file_path: '/p/a.js' }), claudeResult('r1')]));
  const stop = (agent, path, extra = {}) => hook(root, 'subagent-stop', { session_id: 's3', hook_event_name: 'SubagentStop', agent_id: agent, agent_transcript_path: path, ...extra });
  assert.equal(stop('a1', reads).stdout, '');
  assert.equal(stop('a2', join(root, 'missing.jsonl')).stdout, '');
  assert.equal(stop('a3', edited, { stop_hook_active: true }).stdout, '');
  const first = stop('a3', edited);
  assert.equal(JSON.parse(first.stdout).decision, 'block');
  assert.match(JSON.parse(first.stdout).reason, /full final report again/, 'the parent gets only the last message');
  assert.equal(stop('a3', edited).stdout, '');
  const recorded = join(root, 'agent-recorded.jsonl');
  await writeFile(recorded, sidechain([...claudeEdit(), ...claudeShell('r1', 'aw-memory attempt "x" --thread t --verdict confirmed')]));
  assert.equal(stop('a4', recorded).stdout, '', 'it recorded its work');
});

test('subagent-stop from a user-level hook names the installed CLI, never the project shim', async () => {
  const root = await repo();
  // A project shim exists: trusted hooks would name it; user-level hooks must not.
  await ensureShim(root);
  // Copilot CLI (the user-level app with SubagentStop) sends no agent transcript:
  // its postToolUse flags the subagent's own work.
  const post = hook(root, 'post-tool-use', { sessionId: 's9', agentId: 'u1', agentType: 'general-purpose', cwd: root, toolName: 'create', toolArgs: JSON.stringify({ path: join(root, 'scripts', 'x.sh') }), toolResult: { resultType: 'success' } }, ['--copilot-user']);
  assert.equal(post.code, 0);
  const result = hook(root, 'subagent-stop', { session_id: 's9', hook_event_name: 'SubagentStop', agent_id: 'u1', agent_type: 'general-purpose', cwd: root }, ['--copilot-user']);
  assert.equal(result.code, 0);
  const out = JSON.parse(result.stdout);
  assert.equal(out.decision, 'block');
  assert.equal(out.reason.includes(root) || /\.mnema\/bin|\.aw\/bin/.test(out.reason), false);
});

// cursor-agent -p fires sessionEnd but never stop, so session-end must capture.
test('cursor session-end: a headless edit is captured and flagged, and the hook answers {}', async () => {
  const root = await repo();
  const transcript = join(root, 'cursor.jsonl');
  await writeFile(transcript, jsonl([cursorUse('StrReplace', { path: join(root, 'a.js') })]));
  const input = { session_id: 'c1', conversation_id: 'c1', transcript_path: transcript, hook_event_name: 'sessionEnd', reason: 'completed', workspace_roots: [root] };
  const result = hook(root, 'session-end', input, ['--cursor']);
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.stdout), {});
  const sessions = Object.values((await readHookState(root)).sessions);
  const entry = sessions.find((session) => session.transcript_path === transcript);
  assert.ok(entry, 'session-end saved capture state for the Cursor transcript');
  assert.equal(entry.event, 'session-end');
  assert.equal(entry.material_work_unrecorded, true);
});

// Interactive Cursor fires stop and then sessionEnd for the same session.
test('cursor stop then session-end: the unchanged transcript is not captured twice', async () => {
  const root = await repo();
  const transcript = join(root, 'cursor2.jsonl');
  await writeFile(transcript, jsonl([cursorUse('StrReplace', { path: join(root, 'a.js') })]));
  const input = { session_id: 'c2', conversation_id: 'c2', transcript_path: transcript, workspace_roots: [root] };
  assert.equal(hook(root, 'stop', { ...input, hook_event_name: 'stop' }, ['--cursor']).code, 0);
  const before = Object.values((await readHookState(root)).sessions).find((s) => s.transcript_path === transcript);
  const end = hook(root, 'session-end', { ...input, hook_event_name: 'sessionEnd' }, ['--cursor']);
  assert.equal(end.code, 0);
  assert.deepEqual(JSON.parse(end.stdout), {});
  const after = Object.values((await readHookState(root)).sessions).find((s) => s.transcript_path === transcript);
  assert.equal(after.captured_at, before.captured_at, 'session-end skipped the unchanged transcript');
});

test('a memory write is recognised by what the command runs, not by words in it', () => {
  const yes = ['aw-memory record trap --subject x', 'cd p && .aw/bin/aw-memory close-session --summary x', 'node bin/mnema.mjs record result --subject x',
    'AW=.aw/bin/aw-memory; $AW attempt "x" --verdict confirmed', 'aw-memory handoff --stdin <<E\nStage: x\nE', 'aw-memory handoff "Next command: x"'];
  const no = ['aw-memory search "how to record a trap"', 'echo "aw-memory record trap"', 'grep -rn "mnema record" src', 'aw-memory record --help',
    'aw-memory handoff', 'aw-memory handoff --check', 'aw-memory attempt --thread x', 'aw-memory stage "parser"', 'git commit -m "mnema record fixes"'];
  for (const command of yes) assert.equal(isRecordCommand(command), true, command);
  for (const command of no) assert.equal(isRecordCommand(command), false, command);
});

test('a commit after the record is no new work; a commit alone says so', () => {
  const record = claudeShell('r1', 'mnema record result --subject x');
  assert.equal(fullMaterial([...claudeEdit(), ...record, ...claudeShell('g1', 'git commit -m x')]).unrecorded, false);
  assert.equal(fullMaterial([...claudeEdit(), ...record, ...claudeEdit('e2'), ...claudeShell('g1', 'git commit -m x')]).unrecorded, true);
  assert.equal(fullMaterial(claudeShell('g1', 'git commit -m x')).commitOnly, true);
  assert.equal(fullMaterial([...claudeEdit(), ...claudeShell('g1', 'git commit -m x')]).commitOnly, false);
});

test('edits in temporary and Claude plan folders are not project work', () => {
  const edit = (path) => [claudeUse('e1', 'Write', { file_path: path }), claudeResult('e1')];
  const root = join(tmpdir(), 'project');
  for (const path of [join(tmpdir(), 'x.py'), '/tmp/x.py', '/private/tmp/x.py', join(homedir(), '.claude', 'plans', 'p.md')]) {
    const parsed = parseTranscript(jsonl(edit(path)), { root });
    assert.deepEqual([parsed.material.unrecorded, parsed.files], [false, []], path);
  }
  for (const path of [join(root, 'a.js'), '/other/repo/a.js']) assert.equal(fullMaterial(edit(path), root).unrecorded, true, path);
});

test('codex: a command that is still running is neither a pass nor a failure until its result arrives', () => {
  const start = [
    codexLine({ type: 'function_call', name: 'exec_command', call_id: 'c1', arguments: JSON.stringify({ cmd: 'npm test' }) }),
    codexLine({ type: 'function_call_output', call_id: 'c1', output: 'Process running with session ID 7\nOutput:\nstarting' }),
  ];
  const poll = (code) => [
    codexLine({ type: 'function_call', name: 'write_stdin', call_id: 'c2', arguments: JSON.stringify({ session_id: 7, chars: '' }) }),
    codexLine({ type: 'function_call_output', call_id: 'c2', output: `Process exited with code ${code}\nOutput:\nFAIL db.test.js` }),
  ];
  const parse = (lines) => parseTranscript(jsonl(lines));
  assert.deepEqual([parse(start).failures, parse(start).passed], [[], []]);
  assert.deepEqual(parse([...start, ...poll(1)]).failures.map(({ command }) => command), ['npm test']);
  assert.deepEqual(parse([...start, ...poll(0)]).passed, ['npm test']);
});

test('a failed chain names no command, setup beside one command does not hide it, and npm banners are not the error', () => {
  const failed = (command, content) => parseTranscript(jsonl([
    claudeUse('c1', 'Bash', { command }), { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'c1', is_error: true, content }] } },
  ])).failures;
  const output = 'Exit code 1\n> demo@1.0.0 test\n> node --test\nError: db is down';
  assert.deepEqual(failed('npm run lint && npm test', output), []);
  assert.deepEqual(failed('cd app && npm test 2>&1 | tail -5', output).map(({ error }) => error), ['Error: db is down']);
});
