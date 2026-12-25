// Commands that used to lose or misplace something quietly: `stage show`
// recorded as a stage, options a command ignores, a wrong --root, git hooks
// that came back overnight, and output naming the wrong product.
import { execFile as execFileCallback } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { runHarnessDoctor } from '../lib/memory/harness-doctor.mjs';
import { applyHooks, ensureProjectSetup } from '../lib/memory/hook-install.mjs';
import { applyInstructions, proposeInstructions } from '../lib/memory/instructions.mjs';
import { withStoreEnv } from '../lib/memory/layout.mjs';
import { scaffoldProject } from '../lib/memory/scaffold.mjs';
import { currentHandoff, currentStage } from '../lib/memory/stage-handoff.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';

const execFile = promisify(execFileCallback);
const CLI = fileURLToPath(new URL('../bin/mnema.mjs', import.meta.url));
const temp = (name) => mkdtemp(join(tmpdir(), `mnema-safety-${name}-`));

async function run(args, { cwd, env = {} } = {}) {
  try {
    const { stdout, stderr } = await execFile(process.execPath, [CLI, ...args], { cwd, env: { ...process.env, MNEMA_DISCOVERY: 'off', ...env } });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

async function repo(name) {
  const root = await temp(name);
  await execFile('git', ['init', '-q', '-b', 'main'], { cwd: root });
  return root;
}

const exists = (path) => access(path).then(() => true, () => false);

test('stage and handoff read words print the current one and record nothing', async () => {
  const root = await repo('words');
  assert.equal((await run(['stage', 'building the parser'], { cwd: root })).code, 0);
  assert.equal((await run(['handoff', 'run the tests next'], { cwd: root })).code, 0);
  for (const word of ['show', 'get', 'current', 'Status']) {
    assert.match((await run(['stage', word], { cwd: root })).stdout, /^building the parser/);
    assert.match((await run(['handoff', word], { cwd: root })).stdout, /^run the tests next/);
  }
  for (const word of ['list', 'set', 'clear']) {
    const refused = await run(['stage', word], { cwd: root });
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, new RegExp(`stage has no "${word}" subcommand`));
  }
  assert.equal((await currentStage(root)).text, 'building the parser');
  assert.equal((await currentHandoff(root)).text, 'run the tests next');
  // A sentence that starts with such a word is still text.
  assert.equal((await run(['stage', 'show the results page'], { cwd: root })).code, 0);
  assert.equal((await currentStage(root)).text, 'show the results page');
});

test('an option the command does not use is refused before anything is written', async () => {
  const root = await repo('flags');
  await run(['stage', 'first'], { cwd: root });
  for (const args of [
    ['list', '--limit', '5'],
    ['stage', 'second', '--reason', 'x'],
    ['handoff', 'text', '--limit', '3'],
    ['attempt', 'idea', '--thread', 't', '--verdict', 'running', '--evidence', 'file:a.md'],
    ['record', 'trap', '--subject', 's', '--statement', 't', '--path', 'a.md'],
  ]) {
    const refused = await run(args, { cwd: root });
    assert.notEqual(refused.code, 0, args.join(' '));
    assert.match(refused.stderr, new RegExp(`${args[0]} does not support --`));
  }
  assert.equal((await currentStage(root)).text, 'first');
  assert.equal(JSON.parse((await run(['list', '--json'], { cwd: root })).stdout).length, 1);
});

test('an explicit --root that does not exist is refused, and one nobody reads is named', async () => {
  const root = await repo('root');
  await run(['stage', 'here'], { cwd: root });
  const missing = join(root, 'no-such-folder');
  for (const args of [['stage', 'x'], ['handoff', 'x'], ['attempt', 'x', '--thread', 't', '--verdict', 'running']]) {
    const refused = await run([...args, '--root', missing], { cwd: root });
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /is not an existing directory; nothing was written/);
  }
  assert.equal(await exists(missing), false);

  const sub = join(root, 'sub');
  await mkdir(sub);
  const warned = await run(['stage', 'there', '--root', sub], { cwd: root });
  assert.equal(warned.code, 0);
  assert.match(warned.stderr, /without it, commands run there use the memory at/);
  assert.equal((await run(['stage', 'again', '--root', root], { cwd: root })).stderr, '');
});

test('nightly upkeep does not put back git hooks the user removed', async () => {
  const root = await repo('hooks');
  await initMemoryProject(root);
  const hook = join(root, '.git', 'hooks', 'post-commit');
  await ensureProjectSetup(root);
  assert.equal(await exists(hook), true, 'a clone where nothing was chosen gets them');

  await applyHooks(root, { action: 'uninstall', targets: ['git'], dryRun: true });
  await ensureProjectSetup(root);
  await applyHooks(root, { action: 'uninstall', targets: ['git'] });
  const kept = await ensureProjectSetup(root);
  assert.equal(await exists(hook), false);
  assert.deepEqual(kept.git_hooks.map((item) => item.result), ['skipped', 'skipped']);

  await applyHooks(root, { action: 'install', targets: ['git'] });
  assert.equal(await exists(hook), true);
  assert.equal((await ensureProjectSetup(root)).git_hook.result, 'unchanged');
});

test('scaffold --hooks none keeps nightly upkeep from adding git hooks', async () => {
  const root = await repo('nohooks');
  await scaffoldProject(root, { mode: 'create-new', imports: ['none'], hooks: 'none', schedule: 'none' });
  await ensureProjectSetup(root);
  assert.equal(await exists(join(root, '.git', 'hooks', 'post-commit')), false);
});

test('a project-level setup is healthy standalone, and not under AW', async () => {
  const root = await repo('doctor');
  await initMemoryProject(root);
  await applyHooks(root, { action: 'install', targets: ['claude'], userSettings: join(root, 'none.json') });
  const home = await temp('home');
  const check = (extra) => {
    const env = { PATH: process.env.PATH, HOME: home, MNEMA_HOME: home, MNEMA_DISCOVERY: 'off', ...extra };
    return withStoreEnv(env, () => runHarnessDoctor({
      harness: 'claude',
      root,
      env,
      home,
      scheduleStatusFn: async () => ({ ok: true, installed: false, schedulers: [], projects: [{ root, registered_at: new Date().toISOString() }] }),
    }));
  };
  const standalone = await check({});
  assert.deepEqual(standalone.issues, []);
  const notices = Object.values(standalone.checks).flatMap((item) => item.notices ?? []);
  assert.ok(notices.some((item) => item.kind === 'project_hooks_only'));
  assert.ok(notices.some((item) => item.kind === 'scheduler'));

  const aw = await check({ MNEMA_CLI_NAME: 'aw-memory', MNEMA_STORE_DIR: '.mnema' });
  const failing = new Set(aw.issues.map((item) => item.check));
  for (const name of ['hooks', 'auto_memory', 'auto_compact_window', 'scheduler']) assert.ok(failing.has(name), name);
  assert.ok(!aw.issues.some((item) => /Hook CLI target is missing/.test(item.message)), 'one message for hooks that are not installed');
});

test('output names the active command and store directory', async () => {
  const root = await repo('brand');
  const env = { MNEMA_CLI_NAME: 'aw-memory', MNEMA_STORE_DIR: '.aw/memory' };
  await run(['stage', 'here'], { cwd: root, env });
  await writeFile(join(root, 'AGENTS.md'), '# Agents\n', 'utf8');
  for (const args of [
    ['review', 'digest'],
    ['compact', '--dry-run'],
    ['report'],
    ['guard', '--cmd', 'ls'],
    ['close-session', '--learned', 'The parser keeps comments.', '--dry-run'],
    ['instructions', 'propose'],
    ['migrate'],
    ['upkeep', '--dry-run', '--no-ai'],
  ]) {
    const result = await run(args, { cwd: root, env });
    const output = `${result.stdout}${result.stderr}`;
    assert.notEqual(output.trim(), '', args.join(' '));
    assert.doesNotMatch(output, /\bmnema (?:review|show|search|project|compact|instructions|freshness|validate|docs|import)\b|(?<!~\/)\.mnema\//, args.join(' '));
  }
  assert.equal(await exists(join(root, '.mnema')), false, 'no second store directory appears');
});

test('an instruction proposal from an earlier version is still applied, and kept', async () => {
  const root = await repo('proposal');
  await writeFile(join(root, 'AGENTS.md'), '# Agents\n', 'utf8');
  await initMemoryProject(root);
  await proposeInstructions(root);
  const old = join(root, '.mnema', 'proposals', 'agent-instructions.json');
  const before = await readFile(old, 'utf8');
  await withStoreEnv({ ...process.env, MNEMA_CLI_NAME: 'aw-memory', MNEMA_STORE_DIR: '.aw/memory' }, async () => {
    const applied = await applyInstructions(root, { confirm: true });
    assert.equal(applied.ok, true, JSON.stringify(applied.diagnostics));
  });
  assert.notEqual(await readFile(join(root, 'AGENTS.md'), 'utf8'), '# Agents\n');
  assert.equal(await readFile(old, 'utf8'), before);
});
