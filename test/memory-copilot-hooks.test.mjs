import { execFile as execFileCallback, spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { withAiOff } from './helpers/policy.mjs';
import {
  applyHooks,
  applyUserHooks,
  COPILOT_HOOKS_PATH,
  copilotProjectCommand,
  copilotUserSettingsPath,
  hookCommandBin,
  hookStatus,
  renderHookChanges,
  SESSION_START_USER_GATE,
  USER_GATE,
} from '../lib/memory/hook-install.mjs';
import {
  copilotEmptyStdout,
  formatCopilotResponse,
  HOOK_BLOCK_EXIT_CODE,
  HOOK_EVENTS,
  HOOK_LIMITS,
  isCopilotPayload,
  MEMORY_CONTEXT_BUDGET,
  normalizeCopilotInput,
  PROMPT_CONTEXT_BUDGET,
  runHook,
  salvageHookInput,
  SESSION_START_DELTA_LINE,
  slimHookInput,
} from '../lib/memory/hooks.mjs';
import { readHookState } from '../lib/memory/hook-state.mjs';
import { defaultPolicy } from '../lib/memory/policy.mjs';
import { writeStageOrHandoff } from '../lib/memory/stage-handoff.mjs';
import { initMemoryProject, memoryPaths } from '../lib/memory/store.mjs';
import { parseTranscript } from '../lib/memory/transcript.mjs';

const execFile = promisify(execFileCallback);
const cli = fromRepoRoot('bin', 'mnema.mjs');
const noopSpawn = () => ({ on() {}, unref() {} });
process.env.MNEMA_DISCOVERY = 'off';

function cleanEnv(extra = {}) {
  return {
    MNEMA_DISCOVERY: 'off',
    ...(process.env.MNEMA_HOME ? { MNEMA_HOME: process.env.MNEMA_HOME } : {}),
    ...extra,
  };
}

async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'mnema-copilot-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('Copilot project hooks install/uninstall in .github/hooks/aw-hooks.json is byte-stable and preserves sibling hooks', async (t) => {
  const root = await fixture(t);
  await execFile('git', ['init', '-q'], { cwd: root });
  await initMemoryProject(root);

  const hooksFile = join(root, COPILOT_HOOKS_PATH);
  const existing = {
    version: 1,
    hooks: {
      preToolUse: [{ type: 'command', bash: './scripts/other-guard.sh', powershell: '.\\scripts\\other-guard.ps1', timeoutSec: 5 }],
    },
  };
  await mkdir(join(root, '.github', 'hooks'), { recursive: true });
  await writeFile(hooksFile, `${JSON.stringify(existing, null, 2)}\n`, 'utf8');

  const first = await applyHooks(root, { action: 'install', targets: ['copilot'] });
  assert.equal(first.changes[0].result, 'updated');
  const installedBytes = await readFile(hooksFile, 'utf8');
  const parsed = JSON.parse(installedBytes);
  assert.equal(parsed.version, 1);
  assert.deepEqual(Object.keys(parsed.hooks), ['preToolUse', 'sessionStart', 'userPromptSubmitted', 'postToolUse', 'agentStop', 'sessionEnd', 'SubagentStart', 'SubagentStop', 'PreCompact']);
  assert.equal(parsed.hooks.preToolUse.length, 2);
  assert.equal(parsed.hooks.preToolUse[0].bash, './scripts/other-guard.sh');

  for (const [eventName, hookEvent, timeoutSec] of [
    ['sessionStart', 'session-start', 10],
    ['userPromptSubmitted', 'user-prompt-submit', 10],
    ['preToolUse', 'pre-tool-use', 10],
    ['postToolUse', 'post-tool-use', 10],
    ['agentStop', 'stop', 30],
    ['sessionEnd', 'session-end', 30],
    ['SubagentStart', 'subagent-start', 10],
    ['SubagentStop', 'subagent-stop', 10],
    ['PreCompact', 'pre-compact', 30],
  ]) {
    const entry = parsed.hooks[eventName].at(-1);
    assert.equal(entry.type, 'command');
    assert.equal(entry.command, undefined);
    assert.equal(entry.timeoutSec, timeoutSec);
    assert.match(entry.bash, new RegExp(`hook ${hookEvent} --copilot\\b`));
    assert.match(entry.bash, /MNEMA_BIN/);
    assert.match(entry.powershell, new RegExp(`hook ${hookEvent} --copilot\\b`));
    assert.match(entry.powershell, /\$env:MNEMA_BIN/);
  }

  const second = await applyHooks(root, { action: 'install', targets: ['copilot'] });
  assert.equal(second.changes[0].result, 'unchanged');
  assert.equal(await readFile(hooksFile, 'utf8'), installedBytes);

  const status = await hookStatus(root);
  const copilotStatus = status.targets.find((item) => item.target === 'copilot');
  assert.equal(copilotStatus.installed, true);

  const removed = await applyHooks(root, { action: 'uninstall', targets: ['copilot'] });
  assert.equal(removed.changes[0].result, 'removed');
  assert.deepEqual(JSON.parse(await readFile(hooksFile, 'utf8')), existing);
});

test('Copilot user hooks install/uninstall in ~/.copilot/hooks/aw-hooks.json with SESSION_START_USER_GATE, USER_GATE, and Windows powershell', async (t) => {
  const dir = await fixture(t);
  const home = join(dir, 'home');
  const defaultPath = copilotUserSettingsPath({ HOME: home });
  assert.equal(defaultPath, join(home, '.copilot', 'hooks', 'aw-hooks.json'));
  assert.equal(copilotUserSettingsPath({ MNEMA_COPILOT_USER_SETTINGS: join(dir, 'custom.json') }), join(dir, 'custom.json'));
  assert.equal(copilotUserSettingsPath({ AW_COPILOT_USER_SETTINGS: join(dir, 'aw.json') }), join(dir, 'aw.json'));
  assert.equal(copilotUserSettingsPath({ COPILOT_HOOKS_PATH: join(dir, 'cp.json') }), join(dir, 'cp.json'));

  const installed = await applyUserHooks({ action: 'install', target: 'copilot', settingsPath: defaultPath, bin: cli, env: process.env, home });
  assert.equal(installed.changes[0].result, 'created');
  const parsed = JSON.parse(await readFile(defaultPath, 'utf8'));
  const sessionBash = parsed.hooks.sessionStart[0].bash;
  const preBash = parsed.hooks.preToolUse[0].bash;
  assert.ok(sessionBash.includes('AW_MEMORY_AUTO_INIT_ALLOW_TMP'));
  assert.ok(preBash.includes('.aw/memory'));
  assert.match(sessionBash, /\{ printf '%s\\n' '\{\}'; exit 0; \}/);
  assert.match(preBash, /\{ printf '%s\\n' '\{\}'; exit 0; \}/);
  assert.match(sessionBash, /--copilot-user \|\| \{ printf '%s\\n' '\{\}'; exit 0; \} # MNEMA_COPILOT_USER_HOOK$/);
  assert.match(parsed.hooks.sessionStart[0].powershell, /hook session-start --copilot-user/);
  assert.match(parsed.hooks.sessionStart[0].powershell, /# MNEMA_COPILOT_USER_HOOK$/);
  assert.match(parsed.hooks.preToolUse[0].powershell, /\.aw\/memory/);
  assert.equal(hookCommandBin(parsed.hooks.sessionStart[0]), cli);
  assert.equal(hookCommandBin(sessionBash), cli);

  const textSummary = renderHookChanges(installed, { copilotUser: true });
  assert.match(textSummary, /Copilot user hooks/);

  const unchanged = await applyUserHooks({ action: 'install', target: 'copilot', settingsPath: defaultPath, bin: cli, env: process.env, home });
  assert.equal(unchanged.changes[0].result, 'unchanged');

  const removed = await applyUserHooks({ action: 'uninstall', target: 'copilot', settingsPath: defaultPath, bin: cli, env: process.env, home });
  assert.equal(removed.changes[0].result, 'removed');
  assert.equal(JSON.parse(await readFile(defaultPath, 'utf8')).hooks, undefined);

  const projPs = copilotProjectCommand('pre-tool-use', { shell: 'powershell' });
  assert.match(projPs, /hook pre-tool-use --copilot/);
});

test('normalizeCopilotInput handles CLI & VS Code shapes, tool mapping, file_path aliases, slimHookInput, and salvageHookInput', () => {
  assert.equal(HOOK_EVENTS.includes('post-tool-use'), true);
  assert.equal(copilotEmptyStdout('pre-tool-use'), '{}\n');

  const cliPayload = {
    sessionId: 'cop-cli-1',
    transcriptPath: '~/logs/events.jsonl',
    cwd: '/repo',
    timestamp: 1700000000,
    toolCallId: 'tc-1',
    toolName: 'replace_string_in_file',
    toolArgs: JSON.stringify({ filePath: '/repo/src/app.js', oldString: 'a', newString: 'b' }),
  };
  assert.equal(isCopilotPayload(cliPayload), true);
  const normCli = normalizeCopilotInput(cliPayload);
  assert.equal(normCli._copilot, true);
  assert.equal(normCli._copilotShape, 'cli');
  assert.equal(normCli.session_id, 'cop-cli-1');
  assert.equal(normCli.tool_name, 'Edit');
  assert.equal(normCli.tool_input.file_path, '/repo/src/app.js');

  // Bad JSON in toolArgs falls back to {}
  const badArgs = normalizeCopilotInput({ sessionId: 'c-2', toolName: 'bash', toolArgs: '{broken' });
  assert.equal(badArgs.tool_name, 'Bash');
  assert.deepEqual(badArgs.tool_input, {});

  // toolCalls[0] fallback and all tool mappings
  for (const [raw, expected] of [
    ['bash', 'Bash'], ['shell', 'Bash'], ['run_in_terminal', 'Bash'], ['runInTerminal', 'Bash'],
    ['edit', 'Edit'], ['replace_string_in_file', 'Edit'], ['multi_replace_string_in_file', 'Edit'], ['edit_file', 'Edit'],
    ['create', 'Write'], ['write', 'Write'], ['create_file', 'Write'], ['write_file', 'Write'],
    ['view', 'Read'], ['read', 'Read'], ['read_file', 'Read'],
    ['grep', 'Grep'], ['grep_search', 'Grep'],
    ['glob', 'Glob'], ['file_search', 'Glob'], ['find_files', 'Glob'],
  ]) {
    const mapped = normalizeCopilotInput({ sessionId: 'c-map', toolCalls: [{ toolName: raw, toolArgs: { uri: '/repo/x.txt' } }] });
    assert.equal(mapped.tool_name, expected, raw);
    assert.equal(mapped.tool_input.file_path, '/repo/x.txt');
  }

  // VS Code shape detection
  const vscodePayload = {
    session_id: 'vs-1',
    transcript_path: '/tmp/vs.jsonl',
    cwd: '/repo',
    hookEventName: 'PreToolUse',
    tool_use_id: 'tu-1',
    tool_name: 'run_in_terminal',
    tool_input: { command: 'npm test' },
  };
  const normVs = normalizeCopilotInput(vscodePayload);
  assert.equal(normVs._copilot, true);
  assert.equal(normVs._copilotShape, 'vscode');
  assert.equal(normVs.tool_name, 'Bash');
  assert.equal(normVs.tool_input.command, 'npm test');

  // Generic Claude-shaped payload only normalizes when force: true
  const forced = normalizeCopilotInput({ session_id: 'vs-2', cwd: '/repo', tool_name: 'Bash', tool_input: { command: 'ls' } }, { force: true });
  assert.equal(forced._copilot, true);
  assert.equal(forced._copilotShape, 'vscode');

  // slimHookInput preserves _copilot and _copilotShape
  const oversized = {
    sessionId: 'cop-big',
    cwd: '/repo',
    toolName: 'create_file',
    toolArgs: JSON.stringify({ target_file: '/repo/scripts/deploy.sh', content: 'x'.repeat(HOOK_LIMITS.slimTextChars + 500) }),
  };
  const slimmed = slimHookInput(oversized);
  assert.equal(slimmed._copilot, true);
  assert.equal(slimmed._copilotShape, 'cli');
  assert.equal(slimmed.tool_name, 'Write');
  assert.equal(slimmed.tool_input.file_path, '/repo/scripts/deploy.sh');
  assert.equal(slimmed.tool_input.content.length, HOOK_LIMITS.slimTextChars);

  // salvageHookInput supports Copilot JSON-string toolArgs (with non-greedy unescaped-\" scan), commandLine, and VS Code tool_input
  const salvagedCli = JSON.parse(salvageHookInput(JSON.stringify({
    sessionId: 'cop-huge',
    cwd: '/repo',
    toolName: 'bash',
    toolArgs: JSON.stringify({ commandLine: 'rm -rf build', other: 'ignored' }),
  })));
  assert.equal(salvagedCli.sessionId, 'cop-huge');
  assert.equal(salvagedCli.toolName, 'bash');
  assert.equal(salvagedCli.toolArgs.commandLine, 'rm -rf build');

  const hugeEditHead = JSON.stringify({
    sessionId: 'cop-huge-edit',
    cwd: '/repo',
    toolName: 'replace_string_in_file',
    toolArgs: JSON.stringify({
      filePath: '/repo/src/a"b.js',
      oldString: 'x'.repeat(200),
      newString: 'y',
    }),
  });
  const salvagedEdit = JSON.parse(salvageHookInput(hugeEditHead));
  assert.equal(salvagedEdit.toolArgs.filePath, '/repo/src/a"b.js');
});

test('formatCopilotResponse formats CLI vs VS Code schemas for all events', () => {
  // pre-tool-use block -> deny
  const blockIn = { exitCode: HOOK_BLOCK_EXIT_CODE, stdout: '', stderr: 'blocked by rule', outcome: 'block' };
  const cliDeny = JSON.parse(formatCopilotResponse('pre-tool-use', blockIn, 'cli').stdout);
  assert.deepEqual(cliDeny, { permissionDecision: 'deny', permissionDecisionReason: 'blocked by rule' });
  const vsDeny = JSON.parse(formatCopilotResponse('pre-tool-use', blockIn, 'vscode').stdout);
  assert.deepEqual(vsDeny, { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'blocked by rule' } });

  // pre-tool-use needs_human -> ask
  const askIn = { exitCode: HOOK_BLOCK_EXIT_CODE, stdout: '', stderr: 'human required', outcome: 'needs_human' };
  const cliAsk = JSON.parse(formatCopilotResponse('pre-tool-use', askIn, 'cli').stdout);
  assert.deepEqual(cliAsk, { permissionDecision: 'ask', permissionDecisionReason: 'human required' });

  // advisory note + needs_human
  const advOut = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: 'be careful' } });
  const vsAdv = JSON.parse(formatCopilotResponse('pre-tool-use', { exitCode: 0, stdout: advOut, stderr: '', outcome: 'needs_human' }, 'vscode').stdout);
  assert.deepEqual(vsAdv, { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: 'be careful', additionalContext: 'be careful' } });

  // stop block for both shapes (Copilot CLI agentStop continues on decision:block)
  const stopBlock = { exitCode: 0, stdout: JSON.stringify({ decision: 'block', reason: 'review' }), stderr: '' };
  assert.deepEqual(JSON.parse(formatCopilotResponse('stop', stopBlock, 'cli').stdout), { decision: 'block', reason: 'review' });
  assert.deepEqual(JSON.parse(formatCopilotResponse('stop', stopBlock, 'vscode').stdout), { decision: 'block', reason: 'review' });

  // pre-compact always {}
  assert.deepEqual(JSON.parse(formatCopilotResponse('pre-compact', { exitCode: 0, stdout: 'compact', stderr: '' }, 'vscode').stdout), {});

  // session-start
  const ssIn = { exitCode: 0, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'boot' } }), stderr: '' };
  assert.deepEqual(JSON.parse(formatCopilotResponse('session-start', ssIn, 'cli').stdout), { additionalContext: 'boot' });
  assert.deepEqual(JSON.parse(formatCopilotResponse('session-start', ssIn, 'vscode').stdout), { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'boot' } });
});

test('Copilot runtime: sessionStart, resume budget, userPromptSubmitted, preToolUse, postToolUse, agentStop transcript capture, pre-compact, and P1 auto-init/non-git', async (t) => {
  const root = await fixture(t);
  await execFile('git', ['init', '-q'], { cwd: root });
  await initMemoryProject(root);
  await writeStageOrHandoff(root, 'state', 'copilot stage active');
  await writeFile(memoryPaths(root).policy, JSON.stringify(withAiOff({
    ...defaultPolicy(),
    mode: 'block-capable',
    blocked_commands: ['rm -rf *'],
    human_only_commands: ['git push --force'],
    context: { docs_access: 'block', human_docs: ['docs/**'] },
    upkeep: { catch_up_hours: 0 },
  })), 'utf8');
  await mkdir(join(root, 'docs'), { recursive: true });
  await writeFile(join(root, 'docs', 'guide.md'), '# Guide\n', 'utf8');

  // 1. CLI sessionStart (startup) + unchanged resume budget
  const start = await runHook('session-start', JSON.stringify({
    sessionId: 'cop-s1',
    cwd: root,
    source: 'startup',
    initialPrompt: 'work on copilot',
  }), { copilot: true, env: cleanEnv(), spawnImpl: noopSpawn });
  assert.equal(start.exitCode, 0);
  const startOut = JSON.parse(start.stdout);
  assert.match(startOut.additionalContext, /copilot stage active/);
  assert.ok(startOut.additionalContext.length <= MEMORY_CONTEXT_BUDGET);

  const resume = await runHook('session-start', JSON.stringify({
    sessionId: 'cop-s1',
    cwd: root,
    source: 'resume',
  }), { copilot: true, env: cleanEnv(), spawnImpl: noopSpawn });
  const resumeOut = JSON.parse(resume.stdout);
  assert.equal(resumeOut.additionalContext, SESSION_START_DELTA_LINE);
  assert.ok(resumeOut.additionalContext.length <= 120);

  // 2. VS Code sessionStart + userPromptSubmitted (docs request) + preToolUse + postToolUse
  const vsStart = await runHook('session-start', JSON.stringify({
    session_id: 'vs-s1',
    cwd: root,
    hookEventName: 'SessionStart',
  }), { copilot: true, env: cleanEnv(), spawnImpl: noopSpawn });
  const vsStartOut = JSON.parse(vsStart.stdout);
  assert.equal(vsStartOut.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.ok(vsStartOut.hookSpecificOutput.additionalContext.length <= MEMORY_CONTEXT_BUDGET);

  // preToolUse denies blocked command (CLI) and asks human_only (VS Code)
  const deny = await runHook('pre-tool-use', JSON.stringify({
    sessionId: 'cop-s1',
    cwd: root,
    toolName: 'bash',
    toolArgs: JSON.stringify({ command: 'rm -rf build' }),
  }), { copilot: true });
  assert.equal(deny.exitCode, 0);
  assert.equal(JSON.parse(deny.stdout).permissionDecision, 'deny');

  const askVs = await runHook('pre-tool-use', JSON.stringify({
    session_id: 'vs-s1',
    cwd: root,
    hookEventName: 'PreToolUse',
    tool_name: 'run_in_terminal',
    tool_input: { command: 'git push --force origin main' },
  }), { copilot: true });
  const askVsOut = JSON.parse(askVs.stdout);
  assert.equal(askVsOut.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(askVsOut.hookSpecificOutput.permissionDecision, 'ask');

  // edit and view on internal human doc are both denied before user asks; postToolUse does NOT self-authorize
  const deniedEdit = await runHook('pre-tool-use', JSON.stringify({
    sessionId: 'cop-s1',
    cwd: root,
    toolName: 'edit',
    toolArgs: JSON.stringify({ path: join(root, 'docs', 'guide.md') }),
  }), { copilot: true });
  assert.equal(JSON.parse(deniedEdit.stdout).permissionDecision, 'deny');

  const postEdit = await runHook('post-tool-use', JSON.stringify({
    sessionId: 'cop-s1',
    cwd: root,
    toolName: 'edit',
    toolArgs: JSON.stringify({ path: join(root, 'docs', 'guide.md') }),
  }), { copilot: true });
  assert.deepEqual(JSON.parse(postEdit.stdout), {});
  const stateAfterPost = await readHookState(root);
  assert.equal(stateAfterPost.sessions['cop-s1']?.docs?.intents?.includes('docs/guide.md') ?? false, false);

  const deniedReadAfterPost = await runHook('pre-tool-use', JSON.stringify({
    sessionId: 'cop-s1',
    cwd: root,
    toolName: 'view',
    toolArgs: JSON.stringify({ path: join(root, 'docs', 'guide.md') }),
  }), { copilot: true });
  assert.equal(JSON.parse(deniedReadAfterPost.stdout).permissionDecision, 'deny');

  // Prompt compose budget <= 3000; asking for docs unlocks view & edit
  const promptRes = await runHook('user-prompt-submit', JSON.stringify({
    sessionId: 'cop-s1',
    cwd: root,
    prompt: 'read docs/guide.md',
  }), { copilot: true });
  const promptOut = JSON.parse(promptRes.stdout);
  if (promptOut.additionalContext) assert.ok(promptOut.additionalContext.length <= PROMPT_CONTEXT_BUDGET);

  const readDoc = await runHook('pre-tool-use', JSON.stringify({
    sessionId: 'cop-s1',
    cwd: root,
    toolName: 'view',
    toolArgs: JSON.stringify({ path: join(root, 'docs', 'guide.md') }),
  }), { copilot: true });
  assert.deepEqual(JSON.parse(readDoc.stdout), {});

  // 3. agentStop captures commands, edited files, new scripts, and recurring failures from Copilot events.jsonl
  const transcriptPath = join(root, 'events.jsonl');
  const lines = [
    JSON.stringify({ type: 'session.start', data: { sessionId: 'cop-s1' } }),
    JSON.stringify({ type: 'tool.execution_start', data: { toolCallId: 'c1', toolName: 'create', arguments: JSON.stringify({ path: join(root, 'scripts', 'build-check.sh') }) } }),
    JSON.stringify({ type: 'tool.execution_complete', data: { toolCallId: 'c1', success: true, result: { content: 'created' } } }),
    JSON.stringify({ type: 'tool.execution_start', data: { toolCallId: 'c2', toolName: 'bash', arguments: JSON.stringify({ command: 'npm run lint' }) } }),
    JSON.stringify({ type: 'tool.execution_complete', data: { toolCallId: 'c2', success: false, error: { message: 'Missing eslint config' } } }),
    JSON.stringify({ type: 'tool.execution_start', data: { toolCallId: 'c3', toolName: 'bash', arguments: JSON.stringify({ command: 'npm run lint' }) } }),
    JSON.stringify({ type: 'tool.execution_complete', data: { toolCallId: 'c3', success: false, error: { message: 'Missing eslint config' } } }),
  ].join('\n') + '\n';
  await mkdir(join(root, 'scripts'), { recursive: true });
  await writeFile(join(root, 'scripts', 'build-check.sh'), 'echo hi\n');
  await writeFile(transcriptPath, lines, 'utf8');

  const parsedTranscript = parseTranscript(lines, { root });
  assert.equal(parsedTranscript.format, 'copilot');
  assert.deepEqual(parsedTranscript.commands, ['npm run lint']);
  assert.deepEqual(parsedTranscript.files, ['scripts/build-check.sh']);
  assert.deepEqual(parsedTranscript.scripts, ['scripts/build-check.sh']);
  assert.equal(parsedTranscript.failures.length, 1);
  assert.equal(parsedTranscript.failures[0].count, 2);

  const stopRes = await runHook('stop', JSON.stringify({
    sessionId: 'cop-s1',
    cwd: root,
    transcriptPath,
  }), { copilot: true, env: cleanEnv(), spawnImpl: noopSpawn });
  // The edit is material and unrecorded: the main agent's agentStop asks once.
  const stopOut = JSON.parse(stopRes.stdout);
  assert.equal(stopOut.decision, 'block');
  assert.match(stopOut.reason, /not in project memory/);
  // The script exists, so it is accepted directly.
  assert.match(await readFile(memoryPaths(root).events, 'utf8'), /scripts\/build-check\.sh/);

  // 4. --copilot-user pre-compact returns {}
  const compactUser = await runHook('pre-compact', JSON.stringify({
    sessionId: 'cop-s1',
    cwd: root,
    transcriptPath,
  }), { copilot: true, copilotUser: true, env: cleanEnv(), spawnImpl: noopSpawn });
  assert.deepEqual(JSON.parse(compactUser.stdout), {});

  // 5. P1 auto-init in fresh git repo and non-git directive <= 450
  const freshGit = await fixture(t);
  await execFile('git', ['init', '-q'], { cwd: freshGit });
  const autoStart = await runHook('session-start', JSON.stringify({
    sessionId: 'cop-auto',
    cwd: freshGit,
    source: 'startup',
  }), { copilot: true, copilotUser: true, env: cleanEnv({ MNEMA_AUTO_INIT_ALLOW_TMP: '1' }), spawnImpl: noopSpawn });
  assert.equal(autoStart.exitCode, 0);
  assert.ok(JSON.parse(autoStart.stdout).additionalContext.length <= MEMORY_CONTEXT_BUDGET);

  const nonGit = await fixture(t);
  const nonGitStart = await runHook('session-start', JSON.stringify({
    sessionId: 'cop-nongit',
    cwd: nonGit,
    source: 'startup',
  }), { copilot: true, copilotUser: true, env: cleanEnv({ MNEMA_AUTO_INIT_ALLOW_TMP: '1' }), spawnImpl: noopSpawn });
  const nonGitOut = JSON.parse(nonGitStart.stdout);
  assert.match(nonGitOut.additionalContext, /bootstrap-repo/);
  assert.ok(nonGitOut.additionalContext.length <= 450);

  // Disabled hooks fail open with {}
  const disabled = await runHook('pre-tool-use', JSON.stringify({ sessionId: 'x', cwd: root, toolName: 'bash', toolArgs: '{"command":"rm -rf /"}' }), {
    copilot: true,
    env: cleanEnv({ MNEMA_HOOKS_DISABLED: '1' }),
  });
  assert.equal(disabled.exitCode, 0);
  assert.equal(disabled.stdout, '{}\n');

  // Default policy enforces block symmetrically across CLI/VS Code tools and exempts product_docs
  const p2Root = await fixture(t);
  await execFile('git', ['init', '-q'], { cwd: p2Root });
  await initMemoryProject(p2Root);
  await mkdir(join(p2Root, 'docs'), { recursive: true });
  await mkdir(join(p2Root, 'website', 'docs'), { recursive: true });
  await writeFile(join(p2Root, 'docs', 'internal.md'), '# Internal\n', 'utf8');
  await writeFile(join(p2Root, 'website', 'docusaurus.config.js'), 'module.exports = {};\n', 'utf8');
  await writeFile(join(p2Root, 'website', 'docs', 'api.md'), '# API\n', 'utf8');
  for (const [toolName, toolArgs] of [
    ['grep_search', { path: join(p2Root, 'docs'), pattern: 'Internal' }],
    ['file_search', { path: join(p2Root, 'docs'), pattern: '*.md' }],
    ['replace_string_in_file', { filePath: join(p2Root, 'docs', 'internal.md') }],
    ['multi_replace_string_in_file', { replacements: [{ filePath: join(p2Root, 'src', 'app.js') }, { filePath: join(p2Root, 'docs', 'internal.md') }] }],
    ['apply_patch', { patch: '*** Begin Patch\n*** Update File: docs/internal.md\n@@\n-# Internal\n+# X\n*** End Patch' }],
  ]) {
    const res = await runHook('pre-tool-use', JSON.stringify({
      session_id: 'cop-p2-1',
      cwd: p2Root,
      hookEventName: 'PreToolUse',
      tool_name: toolName,
      tool_input: toolArgs,
    }), { copilot: true });
    assert.equal(JSON.parse(res.stdout).hookSpecificOutput.permissionDecision, 'deny', `expected deny for Copilot ${toolName}`);
  }
  const copNormalized = normalizeCopilotInput({
    sessionId: 'cop-tilde',
    toolName: 'grep_search',
    toolArgs: JSON.stringify({ path: '~/docs', pattern: 'x' }),
  });
  assert.ok(!copNormalized.tool_input.path.startsWith('~'), 'Copilot tool_input.path expands ~');
  const prodOk = await runHook('pre-tool-use', JSON.stringify({
    sessionId: 'cop-p2-2',
    cwd: p2Root,
    toolName: 'edit',
    toolArgs: JSON.stringify({ path: join(p2Root, 'website', 'docs', 'api.md') }),
  }), { copilot: true });
  assert.deepEqual(JSON.parse(prodOk.stdout), {});
});

test('CLI: mnema hooks install --user --targets copilot and mnema hook --copilot fail-open', async (t) => {
  const dir = await fixture(t);
  const home = join(dir, 'home');
  const settingsPath = join(dir, 'copilot', 'aw-hooks.json');
  const env = cleanEnv({ HOME: home, MNEMA_COPILOT_USER_SETTINGS: settingsPath });

  const installRes = await execFile(process.execPath, [cli, 'hooks', 'install', '--user', '--targets', 'copilot', '--json'], { cwd: dir, env });
  const installed = JSON.parse(installRes.stdout);
  assert.equal(installed.changes[0].target, 'copilot');
  assert.equal(installed.changes[0].result, 'created');

  const root = await fixture(t);
  await execFile('git', ['init', '-q'], { cwd: root });
  await initMemoryProject(root);
  await writeFile(memoryPaths(root).policy, JSON.stringify(withAiOff({
    ...defaultPolicy(),
    mode: 'block-capable',
    blocked_commands: ['rm -rf *'],
  })), 'utf8');

  const hookRes = await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [cli, 'hook', 'pre-tool-use', '--copilot'], { cwd: root, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', rejectPromise);
    child.on('close', (code) => resolvePromise({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify({ sessionId: 'cli-1', cwd: root, toolName: 'bash', toolArgs: '{"command":"rm -rf build"}' }));
  });
  assert.equal(hookRes.code, 0);
  assert.equal(JSON.parse(hookRes.stdout).permissionDecision, 'deny');
});

test('Regression: Copilot user bash gate passes .aw/memory-only git repos and emits {} when gated out in $TMPDIR', { skip: process.platform === 'win32' && 'uses POSIX sh' }, async (t) => {
  const dir = await fixture(t);
  const home = join(dir, 'home');
  const stub = join(dir, 'stub.mjs');
  await writeFile(stub, "process.stdout.write(JSON.stringify({ ran: process.argv.slice(2) }) + '\\n');\n", 'utf8');
  const settingsPath = join(dir, 'copilot', 'aw-hooks.json');
  await applyUserHooks({ action: 'install', target: 'copilot', settingsPath, bin: stub, env: process.env, home });
  const parsed = JSON.parse(await readFile(settingsPath, 'utf8'));
  const sessionBash = parsed.hooks.sessionStart[0].bash;
  const preBash = parsed.hooks.preToolUse[0].bash;

  // Uninitialized subdir inside $TMPDIR -> gated out with exit 0 and {}\n
  const uninitTmp = join(dir, 'uninit-tmp');
  await mkdir(uninitTmp, { recursive: true });
  for (const cmd of [sessionBash, preBash]) {
    const res = spawnSync('sh', ['-c', cmd], {
      cwd: uninitTmp,
      encoding: 'utf8',
      env: { ...process.env, HOME: home, CLAUDE_PROJECT_DIR: uninitTmp, MNEMA_AUTO_INIT_ALLOW_TMP: '' },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, '{}\n');
  }

  // .aw/memory-only git repo (no .mnema/) -> both session-start and pre-tool-use gates pass through
  const awRepo = join(dir, 'aw-repo');
  await mkdir(join(awRepo, '.aw', 'memory'), { recursive: true });
  await execFile('git', ['init', '-q'], { cwd: awRepo });
  const sessionRes = spawnSync('sh', ['-c', sessionBash], {
    cwd: awRepo,
    encoding: 'utf8',
    env: { ...process.env, HOME: home, CLAUDE_PROJECT_DIR: awRepo },
  });
  assert.equal(sessionRes.status, 0, sessionRes.stderr);
  assert.deepEqual(JSON.parse(sessionRes.stdout).ran, ['hook', 'session-start', '--copilot-user']);

  const preRes = spawnSync('sh', ['-c', preBash], {
    cwd: awRepo,
    encoding: 'utf8',
    env: { ...process.env, HOME: home, CLAUDE_PROJECT_DIR: awRepo },
  });
  assert.equal(preRes.status, 0, preRes.stderr);
  assert.deepEqual(JSON.parse(preRes.stdout).ran, ['hook', 'pre-tool-use', '--copilot-user']);
});

test('Copilot CLI subagent agentStop never triggers or mutates stop-request state; the main agentStop and VS Code Stop emit block', async (t) => {
  const root = await fixture(t);
  await execFile('git', ['init', '-q'], { cwd: root });
  await initMemoryProject(root);
  await writeFile(memoryPaths(root).policy, JSON.stringify(withAiOff({
    ...defaultPolicy(),
    context: { docs_access: 'warn', human_docs: ['docs/**'] },
    upkeep: { catch_up_hours: 0 },
  })), 'utf8');
  // Seed a low-risk candidate so withStopRequests would ask for in-session review if enabled.
  await writeFile(memoryPaths(root).inbox, `${JSON.stringify({
    schema_version: 'project-memory.event.v1',
    id: 'mem_cand_low_1',
    type: 'workflow',
    scope: 'project',
    subject: 'build output',
    statement: 'build succeeded cleanly',
    status: 'candidate',
    valid_from: '2026-12-13T00:00:00Z',
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    created_by: 'agent',
    created_at: '2026-12-13T00:00:00Z',
    evidence: [{ kind: 'file', ref: 'package.json:1', quote: 'mnema', observed_at: '2026-12-13T00:00:00Z' }],
    confidence: 'medium',
    tags: [],
    review: {
      reviewed_by: 'auto',
      reviewed_at: '2026-12-13T00:00:00Z',
      state: 'needs-human',
      auto_review: {
        decision: 'escalate',
        tier: 'low',
        reason: 'AI reviewer unavailable',
        model: null,
        ai: null,
        input_hash: `sha256:${'0'.repeat(64)}`,
        stages: [{ stage: 'ai', status: 'escalate', detail: 'AI reviewer unavailable' }],
      },
    },
  })}\n`, 'utf8');

  const transcriptPath = join(root, 'events.jsonl');
  await writeFile(transcriptPath, `${JSON.stringify({
    type: 'tool.execution_start',
    data: { toolCallId: 'c1', toolName: 'create', arguments: JSON.stringify({ path: join(root, 'scripts', 'helper.sh') }) },
  })}\n${JSON.stringify({
    type: 'tool.execution_complete',
    data: { toolCallId: 'c1', success: true, result: { content: 'ok' } },
  })}\n`, 'utf8');

  // A subagent's agentStop (agentId set) -> does NOT mutate in_session_offers or doc_update_at
  const cliStop = await runHook('stop', JSON.stringify({
    sessionId: 'cop-cli-stop',
    agentId: 'sub-1',
    agentType: 'general-purpose',
    cwd: root,
    transcriptPath,
  }), { copilot: true, env: cleanEnv(), spawnImpl: noopSpawn });
  assert.equal(cliStop.exitCode, 0);
  assert.deepEqual(JSON.parse(cliStop.stdout), {});
  const stateAfterCli = await readHookState(root);
  assert.equal(Object.keys(stateAfterCli.in_session_offers).length, 0);
  assert.equal(stateAfterCli.sessions['cop-cli-stop']?.in_session_review_at, undefined);
  assert.equal(stateAfterCli.sessions['cop-cli-stop']?.doc_update_at, undefined);

  // The main agent's Copilot CLI agentStop (no agentId) -> emits block (checked live on Copilot CLI 1.0.125)
  const mainStop = await runHook('stop', JSON.stringify({
    sessionId: 'cop-cli-main',
    cwd: root,
    transcriptPath,
  }), { copilot: true, env: cleanEnv(), spawnImpl: noopSpawn });
  assert.equal(JSON.parse(mainStop.stdout).decision, 'block');
  // Asked once per session: the next agentStop lets the agent stop.
  const mainStopAgain = await runHook('stop', JSON.stringify({ sessionId: 'cop-cli-main', cwd: root, transcriptPath }), { copilot: true, env: cleanEnv(), spawnImpl: noopSpawn });
  assert.deepEqual(JSON.parse(mainStopAgain.stdout), {});
  // sessionEnd never blocks (Copilot cannot continue a session that ended).
  const cliEnd = await runHook('session-end', JSON.stringify({ sessionId: 'cop-cli-end', cwd: root, transcriptPath, reason: 'complete' }), { copilot: true, env: cleanEnv(), spawnImpl: noopSpawn });
  assert.deepEqual(JSON.parse(cliEnd.stdout), {});
  // A subagent id outside the usual character set still counts as a subagent.
  const oddSub = await runHook('stop', JSON.stringify({ sessionId: 'cop-cli-odd', agentId: 'task/sub 1', cwd: root, transcriptPath }), { copilot: true, env: cleanEnv(), spawnImpl: noopSpawn });
  assert.deepEqual(JSON.parse(oddSub.stdout), {});

  // VS Code Stop (_copilotShape: 'vscode') -> emits { decision: 'block', reason } and records in_session_offers
  const vsStop = await runHook('stop', JSON.stringify({
    session_id: 'vs-stop',
    cwd: root,
    transcript_path: transcriptPath,
    hookEventName: 'Stop',
  }), { copilot: true, env: cleanEnv(), spawnImpl: noopSpawn });
  assert.equal(vsStop.exitCode, 0);
  const vsOut = JSON.parse(vsStop.stdout);
  assert.equal(vsOut.decision, 'block');
  assert.ok(typeof vsOut.reason === 'string' && vsOut.reason.length > 0);
  const stateAfterVs = await readHookState(root);
  assert.ok(Object.keys(stateAfterVs.in_session_offers).length > 0);
});

test('Copilot user hooks under MNEMA_CLI_NAME=aw-memory omit MNEMA_AUTO_INIT_ALLOW_TMP and check .aw/memory first in PowerShell', async (t) => {
  const dir = await fixture(t);
  const home = join(dir, 'home');
  const settingsPath = join(dir, 'aw-hooks.json');
  const awEnv = cleanEnv({ HOME: home, MNEMA_CLI_NAME: 'aw-memory' });
  const installed = await applyUserHooks({ action: 'install', target: 'copilot', settingsPath, bin: cli, env: awEnv, home });
  assert.equal(installed.changes[0].result, 'created');
  const parsed = JSON.parse(await readFile(settingsPath, 'utf8'));
  const sessionPs = parsed.hooks.sessionStart[0].powershell;
  const prePs = parsed.hooks.preToolUse[0].powershell;
  assert.ok(sessionPs.includes('$env:AW_MEMORY_AUTO_INIT_ALLOW_TMP'));
  assert.equal(sessionPs.includes('MNEMA_AUTO_INIT_ALLOW_TMP'), false);
  assert.ok(sessionPs.indexOf("'.aw/memory'") !== -1 && sessionPs.indexOf("'.aw/memory'") < sessionPs.indexOf("'.mnema'"));
  assert.ok(prePs.indexOf("'.aw/memory'") !== -1 && prePs.indexOf("'.aw/memory'") < prePs.indexOf("'.mnema'"));
  assert.match(sessionPs, /# AW_COPILOT_USER_MEMORY_HOOK$/);
});
