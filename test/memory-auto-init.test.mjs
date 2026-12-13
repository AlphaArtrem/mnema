import { execFile as execFileCallback, spawn, spawnSync } from 'node:child_process';
import { link, lstat, mkdir, mkdtemp, readFile, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import {
  USER_NON_GIT_CHOICES_FILENAME,
  machineContext,
  nonGitChoicesPath,
} from '../lib/memory/ai-config.mjs';
import {
  bootstrapRepo,
  ensureMemoryInitialized,
  isExcludedAutoInitPath,
  isOffLimitsPath,
  projectStatus,
  readNonGitChoices,
  recordNonGitChoice,
  renderNonGitBootstrapDirective,
} from '../lib/memory/auto-init.mjs';
import {
  SESSION_START_USER_GATE,
  USER_GATE,
  applyHooks,
  hookCommand,
} from '../lib/memory/hook-install.mjs';
import { runHook } from '../lib/memory/hooks.mjs';
import { callMemoryTool, findTool } from '../lib/memory/mcp-tools.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const mcpServerPath = fromRepoRoot('bin', 'mnema-mcp.mjs');

async function makeTempDir(prefix = 'mnema-auto-init-') {
  return mkdtemp(join(tmpdir(), prefix));
}

async function git(cwd, args) {
  return execFile('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd });
}

class McpClient {
  constructor(args, { env, cwd } = {}) {
    this.child = spawn(process.execPath, [mcpServerPath, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(env ? { env } : {}),
      ...(cwd ? { cwd } : {}),
    });
    this.nextId = 1;
    this.pending = new Map();
    createInterface({ input: this.child.stdout }).on('line', (line) => {
      const msg = JSON.parse(line);
      const waiter = this.pending.get(msg.id);
      if (waiter) {
        this.pending.delete(msg.id);
        waiter(msg);
      }
    });
  }

  request(method, params) {
    const id = this.nextId++;
    const p = new Promise((resolve) => this.pending.set(id, resolve));
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return p;
  }

  async initialize() {
    const res = await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'auto-init-test', version: '0.0.0' },
    });
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    return res;
  }

  async call(name, args) {
    const res = await this.request('tools/call', { name, arguments: args });
    assert.equal(res.error, undefined, `tools/call ${name} protocol error`);
    return res.result;
  }

  async close() {
    this.child.stdin.end();
    await new Promise((resolve) => this.child.once('close', resolve));
  }
}

// ---------------------------------------------------------------------------
// 1. isExcludedAutoInitPath + hermetic $TMPDIR gate

test('isExcludedAutoInitPath blocks system, home, caches, node_modules, off-limits, and temp roots', () => {
  const customHome = '/tmp/fake-user-home';
  const env = { HOME: customHome, TMPDIR: '/tmp/custom-tmp' };

  assert.equal(isOffLimitsPath('/Users/vault/project'), true);
  assert.equal(isExcludedAutoInitPath('', { env }), true);
  assert.equal(isExcludedAutoInitPath('   ', { env }), true);
  assert.equal(isExcludedAutoInitPath(null, { env }), true);

  for (const excluded of [
    '/',
    '/Users',
    '/home',
    '/var',
    '/etc',
    '/opt',
    '/usr',
    '/bin',
    '/sbin',
    '/Applications',
    '/Applications/Utilities',
    '/System',
    '/System/Library',
    '/Library',
    '/Library/Preferences',
    customHome,
    homedir(),
    join(customHome, '.cache'),
    join(customHome, '.cache', 'pip'),
    join(customHome, '.npm'),
    join(customHome, '.npm', '_npx'),
    join(customHome, '.cargo'),
    join(customHome, '.cargo', 'bin'),
    '/workspace/app/node_modules',
    '/workspace/app/node_modules/pkg',
    '/Users/Shared/torvm-handoff',
    '/Users/vault/secret',
    '/Users/me/Desktop/workspace/tor_vm/shared',
    '/Users/me/Desktop/workspace/tor_vm/vm-docs',
    '/Users/me/VMs/box.utm',
    '/Users/me/VMs/box.utm/Data',
  ]) {
    assert.equal(isExcludedAutoInitPath(excluded, { env, allowTmp: true }), true, `must exclude ${excluded}`);
  }

  // Exact temp roots are always excluded even when allowTmp is true.
  for (const tempRoot of ['/tmp', '/private/tmp', '/var/folders', '/private/var/folders', tmpdir(), '/tmp/custom-tmp']) {
    assert.equal(isExcludedAutoInitPath(tempRoot, { env, allowTmp: true }), true, `must exclude exact temp root ${tempRoot}`);
  }

  // Subtrees of temp roots depend on hermetic allowTmp / env gate.
  const tmpSubdir = join(tmpdir(), 'hermetic-proj');
  assert.equal(isExcludedAutoInitPath(tmpSubdir, { env: { HOME: '/Users/nobody' } }), true, 'tmp subdir excluded by default');
  assert.equal(isExcludedAutoInitPath(tmpSubdir, { env: { HOME: '/Users/nobody' }, allowTmp: true }), false, 'allowTmp allows tmp subdir');
  assert.equal(isExcludedAutoInitPath(tmpSubdir, { env: { HOME: '/Users/nobody', MNEMA_AUTO_INIT_ALLOW_TMP: '1' } }), false);
  assert.equal(isExcludedAutoInitPath(tmpSubdir, { env: { HOME: '/Users/nobody', AW_MEMORY_AUTO_INIT_ALLOW_TMP: '1' } }), false);

  // Real project path outside temp/system/home is allowed.
  assert.equal(isExcludedAutoInitPath('/Users/example-dev/src/my-repo', { env: { HOME: '/Users/example-dev' } }), false);
});

// ---------------------------------------------------------------------------
// 2. ensureMemoryInitialized

test('ensureMemoryInitialized auto-initializes git repos, handles subdirs & worktrees, respects legacy .mnema, blocks bare & $HOME dotfiles & symlinks', async () => {
  const base = await makeTempDir();
  const fakeHome = join(base, 'home');
  await mkdir(fakeHome, { recursive: true });
  const env = {
    ...process.env,
    HOME: fakeHome,
    MNEMA_HOME: fakeHome,
    MNEMA_AUTO_INIT_ALLOW_TMP: '1',
    MNEMA_DISCOVERY: 'on',
  };

  // Non-git folder -> non-git
  const nonGitDir = join(base, 'plain-folder');
  await mkdir(nonGitDir, { recursive: true });
  const nonGitRes = await ensureMemoryInitialized(nonGitDir, { env });
  assert.equal(nonGitRes.ok, true);
  assert.equal(nonGitRes.action, 'non-git');
  assert.equal(nonGitRes.isGit, false);

  // Git repo initialized from subdirectory -> initializes repo root + registers project
  const repo = join(base, 'repo-one');
  const sub = join(repo, 'packages', 'api');
  await mkdir(sub, { recursive: true });
  await git(repo, ['init', '-b', 'main']);
  const initRes = await ensureMemoryInitialized(sub, { env: { ...env, MNEMA_STORE_DIR: '.aw/memory' } });
  assert.equal(initRes.ok, true);
  assert.equal(initRes.action, 'initialized');
  assert.equal(await realpath(initRes.root), await realpath(repo));
  assert.equal(initRes.storeDir, '.aw/memory');
  assert.ok((await stat(join(repo, '.aw', 'memory', 'events.jsonl'))).isFile());
  assert.ok((await stat(join(repo, '.git', 'mnema-bin'))).isFile());
  const projectsJson = JSON.parse(await readFile(join(fakeHome, '.mnema', 'projects.json'), 'utf8'));
  assert.ok(projectsJson.projects.some((p) => p.root === initRes.root));

  // Existing store -> returns existing
  const existingRes = await ensureMemoryInitialized(sub, { env: { ...env, MNEMA_STORE_DIR: '.aw/memory' } });
  assert.equal(existingRes.ok, true);
  assert.equal(existingRes.action, 'existing');
  assert.equal(await realpath(existingRes.root), await realpath(repo));

  // Linked worktree resolves to main checkout
  await writeFile(join(repo, 'README.md'), '# Repo\n');
  await git(repo, ['add', 'README.md']);
  await git(repo, ['commit', '-m', 'init']);
  const wt = join(base, 'repo-one-wt');
  await git(repo, ['worktree', 'add', wt, '-b', 'wt-branch']);
  const wtRes = await ensureMemoryInitialized(wt, { env: { ...env, MNEMA_STORE_DIR: '.aw/memory' } });
  assert.equal(wtRes.ok, true);
  assert.equal(wtRes.action, 'existing');
  assert.equal(await realpath(wtRes.root), await realpath(repo));
  await assert.rejects(stat(join(wt, '.aw')), { code: 'ENOENT' });

  // Bare repo worktree -> skipped
  const bareRepo = join(base, 'bare.git');
  await git(base, ['init', '--bare', bareRepo]);
  await git(repo, ['push', bareRepo, 'main']);
  const bareWt = join(base, 'bare-wt');
  await git(bareRepo, ['worktree', 'add', bareWt, 'main']);
  const bareRes = await ensureMemoryInitialized(bareWt, { env });
  assert.equal(bareRes.ok, true);
  assert.equal(bareRes.action, 'skipped');
  assert.match(bareRes.reason, /bare/i);

  // Legacy .mnema/ respected even when MNEMA_STORE_DIR=.aw/memory
  const legacyRepo = join(base, 'legacy-repo');
  await mkdir(join(legacyRepo, '.mnema'), { recursive: true });
  await git(legacyRepo, ['init', '-b', 'main']);
  await writeFile(join(legacyRepo, '.mnema', 'events.jsonl'), '', 'utf8');
  const legacyRes = await ensureMemoryInitialized(legacyRepo, { env: { ...env, MNEMA_STORE_DIR: '.aw/memory' } });
  assert.equal(legacyRes.ok, true);
  assert.equal(legacyRes.action, 'existing');
  assert.equal(legacyRes.storeDir, '.mnema');
  await assert.rejects(stat(join(legacyRepo, '.aw')), { code: 'ENOENT' });

  // Dotfiles repo in $HOME is blocked when resolving from $HOME/subdir
  const homeRepoSub = join(fakeHome, '.config', 'nvim');
  await mkdir(homeRepoSub, { recursive: true });
  await git(fakeHome, ['init', '-b', 'main']);
  const homeDotRes = await ensureMemoryInitialized(homeRepoSub, { env });
  assert.equal(homeDotRes.ok, true);
  assert.equal(homeDotRes.action, 'skipped');
  assert.equal(homeDotRes.excluded, true);
  await assert.rejects(stat(join(fakeHome, '.mnema', 'events.jsonl')), { code: 'ENOENT' });

  // Symlinked store directory is refused
  const symRepo = join(base, 'sym-repo');
  const outsideDir = join(base, 'outside');
  await mkdir(symRepo, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await git(symRepo, ['init', '-b', 'main']);
  await symlink(outsideDir, join(symRepo, '.mnema'));
  const symRes = await ensureMemoryInitialized(symRepo, { env });
  assert.equal(symRes.ok, false);
  assert.equal(symRes.action, 'skipped');
  await assert.rejects(stat(join(outsideDir, 'events.jsonl')), { code: 'ENOENT' });

  // Hermetic gate blocks tmp dir when allowTmp is false
  const gatedRepo = join(base, 'gated-repo');
  await mkdir(gatedRepo, { recursive: true });
  await git(gatedRepo, ['init', '-b', 'main']);
  const gatedRes = await ensureMemoryInitialized(gatedRepo, { env: { ...process.env, HOME: fakeHome } });
  assert.equal(gatedRes.ok, true);
  assert.equal(gatedRes.action, 'skipped');
  assert.equal(gatedRes.excluded, true);
  await assert.rejects(stat(join(gatedRepo, '.mnema')), { code: 'ENOENT' });
});

// ---------------------------------------------------------------------------
// 3. non-git choices, directive, projectStatus, bootstrapRepo

test('non-git choices persistence is atomic, backup-safe, symlink/hardlink-safe, and fail-open', async () => {
  const base = await makeTempDir();
  const fakeHome = join(base, 'home');
  await mkdir(join(fakeHome, '.mnema'), { recursive: true });
  const ctx = machineContext({ env: { HOME: fakeHome, MNEMA_HOME: fakeHome } });
  const target = join(base, 'folder');
  await mkdir(target, { recursive: true });

  assert.equal(nonGitChoicesPath(ctx), join(fakeHome, '.mnema', USER_NON_GIT_CHOICES_FILENAME));

  // Missing file -> empty fail-open
  const empty = await readNonGitChoices(ctx);
  assert.deepEqual(empty.choices, Object.create(null));

  // Corrupt JSON -> fail-open
  await writeFile(nonGitChoicesPath(ctx), '{corrupt json', 'utf8');
  const corrupt = await readNonGitChoices(ctx);
  assert.deepEqual(corrupt.choices, Object.create(null));

  // Record choice -> writes atomically and backs up previous file
  const recorded = await recordNonGitChoice(target, 'declined', ctx);
  assert.equal(recorded.ok, true);
  assert.ok((await stat(`${nonGitChoicesPath(ctx)}.mnema-backup`)).isFile());
  const readBack = await readNonGitChoices(ctx);
  assert.equal(readBack.choices[await realpath(target)].choice, 'declined');

  // Symlink target refused
  const symHome = join(base, 'sym-home');
  await mkdir(join(symHome, '.mnema'), { recursive: true });
  const symCtx = machineContext({ env: { HOME: symHome, MNEMA_HOME: symHome } });
  const decoy = join(base, 'decoy.json');
  await writeFile(decoy, '{}', 'utf8');
  await symlink(decoy, nonGitChoicesPath(symCtx));
  const symWrite = await recordNonGitChoice(target, 'declined', symCtx);
  assert.equal(symWrite.ok, false);
  assert.equal(await readFile(decoy, 'utf8'), '{}');

  // Hardlink target refused
  const hardHome = join(base, 'hard-home');
  await mkdir(join(hardHome, '.mnema'), { recursive: true });
  const hardCtx = machineContext({ env: { HOME: hardHome, MNEMA_HOME: hardHome } });
  const hardDecoy = join(base, 'hard-decoy.json');
  await writeFile(hardDecoy, '{}', 'utf8');
  await link(hardDecoy, nonGitChoicesPath(hardCtx));
  const hardWrite = await recordNonGitChoice(target, 'declined', hardCtx);
  assert.equal(hardWrite.ok, false);
});

test('renderNonGitBootstrapDirective is <= 450 chars and cites CLI + MCP options', () => {
  const text = renderNonGitBootstrapDirective({ cli: 'aw-memory' });
  assert.ok(text.length <= 450, `expected <= 450 chars, got ${text.length}`);
  assert.match(text, /aw-memory bootstrap-repo --name "<name>"/);
  assert.match(text, /aw-memory bootstrap-repo --decline/);
  assert.match(text, /mnema_bootstrap_repo/);
});

test('bootstrapRepo validates inputs, supports decline, bootstraps git+memory, and clears prior decline', async () => {
  const base = await makeTempDir();
  const fakeHome = join(base, 'home');
  await mkdir(fakeHome, { recursive: true });
  const env = {
    ...process.env,
    HOME: fakeHome,
    MNEMA_HOME: fakeHome,
    MNEMA_AUTO_INIT_ALLOW_TMP: '1',
    MNEMA_DISCOVERY: 'on',
  };

  const folder = join(base, 'scratch-app');
  await mkdir(folder, { recursive: true });

  // Invalid combos
  assert.equal((await bootstrapRepo(folder, { env })).ok, false);
  assert.equal((await bootstrapRepo(folder, { name: 'a', decline: true, env })).ok, false);
  assert.equal((await bootstrapRepo(folder, { name: 'bad/name', env })).ok, false);
  assert.equal((await bootstrapRepo(folder, { name: '   ', env })).ok, false);
  assert.equal((await bootstrapRepo(folder, { name: 'a'.repeat(121), env })).ok, false);
  assert.equal((await bootstrapRepo('/etc', { name: 'nope', env })).ok, false);

  // Decline
  const dec = await bootstrapRepo(folder, { decline: true, env });
  assert.equal(dec.ok, true);
  assert.equal(dec.declined, true);

  const stDeclined = await projectStatus(folder, { env });
  assert.equal(stDeclined.ok, true);
  assert.equal(stDeclined.declined, true);
  assert.equal(stDeclined.initialized, false);

  // Bootstrap with name initializes git (main), memory store, team files, registry, and clears decline
  const boot = await bootstrapRepo(folder, { name: 'scratch-app', env });
  assert.equal(boot.ok, true);
  assert.equal(boot.git, true);
  assert.ok((await stat(join(folder, '.git'))).isDirectory());
  assert.ok((await stat(join(folder, '.mnema', 'events.jsonl'))).isFile());
  assert.ok((await stat(join(folder, '.gitattributes'))).isFile());
  const choicesAfter = await readNonGitChoices(machineContext({ env }));
  assert.equal(choicesAfter.choices[await realpath(folder)], undefined);

  const stInit = await projectStatus(folder, { env });
  assert.equal(stInit.ok, true);
  assert.equal(stInit.initialized, true);
  assert.equal(stInit.git, true);
  assert.equal(stInit.declined, false);
});

// ---------------------------------------------------------------------------
// 4. hooks, shell gate, applyShim symlink safety, CLI & MCP integration

test('runHook session-start auto-initializes git repos, emits non-git directive until declined, and stays silent when excluded', async () => {
  const base = await makeTempDir();
  const fakeHome = join(base, 'home');
  await mkdir(fakeHome, { recursive: true });
  const env = {
    ...process.env,
    HOME: fakeHome,
    MNEMA_HOME: fakeHome,
    MNEMA_AUTO_INIT_ALLOW_TMP: '1',
    MNEMA_DISCOVERY: 'off',
    MNEMA_CLI_NAME: 'aw-memory',
  };

  // Uninitialized git repo -> auto-inits & prints boot card
  const gitRepo = join(base, 'auto-git');
  await mkdir(gitRepo, { recursive: true });
  await git(gitRepo, ['init', '-b', 'main']);
  const gitOut = await runHook('session-start', JSON.stringify({ session_id: 's1', cwd: gitRepo, source: 'startup' }), { cwd: gitRepo, env });
  assert.equal(gitOut.exitCode, 0);
  const gitParsed = JSON.parse(gitOut.stdout);
  assert.equal(gitParsed.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(gitParsed.hookSpecificOutput.additionalContext, /Project memory/);
  assert.ok((await stat(join(gitRepo, '.mnema', 'events.jsonl'))).isFile());

  // Non-git folder -> emits directive
  const nonGit = join(base, 'non-git-dir');
  await mkdir(nonGit, { recursive: true });
  const ngOut = await runHook('session-start', JSON.stringify({ session_id: 's2', cwd: nonGit, source: 'startup' }), { cwd: nonGit, env });
  assert.equal(ngOut.exitCode, 0);
  const ngParsed = JSON.parse(ngOut.stdout);
  assert.match(ngParsed.hookSpecificOutput.additionalContext, /aw-memory bootstrap-repo --name/);

  // Cursor formatting for non-git directive
  const ngCursor = await runHook('session-start', JSON.stringify({ session_id: 's2c', cwd: nonGit }), { cwd: nonGit, env, cursor: true });
  assert.equal(ngCursor.exitCode, 0);
  assert.match(JSON.parse(ngCursor.stdout).additional_context, /aw-memory bootstrap-repo --name/);

  // Antigravity formatting for non-git directive
  const ngAgy = await runHook('session-start', JSON.stringify({ conversationId: 'c1', hookEventName: 'SessionStart', cwd: nonGit }), { cwd: nonGit, env, antigravity: true });
  assert.equal(ngAgy.exitCode, 0);
  assert.match(JSON.parse(ngAgy.stdout).injectSteps[0].systemMessage.systemMessage, /aw-memory bootstrap-repo --name/);

  // Declined -> empty stdout
  await bootstrapRepo(nonGit, { decline: true, env });
  const declinedOut = await runHook('session-start', JSON.stringify({ session_id: 's3', cwd: nonGit, source: 'startup' }), { cwd: nonGit, env });
  assert.equal(declinedOut.exitCode, 0);
  assert.equal(declinedOut.stdout, '');

  // Excluded (hermetic tmp without ALLOW_TMP) -> empty stdout
  const excludedEnv = { ...env };
  delete excludedEnv.MNEMA_AUTO_INIT_ALLOW_TMP;
  const uninitGit = join(base, 'excluded-git');
  await mkdir(uninitGit, { recursive: true });
  await git(uninitGit, ['init', '-b', 'main']);
  const exclOut = await runHook('session-start', JSON.stringify({ session_id: 's4', cwd: uninitGit, source: 'startup' }), { cwd: uninitGit, env: excludedEnv });
  assert.equal(exclOut.exitCode, 0);
  assert.equal(exclOut.stdout, '');
});

test('SESSION_START_USER_GATE fast-exits excluded dirs and passes uninitialized real folders, while USER_GATE is kept for non-session-start', async () => {
  const sessionCmd = hookCommand('session-start', '/tmp/fake-bin.mjs', { gate: true });
  const toolCmd = hookCommand('pre-tool-use', '/tmp/fake-bin.mjs', { gate: true });
  assert.ok(sessionCmd.startsWith(SESSION_START_USER_GATE));
  assert.ok(toolCmd.startsWith(USER_GATE));

  const base = await makeTempDir();
  const stub = join(base, 'stub.mjs');
  await writeFile(stub, "process.stdout.write('ran ' + process.argv.slice(2).join(' '));\n");
  const cmd = hookCommand('session-start', stub, { gate: true });

  const runGate = (cwd, extraEnv = {}) => spawnSync('sh', ['-c', cmd], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_PROJECT_DIR: cwd, MNEMA_BIN: stub, ...extraEnv },
  });

  // Uninitialized subdir inside $TMPDIR -> exits 0 quietly without ALLOW_TMP
  const tmpSub = join(base, 'tmp-sub');
  await mkdir(tmpSub, { recursive: true });
  assert.equal(runGate(tmpSub).stdout, '');

  // With ALLOW_TMP=1 -> passes through
  assert.equal(runGate(tmpSub, { MNEMA_AUTO_INIT_ALLOW_TMP: '1' }).stdout, 'ran hook session-start');

  // With HOME == tmpSub -> still blocked even with ALLOW_TMP=1
  assert.equal(runGate(tmpSub, { HOME: tmpSub, MNEMA_AUTO_INIT_ALLOW_TMP: '1' }).stdout, '');
});

test('applyShim skips symlinked shim target safely', async () => {
  const base = await makeTempDir();
  const decoy = join(base, 'decoy');
  await writeFile(decoy, 'do not touch\n', 'utf8');
  const project = join(base, 'project');
  await mkdir(join(project, '.mnema', 'bin'), { recursive: true });
  await symlink(decoy, join(project, '.mnema', 'bin', 'mnema'));

  const res = await applyHooks(project, { targets: ['claude'], userSettings: '/nonexistent/user.json' });
  assert.equal(res.shim.result, 'skipped');
  assert.match(res.shim.reason, /symlink/);
  assert.equal(await readFile(decoy, 'utf8'), 'do not touch\n');
});

test('CLI status and bootstrap-repo + MCP mnema_status, mnema_bootstrap_repo, and mnema_boot auto-init + headless guard', async () => {
  const base = await makeTempDir();
  const fakeHome = join(base, 'home');
  await mkdir(fakeHome, { recursive: true });
  const env = {
    ...process.env,
    HOME: fakeHome,
    MNEMA_HOME: fakeHome,
    MNEMA_AUTO_INIT_ALLOW_TMP: '1',
    MNEMA_DISCOVERY: 'off',
  };

  const gitFolder = join(base, 'cli-git');
  await mkdir(gitFolder, { recursive: true });
  await git(gitFolder, ['init', '-b', 'main']);

  // CLI `status --json` auto-initializes git folder
  const { stdout: stOut } = await execFile(process.execPath, [cliPath, 'status', '--root', gitFolder, '--json'], { env });
  const stJson = JSON.parse(stOut);
  assert.equal(stJson.initialized, true);
  assert.equal(stJson.auto_initialized, true);
  assert.equal(stJson.git, true);

  // CLI `bootstrap-repo` on non-git folder
  const plainFolder = join(base, 'cli-plain');
  await mkdir(plainFolder, { recursive: true });
  const { stdout: bsOut } = await execFile(process.execPath, [cliPath, 'bootstrap-repo', '--path', plainFolder, '--name', 'cli-plain', '--json'], { env });
  const bsJson = JSON.parse(bsOut);
  assert.equal(bsJson.action, 'bootstrapped');
  assert.ok((await stat(join(plainFolder, '.mnema', 'events.jsonl'))).isFile());

  // CLI headless refusal on bootstrap-repo
  await assert.rejects(
    execFile(process.execPath, [cliPath, 'bootstrap-repo', '--path', plainFolder, '--decline'], {
      env: { ...env, MNEMA_HEADLESS_REVIEWER: '1' },
    }),
    /headless/,
  );

  // MCP mnema_boot auto-initializes uninitialized git repo & mnema_status + mnema_bootstrap_repo work
  const mcpGit = join(base, 'mcp-git');
  await mkdir(mcpGit, { recursive: true });
  await git(mcpGit, ['init', '-b', 'main']);
  const client = new McpClient(['--root', mcpGit], { env });
  try {
    await client.initialize();
    const bootRes = await client.call('mnema_boot', {});
    assert.equal(bootRes.isError, undefined);
    assert.ok((await stat(join(mcpGit, '.mnema', 'events.jsonl'))).isFile());

    const statusRes = await client.call('mnema_status', {});
    assert.equal(statusRes.isError, undefined);
    assert.equal(statusRes.structuredContent.initialized, true);
  } finally {
    await client.close();
  }

  // MCP mnema_bootstrap_repo on non-git folder + headless refusal
  const mcpNonGit = join(base, 'mcp-non-git');
  await mkdir(mcpNonGit, { recursive: true });
  const ngClient = new McpClient(['--root', mcpNonGit], { env });
  try {
    await ngClient.initialize();
    const bsMcp = await ngClient.call('mnema_bootstrap_repo', { name: 'mcp-non-git' });
    assert.equal(bsMcp.isError, undefined);
    assert.equal(bsMcp.structuredContent.action, 'bootstrapped');
    assert.ok((await stat(join(mcpNonGit, '.git'))).isDirectory());
  } finally {
    await ngClient.close();
  }

  const headlessClient = new McpClient(['--root', mcpNonGit], { env: { ...env, MNEMA_HEADLESS_REVIEWER: '1' } });
  try {
    await headlessClient.initialize();
    const refused = await headlessClient.call('mnema_bootstrap_repo', { decline: true });
    assert.equal(refused.isError, true);
    assert.equal(refused.structuredContent.diagnostics[0].code, 'review.headless_refused');
  } finally {
    await headlessClient.close();
  }
});

test('review regressions: forged gitdir, dangling/subdir symlinks, bare repo dir, legacy .mnema boot, headless no-init, status excluded, ..cache & git subdir', async () => {
  const base = await makeTempDir();
  const fakeHome = join(base, 'home');
  await mkdir(fakeHome, { recursive: true });
  const env = {
    ...process.env,
    HOME: fakeHome,
    MNEMA_HOME: fakeHome,
    MNEMA_AUTO_INIT_ALLOW_TMP: '1',
    MNEMA_DISCOVERY: 'off',
  };

  // (a) Forged .git pointer under untrusted: true does NOT init victim repo
  const victim = join(base, 'victim');
  await mkdir(victim, { recursive: true });
  await git(victim, ['init', '-b', 'main']);
  const attacker = join(base, 'attacker');
  await mkdir(attacker, { recursive: true });
  await writeFile(join(attacker, '.git'), `gitdir: ${join(victim, '.git')}\n`, 'utf8');
  const forgedRes = await ensureMemoryInitialized(attacker, { env, untrusted: true });
  assert.equal(forgedRes.ok, true);
  assert.equal(forgedRes.action, 'initialized');
  assert.equal(await realpath(forgedRes.root), await realpath(attacker));
  await assert.rejects(stat(join(victim, '.mnema')), { code: 'ENOENT' });

  // (b) Dangling .mnema/events.jsonl symlink and symlinked .mnema/cache & .mnema/bin are refused
  const danglingRepo = join(base, 'dangling-events');
  await mkdir(join(danglingRepo, '.mnema'), { recursive: true });
  await git(danglingRepo, ['init', '-b', 'main']);
  await symlink(join(base, 'nonexistent-target'), join(danglingRepo, '.mnema', 'events.jsonl'));
  const danglingRes = await ensureMemoryInitialized(danglingRepo, { env });
  assert.equal(danglingRes.ok, false);
  assert.equal(danglingRes.action, 'skipped');

  const outside = join(base, 'outside-dir');
  await mkdir(outside, { recursive: true });
  for (const subdir of ['cache', 'bin']) {
    const subSymRepo = join(base, `sym-${subdir}`);
    await mkdir(join(subSymRepo, '.mnema'), { recursive: true });
    await git(subSymRepo, ['init', '-b', 'main']);
    await symlink(outside, join(subSymRepo, '.mnema', subdir));
    const res = await ensureMemoryInitialized(subSymRepo, { env });
    assert.equal(res.ok, false, `symlinked .mnema/${subdir} must be refused`);
    assert.equal(res.action, 'skipped');
  }

  // (c) Bare repo directory itself is skipped by ensureMemoryInitialized and refused by bootstrapRepo
  const bareDir = join(base, 'bare.git');
  await git(base, ['init', '--bare', bareDir]);
  const bareInit = await ensureMemoryInitialized(bareDir, { env });
  assert.equal(bareInit.ok, true);
  assert.equal(bareInit.action, 'skipped');
  assert.match(bareInit.reason, /bare/i);
  const bareBoot = await bootstrapRepo(bareDir, { name: 'bare', env });
  assert.equal(bareBoot.ok, false);
  assert.equal(bareBoot.diagnostics[0].code, 'bootstrap.bare_repo');

  // (d) mnema_boot & runHook('session-start') on legacy .mnema/ work when MNEMA_STORE_DIR=.aw/memory
  const legacyRepo = join(base, 'legacy-boot');
  await mkdir(legacyRepo, { recursive: true });
  await git(legacyRepo, ['init', '-b', 'main']);
  await execFile(process.execPath, [cliPath, 'init', '--root', legacyRepo], { env });
  await execFile(process.execPath, [cliPath, 'stage', '--root', legacyRepo, 'legacy stage active'], { env });
  const awEnv = { ...env, MNEMA_STORE_DIR: '.aw/memory' };

  const legacyHook = await runHook('session-start', JSON.stringify({ session_id: 'leg1', cwd: legacyRepo, source: 'startup' }), { cwd: legacyRepo, env: awEnv });
  assert.equal(legacyHook.exitCode, 0);
  assert.match(JSON.parse(legacyHook.stdout).hookSpecificOutput.additionalContext, /legacy stage active/);
  await assert.rejects(stat(join(legacyRepo, '.aw')), { code: 'ENOENT' });

  const legacyMcp = new McpClient(['--root', legacyRepo], { env: awEnv });
  try {
    await legacyMcp.initialize();
    const bootRes = await legacyMcp.call('mnema_boot', {});
    assert.equal(bootRes.isError, undefined);
    assert.match(bootRes.content[0].text, /legacy stage active/);
  } finally {
    await legacyMcp.close();
  }
  await assert.rejects(stat(join(legacyRepo, '.aw')), { code: 'ENOENT' });

  // (e) mnema_status & mnema_boot under MNEMA_HEADLESS_REVIEWER=1 do NOT auto-init
  const uninitGit = join(base, 'headless-uninit');
  await mkdir(uninitGit, { recursive: true });
  await git(uninitGit, ['init', '-b', 'main']);
  const headlessGitClient = new McpClient(['--root', uninitGit], { env: { ...env, MNEMA_HEADLESS_REVIEWER: '1' } });
  try {
    await headlessGitClient.initialize();
    const st = await headlessGitClient.call('mnema_status', {});
    assert.equal(st.isError, undefined);
    assert.equal(st.structuredContent.initialized, false);
    assert.equal(st.structuredContent.auto_initialized, false);

    const bt = await headlessGitClient.call('mnema_boot', {});
    assert.equal(bt.isError, true);
    assert.equal(bt.structuredContent.diagnostics[0].code, 'ledger.missing');
  } finally {
    await headlessGitClient.close();
  }
  await assert.rejects(stat(join(uninitGit, '.mnema')), { code: 'ENOENT' });

  // (f) projectStatus on $HOME/.config/nvim with $HOME/.git reports status: 'excluded', excluded: true
  const nvimDir = join(fakeHome, '.config', 'nvim');
  await mkdir(nvimDir, { recursive: true });
  await git(fakeHome, ['init', '-b', 'main']);
  const homeStatus = await projectStatus(nvimDir, { env });
  assert.equal(homeStatus.ok, true);
  assert.equal(homeStatus.status, 'excluded');
  assert.equal(homeStatus.excluded, true);
  await assert.rejects(stat(join(fakeHome, '.mnema', 'events.jsonl')), { code: 'ENOENT' });

  // (g) mnema_bootstrap_repo with path: '..cache' (allowed child) & nested git subdir (refused)
  const parentWorkspace = join(base, 'ws-root');
  const dotDotCache = join(parentWorkspace, '..cache');
  await mkdir(dotDotCache, { recursive: true });
  const wsClient = new McpClient(['--root', parentWorkspace], { env });
  try {
    await wsClient.initialize();
    const childRes = await wsClient.call('mnema_bootstrap_repo', { name: 'dotdot-cache', path: '..cache' });
    assert.equal(childRes.isError, undefined);
    assert.equal(childRes.structuredContent.action, 'bootstrapped');
    assert.ok((await stat(join(dotDotCache, '.git'))).isDirectory());
  } finally {
    await wsClient.close();
  }

  const nestedSubdir = join(parentWorkspace, 'existing-repo', 'packages', 'sub');
  await mkdir(nestedSubdir, { recursive: true });
  await git(join(parentWorkspace, 'existing-repo'), ['init', '-b', 'main']);
  const subClient = new McpClient(['--root', nestedSubdir], { env });
  try {
    await subClient.initialize();
    const subRes = await subClient.call('mnema_bootstrap_repo', { name: 'sub' });
    assert.equal(subRes.isError, true);
    assert.equal(subRes.structuredContent.diagnostics[0].code, 'bootstrap.git_subdir');
  } finally {
    await subClient.close();
  }

  // /var/tmp exclusion and non-git-choices declined: true shape
  assert.equal(isExcludedAutoInitPath('/var/tmp/some-dir', { env: { HOME: '/Users/nobody' } }), true);
  const nonGitDir = join(base, 'choices-shape');
  await mkdir(nonGitDir, { recursive: true });
  await bootstrapRepo(nonGitDir, { decline: true, env });
  const rawChoices = JSON.parse(await readFile(nonGitChoicesPath(machineContext({ env })), 'utf8'));
  assert.equal(rawChoices.choices[await realpath(nonGitDir)].declined, true);
});

test('re-review regressions: symlinked .git refusal, legacy .mnema in /tmp across pre-tool-use/MCP under MNEMA_STORE_DIR=.aw/memory, and bare projectStatus', async () => {
  const base = await makeTempDir();
  const fakeHome = join(base, 'home');
  await mkdir(fakeHome, { recursive: true });
  const env = {
    ...process.env,
    HOME: fakeHome,
    MNEMA_HOME: fakeHome,
    MNEMA_DISCOVERY: 'off',
  };

  // (a) Symlinked .git is refused and leaves victim/.git untouched
  const victim = join(base, 'sym-victim');
  await mkdir(victim, { recursive: true });
  await git(victim, ['init', '-b', 'main']);
  const victimConfigBefore = await readFile(join(victim, '.git', 'config'), 'utf8');
  const attacker = join(base, 'sym-attacker');
  await mkdir(attacker, { recursive: true });
  await symlink(join(victim, '.git'), join(attacker, '.git'));
  const symGitRes = await ensureMemoryInitialized(attacker, { env, untrusted: true, allowTmp: true });
  assert.equal(symGitRes.ok, false);
  assert.equal(symGitRes.action, 'skipped');
  assert.match(symGitRes.reason, /symlinked \.git/);
  await assert.rejects(stat(join(victim, '.mnema')), { code: 'ENOENT' });
  await assert.rejects(stat(join(victim, '.git', 'mnema-bin')), { code: 'ENOENT' });
  assert.equal(await readFile(join(victim, '.git', 'config'), 'utf8'), victimConfigBefore);

  // (b) Existing .mnema/ repo in /tmp (even without ALLOW_TMP) works across pre-tool-use, mnema_search, and mnema_boot under MNEMA_STORE_DIR=.aw/memory
  const legacyTmpRepo = join(base, 'legacy-tmp-repo');
  await mkdir(legacyTmpRepo, { recursive: true });
  await git(legacyTmpRepo, ['init', '-b', 'main']);
  await execFile(process.execPath, [cliPath, 'init', '--root', legacyTmpRepo], { env });
  const rec = {
    schema_version: 'project-memory.event.v1',
    id: 'mem_legacy_trap_01',
    type: 'trap',
    scope: 'project',
    subject: 'legacy trap subject',
    statement: 'Running scripts/legacy-danger.mjs overwrites the fixture cache.',
    status: 'accepted',
    valid_from: '2026-10-01T00:00:00Z',
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: 'README.md', quote: 'legacy trap', observed_at: '2026-10-01T00:00:00Z' }],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: '2026-10-01T00:00:00Z' },
    tags: [],
    created_by: 'human',
    created_at: '2026-10-01T00:00:00Z',
  };
  await writeFile(join(legacyTmpRepo, '.mnema', 'events.jsonl'), `${JSON.stringify(rec)}\n`, 'utf8');
  const awNoTmpEnv = { ...env, MNEMA_STORE_DIR: '.aw/memory' };

  const ptu = await runHook('pre-tool-use', JSON.stringify({
    session_id: 's-leg-ptu',
    cwd: legacyTmpRepo,
    tool_name: 'Bash',
    tool_input: { command: 'node scripts/legacy-danger.mjs --force' },
  }), { cwd: legacyTmpRepo, env: awNoTmpEnv });
  assert.equal(ptu.exitCode, 0);
  assert.match(ptu.stdout, /mem_legacy_trap_01/);
  await assert.rejects(stat(join(legacyTmpRepo, '.aw')), { code: 'ENOENT' });

  const searchRes = await callMemoryTool(legacyTmpRepo, findTool('mnema_search'), { query: 'legacy-danger' }, { env: awNoTmpEnv });
  assert.equal(searchRes.isError, undefined);
  assert.equal(searchRes.structuredContent.records[0].id, 'mem_legacy_trap_01');

  const bootRes = await callMemoryTool(legacyTmpRepo, findTool('mnema_boot'), {}, { env: awNoTmpEnv });
  assert.equal(bootRes.isError, undefined);
  assert.match(bootRes.content[0].text, /mem_legacy_trap_01/);
  await assert.rejects(stat(join(legacyTmpRepo, '.aw')), { code: 'ENOENT' });

  // (c) projectStatus(bareDir) returns status: 'bare' and git_root: null
  const bareDir = join(base, 'status-bare.git');
  await git(base, ['init', '--bare', bareDir]);
  const bareStatus = await projectStatus(bareDir, { env: { ...env, MNEMA_AUTO_INIT_ALLOW_TMP: '1' } });
  assert.equal(bareStatus.ok, true);
  assert.equal(bareStatus.status, 'bare');
  assert.equal(bareStatus.git_root, null);
});


