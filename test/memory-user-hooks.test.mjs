// User-level Claude hooks: one gated install in ~/.claude/settings.json covers
// every project, and project memory starts itself on the first write.
import { execFile as execFileCallback, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';
import {
  antigravityUserSettingsPath, applyHooks, applyUserHooks, codexUserSettingsPath, cursorUserSettingsPath,
  hookStatus, renderHookStatus, SHIM_PATH, userSettingsPath,
} from '../lib/memory/hook-install.mjs';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');

async function tmp() {
  return mkdtemp(join(tmpdir(), 'mnema-user-hooks-'));
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function backups(dir) {
  return (await readdir(dir)).filter((name) => name.includes('.mnema-backup-'));
}

const OTHER = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] }] }, theme: 'dark' };

test('user install creates the file with gated commands and is idempotent', async () => {
  const dir = await tmp();
  const settings = join(dir, 'settings.json');
  const first = await applyUserHooks({ settingsPath: settings });
  assert.equal(first.changes[0].result, 'created');
  const json = await readJson(settings);
  assert.deepEqual(Object.keys(json.hooks).sort(), ['PreCompact', 'SessionEnd', 'SessionStart', 'Stop', 'SubagentStart', 'SubagentStop', 'UserPromptSubmit', 'PreToolUse'].sort());
  assert.equal('matcher' in json.hooks.SessionStart[0], false, 'SessionStart omits matcher');
  for (const [eventName, groups] of Object.entries(json.hooks)) {
    for (const hook of groups.flatMap((group) => group.hooks)) {
      if (eventName === 'SessionStart') {
        assert.match(hook.command, /^d="\$\{CLAUDE_PROJECT_DIR:-\$PWD\}"; .*MNEMA_AUTO_INIT_ALLOW_TMP.*if \[ -d "\$d\/\.git" \]; then g=.*MNEMA_BIN/);
      } else {
        assert.match(hook.command, /^d="\$\{CLAUDE_PROJECT_DIR:-\$PWD\}"; if \[ ! -d "\$d\/\.mnema" \] && \[ ! -d "\$d\/\.aw\/memory" \]; then r=\$\(git -C "\$d" rev-parse --show-toplevel.*--git-common-dir/);
        assert.match(hook.command, /\[ -d "\$r\/\.mnema" \] \|\| \[ -d "\$\{c%\/\.git\}\/\.mnema" \] \|\| \[ -d "\$r\/\.aw\/memory" \] \|\| \[ -d "\$\{c%\/\.git\}\/\.aw\/memory" \] \|\| exit 0; fi; if \[ -d "\$d\/\.git" \]; then g=.*MNEMA_BIN/);
      }
    }
  }
  const before = await readFile(settings, 'utf8');
  const second = await applyUserHooks({ settingsPath: settings });
  assert.equal(second.changes[0].result, 'unchanged');
  assert.equal(await readFile(settings, 'utf8'), before);
  assert.deepEqual(await backups(dir), []);
});

test('user install keeps other keys and hooks, backs up, and uninstall removes only ours', async () => {
  const dir = await tmp();
  const settings = join(dir, 'settings.json');
  await writeFile(settings, JSON.stringify(OTHER, null, 2));
  const result = await applyUserHooks({ settingsPath: settings });
  assert.equal(result.changes[0].result, 'updated');
  assert.equal((await backups(dir)).length, 1);
  const json = await readJson(settings);
  assert.equal(json.theme, 'dark');
  assert.ok(json.hooks.PreToolUse.some((group) => group.hooks.some((hook) => hook.command === 'echo mine')));

  const removed = await applyUserHooks({ action: 'uninstall', settingsPath: settings });
  assert.equal(removed.changes[0].result, 'removed');
  assert.deepEqual(await readJson(settings), OTHER);
  assert.equal((await applyUserHooks({ action: 'uninstall', settingsPath: settings })).changes[0].result, 'unchanged');
});

test('user install refuses invalid JSON and leaves it untouched', async () => {
  const dir = await tmp();
  const settings = join(dir, 'settings.json');
  await writeFile(settings, '{ nope');
  const result = await applyUserHooks({ settingsPath: settings });
  assert.equal(result.changes[0].result, 'skipped');
  assert.equal(await readFile(settings, 'utf8'), '{ nope');
  assert.deepEqual(await backups(dir), []);
});

test('the CLI installs and uninstalls with --user --settings', async () => {
  const dir = await tmp();
  const settings = join(dir, 'settings.json');
  await execFile('node', [cliPath, 'hooks', 'install', '--user', '--settings', settings]);
  assert.ok((await readJson(settings)).hooks.SessionStart);
  await execFile('node', [cliPath, 'hooks', 'uninstall', '--user', '--settings', settings]);
  assert.deepEqual(await readJson(settings), {});
});

test('the shell gate exits quietly without .mnema and runs with it', async () => {
  const dir = await tmp();
  const settings = join(dir, 'settings.json');
  await applyUserHooks({ settingsPath: settings });
  const command = (await readJson(settings)).hooks.SessionStart[0].hooks[0].command;
  const stub = join(dir, 'stub.mjs');
  await writeFile(stub, "process.stdout.write('ran ' + process.argv.slice(2).join(' '));\n");
  const run = (cwd) => spawnSync('sh', ['-c', command], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_PROJECT_DIR: cwd, MNEMA_BIN: stub },
  });

  const bare = join(dir, 'bare');
  await mkdir(bare);
  const none = run(bare);
  assert.equal(none.status, 0);
  assert.equal(none.stdout, '');

  const live = join(dir, 'live');
  await mkdir(join(live, '.mnema'), { recursive: true });
  const ran = run(live);
  assert.equal(ran.status, 0);
  assert.equal(ran.stdout, 'ran hook session-start');
});

test('project install skips claude when user-level hooks exist; git and shim still happen', async () => {
  const dir = await tmp();
  const userSettings = join(dir, 'user.json');
  await applyUserHooks({ settingsPath: userSettings });
  const project = join(dir, 'project');
  await mkdir(project);
  await execFile('git', ['init', '-q'], { cwd: project });
  const result = await applyHooks(project, { targets: ['claude', 'git'], userSettings });
  const claude = result.changes.find((change) => change.target === 'claude');
  assert.equal(claude.result, 'skipped');
  assert.match(claude.reason, /user-level hooks cover this project/);
  assert.equal(result.changes.find((change) => change.target === 'git').result, 'created');
  await assert.rejects(stat(join(project, '.claude', 'settings.json')));
  assert.ok((await stat(join(project, SHIM_PATH))).isFile());
});

test('project uninstall deletes a settings file left as {}', async () => {
  const dir = await tmp();
  const none = join(dir, 'none.json');
  await applyHooks(dir, { targets: ['claude'], userSettings: none });
  const path = join(dir, '.claude', 'settings.json');
  assert.ok((await readJson(path)).hooks);
  await applyHooks(dir, { action: 'uninstall', targets: ['claude'], userSettings: none });
  await assert.rejects(stat(path));

  await mkdir(join(dir, 'keep', '.claude'), { recursive: true });
  const keep = join(dir, 'keep');
  await writeFile(join(keep, '.claude', 'settings.json'), JSON.stringify({ theme: 'dark' }));
  await applyHooks(keep, { targets: ['claude'], userSettings: none });
  await applyHooks(keep, { action: 'uninstall', targets: ['claude'], userSettings: none });
  assert.deepEqual(await readJson(join(keep, '.claude', 'settings.json')), { theme: 'dark' });
});

test('init writes the shim and both .gitignore files, idempotently', async () => {
  const root = await tmp();
  await initMemoryProject(root);
  const shim = join(root, SHIM_PATH);
  const shimText = await readFile(shim, 'utf8');
  assert.equal(await readFile(join(root, '.mnema', 'cache', '.gitignore'), 'utf8'), '*\n');
  assert.equal(await readFile(join(root, '.mnema', 'bin', '.gitignore'), 'utf8'), '*\n');
  await initMemoryProject(root);
  assert.equal(await readFile(shim, 'utf8'), shimText);
  assert.equal(await readFile(join(root, '.mnema', 'bin', '.gitignore'), 'utf8'), '*\n');
});

test('userSettingsPath helpers honour explicit home over env.HOME and env.MNEMA_HOME without leaking real HOME', () => {
  const env = { HOME: '/env-home', USERPROFILE: '/env-profile', MNEMA_HOME: '/mnema-home' };
  const home = '/custom-home';
  assert.equal(userSettingsPath(env, home), join(home, '.claude', 'settings.json'));
  assert.equal(codexUserSettingsPath(env, home), join(home, '.codex', 'hooks.json'));
  assert.equal(cursorUserSettingsPath(env, home), join(home, '.cursor', 'hooks.json'));
  assert.equal(antigravityUserSettingsPath({ HOME: '/env-home', MNEMA_HOME: '/mnema-home' }), join('/mnema-home', '.gemini', 'config', 'hooks.json'));
  assert.equal(antigravityUserSettingsPath(env, home), join(home, '.gemini', 'config', 'hooks.json'));
});

test('hookStatus and renderHookStatus report user-level hooks for claude, codex, cursor, and antigravity while keeping installed project-scoped', async () => {
  const dir = await tmp();
  const home = join(dir, 'home');
  const project = join(dir, 'project');
  await mkdir(home, { recursive: true });
  await mkdir(project, { recursive: true });
  const env = { HOME: home, USERPROFILE: home, PATH: '' };
  const fakeBin = join(dir, 'fake-mnema.mjs');
  await writeFile(fakeBin, '#!/usr/bin/env node\n');

  for (const target of ['claude', 'codex', 'cursor', 'antigravity']) {
    const res = await applyUserHooks({ target, bin: fakeBin, env, home });
    assert.equal(res.changes[0].result, 'created', `${target} user hook created`);
  }

  const status = await hookStatus(project, { env, home });
  for (const [target, expectedPath] of [
    ['claude', userSettingsPath(env, home)],
    ['codex', codexUserSettingsPath(env, home)],
    ['cursor', cursorUserSettingsPath(env, home)],
    ['antigravity', antigravityUserSettingsPath(env, home)],
  ]) {
    const entry = status.targets.find((item) => item.target === target);
    assert.ok(entry, `${target} present`);
    assert.equal(entry.installed, false, `${target} project installed stays false`);
    assert.equal(entry.user_installed, true, `${target} user_installed is true`);
    assert.equal(entry.user_path, expectedPath);
    assert.ok(entry.user_events.length > 0);
    assert.deepEqual(entry.user_missing, []);
    assert.equal(entry.user_bin, fakeBin);
    assert.equal(entry.user_bin_exists, true);
    assert.equal(entry.scope, 'user');
  }

  const rendered = renderHookStatus(status);
  assert.match(rendered, new RegExp(`- claude: \`${userSettingsPath(env, home).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\` installed \\(user-level\\); CLI ${fakeBin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(rendered, /- codex: `.*` installed \(user-level\); CLI /);
  assert.match(rendered, /- cursor: `.*` installed \(user-level\); CLI /);
  assert.match(rendered, /- antigravity: `.*` installed \(user-level\); CLI /);

  // Project-level install keeps scope='project' and renders project path.
  await applyHooks(project, { targets: ['codex'], bin: fakeBin, userSettings: userSettingsPath(env, home) });
  const mixed = await hookStatus(project, { env, home });
  const codexEntry = mixed.targets.find((item) => item.target === 'codex');
  assert.equal(codexEntry.installed, true);
  assert.equal(codexEntry.user_installed, true);
  assert.equal(codexEntry.scope, 'project');
  assert.match(renderHookStatus(mixed), /- codex: `\.codex\/hooks\.json` installed; CLI /);

  // userOnly skips project files even if root contains .codex/hooks.json.
  const userOnly = await hookStatus(project, { env, home, userOnly: true });
  const codexUserOnly = userOnly.targets.find((item) => item.target === 'codex');
  assert.equal(codexUserOnly.installed, false);
  assert.equal(codexUserOnly.user_installed, true);
  assert.equal(codexUserOnly.scope, 'user');
});

test('hookStatus and renderHookStatus handle partial user hooks, invalid JSON user settings, and missing user CLI binary', async () => {
  const dir = await tmp();
  const home = join(dir, 'home');
  const project = join(dir, 'project');
  await mkdir(home, { recursive: true });
  await mkdir(project, { recursive: true });
  const env = { HOME: home, USERPROFILE: home, PATH: '' };
  const missingBin = join(dir, 'missing-mnema.mjs');

  // Missing CLI binary for user-level codex hooks.
  await applyUserHooks({ target: 'codex', bin: missingBin, env, home });
  // Partial user-level cursor hooks (drop stop event).
  const presentBin = join(dir, 'present-mnema.mjs');
  await writeFile(presentBin, '#!/usr/bin/env node\n');
  await applyUserHooks({ target: 'cursor', bin: presentBin, env, home });
  const cursorPath = cursorUserSettingsPath(env, home);
  const cursorJson = await readJson(cursorPath);
  delete cursorJson.hooks.stop;
  await writeFile(cursorPath, JSON.stringify(cursorJson, null, 2));
  // Invalid JSON in user-level claude settings.
  const claudePath = userSettingsPath(env, home);
  await mkdir(join(home, '.claude'), { recursive: true });
  await writeFile(claudePath, '{ nope');

  const status = await hookStatus(project, { env, home });
  const codexEntry = status.targets.find((item) => item.target === 'codex');
  assert.equal(codexEntry.user_installed, true);
  assert.equal(codexEntry.user_bin, missingBin);
  assert.equal(codexEntry.user_bin_exists, false);

  const cursorEntry = status.targets.find((item) => item.target === 'cursor');
  assert.equal(cursorEntry.user_installed, false);
  assert.deepEqual(cursorEntry.user_missing, ['stop']);
  assert.equal(cursorEntry.scope, null);

  const claudeEntry = status.targets.find((item) => item.target === 'claude');
  assert.equal(claudeEntry.user_installed, false);
  assert.match(claudeEntry.user_detail, /invalid JSON/);

  const rendered = renderHookStatus(status);
  assert.match(rendered, /- codex: `.*` installed \(user-level\); CLI .*missing-mnema\.mjs \(MISSING: hooks do nothing until MNEMA_BIN or a reinstall fixes it\)/);
  assert.match(rendered, /- cursor: `.*` partly installed \(user-level; missing stop\); CLI /);
  assert.match(rendered, /- claude: `\.claude\/settings\.json` not installed; user-level: invalid JSON/);
});
