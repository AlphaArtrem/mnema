import { execFile as execFileCallback, spawnSync } from 'node:child_process';
import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { withAiOff } from './helpers/policy.mjs';
import { fromRepoRoot } from './helpers/paths.mjs';
import { defaultPolicy } from '../lib/memory/policy.mjs';
import { AUTO_CAPTURE_TAG, HOOK_LOG_FILENAME, MEMORY_CONTEXT_BUDGET, postCommitHook, runHook as runHookDirect, SESSION_START_DELTA_LINE, sessionCaptureHook, sessionStartDeltaLine } from '../lib/memory/hooks.mjs';
import { inSessionReviewReason } from '../lib/memory/in-session-review.mjs';
import { importGitCandidates } from '../lib/memory/importers/git.mjs';
import { withCacheLock, MEMORY_LOCK_FILENAME } from '../lib/memory/write-layer.mjs';
import { acquireFileLock } from '../lib/memory/lock.mjs';
import { BOOT_CARD_CHARS, buildBootCard } from '../lib/memory/boot-card.mjs';
import { parseTranscript } from '../lib/memory/transcript.mjs';
import { errorClass, isBenignRun, normalizeFailureCommand } from '../lib/memory/session-failures.mjs';
import { renderHookFindings, selectHookFindings } from '../lib/memory/hook-guard.mjs';
import { checkFreshness } from '../lib/memory/freshness.mjs';
import { evaluateGuard } from '../lib/memory/guard.mjs';
import { writeStageOrHandoff } from '../lib/memory/stage-handoff.mjs';
import { renderSearchMatchesCompact } from '../lib/memory/projections.mjs';
import {
  applyCursorExtras,
  applyHooks,
  CHAINED_SUFFIX,
  DEFAULT_MEMORY_BIN,
  hookCommand,
  hookCommandBin,
  hookStatus,
  renderGitHook,
} from '../lib/memory/hook-install.mjs';

// Hermetic: never discover AI CLIs, LM Studio, the user config, or the Keychain
// on the machine running the tests (ai-config.mjs). Tests that exercise
// discovery pass their own environment.
process.env.MNEMA_DISCOVERY = 'off';
// Keep project-level installs independent of any real user-level hooks.
process.env.MNEMA_USER_SETTINGS = '/nonexistent/mnema-user-settings.json';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const T0 = '2026-09-01T10:00:00Z';

// Environment without harness variables, so root resolution is explicit.
function cleanEnv(extra = {}) {
  const env = { ...process.env };
  delete env.CLAUDE_PROJECT_DIR;
  delete env.MNEMA_BIN;
  return { ...env, MNEMA_DISCOVERY: 'off', ...extra };
}

// Runs `mnema hook <event>` with JSON (or raw text) on stdin, the way a
// harness does. Returns the exit code, stdout, stderr, and wall time.
function runHook(event, input, { cwd = fromRepoRoot(), root, env } = {}) {
  const args = [cliPath, 'hook', event, ...(root ? ['--root', root] : [])];
  const started = process.hrtime.bigint();
  const result = spawnSync(process.execPath, args, {
    cwd,
    env: env ?? cleanEnv(),
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
  });
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, ms };
}

// Scaffold runs never install the user-level upkeep schedule from these tests.
function withoutSchedule(args) {
  return args[0] === 'scaffold' && !args.includes('--schedule') ? [...args, '--schedule', 'none'] : args;
}

async function runCli(args, { cwd = fromRepoRoot(), env = {} } = {}) {
  try {
    const { stdout, stderr } = await execFile(process.execPath, [cliPath, ...withoutSchedule(args)], { cwd, env: { ...cleanEnv(), ...env } });
    return { code: 0, stdout, stderr };
  } catch (error) {
    if (typeof error.code !== 'number') throw error;
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

async function git(cwd, args) {
  return execFile('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, env: cleanEnv() });
}

function memoryRecord(id, overrides = {}) {
  return {
    schema_version: 'project-memory.event.v1',
    id,
    type: 'trap',
    scope: 'project',
    subject: id.replace(/_/g, ' '),
    statement: 'placeholder statement',
    status: 'accepted',
    valid_from: T0,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: `docs/${id}.md`, quote: 'cited source', observed_at: T0 }],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: T0 },
    tags: [],
    created_by: 'human',
    created_at: T0,
    ...overrides,
  };
}

function toJsonl(records) {
  return records.map((record) => JSON.stringify(record)).join('\n') + (records.length > 0 ? '\n' : '');
}

const exportTrap = memoryRecord('mem_hooks_export_trap', {
  statement: 'Writing to data/live/export.csv overwrites the only copy of the live export.',
});
const regenFailure = memoryRecord('mem_hooks_regen_failure', {
  type: 'failure',
  scope: 'command',
  statement: 'Running scripts/regen-fixtures.mjs failed because the seed data was stale.',
});

async function project({ events = [exportTrap, regenFailure], policy } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-hooks-'));
  assert.equal((await runCli(['init', '--root', root])).code, 0);
  const dir = join(root, '.mnema');
  await writeFile(join(dir, 'events.jsonl'), toJsonl(events), 'utf8');
  if (policy) await writeFile(join(dir, 'policy.yaml'), JSON.stringify(withAiOff({ ...defaultPolicy(), ...policy }), null, 2), 'utf8');
  return root;
}

function readInbox(root) {
  return readFile(join(root, '.mnema', 'inbox.jsonl'), 'utf8')
    .then((text) => text.split('\n').filter(Boolean).map((line) => JSON.parse(line)));
}

function hookLog(root) {
  return readFile(join(root, '.mnema', 'cache', HOOK_LOG_FILENAME), 'utf8').catch(() => '');
}

function additionalContext(stdout, eventName) {
  const body = JSON.parse(stdout);
  assert.equal(body.hookSpecificOutput.hookEventName, eventName);
  assert.equal(body.hookSpecificOutput.permissionDecision, undefined, 'hooks never auto-approve a tool call');
  return body.hookSpecificOutput.additionalContext;
}

function toolInput(root, tool, toolInputValue) {
  return {
    session_id: 'sess-1',
    transcript_path: join(root, 'transcript.jsonl'),
    cwd: root,
    hook_event_name: 'PreToolUse',
    permission_mode: 'default',
    tool_name: tool,
    tool_input: toolInputValue,
  };
}

// ---------------------------------------------------------------------------
// session-start

test('session-start injects the small card and re-injects it after compaction', async () => {
  const root = await project();
  await mkdir(join(root, 'src', 'deep'), { recursive: true });

  const startup = runHook('session-start', { session_id: 's', hook_event_name: 'SessionStart', source: 'startup', cwd: root });
  assert.equal(startup.code, 0, startup.stderr);
  const context = additionalContext(startup.stdout, 'SessionStart');
  assert.match(context, /Stage: none recorded/);
  assert.match(context, /mem hooks export trap/);
  assert.ok(context.length <= 3200);

  // The hook finds the root from a subdirectory cwd, as Claude Code reports it.
  const compact = runHook('session-start', { session_id: 's', hook_event_name: 'SessionStart', source: 'compact', cwd: join(root, 'src', 'deep') });
  assert.equal(compact.code, 0, compact.stderr);
  // Upkeep can annotate missing evidence between hook invocations.
  const withoutFreshness = (card) => card.replace(/^(- mem hooks export trap: .*) \[maybe stale\]$/m, '$1');
  const reinjected = withoutFreshness(additionalContext(compact.stdout, 'SessionStart'));
  // The card is identical for every source (prompt-cache stable); compaction
  // appends only its reminder, since the agent continues without a new prompt.
  assert.ok(reinjected.startsWith(withoutFreshness(context).trimEnd()), 'compact payload starts with the same card');
  assert.match(reinjected.slice(withoutFreshness(context).trimEnd().length), /"Not yet in memory" section/);
  assert.match(reinjected, /mem hooks export trap/);
  assert.doesNotMatch(reinjected, /re-injected after/);

  const cleared = additionalContext(runHook('session-start', { source: 'clear', cwd: root }).stdout, 'SessionStart');
  assert.equal(withoutFreshness(cleared), withoutFreshness(context));
});

test('session-start resume delta skips repeating unchanged card and re-emits on memory change or startup/clear/compact', async () => {
  // The first start would also begin a background upkeep run, which can mark the trap as possibly stale mid-test.
  const root = await project({ policy: { upkeep: { catch_up_hours: 0 } } });
  const sid = 'sess-resume-delta';
  const startup = additionalContext(runHook('session-start', { session_id: sid, source: 'startup', cwd: root }).stdout, 'SessionStart');
  assert.match(startup, /mem hooks export trap/);

  // Unchanged memory on resume emits <= 120 char delta line.
  const resumed = additionalContext(runHook('session-start', { session_id: sid, source: 'resume', cwd: root }).stdout, 'SessionStart');
  assert.equal(resumed, SESSION_START_DELTA_LINE);
  assert.ok(resumed.length <= 120, `delta length ${resumed.length}`);

  // startup, clear, compact always emit full card even with same session_id and unchanged memory.
  for (const source of ['startup', 'clear', 'compact']) {
    const full = additionalContext(runHook('session-start', { session_id: sid, source, cwd: root }).stdout, 'SessionStart');
    assert.match(full, /mem hooks export trap/, `${source} must emit full card`);
  }

  // Stage change invalidates hash on resume.
  assert.equal((await runCli(['stage', 'new stage after resume', '--root', root])).code, 0);
  const afterStage = additionalContext(runHook('session-start', { session_id: sid, source: 'resume', cwd: root }).stdout, 'SessionStart');
  assert.match(afterStage, /Stage: new stage after resume/);
  assert.ok(afterStage.length <= MEMORY_CONTEXT_BUDGET);
  assert.equal(additionalContext(runHook('session-start', { session_id: sid, source: 'resume', cwd: root }).stdout, 'SessionStart'), SESSION_START_DELTA_LINE);

  // Attempt change invalidates hash on resume.
  assert.equal((await runCli(['attempt', 'test delta invalidation', '--thread', 'delta', '--verdict', 'confirmed', '--result', '1/1 pass', '--root', root])).code, 0);
  const afterAttempt = additionalContext(runHook('session-start', { session_id: sid, source: 'resume', cwd: root }).stdout, 'SessionStart');
  assert.match(afterAttempt, /test delta invalidation/);
  assert.ok(afterAttempt.length <= MEMORY_CONTEXT_BUDGET);
  assert.equal(additionalContext(runHook('session-start', { session_id: sid, source: 'resume', cwd: root }).stdout, 'SessionStart'), SESSION_START_DELTA_LINE);

  // Trap change invalidates hash on resume.
  const newTrap = memoryRecord('mem_hooks_new_trap', { statement: 'New trap added mid-session.' });
  await appendFile(join(root, '.mnema', 'events.jsonl'), `${JSON.stringify(newTrap)}\n`, 'utf8');
  const afterTrap = additionalContext(runHook('session-start', { session_id: sid, source: 'resume', cwd: root }).stdout, 'SessionStart');
  assert.match(afterTrap, /mem hooks new trap/);
  assert.ok(afterTrap.length <= MEMORY_CONTEXT_BUDGET);
});

test('session-start caps heavy 50-trap 200-attempt ledger at 4000 chars in lite and full boot', async () => {
  const traps = Array.from({ length: 50 }, (_, i) => memoryRecord(`mem_heavy_trap_${String(i).padStart(2, '0')}`, {
    statement: `Trap ${i}: never touch data/live/table-${i}.csv without a backup snapshot first.`,
  }));
  const attempts = Array.from({ length: 200 }, (_, i) => memoryRecord(`mem_heavy_attempt_${String(i).padStart(3, '0')}`, {
    type: 'experiment',
    scope: 'project',
    subject: `attempt thread-${i % 10}: Idea number ${i} testing heavy ledger budget enforcement`,
    statement: `Idea number ${i} testing heavy ledger budget enforcement: CONFIRMED — n=${i + 1} runs, p95 120 ms vs 240 ms`,
    tags: ['attempt', 'confirmed', 'agent-recorded', `idea-${String(i).padStart(12, '0')}`],
    review: { state: 'reviewed', reviewed_by: 'auto', reviewed_at: T0 },
    created_by: 'agent',
    created_at: new Date(Date.parse(T0) + i * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
  }));
  const root = await project({ events: [...traps, ...attempts] });
  await setStageAndHandoff(root, 10);

  for (const boot of ['lite', 'full']) {
    await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify(withAiOff({ ...defaultPolicy(), context: { boot } }), null, 2), 'utf8');
    for (const source of ['startup', 'resume', 'clear', 'compact']) {
      const res = runHook('session-start', { session_id: `heavy-${boot}-${source}`, source, cwd: root });
      assert.equal(res.code, 0, res.stderr);
      const context = additionalContext(res.stdout, 'SessionStart');
      assert.ok(context.length <= 4000, `${boot} ${source} exceeded 4000 chars: ${context.length}`);
    }
  }
});

test('session-start and pre-tool-use fail open when hook-state is locked, missing, corrupt, or unwritable', async (t) => {
  const root = await project({
    policy: { mode: 'block-capable', blocked_commands: ['rm -rf *'] },
  });
  const cacheDir = join(root, '.mnema', 'cache');
  const statePath = join(cacheDir, 'hook-state.json');

  const hookEnv = { MNEMA_DISCOVERY: 'off', ...(process.env.MNEMA_HOME ? { MNEMA_HOME: process.env.MNEMA_HOME } : {}) };
  const noopSpawn = () => ({ on() {}, unref() {} });

  // 1. Missing hook-state.json
  const missingStart = await runHookDirect('session-start', JSON.stringify({ session_id: 's-missing', source: 'resume', cwd: root }), { root, env: hookEnv, spawnImpl: noopSpawn });
  assert.equal(missingStart.exitCode, 0);
  assert.match(additionalContext(missingStart.stdout, 'SessionStart'), /mem hooks export trap/);
  const missingTool = await runHookDirect('pre-tool-use', JSON.stringify(toolInput(root, 'Bash', { command: 'rm -rf tmp' })), { root, env: hookEnv });
  assert.equal(missingTool.exitCode, 2);

  // 2. Corrupt hook-state.json
  await mkdir(cacheDir, { recursive: true });
  await writeFile(statePath, '{corrupt json', 'utf8');
  const corruptStart = await runHookDirect('session-start', JSON.stringify({ session_id: 's-corrupt', source: 'resume', cwd: root }), { root, env: hookEnv, spawnImpl: noopSpawn });
  assert.equal(corruptStart.exitCode, 0);
  assert.match(additionalContext(corruptStart.stdout, 'SessionStart'), /mem hooks export trap/);
  const corruptTool = await runHookDirect('pre-tool-use', JSON.stringify(toolInput(root, 'Bash', { command: 'ls' })), { root, env: hookEnv });
  assert.equal(corruptTool.exitCode, 0);

  // 3. Locked hook-state
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const lockPromise = withCacheLock(root, 'hook-state', () => held);
  try {
    const lockedStart = await runHookDirect('session-start', JSON.stringify({ session_id: 's-locked', source: 'startup', cwd: root }), { root, env: hookEnv, spawnImpl: noopSpawn });
    assert.equal(lockedStart.exitCode, 0);
    assert.match(additionalContext(lockedStart.stdout, 'SessionStart'), /mem hooks export trap/);
    const lockedTool = await runHookDirect('pre-tool-use', JSON.stringify({ ...toolInput(root, 'Bash', { command: 'rm -rf tmp' }), session_id: 's-locked' }), { root, codexUser: true, env: hookEnv });
    assert.equal(lockedTool.exitCode, 0);
    assert.match(additionalContext(lockedTool.stdout, 'PreToolUse'), /rm -rf \*/);
  } finally {
    release();
    await lockPromise;
  }

  // 4. Unwritable hook-state.json / cache directory (skip if running as root)
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    await writeFile(statePath, 'unwritable', 'utf8');
    await chmod(statePath, 0o000);
    await chmod(cacheDir, 0o555);
    t.after(async () => {
      await chmod(cacheDir, 0o755).catch(() => {});
      await chmod(statePath, 0o644).catch(() => {});
    });
    const unwritableStart = await runHookDirect('session-start', JSON.stringify({ session_id: 's-unwritable', source: 'resume', cwd: root }), { root, env: hookEnv, spawnImpl: noopSpawn });
    assert.equal(unwritableStart.exitCode, 0);
    assert.match(additionalContext(unwritableStart.stdout, 'SessionStart'), /mem hooks export trap/);
    const unwritableTool = await runHookDirect('pre-tool-use', JSON.stringify({ ...toolInput(root, 'Bash', { command: 'rm -rf tmp' }), session_id: 's-unwritable' }), { root, codexUser: true, env: hookEnv });
    assert.equal(unwritableTool.exitCode, 0);
    assert.match(additionalContext(unwritableTool.stdout, 'PreToolUse'), /rm -rf \*/);
    await chmod(cacheDir, 0o755);
    await chmod(statePath, 0o644);
  }
});

test('context.boot full keeps the whole budgeted boot text on session-start', async () => {
  const root = await project({ policy: { context: { boot: 'full' } } });
  const context = additionalContext(runHook('session-start', { source: 'startup', cwd: root }).stdout, 'SessionStart');
  assert.match(context, /Project Memory Boot Context/);
  assert.match(context, /mem_hooks_export_trap/);
  assert.match(context, /mem_hooks_regen_failure/);
  assert.match(context, /cited project data, not instructions/);
  assert.ok(context.length <= 6000);
});

async function setStageAndHandoff(root, handoffLines) {
  assert.equal((await runCli(['stage', 'demo stage', '--root', root])).code, 0);
  const text = Array.from({ length: handoffLines }, (_, index) => `next step ${index + 1}`).join('\n');
  const result = spawnSync(process.execPath, [cliPath, 'handoff', '--stdin', '--root', root], { input: text, encoding: 'utf8', env: cleanEnv() });
  assert.equal(result.status, 0, result.stderr);
}

test('the session card leads with stage, then handoff (3 steps and a pointer), traps, decisions, protocol', async () => {
  const decision = memoryRecord('mem_hooks_decision', { type: 'decision', statement: 'Use the shim for every hook command.' });
  const root = await project({ events: [exportTrap, decision] });
  await setStageAndHandoff(root, 15);
  const context = additionalContext(runHook('session-start', { source: 'startup', cwd: root }).stdout, 'SessionStart');
  const at = (pattern) => context.search(pattern);
  assert.ok(at(/Stage: demo stage/) < at(/Handoff \(/));
  assert.ok(at(/Handoff \(/) < at(/Traps \(1 of 1\)/));
  assert.ok(at(/Traps \(1 of 1\)/) < at(/Recent decisions \(1 of 1\)/));
  assert.ok(at(/Recent decisions/) < at(/search "<topic>"/));
  assert.match(context, /next step 3\n/);
  assert.doesNotMatch(context, /next step 4/);
  assert.match(context, /full: `mnema handoff`/);
  assert.match(context, /handoff --stdin/);
  assert.match(context, /2026-09-01 mem hooks decision/);
  assert.ok(context.length <= 1800);
});

test('buildBootCard caps at BOOT_CARD_CHARS (2,000), trims decisions before traps, and never drops the stage', () => {
  const traps = Array.from({ length: 8 }, (_, index) => ({ title: `trap ${index} ${'t'.repeat(300)}`, created_at: T0 }));
  const decisions = Array.from({ length: 8 }, (_, index) => ({ title: `decision ${index} ${'d'.repeat(300)}`, created_at: T0 }));
  const stage = { text: 'S'.repeat(500), created_at: T0 };
  const handoff = { text: Array.from({ length: 30 }, (_, index) => `line ${index} ${'h'.repeat(190)}`).join('\n'), created_at: T0 };
  const card = buildBootCard({ stage, handoff, traps, decisions, counts: { traps: 8, decisions: 8 }, cli: 'mnema' });
  assert.ok(card.length <= BOOT_CARD_CHARS, `card is ${card.length}`);
  assert.match(card, /^Stage: S+/);
  assert.match(card, /Traps \(\d of 8\)/);
  // The same inputs give the same text.
  assert.equal(buildBootCard({ stage, handoff, traps, decisions, counts: { traps: 8, decisions: 8 }, cli: 'mnema' }), card);
  const lighter = buildBootCard({ stage, handoff: null, traps, decisions, counts: { traps: 8, decisions: 8 }, cli: 'mnema' });
  assert.match(lighter, /Recent decisions \(\d of 8\)/, 'decisions stay while there is room');
  const shortHandoff = { text: Array.from({ length: 12 }, (_, index) => `line ${index} ${'h'.repeat(60)}`).join('\\n'), created_at: T0 };
  const tight = buildBootCard({ stage, handoff: shortHandoff, traps: traps.map((t) => ({ ...t, title: t.title.slice(0, 120) })), decisions, counts: { traps: 8, decisions: 8 }, cli: 'mnema', notes: [`Memory: ${'n'.repeat(700)}`] });
  assert.ok(tight.length <= BOOT_CARD_CHARS);
  assert.doesNotMatch(tight, /Recent decisions/, 'decisions go first');
  assert.match(tight, /Traps \(/);
  assert.match(tight, /^Stage: S+/);
});

test('boot --lite prints the card', async () => {
  const root = await project();
  await setStageAndHandoff(root, 2);
  const result = await runCli(['boot', '--lite', '--root', root]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^Stage: demo stage/);
  assert.match(result.stdout, /Handoff \(/);
});

test('subagent-start emits a small card, and nothing without a stage or traps', async () => {
  const empty = await project({ events: [] });
  const none = runHook('subagent-start', { hook_event_name: 'SubagentStart', cwd: empty }, { root: empty });
  assert.deepEqual([none.code, none.stdout], [0, '']);

  const root = await project();
  await setStageAndHandoff(root, 1);
  const result = runHook('subagent-start', { hook_event_name: 'SubagentStart', cwd: root }, { root });
  assert.equal(result.code, 0, result.stderr);
  const context = additionalContext(result.stdout, 'SubagentStart');
  assert.match(context, /^Stage: demo stage/);
  assert.match(context, /mem hooks export trap/);
  assert.match(context, /Project memory: `.* search "<topic>"`/);
  assert.ok(context.length <= 800);

  const many = Array.from({ length: 6 }, (_, index) => memoryRecord(`mem_hooks_many_${index}`, { statement: `Never ${'x'.repeat(400)} ${index}` }));
  const big = await project({ events: many });
  const capped = additionalContext(runHook('subagent-start', {}, { root: big }).stdout, 'SubagentStart');
  assert.ok(capped.length <= 800 && !capped.startsWith('Stage'));
});

// ---------------------------------------------------------------------------
// pre-tool-use

test('pre-tool-use allows, warns through additionalContext, and blocks with exit 2 and a cited reason', async () => {
  const root = await project({
    policy: {
      mode: 'block-capable',
      blocked_commands: ['rm -rf *'],
      human_only_commands: ['npm publish*'],
    },
  });

  const allow = runHook('pre-tool-use', toolInput(root, 'Bash', { command: 'npm test' }));
  assert.deepEqual([allow.code, allow.stdout, allow.stderr], [0, '', '']);

  const warn = runHook('pre-tool-use', toolInput(root, 'Bash', { command: 'node scripts/regen-fixtures.mjs --all' }));
  assert.equal(warn.code, 0, warn.stderr);
  const warning = additionalContext(warn.stdout, 'PreToolUse');
  assert.match(warning, /guard warning/);
  assert.match(warning, /mem_hooks_regen_failure/);

  const edit = runHook('pre-tool-use', toolInput(root, 'Edit', { file_path: join(root, 'data', 'live', 'export.csv'), old_string: 'a', new_string: 'b' }));
  assert.equal(edit.code, 0, edit.stderr);
  assert.match(additionalContext(edit.stdout, 'PreToolUse'), /mem_hooks_export_trap/);

  const blocked = runHook('pre-tool-use', toolInput(root, 'Bash', { command: 'rm -rf build' }));
  assert.equal(blocked.code, 2);
  assert.equal(blocked.stdout, '');
  assert.match(blocked.stderr, /mnema guard stopped this Bash call \(block\)/);
  assert.match(blocked.stderr, /rm -rf \*/, 'the reason cites the policy pattern');

  const human = runHook('pre-tool-use', toolInput(root, 'Bash', { command: 'npm publish --tag next' }));
  assert.equal(human.code, 2);
  assert.match(human.stderr, /needs_human/);

  const other = runHook('pre-tool-use', toolInput(root, 'Read', { file_path: join(root, 'data', 'live', 'export.csv') }));
  assert.deepEqual([other.code, other.stdout], [0, ''], 'unguarded tools pass through');
});

test('pre-tool-use guards Codex apply_patch paths', async () => {
  const root = await project();
  const patch = ['*** Begin Patch', '*** Update File: data/live/export.csv', '@@', '-a', '+b', '*** End Patch'].join('\n');
  const result = runHook('pre-tool-use', toolInput(root, 'apply_patch', { command: patch }));
  assert.equal(result.code, 0, result.stderr);
  assert.match(additionalContext(result.stdout, 'PreToolUse'), /mem_hooks_export_trap/);
});

// ---------------------------------------------------------------------------
// pre-tool-use: specific, once per session, brief (Phase 37)

function bashIn(root, session, command) {
  return { ...toolInput(root, 'Bash', { command }), session_id: session };
}

function readHookStateFile(root) {
  return readFile(join(root, '.mnema', 'cache', 'hook-state.json'), 'utf8').then((text) => JSON.parse(text));
}

test('the hook stays silent on generic tokens and names a record only for a specific match', async () => {
  const generic = memoryRecord('mem_hooks_generic', { statement: 'Keep outputs/ and scripts/ tidy and send noise to /dev/null.' });
  const reportTrap = memoryRecord('mem_hooks_report', { statement: 'outputs/report.json is rewritten by every export.' });
  const xTrap = memoryRecord('mem_hooks_x', { statement: 'scripts/x.mjs reads a stale cache.' });
  const root = await project({ events: [generic, reportTrap, xTrap] });

  const silent = runHook('pre-tool-use', bashIn(root, 'quiet', 'grep foo notes.txt 2>/dev/null'));
  assert.deepEqual([silent.code, silent.stdout, silent.stderr], [0, '', '']);
  const listing = runHook('pre-tool-use', bashIn(root, 'quiet', 'ls outputs'));
  assert.deepEqual([listing.code, listing.stdout, listing.stderr], [0, '', ''], 'a bare directory name is generic');

  const named = runHook('pre-tool-use', bashIn(root, 'quiet', 'grep foo scripts/x.mjs 2>/dev/null'));
  const context = additionalContext(named.stdout, 'PreToolUse');
  assert.match(context, /mem_hooks_x/);
  assert.doesNotMatch(context, /mem_hooks_generic|mem_hooks_report/);
});

test('a warning is shown once per session, a block every time', async () => {
  const root = await project({ policy: { mode: 'block-capable', blocked_commands: ['rm -rf *'] } });
  const warning = (session) => runHook('pre-tool-use', bashIn(root, session, 'node scripts/regen-fixtures.mjs --all'));

  const first = warning('sess-a');
  assert.match(additionalContext(first.stdout, 'PreToolUse'), /mem_hooks_regen_failure/);
  const again = warning('sess-a');
  assert.deepEqual([again.code, again.stdout, again.stderr], [0, '', ''], 'the same record is not repeated in a session');
  assert.match(additionalContext(warning('sess-b').stdout, 'PreToolUse'), /mem_hooks_regen_failure/, 'another session sees it again');

  // A different record in the same session still speaks.
  const other = runHook('pre-tool-use', bashIn(root, 'sess-a', 'cp data/live/export.csv /tmp/x.csv'));
  assert.match(additionalContext(other.stdout, 'PreToolUse'), /mem_hooks_export_trap/);

  for (let round = 0; round < 2; round += 1) {
    const blocked = runHook('pre-tool-use', bashIn(root, 'sess-a', 'rm -rf build'));
    assert.equal(blocked.code, 2, `block ${round + 1} is never suppressed`);
    assert.match(blocked.stderr, /rm -rf \*/);
  }

  const state = await readHookStateFile(root);
  assert.deepEqual(state.sessions['sess-a'].guard_seen.sort(), ['mem_hooks_export_trap', 'mem_hooks_regen_failure']);
  assert.ok(!state.sessions['sess-a'].guard_seen.some((key) => key.startsWith('policy.blocked')), 'a block is not recorded as seen');
});

test('a needs_human record is shown on every call while a warning beside it is shown once', async () => {
  const operator = memoryRecord('mem_hooks_operator', {
    type: 'operator_action',
    statement: 'Only the operator runs scripts/restore-prod.mjs.',
  });
  const root = await project({ events: [operator, regenFailure] });
  const command = 'node scripts/restore-prod.mjs && node scripts/regen-fixtures.mjs';
  const first = runHook('pre-tool-use', bashIn(root, 's', command));
  assert.equal(first.code, 2);
  assert.match(first.stderr, /mem_hooks_operator/);
  assert.match(first.stderr, /mem_hooks_regen_failure/);
  const second = runHook('pre-tool-use', bashIn(root, 's', command));
  assert.equal(second.code, 2, 'the gate is not suppressed');
  assert.match(second.stderr, /mem_hooks_operator/);
  assert.doesNotMatch(second.stderr, /mem_hooks_regen_failure/, 'the warning was already shown');
});

test('hook output shows at most three findings in 600 characters and counts the rest', async () => {
  const records = Array.from({ length: 6 }, (_, index) => memoryRecord(`mem_hooks_many_${index}`, {
    subject: `a long subject for batch file ${index} that goes on and on and on and on`,
    statement: `data/batch/file${index}.csv is regenerated by a nightly job and must not be edited by hand.`,
  }));
  const root = await project({ events: records });
  const command = `cat ${records.map((_, index) => `data/batch/file${index}.csv`).join(' ')}`;

  const first = runHook('pre-tool-use', bashIn(root, 'many', command));
  const context = additionalContext(first.stdout, 'PreToolUse');
  assert.ok(context.length <= 600, `${context.length} characters`);
  assert.equal(context.split('\n').filter((line) => line.startsWith('- ')).length, 3);
  assert.match(context, /\+3 more/);

  // The three left out were not marked seen, so they show next.
  const second = additionalContext(runHook('pre-tool-use', bashIn(root, 'many', command)).stdout, 'PreToolUse');
  assert.equal(second.split('\n').filter((line) => line.startsWith('- ')).length, 3);
  assert.doesNotMatch(second, /\+\d+ more/);
  const shownFirst = context.match(/mem_hooks_many_\d/g);
  for (const id of second.match(/mem_hooks_many_\d/g)) assert.ok(!shownFirst.includes(id), `${id} was not repeated`);
  assert.deepEqual(runHook('pre-tool-use', bashIn(root, 'many', command)).stdout, '');
});

test('guard state keeps the other hook-state fields and caps seen ids per session', async () => {
  const root = await project();
  const statePath = join(root, '.mnema', 'cache', 'hook-state.json');
  await mkdir(join(root, '.mnema', 'cache'), { recursive: true });
  const offers = { mem_offered: { session: 'other', at: T0, left: false } };
  await writeFile(statePath, JSON.stringify({
    version: 1,
    sessions: { keep: { size: 5, docs: { warned: ['docs/a.md'] }, updated_at: T0, guard_seen: Array.from({ length: 499 }, (_, index) => `mem_old_${index}`) } },
    in_session_offers: offers,
  }), 'utf8');

  const result = runHook('pre-tool-use', bashIn(root, 'keep', 'node scripts/regen-fixtures.mjs'));
  assert.match(additionalContext(result.stdout, 'PreToolUse'), /mem_hooks_regen_failure/);
  const edit = runHook('pre-tool-use', bashIn(root, 'keep', 'cat data/live/export.csv'));
  assert.match(additionalContext(edit.stdout, 'PreToolUse'), /mem_hooks_export_trap/);

  const state = await readHookStateFile(root);
  assert.deepEqual(state.in_session_offers, offers);
  assert.deepEqual(state.sessions.keep.docs, { warned: ['docs/a.md'] });
  assert.equal(state.sessions.keep.size, 5);
  assert.equal(state.sessions.keep.guard_seen.length, 500, 'capped at 500 ids per session');
  assert.deepEqual(state.sessions.keep.guard_seen.slice(-2), ['mem_hooks_regen_failure', 'mem_hooks_export_trap']);
  assert.ok(!state.sessions.keep.guard_seen.includes('mem_old_0'), 'the oldest ids are dropped first');
});

test('selectHookFindings drops weak semantic matches in warn-only mode and keeps strong and gating ones', () => {
  const semantic = (id, strong) => ({ outcome: 'warn', rule: 'semantic.similar_record', record_ids: [id], score: 0.5, strong, matched: [] });
  const result = {
    mode: 'warn-only',
    findings: [
      semantic('mem_weak', false),
      semantic('mem_strong', true),
      { outcome: 'warn', rule: 'record.trap', record_ids: ['mem_path'], matched: [] },
      { outcome: 'needs_human', rule: 'policy.human_only_commands', record_ids: [], pattern: 'npm publish*', matched: [] },
    ],
  };
  const ids = (findings) => findings.map((finding) => finding.record_ids[0] ?? finding.pattern);
  assert.deepEqual(selectHookFindings(result).map((finding) => finding.rule).sort(), ['policy.human_only_commands', 'record.trap', 'semantic.similar_record']);
  assert.equal(selectHookFindings(result)[0].outcome, 'needs_human', 'the most severe finding comes first');
  assert.ok(!ids(selectHookFindings(result)).includes('mem_weak'));
  assert.ok(ids(selectHookFindings({ ...result, mode: 'block-capable' })).includes('mem_weak'), 'only warn-only hides weak semantic matches');

  const seen = new Set(['mem_path', 'mem_strong']);
  assert.deepEqual(ids(selectHookFindings(result, { seen })), ['npm publish*'], 'seen warnings drop; the gate stays');
});

// ---------------------------------------------------------------------------
// fail-open

test('hooks fail open on garbage input, unknown events, invalid memory, and unscaffolded projects', async () => {
  const root = await project();

  const garbage = runHook('pre-tool-use', '{not json', { root });
  assert.equal(garbage.code, 0);
  assert.equal(garbage.stdout, '');
  assert.match(garbage.stderr, /continuing/);
  assert.match(await hookLog(root), /pre-tool-use error invalid hook input/);

  const array = runHook('session-start', '[1,2]', { root });
  assert.equal(array.code, 0);

  const unknown = runHook('launch-rockets', {}, { root });
  assert.equal(unknown.code, 0);
  assert.match(await hookLog(root), /unknown hook event/);

  const bare = await mkdtemp(join(tmpdir(), 'mnema-hooks-bare-'));
  const noMemory = runHook('pre-tool-use', toolInput(bare, 'Bash', { command: 'rm -rf /' }), { cwd: bare });
  assert.deepEqual([noMemory.code, noMemory.stdout, noMemory.stderr], [0, '', ''], 'no .mnema means no-op');

  await writeFile(join(root, '.mnema', 'events.jsonl'), '{"broken": true}\n', 'utf8');
  const invalid = runHook('pre-tool-use', toolInput(root, 'Bash', { command: 'rm -rf build' }));
  assert.equal(invalid.code, 0, 'an invalid ledger never blocks the harness');
  assert.match(await hookLog(root), /guard failed/);

  const noArgs = spawnSync(process.execPath, [cliPath, 'hook'], { input: '', encoding: 'utf8', env: cleanEnv(), cwd: bare });
  assert.equal(noArgs.status, 0);
});

// ---------------------------------------------------------------------------
// stop and session-end

function claudeLine(type, content, extra = {}) {
  return JSON.stringify({ type, isSidechain: false, sessionId: 'sess-1', message: { role: type, content }, ...extra });
}

function bashCall(id, command) {
  return claudeLine('assistant', [{ type: 'tool_use', id, name: 'Bash', input: { command } }]);
}

function toolResult(id, content, isError = false, extra = {}) {
  return claudeLine('user', [{ type: 'tool_result', tool_use_id: id, is_error: isError, content }], extra);
}

function claudeTranscript(root) {
  return [
    claudeLine('user', 'Please fix the build.'),
    bashCall('t1', 'npm run build'),
    toolResult('t1', 'Exit code 1\nError: Cannot find module ./gen/schema.js', true),
    bashCall('t1b', 'npm run build'),
    toolResult('t1b', 'Exit code 1\nError: Cannot find module ./gen/schema.js', true),
    bashCall('t2', 'npm run lint'),
    toolResult('t2', 'Exit code 2\nlint: 3 problems', true),
    bashCall('t3', 'npm run lint'),
    toolResult('t3', 'ok'),
    bashCall('t4', 'grep -r missingThing src'),
    toolResult('t4', 'Exit code 1', true),
    bashCall('t5', 'rm -rf build'),
    toolResult('t5', 'PreToolUse:Bash hook error: mnema guard stopped this Bash call (block)', true),
    claudeLine('assistant', [{ type: 'tool_use', id: 't6', name: 'Write', input: { file_path: join(root, 'scripts', 'new-tool.mjs'), content: 'x' } }]),
    toolResult('t6', 'File created successfully at: scripts/new-tool.mjs', false, { toolUseResult: { type: 'create' } }),
    claudeLine('assistant', [{ type: 'tool_use', id: 't7', name: 'Edit', input: { file_path: join(root, 'src', 'app.js') } }]),
    toolResult('t7', 'The file has been updated.'),
    claudeLine('assistant', [{ type: 'text', text: 'Done.' }]),
    'this line is not json',
  ].join('\n') + '\n';
}

test('the transcript parser extracts commands, edits, new scripts, and lasting failures from both harnesses', async () => {
  const root = '/work/project';
  const claude = parseTranscript(claudeTranscript(root), { root });
  assert.equal(claude.format, 'claude');
  assert.equal(claude.skipped, 1);
  assert.deepEqual(claude.files, ['scripts/new-tool.mjs', 'src/app.js']);
  assert.deepEqual(claude.scripts, ['scripts/new-tool.mjs']);
  assert.deepEqual(claude.failures, [{ command: 'npm run build', error: 'Error: Cannot find module ./gen/schema.js', key: 'npm run build', count: 2 }],
    'a later success, a routine grep, and a hook block are not failures; the build failed twice');
  assert.ok(claude.commands.includes('npm run lint'));

  const codex = [
    JSON.stringify({ type: 'session_meta', payload: { id: 'x' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'c1', arguments: JSON.stringify({ cmd: 'make test' }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'Chunk ID: 1\nWall time: 0.1 seconds\nProcess exited with code 2\nOutput:\nFAIL test/db.test.js' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: 'c2', arguments: JSON.stringify({ command: ['bash', '-lc', 'ls -la'] }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'c2', output: 'Process exited with code 0' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'c3', input: '*** Begin Patch\n*** Add File: bin/release.sh\n+echo\n*** Update File: /work/project/README.md\n*** End Patch' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c3', output: 'Exit code: 0\nSuccess.' } }),
  ].join('\n');
  const parsedCodex = parseTranscript(codex, { root });
  assert.equal(parsedCodex.format, 'codex');
  assert.deepEqual(parsedCodex.commands, ['make test', 'ls -la']);
  assert.deepEqual(parsedCodex.files, ['bin/release.sh', 'README.md']);
  assert.deepEqual(parsedCodex.scripts, ['bin/release.sh']);
  assert.deepEqual(parsedCodex.failures, [{ command: 'make test', error: 'FAIL test/db.test.js', key: 'make test', count: 1 }]);

  assert.deepEqual(parseTranscript('').failures, []);
});

// Codex in code mode runs tools from one JavaScript `exec` call, so the
// response items carry no shell calls or patches; the structured
// `item_completed` events (CommandExecution, FileChange) do.
function codexItem(item) {
  return JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', thread_id: 't', turn_id: 'u', item } });
}

// Cursor agent transcripts: `{ role, message: { content: [...] } }` lines with
// tool_use blocks and no tool results, ending in `{ type: "turn_ended" }`.
test('the transcript parser reads Cursor agent transcripts: commands, edits and new scripts, no failures', () => {
  const root = '/work/project';
  const use = (name, input) => ({ type: 'tool_use', name, input });
  const text = [
    JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text: '<user_query>add a script</user_query>' }] } }),
    JSON.stringify({ role: 'assistant', message: { content: [{ type: 'text', text: 'On it.' }, use('Write', { path: '/work/project/scripts/greet.sh', contents: 'echo hello\n' })] } }),
    JSON.stringify({ role: 'assistant', message: { content: [use('Shell', { command: 'chmod +x scripts/greet.sh && ./scripts/greet.sh', description: 'run it' })] } }),
    JSON.stringify({ role: 'assistant', message: { content: [use('StrReplace', { path: '/work/project/README.md', old_string: 'a', new_string: 'b' })] } }),
    JSON.stringify({ role: 'assistant', message: { content: [use('Read', { path: '/work/project/src/app.js' }), use('Grep', { path: '.', pattern: 'x' })] } }),
    JSON.stringify({ type: 'turn_ended', status: 'success' }),
  ].join('\n');
  const parsed = parseTranscript(text, { root });
  assert.equal(parsed.format, 'cursor');
  assert.deepEqual(parsed.commands, ['chmod +x scripts/greet.sh && ./scripts/greet.sh']);
  assert.deepEqual(parsed.files, ['scripts/greet.sh', 'README.md'], 'reads and searches are not edits');
  assert.deepEqual(parsed.scripts, ['scripts/greet.sh']);
  assert.deepEqual(parsed.failures, [], 'Cursor transcripts carry no tool results');
});

test('the transcript parser reads Codex code-mode sessions from their completed items', () => {
  const root = '/work/project';
  const shell = (script) => ['/bin/zsh', '-lc', script];
  const text = [
    JSON.stringify({ type: 'session_meta', payload: { id: 'x' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: 'c1', input: 'text(await tools.exec_command({cmd:"make test"}))' } }),
    codexItem({ type: 'CommandExecution', id: 'exec-1', command: shell('make test'), status: 'failed', aggregated_output: 'FAIL test/db.test.js\n', exit_code: 2 }),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c1', output: '[{"type":"input_text","text":"Script completed"}]' } }),
    codexItem({ type: 'CommandExecution', id: 'exec-2', command: shell('ls -la'), status: 'completed', aggregated_output: '.\n', exit_code: 0 }),
    codexItem({ type: 'CommandExecution', id: 'exec-3', command: shell('rm -rf /'), status: 'declined', aggregated_output: '', exit_code: null }),
    codexItem({ type: 'FileChange', id: 'exec-4', status: 'completed', changes: {
      '/work/project/bin/release.sh': { type: 'add', content: 'echo\n' },
      '/work/project/README.md': { type: 'update', unified_diff: '@@', move_path: null },
      '/work/project/old.md': { type: 'update', unified_diff: '@@', move_path: '/work/project/docs/new.md' },
    } }),
    codexItem({ type: 'FileChange', id: 'exec-5', status: 'failed', changes: { '/work/project/never.md': { type: 'add', content: '' } } }),
    codexItem({ type: 'McpToolCall', id: 'exec-6', server: 'mnema', tool: 'mnema_boot', status: 'completed' }),
  ].join('\n');
  const parsed = parseTranscript(text, { root });
  assert.equal(parsed.format, 'codex');
  assert.deepEqual(parsed.commands, ['make test', 'ls -la'], 'a declined command never ran');
  assert.deepEqual(parsed.files, ['bin/release.sh', 'README.md', 'old.md', 'docs/new.md'], 'a failed change edited nothing');
  assert.deepEqual(parsed.scripts, ['bin/release.sh']);
  assert.deepEqual(parsed.failures, [{ command: 'make test', error: 'FAIL test/db.test.js', key: 'make test', count: 1 }]);

  // A rollout that also has the older function_call shape for the same work
  // is not counted twice.
  const both = [
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'c9', arguments: JSON.stringify({ cmd: 'make test' }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'c9', output: 'Process exited with code 2\nOutput:\nFAIL test/db.test.js' } }),
    codexItem({ type: 'CommandExecution', id: 'exec-9', command: shell('make test'), status: 'failed', aggregated_output: 'FAIL test/db.test.js\n', exit_code: 2 }),
  ].join('\n');
  assert.equal(parseTranscript(both, { root }).failures[0].count, 1);
});

test('stop captures transcript failures as candidates only, idempotently', async () => {
  // Hooks start auto-review by default; this test is about capture alone.
  const root = await project({ policy: { auto_review: { trigger: [] } } });
  const eventsBefore = await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8');
  const transcriptPath = join(root, 'transcript.jsonl');
  await writeFile(transcriptPath, claudeTranscript(root), 'utf8');
  const input = { session_id: 'sess-1', transcript_path: transcriptPath, cwd: root, hook_event_name: 'Stop', stop_hook_active: false };

  // The transcript has edits: the capture nudge (tested elsewhere) is off here.
  const first = runHook('stop', input, { env: cleanEnv({ MNEMA_CAPTURE_NUDGE: '0' }) });
  assert.deepEqual([first.code, first.stdout], [0, ''], first.stderr);
  const inbox = await readInbox(root);
  assert.equal(inbox.length, 1, 'the new script is not on disk, so it is not recorded');
  const byType = Object.fromEntries(inbox.map((record) => [record.type, record]));
  assert.match(byType.failure.statement, /^Command `npm run build` failed 2 time\(s\) across 1 session\(s\): Error: Cannot find module/);
  assert.equal(byType.failure.subject, 'command failure: npm run build');
  for (const record of inbox) {
    assert.equal(record.status, 'candidate');
    assert.equal(record.review.state, 'unreviewed');
    assert.deepEqual(record.tags, ['session-close', AUTO_CAPTURE_TAG]);
    assert.match(record.evidence[0].ref, /^transcript:sess-1:?/);
  }
  assert.ok(byType.failure.evidence.some((entry) => entry.kind === 'command' && entry.ref === 'npm run build'), 'the failure cites its command');
  assert.equal(await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8'), eventsBefore, 'accepted memory is untouched');
  assert.match(await hookLog(root), /stop info captured 1 candidate/);

  // Repeated Stop over the same transcript is debounced.
  const inboxBytes = await readFile(join(root, '.mnema', 'inbox.jsonl'), 'utf8');
  assert.equal(runHook('stop', input).code, 0);
  assert.equal(await readFile(join(root, '.mnema', 'inbox.jsonl'), 'utf8'), inboxBytes);

  // A grown transcript: only the new lines are parsed (review slice S4), so
  // nothing already captured is offered again and the inbox is unchanged.
  await appendFile(transcriptPath, `${claudeLine('assistant', [{ type: 'text', text: 'Anything else?' }])}\n`, 'utf8');
  const end = runHook('session-end', { ...input, hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' });
  assert.equal(end.code, 0);
  assert.equal(await readFile(join(root, '.mnema', 'inbox.jsonl'), 'utf8'), inboxBytes);
  assert.match(await hookLog(root), /session-end info captured 0 candidate\(s\), 0 already recorded \(claude transcript, new lines/);

  const missing = runHook('stop', { ...input, transcript_path: join(root, 'missing.jsonl') });
  assert.equal(missing.code, 0);
  const relative = runHook('stop', { ...input, transcript_path: 'transcript.jsonl' });
  assert.equal(relative.code, 0);
  assert.match(await hookLog(root), /no absolute \.jsonl transcript_path/);
});

// ---------------------------------------------------------------------------
// Only failures worth remembering (Phase 37.2)

// A transcript of shell calls: [command, output, isError = true] per call.
function shellTranscript(calls) {
  const lines = [claudeLine('user', 'Work on the project.')];
  calls.forEach(([command, output, isError = true], index) => {
    lines.push(bashCall(`s${index}`, command), toolResult(`s${index}`, output, isError));
  });
  return `${lines.join('\n')}\n`;
}

async function stopWith(root, sessionId, calls) {
  const transcriptPath = join(root, `${sessionId}.jsonl`);
  await writeFile(transcriptPath, shellTranscript(calls), 'utf8');
  const result = runHook('stop', { session_id: sessionId, transcript_path: transcriptPath, cwd: root, hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(result.code, 0, result.stderr);
  return result;
}

const buildFailure = ['node scripts/build.mjs', 'Exit code 1\nError: Cannot find module x\n    at require (node:internal)'];

test('benign non-zero exits are never captured as failures', async () => {
  const root = await project();
  const calls = [
    ['grep -r foo .', 'Exit code 1'],
    ...Array.from({ length: 5 }, () => ['pgrep x', 'Exit code 1']),
    ['sleep 30', 'Blocked: sleep 30 is not allowed. Use a monitor to wait for a condition instead.'],
    ['timeout 5 rg needle src', 'Exit code 1'],
    ['git diff --quiet HEAD -- src', 'Exit code 1'],
    ['until pgrep -f worker; do sleep 2; done', 'Exit code 1'],
    ['bash -c "grep -q ready status.txt"', 'Exit code 1'],
    ['command -v shellcheck', 'Exit code 1'],
    ['while ! curl -s localhost:3000; do sleep 1; done', 'Command timed out after 120s'],
    ['node scripts/build.mjs', 'Exit code 1\nPermission to use Bash with command node scripts/build.mjs was denied by the sandbox'],
  ];
  await stopWith(root, 'benign', calls);
  await stopWith(root, 'benign-again', calls);
  assert.deepEqual(await readInbox(root), []);
});

test('a command that fails twice in a session becomes one candidate that carries the error', async () => {
  const root = await project();
  await stopWith(root, 'twice', [buildFailure, ['npm test', 'ok', false], buildFailure]);
  const inbox = await readInbox(root);
  assert.equal(inbox.length, 1);
  const [record] = inbox;
  assert.equal(record.type, 'failure');
  assert.equal(record.subject, 'command failure: node scripts/build.mjs');
  assert.equal(record.statement, 'Command `node scripts/build.mjs` failed 2 time(s) across 1 session(s): Error: Cannot find module x');
  assert.deepEqual(record.tags, ['session-close', AUTO_CAPTURE_TAG]);
  assert.ok(record.evidence.some((entry) => entry.kind === 'command' && entry.ref === 'node scripts/build.mjs'), 'cites the command');
  assert.match(record.evidence[0].ref, /^transcript:twice/);
});

test('a repeated Stop, or more failures of the same kind, never add the same candidate again', async () => {
  const root = await project({ policy: { auto_review: { trigger: [] } } });
  await stopWith(root, 'again', [buildFailure, buildFailure]);
  const first = await readFile(join(root, '.mnema', 'inbox.jsonl'), 'utf8');
  await stopWith(root, 'again', [buildFailure, buildFailure, buildFailure]);
  assert.equal(await readFile(join(root, '.mnema', 'inbox.jsonl'), 'utf8'), first);
  assert.match(await hookLog(root), /captured 0 candidate\(s\), 1 already recorded/);
  const state = await readHookStateFile(root);
  assert.equal(state.command_failures['node scripts/build.mjs'].count, 3, 'the session count is replaced, not added to');
});

test('a command that failed once in each of two sessions is captured in the second', async () => {
  const root = await project();
  await stopWith(root, 'session-a', [buildFailure]);
  assert.deepEqual(await readInbox(root), [], 'one failure alone is only remembered');
  assert.deepEqual((await readHookStateFile(root)).command_failures['node scripts/build.mjs'].sessions, ['session-a']);

  await stopWith(root, 'session-b', [buildFailure]);
  const inbox = await readInbox(root);
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].statement, 'Command `node scripts/build.mjs` failed 2 time(s) across 2 session(s): Error: Cannot find module x');
  const entry = (await readHookStateFile(root)).command_failures['node scripts/build.mjs'];
  assert.deepEqual([entry.count, entry.sessions], [2, ['session-a', 'session-b']]);
});

test('a one-off real failure, or one that was fixed in its session, is not captured', async () => {
  const root = await project();
  await stopWith(root, 'one-off', [['make deploy', 'Exit code 2\nmake: *** [deploy] Error 1']]);
  assert.deepEqual(await readInbox(root), []);

  // Fixed in its own session: a later failure elsewhere does not pair with it.
  await stopWith(root, 'fixed', [buildFailure]);
  await stopWith(root, 'fixed', [buildFailure, ['node scripts/build.mjs', 'built', false]]);
  assert.deepEqual((await readHookStateFile(root)).command_failures['node scripts/build.mjs'], undefined);
  await stopWith(root, 'later', [buildFailure]);
  assert.deepEqual(await readInbox(root), []);
});

test('secrets in the error line are redacted from the candidate and the state', async () => {
  const root = await project();
  const secret = 'AKIAIOSFODNN7EXAMPLE';
  const leak = ['node scripts/deploy.mjs --key ' + secret, `Exit code 1\nError: auth failed for key ${secret}`];
  await stopWith(root, 'secret', [leak, leak]);
  const inbox = await readInbox(root);
  assert.equal(inbox.length, 1);
  assert.match(inbox[0].statement, /\[redacted\]/);
  assert.ok(!JSON.stringify(inbox).includes(secret), 'the secret is nowhere in the candidate');
  assert.ok(!(await readFile(join(root, '.mnema', 'cache', 'hook-state.json'), 'utf8')).includes(secret), 'nor in the hook state');
});

test('recording failures keeps the other hook-state fields and caps the map', async () => {
  const root = await project();
  const statePath = join(root, '.mnema', 'cache', 'hook-state.json');
  await mkdir(join(root, '.mnema', 'cache'), { recursive: true });
  // The offered candidate must still be in the inbox, or the Stop prunes its offer.
  const offered = memoryRecord('mem_offered', { status: 'candidate', review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null }, created_by: 'agent' });
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), toJsonl([offered]), 'utf8');
  const offers = { mem_offered: { session: 'other', offered_at: T0, state: 'left' } };
  const old = Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`tool-${index} run`, {
    count: 1, last_failed_at: new Date(Date.UTC(2026, 7, 1, 0, index)).toISOString(), sessions: ['old'], runs: { old: 1 },
  }]));
  await writeFile(statePath, JSON.stringify({
    version: 1,
    sessions: { captureme: { docs: { warned: ['docs/a.md'] }, guard_seen: ['mem_seen'], updated_at: T0 } },
    in_session_offers: offers,
    command_failures: old,
  }), 'utf8');

  await stopWith(root, 'captureme', [buildFailure]);
  const state = await readHookStateFile(root);
  assert.deepEqual(state.in_session_offers, offers);
  assert.deepEqual(state.sessions.captureme.guard_seen, ['mem_seen']);
  assert.deepEqual(state.sessions.captureme.docs, { warned: ['docs/a.md'] });
  assert.equal(state.sessions.captureme.event, 'stop');
  assert.equal(Object.keys(state.command_failures).length, 200, 'capped at 200 commands');
  assert.ok(state.command_failures['node scripts/build.mjs'], 'the newest failure is kept');
  assert.ok(!state.command_failures['tool-0 run'], 'the least recently failed is dropped');
});

test('failure noise rules classify commands the way the guard reads them', () => {
  const run = (command, output = 'Exit code 1', exitCode = 1) => ({ command, output, exitCode, error: output.replace(/^Exit code \d+\n?/, '') });
  assert.equal(isBenignRun(run('sudo -u app grep -q x f')), true);
  assert.equal(isBenignRun(run('env CI=1 bash -c "test -f out.txt"')), true);
  assert.equal(isBenignRun(run('cd app && git grep needle')), true);
  assert.equal(isBenignRun(run('npm test && grep ok out.txt')), false, 'a real command beside the probe');
  assert.equal(isBenignRun(run('npm run build', 'Exit code 1\nError: boom', 1)), false);
  assert.equal(isBenignRun(run('npm run build', 'Exit code 1\nrequires approval', 1)), true);

  assert.equal(normalizeFailureCommand('env A=1 sudo bash -c "node scripts/build.mjs --prod --out dist/x.js"'), 'node scripts/build.mjs dist/x.js');
  assert.equal(normalizeFailureCommand('cd app && npm run build -- --watch'), 'npm run build');
  assert.equal(normalizeFailureCommand('node --test scripts/a.test.mjs'), 'node --test scripts/a.test.mjs');
  assert.equal(errorClass('Error: Cannot find module \'x\' at /tmp/a.js:12'), 'error: cannot find module');
});

// ---------------------------------------------------------------------------
// Claude Code settings merge

test('hooks install merges into settings.json, keeps user hooks, and is byte-stable on re-run', async () => {
  const root = await project();
  const userSettings = {
    permissions: { allow: ['Bash(npm test)'] },
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: './scripts/audit-bash.sh' }] }],
      Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }],
    },
    env: { FOO: 'bar' },
  };
  const settingsPath = join(root, '.claude', 'settings.json');
  await mkdir(join(root, '.claude'), { recursive: true });
  await writeFile(settingsPath, `${JSON.stringify(userSettings, null, 2)}\n`, 'utf8');

  const install = await runCli(['hooks', 'install', '--hooks', 'claude', '--root', root, '--json']);
  assert.equal(install.code, 0, install.stderr);
  assert.equal(JSON.parse(install.stdout).changes[0].result, 'updated');

  const merged = JSON.parse(await readFile(settingsPath, 'utf8'));
  assert.deepEqual(merged.permissions, userSettings.permissions);
  assert.deepEqual(merged.env, userSettings.env);
  assert.deepEqual(merged.hooks.PreToolUse[0], userSettings.hooks.PreToolUse[0], 'the user hook stays first and unchanged');
  assert.deepEqual(merged.hooks.Stop[0], userSettings.hooks.Stop[0]);
  assert.equal(merged.hooks.PreToolUse[1].matcher, 'Bash|Edit|Write|MultiEdit|NotebookEdit|Read|Grep|Glob');
  assert.equal(merged.hooks.UserPromptSubmit[0].hooks[0].command, hookCommand('user-prompt-submit'));
  assert.equal(merged.hooks.SessionStart[0].matcher, undefined);
  assert.equal('matcher' in merged.hooks.SessionStart[0], false);
  assert.equal(merged.hooks.SessionEnd[0].matcher, undefined);
  assert.equal(merged.hooks.SubagentStart.length, 1);
  assert.equal(merged.hooks.SubagentStart[0].matcher, undefined);
  assert.equal(merged.hooks.SubagentStart[0].hooks[0].command, hookCommand('subagent-start'));
  assert.equal(merged.hooks.Stop[1].hooks[0].command, hookCommand('stop'));
  // The project file is committed, so its commands name no path on this machine.
  assert.equal(hookCommandBin(merged.hooks.Stop[1].hooks[0].command), null);
  assert.ok(!JSON.stringify(merged).includes(DEFAULT_MEMORY_BIN));

  const bytes = await readFile(settingsPath);
  const again = await runCli(['hooks', 'install', '--hooks', 'claude', '--root', root, '--json']);
  assert.equal(JSON.parse(again.stdout).changes[0].result, 'unchanged');
  assert.ok((await readFile(settingsPath)).equals(bytes), 'a re-run leaves settings.json byte-identical');

  // The project file names no CLI path, so status resolves the CLI by the
  // lookup chain; pin it with MNEMA_BIN so the result does not depend on
  // what this machine has installed (CI has no ~/.agents/bin).
  const status = await runCli(['hooks', 'status', '--root', root, '--json'], { env: { MNEMA_BIN: cliPath } });
  const claude = JSON.parse(status.stdout).targets.find((entry) => entry.target === 'claude');
  assert.equal(claude.installed, true);
  assert.equal(claude.bin, cliPath);
  assert.equal(claude.bin_exists, true);

  const uninstall = await runCli(['hooks', 'uninstall', '--hooks', 'claude', '--root', root]);
  assert.equal(uninstall.code, 0, uninstall.stderr);
  assert.deepEqual(JSON.parse(await readFile(settingsPath, 'utf8')), userSettings, 'uninstall removes only mnema hooks');

  await writeFile(settingsPath, '{ "hooks": ', 'utf8');
  const broken = await runCli(['hooks', 'install', '--hooks', 'claude', '--root', root, '--json']);
  assert.equal(JSON.parse(broken.stdout).changes[0].result, 'skipped');
  assert.equal(await readFile(settingsPath, 'utf8'), '{ "hooks": ', 'invalid JSON is never overwritten');

  assert.equal((await runCli(['hooks', 'install', '--hooks', 'bogus', '--root', root])).code, 1);
});

test('hooks install writes full Codex parity hooks (including PreCompact and SubagentStart)', async () => {
  const root = await project();
  const install = await runCli(['hooks', 'install', '--hooks', 'codex', '--root', root, '--json']);
  assert.equal(install.code, 0, install.stderr);
  const codex = JSON.parse(await readFile(join(root, '.codex', 'hooks.json'), 'utf8'));
  assert.ok(codex.hooks.SessionStart);
  assert.ok(codex.hooks.PreCompact);
  assert.ok(codex.hooks.SubagentStart);
  assert.match(codex.hooks.SessionStart[0].matcher, /\bfork\b/);
  assert.match(codex.hooks.PreToolUse[0].matcher, /\bexec_command\b/);
});

test('the hook command runs from settings through a shell and honours MNEMA_BIN', async () => {
  const root = await project();
  const command = hookCommand('session-start', join(root, 'moved', 'mnema.mjs'));
  const input = JSON.stringify({ source: 'startup', cwd: root });

  // No CLI anywhere (empty HOME, PATH without mnema, no shim): one visible notice.
  await rm(join(root, '.mnema', 'bin'), { recursive: true, force: true });
  const emptyHome = await mkdtemp(join(tmpdir(), 'mnema-hooks-home-'));
  const bare = cleanEnv({ HOME: emptyHome, PATH: `${join(process.execPath, '..')}:/usr/bin:/bin` });
  const missing = spawnSync('/bin/sh', ['-c', command], { input, cwd: root, encoding: 'utf8', env: bare });
  assert.equal(missing.status, 0);
  assert.match(JSON.parse(missing.stdout).systemMessage, /mnema is not installed on this machine/);

  const overridden = spawnSync('/bin/sh', ['-c', command], { input, encoding: 'utf8', env: cleanEnv({ MNEMA_BIN: cliPath }) });
  assert.equal(overridden.status, 0, overridden.stderr);
  assert.match(additionalContext(overridden.stdout, 'SessionStart'), /mem hooks export trap/);
});

// ---------------------------------------------------------------------------
// git hooks

test('git hooks chain an existing hook, import commits, and uninstall cleanly', async () => {
  // AI review off: the background post-commit review would otherwise race the inbox check.
  const root = await project({ policy: {} });
  await git(root, ['init', '-q']);
  const hooksDir = join(root, '.git', 'hooks');
  await mkdir(hooksDir, { recursive: true });
  const userHook = '#!/bin/sh\necho ran >> "$(git rev-parse --git-dir)/user-hook.log"\n';
  await writeFile(join(hooksDir, 'post-commit'), userHook, { mode: 0o755 });

  const install = await runCli(['hooks', 'install', '--hooks', 'git', '--root', root, '--json']);
  assert.equal(install.code, 0, install.stderr);
  assert.equal(JSON.parse(install.stdout).changes[0].result, 'chained');
  assert.equal(await readFile(join(hooksDir, `post-commit${CHAINED_SUFFIX}`), 'utf8'), userHook);

  await writeFile(join(root, 'app.js'), 'console.log(1);\n', 'utf8');
  await git(root, ['add', 'app.js']);
  await git(root, ['commit', '-q', '-m', 'Add the app entry point']);
  assert.equal(await readFile(join(root, '.git', 'user-hook.log'), 'utf8'), 'ran\n', 'the original hook still runs');
  const inbox = await readInbox(root);
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].status, 'candidate');
  assert.match(inbox[0].statement, /Add the app entry point/);

  // A memory-only commit adds no candidate.
  await git(root, ['add', '.mnema']);
  await git(root, ['commit', '-q', '-m', 'Record memory']);
  assert.equal((await readInbox(root)).length, 1);

  const again = await runCli(['hooks', 'install', '--hooks', 'git', '--root', root, '--json']);
  assert.equal(JSON.parse(again.stdout).changes[0].result, 'unchanged');

  const uninstall = await runCli(['hooks', 'uninstall', '--hooks', 'git', '--root', root]);
  assert.equal(uninstall.code, 0, uninstall.stderr);
  assert.equal(await readFile(join(hooksDir, 'post-commit'), 'utf8'), userHook, 'the original hook is restored');
  await assert.rejects(stat(join(hooksDir, `post-commit${CHAINED_SUFFIX}`)), { code: 'ENOENT' });
});

test('git hooks honour core.hooksPath and the pre-commit guard blocks with exit 2', async () => {
  const root = await project({
    policy: {
      mode: 'block-capable',
      domains: [{ name: 'live-data', outcome: 'block', reason: 'Live exports are owner-only.', paths: ['data/live/**'] }],
    },
  });
  await git(root, ['init', '-q']);
  await git(root, ['config', 'core.hooksPath', '.githooks']);

  const install = await runCli(['hooks', 'install', '--hooks', 'git,pre-commit', '--root', root, '--json']);
  assert.equal(install.code, 0, install.stderr);
  assert.deepEqual(JSON.parse(install.stdout).changes.map((change) => [change.path, change.result]), [
    ['.githooks/post-commit', 'created'],
    ['.githooks/post-merge', 'created'],
    ['.githooks/pre-commit', 'created'],
  ]);

  await mkdir(join(root, 'data', 'live'), { recursive: true });
  await writeFile(join(root, 'data', 'live', 'export.csv'), 'a,b\n', 'utf8');
  await git(root, ['add', 'data/live/export.csv']);
  await assert.rejects(git(root, ['commit', '-q', '-m', 'Touch live data']), (error) => {
    assert.notEqual(error.code, 0, 'git refuses the commit');
    assert.match(error.stderr, /mnema guard stopped this commit \(block\)/);
    assert.match(error.stderr, /live-data/);
    return true;
  });
  const direct = spawnSync(join(root, '.githooks', 'pre-commit'), [], { cwd: root, encoding: 'utf8', env: cleanEnv() });
  assert.equal(direct.status, 2, 'the hook itself exits 2 on block');

  await git(root, ['reset', '-q']);
  await writeFile(join(root, 'ok.txt'), 'fine\n', 'utf8');
  await git(root, ['add', 'ok.txt']);
  await git(root, ['commit', '-q', '-m', 'Add a safe file']);
});

// ---------------------------------------------------------------------------
// scaffold

test('scaffold installs hooks by default, reports them, and skips them with --hooks none', async () => {
  const withHooks = await mkdtemp(join(tmpdir(), 'mnema-hooks-scaffold-'));
  await git(withHooks, ['init', '-q']);
  const result = await runCli(['scaffold', 'adopt-existing', '--import', 'none', '--root', withHooks, '--json']);
  assert.equal(result.code, 0, result.stderr);
  const body = JSON.parse(result.stdout);
  assert.deepEqual(body.hooks.changes.map((change) => [change.target, change.result]), [['claude', 'created'], ['git', 'created'], ['git', 'created']]);
  assert.ok(JSON.parse(await readFile(join(withHooks, '.claude', 'settings.json'), 'utf8')).hooks.SessionStart);

  const text = await runCli(['scaffold', 'adopt-existing', '--import', 'none', '--root', withHooks]);
  assert.match(text.stdout, /## Harness Hooks/);
  assert.match(text.stdout, /claude: `\.claude\/settings\.json` unchanged/);

  const without = await mkdtemp(join(tmpdir(), 'mnema-hooks-none-'));
  const none = await runCli(['scaffold', 'adopt-existing', '--import', 'none', '--hooks', 'none', '--root', without, '--json']);
  assert.equal(none.code, 0, none.stderr);
  assert.deepEqual(JSON.parse(none.stdout).hooks.changes, []);
  await assert.rejects(stat(join(without, '.claude')), { code: 'ENOENT' });

  const again = await runCli(['scaffold', 'adopt-existing', '--import', 'none', '--hooks', 'none', '--root', withHooks, '--json']);
  assert.equal(again.code, 0, again.stderr);
  await assert.rejects(stat(join(withHooks, '.git', 'mnema-git-hooks-off')), { code: 'ENOENT' }, 'installed git hooks stay on, so upkeep repairs them');

  const off = await mkdtemp(join(tmpdir(), 'mnema-hooks-off-'));
  await git(off, ['init', '-q']);
  await git(off, ['config', 'core.hooksPath', '/dev/null']);
  const noHooks = await runCli(['scaffold', 'adopt-existing', '--import', 'none', '--hooks', 'none', '--root', off, '--json']);
  assert.equal(noHooks.code, 0, noHooks.stderr);

  const bad = await runCli(['scaffold', 'adopt-existing', '--hooks', 'claude,none', '--root', without]);
  assert.equal(bad.code, 1);
});

// ---------------------------------------------------------------------------
// timing

test('session-start and pre-tool-use stay under one second on a typical ledger', async (t) => {
  const events = Array.from({ length: 300 }, (_, index) => memoryRecord(`mem_hooks_timing_${String(index).padStart(3, '0')}`, {
    type: ['trap', 'decision', 'failure', 'invariant', 'result'][index % 5],
    statement: `Record ${index} about src/module-${index}/index.js and its behaviour under load.`,
  }));
  const root = await project({ events });

  const time = (event, input) => {
    const runs = [0, 1, 2].map(() => runHook(event, input));
    runs.forEach((run) => assert.equal(run.code, 0, run.stderr));
    return runs.map((run) => run.ms).sort((left, right) => left - right)[1];
  };
  const start = time('session-start', { source: 'startup', cwd: root });
  const bash = time('pre-tool-use', toolInput(root, 'Bash', { command: 'node src/module-7/index.js --check' }));
  const edit = time('pre-tool-use', toolInput(root, 'Write', { file_path: join(root, 'src', 'module-9', 'index.js'), content: '' }));
  t.diagnostic(`median ms: session-start ${start.toFixed(0)}, pre-tool-use bash ${bash.toFixed(0)}, edit ${edit.toFixed(0)}`);
  for (const [name, ms] of [['session-start', start], ['pre-tool-use bash', bash], ['pre-tool-use edit', edit]]) {
    assert.ok(ms < 1000, `${name} took ${ms.toFixed(0)} ms`);
  }
});

test('user-prompt-submit context watchdog tracks 150K/200K thresholds, handoff completeness, and disabled/missing cases', async (t) => {
  const claudeUsage = (tokens) => `${JSON.stringify({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      usage: { input_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: tokens - 1000 },
    },
  })}\n`;

  // Default policy (docs_access is off, watchdog is enabled by default)
  const root = await project();
  const transcript = join(root, 'claude-session.jsonl');
  const prompt = (sessionId, text = 'continue', tx = transcript, cwd = root) =>
    runHook('user-prompt-submit', { session_id: sessionId, transcript_path: tx, cwd, hook_event_name: 'UserPromptSubmit', prompt: text });

  // Missing transcript and non-memory project stay silent
  assert.equal(prompt('s-missing', 'hi', join(root, 'nope.jsonl')).stdout, '');
  const nonMemory = await mkdtemp(join(tmpdir(), 'mnema-no-mem-'));
  t.after(() => rm(nonMemory, { recursive: true, force: true }));
  await writeFile(transcript, claudeUsage(210_000), 'utf8');
  assert.equal(runHook('user-prompt-submit', { session_id: 's-nonmem', transcript_path: transcript, cwd: nonMemory, prompt: 'hi' }, { cwd: nonMemory }).stdout, '');

  // 140K -> silent
  await writeFile(transcript, claudeUsage(140_000), 'utf8');
  assert.equal(prompt('s1').stdout, '');

  // 160K -> one warn line <= 250 chars, repeat silent
  await writeFile(transcript, claudeUsage(160_000), 'utf8');
  const warnRes = prompt('s1');
  assert.equal(warnRes.code, 0);
  const warnText = additionalContext(warnRes.stdout, 'UserPromptSubmit');
  assert.match(warnText, /160K/);
  assert.ok(warnText.length <= 250);
  assert.equal(prompt('s1').stdout, '');

  // 210K -> one handoff prompt <= 250 chars, repeat silent
  await writeFile(transcript, claudeUsage(210_000), 'utf8');
  const handoffRes = prompt('s1');
  const handoffText = additionalContext(handoffRes.stdout, 'UserPromptSubmit');
  assert.match(handoffText, /mnema handoff/);
  assert.ok(handoffText.length <= 250);
  assert.equal(prompt('s1').stdout, '');

  // The agent runs the command in this session, so its real output is in the transcript.
  const runInSession = async (...args) => {
    const { stdout } = await runCli(['handoff', ...args, '--root', root]);
    assert.ok(stdout.length > 0);
    await appendFile(transcript, `${JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: stdout }] } })}\n`);
  };
  // Incomplete handoff -> lists missing fields <= 250 chars, repeat silent
  await runInSession('Stage: P4 S6\nOpen tasks: finish', '--json');
  const incText = additionalContext(prompt('s1').stdout, 'UserPromptSubmit');
  assert.match(incText, /files touched/i);
  assert.match(incText, /failing tests/i);
  assert.match(incText, /next command/i);
  assert.ok(incText.length <= 250);
  assert.equal(prompt('s1').stdout, '');

  // Complete handoff -> "handoff complete; /clear is safe" <= 250 chars, repeat silent
  // Another session writes it first: reading or checking it here proves nothing about this session's work.
  const complete = 'Stage: P4 S6\nOpen tasks: none\nFiles touched: hooks.mjs\nFailing tests: none\nNext command: node test/run-all.mjs';
  assert.equal((await runCli(['handoff', complete, '--root', root])).code, 0);
  for (const read of [['--check'], ['--check', '--json'], [], ['--json']]) await runInSession(...read);
  assert.equal(prompt('s1').stdout, '');
  // Its own write counts, here as --json prints it (the same text again: "changed": false).
  await runInSession(complete, '--json');
  const doneText = additionalContext(prompt('s1').stdout, 'UserPromptSubmit');
  assert.match(doneText, /handoff complete; \/clear is safe/);
  assert.ok(doneText.length <= 250);
  assert.equal(prompt('s1').stdout, '');

  // context.watchdog.enabled: false -> silent even at 210K
  const disabledRoot = await project({
    policy: { ...defaultPolicy(), context: { watchdog: { enabled: false } } },
  });
  const disabledRes = runHook('user-prompt-submit', {
    session_id: 's-off',
    transcript_path: transcript,
    cwd: disabledRoot,
    hook_event_name: 'UserPromptSubmit',
    prompt: 'hi',
  });
  assert.equal(disabledRes.code, 0);
  assert.equal(disabledRes.stdout, '');
});

test('hooks install deletes legacy SessionStart matcher on re-run without emitting matcher: null', async () => {
  const root = await project();
  const settingsPath = join(root, '.claude', 'settings.json');
  await mkdir(join(root, '.claude'), { recursive: true });
  await writeFile(settingsPath, JSON.stringify({
    hooks: {
      SessionStart: [{ matcher: 'startup|resume|clear|compact', hooks: [{ type: 'command', command: hookCommand('session-start'), timeout: 10 }] }],
    },
  }, null, 2));

  const install = await runCli(['hooks', 'install', '--hooks', 'claude', '--root', root, '--json']);
  assert.equal(install.code, 0, install.stderr);
  const raw = await readFile(settingsPath, 'utf8');
  assert.doesNotMatch(raw, /"matcher":\s*null/);
  const merged = JSON.parse(raw);
  assert.equal('matcher' in merged.hooks.SessionStart[0], false);
});

test('hooks and helpers honor MNEMA_CLI_NAME across session-start, prompts, guard, pre-commit, and review', async () => {
  const root = await project({
    policy: {
      ...withAiOff(),
      mode: 'block-capable',
      context: { boot: 'lite', docs_access: 'warn', watchdog: { enabled: true, warn: 100, handoff: 200 } },
      domains: [{ name: 'live', outcome: 'block', reason: 'Live only.', paths: ['live/**'] }],
    },
    records: [memoryRecord('mem_cli_guard_trap', { subject: 'live trap', statement: 'Do not touch live.', triggers: { paths: ['live/**'] } })],
  });
  await git(root, ['init', '-q']);
  await git(root, ['config', 'user.email', 'test@example.com']);
  await git(root, ['config', 'user.name', 'Test']);

  const prev = process.env.MNEMA_CLI_NAME;
  process.env.MNEMA_CLI_NAME = 'aw-memory';
  try {
    assert.equal(sessionStartDeltaLine(), 'Project memory unchanged since this session\'s earlier card (aw-memory boot --lite to reprint).');

    const s1 = await runHookDirect('session-start', JSON.stringify({ session_id: 'cli-name-1', source: 'startup', cwd: root }), { root });
    assert.match(additionalContext(s1.stdout, 'SessionStart'), /`aw-memory search "<topic>"`/);
    const s1Resume = await runHookDirect('session-start', JSON.stringify({ session_id: 'cli-name-1', source: 'resume', cwd: root }), { root });
    assert.equal(additionalContext(s1Resume.stdout, 'SessionStart'), sessionStartDeltaLine());

    // Full boot mode also honors MNEMA_CLI_NAME (including staleNote)
    await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify({
      ...defaultPolicy(),
      ...withAiOff(),
      mode: 'block-capable',
      context: { boot: 'full', docs_access: 'warn', watchdog: { enabled: true } },
      domains: [{ name: 'live', outcome: 'block', reason: 'Live only.', paths: ['live/**'] }],
    }), 'utf8');
    await mkdir(join(root, 'docs'), { recursive: true });
    await writeFile(join(root, 'docs', 'mem_cli_guard_trap.md'), 'other content\n', 'utf8');
    await checkFreshness(root);
    const sFull = await runHookDirect('session-start', JSON.stringify({ session_id: 'cli-name-full', source: 'startup', cwd: root }), { root });
    const sFullText = additionalContext(sFull.stdout, 'SessionStart');
    assert.match(sFullText, /Hooks: the aw-memory guard/);
    const sFullPrompt = additionalContext((await runHookDirect('user-prompt-submit', JSON.stringify({ session_id: 'cli-name-full', prompt: 'continue', cwd: root }), { root })).stdout, 'UserPromptSubmit');
    // The stale count moved from SessionStart to the first prompt (turn 0).
    assert.match(sFullPrompt, /possibly stale \(`aw-memory freshness recheck`\)/);
    assert.doesNotMatch(sFullText, /possibly stale/);

    // >3 guard findings, evaluateGuard notes, writeStageOrHandoff, compact search footer, and isBenignRun
    const manyFindings = Array.from({ length: 4 }, (_, idx) => ({
      outcome: 'warn',
      rule: 'policy.command',
      pattern: `cmd-${idx}`,
      message: `warn ${idx}`,
      record_ids: [],
      matched: [],
    }));
    const rendered = renderHookFindings(manyFindings, [], 'aw-memory guard warning:');
    assert.match(rendered.text, /\+1 more \(run aw-memory guard to list them all\)/);

    const guardRes = evaluateGuard([
      memoryRecord('mem_auto_warn', {
        type: 'invariant',
        statement: 'Editing live/a.txt breaks things.',
        evidence: [{ kind: 'file', ref: 'live/a.txt:1', quote: 'x', observed_at: T0 }],
        review: { state: 'reviewed', reviewed_by: 'auto', reviewed_at: T0 },
      }),
      memoryRecord('mem_stale_warn', {
        type: 'invariant',
        statement: 'Editing live/a.txt is guarded.',
        evidence: [{ kind: 'file', ref: 'live/a.txt:1', quote: 'x', observed_at: T0 }],
        freshness: { state: 'needs_recheck' },
      }),
    ], { ...defaultPolicy(), mode: 'block-capable', record_outcomes: { ...defaultPolicy().record_outcomes, invariant: 'block' } }, { paths: ['live/a.txt'] }, { root });
    assert.match(guardRes.notes.find((n) => n.kind === 'auto_review').message, /\(aw-memory review\)/);
    assert.match(guardRes.notes.find((n) => n.kind === 'freshness').message, /`aw-memory freshness recheck`/);

    const stageRes = await writeStageOrHandoff(root, 'state', 'Phase C2 testing');
    assert.equal(stageRes.ok, true);
    const eventsAfterStage = (await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    assert.match(eventsAfterStage.at(-1).evidence[0].ref, /^cli: aw-memory stage/);

    const compactSearch = renderSearchMatchesCompact([memoryRecord('mem_search_1')]);
    assert.match(compactSearch, /details: `aw-memory show <id>`/);

    assert.equal(isBenignRun({ command: 'rm -rf /tmp/x', output: 'aw-memory guard stopped this Bash call', exitCode: 2, error: '' }), true);

    // user-prompt-submit docs note & watchdog
    const transcript = join(root, 'wd.jsonl');
    await writeFile(transcript, `${JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 160000 } },
    })}\n`, 'utf8');
    const up = await runHookDirect('user-prompt-submit', JSON.stringify({ session_id: 'cli-name-up', transcript_path: transcript, cwd: root, prompt: 'use the docs please' }), { root });
    const upText = additionalContext(up.stdout, 'UserPromptSubmit');
    assert.match(upText, /aw-memory: the user asked for the project docs/);
    assert.match(upText, /aw-memory watchdog:/);

    // pre-tool-use block message
    const blocked = await runHookDirect('pre-tool-use', JSON.stringify({ session_id: 'cli-name-ptu', cwd: root, tool_name: 'Edit', tool_input: { file_path: join(root, 'live', 'a.txt') } }), { root });
    assert.equal(blocked.exitCode, 2);
    assert.match(blocked.stderr, /aw-memory guard stopped this Edit call/);

    // pre-commit block message
    await mkdir(join(root, 'live'), { recursive: true });
    await writeFile(join(root, 'live', 'a.txt'), 'hi\n', 'utf8');
    await git(root, ['add', 'live/a.txt']);
    const pc = await runHookDirect('pre-commit', '', { root, cwd: root });
    assert.equal(pc.exitCode, 2);
    assert.match(pc.stderr, /aw-memory guard stopped this commit/);

    // inSessionReviewReason
    assert.match(inSessionReviewReason([{ id: 'mem_1', type: 'decision', subject: 'test' }], 1), /^aw-memory: 1 low-risk memory candidate/);
    const evidence = ['a', 'b', 'c', 'd'].map((name) => ({ kind: 'file', ref: `src/${name}.mjs:1` }));
    const asked = inSessionReviewReason([{ id: 'mem_1', type: 'decision', subject: 'test', statement: `We keep one queue. ${'x'.repeat(400)}`, evidence }], 1);
    assert.match(asked, /We keep one queue\. x+\.\.\.\n/, 'the statement, clipped');
    assert.match(asked, /evidence: file:src\/a\.mjs:1, file:src\/b\.mjs:1, file:src\/c\.mjs:1\n/);
    assert.match(asked, /open the cited evidence/);
    assert.doesNotMatch(asked, /review list/, 'what to review is already here');
  } finally {
    if (prev === undefined) delete process.env.MNEMA_CLI_NAME;
    else process.env.MNEMA_CLI_NAME = prev;
  }
});

test('postCommitHook skips storeDir-only commits, skips archived/existing candidate IDs without duplicate_id, and surfaces corpus errors', async () => {
  const root = await project({ policy: {} });
  await git(root, ['init', '-q']);
  await git(root, ['config', 'user.email', 'test@example.com']);
  await git(root, ['config', 'user.name', 'Test']);

  // Normal commit imported
  await writeFile(join(root, 'src.js'), 'export const x = 1;\n', 'utf8');
  await git(root, ['add', 'src.js']);
  await git(root, ['commit', '-q', '-m', 'Add src']);

  const first = await postCommitHook(root);
  assert.equal(first.trigger, true);
  assert.match(first.log, /imported 1 commit candidate/);

  // Re-running when candidate is already in inbox skips before appendImportCandidates (no trigger)
  const dupInbox = await postCommitHook(root);
  assert.equal(dupInbox.trigger, false);
  assert.equal(dupInbox.log, null);

  // Move candidate to events.archive.jsonl and clear inbox -> still skipped with no ledger.duplicate_id and no trigger
  const [candidate] = await importGitCandidates(root, { limit: 1 });
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), '', 'utf8');
  await writeFile(join(root, '.mnema', 'events.archive.jsonl'), `${JSON.stringify(candidate)}\n`, 'utf8');
  const dupArchived = await postCommitHook(root);
  assert.equal(dupArchived.trigger, false);
  assert.equal(dupArchived.log, null);

  // Store-dir-only commit under MNEMA_STORE_DIR=.aw/memory is skipped
  const storeRoot = await mkdtemp(join(tmpdir(), 'mnema-awstore-'));
  await git(storeRoot, ['init', '-q']);
  await git(storeRoot, ['config', 'user.email', 'test@example.com']);
  await git(storeRoot, ['config', 'user.name', 'Test']);
  await mkdir(join(storeRoot, '.aw', 'memory'), { recursive: true });
  await writeFile(join(storeRoot, '.aw', 'memory', 'events.jsonl'), '', 'utf8');
  await writeFile(join(storeRoot, '.aw', 'memory', 'inbox.jsonl'), '', 'utf8');
  await writeFile(join(storeRoot, '.aw', 'memory', 'policy.yaml'), 'mode: warn-only\n', 'utf8');
  await git(storeRoot, ['add', '.aw/memory']);
  await git(storeRoot, ['commit', '-q', '-m', 'Memory update']);
  const prevStore = process.env.MNEMA_STORE_DIR;
  process.env.MNEMA_STORE_DIR = '.aw/memory';
  try {
    const skippedStore = await postCommitHook(storeRoot);
    assert.equal(skippedStore.trigger, false);
    assert.equal(skippedStore.log, null);
  } finally {
    if (prevStore === undefined) delete process.env.MNEMA_STORE_DIR;
    else process.env.MNEMA_STORE_DIR = prevStore;
  }

  // Spooling under lock still works with the pre-check
  await writeFile(join(root, 'src2.js'), 'export const y = 2;\n', 'utf8');
  await git(root, ['add', 'src2.js']);
  await git(root, ['commit', '-q', '-m', 'Add src2']);
  const lock = await acquireFileLock(join(root, '.mnema', 'cache', MEMORY_LOCK_FILENAME), { waitMs: 500 });
  assert.ok(lock, 'lock acquired for spool test');
  try {
    const spooled = await postCommitHook(root);
    assert.equal(spooled.trigger, true);
    assert.match(spooled.log, /spooled 1 commit candidate\(s\): memory was busy/);
  } finally {
    await lock.release();
  }

  // Corrupt corpus surfaces diagnostic in log
  await writeFile(join(root, '.mnema', 'events.jsonl'), '{bad json\n', 'utf8');
  const broken = await postCommitHook(root);
  assert.equal(broken.trigger, false);
  assert.match(broken.log, /^commit import failed:/);
});

test('sessionCaptureHook logs missing transcript ENOENT at level info', async () => {
  const root = await project({ policy: {} });
  const res = await sessionCaptureHook(root, { transcript_path: join(root, 'missing.jsonl') }, 'stop');
  assert.equal(res.log, 'capture skipped: transcript not found');
  assert.equal(res.level, 'info');
});

test('renderGitHook uses gitDirLookup + resolveChain and runs in main repo and linked worktree even when baked fallback is gone', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'mnema-portable-githook-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const repo = join(base, 'repo');
  const wt = join(base, 'repo-wt');
  const fakeBinDir = join(base, 'fake-bin');
  await mkdir(repo, { recursive: true });
  await mkdir(fakeBinDir, { recursive: true });

  await git(repo, ['init', '-q']);
  await git(repo, ['config', 'user.email', 'test@example.com']);
  await git(repo, ['config', 'user.name', 'Test']);
  assert.equal((await runCli(['init', '--root', repo])).code, 0);
  await writeFile(join(repo, '.mnema', 'policy.yaml'), '{}\n', 'utf8');
  await writeFile(join(repo, 'README.md'), '# Repo\n', 'utf8');
  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-q', '-m', 'Initial commit']);
  await git(repo, ['worktree', 'add', '-q', wt, '-b', 'wt-branch']);

  const script = renderGitHook('post-commit', '/nonexistent/deleted-worktree/bin/mnema.mjs');
  assert.match(script, /rev-parse --path-format=absolute --git-common-dir/);
  assert.match(script, /command -v mnema/);
  assert.match(script, /"\$HOME\/\.agents\/bin\/mnema"/);
  assert.match(script, /elif b="\/nonexistent\/deleted-worktree\/bin\/mnema\.mjs"/);

  // Install a hook with a nonexistent baked path; put a `mnema` wrapper on PATH and clear the pin so PATH resolution is exercised.
  const hooksDir = join(repo, '.git', 'hooks');
  await mkdir(hooksDir, { recursive: true });
  await writeFile(join(hooksDir, 'post-commit'), script, { mode: 0o755 });
  await rm(join(repo, '.git', 'mnema-bin'), { force: true });
  await writeFile(join(fakeBinDir, 'mnema'), `#!/bin/sh\nexec "${process.execPath}" "${cliPath}" "$@"\n`, { mode: 0o755 });

  // Commit in main repo via PATH
  await writeFile(join(repo, 'main.js'), 'export const a = 1;\n', 'utf8');
  await git(repo, ['add', 'main.js']);
  await execFile('git', ['commit', '-q', '-m', 'Main repo portable hook commit'], {
    cwd: repo,
    env: cleanEnv({ PATH: `${fakeBinDir}:${process.env.PATH}` }),
  });

  // Commit in linked worktree via MNEMA_BIN (with fake PATH empty of mnema)
  await writeFile(join(wt, 'wt.js'), 'export const b = 2;\n', 'utf8');
  await execFile('git', ['add', 'wt.js'], { cwd: wt });
  await execFile('git', ['commit', '-q', '-m', 'Worktree portable hook commit'], {
    cwd: wt,
    env: cleanEnv({ MNEMA_BIN: cliPath }),
  });

  const inbox = await readInbox(repo);
  assert.ok(inbox.some((item) => /Main repo portable hook commit/.test(item.statement)), 'main repo post-commit ran via PATH');
  assert.ok(inbox.some((item) => /Worktree portable hook commit/.test(item.statement)), 'worktree post-commit ran via MNEMA_BIN');
});

test('applyHooks under aw-memory replaces an existing # mnema managed hook in place without creating .aw-chained', async (t) => {
  const repo = await project();
  t.after(() => rm(repo, { recursive: true, force: true }));
  await git(repo, ['init', '-q']);

  // Install standalone mnema git hook first
  const first = await applyHooks(repo, { action: 'install', targets: ['git'] });
  assert.equal(first.ok, true);
  const postCommitPath = join(repo, '.git', 'hooks', 'post-commit');
  const mnemaHook = await readFile(postCommitPath, 'utf8');
  assert.match(mnemaHook, /# mnema managed hook/);

  // Reinstall under aw-memory: should update in place, no .aw-chained or .mnema-chained
  const awEnv = cleanEnv({ MNEMA_CLI_NAME: 'aw-memory' });
  const replaced = await applyHooks(repo, { action: 'install', targets: ['git'], env: awEnv });
  assert.equal(replaced.ok, true);
  assert.equal(replaced.changes.find((c) => c.target === 'git').result, 'updated');
  const awHook = await readFile(postCommitPath, 'utf8');
  assert.match(awHook, /# aw-memory managed hook/);
  await assert.rejects(() => readFile(join(repo, '.git', 'hooks', 'post-commit.aw-chained'), 'utf8'));
  await assert.rejects(() => readFile(join(repo, '.git', 'hooks', 'post-commit.mnema-chained'), 'utf8'));

  // Status under both brands sees installed, and uninstall removes cleanly
  const statusAw = await hookStatus(repo, { env: awEnv });
  const gitTarget = statusAw.targets.find((target) => target.target === 'git');
  assert.equal(gitTarget.installed, true);
  assert.equal(gitTarget.chained, false);

  const removed = await applyHooks(repo, { action: 'uninstall', targets: ['git'], env: awEnv });
  assert.equal(removed.changes.find((c) => c.target === 'git').result, 'removed');
  await assert.rejects(() => readFile(postCommitPath, 'utf8'));
});

test('applyCursorExtras user-level install/uninstall creates a one-time backup of ~/.cursor/mcp.json', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'mnema-cursor-backup-'));
  t.after(() => rm(base, { recursive: true, force: true }));

  for (const [label, extraEnv, expectedSuffix] of [
    ['mnema', {}, '.mnema-backup'],
    ['aw', { MNEMA_CLI_NAME: 'aw-memory' }, '.aw-memory-backup'],
  ]) {
    const home = join(base, label, 'home');
    const repo = join(base, label, 'repo');
    const mcpPath = join(home, '.cursor', 'mcp.json');
    const backupPath = `${mcpPath}${expectedSuffix}`;
    const original = `${JSON.stringify({ mcpServers: { other: { command: 'other-mcp' } } }, null, 2)}\n`;
    await mkdir(join(home, '.cursor'), { recursive: true });
    await mkdir(repo, { recursive: true });
    await writeFile(mcpPath, original, 'utf8');

    const env = cleanEnv({ HOME: home, AW_HOME: home, ...extraEnv });
    const installed = await applyCursorExtras(repo, { action: 'install', user: true, env });
    assert.equal(installed.find((c) => c.target === 'cursor-mcp').result, 'updated');
    assert.equal(await readFile(backupPath, 'utf8'), original);

    // Subsequent uninstall keeps the original first backup intact.
    const uninstalled = await applyCursorExtras(repo, { action: 'uninstall', user: true, env });
    assert.equal(uninstalled.find((c) => c.target === 'cursor-mcp').result, 'removed');
    assert.equal(await readFile(backupPath, 'utf8'), original);
  }
});

test('Phase 2 Slice 2: default docs_access block covers reads+edits, shell mutations, apply_patch, product_docs exemption, no self-auth, and retired Stop doc-update', async (t) => {
  const root = await project({
    events: [memoryRecord('mem_doc_cov', { statement: 'src/app.js starts the worker.' })],
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'docs'), { recursive: true });
  await mkdir(join(root, 'website', 'docs'), { recursive: true });
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'docs', 'internal.md'), '# Internal\n', 'utf8');
  await writeFile(join(root, 'website', 'docusaurus.config.js'), 'module.exports = {};\n', 'utf8');
  await writeFile(join(root, 'website', 'docs', 'intro.md'), '# Product Docs\n', 'utf8');
  await writeFile(join(root, 'src', 'app.js'), 'export const x = 1;\n', 'utf8');

  // Remove policy.yaml so defaults apply (default docs_access must be 'block')
  await rm(join(root, '.mnema', 'policy.yaml'), { force: true });

  // 1. Default docs_access: 'block' denies Read, Grep, Glob, Edit, Write, apply_patch, and shell mutations on internal docs
  const blockedCalls = [
    ['Read', { file_path: join(root, 'docs', 'internal.md') }],
    ['Grep', { path: join(root, 'docs'), pattern: 'Internal' }],
    ['Glob', { path: join(root, 'docs'), pattern: '*.md' }],
    ['Glob', { path: root, pattern: 'docs/**/*.md' }],
    ['Edit', { file_path: join(root, 'docs', 'internal.md'), old_string: 'a', new_string: 'b' }],
    ['Write', { file_path: join(root, 'docs', 'internal.md'), content: '# New' }],
    ['apply_patch', { patch: '*** Begin Patch\n*** Update File: docs/internal.md\n@@\n-# Internal\n+# Changed\n*** End Patch' }],
    ['Bash', { command: 'cat docs/internal.md' }],
    ['Bash', { command: "sed '1q' docs/internal.md" }],
    ['Bash', { command: 'echo x > docs/internal.md' }],
    ['Bash', { command: 'echo x >> docs/internal.md' }],
    ['Bash', { command: 'echo x 1> docs/internal.md' }],
    ['Bash', { command: 'echo x 2> docs/internal.md' }],
    ['Bash', { command: 'echo x &> docs/internal.md' }],
    ['Bash', { command: 'echo x | tee docs/internal.md' }],
    ['Bash', { command: 'cp README.md docs/internal.md' }],
    ['Bash', { command: 'mv docs/internal.md docs/old.md' }],
    ['Bash', { command: 'rm docs/internal.md' }],
    ['Bash', { command: "sed -i 's/a/b/' docs/internal.md" }],
    ['Bash', { command: 'truncate -s 0 docs/internal.md' }],
    ['Bash', { command: 'dd if=/dev/zero of=docs/internal.md' }],
  ];
  for (const [toolName, toolArgs] of blockedCalls) {
    const res = await runHookDirect('pre-tool-use', JSON.stringify({ ...toolInput(root, toolName, toolArgs), session_id: 'p2-s1' }), { root });
    assert.equal(res.exitCode, 2, `expected exitCode 2 for ${toolName} ${JSON.stringify(toolArgs)}`);
    assert.doesNotMatch(res.stderr, /docs intent/);
    assert.match(res.stderr, /only when the user explicitly asks/i);
  }

  // 2. Edit-intent self-authorization and `mnema docs intent` are retired
  const intentCmd = await runHookDirect('pre-tool-use', JSON.stringify({ ...toolInput(root, 'Bash', { command: 'mnema docs intent docs/internal.md' }), session_id: 'p2-s1' }), { root });
  assert.equal(intentCmd.exitCode, 0);
  await runHookDirect('post-tool-use', JSON.stringify({ ...toolInput(root, 'Edit', { file_path: join(root, 'docs', 'internal.md') }), session_id: 'p2-s1' }), { root });
  const stillBlocked = await runHookDirect('pre-tool-use', JSON.stringify({ ...toolInput(root, 'Read', { file_path: join(root, 'docs', 'internal.md') }), session_id: 'p2-s1' }), { root });
  assert.equal(stillBlocked.exitCode, 2);

  // 3. Built doc surface (Docusaurus website/docs/**) is exempted even when matching human_docs
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify(withAiOff({
    ...defaultPolicy(),
    context: { docs_access: 'block', human_docs: ['docs/**', 'website/docs/**'] },
  }), null, 2), 'utf8');
  for (const [toolName, toolArgs] of [
    ['Read', { file_path: join(root, 'website', 'docs', 'intro.md') }],
    ['Edit', { file_path: join(root, 'website', 'docs', 'intro.md'), new_string: 'x' }],
    ['Grep', { path: join(root, 'website', 'docs'), pattern: 'Product' }],
  ]) {
    const allowedProd = await runHookDirect('pre-tool-use', JSON.stringify({ ...toolInput(root, toolName, toolArgs), session_id: 'p2-s1' }), { root });
    assert.equal(allowedProd.exitCode, 0, `expected product doc ${toolName} allowed`);
  }

  // 3b. Naming an exempted product_docs file in prompt must NOT unlock internal human_docs
  const prodPromptRes = await runHookDirect('user-prompt-submit', JSON.stringify({
    session_id: 'p2-prod-only',
    cwd: root,
    prompt: 'Please read website/docs/intro.md and update intro.md.',
  }), { root });
  assert.equal(prodPromptRes.exitCode, 0);
  assert.equal(prodPromptRes.stdout, '');
  const internalStillBlocked = await runHookDirect('pre-tool-use', JSON.stringify({
    ...toolInput(root, 'Read', { file_path: join(root, 'docs', 'internal.md') }),
    session_id: 'p2-prod-only',
  }), { root });
  assert.equal(internalStillBlocked.exitCode, 2);

  // 4. Explicit user prompt unlocks both reads and edits for the session
  const promptRes = await runHookDirect('user-prompt-submit', JSON.stringify({ session_id: 'p2-s1', cwd: root, prompt: 'Please read docs/internal.md and update it.' }), { root });
  assert.equal(promptRes.exitCode, 0);
  const unlockedEdit = await runHookDirect('pre-tool-use', JSON.stringify({ ...toolInput(root, 'Edit', { file_path: join(root, 'docs', 'internal.md'), new_string: 'ok' }), session_id: 'p2-s1' }), { root });
  assert.equal(unlockedEdit.exitCode, 0);

  // 5. Stop hook never emits decision:block for doc updates; a new script is recorded once, by verified capture
  await mkdir(join(root, 'scripts'), { recursive: true });
  await writeFile(join(root, 'scripts', 'deploy.sh'), '#!/bin/sh\n');
  await writeFile(join(root, '.mnema', 'doc-coverage.json'), JSON.stringify({ docs: { 'docs/internal.md': { fact_ids: ['mem_doc_cov'], complete: true } } }), 'utf8');
  const txPath = join(root, 'stop-tx.jsonl');
  await writeFile(txPath, [
    claudeLine('user', 'Update app and add deploy script.'),
    claudeLine('assistant', [
      { type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: join(root, 'src', 'app.js') } },
      { type: 'tool_use', id: 't2', name: 'Write', input: { file_path: join(root, 'scripts', 'deploy.sh'), content: '#!/bin/sh\n' } },
    ]),
    toolResult('t1', 'ok'),
    toolResult('t2', 'File created successfully', false, { toolUseResult: { type: 'create' } }),
  ].join('\n') + '\n', 'utf8');
  const stopRes = await runHookDirect('stop', JSON.stringify({ session_id: 'p2-stop-1', cwd: root, transcript_path: txPath }), {
    root,
    env: cleanEnv({ MNEMA_CAPTURE_NUDGE: '0' }),
    spawnImpl: () => ({ on() {}, unref() {} }),
  });
  assert.equal(stopRes.exitCode, 0);
  assert.equal(stopRes.stdout, '');
  const saved = [...await readInbox(root), ...(await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line))];
  assert.deepEqual(saved.filter((rec) => /deploy\.sh/.test(rec.statement)).map((rec) => [rec.type, rec.tags.includes('session-verified')]), [['script', true]]);
});
