// Pre-compaction capture: the PreCompact hook saves the transcript's candidates,
// hands the summariser its instructions on stdout, and never blocks compaction
// (exit 2 would). The session card also reminds the agent to record results.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { writeAttempt } from '../lib/memory/attempts.mjs';
import { applyHooks, applyUserHooks, hookCommand } from '../lib/memory/hook-install.mjs';
import { HOOK_EVENTS, HOOK_LOG_FILENAME, compactInstructions } from '../lib/memory/hooks.mjs';

// Hermetic: no AI discovery, no real user-level hooks.
process.env.MNEMA_DISCOVERY = 'off';
process.env.MNEMA_USER_SETTINGS = '/nonexistent/mnema-user-settings.json';

const cliPath = fromRepoRoot('bin', 'mnema.mjs');

function cleanEnv() {
  const env = { ...process.env, MNEMA_SCHEDULE: 'off' };
  delete env.CLAUDE_PROJECT_DIR;
  delete env.MNEMA_BIN;
  return env;
}

function cli(args, input = '') {
  const result = spawnSync(process.execPath, [cliPath, ...args], { env: cleanEnv(), input, encoding: 'utf8' });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function runHook(event, input, root) {
  return cli(['hook', event, '--root', root], typeof input === 'string' ? input : JSON.stringify(input));
}

async function project() {
  const root = await mkdtemp(join(tmpdir(), 'mnema-precompact-'));
  assert.equal(cli(['init', '--root', root]).code, 0);
  return root;
}

const hookLog = (root) => readFile(join(root, '.mnema', 'cache', HOOK_LOG_FILENAME), 'utf8').catch(() => '');
const inboxPath = (root) => join(root, '.mnema', 'inbox.jsonl');
const line = (type, content) => JSON.stringify({ type, isSidechain: false, sessionId: 'sess-pc', message: { role: type, content } });
const bash = (id, command) => line('assistant', [{ type: 'tool_use', id, name: 'Bash', input: { command } }]);
const failed = (id, text) => line('user', [{ type: 'tool_result', tool_use_id: id, is_error: true, content: text }]);

// A transcript with one command that failed twice: capture turns it into a candidate.
async function transcript(root) {
  const path = join(root, 'transcript.jsonl');
  const lines = [
    line('user', 'Please fix the build.'),
    bash('a', 'npm run build'), failed('a', 'Exit code 1\nError: Cannot find module ./gen/schema.js'),
    bash('b', 'npm run build'), failed('b', 'Exit code 1\nError: Cannot find module ./gen/schema.js'),
  ];
  await writeFile(path, `${lines.join('\n')}\n`, 'utf8');
  return path;
}

test('pre-compact is a hook event that writes memory', () => {
  assert.ok(HOOK_EVENTS.includes('pre-compact'));
});

test('compactInstructions names the CLI, stays short, and asks for a "Not yet in memory" section', () => {
  const text = compactInstructions('mnema');
  assert.ok(text.length <= 1200, `${text.length} characters`);
  assert.ok(text.includes('`mnema` (attempt, stage, handoff or close-session)'));
  assert.match(text, /Not yet in memory/);
  assert.match(text, /or "none"/);
  // A long project path appears once, so the closing request still fits.
  const long = `/${'deep/'.repeat(40)}.mnema/bin/mnema`;
  const longText = compactInstructions(long);
  assert.equal(longText.split(long).length - 1, 1);
  assert.ok(longText.length <= 1200, `${longText.length} characters`);
  assert.match(longText, /or "none"\.\n$/);
});

test('pre-compact (manual and auto) captures the transcript, prints the instructions as plain text, and exits 0', async () => {
  for (const trigger of ['manual', 'auto']) {
    const root = await project();
    const transcript_path = await transcript(root);
    const result = runHook('pre-compact', { session_id: `sess-${trigger}`, transcript_path, cwd: root, hook_event_name: 'PreCompact', trigger, custom_instructions: '' }, root);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Not yet in memory/);
    assert.throws(() => JSON.parse(result.stdout), 'stdout is plain text, not JSON');
    const inbox = (await readFile(inboxPath(root), 'utf8')).split('\n').filter(Boolean).map((row) => JSON.parse(row));
    assert.equal(inbox.length, 1, trigger);
    assert.equal(inbox[0].status, 'candidate');
    assert.match(inbox[0].subject, /npm run build/);
    assert.match(await hookLog(root), /pre-compact info captured 1 candidate/);
  }
});

test('pre-compact still prints the instructions when there is no transcript to capture', async () => {
  const root = await project();
  const none = runHook('pre-compact', { session_id: 's', cwd: root, trigger: 'auto' }, root);
  assert.equal(none.code, 0, none.stderr);
  assert.match(none.stdout, /Not yet in memory/);
  const missing = runHook('pre-compact', { session_id: 's', cwd: root, trigger: 'manual', transcript_path: join(root, 'gone.jsonl') }, root);
  assert.equal(missing.code, 0, missing.stderr);
  assert.match(missing.stdout, /Not yet in memory/);
  assert.match(await hookLog(root), /capture skipped/);
});

test('pre-compact exits 0 with the instructions even when its input is not valid JSON', async () => {
  const root = await project();
  const result = runHook('pre-compact', '{ not json', root);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Not yet in memory/);
  assert.match(await hookLog(root), /invalid hook input/);
});

test('pre-compact in a folder with no memory prints nothing and exits 0', async () => {
  const empty = await mkdtemp(join(tmpdir(), 'mnema-precompact-empty-'));
  const result = runHook('pre-compact', { trigger: 'auto' }, empty);
  assert.deepEqual([result.code, result.stdout], [0, '']);
});

test('hooks install writes one PreCompact entry (manual|auto), is idempotent, and codex gets none', async () => {
  const root = await project();
  const settingsPath = join(root, '.claude', 'settings.json');
  assert.equal(cli(['hooks', 'install', '--hooks', 'claude', '--root', root]).code, 0);
  const first = await readFile(settingsPath, 'utf8');
  const entries = JSON.parse(first).hooks.PreCompact;
  assert.equal(entries.length, 1);
  assert.equal(entries[0].matcher, 'manual|auto');
  assert.match(entries[0].hooks[0].command, /hook pre-compact$/);
  assert.equal(entries[0].hooks[0].timeout, 30);
  assert.equal(cli(['hooks', 'install', '--hooks', 'claude', '--root', root]).code, 0);
  assert.equal(await readFile(settingsPath, 'utf8'), first, 'a re-run is byte-identical');

  assert.equal(cli(['hooks', 'install', '--hooks', 'codex', '--root', root]).code, 0);
  const codex = JSON.parse(await readFile(join(root, '.codex', 'hooks.json'), 'utf8'));
  assert.equal(codex.hooks.PreCompact.length, 1);
  assert.equal(codex.hooks.PreCompact[0].matcher, 'manual|auto');
});

test('user install adds the gated PreCompact entry once', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mnema-precompact-user-'));
  const settings = join(dir, 'settings.json');
  await applyUserHooks({ settingsPath: settings });
  const before = await readFile(settings, 'utf8');
  const groups = JSON.parse(before).hooks.PreCompact;
  assert.equal(groups.length, 1);
  assert.equal(groups[0].matcher, 'manual|auto');
  assert.match(groups[0].hooks[0].command, /\[ -d "\$r\/\.mnema" \] \|\| \[ -d "\$\{c%\/\.git\}\/\.mnema" \] \|\| \[ -d "\$r\/\.aw\/memory" \] \|\| \[ -d "\$\{c%\/\.git\}\/\.aw\/memory" \] \|\| exit 0; fi; .*hook pre-compact$/);
  assert.equal((await applyUserHooks({ settingsPath: settings })).changes[0].result, 'unchanged');
  assert.equal(await readFile(settings, 'utf8'), before);
});

test('project install replaces an older Mnema PreCompact entry instead of adding a second', async () => {
  const root = await project();
  await applyHooks(root, { targets: ['claude'] });
  const settingsPath = join(root, '.claude', 'settings.json');
  const json = JSON.parse(await readFile(settingsPath, 'utf8'));
  json.hooks.PreCompact[0].hooks[0].timeout = 5;
  await writeFile(settingsPath, JSON.stringify(json, null, 2), 'utf8');
  await applyHooks(root, { targets: ['claude'] });
  const again = JSON.parse(await readFile(settingsPath, 'utf8')).hooks.PreCompact;
  assert.equal(again.length, 1);
  assert.equal(again[0].hooks[0].timeout, 30);
});

const sessionStart = (root, source) => JSON.parse(runHook('session-start', { source }, root).stdout).hookSpecificOutput.additionalContext;
const RECORD_LINE = /Record each test result the same turn: `\S+ attempt "<idea>" --thread <name> --verdict running\|disproved\|confirmed\|inconclusive --result "<numbers>"`\./;
const NOT_YET = /If the summary above has a "Not yet in memory" section, record those items now/;

test('the session card shows the record-each-test line with no attempts, and the compact line only after compaction', async () => {
  const root = await project();
  const startup = sessionStart(root, 'startup');
  assert.match(startup, RECORD_LINE);
  assert.doesNotMatch(startup, NOT_YET);
  const compact = sessionStart(root, 'compact');
  assert.match(compact, RECORD_LINE);
  assert.match(compact, NOT_YET);
  assert.match(compact, /`\S+ attempt` for results, `\S+ handoff` for running work/);
});

test('with attempts the compact line is added once and a full card stays under the hook limit', async () => {
  const root = await project();
  for (let index = 0; index < 80; index += 1) {
    await writeAttempt(root, { thread: `thread-${index % 12}`, idea: `idea ${index} ${'x'.repeat(150)}`, verdict: ['running', 'disproved', 'confirmed', 'inconclusive'][index % 4], result: `n=${index} ${'y'.repeat(400)}` });
  }
  const compact = sessionStart(root, 'compact');
  assert.equal(compact.split('Not yet in memory').length - 1, 1);
  assert.ok(compact.length <= 10000, `${compact.length} characters`);
  assert.match(compact, /Record each test result before moving on or compacting\./);
});

test('pre-compact in a linked worktree routes captures to the main memory with provenance and prints instructions', async () => {
  const base = await mkdtemp(join(tmpdir(), 'mnema-precompact-wt-'));
  const main = join(base, 'main');
  const wt = join(base, 'wt');
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd, stdio: 'pipe' });
  git(base, 'init', '-q', main);
  git(main, 'commit', '-q', '--allow-empty', '-m', 'init');
  assert.equal(cli(['init', '--root', main]).code, 0);
  git(main, 'worktree', 'add', '-q', wt, '-b', 'wt');
  const wtTranscript = await transcript(wt);
  // No --root: the hook resolves the worktree the way a real session does.
  const input = JSON.stringify({ hook_event_name: 'PreCompact', trigger: 'auto', session_id: 's1', transcript_path: wtTranscript, cwd: wt });
  const result = spawnSync(process.execPath, [cliPath, 'hook', 'pre-compact'], { cwd: wt, env: cleanEnv(), input, encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Not yet in memory/);
  const inboxText = await readFile(inboxPath(main), 'utf8');
  assert.match(inboxText, /npm run build/);
  const [candidate] = inboxText.trim().split('\n').map((row) => JSON.parse(row));
  assert.equal(candidate.origin_branch, 'wt');
  assert.match(candidate.origin_worktree, /\/wt$/);
});

test('the user-level gated command runs pre-compact in a linked worktree of a memory project', async () => {
  const base = await mkdtemp(join(tmpdir(), 'mnema-precompact-gate-'));
  const main = join(base, 'main');
  const wt = join(base, 'wt');
  const plain = join(base, 'plain');
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd, stdio: 'pipe' });
  git(base, 'init', '-q', main);
  git(main, 'commit', '-q', '--allow-empty', '-m', 'init');
  assert.equal(cli(['init', '--root', main]).code, 0);
  git(main, 'worktree', 'add', '-q', wt, '-b', 'wt');
  git(base, 'init', '-q', plain);
  const command = hookCommand('pre-compact', 'mnema', { gate: true });
  const run = (dir) => spawnSync('/bin/sh', ['-c', command], {
    cwd: dir,
    env: { ...cleanEnv(), CLAUDE_PROJECT_DIR: dir, MNEMA_BIN: cliPath },
    input: JSON.stringify({ hook_event_name: 'PreCompact', trigger: 'auto', session_id: 's1', cwd: dir }),
    encoding: 'utf8',
  });
  const inWorktree = run(wt);
  assert.equal(inWorktree.status, 0);
  assert.match(inWorktree.stdout, /Not yet in memory/);
  // A repository without memory stays silent and never starts node's hook.
  const inPlain = run(plain);
  assert.equal(inPlain.status, 0);
  assert.equal(inPlain.stdout, '');
});

// The two habits the card teaches beyond recording: check the ids a summary
// cites after compaction, and save before a manual /compact.
const CHECK_IDS = /check one or two record ids the summary cites with `\S+ show <id>`/;
const BEFORE_MANUAL = /Before a manual \/compact, record anything not yet saved\./;

test('after compaction the card asks the agent to check the ids the summary cites', async () => {
  const root = await project();
  assert.match(sessionStart(root, 'compact'), CHECK_IDS);
  assert.doesNotMatch(sessionStart(root, 'startup'), CHECK_IDS);
});

test('every session card says to save before a manual /compact, with and without attempts', async () => {
  const root = await project();
  assert.match(sessionStart(root, 'startup'), BEFORE_MANUAL);
  await writeAttempt(root, { thread: 'speed', idea: 'cache warmup', verdict: 'confirmed', result: 'n=10 36 vs 38 min' });
  const withAttempts = sessionStart(root, 'resume');
  assert.match(withAttempts, /cache warmup/);
  assert.match(withAttempts, /Record each test result before moving on or compacting\./);
});

test('compactInstructions honors MNEMA_CLI_NAME', () => {
  const prev = process.env.MNEMA_CLI_NAME;
  process.env.MNEMA_CLI_NAME = 'aw-memory';
  try {
    assert.match(compactInstructions('aw-memory'), /^aw-memory project memory is re-injected/);
  } finally {
    if (prev === undefined) delete process.env.MNEMA_CLI_NAME;
    else process.env.MNEMA_CLI_NAME = prev;
  }
  assert.match(compactInstructions('mnema'), /^Mnema project memory is re-injected/);
});
