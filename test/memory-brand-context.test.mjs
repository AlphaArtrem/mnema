import { execFile as execFileCallback } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { hasExplicitCli, resolveBrand, resolveBrandForEnv, resolveStoreLayout, resolveUserHome } from '../lib/memory/layout.mjs';
import {
  DISCOVERY_ENV,
  USER_CONFIG_DIR,
  discoveryEnabled,
  keyPlan,
  machineContext,
  resolveEndpoint,
  userConfigPath,
  userProviderOverride,
} from '../lib/memory/ai-config.mjs';
import { KEYCHAIN_SERVICE, clearKeychainCache, readKeychainSecret, writeKeychainSecret } from '../lib/memory/keychain.mjs';
import { applyCopilotInstructions, applyMcp, genericMcpSnippet } from '../lib/memory/mcp-install.mjs';
import { detectEnvironment } from '../lib/memory/setup-detect.mjs';
import {
  DEFAULT_MEMORY_BIN,
  PIN_FILENAME,
  SESSION_START_USER_GATE,
  USER_GATE,
  binShellWord,
  ensureShim,
  ensureTeamFiles,
  isAwHookCommand,
  isMnemaHookCommand,
  opencodeUserConfigDir,
  renderGitHook,
  renderOpenCodePluginIndex,
  renderOpenCodePluginPackageJson,
} from '../lib/memory/hook-install.mjs';
import { GITHUB_WORKFLOW_PATH, installCiWorkflow, renderUpkeepScript } from '../lib/memory/schedule.mjs';

const execFile = promisify(execFileCallback);

test('resolveBrand and resolveStoreLayout return standalone mnema defaults when AW env vars are unset', () => {
  const brand = resolveBrand({});
  assert.equal(brand.cli, 'mnema');
  assert.equal(brand.isAw, false);
  assert.equal(brand.binEnvVar, 'MNEMA_BIN');
  assert.equal(brand.userConfigDir, '.mnema');
  assert.equal(brand.backupSuffix, '.mnema-backup');
  assert.equal(brand.hookBackupSuffix, '.mnema-backup');
  assert.equal(brand.keychainService, 'mnema');
  assert.equal(brand.mcpServerKey, 'mnema');
  assert.equal(brand.mergeDriver, 'mnema-ledger');
  assert.equal(brand.pinFilename, 'mnema-bin');
  assert.equal(brand.shimPath, '.mnema/bin/mnema');
  assert.equal(brand.githubWorkflowPath, '.github/workflows/mnema-upkeep.yml');

  assert.equal(USER_CONFIG_DIR, '.mnema');
  assert.equal(DISCOVERY_ENV, 'MNEMA_DISCOVERY');
  assert.equal(KEYCHAIN_SERVICE, 'mnema');
  assert.equal(PIN_FILENAME, 'mnema-bin');
  assert.equal(GITHUB_WORKFLOW_PATH, '.github/workflows/mnema-upkeep.yml');

  const layout = resolveStoreLayout('/repo', {});
  assert.equal(layout.shimPath, '.mnema/bin/mnema');
  assert.deepEqual(layout.binDirSegments, ['.mnema', 'bin']);
  assert.equal(layout.gitattributesLine, '.mnema/*.jsonl merge=mnema-ledger');

  const awBrand = resolveBrand({
    MNEMA_CLI_NAME: 'aw-memory',
    MNEMA_DEFAULT_BIN: '/opt/aw/scripts/aw-memory.mjs',
    MNEMA_DEFAULT_MCP_BIN: '/opt/aw/scripts/aw-memory-mcp.mjs',
  });
  assert.equal(awBrand.cli, 'aw-memory');
  assert.equal(awBrand.isAw, true);
  assert.equal(awBrand.binEnvVar, 'AW_MEMORY_BIN');
  assert.equal(awBrand.userConfigDir, '.aw-memory');
  assert.equal(awBrand.backupSuffix, '.aw-memory-backup');
  assert.equal(awBrand.hookBackupSuffix, '.aw-backup');
  assert.equal(awBrand.keychainService, 'aw-memory');
  assert.equal(awBrand.mcpServerKey, 'aw-memory');
  assert.equal(awBrand.mergeDriver, 'aw-ledger');
  assert.equal(awBrand.pinFilename, 'aw-memory-bin');
  assert.equal(awBrand.shimPath, '.aw/bin/aw-memory');
  assert.equal(awBrand.defaultMemoryBin, '/opt/aw/scripts/aw-memory.mjs');
  assert.equal(awBrand.defaultMcpBin, '/opt/aw/scripts/aw-memory-mcp.mjs');

  const awLayout = resolveStoreLayout('/repo', { MNEMA_CLI_NAME: 'aw-memory', MNEMA_STORE_DIR: '.aw/memory' });
  assert.equal(awLayout.shimPath, '.aw/bin/aw-memory');
  assert.deepEqual(awLayout.binDirSegments, ['.aw', 'bin']);
  assert.equal(awLayout.gitattributesLine, '.aw/memory/*.jsonl merge=aw-ledger');
});

test('resolveUserHome and ai-config support MNEMA_HOME, AW_HOME, AW_MEMORY_DISCOVERY, and AW_MEMORY_AI_* fallbacks', () => {
  assert.equal(resolveUserHome({ HOME: '/h', AW_HOME: '/aw', MNEMA_HOME: '/m' }, '/exp'), '/exp');
  assert.equal(resolveUserHome({ HOME: '/h', AW_HOME: '/aw', MNEMA_HOME: '/m' }), '/m');
  assert.equal(resolveUserHome({ HOME: '/h', AW_HOME: '/aw' }), '/aw');
  assert.equal(resolveUserHome({ HOME: '/h' }), '/h');

  const ctx = machineContext({ env: { MNEMA_CLI_NAME: 'aw-memory', HOME: '/h', AW_HOME: '/aw' } });
  assert.equal(ctx.home, '/aw');
  assert.equal(userConfigPath(ctx), '/aw/.aw-memory/config.json');

  assert.equal(discoveryEnabled({ AW_MEMORY_DISCOVERY: 'off' }), false);
  assert.equal(discoveryEnabled({ MNEMA_DISCOVERY: 'on', AW_MEMORY_DISCOVERY: 'off' }), true);

  const emptyUserCfg = { config: { ai: { provider: null, endpoint: null }, embeddings: { provider: null, endpoint: null } } };
  const override = userProviderOverride('ai', emptyUserCfg, { AW_MEMORY_AI_PROVIDER: 'openai' });
  assert.deepEqual(override, { provider: 'openai', source: 'env AW_MEMORY_AI_PROVIDER' });

  const endpoint = resolveEndpoint('ai', {
    userConfig: emptyUserCfg,
    env: { AW_MEMORY_AI_BASE_URL: 'https://api.example.com/v1', AW_MEMORY_AI_MODEL: 'gpt-test' },
  });
  assert.equal(endpoint.source, 'env');
  assert.equal(endpoint.model, 'gpt-test');

  const plan = keyPlan('ai', endpoint, { env: { MNEMA_CLI_NAME: 'aw-memory' } });
  assert.equal(plan[0].name, 'AW_MEMORY_AI_API_KEY');
});

test('keychain, mcp-install, setup-detect, hook-install, and schedule respect AW brand via env', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'mnema-brand-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const root = join(base, 'repo');
  const fakeSec = join(base, 'security');
  const secLog = join(base, 'sec.log');
  await mkdir(home, { recursive: true });
  await mkdir(root, { recursive: true });

  // Fake security tool recording -s service name
  await writeFile(fakeSec, `#!/bin/sh
echo "$*" >> "${secLog}"
if [ "$1" = "-i" ]; then cat >/dev/null; exit 0; fi
if [ "$1" = "find-generic-password" ]; then printf 'sk-test-1234\\n'; exit 0; fi
exit 0
`, 'utf8');
  await chmod(fakeSec, 0o755);

  clearKeychainCache();
  const awEnv = { HOME: home, AW_HOME: home, MNEMA_CLI_NAME: 'aw-memory', MNEMA_DISCOVERY: 'on' };
  const kcCtx = machineContext({ env: awEnv, platform: 'darwin', home, securityBin: fakeSec });
  const written = await writeKeychainSecret('AW_MEMORY_AI_API_KEY', 'sk-test-1234', kcCtx);
  assert.equal(written.ok, true, written.error);
  assert.equal(written.service, 'aw-memory');
  const readBack = await readKeychainSecret('AW_MEMORY_AI_API_KEY', kcCtx);
  assert.equal(readBack, 'sk-test-1234');
  assert.match(await readFile(secLog, 'utf8'), /-s aw-memory -a AW_MEMORY_AI_API_KEY/);

  // MCP install & copilot instructions
  await applyMcp(root, { clients: ['claude-code'], scope: 'project', env: awEnv, home });
  const mcpJson = JSON.parse(await readFile(join(root, '.mcp.json'), 'utf8'));
  assert.ok(mcpJson.mcpServers['aw-memory']);
  assert.equal(mcpJson.mcpServers.mnema, undefined);
  assert.match(genericMcpSnippet({ root, env: awEnv }), /"aw-memory"/);

  await applyCopilotInstructions(root, { env: awEnv });
  const copilotMd = await readFile(join(root, '.github', 'copilot-instructions.md'), 'utf8');
  assert.match(copilotMd, /## Project Memory \(AW Memory\)/);
  assert.match(copilotMd, /aw-memory boot/);

  // setup-detect finds .aw/memory store and aw-memory Cursor MCP
  await mkdir(join(root, '.aw', 'memory'), { recursive: true });
  await writeFile(join(root, '.aw', 'memory', 'events.jsonl'), '', 'utf8');
  await mkdir(join(root, '.cursor'), { recursive: true });
  await writeFile(join(root, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { 'aw-memory': { command: 'node' } } }), 'utf8');
  const detected = await detectEnvironment({ root, env: { ...awEnv, MNEMA_DISCOVERY: 'off', PATH: '' }, home, systemDirs: [], systemAppDirs: [], probeNetwork: false });
  assert.equal(detected.existing.store, true);
  assert.equal(detected.existing.mcp.cursor.project, true);

  // ensureShim & ensureTeamFiles & CI workflow
  await execFile('git', ['init', '-q'], { cwd: root });
  const mnemaOnlyRepo = join(base, 'mnema-only');
  await mkdir(join(mnemaOnlyRepo, '.mnema'), { recursive: true });
  await writeFile(join(mnemaOnlyRepo, '.mnema', 'events.jsonl'), '', 'utf8');
  await execFile('git', ['init', '-q'], { cwd: mnemaOnlyRepo });
  await ensureShim(mnemaOnlyRepo, { bin: DEFAULT_MEMORY_BIN, env: awEnv });
  await assert.rejects(stat(join(mnemaOnlyRepo, '.aw', 'bin', 'aw-memory')), { code: 'ENOENT' });

  const teamChanges = await ensureTeamFiles(root, { env: awEnv });
  assert.ok(teamChanges.some((c) => c.path === '.aw/memory/.gitignore'));
  assert.match(await readFile(join(root, '.gitattributes'), 'utf8'), /\.aw\/memory\/\*\.jsonl merge=aw-ledger/);

  const ci = await installCiWorkflow(root, { env: awEnv });
  assert.equal(ci.changes[0].path, '.github/workflows/aw-memory-upkeep.yml');
  const wf = await readFile(join(root, '.github', 'workflows', 'aw-memory-upkeep.yml'), 'utf8');
  assert.match(wf, /AW_WORKSPACE_REPOSITORY/);
  assert.match(wf, /scripts\/aw-memory\.mjs upkeep/);

  // Hook install & renderUpkeepScript helpers
  assert.equal(binShellWord('/x/bin.mjs', awEnv), '"${AW_MEMORY_BIN:-/x/bin.mjs}"');
  assert.equal(isMnemaHookCommand('node "$AW_MEMORY_BIN" hook stop'), true);
  assert.equal(isAwHookCommand('node "$AW_MEMORY_BIN" hook stop'), true);
  assert.match(renderGitHook('post-commit', '/x/bin.mjs', awEnv), /# aw-memory managed hook/);
  assert.match(renderGitHook('post-commit', '/x/bin.mjs', awEnv), /aw-memory-bin/);
  assert.match(renderUpkeepScript({ home, env: awEnv }), /# aw-memory global nightly upkeep/);
  assert.match(renderOpenCodePluginPackageJson(awEnv), /"aw-memory-opencode-plugin"/);
  assert.match(renderOpenCodePluginIndex({ env: awEnv, user: true }), /AW_OPENCODE_USER_MEMORY_HOOK/);
  assert.equal(opencodeUserConfigDir({ HOME: '/h', AW_HOME: '/aw', XDG_CONFIG_HOME: '/xdg' }), '/aw/.config/opencode');
});

test('module-level constants initialize AW brand when MNEMA_CLI_NAME=aw-memory is set before import', async () => {
  const script = `
    process.env.MNEMA_CLI_NAME = 'aw-memory';
    process.env.MNEMA_DEFAULT_BIN = '/custom/scripts/aw-memory.mjs';
    process.env.MNEMA_DEFAULT_MCP_BIN = '/custom/scripts/aw-memory-mcp.mjs';
    const layout = await import(${JSON.stringify(new URL('../lib/memory/layout.mjs', import.meta.url).href)});
    const ai = await import(${JSON.stringify(new URL('../lib/memory/ai-config.mjs', import.meta.url).href)});
    const kc = await import(${JSON.stringify(new URL('../lib/memory/keychain.mjs', import.meta.url).href)});
    const hooks = await import(${JSON.stringify(new URL('../lib/memory/hook-install.mjs', import.meta.url).href)});
    const sched = await import(${JSON.stringify(new URL('../lib/memory/schedule.mjs', import.meta.url).href)});
    process.stdout.write(JSON.stringify({
      USER_CONFIG_DIR: ai.USER_CONFIG_DIR,
      DISCOVERY_ENV: ai.DISCOVERY_ENV,
      AI_KEY_ENV: ai.AI_KEY_ENV,
      KEYCHAIN_SERVICE: kc.KEYCHAIN_SERVICE,
      DEFAULT_MEMORY_BIN: hooks.DEFAULT_MEMORY_BIN,
      DEFAULT_MCP_BIN: hooks.DEFAULT_MCP_BIN,
      CURSOR_RULE_PATH: hooks.CURSOR_RULE_PATH,
      ANTIGRAVITY_HOOK_BUNDLE: hooks.ANTIGRAVITY_HOOK_BUNDLE,
      OPENCODE_HOOKS_PATH: hooks.OPENCODE_HOOKS_PATH,
      PIN_FILENAME: hooks.PIN_FILENAME,
      LEDGER_MERGE_DRIVER: hooks.LEDGER_MERGE_DRIVER,
      GIT_HOOK_MARKER: hooks.GIT_HOOK_MARKER,
      SHIM_PATH: hooks.SHIM_PATH,
      SESSION_START_USER_GATE: hooks.SESSION_START_USER_GATE,
      USER_GATE: hooks.USER_GATE,
      GITHUB_WORKFLOW_PATH: sched.GITHUB_WORKFLOW_PATH,
      GLOBAL_LABEL: sched.GLOBAL_LABEL,
    }));
  `;
  const { stdout } = await execFile(process.execPath, ['--input-type=module', '-e', script], { cwd: fromRepoRoot() });
  const data = JSON.parse(stdout);
  assert.equal(data.USER_CONFIG_DIR, '.aw-memory');
  assert.equal(data.DISCOVERY_ENV, 'AW_MEMORY_DISCOVERY');
  assert.equal(data.AI_KEY_ENV, 'AW_MEMORY_AI_API_KEY');
  assert.equal(data.KEYCHAIN_SERVICE, 'aw-memory');
  assert.equal(data.DEFAULT_MEMORY_BIN, '/custom/scripts/aw-memory.mjs');
  assert.equal(data.DEFAULT_MCP_BIN, '/custom/scripts/aw-memory-mcp.mjs');
  assert.equal(data.CURSOR_RULE_PATH, '.cursor/rules/aw-memory.mdc');
  assert.equal(data.ANTIGRAVITY_HOOK_BUNDLE, 'aw-memory');
  assert.equal(data.OPENCODE_HOOKS_PATH, '.opencode/plugins/aw-memory');
  assert.equal(data.PIN_FILENAME, 'aw-memory-bin');
  assert.equal(data.LEDGER_MERGE_DRIVER, 'aw-ledger');
  assert.equal(data.GIT_HOOK_MARKER, '# aw-memory managed hook');
  assert.equal(data.SHIM_PATH, '.aw/bin/aw-memory');
  assert.match(data.SESSION_START_USER_GATE, /AW_MEMORY_AUTO_INIT_ALLOW_TMP/);
  assert.doesNotMatch(data.SESSION_START_USER_GATE, /__mnema_no_home__|MNEMA_AUTO_INIT_ALLOW_TMP/);
  assert.match(data.USER_GATE, /\$d\/\.aw\/memory.*\$d\/\.mnema/);
  assert.equal(data.GITHUB_WORKFLOW_PATH, '.github/workflows/aw-memory-upkeep.yml');
  assert.equal(data.GLOBAL_LABEL, 'com.aw-memory.upkeep');
});

test('resolveBrandForEnv preserves module-load AW brand when callers pass stripped env without MNEMA_CLI_NAME', async (t) => {
  const awFallback = resolveBrand({ MNEMA_CLI_NAME: 'aw-memory' });
  assert.equal(hasExplicitCli({}), false);
  assert.equal(hasExplicitCli({ HOME: '/tmp/h' }), false);
  assert.equal(hasExplicitCli({ MNEMA_CLI_NAME: 'aw-memory' }), true);
  assert.equal(hasExplicitCli({ AW_MEMORY_CLI_NAME: 'aw-memory' }), true);
  assert.equal(resolveBrandForEnv({ HOME: '/tmp/h' }, awFallback).cli, 'aw-memory');
  assert.equal(resolveBrandForEnv(undefined, awFallback).cli, 'aw-memory');
  assert.equal(resolveBrandForEnv({ MNEMA_CLI_NAME: 'mnema' }, awFallback).cli, 'mnema');

  const base = await mkdtemp(join(tmpdir(), 'mnema-brand-env-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const root = join(base, 'repo');
  await mkdir(home, { recursive: true });
  await mkdir(join(root, '.aw', 'memory'), { recursive: true });
  await writeFile(join(root, '.aw', 'memory', 'events.jsonl'), '', 'utf8');
  await execFile('git', ['init', '-q'], { cwd: root });

  const script = `
    process.env.MNEMA_CLI_NAME = 'aw-memory';
    const { machineContext, userConfigPath } = await import(${JSON.stringify(new URL('../lib/memory/ai-config.mjs', import.meta.url).href)});
    const { applyMcp } = await import(${JSON.stringify(new URL('../lib/memory/mcp-install.mjs', import.meta.url).href)});
    const { detectEnvironment } = await import(${JSON.stringify(new URL('../lib/memory/setup-detect.mjs', import.meta.url).href)});
    const { applyHooks, applyCursorExtras } = await import(${JSON.stringify(new URL('../lib/memory/hook-install.mjs', import.meta.url).href)});
    const { renderUpkeepScript } = await import(${JSON.stringify(new URL('../lib/memory/schedule.mjs', import.meta.url).href)});

    const clean = { HOME: ${JSON.stringify(home)}, MNEMA_DISCOVERY: 'off', PATH: '' };
    const ctx = machineContext({ env: clean });
    const cfgPath = userConfigPath(ctx);
    const mcpRes = await applyMcp(${JSON.stringify(root)}, { clients: ['claude-code'], scope: 'project', env: clean, home: ${JSON.stringify(home)} });
    const hookRes = await applyHooks(${JSON.stringify(root)}, { action: 'install', targets: ['claude'], env: clean, userSettings: ${JSON.stringify(join(base, 'none.json'))} });
    const cursorRes = await applyCursorExtras(${JSON.stringify(root)}, { action: 'install', env: clean });
    const detected = await detectEnvironment({ root: ${JSON.stringify(root)}, env: clean, home: ${JSON.stringify(home)}, systemDirs: [], systemAppDirs: [], probeNetwork: false });
    const upkeep = renderUpkeepScript({ home: ${JSON.stringify(home)}, env: clean });
    process.stdout.write(JSON.stringify({ cfgPath, mcpRes, hookRes, cursorRes, detected, upkeep }));
  `;
  const { stdout } = await execFile(process.execPath, ['--input-type=module', '-e', script], { cwd: fromRepoRoot() });
  const out = JSON.parse(stdout);
  assert.equal(out.cfgPath, join(home, '.aw-memory', 'config.json'));
  const mcpJson = JSON.parse(await readFile(join(root, '.mcp.json'), 'utf8'));
  assert.ok(mcpJson.mcpServers['aw-memory']);
  assert.equal(mcpJson.mcpServers.mnema, undefined);
  assert.equal(out.hookRes.shim.path, '.aw/bin/aw-memory');
  await stat(join(root, '.aw', 'bin', 'aw-memory'));
  assert.match(await readFile(join(root, '.gitattributes'), 'utf8'), /\.aw\/memory\/\*\.jsonl merge=aw-ledger/);
  const cursorMcp = JSON.parse(await readFile(join(root, '.cursor', 'mcp.json'), 'utf8'));
  assert.ok(cursorMcp.mcpServers['aw-memory']);
  assert.equal(out.detected.existing.store, true);
  assert.equal(out.detected.existing.mcp.cursor.project, true);
  assert.match(out.upkeep, /# aw-memory global nightly upkeep/);
});
