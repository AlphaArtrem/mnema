// Lean hooks (review slice S4): oversized hook input still guarded, a guard
// failure surfaced to the agent, a capped hook.log, an incremental Stop hook,
// focused attempts cards, shorter resume/compact cards, the worktree capture
// notice, task-notification prompts ignored by the docs detector, guard
// warnings per subagent, and a small compact hook-state.
import { execFile as execFileCallback, spawnSync } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { defaultPolicy } from '../lib/memory/policy.mjs';
import { writeAttempt } from '../lib/memory/attempts.mjs';
import { HOOK_LOG_FILENAME, slimHookInput } from '../lib/memory/hooks.mjs';
import { HOOK_STATE_FILENAME, QUERY_VECTOR_FILENAME, QUERY_VECTOR_LIMIT, readHookState, readQueryVector, rememberQueryVector, updateHookSession } from '../lib/memory/hook-state.mjs';

process.env.MNEMA_DISCOVERY = 'off';
process.env.MNEMA_USER_SETTINGS = '/nonexistent/mnema-user-settings.json';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const T0 = '2026-09-01T10:00:00Z';

function cleanEnv() {
  const env = { ...process.env, MNEMA_SCHEDULE: 'off' };
  delete env.CLAUDE_PROJECT_DIR;
  delete env.MNEMA_BIN;
  return env;
}

function runHook(event, input, { cwd = fromRepoRoot(), root } = {}) {
  const args = [cliPath, 'hook', event, ...(root ? ['--root', root] : [])];
  const result = spawnSync(process.execPath, args, { cwd, env: cleanEnv(), input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

async function cli(args, { cwd = fromRepoRoot() } = {}) {
  const extra = args[0] === 'init' ? ['--schedule', 'none'] : [];
  try {
    return { code: 0, ...(await execFile(process.execPath, [cliPath, ...args, ...extra], { cwd, env: cleanEnv() })) };
  } catch (error) {
    if (typeof error.code !== 'number') throw error;
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

async function git(cwd, args) {
  return execFile('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, env: cleanEnv() });
}

const exportTrap = {
  schema_version: 'project-memory.event.v1',
  id: 'mem_lean_export_trap',
  type: 'trap',
  scope: 'project',
  subject: 'mem lean export trap',
  statement: 'Writing to data/live/export.csv overwrites the only copy of the live export.',
  status: 'accepted',
  valid_from: T0,
  valid_until: null,
  supersedes: [],
  superseded_by: [],
  evidence: [{ kind: 'file', ref: 'docs/export.md', quote: 'cited source', observed_at: T0 }],
  confidence: 'high',
  review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: T0 },
  tags: [],
  created_by: 'human',
  created_at: T0,
};

async function project({ events = [exportTrap], policy, gitInit = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-lean-'));
  if (gitInit) {
    await git(root, ['init', '-q', '-b', 'main']);
    await git(root, ['commit', '-q', '--allow-empty', '-m', 'init']);
  }
  assert.equal((await cli(['init', '--root', root])).code, 0);
  const dir = join(root, '.mnema');
  await writeFile(join(dir, 'events.jsonl'), events.map((record) => `${JSON.stringify(record)}\n`).join(''), 'utf8');
  if (policy) await writeFile(join(dir, 'policy.yaml'), JSON.stringify({ ...defaultPolicy(), ...policy }, null, 2), 'utf8');
  return root;
}

const memoryDir = (root) => join(root, '.mnema');
const hookLog = (root) => readFile(join(memoryDir(root), 'cache', HOOK_LOG_FILENAME), 'utf8').catch(() => '');
const context = (stdout, event) => {
  const body = JSON.parse(stdout);
  assert.equal(body.hookSpecificOutput.hookEventName, event);
  return body.hookSpecificOutput.additionalContext;
};

function toolCall(root, tool, toolInput, extra = {}) {
  return { session_id: 'sess-1', transcript_path: join(root, 'transcript.jsonl'), cwd: root, hook_event_name: 'PreToolUse', tool_name: tool, tool_input: toolInput, ...extra };
}

// ---------------------------------------------------------------------------
// 1. Oversized hook input

test('a Write larger than 1 MiB is still guarded, and the hook never reports malformed input', async () => {
  const root = await project({ policy: { mode: 'block-capable', record_outcomes: { ...defaultPolicy().record_outcomes, trap: 'block' } } });
  const content = 'x'.repeat(1.1 * 1024 * 1024);
  const blocked = runHook('pre-tool-use', toolCall(root, 'Write', { file_path: join(root, 'data', 'live', 'export.csv'), content }));
  assert.equal(blocked.code, 2, blocked.stderr);
  assert.match(blocked.stderr, /mem_lean_export_trap/);
  assert.doesNotMatch(await hookLog(root), /invalid hook input/);

  const allowed = runHook('pre-tool-use', toolCall(root, 'Write', { file_path: join(root, 'src', 'big.txt'), content }));
  assert.deepEqual([allowed.code, allowed.stderr], [0, '']);
});

test('an oversized Bash command and apply_patch keep the parts the guard reads', async () => {
  const root = await project({ policy: { mode: 'block-capable', blocked_commands: ['rm -rf *'] } });
  const command = `rm -rf build # ${'y'.repeat(1.2 * 1024 * 1024)}`;
  const bash = runHook('pre-tool-use', toolCall(root, 'Bash', { command }));
  assert.equal(bash.code, 2, bash.stderr);

  const trapRoot = await project({ policy: { mode: 'block-capable', record_outcomes: { ...defaultPolicy().record_outcomes, trap: 'block' } } });
  const patch = ['*** Begin Patch', '*** Update File: data/live/export.csv', '@@', ...Array.from({ length: 30000 }, (_, index) => `+line ${index} ${'z'.repeat(40)}`), '*** End Patch'].join('\n');
  const applied = runHook('pre-tool-use', toolCall(trapRoot, 'apply_patch', { input: patch }));
  assert.equal(applied.code, 2, applied.stderr);
});

// ---------------------------------------------------------------------------
// 2. Guard failure is visible

test('a guard failure is shown to the agent once per session and the action is still allowed', async () => {
  const root = await project();
  await appendFile(join(memoryDir(root), 'events.jsonl'), '{"broken": true}\n', 'utf8');
  const first = runHook('pre-tool-use', toolCall(root, 'Bash', { command: 'ls' }));
  assert.equal(first.code, 0);
  const text = context(first.stdout, 'PreToolUse');
  assert.match(text, /^mnema guard unavailable: .+; run `.*validate`/);
  assert.ok(text.length < 400);
  const again = runHook('pre-tool-use', toolCall(root, 'Bash', { command: 'ls -la' }));
  assert.deepEqual([again.code, again.stdout], [0, ''], 'shown once per session');
  const other = runHook('pre-tool-use', toolCall(root, 'Bash', { command: 'ls' }, { session_id: 'sess-2' }));
  assert.match(context(other.stdout, 'PreToolUse'), /guard unavailable/);
  assert.match(await hookLog(root), /guard failed/);
});

// ---------------------------------------------------------------------------
// 3. hook.log lines

test('hook.log lines are capped near 2 KB and repeated codes are counted', async () => {
  const root = await project();
  const broken = Array.from({ length: 3000 }, (_, index) => `{"broken": ${index}}`).join('\n');
  await appendFile(join(memoryDir(root), 'events.jsonl'), `${broken}\n`, 'utf8');
  runHook('pre-tool-use', toolCall(root, 'Bash', { command: 'ls' }));
  const lines = (await hookLog(root)).split('\n').filter(Boolean);
  assert.ok(lines.length > 0);
  for (const line of lines) assert.ok(Buffer.byteLength(line) <= 2100, `line of ${Buffer.byteLength(line)} bytes`);
  assert.match(lines.find((line) => /guard failed/.test(line)), /×\d+/);
});

// ---------------------------------------------------------------------------
// 4. Stop hook: incremental transcript

function claudeLine(type, content) {
  return JSON.stringify({ type, isSidechain: false, sessionId: 'sess-1', message: { role: type, content } });
}
const bashCall = (id, command) => claudeLine('assistant', [{ type: 'tool_use', id, name: 'Bash', input: { command } }]);
const toolResult = (id, content, isError = false) => claudeLine('user', [{ type: 'tool_result', tool_use_id: id, is_error: isError, content }]);
const failingBuild = (id) => [bashCall(id, 'npm run build'), toolResult(id, 'Exit code 1\nError: Cannot find module ./gen/schema.js', true)];
const stopInput = (root, path, extra = {}) => ({ session_id: 'sess-1', transcript_path: path, cwd: root, hook_event_name: 'Stop', stop_hook_active: false, ...extra });

async function inboxCount(root) {
  return (await readFile(join(memoryDir(root), 'inbox.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean).length;
}

test('Stop parses only the transcript lines added since its last run and keeps recurrence across runs', async () => {
  const root = await project({ policy: { auto_review: { ...defaultPolicy().auto_review, trigger: [] } } });
  const path = join(root, 'transcript.jsonl');
  await writeFile(path, `${[claudeLine('user', 'Fix the build.'), ...failingBuild('t1'), bashCall('t2', 'npm test'), toolResult('t2', 'ok')].join('\n')}\n`);
  assert.equal(runHook('stop', stopInput(root, path), { root }).code, 0);
  let state = await readHookState(root);
  assert.equal(state.sessions['sess-1'].offset, (await stat(path)).size, 'the byte offset is recorded');
  assert.equal(await inboxCount(root), 0, 'a single failure is only remembered');

  // The next turn fails the same way: one candidate, from the new lines only.
  await appendFile(path, `${[...failingBuild('t3'), claudeLine('assistant', [{ type: 'text', text: 'Still failing.' }])].join('\n')}\n`);
  assert.equal(runHook('stop', stopInput(root, path), { root }).code, 0);
  state = await readHookState(root);
  assert.equal(state.sessions['sess-1'].offset, (await stat(path)).size);
  assert.match(await hookLog(root), /claude transcript, new lines: 1 command\(s\)/, 'only the new command was parsed');
  assert.equal(await inboxCount(root), 1, 'the failure recurring across two Stops is captured once');

  // A turn with nothing new captures nothing and leaves the inbox alone.
  await appendFile(path, `${claudeLine('assistant', [{ type: 'text', text: 'Done.' }])}\n`);
  runHook('stop', stopInput(root, path), { root });
  assert.equal(await inboxCount(root), 1);
  assert.match((await hookLog(root)).trim().split('\n').at(-1), /captured 0 candidate\(s\), 0 already recorded/);
});

test('Stop re-reads the transcript when it shrank or a partial last line is pending', async () => {
  const root = await project({ policy: { auto_review: { ...defaultPolicy().auto_review, trigger: [] } } });
  const path = join(root, 'transcript.jsonl');
  await writeFile(path, `${failingBuild('t1').join('\n')}\n${bashCall('t9', 'npm run lint').slice(0, 20)}`);
  runHook('stop', stopInput(root, path), { root });
  const partial = await readHookState(root);
  assert.ok(partial.sessions['sess-1'].offset < (await stat(path)).size, 'a partial last line is left for the next run');

  await writeFile(path, `${failingBuild('t5').join('\n')}\n`);
  assert.equal(runHook('stop', stopInput(root, path), { root }).code, 0);
  assert.equal((await readHookState(root)).sessions['sess-1'].offset, (await stat(path)).size);
});

// ---------------------------------------------------------------------------
// 5. Focus

async function twoThreads(root) {
  await writeAttempt(root, { thread: 'alpha-speed', idea: 'Relay alpha path', verdict: 'disproved', result: 'slower by 30 ms' }, { now: new Date('2026-12-01T10:00:00Z') });
  await writeAttempt(root, { thread: 'beta-cache', idea: 'Warm beta cache', verdict: 'disproved', result: 'no gain' }, { now: new Date('2026-12-02T10:00:00Z') });
}

test('the session card focuses attempts on the current branch', async () => {
  const root = await project({ gitInit: true });
  await twoThreads(root);
  const plain = context(runHook('session-start', { source: 'startup', cwd: root }, { root }).stdout, 'SessionStart');
  assert.match(plain, /Warm beta cache/, 'without focus the newest thread is listed');
  await git(root, ['checkout', '-q', '-b', 'claude/alpha-speed']);
  const focused = context(runHook('session-start', { source: 'startup', cwd: root }, { root }).stdout, 'SessionStart');
  assert.match(focused, /Relay alpha path/);
  assert.doesNotMatch(focused, /Warm beta cache/);
});

test('the subagent card focuses attempts on the subagent prompt when the input has one', async () => {
  const root = await project({ gitInit: true });
  await twoThreads(root);
  await git(root, ['checkout', '-q', '-b', 'claude/alpha-speed']);
  const byBranch = context(runHook('subagent-start', { hook_event_name: 'SubagentStart', agent_id: 'a1', agent_type: 'scout', cwd: root }, { root }).stdout, 'SubagentStart');
  assert.match(byBranch, /Relay alpha path/);
  const byPrompt = context(runHook('subagent-start', { hook_event_name: 'SubagentStart', agent_id: 'a2', prompt: 'Measure the beta-cache warmup again', cwd: root }, { root }).stdout, 'SubagentStart');
  assert.match(byPrompt, /Warm beta cache/);
  assert.doesNotMatch(byPrompt, /Relay alpha path/);
});

// ---------------------------------------------------------------------------
// 6. Resume and compact cards

test('resume and compact cards say they replace the earlier copy and drop the status line', async () => {
  const root = await project();
  const pending = { ...exportTrap, id: 'mem_lean_pending', type: 'decision', subject: 'pending', statement: 'A pending candidate for the status line.', status: 'candidate', confidence: 'medium', review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null }, created_by: 'agent', evidence: [{ kind: 'conversation', ref: 'session-close:decisions[0]', quote: 'A pending candidate', observed_at: T0 }] };
  await appendFile(join(memoryDir(root), 'inbox.jsonl'), `${JSON.stringify(pending)}\n`, 'utf8');
  const startup = context(runHook('session-start', { source: 'startup', cwd: root }, { root }).stdout, 'SessionStart');
  assert.doesNotMatch(startup, /^Memory: /m, 'the volatile status line is not in the cached card');
  for (const source of ['resume', 'compact', 'clear']) {
    const text = context(runHook('session-start', { source, cwd: root }, { root }).stdout, 'SessionStart');
    // Upkeep can annotate missing evidence between hook invocations.
    const withoutFreshness = (card) => card.replace(/^(- mem lean export trap: .*) \[maybe stale\]$/m, '$1');
    if (source === 'compact') {
      // Compaction appends only its reminder after the same card.
      assert.ok(withoutFreshness(text).startsWith(withoutFreshness(startup).trimEnd()), 'compact card starts with the startup card');
      assert.match(withoutFreshness(text).slice(withoutFreshness(startup).trimEnd().length), /"Not yet in memory" section/);
    } else assert.equal(withoutFreshness(text), withoutFreshness(startup), `${source} card is identical to startup apart from freshness`);
  }
  const first = context(runHook('user-prompt-submit', { session_id: 'lean-6', prompt: 'go', cwd: root }, { root }).stdout, 'UserPromptSubmit');
  assert.match(first, /^Memory: .*candidates/m, 'the first prompt carries the status line');
  assert.equal(runHook('user-prompt-submit', { session_id: 'lean-6', prompt: 'again', cwd: root }, { root }).stdout, '', 'and only the first');
});

// ---------------------------------------------------------------------------
// 7. Linked worktree notice

test('a linked worktree without its own store routes reads and writes to the main checkout', async () => {
  const root = await project({ gitInit: true });
  const tree = `${root}-wt`;
  await git(root, ['worktree', 'add', '-q', '-b', 'feature-x', tree]);
  const inTree = runHook('session-start', { source: 'startup', cwd: tree }, { cwd: tree });
  const text = context(inTree.stdout, 'SessionStart');
  assert.match(text, /Linked worktree: reading and writing the main checkout's memory/i);
  assert.doesNotMatch(text, /capture is off/i);
  const main = context(runHook('session-start', { source: 'startup', cwd: root }, { cwd: root }).stdout, 'SessionStart');
  assert.doesNotMatch(main, /Linked worktree:/i);
});

// ---------------------------------------------------------------------------
// 8. Docs intent ignores wrappers

test('the docs-request detector ignores task-notification and system-reminder wrappers', async () => {
  const root = await project({ policy: { context: { docs_access: 'warn', human_docs: ['docs/**'] } } });
  const prompt = (text, session) => runHook('user-prompt-submit', { session_id: session, prompt: text, cwd: root, hook_event_name: 'UserPromptSubmit' }, { root });
  const wrapped = prompt('<task-notification>\n<summary>Agent finished: please read the docs and update the docs.</summary>\n</task-notification>', 's-wrap');
  assert.deepEqual([wrapped.code, wrapped.stdout], [0, '']);
  const reminder = prompt('<system-reminder>Read the docs before editing.</system-reminder>', 's-wrap');
  assert.deepEqual([reminder.code, reminder.stdout], [0, '']);
  assert.equal((await readHookState(root)).sessions['s-wrap']?.docs?.asked_at, undefined);
  const real = prompt('Please read the docs for this task.', 's-real');
  assert.match(context(real.stdout, 'UserPromptSubmit'), /asked for the project docs/);
});

// ---------------------------------------------------------------------------
// 9. Guard warnings per subagent

test('a guard warning the parent saw is shown again to a subagent, once', async () => {
  const root = await project();
  const edit = (extra) => runHook('pre-tool-use', toolCall(root, 'Edit', { file_path: join(root, 'data', 'live', 'export.csv'), old_string: 'a', new_string: 'b' }, extra));
  assert.match(context(edit({}).stdout, 'PreToolUse'), /mem_lean_export_trap/);
  assert.equal(edit({}).stdout, '', 'the parent sees it once');
  assert.match(context(edit({ agent_id: 'agent-7' }).stdout, 'PreToolUse'), /mem_lean_export_trap/, 'the subagent sees it');
  assert.equal(edit({ agent_id: 'agent-7' }).stdout, '', 'the subagent sees it once');
});

// ---------------------------------------------------------------------------
// 10. Compact hook-state and a separate query-vector cache

test('hook-state is compact JSON and query vectors live in their own bounded cache', async () => {
  const root = await project();
  await updateHookSession(root, 'sess-1', () => ({ captured_at: T0 }));
  for (let index = 0; index < QUERY_VECTOR_LIMIT + 3; index += 1) await rememberQueryVector(root, 'p', `cmd ${index}`, [index, 0.5]);
  const stateText = await readFile(join(memoryDir(root), 'cache', HOOK_STATE_FILENAME), 'utf8');
  assert.doesNotMatch(stateText, /\n {2}/, 'no pretty printing');
  assert.doesNotMatch(stateText, /query_vectors/);
  const vectors = JSON.parse(await readFile(join(memoryDir(root), 'cache', QUERY_VECTOR_FILENAME), 'utf8'));
  assert.equal(vectors.entries.length, QUERY_VECTOR_LIMIT);
  assert.equal(await readQueryVector(root, 'p', 'cmd 0'), null, 'least recently stored dropped');
  assert.deepEqual(await readQueryVector(root, 'p', `cmd ${QUERY_VECTOR_LIMIT + 2}`), [QUERY_VECTOR_LIMIT + 2, 0.5]);
  assert.equal((await readHookState(root)).sessions['sess-1'].captured_at, T0, 'session entries are kept');
});

test('an old hook-state with pretty-printed query vectors still loads', async () => {
  const root = await project();
  const old = { version: 1, sessions: { s: { captured_at: T0 } }, in_session_offers: {}, command_failures: {}, query_vectors: [{ provider: 'p', text: 'ls', vector: [1, 2] }] };
  await writeFile(join(memoryDir(root), 'cache', HOOK_STATE_FILENAME), JSON.stringify(old, null, 2));
  assert.equal((await readHookState(root)).sessions.s.captured_at, T0);
  await updateHookSession(root, 's', (entry) => ({ ...entry, event: 'stop' }));
  assert.doesNotMatch(await readFile(join(memoryDir(root), 'cache', HOOK_STATE_FILENAME), 'utf8'), /query_vectors/);
});

// ---------------------------------------------------------------------------
// Round 3: M4 (head and tail of an oversized command), L7, team files

test('a command over 1 MiB is kept whole, so a command anywhere in it is still guarded', async () => {
  const body = 'd'.repeat(1.2 * 1024 * 1024);
  const command = `cat > data.txt <<EOF\n${body}\nEOF\nrm -rf build`;
  const slim = slimHookInput({ tool_name: 'Bash', tool_input: { command } });
  assert.equal(slim.tool_input.command, command);
  // A command in the middle of a long input is not cut away.
  const middle = `cat > a <<EOF\n${'a'.repeat(700 * 1024)}\nEOF\nrm -rf mid\ncat > b <<EOF\n${'b'.repeat(700 * 1024)}\nEOF`;
  assert.equal(slimHookInput({ tool_name: 'Bash', tool_input: { command: middle } }).tool_input.command, middle);

  const root = await project({ policy: { mode: 'block-capable', blocked_commands: ['rm -rf *'] } });
  const blocked = runHook('pre-tool-use', toolCall(root, 'Bash', { command }));
  assert.equal(blocked.code, 2, blocked.stderr);
  const blockedMiddle = runHook('pre-tool-use', toolCall(root, 'Bash', { command: middle }));
  assert.equal(blockedMiddle.code, 2, blockedMiddle.stderr);
});

test('a turn larger than the tail window keeps the session\'s earlier edited files and failures', async () => {
  const root = await project({ policy: { auto_review: { ...defaultPolicy().auto_review, trigger: [] } } });
  const path = join(root, 'transcript.jsonl');
  const edit = [claudeLine('assistant', [{ type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: join(root, 'src', 'early.js') } }]), toolResult('e1', 'The file has been updated.')];
  await writeFile(path, `${[...edit, ...failingBuild('t1')].join('\n')}\n`);
  runHook('stop', stopInput(root, path), { root });
  // One huge turn (over the 16 MiB tail window), then the same failure again.
  const filler = claudeLine('assistant', [{ type: 'text', text: 'f'.repeat(1024 * 1024) }]);
  await appendFile(path, `${Array.from({ length: 17 }, () => filler).join('\n')}\n${failingBuild('t2').join('\n')}\n`);
  runHook('stop', stopInput(root, path), { root });
  const entry = (await readHookState(root)).sessions['sess-1'];
  assert.ok(entry.files.includes('src/early.js'), 'earlier edited files are kept');
  assert.equal(await inboxCount(root), 1, 'the failure from before the gap still counts');
});

test('session-start restores the committed team files and never fails on them', async () => {
  const root = await project({ gitInit: true });
  await rm(join(memoryDir(root), '.gitignore'), { force: true });
  const ok = runHook('session-start', { source: 'startup', cwd: root }, { root });
  assert.equal(ok.code, 0, ok.stderr);
  assert.ok((await stat(join(memoryDir(root), '.gitignore'))).isFile(), 'the team files are put back');

  const broken = await project({ gitInit: true });
  await rm(join(broken, '.gitattributes'), { force: true });
  await mkdir(join(broken, '.gitattributes', 'blocker'), { recursive: true });
  const result = runHook('session-start', { source: 'startup', cwd: broken }, { root: broken });
  assert.equal(result.code, 0);
  assert.match(context(result.stdout, 'SessionStart'), /mem lean export trap/, 'the card still goes out');
  assert.match(await hookLog(broken), /team files/);
});

// ---------------------------------------------------------------------------
// Round 4: N3 (no blind window for 4-8 KB commands), N10 (non-git projects)

test('a dangerous command in the middle of a 4-8 KB script is still guarded', async () => {
  const root = await project({ policy: { mode: 'block-capable', blocked_commands: ['rm -rf*'] } });
  const echoes = (count, tag) => Array.from({ length: count }, (_, index) => `echo ${tag} line ${index}`).join('\n');
  const command = `${echoes(200, 'a')}\nrm -rf zdir\n${echoes(250, 'b')}`;
  assert.ok(command.length > 6000 && command.length < 8000);
  const result = runHook('pre-tool-use', toolCall(root, 'Bash', { command }));
  assert.equal(result.code, 2, result.stderr);
});

test('session-start in a project that is not a git work tree logs no team-files warning', async () => {
  const root = await project();
  for (let round = 0; round < 2; round += 1) {
    const result = runHook('session-start', { source: 'startup', cwd: root }, { root });
    assert.equal(result.code, 0, result.stderr);
  }
  assert.doesNotMatch(await hookLog(root), /team files not ensured/);
});

test('tracked worktree store shadow notice is emitted once per session and recorded in hook-state and hook.log', async () => {
  const root = await project({ gitInit: true });
  const tree = `${root}-wt-tracked`;
  await git(root, ['worktree', 'add', '-q', '-b', 'feature-shadow', tree]);
  assert.equal(spawnSync(process.execPath, [fromRepoRoot('bin', 'mnema.mjs'), 'init', '--root', tree], {
    env: { ...process.env, MNEMA_SCHEDULE: 'off', MNEMA_DISCOVERY: 'off' },
    encoding: 'utf8',
  }).status, 0);
  await git(tree, ['add', '-f', '.mnema/events.jsonl']);
  await git(tree, ['commit', '-q', '-m', 'track worktree store']);

  const first = runHook('session-start', { source: 'startup', session_id: 's-shadow-1', cwd: tree }, { cwd: tree });
  assert.equal(first.code, 0, first.stderr);
  assert.doesNotMatch(context(first.stdout, 'SessionStart'), /Shadowed store in worktree/, 'the notice is a turn-0 note');
  const turn0 = runHook('user-prompt-submit', { session_id: 's-shadow-1', prompt: 'go', cwd: tree }, { cwd: tree });
  assert.match(context(turn0.stdout, 'UserPromptSubmit'), /Shadowed store in worktree .* is ignored; using main checkout store/);
  const stateAfterFirst = await readHookState(root);
  assert.equal(stateAfterFirst.sessions['s-shadow-1']?.worktree_shadow_noticed, true);
  assert.match(await hookLog(root), /Shadowed store in worktree/);

  // Same session on resume or second startup does not repeat the shadow notice.
  const resumed = runHook('session-start', { source: 'resume', session_id: 's-shadow-1', cwd: tree }, { cwd: tree });
  assert.doesNotMatch(context(resumed.stdout, 'SessionStart'), /Shadowed store in worktree/);
  const secondStart = runHook('session-start', { source: 'startup', session_id: 's-shadow-1', cwd: tree }, { cwd: tree });
  assert.doesNotMatch(context(secondStart.stdout, 'SessionStart'), /Shadowed store in worktree/);

  // A new session sees the shadow notice once.
  const otherSession = runHook('session-start', { source: 'startup', session_id: 's-shadow-2', cwd: tree }, { cwd: tree });
  assert.doesNotMatch(context(otherSession.stdout, 'SessionStart'), /Shadowed store in worktree/);
  const otherPrompt = runHook('user-prompt-submit', { session_id: 's-shadow-2', prompt: 'go', cwd: tree }, { cwd: tree });
  assert.match(context(otherPrompt.stdout, 'UserPromptSubmit'), /Shadowed store in worktree/);
});
