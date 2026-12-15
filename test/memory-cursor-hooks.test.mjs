import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { withAiOff } from './helpers/policy.mjs';
import { applyCursorExtras, applyHooks, applyUserHooks, CURSOR_HOOKS_PATH, CURSOR_MCP_PATH, cursorProjectCommand, renderHookChanges } from '../lib/memory/hook-install.mjs';
import { runHook, SESSION_START_DELTA_LINE } from '../lib/memory/hooks.mjs';
import { recordMemoryCandidate } from '../lib/memory/operations.mjs';
import { defaultPolicy } from '../lib/memory/policy.mjs';
import { MEMORY_DATA_NOTICE } from '../lib/memory/projections.mjs';
import { writeStageOrHandoff } from '../lib/memory/stage-handoff.mjs';
import { initMemoryProject, memoryPaths } from '../lib/memory/store.mjs';
import { withCacheLock } from '../lib/memory/write-layer.mjs';

const execFile = promisify(execFileCallback);
const cli = fromRepoRoot('bin', 'mnema.mjs');
const noopSpawn = () => ({ on() {}, unref() {} });
process.env.MNEMA_DISCOVERY = 'off';

function cleanEnv() {
  return {
    MNEMA_DISCOVERY: 'off',
    ...(process.env.MNEMA_HOME ? { MNEMA_HOME: process.env.MNEMA_HOME } : {}),
  };
}

async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'mnema-cursor-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function assertValidCursorSchema(eventName, payload) {
  assert.equal(typeof payload, 'object');
  assert.ok(payload !== null && !Array.isArray(payload));
  const allowedByEvent = {
    preCompact: ['user_message'],
    subagentStart: ['permission', 'user_message'],
    preToolUse: ['permission', 'user_message', 'agent_message', 'additional_context'],
    beforeSubmitPrompt: ['continue', 'user_message', 'additional_context'],
    sessionStart: ['env', 'continue', 'user_message', 'additional_context'],
    stop: ['followup_message'],
  };
  const allowed = allowedByEvent[eventName];
  assert.ok(allowed, `unknown Cursor event ${eventName}`);
  for (const key of Object.keys(payload)) {
    assert.ok(allowed.includes(key), `unexpected key "${key}" for Cursor ${eventName}: ${JSON.stringify(payload)}`);
  }
  if (eventName === 'preToolUse') {
    assert.ok(['allow', 'deny', 'ask'].includes(payload.permission), `invalid permission ${payload.permission}`);
  }
}

test('Cursor hooks install/uninstall is byte-stable and preserves existing hooks', async (t) => {
  const root = await fixture(t);
  await execFile('git', ['init', '-q'], { cwd: root });
  await initMemoryProject(root);

  const hooksFile = join(root, CURSOR_HOOKS_PATH);
  const existing = {
    version: 1,
    hooks: {
      beforeShellExecution: [{ command: './scripts/other-guard.sh', timeout: 5 }],
    },
  };
  await mkdir(join(root, '.cursor'), { recursive: true });
  await writeFile(hooksFile, `${JSON.stringify(existing, null, 2)}\n`, 'utf8');

  const first = await applyHooks(root, { action: 'install', targets: ['cursor'] });
  assert.equal(first.changes[0].result, 'updated');
  const installedBytes = await readFile(hooksFile, 'utf8');
  const parsed = JSON.parse(installedBytes);
  assert.equal(parsed.version, 1);
  assert.deepEqual(Object.keys(parsed.hooks).sort(), ['beforeShellExecution', 'beforeSubmitPrompt', 'preCompact', 'preToolUse', 'sessionEnd', 'sessionStart', 'stop']);
  assert.equal(parsed.hooks.beforeShellExecution.length, 1);
  assert.equal(parsed.hooks.beforeShellExecution[0].command, './scripts/other-guard.sh');
  assert.equal(parsed.hooks.preToolUse.length, 1);
  assert.equal(parsed.hooks.preToolUse[0].matcher, 'Shell|Write|Edit|StrReplace|MultiEdit|EditNotebook|Read|Grep|Glob|Delete|ApplyPatch|apply_patch');
  assert.match(parsed.hooks.preToolUse[0].command, /hook pre-tool-use --cursor/);
  assert.equal(parsed.hooks.beforeSubmitPrompt.length, 1);
  assert.equal(parsed.hooks.beforeSubmitPrompt[0].matcher, undefined);
  assert.match(parsed.hooks.beforeSubmitPrompt[0].command, /hook user-prompt-submit --cursor/);

  const second = await applyHooks(root, { action: 'install', targets: ['cursor'] });
  assert.equal(second.changes[0].result, 'unchanged');
  assert.equal(await readFile(hooksFile, 'utf8'), installedBytes);

  const removed = await applyHooks(root, { action: 'uninstall', targets: ['cursor'] });
  assert.equal(removed.changes[0].result, 'removed');
  assert.deepEqual(JSON.parse(await readFile(hooksFile, 'utf8')), existing);
});

test('Cursor user hooks install and uninstall cleanly', async (t) => {
  const dir = await fixture(t);
  const settingsPath = join(dir, '.cursor', 'hooks.json');
  const installed = await applyUserHooks({ action: 'install', target: 'cursor', settingsPath, bin: cli });
  assert.equal(installed.changes[0].result, 'created');
  const parsed = JSON.parse(await readFile(settingsPath, 'utf8'));
  assert.match(parsed.hooks.sessionStart[0].command, /--cursor-user/);

  const unchanged = await applyUserHooks({ action: 'install', target: 'cursor', settingsPath, bin: cli });
  assert.equal(unchanged.changes[0].result, 'unchanged');

  const removed = await applyUserHooks({ action: 'uninstall', target: 'cursor', settingsPath, bin: cli });
  assert.equal(removed.changes[0].result, 'removed');
  assert.equal(JSON.parse(await readFile(settingsPath, 'utf8')).hooks, undefined);
});

test('Cursor runtime formats sessionStart, beforeSubmitPrompt, preToolUse, preCompact, subagentStart, and stop per Cursor schema', async (t) => {
  const root = await fixture(t);
  await initMemoryProject(root);
  await writeStageOrHandoff(root, 'state', 'cursor stage active');
  // Hooks would otherwise start a background auto-review (on by default).
  await writeFile(memoryPaths(root).policy, JSON.stringify(withAiOff({
    ...defaultPolicy(),
    mode: 'block-capable',
    blocked_commands: ['rm -rf *'],
    human_only_commands: ['git push --force'],
    upkeep: { catch_up_hours: 0 },
  })), 'utf8');

  // One pending candidate gives the volatile status line something to say.
  const queued = await recordMemoryCandidate(root, { type: 'trap', subject: 'cursor pending trap', statement: 'A queued candidate for the status line.', evidence: [{ kind: 'command', ref: 'npm test' }] }, { createdBy: 'agent', candidate: true });
  assert.ok(queued.ok, JSON.stringify(queued.diagnostics));
  const start = await runHook('session-start', JSON.stringify({
    hook_event_name: 'sessionStart',
    conversation_id: 'cursor-conv-1',
    workspace_roots: [root],
  }), { cursor: true, env: cleanEnv(), spawnImpl: noopSpawn });
  assert.equal(start.exitCode, 0);
  const startOut = JSON.parse(start.stdout);
  assertValidCursorSchema('sessionStart', startOut);
  assert.match(startOut.additional_context, /cursor stage active/);
  // Cursor's prompt hook cannot add context: the first-prompt status line
  // rides sessionStart instead.
  assert.match(startOut.additional_context, /^Memory: /m);

  const prompt = await runHook('user-prompt-submit', JSON.stringify({
    hook_event_name: 'beforeSubmitPrompt',
    conversation_id: 'cursor-conv-1',
    workspace_roots: [root],
    prompt: 'check cursor stage',
  }), { cursor: true, env: cleanEnv(), spawnImpl: noopSpawn });
  assert.equal(prompt.exitCode, 0);
  assertValidCursorSchema('beforeSubmitPrompt', JSON.parse(prompt.stdout));

  const allow = await runHook('pre-tool-use', JSON.stringify({
    hook_event_name: 'preToolUse',
    conversation_id: 'cursor-conv-1',
    tool_name: 'Shell',
    tool_input: { command: 'npm test' },
    tool_use_id: 'tu-1',
    cwd: root,
    workspace_roots: [root],
  }), { cursor: true });
  const allowOut = JSON.parse(allow.stdout);
  assertValidCursorSchema('preToolUse', allowOut);
  assert.deepEqual(allowOut, { permission: 'allow' });

  const ask = await runHook('pre-tool-use', JSON.stringify({
    hook_event_name: 'preToolUse',
    conversation_id: 'cursor-conv-1',
    tool_name: 'Shell',
    tool_input: { command: 'git push --force origin main' },
    cwd: root,
    workspace_roots: [root],
  }), { cursor: true });
  const askOut = JSON.parse(ask.stdout);
  assert.equal(ask.exitCode, 0);
  assertValidCursorSchema('preToolUse', askOut);
  assert.equal(askOut.permission, 'ask');
  assert.match(askOut.agent_message, /needs_human/);

  const deny = await runHook('pre-tool-use', JSON.stringify({
    hook_event_name: 'preToolUse',
    conversation_id: 'cursor-conv-1',
    tool_name: 'Shell',
    tool_input: { command: 'rm -rf build' },
    cwd: root,
    workspace_roots: [root],
  }), { cursor: true });
  const denyOut = JSON.parse(deny.stdout);
  assert.equal(deny.exitCode, 0);
  assertValidCursorSchema('preToolUse', denyOut);
  assert.equal(denyOut.permission, 'deny');
  assert.match(denyOut.user_message, /block/);

  const compact = await runHook('pre-compact', JSON.stringify({
    hook_event_name: 'preCompact',
    conversation_id: 'cursor-conv-1',
    workspace_roots: [root],
  }), { cursor: true });
  assert.equal(compact.exitCode, 0);
  const compactOut = JSON.parse(compact.stdout);
  assertValidCursorSchema('preCompact', compactOut);
  assert.equal(compactOut.instruction, undefined);
  assert.match(compactOut.user_message, /Not yet in memory/);

  // preCompact fallback when hook input is malformed still emits user_message, never instruction
  const badCompact = await runHook('pre-compact', '{broken', { cursor: true, root });
  assert.equal(badCompact.exitCode, 0);
  const badCompactOut = JSON.parse(badCompact.stdout);
  assertValidCursorSchema('preCompact', badCompactOut);
  assert.equal(badCompactOut.instruction, undefined);
  assert.match(badCompactOut.user_message, /Not yet in memory/);

  const subagent = await runHook('subagent-start', JSON.stringify({
    hook_event_name: 'subagentStart',
    conversation_id: 'cursor-conv-1',
    workspace_roots: [root],
  }), { cursor: true });
  assert.equal(subagent.exitCode, 0);
  const subagentOut = JSON.parse(subagent.stdout);
  assertValidCursorSchema('subagentStart', subagentOut);
  assert.equal(subagentOut.additional_context, undefined);
  assert.match(subagentOut.user_message, /cursor stage active/);

  const stop = await runHook('stop', JSON.stringify({
    hook_event_name: 'stop',
    conversation_id: 'cursor-conv-1',
    workspace_roots: [root],
  }), { cursor: true, env: cleanEnv(), spawnImpl: noopSpawn });
  const stopOut = JSON.parse(stop.stdout);
  assertValidCursorSchema('stop', stopOut);
  assert.deepEqual(stopOut, {});

  const badJson = await runHook('pre-tool-use', '{broken', { cursor: true, root });
  assert.equal(badJson.exitCode, 0);
  const badJsonOut = JSON.parse(badJson.stdout);
  assertValidCursorSchema('preToolUse', badJsonOut);
  assert.deepEqual(badJsonOut, { permission: 'allow' });
});

test('Cursor Windows user hooks emit cmd /c fail-open entries and MCP rewrites ephemeral _npx paths', async (t) => {
  const dir = await fixture(t);
  const settingsPath = join(dir, 'win-cursor', 'hooks.json');
  const installed = await applyUserHooks({ action: 'install', target: 'cursor', settingsPath, bin: 'C:\\mnema\\bin\\mnema.mjs', platform: 'win32' });
  assert.equal(installed.changes[0].result, 'created');
  const parsed = JSON.parse(await readFile(settingsPath, 'utf8'));
  assert.match(parsed.hooks.sessionStart[0].command, /^if exist ".*".*& rem MNEMA_CURSOR_USER_HOOK$/);
  assert.equal(parsed.hooks.preToolUse[0].matcher, 'Shell|Write|Edit|StrReplace|MultiEdit|EditNotebook|Read|Grep|Glob|Delete|ApplyPatch|apply_patch');
  assert.match(parsed.hooks.preToolUse[0].command, /\{"permission":"allow"\}/);

  const removed = await applyUserHooks({ action: 'uninstall', target: 'cursor', settingsPath, bin: 'C:\\mnema\\bin\\mnema.mjs', platform: 'win32' });
  assert.equal(removed.changes[0].result, 'removed');

  const root = await fixture(t);
  await applyCursorExtras(root, { action: 'install', mcpBin: '/tmp/_npx/12345/node_modules/mnema/bin/mnema-mcp.mjs' });
  const mcp = JSON.parse(await readFile(join(root, CURSOR_MCP_PATH), 'utf8'));
  if (process.platform === 'win32') {
    // Windows runs npm's npx-cli.js with node directly, never through a shell.
    assert.equal(mcp.mcpServers.mnema.command, process.execPath);
    assert.match(mcp.mcpServers.mnema.args[0], /node_modules[\\/]npm[\\/]bin[\\/]npx-cli\.js$/);
    assert.deepEqual(mcp.mcpServers.mnema.args.slice(1), ['-y', '--package=mnema', 'mnema-mcp', '--root', root]);
  } else {
    assert.deepEqual(mcp.mcpServers.mnema, {
      command: 'npx',
      args: ['-y', '--package=mnema', 'mnema-mcp', '--root', root],
    });
  }

  for (const event of ['session-start', 'user-prompt-submit', 'pre-tool-use', 'pre-compact', 'stop', 'session-end']) {
    const cmd = cursorProjectCommand(event, { platform: 'win32' });
    assert.match(cmd, /^node -e ".*" \|\| echo \{/);
    assert.ok(cmd.includes(`hook ${event} --cursor`), event);
  }
});

test('removing the Cursor MCP entry deletes an otherwise empty project file and keeps other servers', async (t) => {
  const root = await fixture(t);
  const mcp = join(root, CURSOR_MCP_PATH);
  await applyCursorExtras(root, { action: 'install' });
  await applyCursorExtras(root, { action: 'uninstall' });
  await assert.rejects(readFile(mcp, 'utf8'), { code: 'ENOENT' });

  await applyCursorExtras(root, { action: 'install' });
  const withOther = JSON.parse(await readFile(mcp, 'utf8'));
  withOther.mcpServers.other = { command: 'x' };
  await writeFile(mcp, `${JSON.stringify(withOther)}\n`);
  await applyCursorExtras(root, { action: 'uninstall' });
  assert.deepEqual(JSON.parse(await readFile(mcp, 'utf8')), { mcpServers: { other: { command: 'x' } } });
});

test('removing one hook target keeps the shared shim until no hook target is left', async (t) => {
  const root = await fixture(t);
  await execFile('git', ['init', '-q'], { cwd: root });
  await initMemoryProject(root);
  await applyHooks(root, { action: 'install', targets: ['claude', 'cursor'], userSettings: join(root, 'none.json') });
  const afterCursor = await applyHooks(root, { action: 'uninstall', targets: ['cursor'] });
  assert.equal(afterCursor.shim, undefined, 'the shim stays while Claude hooks use it');
  await readFile(join(root, '.mnema', 'bin', 'mnema'), 'utf8');
  const afterClaude = await applyHooks(root, { action: 'uninstall', targets: ['claude'] });
  assert.equal(afterClaude.shim.result, 'removed');
});

test('mnema hooks uninstall --targets cursor also removes the Cursor MCP entry and rule', async (t) => {
  const root = await fixture(t);
  await execFile('git', ['init', '-q'], { cwd: root });
  const env = { ...process.env, MNEMA_DISCOVERY: 'off' };
  await execFile(process.execPath, [cli, 'init'], { cwd: root, env });
  await execFile(process.execPath, [cli, 'setup', 'cursor'], { cwd: root, env });
  await readFile(join(root, '.cursor', 'rules', 'mnema.mdc'), 'utf8');
  await execFile(process.execPath, [cli, 'hooks', 'uninstall', '--targets', 'cursor'], { cwd: root, env });
  await assert.rejects(readFile(join(root, '.cursor', 'mcp.json'), 'utf8'), { code: 'ENOENT' });
  await assert.rejects(readFile(join(root, '.cursor', 'rules', 'mnema.mdc'), 'utf8'), { code: 'ENOENT' });
});

test('Cursor hooks emit resume delta, cap heavy ledger at 4000 chars, emit MEMORY_DATA_NOTICE once, and fail open when locked', async (t) => {
  const root = await fixture(t);
  await initMemoryProject(root);
  await writeStageOrHandoff(root, 'state', 'cursor delta stage');
  await writeFile(memoryPaths(root).policy, JSON.stringify(withAiOff({
    ...defaultPolicy(),
    mode: 'block-capable',
    blocked_commands: ['rm -rf *'],
    human_only_commands: ['git push --force'],
    upkeep: { catch_up_hours: 0 },
  })), 'utf8');

  // 1. Resume delta
  const start = await runHook('session-start', JSON.stringify({
    hook_event_name: 'sessionStart',
    source: 'startup',
    conversation_id: 'cursor-delta-1',
    workspace_roots: [root],
  }), { cursorUser: true, env: cleanEnv(), spawnImpl: noopSpawn });
  assert.match(JSON.parse(start.stdout).additional_context, /cursor delta stage/);

  const resume = await runHook('session-start', JSON.stringify({
    hook_event_name: 'sessionStart',
    source: 'resume',
    conversation_id: 'cursor-delta-1',
    workspace_roots: [root],
  }), { cursorUser: true, env: cleanEnv(), spawnImpl: noopSpawn });
  const resumeCtx = JSON.parse(resume.stdout).additional_context;
  assert.equal(resumeCtx, SESSION_START_DELTA_LINE);
  assert.ok(resumeCtx.length <= 120);

  // 2. Advisory PreToolUse emits MEMORY_DATA_NOTICE once per conversation_id (and emits additional_context + agent_message)
  const warn1 = await runHook('pre-tool-use', JSON.stringify({
    hook_event_name: 'preToolUse',
    conversation_id: 'cursor-delta-1',
    tool_name: 'Shell',
    tool_input: { command: 'rm -rf build' },
    cwd: root,
    workspace_roots: [root],
  }), { cursorUser: true });
  const warn1Out = JSON.parse(warn1.stdout);
  assertValidCursorSchema('preToolUse', warn1Out);
  assert.equal(warn1Out.permission, 'allow');
  assert.ok(warn1Out.agent_message.startsWith(MEMORY_DATA_NOTICE));
  assert.equal(warn1Out.additional_context, warn1Out.agent_message);

  const warn2 = await runHook('pre-tool-use', JSON.stringify({
    hook_event_name: 'preToolUse',
    conversation_id: 'cursor-delta-1',
    tool_name: 'Shell',
    tool_input: { command: 'git push --force origin main' },
    cwd: root,
    workspace_roots: [root],
  }), { cursorUser: true });
  const warn2Out = JSON.parse(warn2.stdout);
  assertValidCursorSchema('preToolUse', warn2Out);
  assert.equal(warn2Out.permission, 'ask');
  assert.equal(warn2Out.additional_context, warn2Out.agent_message);
  assert.ok(!warn2Out.agent_message.includes(MEMORY_DATA_NOTICE), 'second advisory PreToolUse omits MEMORY_DATA_NOTICE');

  // 3. Heavy 50-trap 200-attempt ledger <= 4000 chars
  const T0 = '2026-09-01T10:00:00Z';
  const traps = Array.from({ length: 50 }, (_, i) => ({
    schema_version: 'project-memory.event.v1',
    id: `mem_cursor_trap_${String(i).padStart(2, '0')}`,
    type: 'trap',
    scope: 'project',
    subject: `cursor trap ${i}`,
    statement: `Trap ${i}: avoid writing to data/live/cursor-${i}.csv directly.`,
    status: 'accepted',
    valid_from: T0,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: `docs/c-${i}.md`, quote: 'cited', observed_at: T0 }],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: T0 },
    tags: [],
    created_by: 'human',
    created_at: T0,
  }));
  const attempts = Array.from({ length: 200 }, (_, i) => ({
    schema_version: 'project-memory.event.v1',
    id: `mem_cursor_att_${String(i).padStart(3, '0')}`,
    type: 'experiment',
    scope: 'project',
    subject: `attempt thread-${i % 8}: Cursor heavy idea ${i}`,
    statement: `Cursor heavy idea ${i}: CONFIRMED — n=${i + 1} runs, p95 105 ms`,
    status: 'accepted',
    valid_from: T0,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'conversation', ref: 'cli: mnema attempt', observed_at: T0 }],
    confidence: 'medium',
    review: { state: 'reviewed', reviewed_by: 'auto', reviewed_at: T0 },
    tags: ['attempt', 'confirmed', 'agent-recorded', `idea-${String(i).padStart(12, '0')}`],
    created_by: 'agent',
    created_at: new Date(Date.parse(T0) + i * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
  }));
  const existing = await readFile(memoryPaths(root).events, 'utf8');
  await writeFile(memoryPaths(root).events, existing + [...traps, ...attempts].map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  const heavyStart = await runHook('session-start', JSON.stringify({
    hook_event_name: 'sessionStart',
    source: 'startup',
    conversation_id: 'cursor-heavy',
    workspace_roots: [root],
  }), { cursorUser: true, env: cleanEnv(), spawnImpl: noopSpawn });
  const heavyCtx = JSON.parse(heavyStart.stdout).additional_context;
  assert.ok(heavyCtx.startsWith(MEMORY_DATA_NOTICE));
  assert.ok(heavyCtx.length <= 4000, `heavy cursor context ${heavyCtx.length}`);

  // 4. Locked hook-state fail-open
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const lockPromise = withCacheLock(root, 'hook-state', () => held);
  try {
    const lockedStart = await runHook('session-start', JSON.stringify({
      hook_event_name: 'sessionStart',
      source: 'startup',
      conversation_id: 'cursor-locked',
      workspace_roots: [root],
    }), { cursorUser: true, env: cleanEnv(), spawnImpl: noopSpawn });
    assert.equal(lockedStart.exitCode, 0);
    assert.match(JSON.parse(lockedStart.stdout).additional_context, /cursor delta stage/);

    const lockedTool = await runHook('pre-tool-use', JSON.stringify({
      hook_event_name: 'preToolUse',
      conversation_id: 'cursor-locked',
      tool_name: 'Shell',
      tool_input: { command: 'rm -rf build' },
      cwd: root,
      workspace_roots: [root],
    }), { cursorUser: true });
    assert.equal(lockedTool.exitCode, 0);
    assert.match(JSON.parse(lockedTool.stdout).agent_message, /rm -rf \*/);
  } finally {
    release();
    await lockPromise;
  }
});

test('Cursor preToolUse normalizes Shell, Write, Edit, Read, Grep and legacy beforeShellExecution; beforeSubmitPrompt enforces docs-access and 3000-char budget', async (t) => {
  const root = await fixture(t);
  await initMemoryProject(root);
  await writeStageOrHandoff(root, 'state', 'cursor tool normalize stage');
  await mkdir(join(root, 'docs'), { recursive: true });
  await writeFile(join(root, 'docs', 'guide.md'), '# Guide\n', 'utf8');
  await writeFile(memoryPaths(root).policy, JSON.stringify(withAiOff({
    ...defaultPolicy(),
    mode: 'block-capable',
    blocked_commands: ['rm -rf *'],
    domains: [{ name: 'config', outcome: 'needs_human', reason: 'config paths need review', paths: ['config/**'] }],
    context: { docs_access: 'warn', human_docs: ['docs/**'] },
    upkeep: { catch_up_hours: 0 },
  })), 'utf8');

  // Shell -> Bash
  const shellDeny = await runHook('pre-tool-use', JSON.stringify({
    hook_event_name: 'preToolUse',
    conversation_id: 'cursor-norm-1',
    tool_name: 'Shell',
    tool_input: { command: 'rm -rf tmp' },
    cwd: root,
    workspace_roots: [root],
  }), { cursor: true });
  assert.equal(JSON.parse(shellDeny.stdout).permission, 'deny');

  // Legacy beforeShellExecution still works
  const legacyDeny = await runHook('pre-tool-use', JSON.stringify({
    hook_event_name: 'beforeShellExecution',
    conversation_id: 'cursor-norm-1',
    command: 'rm -rf tmp',
    cwd: root,
    workspace_roots: [root],
  }), { cursor: true });
  assert.equal(JSON.parse(legacyDeny.stdout).permission, 'deny');

  // Write with { path } -> Edit with { file_path } guarded on protected_paths
  const writeProtected = await runHook('pre-tool-use', JSON.stringify({
    hook_event_name: 'preToolUse',
    conversation_id: 'cursor-norm-1',
    tool_name: 'Write',
    tool_input: { path: join(root, 'config', 'secrets.json') },
    cwd: root,
    workspace_roots: [root],
  }), { cursor: true });
  const writeOut = JSON.parse(writeProtected.stdout);
  assert.equal(writeOut.permission, 'ask');
  assert.match(writeOut.agent_message, /config\//);

  // Edit with { path } -> guarded on protected_paths
  const editProtected = await runHook('pre-tool-use', JSON.stringify({
    hook_event_name: 'preToolUse',
    conversation_id: 'cursor-norm-1',
    tool_name: 'Edit',
    tool_input: { path: join(root, 'config', 'app.json') },
    cwd: root,
    workspace_roots: [root],
  }), { cursor: true });
  assert.equal(JSON.parse(editProtected.stdout).permission, 'ask');

  // Read with { path } on human doc -> warns once
  const readDoc = await runHook('pre-tool-use', JSON.stringify({
    hook_event_name: 'preToolUse',
    conversation_id: 'cursor-norm-1',
    tool_name: 'Read',
    tool_input: { path: join(root, 'docs', 'guide.md') },
    cwd: root,
    workspace_roots: [root],
  }), { cursor: true });
  const readOut = JSON.parse(readDoc.stdout);
  assert.equal(readOut.permission, 'allow');
  assert.match(readOut.agent_message, /docs\/guide\.md/);
  assert.equal(readOut.additional_context, readOut.agent_message);

  // Grep on docs dir -> warns on docs dir
  const grepDoc = await runHook('pre-tool-use', JSON.stringify({
    hook_event_name: 'preToolUse',
    conversation_id: 'cursor-norm-1',
    tool_name: 'Grep',
    tool_input: { path: join(root, 'docs'), pattern: 'Guide' },
    cwd: root,
    workspace_roots: [root],
  }), { cursor: true });
  const grepOut = JSON.parse(grepDoc.stdout);
  assert.equal(grepOut.permission, 'allow');
  assert.match(grepOut.agent_message, /docs/);

  // Shell tool reading doc via cat -> classified as shell doc read
  const shellDoc = await runHook('pre-tool-use', JSON.stringify({
    hook_event_name: 'preToolUse',
    conversation_id: 'cursor-norm-2',
    tool_name: 'Shell',
    tool_input: { command: 'cat docs/guide.md' },
    cwd: root,
    workspace_roots: [root],
  }), { cursor: true });
  assert.match(JSON.parse(shellDoc.stdout).agent_message, /docs\/guide\.md/);

  // beforeSubmitPrompt requesting docs allows subsequent Read silently and stays <= 3000 chars
  const promptRes = await runHook('user-prompt-submit', JSON.stringify({
    hook_event_name: 'beforeSubmitPrompt',
    conversation_id: 'cursor-norm-3',
    workspace_roots: [root],
    prompt: 'Please read docs/guide.md and summarize it.',
  }), { cursor: true, env: cleanEnv(), spawnImpl: noopSpawn });
  const promptOut = JSON.parse(promptRes.stdout);
  assertValidCursorSchema('beforeSubmitPrompt', promptOut);
  assert.ok((promptOut.additional_context ?? '').length <= 3000);

  const allowedDocRead = await runHook('pre-tool-use', JSON.stringify({
    hook_event_name: 'preToolUse',
    conversation_id: 'cursor-norm-3',
    tool_name: 'Read',
    tool_input: { path: join(root, 'docs', 'guide.md') },
    cwd: root,
    workspace_roots: [root],
  }), { cursor: true });
  assert.deepEqual(JSON.parse(allowedDocRead.stdout), { permission: 'allow' });
});

test('Cursor sessionStart auto-initializes eligible git repos and emits <= 450 char bootstrap-repo directive for non-git folders', async (t) => {
  const base = await fixture(t);
  const home = join(base, 'home');
  await mkdir(home, { recursive: true });
  const env = { ...cleanEnv(), HOME: home, MNEMA_HOME: home, MNEMA_AUTO_INIT_ALLOW_TMP: '1', MNEMA_CLI_NAME: 'aw-memory' };

  const gitRepo = join(base, 'git-repo');
  await mkdir(gitRepo, { recursive: true });
  await execFile('git', ['init', '-q'], { cwd: gitRepo });
  const gitStart = await runHook('session-start', JSON.stringify({
    hook_event_name: 'sessionStart',
    source: 'startup',
    conversation_id: 'cursor-auto-1',
    workspace_roots: [gitRepo],
  }), { cursorUser: true, env, spawnImpl: noopSpawn });
  assert.equal(gitStart.exitCode, 0);
  const gitOut = JSON.parse(gitStart.stdout);
  assertValidCursorSchema('sessionStart', gitOut);
  assert.match(gitOut.additional_context, /Project memory/i);

  const nonGit = join(base, 'plain-dir');
  await mkdir(nonGit, { recursive: true });
  const nonGitStart = await runHook('session-start', JSON.stringify({
    hook_event_name: 'sessionStart',
    source: 'startup',
    conversation_id: 'cursor-nongit-1',
    workspace_roots: [nonGit],
  }), { cursorUser: true, env, spawnImpl: noopSpawn });
  assert.equal(nonGitStart.exitCode, 0);
  const nonGitOut = JSON.parse(nonGitStart.stdout);
  assertValidCursorSchema('sessionStart', nonGitOut);
  assert.match(nonGitOut.additional_context, /aw-memory bootstrap-repo/);
  assert.ok(nonGitOut.additional_context.length <= 450, `directive length ${nonGitOut.additional_context.length}`);
});

test('Cursor user hook upgrade migrates legacy beforeShellExecution hooks while preserving third-party entries', async (t) => {
  const dir = await fixture(t);
  const settingsPath = join(dir, '.cursor', 'hooks.json');
  await mkdir(join(dir, '.cursor'), { recursive: true });

  // 1. Only legacy owned beforeShellExecution -> key deleted after upgrade
  await writeFile(settingsPath, `${JSON.stringify({
    version: 1,
    hooks: {
      beforeShellExecution: [
        { command: '/usr/bin/env node /old/mnema.mjs hook pre-tool-use --cursor-user # MNEMA_CURSOR_USER_HOOK', timeout: 10 },
      ],
    },
  }, null, 2)}\n`, 'utf8');
  const upgraded1 = await applyUserHooks({ action: 'install', target: 'cursor', settingsPath, bin: cli });
  assert.equal(upgraded1.changes[0].result, 'updated');
  const parsed1 = JSON.parse(await readFile(settingsPath, 'utf8'));
  assert.equal(parsed1.hooks.beforeShellExecution, undefined);
  assert.equal(parsed1.hooks.preToolUse[0].matcher, 'Shell|Write|Edit|StrReplace|MultiEdit|EditNotebook|Read|Grep|Glob|Delete|ApplyPatch|apply_patch');
  assert.ok(parsed1.hooks.beforeSubmitPrompt);

  // 2. Mixed third-party + legacy AW beforeShellExecution -> third-party preserved, legacy removed
  await writeFile(settingsPath, `${JSON.stringify({
    version: 1,
    hooks: {
      beforeShellExecution: [
        { command: './third-party-guard.sh', timeout: 5 },
        { command: 'node /old/aw.mjs hook pre-tool-use --cursor-user # AW_CURSOR_USER_MEMORY_HOOK', timeout: 10 },
      ],
    },
  }, null, 2)}\n`, 'utf8');
  const upgraded2 = await applyUserHooks({ action: 'install', target: 'cursor', settingsPath, bin: cli });
  assert.equal(upgraded2.changes[0].result, 'updated');
  const parsed2 = JSON.parse(await readFile(settingsPath, 'utf8'));
  assert.deepEqual(parsed2.hooks.beforeShellExecution, [{ command: './third-party-guard.sh', timeout: 5 }]);

  const uninstalled = await applyUserHooks({ action: 'uninstall', target: 'cursor', settingsPath, bin: cli });
  assert.equal(uninstalled.changes[0].result, 'removed');
  const afterUninstall = JSON.parse(await readFile(settingsPath, 'utf8'));
  assert.deepEqual(afterUninstall.hooks, { beforeShellExecution: [{ command: './third-party-guard.sh', timeout: 5 }] });
});

test('Real Cursor payloads with session_id alongside conversation_id/workspace_roots (no cwd), Cursor Grep file_path, and renderHookChanges cursorUser note', async (t) => {
  const root = await fixture(t);
  await initMemoryProject(root);
  await mkdir(join(root, 'docs'), { recursive: true });
  await writeFile(join(root, 'docs', 'guide.md'), '# Guide\nfoo\n', 'utf8');
  await writeFile(memoryPaths(root).policy, JSON.stringify(withAiOff({
    ...defaultPolicy(),
    mode: 'block-capable',
    blocked_commands: ['rm -rf *'],
    domains: [{ name: 'config', outcome: 'needs_human', reason: 'config paths need review', paths: ['config/**'] }],
    context: { docs_access: 'warn', human_docs: ['docs/**'] },
    upkeep: { catch_up_hours: 0 },
  })), 'utf8');

  // (a) Real Cursor CLI sends session_id alongside conversation_id and workspace_roots (without cwd)
  const writeRes = await runHook('pre-tool-use', JSON.stringify({
    hook_event_name: 'preToolUse',
    session_id: 'cursor-sess-real-1',
    conversation_id: 'cursor-conv-real-1',
    workspace_roots: [root],
    tool_name: 'Write',
    tool_input: { path: join(root, 'config', 'app.json') },
    tool_use_id: 'tu-real-1',
  }), { cursorUser: true });
  const writeOut = JSON.parse(writeRes.stdout);
  assertValidCursorSchema('preToolUse', writeOut);
  assert.equal(writeOut.permission, 'ask');
  assert.match(writeOut.agent_message, /config\//);

  const shellRes = await runHook('pre-tool-use', JSON.stringify({
    hook_event_name: 'preToolUse',
    session_id: 'cursor-sess-real-1',
    conversation_id: 'cursor-conv-real-1',
    workspace_roots: [root],
    tool_name: 'Shell',
    tool_input: { command: 'rm -rf tmp' },
  }), { cursor: true });
  assert.equal(JSON.parse(shellRes.stdout).permission, 'deny');

  const legacyRes = await runHook('pre-tool-use', JSON.stringify({
    hook_event_name: 'beforeShellExecution',
    session_id: 'cursor-sess-real-1',
    conversation_id: 'cursor-conv-real-1',
    workspace_roots: [root],
    command: 'rm -rf tmp',
  }), { cursor: true });
  assert.equal(JSON.parse(legacyRes.stdout).permission, 'deny');

  // (b) Cursor Grep sends { pattern, file_path, glob, output_mode }
  const grepRes = await runHook('pre-tool-use', JSON.stringify({
    hook_event_name: 'preToolUse',
    session_id: 'cursor-sess-real-1',
    conversation_id: 'cursor-conv-real-2',
    workspace_roots: [root],
    tool_name: 'Grep',
    tool_input: { pattern: 'foo', file_path: join(root, 'docs', 'guide.md'), glob: '*.md', output_mode: 'content' },
  }), { cursor: true });
  const grepOut = JSON.parse(grepRes.stdout);
  assertValidCursorSchema('preToolUse', grepOut);
  assert.equal(grepOut.permission, 'allow');
  assert.match(grepOut.agent_message, /docs\/guide\.md/);

  // (c) renderHookChanges includes Cursor user runtime note when cursorUser: true
  const dir = await fixture(t);
  const settingsPath = join(dir, '.cursor', 'hooks.json');
  const installRes = await applyUserHooks({ action: 'install', target: 'cursor', settingsPath, bin: cli });
  const rendered = renderHookChanges(installRes, { cursorUser: true });
  assert.match(rendered, new RegExp(`Cursor user hooks use the installed Node runtime and \`${cli.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\`\\.`));
});

test('Cursor preToolUse enforces default block on Glob, Delete, ApplyPatch/apply_patch, and exempts built product_docs', async (t) => {
  const root = await fixture(t);
  await initMemoryProject(root);
  await mkdir(join(root, 'docs'), { recursive: true });
  await mkdir(join(root, 'website', 'docs'), { recursive: true });
  await writeFile(join(root, 'docs', 'internal.md'), '# Internal\n', 'utf8');
  await writeFile(join(root, 'website', 'docusaurus.config.js'), 'module.exports = {};\n', 'utf8');
  await writeFile(join(root, 'website', 'docs', 'intro.md'), '# Intro\n', 'utf8');
  await writeFile(memoryPaths(root).policy, JSON.stringify(withAiOff({
    ...defaultPolicy(),
    mode: 'block-capable',
    domains: [{ name: 'config', outcome: 'needs_human', reason: 'config paths need review', paths: ['config/**'] }],
  })), 'utf8');

  const call = (toolName, toolInput, convId = 'cursor-p2-1') => runHook('pre-tool-use', JSON.stringify({
    hook_event_name: 'preToolUse',
    conversation_id: convId,
    workspace_roots: [root],
    tool_name: toolName,
    tool_input: toolInput,
  }), { cursor: true });

  for (const [toolName, toolInput] of [
    ['Glob', { path: join(root, 'docs'), pattern: '*.md' }],
    ['Delete', { path: join(root, 'docs', 'internal.md') }],
    ['StrReplace', { path: join(root, 'docs', 'internal.md'), old_string: 'a', new_string: 'b' }],
    ['MultiEdit', { path: join(root, 'docs', 'internal.md'), edits: [] }],
    ['EditNotebook', { target_notebook: join(root, 'docs', 'internal.md') }],
    ['ApplyPatch', { patch: '*** Begin Patch\n*** Update File: docs/internal.md\n@@\n-# Internal\n+# X\n*** End Patch' }],
    ['apply_patch', { patch: '*** Begin Patch\n*** Update File: docs/internal.md\n@@\n-# Internal\n+# X\n*** End Patch' }],
    ['Write', { path: join(root, 'docs', 'internal.md'), content: 'x' }],
    ['Read', { path: join(root, 'docs', 'internal.md') }],
  ]) {
    const out = JSON.parse((await call(toolName, toolInput)).stdout);
    assert.equal(out.permission, 'deny', `expected deny for Cursor ${toolName}`);
  }

  for (const [toolName, toolInput] of [
    ['Delete', { path: join(root, 'config', 'live.json') }],
    ['StrReplace', { path: join(root, 'config', 'live.json') }],
    ['MultiEdit', { path: join(root, 'config', 'live.json') }],
    ['EditNotebook', { target_notebook: join(root, 'config', 'live.json') }],
  ]) {
    const guarded = JSON.parse((await call(toolName, toolInput)).stdout);
    assert.equal(guarded.permission, 'ask', `expected guard ask for Cursor ${toolName}`);
    assert.match(guarded.agent_message, /config\//);
  }

  const prodPatch = JSON.parse((await call('ApplyPatch', { patch: '*** Begin Patch\n*** Update File: website/docs/intro.md\n@@\n-# Intro\n+# Public\n*** End Patch' })).stdout);
  assert.deepEqual(prodPatch, { permission: 'allow' });
});
