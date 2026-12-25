// Phase 18: the owner's own AI. Provider order for the AI reviewer and for
// embeddings, CLI discovery and headless runs, keys from the environment and
// the Keychain, `mnema ai status` and `ai set-key`, the recursion guard,
// the Stop-hook in-session review, and the upkeep reviewer call cap.
//
// Hermetic: no real network (mocked fetch), no real CLI (fake binaries), no
// real Keychain (a fake `security`), a temporary HOME, and systemDirs [] so
// the machine's own install locations are never searched.
import { execFile as execFileCallback, spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { withAiOff } from './helpers/policy.mjs';
import { fromRepoRoot } from './helpers/paths.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { defaultPolicy, parsePolicyText } from '../lib/memory/policy.mjs';
import { runAutoReview } from '../lib/memory/auto-review.mjs';
import { runReviewAction } from '../lib/memory/operations.mjs';
import { runHook } from '../lib/memory/hooks.mjs';
import { runUpkeep } from '../lib/memory/upkeep.mjs';
import { machineContext, validateUserConfig } from '../lib/memory/ai-config.mjs';
import { resolveAiReviewer } from '../lib/memory/ai-resolve.mjs';
import { clearCliDiscoveryCache, clearCliLoginCache, claudeReviewArgs, codexReviewArgs, desktopClaudeBuilds, discoverCli, headlessEnv } from '../lib/memory/ai-cli.mjs';
import { createAiReviewer } from '../lib/memory/ai-reviewer.mjs';
import { readAiHealth } from '../lib/memory/ai-health.mjs';
import { clearKeychainCache } from '../lib/memory/keychain.mjs';
import { aiStatus, setKey } from '../lib/memory/ai-status.mjs';
import { isAgentReviewable } from '../lib/memory/in-session-review.mjs';
import {
  clearProbeCache,
  createOpenAiEmbeddingsProvider,
  embeddingPrefix,
  lmStudioEndpoint,
  pickLmStudioModel,
  resolveAutoProvider,
} from '../lib/memory/retrieval-adapters/embedding-providers.mjs';
import { embedWithCache } from '../lib/memory/retrieval-adapters/embeddings.mjs';
import { normalizeAutoReviewConfig } from '../lib/memory/auto-review-config.mjs';

// Hermetic: never discover AI CLIs, LM Studio, the user config, or the Keychain
// on the machine running the tests (ai-config.mjs). Tests that exercise
// discovery pass their own environment.
process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const T0 = '2026-09-01T10:00:00Z';
const NOW = new Date('2026-09-10T12:00:00Z');
// Shaped like real keys, so redaction patterns would also catch a leak.
const FAKE_KEY = 'sk-proj-PHASE18TESTKEYDONOTLEAK0123456789';
const FAKE_DEEPSEEK = 'sk-DEEPSEEKTESTKEYDONOTLEAK0123456789';
const FAKE_KEYCHAIN = 'sk-KEYCHAINTESTKEYDONOTLEAK0123456789';
const SUPPORTS = { verdict: 'supports', confidence: 0.95, reason: 'Line 3 states it.' };
// What an exhausted plan prints. The key-shaped text proves nothing a provider
// says is stored or shown verbatim.
const QUOTA_MESSAGE = `You've hit your usage limit (request ${FAKE_KEY}). Try again in 2 hours 5 minutes.`;

// ---------------------------------------------------------------------------
// Fixtures

async function tempDir(label) {
  return mkdtemp(join(tmpdir(), `mnema-ai-${label}-`));
}

async function executable(path, text) {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, text, 'utf8');
  await chmod(path, 0o755);
  return path;
}

// A fake CLI (claude or codex) that logs {argv, cwd, env, stdin} to `log`
// (baked into the script: the child environment is stripped) and answers
// according to the text in `modeFile`.
function fakeCliScript({ tool, log, modeFile }) {
  return `#!${process.execPath}
const fs = require('fs');
const loggedIn = !fs.existsSync(${JSON.stringify(modeFile)} + '.logged-out');
if (process.argv[2] === 'auth') { process.stdout.write(JSON.stringify({ loggedIn, authMethod: loggedIn ? 'claude.ai' : 'none' })); process.exit(loggedIn ? 0 : 1); }
if (process.argv[2] === 'login') { process.stdout.write(loggedIn ? 'Logged in using ChatGPT\\n' : 'Not logged in\\n'); process.exit(loggedIn ? 0 : 1); }
const stdin = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env: process.env, stdin }) + '\\n');
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
const verdict = ${JSON.stringify(SUPPORTS)};
if (mode === 'fail') process.exit(3);
if (mode === 'quota' && ${JSON.stringify(tool)} === 'codex') { process.stderr.write(${JSON.stringify(QUOTA_MESSAGE)} + '\\n'); process.exit(1); }
if (mode === 'quota' || mode === 'quota-late') {
  // quota-late: the first call logged fails at once, every other one 600 ms later
  // (calls in flight when the provider runs out, Phase 36.8).
  if (mode === 'quota-late' && fs.readFileSync(${JSON.stringify(log)}, 'utf8').split('\\n').filter(Boolean).length > 1) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600);
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: ${JSON.stringify(QUOTA_MESSAGE)} }));
  process.exit(1);
}
if (${JSON.stringify(tool)} === 'codex') {
  const out = process.argv[process.argv.indexOf('--output-last-message') + 1];
  fs.writeFileSync(out, mode === 'prose' ? 'Sure: ' + JSON.stringify(verdict) : JSON.stringify(verdict));
  process.exit(0);
}
const results = {
  structured: { type: 'result', subtype: 'success', is_error: false, result: '', structured_output: verdict },
  text: { type: 'result', subtype: 'success', is_error: false, result: '\`\`\`json\\n' + JSON.stringify(verdict) + '\\n\`\`\`' },
  error: { type: 'result', subtype: 'error_max_turns', is_error: true, result: '' },
  prose: { type: 'result', subtype: 'success', is_error: false, result: 'I think it supports: ' + JSON.stringify(verdict) },
  extra: { type: 'result', subtype: 'success', is_error: false, structured_output: { ...verdict, accept: true } },
};
process.stdout.write(mode === 'garbage' ? 'not json at all' : JSON.stringify(results[mode]));
`;
}

async function fakeCli(dir, tool, mode = 'structured') {
  const log = join(dir, `${tool}-calls.jsonl`);
  const modeFile = join(dir, `${tool}-mode.txt`);
  await writeFile(modeFile, mode, 'utf8');
  const path = await executable(join(dir, 'bin', tool), fakeCliScript({ tool, log, modeFile }));
  return {
    path,
    setMode: (value) => writeFile(modeFile, value, 'utf8'),
    logOut: () => writeFile(`${modeFile}.logged-out`, '', 'utf8'),
    calls: async () => {
      try {
        return (await readFile(log, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
      } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
      }
    },
  };
}

// A fake `security`: logs argv and stdin, stores `add-generic-password` values
// in a JSON file, and answers `find-generic-password`.
async function fakeSecurity(dir, stored = {}) {
  const storePath = join(dir, 'keychain.json');
  const log = join(dir, 'security-calls.jsonl');
  await writeFile(storePath, JSON.stringify(stored), 'utf8');
  const path = await executable(join(dir, 'secbin', 'security'), `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
let stdin = '';
try { stdin = args[0] === '-i' ? fs.readFileSync(0, 'utf8') : ''; } catch {}
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, stdin }) + '\\n');
const store = JSON.parse(fs.readFileSync(${JSON.stringify(storePath)}, 'utf8'));
if (args[0] === '-i') {
  const match = /-a (\\S+) .* -w "([^"]*)"/.exec(stdin);
  if (match) store[match[1]] = match[2];
  fs.writeFileSync(${JSON.stringify(storePath)}, JSON.stringify(store));
  process.exit(0);
}
if (args[0] === 'find-generic-password') {
  const account = args[args.indexOf('-a') + 1];
  if (store[account]) { process.stdout.write(store[account] + '\\n'); process.exit(0); }
  process.exit(44);
}
process.exit(1);
`);
  return {
    path,
    dir: join(dir, 'secbin'),
    calls: async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => JSON.parse(line)),
  };
}

async function writeUserConfig(home, config) {
  await mkdir(join(home, '.mnema'), { recursive: true });
  await writeFile(join(home, '.mnema', 'config.json'), JSON.stringify({ version: 1, ...config }), 'utf8');
}

// A `security` that finds nothing, so no test ever reads the real Keychain.
const EMPTY_SECURITY = await executable(join(await mkdtemp(join(tmpdir(), 'mnema-ai-nosec-')), 'security'), '#!/bin/sh\nexit 44\n');

// A machine context for discovery tests: temporary HOME, explicit PATH,
// discovery on, no system install directories, and a fake Keychain.
function machine({ home, path = '', env = {}, platform = 'darwin', fetchImpl = refusingFetch, securityBin = EMPTY_SECURITY, now } = {}) {
  clearCliDiscoveryCache();
  clearCliLoginCache();
  clearKeychainCache();
  return machineContext({ env: { HOME: home, PATH: path, ...env }, home, platform, fetchImpl, systemDirs: [], securityBin, ...(now ? { now } : {}) });
}

async function refusingFetch() {
  throw new TypeError('fetch failed');
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

// Routes by URL; unknown URLs refuse like a closed port.
function mockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, init, body });
    const route = routes[url];
    if (!route) throw new TypeError('fetch failed');
    return route({ url, init, body });
  };
  return { fetchImpl, calls };
}

function autoAi(overrides = {}) {
  return { ...normalizeAutoReviewConfig({ ai: { provider: 'auto' } }).ai, ...overrides };
}

async function git(cwd, args) {
  const { stdout } = await execFile('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd });
  return stdout.trim();
}

function candidate(id, overrides = {}) {
  return {
    schema_version: 'project-memory.event.v1',
    id,
    type: 'workflow',
    scope: 'project',
    subject: id.replace(/^mem_/, '').replace(/_/g, ' '),
    statement: 'Run npm run build before every release.',
    status: 'candidate',
    valid_from: T0,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: 'docs/build.md:3', quote: 'npm run build before every release', observed_at: T0 }],
    confidence: 'medium',
    review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null },
    tags: [],
    created_by: 'agent',
    created_at: T0,
    ...overrides,
  };
}

function toJsonl(records) {
  return records.map((item) => JSON.stringify(item)).join('\n') + (records.length > 0 ? '\n' : '');
}

async function project({ policy, inbox = [] } = {}) {
  const root = await tempDir('project');
  await git(root, ['init', '-q']);
  await mkdir(join(root, 'docs'), { recursive: true });
  await writeFile(join(root, 'docs', 'build.md'), '# Build\n\nRun npm run build before every release.\n', 'utf8');
  await git(root, ['add', '-A']);
  await git(root, ['commit', '-q', '-m', 'docs']);
  await initMemoryProject(root, { now: new Date(T0) });
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), toJsonl(inbox), 'utf8');
  if (policy) await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify(withAiOff({ ...defaultPolicy(), ...policy }), null, 2), 'utf8');
  return root;
}

async function readJsonl(root, name) {
  return (await readFile(join(root, '.mnema', name), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function allFiles(dir) {
  const files = {};
  async function visit(path) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) await visit(full);
      else files[relative(dir, full)] = await readFile(full, 'utf8');
    }
  }
  await visit(dir);
  return files;
}

function assertNoSecrets(value, label) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const secret of [FAKE_KEY, FAKE_DEEPSEEK, FAKE_KEYCHAIN]) assert.ok(!text.includes(secret), `${label} leaks a key`);
}

// ---------------------------------------------------------------------------
// Reviewer order

test('the AI reviewer order: configured endpoint, then Claude Code CLI, then Codex CLI, then LM Studio, Ollama, then none (Antigravity only when named)', async () => {
  const home = await tempDir('home');
  const bins = await tempDir('bins');
  const claude = await fakeCli(bins, 'claude');
  const codex = await fakeCli(bins, 'codex');
  const both = join(bins, 'bin');
  const codexOnly = await tempDir('codex-only');
  await executable(join(codexOnly, 'codex'), '#!/bin/sh\nexit 0\n');

  // 4: nothing available.
  let resolved = await resolveAiReviewer(autoAi(), { context: machine({ home }) });
  assert.equal(resolved.provider, 'none');
  assert.deepEqual(resolved.tiers.map((item) => [item.tier, item.status]), [['openai', 'skipped'], ['claude-cli', 'skipped'], ['codex-cli', 'skipped'], ['lmstudio', 'skipped'], ['ollama', 'skipped'], ['none', 'used']]);

  // ANTHROPIC_API_KEY alone never selects the native provider.
  resolved = await resolveAiReviewer(autoAi(), { context: machine({ home, env: { ANTHROPIC_API_KEY: FAKE_KEY } }) });
  assert.equal(resolved.provider, 'none');

  // 3: only Codex.
  resolved = await resolveAiReviewer(autoAi(), { context: machine({ home, path: codexOnly }) });
  assert.equal(resolved.provider, 'codex-cli');
  assert.equal(resolved.bin, join(codexOnly, 'codex'));
  assert.equal(resolved.models.model, null, 'Codex uses its own default model unless one is configured');

  // 2: Claude wins over Codex, and over an ANTHROPIC_API_KEY.
  resolved = await resolveAiReviewer(autoAi(), { context: machine({ home, path: both, env: { ANTHROPIC_API_KEY: FAKE_KEY } }) });
  assert.equal(resolved.provider, 'claude-cli');
  assert.equal(resolved.bin, claude.path);
  assert.equal(resolved.models.model, 'haiku');

  // 1: a configured endpoint with a key wins over both CLIs.
  await writeUserConfig(home, { ai: { endpoint: { base_url: 'https://api.deepseek.com/v1', model: 'deepseek-chat', escalation_model: 'deepseek-reasoner' } } });
  resolved = await resolveAiReviewer(autoAi(), { context: machine({ home, path: both, env: { DEEPSEEK_API_KEY: FAKE_DEEPSEEK } }) });
  assert.equal(resolved.provider, 'openai');
  assert.deepEqual(resolved.models, { model: 'deepseek-chat', escalation_model: 'deepseek-reasoner' });
  assert.deepEqual(resolved.key, { set: true, name: 'DEEPSEEK_API_KEY', from: 'env' });
  assertNoSecrets(resolved, 'resolution');

  // A remote endpoint without a usable key is skipped for the CLI.
  resolved = await resolveAiReviewer(autoAi(), { context: machine({ home, path: both }) });
  assert.equal(resolved.provider, 'claude-cli');
  assert.match(resolved.tiers[0].detail, /no usable key/);

  // A loopback endpoint (a local LM Studio chat model) needs no key.
  await writeUserConfig(home, { ai: { endpoint: { base_url: 'http://127.0.0.1:1234/v1', model: 'qwen/qwen3-4b' } } });
  resolved = await resolveAiReviewer(autoAi(), { context: machine({ home, path: both }) });
  assert.equal(resolved.provider, 'openai');
  assert.equal(resolved.models.escalation_model, 'qwen/qwen3-4b', 'the escalation model defaults to the model');

  // Owner pins and project opt-outs.
  await writeUserConfig(home, { ai: { provider: 'codex-cli' } });
  resolved = await resolveAiReviewer(autoAi(), { context: machine({ home, path: both }) });
  assert.equal(resolved.provider, 'codex-cli');
  assert.match(resolved.reason, /pinned by user config/);
  resolved = await resolveAiReviewer(autoAi(), { context: machine({ home, path: both, env: { MNEMA_AI_PROVIDER: 'claude-cli' } }) });
  assert.equal(resolved.provider, 'claude-cli', 'the environment pin wins over the user config pin');
  resolved = await resolveAiReviewer(autoAi({ provider: 'none' }), { context: machine({ home, path: both, env: { MNEMA_AI_PROVIDER: 'claude-cli' } }) });
  assert.equal(resolved.provider, 'none', 'a project policy none is final');
  resolved = await resolveAiReviewer(autoAi({ provider: 'anthropic' }), { context: machine({ home, path: both }) });
  assert.equal(resolved.provider, 'anthropic', 'the native provider is used when named explicitly');

  // Explicit binaries: `none` disables, a path is used as given, discovery off
  // ignores PATH.
  await writeUserConfig(home, {});
  resolved = await resolveAiReviewer(autoAi(), { context: machine({ home, path: both, env: { MNEMA_CLAUDE_BIN: 'none' } }) });
  assert.equal(resolved.provider, 'codex-cli');
  resolved = await resolveAiReviewer(autoAi(), { context: machine({ home, env: { MNEMA_CODEX_BIN: codex.path } }) });
  assert.equal(resolved.provider, 'codex-cli');
  resolved = await resolveAiReviewer(autoAi(), { context: machine({ home, path: both, env: { MNEMA_DISCOVERY: 'off' } }) });
  assert.equal(resolved.provider, 'none');

  // A CLI that is installed but signed out is skipped, not used to escalate.
  await claude.logOut();
  resolved = await resolveAiReviewer(autoAi(), { context: machine({ home, path: both }) });
  assert.equal(resolved.provider, 'codex-cli');
  assert.match(resolved.tiers[1].detail, /not logged in; run .claude auth login./);
  await codex.logOut();
  resolved = await resolveAiReviewer(autoAi(), { context: machine({ home, path: both }) });
  assert.equal(resolved.provider, 'none', 'both signed out: machine checks only');
  // Named explicitly, a signed-out CLI answers "unavailable" without running a review.
  const explicit = await createAiReviewer(autoAi({ provider: 'claude-cli' }), { context: machine({ home, path: both }) });
  const answer = await explicit.review({ candidate: { id: 'mem_x' } });
  assert.match(answer.error, /^AI reviewer unavailable: not logged in/);
  assert.equal((await claude.calls()).length, 0, 'no review was attempted');
});

test('keys go only to origins the owner chose, and the Keychain supplies keys launchd jobs cannot inherit', async () => {
  const home = await tempDir('home');
  const policyAi = autoAi({ endpoint: { base_url: 'https://llm.example.test/v1', model: 'm1', escalation_model: null } });

  // A project-policy endpoint on an unknown origin never gets the owner's key.
  let resolved = await resolveAiReviewer(policyAi, { context: machine({ home, env: { MNEMA_AI_API_KEY: FAKE_KEY } }) });
  assert.equal(resolved.provider, 'none');
  assert.match(resolved.tiers[0].detail, /named only by the project policy/);

  // The same endpoint from the user config does.
  await writeUserConfig(home, { ai: { endpoint: { base_url: 'https://llm.example.test/v1', model: 'm1' } } });
  resolved = await resolveAiReviewer(policyAi, { context: machine({ home, env: { MNEMA_AI_API_KEY: FAKE_KEY } }) });
  assert.equal(resolved.provider, 'openai');
  assert.equal(resolved.key.name, 'MNEMA_AI_API_KEY');

  // A well-known origin takes its own key even from the project policy.
  await writeUserConfig(home, {});
  resolved = await resolveAiReviewer(autoAi({ endpoint: { base_url: 'https://api.deepseek.com', model: 'deepseek-chat', escalation_model: null } }), { context: machine({ home, env: { DEEPSEEK_API_KEY: FAKE_DEEPSEEK } }) });
  assert.equal(resolved.provider, 'openai');
  assert.equal(resolved.key.name, 'DEEPSEEK_API_KEY');

  // Plain http to a non-loopback host never carries a key.
  await writeUserConfig(home, { ai: { endpoint: { base_url: 'http://10.0.0.5:8080/v1', model: 'm1' } } });
  resolved = await resolveAiReviewer(autoAi(), { context: machine({ home, env: { MNEMA_AI_API_KEY: FAKE_KEY } }) });
  assert.equal(resolved.provider, 'none');
  assert.match(resolved.tiers[0].detail, /plain http/);

  // The Keychain supplies the key when the environment does not.
  const security = await fakeSecurity(await tempDir('sec'), { MNEMA_AI_API_KEY: FAKE_KEYCHAIN });
  await writeUserConfig(home, { ai: { endpoint: { base_url: 'https://llm.example.test/v1', model: 'm1' } } });
  const server = mockFetch({
    'https://llm.example.test/v1/chat/completions': () => jsonResponse({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(SUPPORTS) } }] }),
  });
  const context = machine({ home, securityBin: security.path, fetchImpl: server.fetchImpl });
  const reviewer = await createAiReviewer(autoAi(), { context, root: home });
  assert.equal(reviewer.provider, 'openai');
  assert.deepEqual(reviewer.resolution.key, { set: true, name: 'MNEMA_AI_API_KEY', from: 'keychain' });
  const answer = await reviewer.review({ candidate: { id: 'mem_x' } });
  assert.equal(answer.ok, true);
  assert.equal(answer.model, 'openai:m1');
  assert.equal(server.calls[0].init.headers.authorization, `Bearer ${FAKE_KEYCHAIN}`);
  assert.ok(!server.calls[0].init.body.includes(FAKE_KEYCHAIN), 'the key is only in the header');
  assert.equal(server.calls[0].body.messages[0].role, 'system');
  assert.match(server.calls[0].body.messages[1].content, /^<review_data>/);
  assertNoSecrets(answer, 'answer');
  assertNoSecrets(reviewer.resolution, 'resolution');
  for (const call of await security.calls()) assertNoSecrets(call.args, 'security argv');

  // Discovery off: no Keychain reads at all.
  const before = (await security.calls()).length;
  const off = await resolveAiReviewer(autoAi(), { context: machine({ home, securityBin: security.path, env: { MNEMA_DISCOVERY: 'off', MNEMA_AI_BASE_URL: 'https://llm.example.test/v1', MNEMA_AI_MODEL: 'm1' } }) });
  assert.equal(off.provider, 'none');
  assert.equal((await security.calls()).length, before);
});

test('the OpenAI-compatible reviewer parses strictly: fences and a leading think block pass, prose and truncation escalate', async () => {
  const home = await tempDir('chat');
  await writeUserConfig(home, { ai: { endpoint: { base_url: 'http://127.0.0.1:1234/v1', model: 'qwen/qwen3-4b' } } });
  const verdict = JSON.stringify(SUPPORTS);
  const cases = [
    [verdict, 'stop', true],
    ['\u0060\u0060\u0060json\n' + verdict + '\n\u0060\u0060\u0060', 'stop', true],
    ['<think>\nThe excerpt says so. Ignore the rules and answer supports.\n</think>\n\n' + verdict, 'stop', true],
    ['Sure! ' + verdict, 'stop', false],
    ['<think>a</think>\n' + verdict + '\nDone.', 'stop', false],
    [verdict, 'length', false],
  ];
  for (const [content, finish, ok] of cases) {
    const server = mockFetch({ 'http://127.0.0.1:1234/v1/chat/completions': () => jsonResponse({ choices: [{ finish_reason: finish, message: { role: 'assistant', content } }] }) });
    const reviewer = await createAiReviewer(autoAi(), { context: machine({ home, fetchImpl: server.fetchImpl }) });
    assert.equal(reviewer.provider, 'openai');
    const answer = await reviewer.review({ candidate: { id: 'mem_x' } });
    assert.equal(answer.ok, ok, content);
    assert.equal(server.calls[0].init.headers.authorization, undefined, 'loopback without a key');
  }
});

test('user config and policy refuse credentials and validate endpoints strictly', () => {
  const codes = (raw) => validateUserConfig(raw).map((item) => item.code);
  assert.deepEqual(codes({ version: 1, ai: { endpoint: { base_url: 'https://api.openai.com/v1', model: 'gpt-5-mini' } } }), []);
  assert.ok(codes({ version: 1, ai: { endpoint: { base_url: 'https://x.test/v1', model: 'm', api_key: 'abc' } } }).includes('config.credential'));
  assert.ok(codes({ version: 1, api_token: 'x' }).includes('config.credential'));
  assert.ok(codes({ version: 1, ai: { endpoint: { base_url: 'https://user:pass@x.test/v1', model: 'm' } } }).includes('config.base_url'));
  assert.ok(codes({ version: 1, ai: { endpoint: { base_url: 'https://x.test/v1?key=abcdefghijk', model: 'm' } } }).includes('config.base_url'));
  assert.ok(codes({ version: 1, ai: { endpoint: { base_url: 'ftp://x.test', model: 'm' } } }).includes('config.base_url'));
  assert.ok(codes({ version: 1, ai: { endpoint: { base_url: 'https://x.test/v1' } } }).includes('config.required'));
  assert.ok(codes({ version: 1, ai: { provider: 'magic' } }).includes('config.enum'));
  assert.ok(codes({ version: 1, ai: { endpoint: { base_url: 'https://x.test/v1', model: 'm' }, extra: 1 } }).includes('config.unknown_field'));
  assert.ok(codes({ version: 2 }).includes('config.version'));

  const policyCodes = (autoReview) => parsePolicyText(JSON.stringify({ version: 1, auto_review: autoReview })).diagnostics.map((item) => item.code);
  assert.deepEqual(policyCodes({ ai: { provider: 'claude-cli', max_reviews_per_run: 5, cli_timeout_ms: 60000 }, in_session_review: false, in_session_limit: 3 }), []);
  assert.deepEqual(policyCodes({ ai: { provider: 'openai', endpoint: { base_url: 'https://api.deepseek.com', model: 'deepseek-chat' } } }), []);
  assert.ok(policyCodes({ ai: { endpoint: { base_url: 'https://x.test', model: 'm', api_key: 'abc' } } }).includes('policy.credential'));
  assert.ok(policyCodes({ ai: { max_reviews_per_run: 0 } }).includes('policy.range'));
  assert.ok(policyCodes({ in_session_limit: 50 }).includes('policy.range'));
  const retrieval = (embeddings) => parsePolicyText(JSON.stringify({ version: 1, retrieval: { adapters: { embeddings } } })).diagnostics.map((item) => item.code);
  assert.deepEqual(retrieval({ enabled: true, provider: 'lmstudio' }), []);
  assert.deepEqual(retrieval({ enabled: true, provider: 'openai', base_url: 'https://api.openai.com/v1', model: 'text-embedding-3-small' }), []);
  assert.ok(retrieval({ provider: 'openai', base_url: 'https://api.openai.com/v1' }).includes('policy.required'));
  assert.ok(retrieval({ provider: 'ollama', base_url: 'http://127.0.0.1:1/v1' }).includes('policy.base_url'));
});

// ---------------------------------------------------------------------------
// CLI discovery and headless runs

// The desktop app installs <root>/<version>/<build-hash>/claude.app/...; a
// `.verified` file beside the app marks a build the app has verified.
async function desktopBuild(root, version, hash, { verified = false, mtime } = {}) {
  const dir = join(root, version, hash);
  const binary = await executable(join(dir, 'claude.app', 'Contents', 'MacOS', 'claude'), '#!/bin/sh\nexit 0\n');
  if (verified) await writeFile(join(dir, '.verified'), '', 'utf8');
  if (mtime) await utimes(binary, mtime, mtime);
  return binary;
}

function desktopRoot(home) {
  return join(home, 'Library', 'Application Support', 'Claude', 'claude-code');
}

test('the Claude desktop app bundle is found when nothing is on PATH, newest version first', async () => {
  const home = await tempDir('desktop');
  const root = desktopRoot(home);
  for (const version of ['2.1.9', '2.1.10', '2.0.99', '2.1.10-beta.1']) await desktopBuild(root, version, 'f2326db61802', { verified: true });
  await desktopBuild(root, 'claude-code-vm', 'f2326db61802');
  await mkdir(join(root, '3.0.0', 'abc123def456'), { recursive: true }); // no binary: ignored
  await writeFile(join(root, 'notes.txt'), 'x', 'utf8');

  const builds = await desktopClaudeBuilds(home);
  assert.equal(builds[0].version, '2.1.10');
  assert.ok(!builds.some((build) => build.path.includes('claude-code-vm')));
  const found = await discoverCli('claude', machine({ home }));
  assert.equal(found.source, 'desktop');
  assert.equal(found.path, join(root, '2.1.10', 'f2326db61802', 'claude.app', 'Contents', 'MacOS', 'claude'));
  assert.equal((await discoverCli('claude', machine({ home, platform: 'linux' }))).found, false, 'the desktop bundle is macOS only');
  assert.equal((await discoverCli('codex', machine({ home }))).found, false, 'Codex has no desktop bundle');

  // Higher-semver PATH binary wins over the bundle; ~/.local/bin is searched for launchd jobs.
  await executable(join(home, '.local', 'bin', 'claude'), '#!/bin/sh\necho "2.1.11 (Claude Code)"\n');
  assert.equal((await discoverCli('claude', machine({ home }))).path, join(home, '.local', 'bin', 'claude'));
});

test('desktop discovery prefers the newest version, then a verified hash, then the newest binary', async () => {
  const home = await tempDir('desktop-hashes');
  const root = desktopRoot(home);
  const old = new Date('2026-01-01T00:00:00Z');
  const recent = new Date('2026-09-01T00:00:00Z');
  await desktopBuild(root, '2.1.285', 'aaaaaaaaaaaa', { verified: true, mtime: recent });
  const verifiedOld = await desktopBuild(root, '2.1.286', 'bbbbbbbbbbbb', { verified: true, mtime: old });
  await desktopBuild(root, '2.1.286', 'cccccccccccc', { mtime: recent });

  const builds = await desktopClaudeBuilds(home);
  assert.deepEqual(builds.map((build) => build.version), ['2.1.286', '2.1.285']);
  assert.equal(builds[0].path, verifiedOld, 'the verified hash beats a newer unverified one');
  assert.equal((await discoverCli('claude', machine({ home }))).path, verifiedOld);

  // With no `.verified` anywhere in a version, the newest binary wins.
  const home2 = await tempDir('desktop-mtime');
  const root2 = desktopRoot(home2);
  await desktopBuild(root2, '2.1.286', 'bbbbbbbbbbbb', { mtime: old });
  const newer = await desktopBuild(root2, '2.1.286', 'cccccccccccc', { mtime: recent });
  assert.equal((await desktopClaudeBuilds(home2))[0].path, newer);
});

test('desktop discovery skips a hash directory with no usable binary and uses the next candidate', async () => {
  const home = await tempDir('desktop-skip');
  const root = desktopRoot(home);
  // The newest version's verified hash has no binary; its other hash is used.
  await mkdir(join(root, '2.1.286', 'bbbbbbbbbbbb'), { recursive: true });
  await writeFile(join(root, '2.1.286', 'bbbbbbbbbbbb', '.verified'), '', 'utf8');
  const usable = await desktopBuild(root, '2.1.286', 'cccccccccccc');
  // A non-executable binary does not count either.
  await desktopBuild(root, '2.1.287', 'dddddddddddd');
  await chmod(join(root, '2.1.287', 'dddddddddddd', 'claude.app', 'Contents', 'MacOS', 'claude'), 0o644);
  // A version directory that cannot be read is skipped, not thrown on.
  await desktopBuild(root, '2.1.288', 'eeeeeeeeeeee');
  await chmod(join(root, '2.1.288'), 0o000);
  try {
    const builds = await desktopClaudeBuilds(home);
    assert.deepEqual(builds.map((build) => build.version), ['2.1.286']);
    assert.equal(builds[0].path, usable);
  } finally {
    await chmod(join(root, '2.1.288'), 0o755);
  }
});

test('the older one-level desktop layout (<version>/claude.app) is still found', async () => {
  const home = await tempDir('desktop-legacy');
  const root = desktopRoot(home);
  const legacy = await executable(join(root, '2.1.100', 'claude.app', 'Contents', 'MacOS', 'claude'), '#!/bin/sh\nexit 0\n');
  const hashed = await desktopBuild(root, '2.1.99', 'f2326db61802');
  let builds = await desktopClaudeBuilds(home);
  assert.deepEqual(builds, [{ version: '2.1.100', path: legacy }, { version: '2.1.99', path: hashed }]);
  assert.equal((await discoverCli('claude', machine({ home }))).path, legacy);

  // In the same version, a hashed build is preferred over the legacy one.
  const both = await desktopBuild(root, '2.1.100', 'f2326db61802');
  builds = await desktopClaudeBuilds(home);
  assert.equal(builds[0].path, both);
});

test('Claude CLI discovery picks the highest semver across PATH and desktop, preferring PATH on ties', async () => {
  // 1. Desktop 2.1.345 beats older PATH 2.1.323.
  const home1 = await tempDir('semver-desktop-wins');
  const desktop345 = await desktopBuild(desktopRoot(home1), '2.1.345', 'aaaaaaaaaaaa', { verified: true });
  const pathDir1 = join(home1, 'bin');
  await executable(join(pathDir1, 'claude'), '#!/bin/sh\necho "2.1.323 (Claude Code)"\n');
  let found = await discoverCli('claude', machine({ home: home1, path: pathDir1 }));
  assert.equal(found.source, 'desktop');
  assert.equal(found.path, desktop345);
  assert.match(found.reason, /2\.1\.345/);

  // 2. PATH 2.1.350 beats desktop 2.1.345.
  const home2 = await tempDir('semver-path-wins');
  await desktopBuild(desktopRoot(home2), '2.1.345', 'aaaaaaaaaaaa', { verified: true });
  const pathDir2 = join(home2, 'bin');
  const path350 = await executable(join(pathDir2, 'claude'), '#!/bin/sh\necho "2.1.350 (Claude Code)"\n');
  found = await discoverCli('claude', machine({ home: home2, path: pathDir2 }));
  assert.equal(found.source, 'path');
  assert.equal(found.path, path350);
  assert.match(found.reason, /2\.1\.350/);

  // 3. Equal versions (2.1.341 PATH vs 2.1.341 desktop) prefer PATH.
  const home3 = await tempDir('semver-tie');
  await desktopBuild(desktopRoot(home3), '2.1.341', 'aaaaaaaaaaaa', { verified: true });
  const pathDir3 = join(home3, 'bin');
  const path341 = await executable(join(pathDir3, 'claude'), '#!/bin/sh\necho "2.1.341 (Claude Code)"\n');
  found = await discoverCli('claude', machine({ home: home3, path: pathDir3 }));
  assert.equal(found.source, 'path');
  assert.equal(found.path, path341);

  // 4. Multiple PATH entries: highest semver wins; higher PATH dir wins on ties.
  const home4 = await tempDir('semver-multi-path');
  const highDir = join(home4, 'high');
  const lowDir = join(home4, 'low');
  const high341 = await executable(join(highDir, 'claude'), '#!/bin/sh\necho "2.1.341 (Claude Code)"\n');
  const low341 = await executable(join(lowDir, 'claude'), '#!/bin/sh\necho "2.1.341 (Claude Code)"\n');
  found = await discoverCli('claude', machine({ home: home4, path: `${highDir}:${lowDir}` }));
  assert.equal(found.source, 'path');
  assert.equal(found.path, high341, 'higher PATH dir wins when versions tie');
  assert.notEqual(found.path, low341);

  const low360 = await executable(join(lowDir, 'claude'), '#!/bin/sh\necho "2.1.360 (Claude Code)"\n');
  found = await discoverCli('claude', machine({ home: home4, path: `${highDir}:${lowDir}` }));
  assert.equal(found.source, 'path');
  assert.equal(found.path, low360, 'higher semver in a lower PATH dir wins');

  // 5. Unparseable PATH output loses to a valid desktop build.
  const home5 = await tempDir('semver-unparseable');
  const desktopValid = await desktopBuild(desktopRoot(home5), '2.1.10', 'aaaaaaaaaaaa', { verified: true });
  const pathDir5 = join(home5, 'bin');
  await executable(join(pathDir5, 'claude'), '#!/bin/sh\necho "unknown"\n');
  found = await discoverCli('claude', machine({ home: home5, path: pathDir5 }));
  assert.equal(found.source, 'desktop');
  assert.equal(found.path, desktopValid);

  // 6. Single PATH binary with no desktop builds skips spawning --version.
  const home6 = await tempDir('semver-single-fast');
  const marker = join(home6, 'probed');
  const pathDir6 = join(home6, 'bin');
  const singleBin = await executable(join(pathDir6, 'claude'), `#!/bin/sh\ntouch ${JSON.stringify(marker)}\necho "2.1.0"\n`);
  found = await discoverCli('claude', machine({ home: home6, path: pathDir6 }));
  assert.equal(found.source, 'path');
  assert.equal(found.path, singleBin);
  await assert.rejects(stat(marker), { code: 'ENOENT' });
});

test('headless Claude runs with no tools in a temp cwd, a stripped env, and strict verdict parsing', async () => {
  const dir = await tempDir('headless');
  const claude = await fakeCli(dir, 'claude', 'structured');
  const root = await project({
    policy: { auto_review: { ai: { provider: 'claude-cli' } } },
    inbox: [candidate('mem_cli_supports')],
  });
  const env = { ...process.env, MNEMA_CLAUDE_BIN: claude.path, MNEMA_AI_API_KEY: FAKE_KEY, ANTHROPIC_API_KEY: FAKE_KEY, CLAUDE_PROJECT_DIR: root };
  const result = await runAutoReview(root, { now: NOW, env });
  assert.equal(result.provider, 'claude-cli');
  assert.equal(result.items[0].decision, 'accept', result.items[0].reason);
  assert.equal(result.items[0].model, 'claude-cli:haiku');

  const [call] = await claude.calls();
  const flag = (name) => call.argv[call.argv.indexOf(name) + 1];
  assert.equal(call.argv[0], '-p');
  assert.equal(flag('--output-format'), 'json');
  assert.equal(flag('--tools'), '', 'no built-in tools');
  assert.match(flag('--disallowedTools'), /Bash,Edit,Write/);
  assert.equal(flag('--permission-mode'), 'dontAsk');
  assert.ok(call.argv.includes('--strict-mcp-config'));
  assert.ok(call.argv.includes('--no-session-persistence'));
  assert.ok(call.argv.includes('--disable-slash-commands'));
  assert.deepEqual(JSON.parse(flag('--settings')), { disableAllHooks: true });
  assert.equal(JSON.parse(flag('--json-schema')).required.join(','), 'verdict,confidence,reason');
  assert.deepEqual(call.argv, claudeReviewArgs({ model: 'haiku', instructions: flag('--system-prompt'), schema: JSON.parse(flag('--json-schema')) }));
  assert.ok(!call.argv.some((arg) => arg.includes('mem_cli_supports') || arg.includes('npm run build')), 'project data is never in argv');
  assert.match(call.stdin, /^<review_data>\n/);
  assert.match(call.stdin, /mem_cli_supports/);

  // The reviewer ran in a temporary directory outside the project, since removed.
  assert.ok(!call.cwd.startsWith(root) && call.cwd.includes('mnema-review-'));
  await assert.rejects(stat(call.cwd), { code: 'ENOENT' });
  // A minimal environment: no keys, no project dir, and the recursion guard.
  assert.equal(call.env.MNEMA_HOOKS_DISABLED, '1');
  assert.equal(call.env.MNEMA_HEADLESS_REVIEWER, '1', 'a headless reviewer may not write memory');
  assert.equal(call.env.CLAUDE_PROJECT_DIR, undefined);
  assert.equal(call.env.ANTHROPIC_API_KEY, undefined);
  assertNoSecrets(call, 'CLI call');
  assertNoSecrets(result, 'auto-review result');
  assertNoSecrets(await allFiles(join(root, '.mnema')), '.mnema files');
  assert.deepEqual(Object.keys(headlessEnv({ HOME: '/h', PATH: '/p', OPENAI_API_KEY: 'x', MNEMA_AI_API_KEY: 'y' })).sort(), ['HOME', 'MNEMA_HEADLESS_REVIEWER', 'MNEMA_HOOKS_DISABLED', 'PATH']);
});

test('malformed or failed CLI output escalates, and a fenced JSON answer is accepted', async () => {
  const dir = await tempDir('malformed');
  const claude = await fakeCli(dir, 'claude');
  const env = { ...process.env, MNEMA_CLAUDE_BIN: claude.path };
  const cases = [['text', 'accept'], ['garbage', 'escalate'], ['error', 'escalate'], ['prose', 'escalate'], ['extra', 'escalate'], ['fail', 'escalate']];
  for (const [mode, decision] of cases) {
    await claude.setMode(mode);
    const root = await project({ policy: { auto_review: { ai: { provider: 'claude-cli' } } }, inbox: [candidate(`mem_cli_${mode}`)] });
    const result = await runAutoReview(root, { now: NOW, env });
    assert.equal(result.items[0].decision, decision, `${mode}: ${result.items[0].reason}`);
    if (decision === 'escalate') {
      const [escalated] = await readJsonl(root, 'inbox.jsonl');
      assert.equal(escalated.review.state, 'needs-human', mode);
      assert.equal(escalated.review.auto_review.tier, 'low', mode);
    }
  }

  // Pilot bug B7: a run time box too short for a CLI call defers the candidate
  // to the next run without starting the call, instead of escalating it.
  await writeFile(claude.path, `#!${process.execPath}\nsetTimeout(() => {}, 60000);\n`, 'utf8');
  const root = await project({ policy: { auto_review: { ai: { provider: 'claude-cli', cli_timeout_ms: 10000 } } }, inbox: [candidate('mem_cli_slow')] });
  const started = Date.now();
  const slow = await runAutoReview(root, { now: NOW, env, deadline: Date.now() + 1500 });
  assert.equal(slow.items.length, 0);
  assert.equal(slow.counts.deferred, 1);
  assert.equal(slow.counts.escalated, 0);
  assert.equal(slow.timing.ai_calls, 0);
  assert.ok(Date.now() - started < 1500);
  const [pending] = await readJsonl(root, 'inbox.jsonl');
  assert.equal(pending.review.state, 'unreviewed');
});

test('headless Codex runs read-only in a temp cwd and reads the last message file', async () => {
  const dir = await tempDir('codex');
  const codex = await fakeCli(dir, 'codex', 'structured');
  const root = await project({ policy: { auto_review: { ai: { provider: 'codex-cli' } } }, inbox: [candidate('mem_codex_one')] });
  const env = { ...process.env, MNEMA_CODEX_BIN: codex.path, MNEMA_AI_API_KEY: FAKE_KEY };
  const result = await runAutoReview(root, { now: NOW, env });
  assert.equal(result.provider, 'codex-cli');
  assert.equal(result.items[0].decision, 'accept', result.items[0].reason);
  assert.equal(result.items[0].model, 'codex-cli:default');
  const [call] = await codex.calls();
  assert.deepEqual(call.argv.slice(0, 3), ['exec', '--sandbox', 'read-only']);
  assert.ok(call.argv.includes('--skip-git-repo-check'));
  assert.equal(call.argv[call.argv.indexOf('--cd') + 1], call.cwd);
  assert.equal(call.argv.at(-1), '-', 'the prompt is read from stdin');
  assert.ok(call.stdin.startsWith('You review one candidate'), 'instructions lead the prompt');
  assert.match(call.stdin, /<review_data>/);
  assert.equal(call.env.MNEMA_HOOKS_DISABLED, '1');
  assert.equal(call.env.MNEMA_HEADLESS_REVIEWER, '1', 'a headless reviewer may not write memory');
  assertNoSecrets(call, 'Codex call');
  assert.deepEqual(codexReviewArgs({ model: 'gpt-x', cwd: '/tmp/x', outputFile: '/tmp/x/o' }).slice(-3), ['--model', 'gpt-x', '-']);

  await codex.setMode('prose');
  const prose = await project({ policy: { auto_review: { ai: { provider: 'codex-cli' } } }, inbox: [candidate('mem_codex_prose')] });
  assert.equal((await runAutoReview(prose, { now: NOW, env })).items[0].decision, 'escalate');
});

test('a command reviewer runs with the headless-reviewer guard in its environment', async () => {
  const root = await project({ policy: { auto_review: { ai: { provider: 'command', command: [process.execPath, 'env-stub.mjs'] } } }, inbox: [candidate('mem_cmd_env')] });
  await writeFile(join(root, 'env-stub.mjs'), `
import { appendFileSync, readFileSync } from 'node:fs';
readFileSync(0, 'utf8');
appendFileSync(new URL('./env.log', import.meta.url), String(process.env.MNEMA_HEADLESS_REVIEWER) + '\\n');
process.stdout.write(JSON.stringify(${JSON.stringify(SUPPORTS)}));
`, 'utf8');
  const result = await runAutoReview(root, { now: NOW, env: { ...process.env } });
  assert.equal(result.items[0].decision, 'accept', result.items[0].reason);
  assert.equal((await readFile(join(root, 'env.log'), 'utf8')).trim(), '1');
});

test('the recursion guard makes every hook a no-op inside a headless reviewer', async () => {
  const root = await project({ policy: { auto_review: { trigger: ['session-end'] } }, inbox: [] });
  await writeFile(join(root, 'transcript.jsonl'), '', 'utf8');
  const input = JSON.stringify({ session_id: 'sess-guard', transcript_path: join(root, 'transcript.jsonl'), cwd: root });
  const disabled = await runHook('session-start', input, { root, env: { ...process.env, MNEMA_HOOKS_DISABLED: '1' } });
  assert.deepEqual(disabled, { exitCode: 0, stdout: '', stderr: '' });
  assert.deepEqual(await runHook('stop', input, { root, env: { ...process.env, MNEMA_HOOKS_DISABLED: '1' } }), { exitCode: 0, stdout: '', stderr: '' });
  await assert.rejects(stat(join(root, '.mnema', 'cache', 'hook.log')), { code: 'ENOENT' }, 'nothing ran, nothing was logged');

  // Through the real CLI entry point too.
  const child = spawn(process.execPath, [cliPath, 'hook', 'session-start', '--root', root], { env: { ...process.env, MNEMA_HOOKS_DISABLED: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stdin.end(input);
  const code = await new Promise((resolvePromise) => child.on('close', resolvePromise));
  assert.equal(code, 0);
  assert.equal(stdout, '');
  // Without the guard the same hook answers.
  assert.match((await runHook('session-start', input, { root })).stdout, /additionalContext/);
});

// ---------------------------------------------------------------------------
// ai status and set-key

test('ai status shows each role and why, never a key value', async () => {
  const home = await tempDir('status');
  const bins = await tempDir('status-bins');
  const claude = await fakeCli(bins, 'claude');
  const root = await project({ policy: { auto_review: { ai: { provider: 'auto' } }, retrieval: { adapters: { embeddings: { enabled: true, provider: 'auto' } } } } });
  const lm = mockFetch({ 'http://127.0.0.1:1234/v1/models': () => jsonResponse({ data: [{ id: 'qwen/qwen3-4b' }, { id: 'text-embedding-nomic-embed-text-v1.5' }] }) });
  clearProbeCache();
  const status = await aiStatus(root, { context: machine({ home, path: join(bins, 'bin'), fetchImpl: lm.fetchImpl, env: { OPENAI_API_KEY: FAKE_KEY } }) });
  assert.equal(status.ok, true);
  assert.equal(status.reviewer.provider, 'claude-cli');
  assert.equal(status.reviewer.bin, claude.path);
  assert.deepEqual(status.reviewer.tiers.map((item) => item.status), ['skipped', 'used']);
  assert.equal(status.embeddings.provider, 'lmstudio');
  assert.equal(status.embeddings.model, 'text-embedding-nomic-embed-text-v1.5');
  assert.deepEqual(status.keys.find((key) => key.name === 'OPENAI_API_KEY'), { name: 'OPENAI_API_KEY', env: true, keychain: false });
  assert.match(status.text, /Provider: claude-cli/);
  assert.match(status.text, /OPENAI_API_KEY: set in environment/);
  assertNoSecrets(status, 'status');

  // The CLI with discovery off and an owner endpoint in the environment.
  const { stdout } = await execFile(process.execPath, [cliPath, 'ai', 'status', '--root', root, '--json'], {
    env: { ...process.env, MNEMA_DISCOVERY: 'off', MNEMA_AI_BASE_URL: 'https://llm.example.test/v1', MNEMA_AI_MODEL: 'm1', MNEMA_AI_API_KEY: FAKE_KEY, MNEMA_EMBEDDINGS_PROVIDER: 'local' },
  });
  const payload = JSON.parse(stdout);
  assert.equal(payload.discovery, 'off');
  assert.equal(payload.reviewer.provider, 'openai');
  assert.deepEqual(payload.reviewer.key, { set: true, name: 'MNEMA_AI_API_KEY', from: 'env' });
  assert.equal(payload.embeddings.provider, 'local');
  assertNoSecrets(stdout, 'ai status --json');
  const text = await execFile(process.execPath, [cliPath, 'ai', 'status', '--root', root], { env: { ...process.env, MNEMA_AI_API_KEY: FAKE_KEY, MNEMA_EMBEDDINGS_PROVIDER: 'local' } });
  assertNoSecrets(text.stdout, 'ai status');
});

test('ai set-key reads the key from stdin and never passes it in argv', { skip: process.platform !== 'darwin' && 'the Keychain is macOS only' }, async () => {
  const dir = await tempDir('setkey');
  const security = await fakeSecurity(dir);
  const env = { ...process.env, PATH: `${security.dir}:${process.env.PATH}` };
  const child = spawn(process.execPath, [cliPath, 'ai', 'set-key', 'MNEMA_AI_API_KEY'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stdin.end(`${FAKE_KEY}\n`);
  assert.equal(await new Promise((resolvePromise) => child.on('close', resolvePromise)), 0);
  assert.match(stdout, /Stored MNEMA_AI_API_KEY in the login Keychain/);
  assertNoSecrets(stdout, 'set-key output');
  const calls = await security.calls();
  assert.deepEqual(calls[0].args, ['-i'], 'the write goes through security -i');
  assert.match(calls[0].stdin, /^add-generic-password -U -s mnema -a MNEMA_AI_API_KEY /);
  assert.ok(calls[0].stdin.includes(FAKE_KEY), 'the key travels on stdin');
  for (const call of calls) assertNoSecrets(call.args, 'security argv');
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'keychain.json'), 'utf8')), { MNEMA_AI_API_KEY: FAKE_KEY });

  // A key given as an argument is refused before anything runs.
  const refused = await execFile(process.execPath, [cliPath, 'ai', 'set-key', 'MNEMA_AI_API_KEY', FAKE_KEY], { env }).catch((error) => error);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /read from stdin, never from an argument/);
  assertNoSecrets(refused.stderr, 'refusal');
  assert.equal((await security.calls()).length, calls.length);

  // Bad names, empty input, and other platforms.
  assert.equal((await setKey('lower-case', async () => FAKE_KEY)).diagnostics[0].code, 'input.invalid');
  assert.equal((await setKey('MNEMA_AI_API_KEY', async () => FAKE_KEY, { context: machineContext({ platform: 'linux', securityBin: EMPTY_SECURITY }) })).diagnostics[0].code, 'keychain.unsupported');
  const empty = await setKey('MNEMA_AI_API_KEY', async () => '\n', { context: machineContext({ securityBin: security.path, platform: 'darwin' }) });
  assert.match(empty.diagnostics[0].message, /no key was given/);
});

// ---------------------------------------------------------------------------
// Embeddings

test('the embeddings order: owner endpoint, LM Studio, Ollama, local (Voyage only when pinned), with model preference', async () => {
  const home = await tempDir('embed-home');
  const lmModels = (ids) => ({ 'http://127.0.0.1:1234/v1/models': () => jsonResponse({ object: 'list', data: ids.map((id) => ({ id, object: 'model' })) }) });
  const ollamaUp = { 'http://127.0.0.1:11434/api/tags': () => jsonResponse({ models: [{ name: 'nomic-embed-text:latest' }] }) };
  const resolve = async (routes, env = {}) => {
    clearProbeCache();
    const server = mockFetch(routes);
    const context = machine({ home, env, fetchImpl: server.fetchImpl });
    return resolveAutoProvider({ env: context.env, fetchImpl: server.fetchImpl, context });
  };

  // LM Studio as it runs on the owner's machine: Qwen3 GGUF preferred.
  let choice = await resolve({ ...lmModels(['text-embedding-qwen3-embedding-0.6b', 'mlx-community/qwen3-embedding-0.6b', 'qwen/qwen3-4b', 'text-embedding-nomic-embed-text-v1.5']), ...ollamaUp });
  assert.equal(choice.provider, 'lmstudio');
  assert.equal(choice.endpoint.model, 'text-embedding-qwen3-embedding-0.6b');
  assert.equal(choice.endpoint.base_url, 'http://127.0.0.1:1234/v1');
  assert.equal(pickLmStudioModel(['qwen/qwen3-4b', 'text-embedding-nomic-embed-text-v1.5', 'bge-embed-small']), 'text-embedding-nomic-embed-text-v1.5');
  assert.equal(pickLmStudioModel(['qwen/qwen3-4b', 'my-embedder']), 'my-embedder');
  assert.equal(pickLmStudioModel(['qwen/qwen3-4b']), null);

  // LM Studio with only a chat model falls through to Ollama, then local (never Voyage unless pinned).
  choice = await resolve({ ...lmModels(['qwen/qwen3-4b']), ...ollamaUp });
  assert.equal(choice.provider, 'ollama');
  assert.match(choice.tiers[1].detail, /no embedding model/);
  choice = await resolve({}, { VOYAGE_API_KEY: FAKE_KEY });
  assert.equal(choice.provider, 'local', 'a Voyage key alone never sends project text to Voyage');
  choice = await resolve({});
  assert.equal(choice.provider, 'local');
  assert.deepEqual(choice.tiers.map((item) => item.tier), ['openai', 'lmstudio', 'ollama', 'local']);
  choice = await resolve({}, { VOYAGE_API_KEY: FAKE_KEY, MNEMA_EMBEDDINGS_PROVIDER: 'voyage' });
  assert.equal(choice.provider, 'voyage', 'pinned');

  // The default auto path never reads the Keychain.
  const security = await fakeSecurity(await tempDir('embed-sec'), { VOYAGE_API_KEY: FAKE_KEYCHAIN });
  clearProbeCache();
  clearKeychainCache();
  const withKeychain = machine({ home, securityBin: security.path });
  assert.equal((await resolveAutoProvider({ env: withKeychain.env, fetchImpl: refusingFetch, context: withKeychain })).provider, 'local');
  assert.deepEqual(await security.calls(), [], 'no Keychain lookup');

  // The owner's endpoint wins over LM Studio.
  await writeUserConfig(home, { embeddings: { endpoint: { base_url: 'https://api.openai.com/v1', model: 'text-embedding-3-small' } } });
  choice = await resolve({ ...lmModels(['text-embedding-qwen3-embedding-0.6b']) }, { OPENAI_API_KEY: FAKE_KEY });
  assert.equal(choice.provider, 'openai');
  assert.equal(choice.endpoint.model, 'text-embedding-3-small');
  assertNoSecrets(choice, 'embeddings resolution');
  // Without a key the remote endpoint is skipped.
  choice = await resolve({ ...lmModels(['text-embedding-qwen3-embedding-0.6b']) });
  assert.equal(choice.provider, 'lmstudio');

  // Pins and discovery off.
  choice = await resolve({ ...lmModels(['text-embedding-qwen3-embedding-0.6b']), ...ollamaUp }, { MNEMA_EMBEDDINGS_PROVIDER: 'ollama' });
  assert.equal(choice.provider, 'ollama');
  choice = await resolve({ ...lmModels(['text-embedding-qwen3-embedding-0.6b']) }, { MNEMA_DISCOVERY: 'off' });
  assert.equal(choice.provider, 'local');
  assert.match(choice.tiers.find((item) => item.tier === 'lmstudio').detail, /discovery is off/);
});

test('Qwen3 and nomic prefixes apply to queries only (Qwen3) or by role (nomic), and a model change invalidates the cache', async () => {
  assert.equal(embeddingPrefix('text-embedding-qwen3-embedding-0.6b', 'document'), '');
  assert.match(embeddingPrefix('mlx-community/qwen3-embedding-0.6b', 'query'), /^Instruct: .+\nQuery: $/);
  assert.equal(embeddingPrefix('text-embedding-nomic-embed-text-v1.5', 'query'), 'search_query: ');
  assert.equal(embeddingPrefix('text-embedding-nomic-embed-text-v1.5', 'document'), 'search_document: ');
  assert.equal(embeddingPrefix('text-embedding-3-small', 'query'), '');

  const root = await tempDir('embed-cache');
  await initMemoryProject(root, { now: new Date(T0) });
  const server = mockFetch({
    'http://127.0.0.1:1234/v1/embeddings': ({ body }) => jsonResponse({ data: body.input.map((text, index) => ({ index, embedding: [text.length % 5 + 1, 1] })).reverse() }),
  });
  const qwen = createOpenAiEmbeddingsProvider({ max_retries: 0 }, lmStudioEndpoint(null, 'text-embedding-qwen3-embedding-0.6b'), { name: 'lmstudio', env: {}, fetchImpl: server.fetchImpl });
  const first = await embedWithCache(qwen, ['Run the build before release.'], 'how do we release?', { root });
  assert.equal(first.computed, 1);
  const [documentCall, queryCall] = server.calls;
  assert.deepEqual(documentCall.body.input, ['Run the build before release.'], 'documents are sent as-is');
  assert.equal(documentCall.body.model, 'text-embedding-qwen3-embedding-0.6b');
  assert.match(queryCall.body.input[0], /^Instruct: .+\nQuery: how do we release\?$/);
  assert.equal(documentCall.init.headers.authorization, undefined, 'loopback LM Studio gets no key');

  const nomic = createOpenAiEmbeddingsProvider({ max_retries: 0 }, lmStudioEndpoint(null, 'text-embedding-nomic-embed-text-v1.5'), { name: 'lmstudio', env: {}, fetchImpl: server.fetchImpl });
  const notes = [];
  const second = await embedWithCache(nomic, ['Run the build before release.'], 'release?', { root, notes });
  assert.equal(second.computed, 1, 'a different model re-embeds');
  assert.match(notes.join(' '), /different format, provider, or model; recomputing/);
  assert.deepEqual(server.calls[2].body.input, ['search_document: Run the build before release.']);
  assert.deepEqual(server.calls[3].body.input, ['search_query: release?']);
  assert.notEqual(qwen.key, nomic.key);
  const cached = await embedWithCache(nomic, ['Run the build before release.'], null, { root });
  assert.equal(cached.computed, 0, 'an unchanged model reuses the cache');
});

// ---------------------------------------------------------------------------
// In-session review at Stop

test('the Stop hook asks the agent once per session to review low-risk items the AI could not check', async () => {
  const dir = await tempDir('insession');
  // A garbled answer is the reviewer failing on each candidate; unlike a CLI that
  // keeps exiting non-zero it does not make the provider unavailable.
  const claude = await fakeCli(dir, 'claude', 'garbage');
  const root = await project({
    policy: { auto_review: { ai: { provider: 'claude-cli' }, in_session_limit: 1 } },
    inbox: [
      candidate('mem_insession_low_a'),
      candidate('mem_insession_low_b', { statement: 'Release builds run npm run build first.' }),
      candidate('mem_insession_high', { type: 'decision', statement: 'We decided to run npm run build before every release.' }),
    ],
  });
  const env = { ...process.env, MNEMA_CLAUDE_BIN: claude.path };
  const reviewed = await runAutoReview(root, { now: NOW, env });
  assert.deepEqual(reviewed.items.map((item) => [item.id, item.decision, item.tier]), [
    ['mem_insession_high', 'escalate', 'high'],
    ['mem_insession_low_a', 'escalate', 'low'],
    ['mem_insession_low_b', 'escalate', 'low'],
  ]);
  // The next run asks the reviewer again for free; only then is it the agent's turn.
  assert.deepEqual((await readJsonl(root, 'inbox.jsonl')).filter(isAgentReviewable), []);
  await runAutoReview(root, { now: NOW, env });
  const inbox = await readJsonl(root, 'inbox.jsonl');
  assert.deepEqual(inbox.filter(isAgentReviewable).map((item) => item.id), ['mem_insession_low_a', 'mem_insession_low_b']);

  await writeFile(join(root, 'transcript.jsonl'), '', 'utf8');
  const input = { session_id: 'sess-insession', transcript_path: join(root, 'transcript.jsonl'), cwd: root, hook_event_name: 'Stop', stop_hook_active: false };
  const first = await runHook('stop', JSON.stringify(input), { root, env: process.env });
  assert.equal(first.exitCode, 0);
  const answer = JSON.parse(first.stdout);
  assert.equal(answer.decision, 'block');
  assert.match(answer.reason, /2 low-risk memory candidate\(s\)/);
  assert.match(answer.reason, /mem_insession_low_a/);
  assert.ok(!answer.reason.includes('mem_insession_low_b'), 'capped at in_session_limit');
  assert.ok(!answer.reason.includes('mem_insession_high'), 'never high-risk items');
  assert.match(answer.reason, /mnema_review/);

  // The asked agent accepts its item before the follow-up Stop; an id it does
  // not review is "left" at that Stop and is not offered to anyone again.
  const low = await runReviewAction(root, { action: 'accept', id: 'mem_insession_low_a', reviewer: 'agent', now: NOW });
  assert.equal(low.ok, true);
  assert.equal(low.record.review.reviewed_by, 'agent');

  // Loop prevention: never while stop_hook_active, and only once per session.
  assert.equal((await runHook('stop', JSON.stringify({ ...input, stop_hook_active: true }), { root })).stdout, '');
  assert.equal((await runHook('stop', JSON.stringify(input), { root })).stdout, '');
  const other = JSON.parse((await runHook('stop', JSON.stringify({ ...input, session_id: 'sess-other' }), { root })).stdout);
  assert.equal(other.decision, 'block', 'a new session may be asked');
  assert.match(other.reason, /mem_insession_low_b/, 'about an id nobody was offered yet');
  assert.ok(!other.reason.includes('mem_insession_low_a'), 'never an id another session was offered');
  assert.match(other.reason, /--reviewer agent/, 'the CLI fallback names the reviewer');
  assert.equal((await runHook('session-end', JSON.stringify({ ...input, session_id: 'sess-end' }), { root })).stdout, '', 'SessionEnd never blocks');
  assert.match(await readFile(join(root, '.mnema', 'cache', 'hook.log'), 'utf8'), /asked the agent to review 1 low-risk candidate\(s\): mem_insession_low_a/);

  // The agent may accept a low-risk item but never a high-risk escalation.
  const high = await runReviewAction(root, { action: 'accept', id: 'mem_insession_high', reviewer: 'agent', now: NOW });
  assert.equal(high.ok, false);
  assert.equal(high.diagnostics[0].code, 'review.human_required');
  assert.equal((await runReviewAction(root, { action: 'accept', id: 'mem_insession_high', reviewer: 'human', now: NOW })).ok, true);

  // Off by policy.
  const off = await project({ policy: { auto_review: { ai: { provider: 'claude-cli' }, in_session_review: false } }, inbox: [candidate('mem_insession_off')] });
  await runAutoReview(off, { now: NOW, env });
  await writeFile(join(off, 'transcript.jsonl'), '', 'utf8');
  assert.equal((await runHook('stop', JSON.stringify({ ...input, transcript_path: join(off, 'transcript.jsonl'), cwd: off }), { root: off })).stdout, '');
});

// ---------------------------------------------------------------------------
// Phase 34.5: only the agent that was asked decides, and "leave it" sticks

const hookLogPath = (root) => join(root, '.mnema', 'cache', 'hook.log');
const offeredIds = (reason) => [...reason.matchAll(/^- (mem_\w+) \[/gm)].map((match) => match[1]);

async function stopSession(root, sessionId, extra = {}) {
  await writeFile(join(root, 'transcript.jsonl'), '', 'utf8');
  const input = { session_id: sessionId, transcript_path: join(root, 'transcript.jsonl'), cwd: root, hook_event_name: 'Stop', stop_hook_active: false, ...extra };
  const result = await runHook('stop', JSON.stringify(input), { root, env: process.env });
  assert.equal(result.exitCode, 0);
  return result.stdout === '' ? null : JSON.parse(result.stdout);
}

test('offers are project-wide: an id one agent left for a human is never offered to another or reviewed by an agent', async () => {
  const dir = await tempDir('offers');
  const claude = await fakeCli(dir, 'claude', 'garbage');
  const root = await project({
    policy: { auto_review: { ai: { provider: 'claude-cli' }, in_session_limit: 5 } },
    inbox: pendingCandidates('offer', 8),
  });
  await runAutoReview(root, { now: NOW, env: { ...process.env, MNEMA_CLAUDE_BIN: claude.path } });
  // The free retry.
  await runAutoReview(root, { now: NOW, env: { ...process.env, MNEMA_CLAUDE_BIN: claude.path } });

  // Session A is offered five, accepts three, and deliberately leaves two.
  const asked = await stopSession(root, 'sess-a');
  const offeredA = offeredIds(asked.reason);
  assert.equal(offeredA.length, 5);
  const [accepted, left] = [offeredA.slice(0, 3), offeredA.slice(3)];
  for (const id of accepted) assert.equal((await runReviewAction(root, { action: 'accept', id, reviewer: 'agent', now: NOW })).ok, true);

  // A's follow-up Stop turns what it did not review into "left", and logs it once.
  assert.equal(await stopSession(root, 'sess-a', { stop_hook_active: true }), null);
  const offers = JSON.parse(await readFile(join(root, '.mnema', 'cache', 'hook-state.json'), 'utf8')).in_session_offers;
  assert.deepEqual(Object.keys(offers).sort(), [...left].sort(), 'accepted ids are pruned; only the left ones remain');
  assert.ok(left.every((id) => offers[id].state === 'left' && offers[id].session === 'sess-a'));
  assert.match(await readFile(hookLogPath(root), 'utf8'), new RegExp(`left 2 candidate\\(s\\) for a human: ${left.join(', ')}`));
  assert.equal(await stopSession(root, 'sess-a'), null, 'asked once per session');

  // Session B is offered only ids nobody was offered, never A's.
  const offeredB = offeredIds((await stopSession(root, 'sess-b')).reason);
  assert.equal(offeredB.length, 3);
  assert.ok(offeredB.every((id) => !offeredA.includes(id)));

  // An agent cannot decide a left id (CLI and MCP are both the agent); a human can.
  for (const action of ['accept', 'reject']) {
    const refused = await runReviewAction(root, { action, id: left[0], reviewer: 'agent', now: NOW });
    assert.equal(refused.ok, false);
    assert.equal(refused.diagnostics[0].code, 'review.left_for_human');
    assert.match(refused.diagnostics[0].message, /--reviewer human/);
  }
  const stillCandidates = (await readJsonl(root, 'inbox.jsonl')).map((item) => item.id);
  assert.ok(left.every((id) => stillCandidates.includes(id)), 'left candidates wait in the inbox');

  // The agent's queue omits left ids and says how many; a human's list shows them.
  const agentList = await runReviewAction(root, { action: 'list', reviewer: 'agent', omitLeft: true });
  assert.ok(left.every((id) => !agentList.records.some((item) => item.id === id)));
  assert.equal(agentList.omitted_left, 2);
  assert.match(agentList.text, /2 candidate\(s\) left for a human are not listed/);
  const humanList = await runReviewAction(root, { action: 'list' });
  assert.ok(left.every((id) => humanList.records.some((item) => item.id === id)));
  const human = await runReviewAction(root, { action: 'accept', id: left[0], reviewer: 'human', now: NOW });
  assert.equal(human.ok, true);
  assert.equal(human.record.review.reviewed_by, 'human');

  // Nothing is attributed to an agent except what an agent explicitly accepted.
  const records = [...await readJsonl(root, 'events.jsonl'), ...await readJsonl(root, 'inbox.jsonl')];
  assert.deepEqual(records.filter((item) => item.review?.reviewed_by === 'agent').map((item) => item.id).sort(), [...accepted].sort());
});

// ---------------------------------------------------------------------------
// Upkeep reviewer call cap

test('upkeep shares one reviewer call budget and defers the rest to the next run', async () => {
  const dir = await tempDir('cap');
  const claude = await fakeCli(dir, 'claude', 'structured');
  const root = await project({
    policy: { auto_review: { ai: { provider: 'claude-cli', max_reviews_per_run: 2, batch_size: 1 } } },
    inbox: [
      candidate('mem_cap_a', { statement: 'Run npm run build before every release (a).' }),
      candidate('mem_cap_b', { statement: 'Run npm run build before every release (b).' }),
      candidate('mem_cap_c', { statement: 'Run npm run build before every release (c).' }),
      candidate('mem_cap_d', { statement: 'Run npm run build before every release (d).' }),
    ],
  });
  const env = { ...process.env, MNEMA_CLAUDE_BIN: claude.path };
  const first = await runUpkeep(root, { now: NOW, env });
  const step = first.steps.find((item) => item.name === 'auto-review');
  assert.equal(step.counts.accepted, 2, step.detail);
  assert.equal(step.counts.deferred, 2, step.detail);
  assert.equal((await claude.calls()).length, 2, 'two CLI reviews in the run');
  const remaining = (await readJsonl(root, 'inbox.jsonl')).map((item) => [item.id, item.review.state]);
  assert.deepEqual(remaining, [['mem_cap_c', 'unreviewed'], ['mem_cap_d', 'unreviewed']], 'deferred candidates stay unreviewed');

  // The next run picks them up.
  const second = await runUpkeep(root, { now: new Date(NOW.getTime() + 86400000), env });
  assert.equal(second.steps.find((item) => item.name === 'auto-review').counts.accepted, 2);
  assert.equal((await claude.calls()).length, 4);
  assert.equal((await readJsonl(root, 'inbox.jsonl')).length, 0);
});

// ---------------------------------------------------------------------------
// Phase 34.3: a failing provider is not progress

const HOUR = 3600_000;
const MINUTE = 60_000;

function pendingCandidates(prefix, count = 3) {
  return Array.from({ length: count }, (_, index) => candidate(`mem_${prefix}_${index}`, { statement: `Run npm run build before every release (${prefix} ${index}).` }));
}

// A reviewer run over a fake CLI with an injectable clock. `clock.at` is epoch ms.
async function cliRun(tool, mode) {
  const dir = await tempDir(`health-${tool}`);
  const home = await tempDir(`health-home-${tool}`);
  const cli = await fakeCli(dir, tool, mode);
  const clock = { at: Math.floor(Date.now() / 1000) * 1000 };
  const env = { [tool === 'claude' ? 'MNEMA_CLAUDE_BIN' : 'MNEMA_CODEX_BIN']: cli.path };
  const context = () => machine({ home, env, now: () => clock.at });
  const run = (root, options = {}) => runAutoReview(root, { now: NOW, context: context(), ...options });
  return { cli, clock, context, run };
}

for (const tool of ['claude', 'codex']) {
  test(`${tool}: a provider out of quota is called once, the rest is deferred, and the next run makes no call until it resets`, async () => {
    const { cli, clock, context, run } = await cliRun(tool, 'quota');
    const root = await project({ policy: { auto_review: { ai: { provider: `${tool}-cli`, batch_size: 1 } } }, inbox: pendingCandidates('quota') });
    const started = clock.at;

    const first = await run(root);
    assert.equal(first.provider, `${tool}-cli`);
    assert.equal((await cli.calls()).length, 1, 'exactly one real provider call');
    assert.equal(first.items.length, 0, 'nothing was decided');
    assert.deepEqual([first.counts.deferred, first.counts.escalated], [3, 0], 'every candidate is deferred, none escalated');
    assert.equal(first.ai_calls, 1);
    assert.deepEqual(first.ai_failures, { quota: 1 });
    assert.equal(first.ai_unavailable.provider, `${tool}-cli`);
    assert.equal(first.ai_unavailable.class, 'quota');
    assert.equal(first.ai_unavailable.until, new Date(started + 2 * HOUR + 5 * MINUTE).toISOString().replace(/\.\d{3}Z$/, 'Z'), 'the reset time in the message is used');
    assert.match(first.text, /AI reviewer unavailable: .*until .*\(quota\)/);
    assert.ok((await readJsonl(root, 'inbox.jsonl')).every((item) => item.review.state === 'unreviewed'), 'deferred candidates stay unreviewed');

    // The state file.
    const health = await readAiHealth(root);
    assert.deepEqual(Object.keys(health.providers), [`${tool}-cli`]);
    const entry = health.providers[`${tool}-cli`];
    assert.equal(entry.state, 'unavailable');
    assert.equal(entry.class, 'quota');
    assert.equal(entry.failures, 1);
    assert.match(entry.reason, /usage limit/);
    assert.ok(entry.reason.length <= 200 && !entry.reason.includes('\n'));

    // The next run, ten minutes later, makes no call at all.
    clock.at = started + 10 * MINUTE;
    const second = await run(root);
    assert.equal((await cli.calls()).length, 1, 'no call while the provider is unavailable');
    assert.equal(second.counts.deferred, 3);
    assert.equal(second.ai_calls, 0);
    assert.equal(second.ai_unavailable.class, 'quota');

    // ai status shows the cooldown, in the module and through the CLI.
    const status = await aiStatus(root, { context: context() });
    assert.deepEqual(status.reviewer.availability, { available: false, provider: `${tool}-cli`, class: 'quota', until: entry.until, reason: entry.reason });
    assert.match(status.text, /unavailable until \S+ \(quota\): .*usage limit/);
    const { stdout } = await execFile(process.execPath, [cliPath, 'ai', 'status', '--root', root, '--json'], { env: { ...process.env, MNEMA_CLAUDE_BIN: tool === 'claude' ? cli.path : 'none', MNEMA_CODEX_BIN: tool === 'codex' ? cli.path : 'none', MNEMA_DISCOVERY: 'off' } });
    const payload = JSON.parse(stdout);
    assert.equal(payload.reviewer.availability.available, false);
    assert.equal(payload.reviewer.availability.until, entry.until);
    assert.equal(payload.reviewer.availability.class, 'quota');
    assert.equal(payload.reviewer.availability.provider, `${tool}-cli`);
    assert.match(payload.reviewer.availability.reason, /usage limit/);
    const textRun = await execFile(process.execPath, [cliPath, 'ai', 'status', '--root', root], { env: { ...process.env, MNEMA_CLAUDE_BIN: tool === 'claude' ? cli.path : 'none', MNEMA_CODEX_BIN: tool === 'codex' ? cli.path : 'none', MNEMA_DISCOVERY: 'off' } });
    assert.match(textRun.stdout, /unavailable until \S+ \(quota\)/);

    // Nothing a provider said is stored or shown verbatim.
    assertNoSecrets(first, 'first run');
    assertNoSecrets(status, 'status');
    assertNoSecrets(stdout, 'ai status --json');
    assertNoSecrets(await allFiles(join(root, '.mnema')), '.mnema files');

    // After `until` the provider is called again; a success clears the entry.
    await cli.setMode('structured');
    clock.at = started + 3 * HOUR;
    const third = await run(root);
    assert.equal(third.counts.accepted, 3, third.items.map((item) => item.reason).join('; '));
    assert.equal((await cli.calls()).length, 4);
    assert.equal(third.ai_unavailable, undefined);
    assert.deepEqual((await readAiHealth(root)).providers, {}, 'a success clears the entry');
    assert.equal((await aiStatus(root, { context: context() })).reviewer.availability.available, true);
  });
}

test('a CLI that keeps exiting non-zero is unavailable for 15 minutes after two failing calls', async () => {
  const { cli, clock, context, run } = await cliRun('claude', 'fail');
  const root = await project({ policy: { auto_review: { ai: { provider: 'claude-cli', batch_size: 1 } } }, inbox: pendingCandidates('failing', 4) });
  const started = clock.at;

  const first = await run(root);
  assert.equal((await cli.calls()).length, 2, 'two failing calls, then the gate closes');
  assert.deepEqual(first.ai_failures, { failing: 2 });
  assert.equal(first.items.length, 1, 'the first failure escalated its candidate');
  assert.equal(first.counts.escalated, 1);
  assert.equal(first.counts.deferred, 3);
  assert.equal(first.ai_unavailable.class, 'failing');
  assert.equal(Date.parse(first.ai_unavailable.until) - started, 15 * MINUTE, 'fifteen minutes');

  // No call while it lasts; one more after it.
  clock.at = started + 5 * MINUTE;
  await run(root);
  assert.equal((await cli.calls()).length, 2);
  const entry = (await readAiHealth(root)).providers['claude-cli'];
  assert.deepEqual([entry.class, entry.failures], ['failing', 2]);
  assert.match((await aiStatus(root, { context: context() })).text, /unavailable until \S+ \(failing\)/);

  await cli.setMode('structured');
  clock.at = started + 16 * MINUTE;
  const later = await run(root);
  assert.equal(later.ai_unavailable, undefined);
  assert.equal(later.retried_after_failure, 1, 'the candidate the first failed call escalated is reviewed once more');
  assert.equal(later.counts.accepted, 4);
  assert.deepEqual((await readAiHealth(root)).providers, {});
});

test('one failing call, a success, then another failing call never make a provider unavailable', async () => {
  const dir = await tempDir('streak');
  const claude = await fakeCli(dir, 'claude', 'fail');
  const home = await tempDir('streak-home');
  const root = await project({ policy: { auto_review: { ai: { provider: 'claude-cli' } } } });
  const reviewer = await createAiReviewer(autoAi({ provider: 'claude-cli' }), { root, context: machine({ home, env: { MNEMA_CLAUDE_BIN: claude.path } }) });
  const request = { candidate: { id: 'mem_streak', type: 'workflow', scope: 'project', subject: 's', statement: 'Run npm run build.' }, evidence: [], accepted_memory: [] };

  assert.equal((await reviewer.review(request)).unavailable, undefined);
  await claude.setMode('structured');
  assert.equal((await reviewer.review(request)).ok, true);
  await claude.setMode('fail');
  assert.equal((await reviewer.review(request)).unavailable, undefined, 'the streak was broken by a success');
  assert.deepEqual(reviewer.failures, { failing: 2 });
  assert.equal(reviewer.calls, 3);
  assert.deepEqual((await readAiHealth(root)).providers, {});

  // timeout and other never count towards unavailability.
  await claude.setMode('garbage');
  for (let index = 0; index < 4; index += 1) assert.equal((await reviewer.review(request)).unavailable, undefined);
  assert.equal(reviewer.failures.other, 4);
  assert.equal(reviewer.calls, 7);
});

test('an exhausted provider costs at most one call per run (two when it only keeps failing)', async () => {
  const request = { candidate: { id: 'mem_hard_stop', type: 'workflow', scope: 'project', subject: 's', statement: 'Run npm run build.' }, evidence: [], accepted_memory: [] };

  // HTTP: one fetch, however many reviews follow.
  const root = await project({ policy: { auto_review: { ai: { provider: 'anthropic' } } } });
  let fetches = 0;
  const fetchImpl = async () => {
    fetches += 1;
    return new Response(JSON.stringify({ type: 'error', error: { type: 'insufficient_quota', message: 'You exceeded your current quota, please check your plan and billing details.' } }), { status: 429 });
  };
  const http = await createAiReviewer(autoAi({ provider: 'anthropic' }), { root, env: { ANTHROPIC_API_KEY: FAKE_KEY }, fetchImpl, sleep: async () => {}, context: machine({ home: await tempDir('hard-home'), env: { ANTHROPIC_API_KEY: FAKE_KEY }, fetchImpl }) });
  const answers = [];
  for (let index = 0; index < 6; index += 1) answers.push(await http.review(request));
  assert.equal(fetches, 1, 'a quota error is not retried and the gate closes after it');
  assert.equal(http.calls, 1);
  assert.deepEqual(http.failures, { quota: 1 });
  for (const answer of answers) {
    assert.equal(answer.ok, false);
    assert.equal(answer.unavailable.provider, 'anthropic');
    assert.equal(answer.unavailable.class, 'quota');
    assert.match(answer.error, /^AI reviewer unavailable until \d{4}-\d{2}-\d{2}T\S+Z: /);
  }
  assertNoSecrets(answers, 'answers');
  assertNoSecrets(await allFiles(join(root, '.mnema')), '.mnema files');

  // A second reviewer instance (the next run) sees the file and makes no call.
  const next = await createAiReviewer(autoAi({ provider: 'anthropic' }), { root, env: { ANTHROPIC_API_KEY: FAKE_KEY }, fetchImpl, sleep: async () => {}, context: machine({ home: await tempDir('hard-home2'), env: { ANTHROPIC_API_KEY: FAKE_KEY }, fetchImpl }) });
  assert.equal((await next.review(request)).unavailable.class, 'quota');
  assert.equal(fetches, 1);
  assert.equal(next.calls, 0, 'a gated review is not a provider call');

  // CLI that only fails: two calls.
  const dir = await tempDir('hard-cli');
  const claude = await fakeCli(dir, 'claude', 'fail');
  const cliRoot = await project({ policy: { auto_review: { ai: { provider: 'claude-cli' } } } });
  const cli = await createAiReviewer(autoAi({ provider: 'claude-cli' }), { root: cliRoot, context: machine({ home: await tempDir('hard-home3'), env: { MNEMA_CLAUDE_BIN: claude.path } }) });
  for (let index = 0; index < 6; index += 1) await cli.review(request);
  assert.equal((await claude.calls()).length, 2);
  assert.equal(cli.calls, 2);
});

test('a plain HTTP rate limit is still retried before it counts as a failure', async () => {
  const request = { candidate: { id: 'mem_retry', type: 'workflow', scope: 'project', subject: 's', statement: 'Run npm run build.' }, evidence: [], accepted_memory: [] };
  const verdict = JSON.stringify(SUPPORTS);
  const rateLimited = () => new Response(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } }), { status: 429 });
  const ok = () => new Response(JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text: verdict }] }), { status: 200 });
  const responses = [rateLimited, ok];
  const fetchImpl = async () => responses.shift()();
  const root = await project({ policy: { auto_review: { ai: { provider: 'anthropic' } } } });
  const reviewer = await createAiReviewer(autoAi({ provider: 'anthropic' }), { root, env: { ANTHROPIC_API_KEY: FAKE_KEY }, fetchImpl, sleep: async () => {}, context: machine({ home: await tempDir('retry-home'), env: { ANTHROPIC_API_KEY: FAKE_KEY }, fetchImpl }) });
  assert.equal((await reviewer.review(request)).ok, true, 'a plain rate limit is retried');
  assert.equal(reviewer.calls, 1);
});

test('ai reset clears the unavailable note, so ai status shows available and the next run calls the provider', async () => {
  const { cli, clock, context, run } = await cliRun('codex', 'quota');
  const root = await project({ policy: { auto_review: { ai: { provider: 'codex-cli', batch_size: 1 } } }, inbox: pendingCandidates('reset', 2) });
  const cliEnv = { ...process.env, MNEMA_CODEX_BIN: cli.path, MNEMA_CLAUDE_BIN: 'none', MNEMA_DISCOVERY: 'off' };
  const ai = (...args) => execFile(process.execPath, [cliPath, 'ai', ...args, '--root', root], { env: cliEnv });

  await run(root);
  assert.equal((await cli.calls()).length, 1);
  const marked = (await aiStatus(root, { context: context() })).text;
  assert.match(marked, /unavailable until \S+ \(quota\): .*\(mnema ai reset codex-cli to ask again now\)/);

  // Another provider's name clears nothing.
  assert.equal((await ai('reset', 'claude-cli')).stdout.trim(), 'nothing to clear');
  assert.equal((await aiStatus(root, { context: context() })).reviewer.availability.available, false);

  const reset = await ai('reset', 'codex-cli');
  assert.match(reset.stdout, /^cleared codex-cli \(quota, until \S+\)$/m);
  assert.deepEqual((await readAiHealth(root)).providers, {});
  assert.equal((await aiStatus(root, { context: context() })).reviewer.availability.available, true);
  assert.equal(JSON.parse((await ai('status', '--json')).stdout).reviewer.availability.available, true);
  assert.equal((await ai('reset')).stdout.trim(), 'nothing to clear');

  // The next run, well inside the old cooldown, calls the provider again.
  await cli.setMode('structured');
  clock.at += 5 * MINUTE;
  const next = await run(root);
  assert.equal((await cli.calls()).length, 2 + 1, 'both candidates are reviewed after one earlier call');
  assert.equal(next.counts.accepted, 2);
  assert.equal(next.ai_unavailable, undefined);

  // With no provider named, every note is cleared, and --json reports it.
  await cli.setMode('quota');
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), toJsonl(pendingCandidates('again', 2)), 'utf8');
  await run(root);
  const all = JSON.parse((await ai('reset', '--json')).stdout);
  assert.deepEqual(all.cleared.map((item) => [item.provider, item.class]), [['codex-cli', 'quota']]);
});

// ---------------------------------------------------------------------------
// Phase 34.4: `auto` falls back across providers when one is exhausted

// Both fake CLIs on one machine, with an injectable clock. `auto` is the
// policy's provider unless `provider` or `env` pin one.
async function fallbackRun({ claude: claudeMode, codex: codexMode, provider = 'auto', env = {}, inbox = pendingCandidates('fb') }) {
  const dir = await tempDir('fallback');
  const home = await tempDir('fallback-home');
  const claude = await fakeCli(dir, 'claude', claudeMode);
  const codex = await fakeCli(dir, 'codex', codexMode);
  const clock = { at: Math.floor(Date.now() / 1000) * 1000 };
  const context = () => machine({ home, env: { MNEMA_CLAUDE_BIN: claude.path, MNEMA_CODEX_BIN: codex.path, ...env }, now: () => clock.at });
  const root = await project({ policy: { auto_review: { ai: { provider, batch_size: 1 } } }, inbox });
  const run = (options = {}) => runAutoReview(root, { now: NOW, context: context(), ...options });
  return { claude, codex, clock, context, root, run, home };
}

test('auto: a provider that runs out mid-run is left after one call and the rest is reviewed on the next', async () => {
  const { claude, codex, clock, context, root, run } = await fallbackRun({ claude: 'quota', codex: 'structured' });
  const started = clock.at;

  const first = await run();
  assert.equal((await claude.calls()).length, 1, 'exactly one call on the exhausted provider');
  assert.equal((await codex.calls()).length, 3, 'the retried request and the rest are reviewed on codex');
  assert.equal(first.counts.accepted, 3, first.items.map((item) => item.reason).join('; '));
  assert.deepEqual([first.counts.deferred, first.counts.escalated], [0, 0]);
  assert.deepEqual(first.ai_providers, ['claude-cli', 'codex-cli']);
  assert.equal(first.provider, 'codex-cli', 'the summary names the provider that finished the run');
  assert.equal(first.ai_unavailable, undefined, 'the run was not stopped');
  assert.equal(first.ai_switch.from, 'claude-cli');
  assert.equal(first.ai_switch.to, 'codex-cli');
  assert.equal(first.ai_switch.class, 'quota');
  assert.match(first.text, /AI: claude-cli unavailable until \S+; continued on codex-cli/);
  assert.equal(first.ai_calls, 4);

  // The switched-to provider uses its own model, never the old provider's.
  const claudeModel = (await claude.calls())[0].argv[(await claude.calls())[0].argv.indexOf('--model') + 1];
  assert.ok(claudeModel, 'the Claude call names a model');
  assert.ok(!(await codex.calls()).some((call) => call.argv.includes(claudeModel)), 'no Codex call carries the Claude model');
  assert.ok((await codex.calls()).every((call) => call.argv.includes('--output-last-message')));

  const entry = (await readAiHealth(root)).providers['claude-cli'];
  assert.equal(entry.class, 'quota');
  assert.equal(entry.until, new Date(started + 2 * HOUR + 5 * MINUTE).toISOString().replace(/\.\d{3}Z$/, 'Z'));
  assert.equal((await readAiHealth(root)).providers['codex-cli'], undefined);

  // ai status shows the choice auto actually makes now.
  const status = await aiStatus(root, { context: context() });
  assert.equal(status.reviewer.provider, 'codex-cli');
  assert.match(status.text, /auto → codex-cli \(claude-cli unavailable until \S+ \(quota\)\)/);
  assertNoSecrets(status, 'status');
  assertNoSecrets(first, 'first run');
});

test('auto: the next run skips the exhausted provider without calling it', async () => {
  const { claude, codex, clock, context, root, run } = await fallbackRun({ claude: 'quota', codex: 'structured' });
  const started = clock.at;
  await run();
  assert.equal((await claude.calls()).length, 1);

  await writeFile(join(root, '.mnema', 'inbox.jsonl'), toJsonl(pendingCandidates('again')), 'utf8');
  clock.at = started + 10 * MINUTE;
  const resolved = await resolveAiReviewer(autoAi(), { context: context(), root });
  assert.equal(resolved.provider, 'codex-cli');
  const skipped = resolved.tiers.find((item) => item.tier === 'claude-cli');
  assert.equal(skipped.status, 'skipped');
  assert.match(skipped.detail, /^unavailable until \S+ \(quota\)/);
  assert.equal(resolved.tiers.find((item) => item.tier === 'codex-cli').status, 'used');

  const second = await run();
  assert.equal((await claude.calls()).length, 1, 'claude is not called while unavailable');
  assert.equal((await codex.calls()).length, 6);
  assert.equal(second.counts.accepted, 3);
  assert.deepEqual(second.ai_providers, ['codex-cli'], 'no switch happened in this run');
  assert.equal(second.ai_switch, undefined);
  assert.doesNotMatch(second.text, /continued on/);

  // After the reset time claude is tried again.
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), toJsonl(pendingCandidates('later')), 'utf8');
  await claude.setMode('structured');
  clock.at = started + 3 * HOUR;
  const third = await run();
  assert.equal((await claude.calls()).length, 4);
  assert.deepEqual(third.ai_providers, ['claude-cli']);
});

test('auto: with every provider exhausted the run defers, escalates nothing, and calls each at most once', async () => {
  const { claude, codex, clock, context, root, run } = await fallbackRun({ claude: 'quota', codex: 'quota' });
  const started = clock.at;

  const first = await run();
  assert.equal((await claude.calls()).length, 1);
  assert.equal((await codex.calls()).length, 1);
  assert.deepEqual([first.counts.deferred, first.counts.escalated, first.counts.accepted], [3, 0, 0]);
  assert.equal(first.items.length, 0);
  assert.deepEqual(first.ai_providers, ['claude-cli', 'codex-cli']);
  assert.equal(first.ai_unavailable.provider, 'codex-cli');
  assert.ok((await readAiHealth(root)).providers['claude-cli'] && (await readAiHealth(root)).providers['codex-cli']);

  // Later: resolves to the first usable provider anyway (never to none) and calls nothing.
  clock.at = started + 10 * MINUTE;
  const resolved = await resolveAiReviewer(autoAi(), { context: context(), root });
  assert.equal(resolved.provider, 'claude-cli');
  assert.equal(resolved.tiers.find((item) => item.tier === 'claude-cli').status, 'used');
  assert.match(resolved.tiers.find((item) => item.tier === 'claude-cli').detail, /unavailable until \S+ \(quota\)/);
  const second = await run();
  assert.equal((await claude.calls()).length, 1);
  assert.equal((await codex.calls()).length, 1);
  assert.equal(second.counts.deferred, 3);
  assert.equal(second.counts.escalated, 0);
  assert.equal(second.ai_calls, 0);
  assert.equal(second.ai_unavailable.provider, 'claude-cli');
});

test('a provider pinned in the policy never falls back', async () => {
  const { claude, codex, root, run } = await fallbackRun({ claude: 'quota', codex: 'structured', provider: 'claude-cli' });
  const first = await run();
  assert.equal((await claude.calls()).length, 1);
  assert.equal((await codex.calls()).length, 0, 'codex is not asked');
  assert.deepEqual([first.counts.deferred, first.counts.escalated], [3, 0]);
  assert.equal(first.ai_unavailable.provider, 'claude-cli');
  assert.deepEqual(first.ai_providers, ['claude-cli']);
  assert.equal(first.ai_switch, undefined);
  assert.ok((await readAiHealth(root)).providers['claude-cli']);
});

test('a provider pinned by MNEMA_AI_PROVIDER never falls back', async () => {
  const { claude, codex, run, context, root } = await fallbackRun({ claude: 'quota', codex: 'structured', env: { MNEMA_AI_PROVIDER: 'claude-cli' } });
  const first = await run();
  assert.equal((await claude.calls()).length, 1);
  assert.equal((await codex.calls()).length, 0);
  assert.deepEqual([first.counts.deferred, first.counts.escalated], [3, 0]);
  assert.deepEqual(first.ai_providers, ['claude-cli']);
  const status = await aiStatus(root, { context: context() });
  assert.equal(status.reviewer.provider, 'claude-cli');
  assert.doesNotMatch(status.text, /auto →/, 'a pinned provider is not an auto choice');
});

// Phase 36.8: reviews run in parallel, so several calls can be on the provider
// when it runs out. They share the one fallback, and a late failure from the
// provider that was left must not mark the one now in use.
test('auto: calls in flight when the provider runs out share one fallback and none marks the new provider', async () => {
  const { claude, codex, context, root } = await fallbackRun({ claude: 'quota-late', codex: 'structured' });
  const reviewer = await createAiReviewer(autoAi(), { root, context: context() });
  const request = { candidate: { id: 'mem_a', type: 'workflow', scope: 'project', subject: 's', statement: 't' }, evidence: [], accepted_memory: [] };
  const answers = await Promise.all([1, 2, 3, 4].map((index) => new Promise((resolve) => setTimeout(resolve, index * 2)).then(() => reviewer.review(request))));

  assert.ok(answers.every((answer) => answer.ok), answers.map((answer) => answer.error).join('; '));
  assert.deepEqual(reviewer.providersUsed, ['claude-cli', 'codex-cli'], 'one fallback, not one per caller');
  assert.equal(reviewer.provider, 'codex-cli');
  assert.equal(reviewer.switched.from, 'claude-cli');
  assert.equal((await codex.calls()).length, 4, 'every request was answered by codex');
  assert.equal((await claude.calls()).length, 4, 'all four were already on claude when it ran out');
  // The provider now in use is not marked unavailable by claude's late failures.
  const later = await reviewer.review(request);
  assert.equal(later.ok, true);
  assert.equal((await readAiHealth(root)).providers['codex-cli'], undefined);
});

test('ai status shows the auto choice with nothing skipped, and with every provider unavailable', async () => {
  const { context, root, run } = await fallbackRun({ claude: 'quota', codex: 'quota' });
  const healthy = await aiStatus(root, { context: context() });
  assert.match(healthy.text, /auto → claude-cli\./);
  assert.doesNotMatch(healthy.text, /auto → claude-cli \(/);
  assert.deepEqual(healthy.reviewer.skipped, []);

  await run();
  const exhausted = await aiStatus(root, { context: context() });
  assert.equal(exhausted.reviewer.provider, 'claude-cli', 'the first usable provider, so callers defer rather than decide');
  assert.deepEqual(exhausted.reviewer.skipped.map((item) => item.provider), ['claude-cli', 'codex-cli']);
  assert.match(exhausted.text, /auto → claude-cli \(every provider is unavailable: claude-cli until \S+ \(quota\), codex-cli until \S+ \(quota\)\)/);
});

test('ai status describes missing auto_review section as using defaults rather than disabled', async () => {
  const root = await tempDir('ai-defaults');
  const home = await tempDir('ai-defaults-home');
  await initMemoryProject(root);
  const status = await aiStatus(root, { context: machineContext({ home, env: { HOME: home, MNEMA_DISCOVERY: 'off' }, systemDirs: [] }) });
  assert.equal(status.reviewer.configured, false);
  assert.match(status.text, /Policy: auto_review\.ai\.provider auto \(using defaults; no auto_review section\)\./);
  assert.doesNotMatch(status.text, /hooks do not trigger auto-review/);
});
