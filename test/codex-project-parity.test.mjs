import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyHooks } from '../lib/memory/hook-install.mjs';
import { runHook } from '../lib/memory/hooks.mjs';
import { defaultPolicy } from '../lib/memory/policy.mjs';
import { writeAttempt } from '../lib/memory/attempts.mjs';
import { writeStageOrHandoff } from '../lib/memory/stage-handoff.mjs';
import { initMemoryProject, memoryPaths } from '../lib/memory/store.mjs';

const execFile = promisify(execFileCallback);
const noopSpawn = () => ({ on() {}, unref() {} });
process.env.MNEMA_DISCOVERY = 'off';

function cleanEnv() {
  return {
    MNEMA_DISCOVERY: 'off',
    ...(process.env.MNEMA_HOME ? { MNEMA_HOME: process.env.MNEMA_HOME } : {}),
  };
}

async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'mnema-codex-parity-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('Codex project hooks install full parity events and guard exec_command / apply_patch / compact replay on .mnema', async (t) => {
  const root = await fixture(t);
  await execFile('git', ['init', '-q'], { cwd: root });
  await initMemoryProject(root);
  assert.equal(memoryPaths(root).dir, join(root, '.mnema'));

  await applyHooks(root, { action: 'install', targets: ['codex'] });
  const settings = join(root, '.codex', 'hooks.json');
  const codex = JSON.parse(await readFile(settings, 'utf8'));
  assert.deepEqual(
    Object.keys(codex.hooks).sort(),
    ['PreCompact', 'PreToolUse', 'SessionEnd', 'SessionStart', 'Stop', 'SubagentStart', 'SubagentStop', 'UserPromptSubmit'],
  );
  assert.match(codex.hooks.SessionStart[0].matcher, /\bfork\b/);
  assert.equal(codex.hooks.PreCompact[0].matcher, 'manual|auto');
  assert.equal(codex.hooks.SessionEnd[0].hooks[0].timeout, 3);
  assert.equal(codex.hooks.Stop[0].hooks[0].timeout, 30);
  assert.match(codex.hooks.PreToolUse[0].matcher, /\bexec_command\b/);
  assert.match(codex.hooks.PreToolUse[0].matcher, /\bapply_patch\b/);
  for (const groups of Object.values(codex.hooks)) {
    for (const hook of groups.flatMap((g) => g.hooks)) {
      assert.ok(typeof hook.command === 'string' && hook.command.length > 0);
      assert.ok(typeof hook.commandWindows === 'string' && hook.commandWindows.includes('MNEMA_BIN'));
    }
  }

  const legacy = structuredClone(codex);
  legacy.hooks.SessionEnd[0].hooks[0].timeout = 30;
  const otherSessionEnd = { hooks: [{ type: 'command', command: 'echo project cleanup', timeout: 1 }] };
  legacy.hooks.SessionEnd.unshift(otherSessionEnd);
  await writeFile(settings, JSON.stringify(legacy));
  await applyHooks(root, { action: 'install', targets: ['codex'] });
  codex.hooks.SessionEnd.unshift(otherSessionEnd);
  assert.deepEqual(JSON.parse(await readFile(settings, 'utf8')), codex);

  await writeStageOrHandoff(root, 'state', 'codex parity stage');
  await writeAttempt(root, { idea: 'parallel workers', thread: 'billing', verdict: 'disproved', result: 'duplicate charges' });
  await writeFile(memoryPaths(root).policy, JSON.stringify({
    ...defaultPolicy(),
    mode: 'block-capable',
    blocked_commands: ['rm -rf *'],
    domains: [{ name: 'prod-config', outcome: 'block', reason: 'production config is locked', paths: ['config/prod.json'] }],
    upkeep: { catch_up_hours: 0 },
  }), 'utf8');

  const execGuard = await runHook('pre-tool-use', JSON.stringify({
    hook_event_name: 'PreToolUse',
    session_id: 'codex-p1',
    cwd: root,
    tool_name: 'exec_command',
    tool_input: { cmd: 'rm -rf dist' },
  }), { cwd: root });
  assert.equal(execGuard.exitCode, 2);
  assert.match(execGuard.stderr, /rm -rf \*/);

  const patchGuard = await runHook('pre-tool-use', JSON.stringify({
    hook_event_name: 'PreToolUse',
    session_id: 'codex-p1',
    cwd: root,
    tool_name: 'apply_patch',
    tool_input: { patch: '*** Begin Patch\n*** Update File: config/prod.json\n@@\n*** End Patch' },
  }), { cwd: root });
  assert.equal(patchGuard.exitCode, 2);
  assert.match(patchGuard.stderr, /config\/prod\.json/);

  const compact = await runHook('pre-compact', JSON.stringify({
    hook_event_name: 'PreCompact',
    trigger: 'auto',
    session_id: 'codex-p1',
    cwd: root,
  }), { cwd: root });
  assert.equal(compact.exitCode, 0);
  assert.match(compact.stdout, /Not yet in memory/);

  const replay = await runHook('session-start', JSON.stringify({
    hook_event_name: 'SessionStart',
    source: 'compact',
    session_id: 'codex-p1',
    cwd: root,
  }), { cwd: root, env: cleanEnv(), spawnImpl: noopSpawn });
  assert.equal(replay.exitCode, 0);
  const ctx = JSON.parse(replay.stdout).hookSpecificOutput.additionalContext;
  assert.match(ctx, /codex parity stage/);
  assert.match(ctx, /parallel workers/);
});
