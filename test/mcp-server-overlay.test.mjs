import { execFile as execFileCallback, spawn } from 'node:child_process';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';

const execFile = promisify(execFileCallback);
const serverUrl = pathToFileURL(fromRepoRoot('lib', 'memory', 'mcp-server.mjs')).href;
const cliPath = fromRepoRoot('bin', 'mnema.mjs');

// A host script that serves mnema plus one read-only overlay tool.
function hostSource(toolName) {
  return `
import { startMcpServer } from ${JSON.stringify(serverUrl)};
const tool = {
  name: ${JSON.stringify(toolName)},
  description: 'Host ping.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true },
  handler: async () => ({ content: [{ type: 'text', text: 'pong' }] }),
};
await startMcpServer({ overlay: { tools: [tool] } });
`;
}

const tempDirs = [];
test.after(() => Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true }))));

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'mnema-overlay-'));
  tempDirs.push(dir);
  return dir;
}

async function writeHost(toolName) {
  const file = join(await tempDir(), 'host.mjs');
  await writeFile(file, hostSource(toolName));
  return file;
}

function spawnHost(children, file, args, env) {
  const child = spawn(process.execPath, [file, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  children.push(child);
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const waiting = new Map();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
  });
  let nextId = 1;
  return {
    child,
    stderr: () => stderr,
    request(method, params) {
      const id = nextId++;
      const answer = new Promise((done) => waiting.set(id, done));
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      return answer;
    },
  };
}

test('overlay tool is listed next to memory tools and callable', async (t) => {
  const children = [];
  t.after(() => { for (const child of children) child.kill('SIGKILL'); });
  const host = spawnHost(children, await writeHost('host_ping'), ['--root', await tempDir()], process.env);
  await host.request('initialize', {});
  const listed = (await host.request('tools/list', {})).result.tools;
  const names = listed.map((tool) => tool.name);
  assert.ok(names.includes('host_ping'));
  assert.ok(names.includes('mnema_boot'));
  assert.equal(listed.find((tool) => tool.name === 'host_ping').annotations.readOnlyHint, true);
  const called = (await host.request('tools/call', { name: 'host_ping', arguments: {} })).result;
  assert.equal(called.content[0].text, 'pong');
});

test('overlay name clash exits non-zero with a message and serves nothing', async (t) => {
  const children = [];
  t.after(() => { for (const child of children) child.kill('SIGKILL'); });
  const host = spawnHost(children, await writeHost('mnema_boot'), ['--root', await tempDir()], process.env);
  const code = await new Promise((done) => host.child.once('close', done));
  assert.notEqual(code, 0);
  assert.match(host.stderr(), /overlay registration failed.*clashes/);
});

test('root origin still flows through the overlay server: --root self-heals', async (t) => {
  const fakeHome = await tempDir();
  const env = { ...process.env, HOME: fakeHome, MNEMA_HOME: fakeHome, MNEMA_DISCOVERY: 'off', MNEMA_AUTO_INIT_ALLOW_TMP: '1' };
  delete env.MNEMA_ROOT;
  const children = [];
  t.after(() => { for (const child of children) child.kill('SIGKILL'); });
  const root = await tempDir();
  await execFile('git', ['init', '-q'], { cwd: root });
  await execFile(process.execPath, [cliPath, 'init', '--root', root], { cwd: fromRepoRoot() });
  const host = spawnHost(children, await writeHost('host_ping'), ['--root', root], env);
  await host.request('initialize', {});
  const booted = (await host.request('tools/call', { name: 'mnema_boot', arguments: {} })).result;
  assert.equal(booted.isError, undefined, JSON.stringify(booted).slice(0, 1500));
  await stat(join(root, '.mnema', 'cache', 'ssot-migration.json'));
});

test('the plain bin keeps its help and argument-error exit codes', async () => {
  const bin = fromRepoRoot('bin', 'mnema-mcp.mjs');
  const help = await execFile(process.execPath, [bin, '--help']);
  assert.match(help.stdout, /--root/);
  for (const args of [['--bogus'], ['--root']]) {
    await assert.rejects(execFile(process.execPath, [bin, ...args]), (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /--root/);
      return true;
    });
  }
});
