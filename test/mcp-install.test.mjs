import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix, resolve, win32 } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ALL_MCP_CLIENTS, MCP_CLIENTS, OPT_IN_MCP_CLIENTS, applyCopilotInstructions, applyMcp, genericMcpSnippet, isRecordedMcpFile, mcpClientsRecordPath, mcpConfigPath, parseMcpClientList, readMcpClientsRecord } from '../lib/memory/mcp-install.mjs';
import { mcpLaunchCommand, applyCursorExtras, stableNodePath } from '../lib/memory/hook-install.mjs';

// Resolved for the host so expectations hold on POSIX and on Windows.
const DEV_BIN = resolve('/opt/dev/mnema/bin/mnema-mcp.mjs');
const P = resolve('/p');

async function sandbox(t) {
  const base = await mkdtemp(join(tmpdir(), 'mnema-mcp-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project');
  const home = join(base, 'home');
  await mkdir(root, { recursive: true });
  await mkdir(home, { recursive: true });
  return { base, root, home, env: { HOME: home }, platform: 'darwin', mcpBin: DEV_BIN };
}

const exists = (path) => stat(path).then(() => true, () => false);
const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));

test('mcpLaunchCommand covers npx cache, global install, and dev checkout', () => {
  const posixCtx = { platform: 'linux', scope: 'project', env: {} };
  assert.deepEqual(mcpLaunchCommand({ ...posixCtx, mcpBin: '/h/.npm/_npx/abc/node_modules/mnema/bin/mnema-mcp.mjs', root: '/p' }),
    { command: 'npx', args: ['-y', '--package=mnema', 'mnema-mcp', '--root', '/p'] });
  assert.deepEqual(mcpLaunchCommand({ ...posixCtx, mcpBin: '/usr/local/lib/node_modules/mnema/bin/mnema-mcp.mjs', root: '/p' }),
    { command: 'mnema-mcp', args: ['--root', '/p'] });
  assert.deepEqual(mcpLaunchCommand({ ...posixCtx, mcpBin: DEV_BIN, root: '/p' }),
    { command: process.execPath, args: [DEV_BIN, '--root', '/p'] });
  assert.deepEqual(mcpLaunchCommand({ ...posixCtx, mcpBin: DEV_BIN, root: '/p', scope: 'user' }),
    { command: process.execPath, args: [DEV_BIN] });
});

test('dev-checkout entries use a stable node link on PATH when it is this same node', { skip: process.platform === 'win32' && 'needs a POSIX symlink' }, async (t) => {
  const s = await sandbox(t);
  const same = join(s.base, 'same');
  const other = join(s.base, 'other');
  await mkdir(same);
  await mkdir(other);
  await symlink(process.execPath, join(same, 'node'));
  await writeFile(join(other, 'node'), '#!/bin/sh\n', { mode: 0o755 });
  // A different node earlier on PATH is skipped; the link to this node is used.
  const env = { ...s.env, PATH: `${other}:${same}` };
  assert.equal(stableNodePath({ env, platform: 'darwin' }), join(same, 'node'));
  assert.equal(stableNodePath({ env: { PATH: other }, platform: 'darwin' }), process.execPath, 'no matching link: this node');
  const r = await applyMcp(s.root, { ...s, env, clients: ['claude-code'], scope: 'project', action: 'install' });
  assert.equal((await readJson(r.changes[0].path)).mcpServers.mnema.command, join(same, 'node'));
});

test('applyCursorExtras still writes the same MCP entry through the shared helper', async (t) => {
  const s = await sandbox(t);
  await applyCursorExtras(s.root, { mcpBin: DEV_BIN, env: s.env });
  const config = await readJson(join(s.root, '.cursor', 'mcp.json'));
  assert.deepEqual(config.mcpServers.mnema, { command: process.execPath, args: [DEV_BIN, '--root', s.root] });
});

test('mcpConfigPath resolves each client on darwin, win32, and linux', () => {
  const root = '/work/proj';
  const common = { root, scope: 'user' };
  const darwin = { ...common, platform: 'darwin', home: '/Users/a', env: {} };
  const linux = { ...common, platform: 'linux', home: '/home/a', env: {} };
  const win = { ...common, platform: 'win32', home: 'C:\\Users\\a', env: { APPDATA: 'C:\\Users\\a\\AppData\\Roaming' } };
  assert.equal(mcpConfigPath('claude-desktop', darwin).path, posix.join('/Users/a', 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'));
  assert.equal(mcpConfigPath('claude-desktop', linux).path, posix.join('/home/a', '.config', 'Claude', 'claude_desktop_config.json'));
  assert.equal(mcpConfigPath('claude-desktop', win).path, win32.join('C:\\Users\\a\\AppData\\Roaming', 'Claude', 'claude_desktop_config.json'));
  for (const ctx of [darwin, linux]) {
    assert.equal(mcpConfigPath('codex', ctx).path, posix.join(ctx.home, '.codex', 'config.toml'));
    assert.equal(mcpConfigPath('antigravity', ctx).path, posix.join(ctx.home, '.gemini', 'config', 'mcp_config.json'));
  }
  assert.equal(mcpConfigPath('codex', win).path, win32.join('C:\\Users\\a', '.codex', 'config.toml'));
  assert.equal(mcpConfigPath('codex', { ...linux, env: { CODEX_HOME: '/x/codex' } }).path, posix.join('/x/codex', 'config.toml'));
  assert.deepEqual(mcpConfigPath('codex', linux), { path: posix.join('/home/a', '.codex', 'config.toml'), format: 'toml', key: 'mcp_servers' });
  const project = { ...linux, scope: 'project' };
  assert.equal(mcpConfigPath('claude-code', project).path, posix.join(root, '.mcp.json'));
  assert.equal(mcpConfigPath('codex', project).path, posix.join(root, '.codex', 'config.toml'));
  assert.equal(mcpConfigPath('vscode', project).path, posix.join(root, '.vscode', 'mcp.json'));
  const winProject = { ...win, scope: 'project', root: 'C:\\work\\proj' };
  assert.equal(mcpConfigPath('claude-code', winProject).path, 'C:\\work\\proj\\.mcp.json');
  assert.equal(mcpConfigPath('vscode', project).key, 'servers');
  assert.equal(mcpConfigPath('claude-code', linux).path, null);
  // VS Code's user-level mcp.json lives in its profile folder.
  assert.equal(mcpConfigPath('vscode', darwin).path, posix.join('/Users/a', 'Library', 'Application Support', 'Code', 'User', 'mcp.json'));
  assert.equal(mcpConfigPath('vscode', linux).path, posix.join('/home/a', '.config', 'Code', 'User', 'mcp.json'));
  assert.equal(mcpConfigPath('vscode', win).path, win32.join('C:\\Users\\a\\AppData\\Roaming', 'Code', 'User', 'mcp.json'));
  // Desktop apps have one config: project scope still points at the user file.
  assert.equal(mcpConfigPath('claude-desktop', project).path, mcpConfigPath('claude-desktop', linux).path);
  assert.equal(mcpConfigPath('antigravity', project).path, mcpConfigPath('antigravity', linux).path);
  assert.deepEqual(MCP_CLIENTS, ['claude-code', 'claude-desktop', 'codex', 'antigravity', 'vscode']);
  assert.equal(MCP_CLIENTS.includes('gemini-cli'), false);
});

test('gemini-cli is retired and rejected with guidance to use antigravity', async (t) => {
  const s = await sandbox(t);
  assert.throws(
    () => mcpConfigPath('gemini-cli', { root: s.root, scope: 'user', env: s.env, platform: 'darwin', home: s.home }),
    (err) => /gemini-cli/i.test(err.message) && /retired|no longer supported/i.test(err.message) && /antigravity/i.test(err.message),
  );
  await assert.rejects(
    () => applyMcp(s.root, { ...s, clients: ['gemini-cli'], scope: 'project', action: 'install' }),
    (err) => /gemini-cli/i.test(err.message) && /retired|no longer supported/i.test(err.message) && /antigravity/i.test(err.message),
  );
  assert.throws(() => mcpConfigPath('bogus-client', { root: s.root }), /unknown MCP client: bogus-client/);
});

test('JSON clients: install is idempotent, preserves siblings, and uninstall removes only mnema', async (t) => {
  const s = await sandbox(t);
  const file = join(s.root, '.mcp.json');
  await writeFile(file, JSON.stringify({ other: 1, mcpServers: { keep: { command: 'x' } } }));
  const opts = { ...s, clients: ['claude-code'], scope: 'project' };
  let r = await applyMcp(s.root, { ...opts, action: 'install' });
  assert.equal(r.changes[0].result, 'updated');
  let config = await readJson(file);
  assert.equal(config.other, 1);
  assert.deepEqual(config.mcpServers.keep, { command: 'x' });
  assert.deepEqual(config.mcpServers.mnema, { command: process.execPath, args: [DEV_BIN, '--root', s.root] });
  r = await applyMcp(s.root, { ...opts, action: 'install' });
  assert.equal(r.changes[0].result, 'unchanged');
  r = await applyMcp(s.root, { ...opts, action: 'status' });
  assert.equal(r.changes[0].result, 'present');
  r = await applyMcp(s.root, { ...opts, action: 'uninstall' });
  assert.equal(r.changes[0].result, 'removed');
  config = await readJson(file);
  assert.deepEqual(config, { other: 1, mcpServers: { keep: { command: 'x' } } });
  r = await applyMcp(s.root, { ...opts, action: 'uninstall' });
  assert.equal(r.changes[0].result, 'unchanged');
  r = await applyMcp(s.root, { ...opts, action: 'status' });
  assert.equal(r.changes[0].result, 'absent');
});

test('creating a project file then uninstalling leaves no empty file; dry run writes nothing', async (t) => {
  const s = await sandbox(t);
  const opts = { ...s, clients: ['claude-code'], scope: 'project' };
  const dry = await applyMcp(s.root, { ...opts, action: 'install', dryRun: true });
  assert.equal(dry.changes[0].result, 'created');
  assert.equal(await exists(join(s.root, '.mcp.json')), false);
  assert.equal((await applyMcp(s.root, { ...opts, action: 'install' })).changes[0].result, 'created');
  assert.equal((await applyMcp(s.root, { ...opts, action: 'uninstall' })).changes[0].result, 'removed');
  assert.equal(await exists(join(s.root, '.mcp.json')), false);
});

test('invalid JSON is refused and left untouched', async (t) => {
  const s = await sandbox(t);
  const file = join(s.root, '.mcp.json');
  await writeFile(file, '{ nope');
  const r = await applyMcp(s.root, { ...s, clients: ['claude-code'], scope: 'project', action: 'install' });
  assert.equal(r.changes[0].result, 'skipped');
  assert.match(r.changes[0].reason, /invalid JSON/);
  assert.equal(r.warnings.length, 1);
  assert.equal(await readFile(file, 'utf8'), '{ nope');
});

test('an empty config file (as Antigravity creates it) is filled in, not refused', async (t) => {
  const s = await sandbox(t);
  const file = mcpConfigPath('antigravity', { root: s.root, scope: 'project', env: s.env, platform: 'darwin', home: s.home }).path;
  await mkdir(join(file, '..'), { recursive: true });
  await writeFile(file, '');
  const r = await applyMcp(s.root, { ...s, clients: ['antigravity'], scope: 'project', action: 'install' });
  assert.equal(r.changes[0].result, 'updated');
  assert.equal(r.warnings.length, 0);
  assert.deepEqual((await readJson(file)).mcpServers.mnema.args.slice(-2), ['--root', s.root]);
});

test('user-level files get a .mnema-backup before the first change only', async (t) => {
  const s = await sandbox(t);
  const file = mcpConfigPath('claude-desktop', { root: s.root, scope: 'user', env: s.env, platform: 'darwin', home: s.home }).path;
  await mkdir(join(file, '..'), { recursive: true });
  await writeFile(file, '{"preferences":{"a":1}}');
  const opts = { ...s, clients: ['claude-desktop'], scope: 'user', action: 'install' };
  const r = await applyMcp(s.root, opts);
  assert.equal(r.changes[0].result, 'updated');
  assert.equal(await readFile(`${file}.mnema-backup`, 'utf8'), '{"preferences":{"a":1}}');
  await applyMcp(s.root, { ...opts, action: 'uninstall' });
  await applyMcp(s.root, opts);
  assert.equal(await readFile(`${file}.mnema-backup`, 'utf8'), '{"preferences":{"a":1}}');
  assert.deepEqual((await readJson(file)).preferences, { a: 1 });
});

test('desktop clients write the user file with an absolute --root even at project scope', async (t) => {
  const s = await sandbox(t);
  const r = await applyMcp(s.root, { ...s, clients: ['claude-desktop', 'antigravity'], scope: 'project', action: 'install' });
  assert.deepEqual(r.changes.map((c) => c.result), ['created', 'created']);
  assert.match(r.changes[0].reason, /one config/i);
  const desktop = await readJson(r.changes[0].path);
  assert.deepEqual(desktop.mcpServers.mnema.args.slice(-2), ['--root', s.root]);
  assert.ok(r.changes[1].path.startsWith(s.home));
});

test('vscode writes servers with type stdio; user scope follows the open folder and claude-code user scope is skipped with guidance', async (t) => {
  const s = await sandbox(t);
  const r = await applyMcp(s.root, { ...s, clients: ['vscode'], scope: 'project', action: 'install' });
  assert.equal(r.changes[0].result, 'created');
  const config = await readJson(join(s.root, '.vscode', 'mcp.json'));
  assert.equal(config.servers.mnema.type, 'stdio');
  assert.equal(config.servers.mnema.command, process.execPath);
  const user = await applyMcp(s.root, { ...s, clients: ['vscode', 'claude-code'], scope: 'user', action: 'install' });
  assert.deepEqual(user.changes.map((c) => c.result), ['created', 'skipped']);
  const global = await readJson(user.changes[0].path);
  assert.deepEqual(global.servers.mnema.args.slice(-2), ['--root', '${workspaceFolder}']);
  assert.match(user.changes[1].reason, /claude mcp add --scope user mnema --/);
  // A global entry serves whichever project is open: it never pins this one.
  assert.doesNotMatch(user.changes[1].reason, /--root/);
  assert.equal(await exists(join(s.home, '.claude.json')), false);
});

test('a global codex entry has no --root so each project is picked up at run time', async (t) => {
  const s = await sandbox(t);
  const r = await applyMcp(s.root, { ...s, clients: ['codex'], scope: 'user', action: 'install' });
  assert.deepEqual(r.changes.map((c) => c.result), ['created']);
  assert.doesNotMatch(await readFile(r.changes[0].path, 'utf8'), /--root/);
});

test('codex TOML: managed block inserts, replaces, and removes; other content is kept', async (t) => {
  const s = await sandbox(t);
  const file = join(s.root, '.codex', 'config.toml');
  await mkdir(join(s.root, '.codex'), { recursive: true });
  const original = 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "x"\n';
  await writeFile(file, original);
  const opts = { ...s, clients: ['codex'], scope: 'project' };
  let r = await applyMcp(s.root, { ...opts, action: 'install' });
  assert.equal(r.changes[0].result, 'updated');
  let text = await readFile(file, 'utf8');
  assert.ok(text.startsWith(original));
  assert.equal(text.match(/# >>> mnema mcp \(managed by mnema setup\)/g).length, 1);
  assert.match(text, /\[mcp_servers\.mnema\]\ncommand = /);
  assert.match(text, /# <<< mnema mcp/);
  assert.equal((await applyMcp(s.root, { ...opts, action: 'install' })).changes[0].result, 'unchanged');
  assert.equal((await applyMcp(s.root, { ...opts, action: 'status' })).changes[0].result, 'present');
  // A different launch command replaces the block rather than adding a second.
  r = await applyMcp(s.root, { ...opts, action: 'install', mcpBin: '/other/bin/mnema-mcp.mjs' });
  assert.equal(r.changes[0].result, 'updated');
  text = await readFile(file, 'utf8');
  assert.equal(text.match(/\[mcp_servers\.mnema\]/g).length, 1);
  assert.match(text, /other[\\/]+bin[\\/]+mnema-mcp\.mjs/);
  r = await applyMcp(s.root, { ...opts, action: 'uninstall' });
  assert.equal(r.changes[0].result, 'removed');
  assert.equal(await readFile(file, 'utf8'), original);
  assert.equal((await applyMcp(s.root, { ...opts, action: 'status' })).changes[0].result, 'absent');
});

test('codex TOML: an unmanaged [mcp_servers.mnema] table is refused', async (t) => {
  const s = await sandbox(t);
  const file = join(s.root, '.codex', 'config.toml');
  await mkdir(join(s.root, '.codex'), { recursive: true });
  const text = '[mcp_servers.mnema]\ncommand = "mine"\n';
  await writeFile(file, text);
  const r = await applyMcp(s.root, { ...s, clients: ['codex'], scope: 'project', action: 'install' });
  assert.equal(r.changes[0].result, 'skipped');
  assert.equal(r.warnings.length, 1);
  assert.equal(await readFile(file, 'utf8'), text);
  const gone = await applyMcp(s.root, { ...s, clients: ['codex'], scope: 'project', action: 'uninstall' });
  assert.equal(gone.changes[0].result, 'unchanged');
  assert.equal(await readFile(file, 'utf8'), text);
});

test('codex user scope honors CODEX_HOME', async (t) => {
  const s = await sandbox(t);
  const codexHome = join(s.base, 'codex-home');
  const r = await applyMcp(s.root, { ...s, env: { ...s.env, CODEX_HOME: codexHome }, clients: ['codex'], scope: 'user', action: 'install' });
  assert.equal(r.changes[0].path, join(codexHome, 'config.toml'));
  assert.equal(r.changes[0].result, 'created');
});

test('genericMcpSnippet is JSON any stdio client can use', () => {
  const parsed = JSON.parse(genericMcpSnippet({ root: '/p', mcpBin: DEV_BIN }));
  assert.deepEqual(parsed.mcpServers.mnema, { command: stableNodePath(), args: [DEV_BIN, '--root', P] });
});

test('copilot instructions: managed block create, idempotent, preserve, remove', async (t) => {
  const s = await sandbox(t);
  const file = join(s.root, '.github', 'copilot-instructions.md');
  let r = await applyCopilotInstructions(s.root, { action: 'install' });
  assert.equal(r.changes[0].result, 'created');
  assert.match(await readFile(file, 'utf8'), /AGENTS\.md/);
  assert.equal((await applyCopilotInstructions(s.root, { action: 'install' })).changes[0].result, 'unchanged');
  assert.equal((await applyCopilotInstructions(s.root, { action: 'uninstall' })).changes[0].result, 'removed');
  assert.equal(await exists(file), false);
  await mkdir(join(s.root, '.github'), { recursive: true });
  await writeFile(file, '# Team rules\n\nBe kind.\n');
  r = await applyCopilotInstructions(s.root, { action: 'install' });
  assert.equal(r.changes[0].result, 'updated');
  await applyCopilotInstructions(s.root, { action: 'uninstall' });
  assert.equal(await readFile(file, 'utf8'), '# Team rules\n\nBe kind.\n');
  const dry = await applyCopilotInstructions(s.root, { action: 'install', dryRun: true });
  assert.equal(dry.changes[0].result, 'updated');
  assert.equal(await readFile(file, 'utf8'), '# Team rules\n\nBe kind.\n');
});

// ---------------------------------------------------------------------------
// Round 3

import { chmod } from 'node:fs/promises';

test('user-level CLI files (Codex) omit --root; desktop app files keep it', async (t) => {
  const s = await sandbox(t);
  const cli = await applyMcp(s.root, { ...s, clients: ['codex'], scope: 'user', action: 'install' });
  assert.deepEqual(cli.changes.map((c) => c.result), ['created']);
  assert.doesNotMatch(await readFile(cli.changes[0].path, 'utf8'), /--root/);
  const desktop = await applyMcp(s.root, { ...s, clients: ['claude-desktop'], scope: 'user', action: 'install' });
  assert.deepEqual((await readJson(desktop.changes[0].path)).mcpServers.mnema.args.slice(-2), ['--root', s.root]);
  const project = await applyMcp(s.root, { ...s, clients: ['codex'], scope: 'project', action: 'install' });
  assert.match(await readFile(project.changes[0].path, 'utf8'), /--root/);
});

test('desktop apps launch with an absolute node found on PATH (symlink kept) and an absolute script', { skip: process.platform === 'win32' && 'needs a POSIX symlink and exec bit' }, async (t) => {
  const s = await sandbox(t);
  const bin = join(s.base, 'bin');
  await mkdir(bin);
  await symlink(process.execPath, join(bin, 'node'));
  const env = { ...s.env, PATH: `${bin}:/usr/bin` };
  const r = await applyMcp(s.root, { ...s, env, clients: ['claude-desktop', 'antigravity'], scope: 'project', action: 'install' });
  for (const change of r.changes) {
    const entry = (await readJson(change.path)).mcpServers.mnema;
    assert.equal(entry.command, join(bin, 'node'));
    assert.deepEqual(entry.args, [DEV_BIN, '--root', s.root]);
  }
});

test('desktop apps fall back to this node, and npx installs get an absolute npx with a safe PATH', { skip: process.platform === 'win32' && 'needs a POSIX symlink and exec bit' }, async (t) => {
  const s = await sandbox(t);
  const none = await applyMcp(s.root, { ...s, env: { HOME: s.home, PATH: '' }, clients: ['claude-desktop'], scope: 'project', action: 'install' });
  assert.equal((await readJson(none.changes[0].path)).mcpServers.mnema.command, process.execPath);

  const bin = join(s.base, 'bin');
  await mkdir(bin);
  await symlink(process.execPath, join(bin, 'node'));
  const npxBin = '/h/.npm/_npx/abc/node_modules/mnema/bin/mnema-mcp.mjs';
  const r = await applyMcp(s.root, { ...s, mcpBin: npxBin, env: { ...s.env, PATH: bin }, clients: ['claude-desktop'], scope: 'project', action: 'install' });
  const entry = (await readJson(r.changes[0].path)).mcpServers.mnema;
  assert.equal(entry.command, join(bin, 'npx'));
  assert.deepEqual(entry.args, ['-y', '--package=mnema', 'mnema-mcp', '--root', s.root]);
  assert.ok(entry.env.PATH.startsWith(`${bin}:`), entry.env.PATH);
});

test('on Windows, launches use an absolute node.exe and script, never a shell, even for odd roots', () => {
  const node = 'C:\\Program Files\\nodejs\\node.exe';
  for (const root of ['C:\\My Projects\\a & b', 'C:\\100%\\x', 'C:\\plain']) {
    assert.deepEqual(mcpLaunchCommand({ mcpBin: 'C:\\dev\\mnema\\bin\\mnema-mcp.mjs', root, platform: 'win32', nodePath: node }),
      { command: node, args: ['C:\\dev\\mnema\\bin\\mnema-mcp.mjs', '--root', root] });
    assert.deepEqual(mcpLaunchCommand({ mcpBin: 'C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\mnema\\bin\\mnema-mcp.mjs', root, platform: 'win32', nodePath: node }),
      { command: node, args: ['C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\mnema\\bin\\mnema-mcp.mjs', '--root', root] });
    assert.deepEqual(mcpLaunchCommand({ mcpBin: 'C:\\Users\\me\\AppData\\Local\\npm-cache\\_npx\\abc\\node_modules\\mnema\\bin\\mnema-mcp.mjs', root, platform: 'win32', nodePath: node }),
      { command: node, args: ['C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js', '-y', '--package=mnema', 'mnema-mcp', '--root', root] });
  }
  assert.deepEqual(mcpLaunchCommand({ mcpBin: '/usr/local/lib/node_modules/mnema/bin/mnema-mcp.mjs', scope: 'user', platform: 'win32', nodePath: node }).args.length, 1);
});

test('a desktop entry that points at another project is kept unless repointing is asked for', async (t) => {
  const s = await sandbox(t);
  const other = resolve('/somewhere/else');
  await applyMcp(other, { ...s, clients: ['claude-desktop'], scope: 'user', action: 'install' });
  const status = await applyMcp(s.root, { ...s, clients: ['claude-desktop'], scope: 'user', action: 'status' });
  assert.equal(status.changes[0].points_at, other);

  const kept = await applyMcp(s.root, { ...s, clients: ['claude-desktop'], scope: 'user', action: 'install' });
  assert.equal(kept.changes[0].result, 'skipped');
  assert.equal(kept.changes[0].reason, `points at ${other}; run setup there or pick it to repoint`);
  assert.equal((await readJson(kept.changes[0].path)).mcpServers.mnema.args.at(-1), other);

  const moved = await applyMcp(s.root, { ...s, clients: ['claude-desktop'], scope: 'user', action: 'install', repoint: true });
  assert.equal(moved.changes[0].result, 'updated');
  assert.equal((await readJson(moved.changes[0].path)).mcpServers.mnema.args.at(-1), s.root);
});

test('codex TOML: inline and dotted mnema definitions count as unmanaged', async (t) => {
  for (const text of [
    'mcp_servers = { mnema = { command = "mine" } }\n',
    'mcp_servers.mnema.command = "mine"\n',
    '[mcp_servers]\nmnema = { command = "mine" }\n',
    '[mcp_servers.mnema.env]\nA = "b"\n',
  ]) {
    const s = await sandbox(t);
    const file = join(s.root, '.codex', 'config.toml');
    await mkdir(join(s.root, '.codex'), { recursive: true });
    await writeFile(file, text);
    const r = await applyMcp(s.root, { ...s, clients: ['codex'], scope: 'project', action: 'install' });
    assert.equal(r.changes[0].result, 'skipped', text);
    assert.equal(await readFile(file, 'utf8'), text);
  }
  const s = await sandbox(t);
  const file = join(s.root, '.codex', 'config.toml');
  await mkdir(join(s.root, '.codex'), { recursive: true });
  await writeFile(file, '[mcp_servers.other]\ncommand = "x"\n');
  assert.equal((await applyMcp(s.root, { ...s, clients: ['codex'], scope: 'project', action: 'install' })).changes[0].result, 'updated');
});

test('a user config file is treated as user-level (backed up) even when the project root is the home folder', async (t) => {
  const s = await sandbox(t);
  const file = join(s.home, '.codex', 'config.toml');
  await mkdir(join(s.home, '.codex'), { recursive: true });
  await writeFile(file, 'model = "x"\n');
  await applyMcp(s.home, { ...s, clients: ['codex'], scope: 'project', action: 'install' });
  assert.equal(await readFile(`${file}.mnema-backup`, 'utf8'), 'model = "x"\n');
});

test('the user-level Codex file (shared with the ChatGPT desktop app) uses an absolute node from PATH and no --root', async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX symlink fixture');
  const s = await sandbox(t);
  const bin = join(s.base, 'bin');
  await mkdir(bin);
  await symlink(process.execPath, join(bin, 'node'));
  const env = { ...s.env, PATH: `${bin}:/usr/bin` };
  const r = await applyMcp(s.root, { ...s, env, clients: ['codex'], scope: 'user', action: 'install' });
  const text = await readFile(r.changes[0].path, 'utf8');
  assert.match(text, new RegExp(`command = ${JSON.stringify(join(bin, 'node')).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}`));
  assert.doesNotMatch(text, /--root/);
});

test('a stored --root that differs only by a trailing separator is the same project', async (t) => {
  const s = await sandbox(t);
  const first = await applyMcp(s.root, { ...s, clients: ['claude-desktop'], scope: 'user', action: 'install' });
  const file = first.changes[0].path;
  const config = await readJson(file);
  config.mcpServers.mnema.args[config.mcpServers.mnema.args.length - 1] = `${s.root}/`;
  await writeFile(file, JSON.stringify(config));
  const again = await applyMcp(s.root, { ...s, clients: ['claude-desktop'], scope: 'user', action: 'install' });
  assert.notEqual(again.changes[0].result, 'skipped');
});

test('Cursor user-level MCP follows the open folder through ${workspaceFolder}', async (t) => {
  const s = await sandbox(t);
  await applyCursorExtras(s.root, { mcpBin: DEV_BIN, env: s.env, user: true, rules: false });
  const config = await readJson(join(s.home, '.cursor', 'mcp.json'));
  assert.deepEqual(config.mcpServers.mnema.args, [DEV_BIN, '--root', '${workspaceFolder}']);
});

// ---------------------------------------------------------------------------
// Opt-in clients (cursor, opencode, copilot-cli) and the managed-client record

const optInEnv = (s) => ({ HOME: s.home, AW_HOME: s.home, CODEX_HOME: join(s.home, '.codex'), GEMINI_CONFIG_DIR: '', XDG_CONFIG_HOME: join(s.home, '.config') });

test('opt-in clients are not part of the default client list', () => {
  for (const client of ['cursor', 'opencode', 'copilot-cli']) {
    assert.ok(!MCP_CLIENTS.includes(client), `${client} must stay opt-in`);
    assert.ok(ALL_MCP_CLIENTS.includes(client));
    assert.ok(OPT_IN_MCP_CLIENTS.includes(client));
  }
});

test('mcpConfigPath locates the opt-in client files', async (t) => {
  const s = await sandbox(t);
  const env = optInEnv(s);
  const at = (client, scope) => mcpConfigPath(client, { root: s.root, scope, env, platform: 'darwin', home: s.home });
  assert.deepEqual(at('cursor', 'user'), { path: join(s.home, '.cursor', 'mcp.json'), format: 'json', key: 'mcpServers' });
  assert.equal(at('cursor', 'project').path, join(s.root, '.cursor', 'mcp.json'));
  assert.deepEqual(at('opencode', 'user'), { path: join(s.home, '.config', 'opencode', 'opencode.json'), format: 'json', key: 'mcp' });
  assert.equal(at('opencode', 'project').path, join(s.root, 'opencode.json'));
  assert.deepEqual(at('copilot-cli', 'user'), { path: join(s.home, '.copilot', 'mcp-config.json'), format: 'json', key: 'mcpServers' });
  assert.equal(at('copilot-cli', 'project').path, null, 'Copilot CLI has no project-level MCP file');
});

test('opencode keeps to a hand-written opencode.jsonc instead of adding a second file', async (t) => {
  const s = await sandbox(t);
  const dir = join(s.home, '.config', 'opencode');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'opencode.jsonc'), '{ // comment\n}\n');
  const where = mcpConfigPath('opencode', { root: s.root, scope: 'user', env: optInEnv(s), platform: 'darwin', home: s.home });
  assert.equal(where.path, null);
  assert.match(where.note, /opencode\.jsonc/);
});

test('antigravity honours GEMINI_CONFIG_DIR as an absolute path', async (t) => {
  const s = await sandbox(t);
  const dir = join(s.base, 'gemini-config');
  const env = { ...optInEnv(s), GEMINI_CONFIG_DIR: dir };
  const where = mcpConfigPath('antigravity', { root: s.root, scope: 'user', env, platform: 'darwin', home: s.home });
  assert.equal(where.path, join(dir, 'mcp_config.json'));
  const rel = mcpConfigPath('antigravity', { root: s.root, scope: 'user', env: { ...env, GEMINI_CONFIG_DIR: 'rel-gemini' }, platform: 'darwin', home: s.home });
  assert.equal(rel.path, resolve('rel-gemini', 'mcp_config.json'));
  const unset = mcpConfigPath('antigravity', { root: s.root, scope: 'user', env: optInEnv(s), platform: 'darwin', home: s.home });
  assert.equal(unset.path, join(s.home, '.gemini', 'config', 'mcp_config.json'));
});

test('installing opt-in clients writes their own entry shape, keeps other servers, and backs up first', async (t) => {
  const s = await sandbox(t);
  const env = optInEnv(s);
  const cursorFile = join(s.home, '.cursor', 'mcp.json');
  const ocFile = join(s.home, '.config', 'opencode', 'opencode.json');
  await mkdir(join(s.home, '.cursor'), { recursive: true });
  await mkdir(join(s.home, '.config', 'opencode'), { recursive: true });
  await writeFile(cursorFile, JSON.stringify({ mcpServers: { other: { command: 'x' } } }));
  await writeFile(ocFile, JSON.stringify({ $schema: 'https://opencode.ai/config.json', mcp: { other: { type: 'local', command: ['x'] } } }));
  const r = await applyMcp(s.root, { ...s, env, scope: 'user', clients: ['cursor', 'opencode', 'copilot-cli'], action: 'install' });
  assert.deepEqual(r.changes.map((c) => [c.client, c.result]), [['cursor', 'updated'], ['opencode', 'updated'], ['copilot-cli', 'created']]);
  const cursor = await readJson(cursorFile);
  assert.deepEqual(cursor.mcpServers.other, { command: 'x' });
  assert.deepEqual(cursor.mcpServers.mnema.args.slice(-2), ['--root', '${workspaceFolder}'], 'user-level Cursor entry follows the open folder');
  const oc = await readJson(ocFile);
  assert.equal(oc.$schema, 'https://opencode.ai/config.json');
  assert.equal(oc.mcp.mnema.type, 'local');
  assert.ok(Array.isArray(oc.mcp.mnema.command) && oc.mcp.mnema.command.length >= 1);
  const copilot = await readJson(join(s.home, '.copilot', 'mcp-config.json'));
  assert.equal(copilot.mcpServers.mnema.type, 'local');
  assert.deepEqual(copilot.mcpServers.mnema.tools, ['*']);
  assert.ok(await exists(`${cursorFile}.mnema-backup`));
  assert.deepEqual(JSON.parse(await readFile(`${ocFile}.mnema-backup`, 'utf8')).mcp.other, { type: 'local', command: ['x'] });
});

test('install records opt-in clients in mcp-clients.json and uninstall removes the entry and the record', async (t) => {
  const s = await sandbox(t);
  const env = optInEnv(s);
  const recordPath = mcpClientsRecordPath({ env, home: s.home });
  assert.equal(recordPath, join(s.home, '.mnema', 'mcp-clients.json'));
  await applyMcp(s.root, { ...s, env, scope: 'user', clients: ['cursor', 'copilot-cli'], action: 'install' });
  const record = await readJson(recordPath);
  assert.equal(record.version, 1);
  assert.equal(record.clients.cursor.user.path, join(s.home, '.cursor', 'mcp.json'));
  assert.ok(record.clients['copilot-cli'].user.path.endsWith('mcp-config.json'));
  const loaded = await readMcpClientsRecord({ env, home: s.home });
  assert.ok(isRecordedMcpFile(loaded, 'cursor', join(s.home, '.cursor', 'mcp.json')));
  assert.ok(!isRecordedMcpFile(loaded, 'cursor', join(s.home, 'elsewhere.json')));

  const r = await applyMcp(s.root, { ...s, env, scope: 'user', clients: ['cursor'], action: 'uninstall' });
  assert.equal(r.changes[0].result, 'removed');
  const after = await readJson(recordPath);
  assert.equal(after.clients.cursor, undefined);
  assert.ok(after.clients['copilot-cli']);
  assert.equal((await readJson(join(s.home, '.cursor', 'mcp.json'))).mcpServers, undefined);
});

test('dry runs and status do not touch the record', async (t) => {
  const s = await sandbox(t);
  const env = optInEnv(s);
  await applyMcp(s.root, { ...s, env, scope: 'user', clients: ['cursor'], action: 'install', dryRun: true });
  await applyMcp(s.root, { ...s, env, scope: 'user', clients: ['cursor'], action: 'status' });
  assert.equal(await exists(mcpClientsRecordPath({ env, home: s.home })), false);
  assert.equal(await exists(join(s.home, '.cursor', 'mcp.json')), false);
});

test('a skipped install (invalid JSON) is not recorded', async (t) => {
  const s = await sandbox(t);
  const env = optInEnv(s);
  await mkdir(join(s.home, '.cursor'), { recursive: true });
  await writeFile(join(s.home, '.cursor', 'mcp.json'), '{bad');
  const r = await applyMcp(s.root, { ...s, env, scope: 'user', clients: ['cursor'], action: 'install' });
  assert.equal(r.changes[0].result, 'skipped');
  assert.equal(await exists(mcpClientsRecordPath({ env, home: s.home })), false);
});

test('a corrupt record is left alone and reported', async (t) => {
  const s = await sandbox(t);
  const env = optInEnv(s);
  const recordPath = mcpClientsRecordPath({ env, home: s.home });
  await mkdir(join(s.home, '.mnema'), { recursive: true });
  await writeFile(recordPath, 'not json');
  const r = await applyMcp(s.root, { ...s, env, scope: 'user', clients: ['cursor'], action: 'install' });
  assert.equal(await readFile(recordPath, 'utf8'), 'not json');
  assert.ok(r.warnings.some((w) => /mcp-clients\.json/.test(w)));
});

test('parseMcpClientList validates names and rejects retired or unknown clients', () => {
  assert.deepEqual(parseMcpClientList('cursor, opencode,cursor'), ['cursor', 'opencode']);
  assert.throws(() => parseMcpClientList('cursor,nope'), /unknown MCP client "nope"/);
  assert.throws(() => parseMcpClientList('gemini-cli'), /retired/);
  assert.throws(() => parseMcpClientList(''), /at least one/);
});

test('re-running install back-fills the record for an existing legacy entry, once, and never on a dry run', async (t) => {
  const s = await sandbox(t);
  const env = optInEnv(s);
  const codexFile = join(s.home, '.codex', 'config.toml');
  await mkdir(join(s.home, '.codex'), { recursive: true });
  const legacy = await applyMcp(s.root, { ...s, env, scope: 'user', clients: ['codex'], action: 'install', dryRun: false });
  const recordPath = mcpClientsRecordPath({ env, home: s.home });
  await rm(recordPath, { force: true }); // as if written before records existed
  await applyMcp(s.root, { ...s, env, scope: 'user', clients: ['codex'], action: 'install', dryRun: true });
  assert.equal(await exists(recordPath), false, 'dry run does not back-fill');
  const again = await applyMcp(s.root, { ...s, env, scope: 'user', clients: ['codex'], action: 'install' });
  assert.equal(again.changes[0].result, 'unchanged');
  assert.equal(legacy.changes[0].path, codexFile);
  assert.ok(isRecordedMcpFile(await readMcpClientsRecord({ env, home: s.home }), 'codex', codexFile));
  const first = await readFile(recordPath, 'utf8');
  await applyMcp(s.root, { ...s, env, scope: 'user', clients: ['codex'], action: 'install' });
  assert.equal(await readFile(recordPath, 'utf8'), first, 'idempotent: record is not rewritten');
});
