import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { withAiOff } from './helpers/policy.mjs';
import { applyCursorExtras, applyHooks, applyUserHooks, CURSOR_HOOKS_PATH, CURSOR_MCP_PATH, cursorProjectCommand } from '../lib/memory/hook-install.mjs';
import { runHook } from '../lib/memory/hooks.mjs';
import { defaultPolicy } from '../lib/memory/policy.mjs';
import { writeStageOrHandoff } from '../lib/memory/stage-handoff.mjs';
import { initMemoryProject, memoryPaths } from '../lib/memory/store.mjs';

const execFile = promisify(execFileCallback);
const cli = fromRepoRoot('bin', 'mnema.mjs');

async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'mnema-cursor-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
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
  assert.deepEqual(Object.keys(parsed.hooks).sort(), ['beforeShellExecution', 'preCompact', 'sessionStart', 'stop']);
  assert.equal(parsed.hooks.beforeShellExecution.length, 2);
  assert.equal(parsed.hooks.beforeShellExecution[0].command, './scripts/other-guard.sh');
  assert.match(parsed.hooks.beforeShellExecution[1].command, /hook pre-tool-use --cursor/);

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

test('Cursor runtime formats sessionStart, beforeShellExecution (allow/warn/ask/deny), preCompact, and stop', async (t) => {
  const root = await fixture(t);
  await initMemoryProject(root);
  await writeStageOrHandoff(root, 'state', 'cursor stage active');
  // Hooks would otherwise start a background auto-review (on by default).
  await writeFile(memoryPaths(root).policy, JSON.stringify(withAiOff({
    ...defaultPolicy(),
    mode: 'block-capable',
    blocked_commands: ['rm -rf *'],
    human_only_commands: ['git push --force'],
  })), 'utf8');

  const start = await runHook('session-start', JSON.stringify({
    hook_event_name: 'sessionStart',
    conversation_id: 'cursor-conv-1',
    workspace_roots: [root],
  }), { cursor: true });
  assert.equal(start.exitCode, 0);
  const startOut = JSON.parse(start.stdout);
  assert.match(startOut.additional_context, /cursor stage active/);

  const allow = await runHook('pre-tool-use', JSON.stringify({
    hook_event_name: 'beforeShellExecution',
    conversation_id: 'cursor-conv-1',
    command: 'npm test',
    cwd: root,
    workspace_roots: [root],
  }), { cursor: true });
  assert.deepEqual(JSON.parse(allow.stdout), { permission: 'allow' });

  const ask = await runHook('pre-tool-use', JSON.stringify({
    hook_event_name: 'beforeShellExecution',
    conversation_id: 'cursor-conv-1',
    command: 'git push --force origin main',
    cwd: root,
    workspace_roots: [root],
  }), { cursor: true });
  const askOut = JSON.parse(ask.stdout);
  assert.equal(ask.exitCode, 0);
  assert.equal(askOut.permission, 'ask');
  assert.match(askOut.agent_message, /needs_human/);

  const deny = await runHook('pre-tool-use', JSON.stringify({
    hook_event_name: 'beforeShellExecution',
    conversation_id: 'cursor-conv-1',
    command: 'rm -rf build',
    cwd: root,
    workspace_roots: [root],
  }), { cursor: true });
  const denyOut = JSON.parse(deny.stdout);
  assert.equal(deny.exitCode, 0);
  assert.equal(denyOut.permission, 'deny');
  assert.match(denyOut.user_message, /block/);

  const compact = await runHook('pre-compact', JSON.stringify({
    hook_event_name: 'preCompact',
    conversation_id: 'cursor-conv-1',
    workspace_roots: [root],
  }), { cursor: true });
  assert.equal(compact.exitCode, 0);
  assert.match(JSON.parse(compact.stdout).instruction, /Not yet in memory/);

  const stop = await runHook('stop', JSON.stringify({
    hook_event_name: 'stop',
    conversation_id: 'cursor-conv-1',
    workspace_roots: [root],
  }), { cursor: true });
  assert.deepEqual(JSON.parse(stop.stdout), {});

  const badJson = await runHook('pre-tool-use', '{broken', { cursor: true, root });
  assert.equal(badJson.exitCode, 0);
  assert.deepEqual(JSON.parse(badJson.stdout), { permission: 'allow' });
});

test('Cursor Windows user hooks emit cmd /c fail-open entries and MCP rewrites ephemeral _npx paths', async (t) => {
  const dir = await fixture(t);
  const settingsPath = join(dir, 'win-cursor', 'hooks.json');
  const installed = await applyUserHooks({ action: 'install', target: 'cursor', settingsPath, bin: 'C:\\mnema\\bin\\mnema.mjs', platform: 'win32' });
  assert.equal(installed.changes[0].result, 'created');
  const parsed = JSON.parse(await readFile(settingsPath, 'utf8'));
  assert.match(parsed.hooks.sessionStart[0].command, /^if exist ".*".*& rem MNEMA_CURSOR_USER_HOOK$/);
  assert.match(parsed.hooks.beforeShellExecution[0].command, /\{"permission":"allow"\}/);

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

  for (const event of ['session-start', 'pre-tool-use', 'pre-compact', 'stop']) {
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
  await applyHooks(root, { action: 'install', targets: ['claude', 'cursor'] });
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
