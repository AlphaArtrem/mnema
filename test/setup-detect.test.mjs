import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { APP_IDS, detectEnvironment } from '../lib/memory/setup-detect.mjs';
import { applyUserHooks } from '../lib/memory/hook-install.mjs';
import { applyMcp } from '../lib/memory/mcp-install.mjs';

async function sandbox(t) {
  const base = await mkdtemp(join(tmpdir(), 'mnema-detect-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const dirs = { base, root: join(base, 'project'), home: join(base, 'home'), bin: join(base, 'bin'), apps: join(base, 'Applications') };
  for (const dir of Object.values(dirs)) await mkdir(dir, { recursive: true });
  return dirs;
}

async function fakeBinary(dir, name) {
  const path = join(dir, name);
  await writeFile(path, '#!/bin/sh\nexit 0\n');
  await chmod(path, 0o755);
  return path;
}

const jsonResponse = (body) => async () => ({ ok: true, status: 200, json: async () => body });
const base = (s, extra = {}) => ({
  root: s.root, home: s.home, platform: 'darwin', env: { HOME: s.home, PATH: s.bin }, systemDirs: [], systemAppDirs: [s.apps],
  probeNetwork: false, ...extra,
});

test('APP_IDS lists every supported client', () => {
  assert.deepEqual(APP_IDS, ['claude-code', 'claude-desktop', 'codex', 'chatgpt-desktop', 'antigravity', 'cursor', 'copilot', 'vscode', 'opencode']);
  assert.equal(APP_IDS.includes('gemini-cli'), false);
  assert.equal(APP_IDS.includes('antigravity'), true);
  assert.equal(APP_IDS.includes('copilot'), true);
  assert.equal(APP_IDS.includes('opencode'), true);
});

test('nothing installed: every app is undetected and nothing throws', async (t) => {
  const s = await sandbox(t);
  const result = await detectEnvironment(base(s));
  assert.equal(result.platform, 'darwin');
  assert.deepEqual(Object.keys(result.apps), APP_IDS);
  for (const app of Object.values(result.apps)) {
    assert.equal(app.detected, false);
    assert.deepEqual(app.cli, { found: false, path: null });
    assert.deepEqual(app.desktop, { found: false, path: null });
    assert.equal(typeof app.label, 'string');
  }
  assert.equal(result.existing.store, false);
});

test('CLIs on an injected PATH and fake .app bundles are detected', { skip: process.platform === 'win32' && 'needs POSIX exec bits and a ":" PATH' }, async (t) => {
  const s = await sandbox(t);
  const claude = await fakeBinary(s.bin, 'claude');
  await fakeBinary(s.bin, 'gemini');
  await fakeBinary(s.bin, 'code');
  await mkdir(join(s.apps, 'Claude.app'));
  await mkdir(join(s.apps, 'Cursor.app'));
  await mkdir(join(s.home, 'Applications', 'Visual Studio Code.app'), { recursive: true });
  await mkdir(join(s.apps, 'ChatGPT.app'));
  const { apps, aiClis } = await detectEnvironment(base(s));
  assert.deepEqual(apps['claude-code'].cli, { found: true, path: claude });
  assert.equal(apps['claude-code'].detected, true);
  assert.equal('gemini-cli' in apps, false);
  assert.equal(apps['claude-desktop'].desktop.path, join(s.apps, 'Claude.app'));
  assert.equal(apps.cursor.desktop.found, true);
  assert.equal(apps.cursor.cli.found, false);
  assert.equal(apps.vscode.cli.found && apps.vscode.desktop.found, true);
  assert.equal(apps.copilot.detected, false);
  assert.equal(apps['chatgpt-desktop'].detected, true);
  assert.equal(apps.codex.detected, false);
  assert.equal(apps.antigravity.detected, false);
  assert.equal(aiClis.claude.found, true);
  assert.equal(aiClis.codex.found, false);
  assert.equal(typeof aiClis.agy.found, 'boolean');
});

test('antigravity agy CLI on PATH is detected as both app CLI and aiCli', { skip: process.platform === 'win32' && 'needs POSIX exec bits and a ":" PATH' }, async (t) => {
  const s = await sandbox(t);
  const agy = await fakeBinary(s.bin, 'agy');
  const { apps, aiClis } = await detectEnvironment(base(s));
  assert.deepEqual(apps.antigravity.cli, { found: true, path: agy });
  assert.equal(apps.antigravity.detected, true);
  assert.deepEqual(aiClis.agy, { found: true, path: agy, source: 'path' });
});

test('an app CLI that only the reviewer search finds counts as installed', { skip: process.platform === 'win32' && 'needs POSIX exec bits and a ":" PATH' }, async (t) => {
  const s = await sandbox(t);
  const elsewhere = join(s.home, 'tools');
  await mkdir(elsewhere, { recursive: true });
  const agy = await fakeBinary(elsewhere, 'agy');
  const local = join(s.home, '.claude', 'local');
  await mkdir(local, { recursive: true });
  const claude = await fakeBinary(local, 'claude');
  const options = base(s);
  const { apps } = await detectEnvironment({ ...options, env: { ...options.env, MNEMA_AGY_BIN: agy } });
  assert.deepEqual(apps.antigravity.cli, { found: true, path: agy });
  assert.deepEqual(apps['claude-code'].cli, { found: true, path: claude });
});

test('an app CLI on PATH stays installed when its reviewer is switched off', { skip: process.platform === 'win32' && 'needs POSIX exec bits and a ":" PATH' }, async (t) => {
  const s = await sandbox(t);
  const claude = await fakeBinary(s.bin, 'claude');
  const options = base(s);
  const { apps, aiClis } = await detectEnvironment({ ...options, env: { ...options.env, MNEMA_CLAUDE_BIN: 'none' } });
  assert.equal(aiClis.claude.found, false);
  assert.deepEqual(apps['claude-code'].cli, { found: true, path: claude });
});

test('GitHub Copilot CLI binary on PATH is detected under apps.copilot', { skip: process.platform === 'win32' && 'needs POSIX exec bits and a ":" PATH' }, async (t) => {
  const s = await sandbox(t);
  const copilot = await fakeBinary(s.bin, 'copilot');
  const { apps } = await detectEnvironment(base(s));
  assert.equal(apps.copilot.label, 'GitHub Copilot CLI');
  assert.deepEqual(apps.copilot.cli, { found: true, path: copilot });
  assert.deepEqual(apps.copilot.desktop, { found: false, path: null });
  assert.equal(apps.copilot.detected, true);
});

test('OpenCode CLI binary on PATH and OpenCode.app are detected under apps.opencode', { skip: process.platform === 'win32' && 'needs POSIX exec bits and a ":" PATH' }, async (t) => {
  const s = await sandbox(t);
  const opencode = await fakeBinary(s.bin, 'opencode');
  await mkdir(join(s.apps, 'OpenCode.app'));
  const { apps } = await detectEnvironment(base(s));
  assert.equal(apps.opencode.label, 'OpenCode');
  assert.deepEqual(apps.opencode.cli, { found: true, path: opencode });
  assert.deepEqual(apps.opencode.desktop, { found: true, path: join(s.apps, 'OpenCode.app') });
  assert.equal(apps.opencode.detected, true);
});

test('Cursor is detected under its newer macOS app name, Grok Build.app', async (t) => {
  const s = await sandbox(t);
  await mkdir(join(s.apps, 'Grok Build.app'));
  const { apps } = await detectEnvironment(base(s));
  assert.equal(apps.cursor.desktop.found, true);
  assert.equal(apps.cursor.desktop.path, join(s.apps, 'Grok Build.app'));
  assert.equal(apps.cursor.detected, true);
});

test('Cursor CLI is detected via cursor-agent and grok-build fallback names', { skip: process.platform === 'win32' && 'needs POSIX exec bits and a ":" PATH' }, async (t) => {
  const s1 = await sandbox(t);
  const cursorAgent = await fakeBinary(s1.bin, 'cursor-agent');
  const res1 = await detectEnvironment(base(s1));
  assert.deepEqual(res1.apps.cursor.cli, { found: true, path: cursorAgent });
  assert.equal(res1.apps.cursor.detected, true);

  const s2 = await sandbox(t);
  const grokBuild = await fakeBinary(s2.bin, 'grok-build');
  const res2 = await detectEnvironment(base(s2));
  assert.deepEqual(res2.apps.cursor.cli, { found: true, path: grokBuild });
  assert.equal(res2.apps.cursor.detected, true);

  // When both cursor and grok-build exist, cursor is preferred first.
  const cursorBin = await fakeBinary(s2.bin, 'cursor');
  const res3 = await detectEnvironment(base(s2));
  assert.deepEqual(res3.apps.cursor.cli, { found: true, path: cursorBin });
});

test('Codex.app and Antigravity.app count as desktop installs', async (t) => {
  const s = await sandbox(t);
  await mkdir(join(s.apps, 'Codex.app'));
  await mkdir(join(s.apps, 'Antigravity.app'));
  const { apps } = await detectEnvironment(base(s));
  assert.equal(apps.codex.desktop.found, true);
  assert.equal(apps.antigravity.desktop.found, true);
});

test('Windows app locations come from LOCALAPPDATA and ProgramFiles', async (t) => {
  const s = await sandbox(t);
  const local = join(s.base, 'Local');
  const programFiles = join(s.base, 'PF');
  await mkdir(join(local, 'Programs', 'cursor'), { recursive: true });
  await mkdir(join(programFiles, 'Claude'), { recursive: true });
  const env = { PATH: '', LOCALAPPDATA: local, ProgramFiles: programFiles };
  const { apps } = await detectEnvironment({ ...base(s), platform: 'win32', env, systemAppDirs: [] });
  assert.equal(apps.cursor.desktop.found, true);
  assert.equal(apps['claude-desktop'].desktop.found, true);
  assert.equal(apps.vscode.detected, false);
});

test('Linux desktop files are found best-effort', async (t) => {
  const s = await sandbox(t);
  await writeFile(join(s.apps, 'cursor.desktop'), '[Desktop Entry]\n');
  const { apps } = await detectEnvironment({ ...base(s), platform: 'linux' });
  assert.equal(apps.cursor.desktop.found, true);
});

test('local model servers: reachable with models, unreachable, timeout', async (t) => {
  const s = await sandbox(t);
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(String(url));
    if (String(url).includes(':1234')) return { ok: true, json: async () => ({ data: [{ id: 'qwen' }, { id: 'nomic' }] }) };
    throw new Error('connection refused');
  };
  let result = await detectEnvironment({ ...base(s), probeNetwork: true, fetchImpl });
  assert.deepEqual(result.localModels.lmstudio, { reachable: true, base_url: 'http://127.0.0.1:1234/v1', models: ['qwen', 'nomic'] });
  assert.equal(result.localModels.ollama.reachable, false);
  assert.deepEqual(result.localModels.ollama.models, []);
  assert.ok(urls.includes('http://127.0.0.1:1234/v1/models'));
  assert.ok(urls.includes('http://127.0.0.1:11434/api/tags'));

  const hang = () => new Promise(() => {});
  const started = Date.now();
  result = await detectEnvironment({ ...base(s), probeNetwork: true, fetchImpl: hang, timeoutMs: 30 });
  assert.ok(Date.now() - started < 2000);
  assert.equal(result.localModels.lmstudio.reachable, false);
  assert.equal(result.localModels.ollama.reachable, false);
});

test('OLLAMA_HOST is honored and models are listed', async (t) => {
  const s = await sandbox(t);
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(String(url));
    return { ok: true, json: async () => ({ models: [{ name: 'llama3:8b' }] }) };
  };
  const env = { HOME: s.home, PATH: s.bin, OLLAMA_HOST: 'gpu-box:9999' };
  const { localModels } = await detectEnvironment({ ...base(s), env, probeNetwork: true, fetchImpl });
  assert.ok(seen.includes('http://gpu-box:9999/api/tags'));
  assert.deepEqual(localModels.ollama.models, ['llama3:8b']);
  assert.equal(localModels.ollama.base_url, 'http://gpu-box:9999');
});

test('probes are skipped with probeNetwork=false or MNEMA_DISCOVERY=off', async (t) => {
  const s = await sandbox(t);
  const fetchImpl = async () => { throw new Error('must not be called'); };
  for (const extra of [{ probeNetwork: false }, { probeNetwork: true, env: { HOME: s.home, PATH: s.bin, MNEMA_DISCOVERY: 'off' } }]) {
    const { localModels } = await detectEnvironment({ ...base(s), ...extra, fetchImpl });
    assert.equal(localModels.lmstudio.reachable, false);
    assert.equal(localModels.ollama.reachable, false);
  }
});

test('apiKeys reports names only, never values', async (t) => {
  const s = await sandbox(t);
  const env = { HOME: s.home, PATH: s.bin, OPENAI_API_KEY: 'sk-secret-value', ANTHROPIC_API_KEY: '   ' };
  const result = await detectEnvironment({ ...base(s), env });
  assert.equal(result.apiKeys.OPENAI_API_KEY, true);
  assert.equal(result.apiKeys.ANTHROPIC_API_KEY, false);
  assert.equal(result.apiKeys.VOYAGE_API_KEY, false);
  assert.ok('GEMINI_API_KEY' in result.apiKeys);
  assert.ok(Object.values(result.apiKeys).every((value) => typeof value === 'boolean'));
  assert.equal(JSON.stringify(result).includes('sk-secret-value'), false);
});

test('existing reports the store, hooks summary, and installed MCP entries', async (t) => {
  const s = await sandbox(t);
  await mkdir(join(s.root, '.mnema'), { recursive: true });
  await writeFile(join(s.root, '.mnema', 'events.jsonl'), '');
  await applyMcp(s.root, { action: 'install', clients: ['claude-code'], scope: 'project', env: { HOME: s.home }, platform: 'darwin', home: s.home });
  const { existing } = await detectEnvironment(base(s));
  assert.equal(existing.store, true);
  assert.equal(existing.mcp['claude-code'].project, true);
  assert.equal(existing.mcp['claude-code'].user, false);
  assert.equal(existing.mcp.codex.project, false);
  assert.ok(existing.hooks === null || Array.isArray(existing.hooks.targets));
});

test('OLLAMA_HOST goes through the shared parser (wildcard host, missing port)', async (t) => {
  const s = await sandbox(t);
  const seen = [];
  const fetchImpl = async (url) => { seen.push(String(url)); return { ok: true, json: async () => ({ models: [{ name: 'm' }] }) }; };
  const { localModels } = await detectEnvironment({ root: s.root, env: { HOME: s.home, PATH: s.bin, OLLAMA_HOST: '0.0.0.0' }, platform: 'linux', home: s.home, fetchImpl, systemDirs: [], systemAppDirs: [] });
  assert.equal(localModels.ollama.base_url, 'http://127.0.0.1:11434');
  assert.ok(seen.includes('http://127.0.0.1:11434/api/tags'));
});

test('existing detects user-level hooks with and without root while keeping installed project-scoped', async (t) => {
  const s = await sandbox(t);
  const env = { HOME: s.home, PATH: s.bin };
  await applyUserHooks({ target: 'claude', env, home: s.home });
  await applyUserHooks({ target: 'codex', env, home: s.home });

  const withRoot = await detectEnvironment(base(s, { env }));
  const claudeWithRoot = withRoot.existing.hooks.targets.find((item) => item.target === 'claude');
  const codexWithRoot = withRoot.existing.hooks.targets.find((item) => item.target === 'codex');
  assert.equal(claudeWithRoot.installed, false);
  assert.equal(claudeWithRoot.user_installed, true);
  assert.equal(claudeWithRoot.scope, 'user');
  assert.equal(codexWithRoot.installed, false);
  assert.equal(codexWithRoot.user_installed, true);
  assert.equal(codexWithRoot.scope, 'user');

  const withoutRoot = await detectEnvironment({ home: s.home, env, platform: 'darwin', probeNetwork: false, systemDirs: [], systemAppDirs: [s.apps] });
  assert.ok(withoutRoot.existing.hooks, 'hooks are probed even when root is omitted');
  assert.equal(withoutRoot.existing.hooks.targets.find((item) => item.target === 'claude').user_installed, true);
  assert.equal(withoutRoot.existing.hooks.targets.find((item) => item.target === 'claude').installed, false);
});
