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
import { applyHooks, applyUserHooks, SHIM_PATH } from '../lib/memory/hook-install.mjs';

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
  assert.deepEqual(Object.keys(json.hooks).sort(), ['PreCompact', 'SessionEnd', 'SessionStart', 'Stop', 'SubagentStart', 'UserPromptSubmit', 'PreToolUse'].sort());
  assert.equal('matcher' in json.hooks.SessionStart[0], false, 'SessionStart omits matcher');
  for (const groups of Object.values(json.hooks)) {
    for (const hook of groups.flatMap((group) => group.hooks)) {
      assert.match(hook.command, /^d="\$\{CLAUDE_PROJECT_DIR:-\$PWD\}"; if \[ ! -d "\$d\/\.mnema" \]; then r=\$\(git -C "\$d" rev-parse --show-toplevel.*--git-common-dir/);
      assert.match(hook.command, /\[ -d "\$r\/\.mnema" \] \|\| \[ -d "\$\{c%\/\.git\}\/\.mnema" \] \|\| exit 0; fi; if \[ -d "\$d\/\.git" \]; then g=.*MNEMA_BIN/);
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
