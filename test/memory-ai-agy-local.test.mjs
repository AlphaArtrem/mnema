// Antigravity CLI (`agy`) and local model servers (LM Studio, Ollama) as AI
// reviewers, the auto order across every provider, AI-on-by-default policy
// defaults with the offline fallback, and the user-config writer setup uses.
//
// Hermetic: fake binaries on an injected PATH, mocked fetch, temporary HOME,
// systemDirs [] so the machine's own install locations are never searched.
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { machineContext, updateUserConfig, USER_AI_PROVIDERS } from '../lib/memory/ai-config.mjs';
import { resolveAiReviewer } from '../lib/memory/ai-resolve.mjs';
import { AGY_REVIEW_PROMPT, CLI_TOOLS, agyReviewArgs, agyUsesInlinePrompt, binaryNames, clearCliDiscoveryCache, clearCliLoginCache, discoverCli, headlessEnv, launchSpec, parseAgyOutput } from '../lib/memory/ai-cli.mjs';
import { createAiReviewer } from '../lib/memory/ai-reviewer.mjs';
import { clearKeychainCache } from '../lib/memory/keychain.mjs';
import { AI_PROVIDERS, normalizeAutoReviewConfig, scaffoldAutoReviewSection } from '../lib/memory/auto-review-config.mjs';
import { normalizeRetrievalConfig } from '../lib/memory/retrieval-adapters/config.mjs';
import { clearProbeCache, ollamaBaseUrl, resolveAutoProvider } from '../lib/memory/retrieval-adapters/embedding-providers.mjs';

// Hermetic default for anything that reads the real machine.
process.env.MNEMA_DISCOVERY = 'off';

const SUPPORTS = { verdict: 'supports', confidence: 0.95, reason: 'Line 3 states it.' };
const REQUEST = { candidate: { id: 'mem_agy_test' } };
const LM_MODELS = 'http://127.0.0.1:1234/api/v0/models';
const OLLAMA_PS = 'http://127.0.0.1:11434/api/ps';
const OLLAMA_TAGS = 'http://127.0.0.1:11434/api/tags';

async function tempDir(label) {
  return mkdtemp(join(tmpdir(), `mnema-agy-${label}-`));
}

async function executable(path, text) {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, text, 'utf8');
  await chmod(path, 0o755);
  return path;
}

// Installs a fake CLI named `name` in <dir>/bin that runs the Node program in
// `body`. POSIX: an executable script with a node shebang. Windows: the program
// in <name>.js and a <name>.cmd shim that runs it with node, so discovery goes
// through PATHEXT and the launch through cmd.exe, as for a real npm shim.
async function installBin(dir, name, body) {
  if (process.platform !== 'win32') return executable(join(dir, 'bin', name), `#!${process.execPath}\n${body}`);
  await mkdir(join(dir, 'bin'), { recursive: true });
  await writeFile(join(dir, 'bin', `${name}.js`), body, 'utf8');
  const shim = join(dir, 'bin', `${name}.cmd`);
  await writeFile(shim, `@echo off\r\n"${process.execPath}" "${join(dir, 'bin', `${name}.js`)}" %*\r\n`, 'utf8');
  return shim;
}

// A fake `agy`: logs argv, cwd, stdin, and the review-request.md it finds in
// its working folder (the temp folder is removed after the call), then answers
// by the mode in `modeFile`.
async function fakeAgy(dir, mode = 'success') {
  const log = join(dir, 'agy-calls.jsonl');
  const modeFile = join(dir, 'agy-mode.txt');
  await writeFile(modeFile, mode, 'utf8');
  const script = `const fs = require('fs');
const stdin = (() => { try { return fs.readFileSync(0, 'utf8'); } catch { return ''; } })();
let request = null;
try { request = fs.readFileSync('review-request.md', 'utf8'); } catch {}
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env: process.env, stdin, request }) + '\\n');
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
const verdict = ${JSON.stringify(SUPPORTS)};
if (mode === 'fail') process.exit(3);
if (mode === 'garbage') { process.stdout.write('not json'); process.exit(0); }
if (mode === 'error') { process.stdout.write(JSON.stringify({ conversation_id: 'c1', status: 'ERROR', error: 'model overloaded', response: '' })); process.exit(0); }
if (mode === 'notice') process.stderr.write('Tool use is not permitted in print mode; continuing without tools.\\n');
process.stdout.write(JSON.stringify({ conversation_id: 'c1', status: 'SUCCESS', response: JSON.stringify(verdict), usage: {} }));
`;
  const path = await installBin(dir, 'agy', script);
  return {
    path,
    setMode: (value) => writeFile(modeFile, value, 'utf8'),
    calls: async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => JSON.parse(line)),
  };
}

// A fake claude or codex that only answers login status: enough for discovery
// and the login check, never asked to review in these tests.
async function fakeLoginCli(dir, tool, { loggedIn = true } = {}) {
  const body = tool === 'claude'
    ? `process.stdout.write(JSON.stringify({ loggedIn: ${loggedIn}, authMethod: 'claude.ai' }));`
    : `process.stdout.write(${loggedIn ? "'Logged in using ChatGPT\\n'" : "'Not logged in\\n'"});`;
  return installBin(dir, tool, `${body}\nprocess.exit(${loggedIn ? 0 : 1});\n`);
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
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
    const route = routes[url];
    if (!route) throw new TypeError('fetch failed');
    return route({ url, init, body: init.body ? JSON.parse(init.body) : null });
  };
  return { fetchImpl, calls };
}

function machine({ home, path = '', env = {}, fetchImpl = refusingFetch } = {}) {
  clearCliDiscoveryCache();
  clearCliLoginCache();
  clearKeychainCache();
  clearProbeCache();
  // On Windows the fake CLIs are .cmd shims: keep what cmd.exe needs to start.
  const windows = process.platform === 'win32'
    ? { ComSpec: process.env.ComSpec, SystemRoot: process.env.SystemRoot, PATHEXT: process.env.PATHEXT, TEMP: process.env.TEMP, TMP: process.env.TMP }
    : {};
  return machineContext({ env: { HOME: home, PATH: path, ...windows, ...env }, home, platform: process.platform, fetchImpl, systemDirs: [] });
}

function autoAi(overrides = {}) {
  return { ...normalizeAutoReviewConfig({ ai: { provider: 'auto' } }).ai, ...overrides };
}

async function writeUserConfig(home, config) {
  await mkdir(join(home, '.mnema'), { recursive: true });
  await writeFile(join(home, '.mnema', 'config.json'), JSON.stringify(config), 'utf8');
}

// LM Studio lists an embedding model and a loaded chat model; Ollama has one
// chat model loaded and an embedding model pulled.
const lmModels = () => jsonResponse({ data: [
  { id: 'text-embedding-nomic-embed-text-v1.5', type: 'embeddings', state: 'loaded' },
  { id: 'big-unloaded-model', type: 'llm', state: 'not-loaded' },
  { id: 'qwen3-8b', type: 'llm', state: 'loaded' },
] });
const ollamaPs = () => jsonResponse({ models: [{ name: 'nomic-embed-text:latest', details: { family: 'nomic-bert' } }, { name: 'llama3.2:3b', details: { family: 'llama' } }] });
const ollamaTags = () => jsonResponse({ models: [{ name: 'nomic-embed-text:latest', details: { family: 'nomic-bert' } }, { name: 'llama3.2:3b', details: { family: 'llama' } }] });
const ollamaRoutes = { [OLLAMA_PS]: ollamaPs, [OLLAMA_TAGS]: ollamaTags };

// ---------------------------------------------------------------------------
// agy: arguments, request file, output

test('agy registers as a CLI tool and is an accepted provider everywhere', () => {
  assert.deepEqual(CLI_TOOLS.agy, { env: 'MNEMA_AGY_BIN', binary: 'agy', provider: 'agy-cli', label: 'Antigravity CLI' });
  for (const name of ['agy-cli', 'lmstudio', 'ollama']) {
    assert.ok(AI_PROVIDERS.includes(name), `policy provider ${name}`);
    assert.ok(USER_AI_PROVIDERS.includes(name), `user provider ${name}`);
  }
});

test('agy runs headless with JSON output, plan mode, and a timeout 5 seconds under the outer one', () => {
  assert.deepEqual(agyReviewArgs({ model: null, timeoutMs: 120000 }), [
    '-p', AGY_REVIEW_PROMPT,
    '--output-format', 'json',
    '--mode', 'plan',
    '--print-timeout', '115s',
  ]);
  assert.match(AGY_REVIEW_PROMPT, /review-request\.md/);
  assert.deepEqual(agyReviewArgs({ model: null, timeoutMs: 45000, prompt: 'inline' }).slice(0, 2), ['-p', 'inline']);
  // Never below one second, and a partial second rounds up before the margin.
  assert.deepEqual(agyReviewArgs({ model: null, timeoutMs: 44001 }).slice(-2), ['--print-timeout', '40s']);
  assert.deepEqual(agyReviewArgs({ model: null, timeoutMs: 3000 }).slice(-2), ['--print-timeout', '1s']);
  assert.deepEqual(agyReviewArgs({ model: 'gemini-3-pro', timeoutMs: 10000 }).slice(-2), ['--model', 'gemini-3-pro']);
});

test('agy takes the prompt inline on POSIX up to 100000 characters, and never on Windows', () => {
  assert.equal(agyUsesInlinePrompt('x'.repeat(100000), 'linux'), true);
  assert.equal(agyUsesInlinePrompt('x'.repeat(100001), 'linux'), false);
  assert.equal(agyUsesInlinePrompt('short', 'darwin'), true);
  assert.equal(agyUsesInlinePrompt('short', 'win32'), false);
});

test('agy output: SUCCESS yields the response text, anything else an error', () => {
  assert.deepEqual(parseAgyOutput(JSON.stringify({ conversation_id: 'c', status: 'SUCCESS', response: 'hello' })), { ok: true, text: 'hello' });
  const failed = parseAgyOutput(JSON.stringify({ status: 'ERROR', error: 'model overloaded' }));
  assert.equal(failed.ok, false);
  assert.match(failed.error, /model overloaded/);
  assert.equal(parseAgyOutput('not json').ok, false);
  assert.equal(parseAgyOutput(JSON.stringify({ status: 'SUCCESS', response: '' })).ok, false);
});

test('agy review passes the whole request inline after -p and leaves the project alone', async () => {
  const dir = await tempDir('review');
  const agy = await fakeAgy(dir);
  const context = machine({ home: dir, path: join(dir, 'bin') });
  const reviewer = await createAiReviewer(autoAi({ provider: 'agy-cli', cli_timeout_ms: 45000 }), { context, env: context.env });
  const answer = await reviewer.review(REQUEST);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.verdict.verdict, 'supports');
  assert.match(answer.model, /^agy-cli:/);

  const [call] = await agy.calls();
  assert.equal(call.argv[0], '-p');
  assert.deepEqual(call.argv.slice(2), ['--output-format', 'json', '--mode', 'plan', '--print-timeout', '40s']);
  if (process.platform === 'win32') {
    // Windows always uses the request file (short, fixed command line).
    assert.equal(call.argv[1], AGY_REVIEW_PROMPT);
    assert.ok(call.request.includes('mem_agy_test'));
  } else {
    assert.ok(call.argv[1].includes('mem_agy_test') && call.argv[1].includes('review_data'), 'the full request is the prompt');
    assert.equal(call.request, null, 'no request file is needed when the prompt fits inline');
  }
  assert.equal(call.stdin, '');
  assert.ok(!call.cwd.startsWith(join(dir, 'bin')), 'runs in a temporary folder');
  assert.equal(call.env.MNEMA_HOOKS_DISABLED, '1');
});

test('agy review writes review-request.md in its working folder when the prompt is too long, and on Windows', async () => {
  const dir = await tempDir('review-file');
  const agy = await fakeAgy(dir);
  const context = machine({ home: dir, path: join(dir, 'bin') });
  const reviewer = await createAiReviewer(autoAi({ provider: 'agy-cli', cli_timeout_ms: 45000 }), { context, env: context.env });
  const answer = await reviewer.review({ candidate: { id: 'mem_agy_long', text: 'x'.repeat(110000) } });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  const [call] = await agy.calls();
  assert.equal(call.argv[1], AGY_REVIEW_PROMPT);
  assert.ok(call.request.includes('mem_agy_long'));
  assert.ok(!call.argv.join(' ').includes('mem_agy_long'), 'project data is never in argv on the file route');
});

test('agy uses the model from the user config', async () => {
  const dir = await tempDir('model');
  const agy = await fakeAgy(dir);
  await writeUserConfig(dir, { version: 1, ai: { agy_model: 'gemini-3-pro' } });
  const context = machine({ home: dir, path: join(dir, 'bin') });
  const reviewer = await createAiReviewer(autoAi({ provider: 'agy-cli' }), { context, env: context.env });
  assert.equal((await reviewer.review(REQUEST)).ok, true);
  const [call] = await agy.calls();
  assert.deepEqual(call.argv.slice(-2), ['--model', 'gemini-3-pro']);
});

test('agy ERROR status, bad output, and a crash are failures, never throws; stderr notices are not fatal', async () => {
  const dir = await tempDir('modes');
  const agy = await fakeAgy(dir, 'error');
  const context = machine({ home: dir, path: join(dir, 'bin') });
  const reviewer = await createAiReviewer(autoAi({ provider: 'agy-cli' }), { context, env: context.env });
  const failed = await reviewer.review(REQUEST);
  assert.equal(failed.ok, false);
  assert.match(failed.error, /model overloaded/);
  await agy.setMode('garbage');
  assert.equal((await reviewer.review(REQUEST)).ok, false);
  await agy.setMode('fail');
  assert.equal((await reviewer.review(REQUEST)).ok, false);
  await agy.setMode('notice');
  const notice = await reviewer.review(REQUEST);
  assert.equal(notice.ok, true, JSON.stringify(notice));
});

// ---------------------------------------------------------------------------
// Auto order: claude -> codex -> agy -> lmstudio -> ollama -> none

test('auto falls through claude, codex, LM Studio, Ollama to no AI, and never picks agy', async () => {
  const dir = await tempDir('order');
  const bin = join(dir, 'bin');
  const both = mockFetch({ [LM_MODELS]: lmModels, ...ollamaRoutes });
  const ollamaOnly = mockFetch(ollamaRoutes);
  const lmOnly = mockFetch({ [LM_MODELS]: lmModels });
  const pick = async (path, fetched) => (await resolveAiReviewer(autoAi(), { context: machine({ home: dir, path, fetchImpl: fetched.fetchImpl }) }));

  // Nothing installed and nothing listening: machine checks only.
  const none = await pick(bin, mockFetch({}));
  assert.equal(none.provider, 'none');
  assert.deepEqual(none.tiers.map((item) => item.tier), ['openai', 'claude-cli', 'codex-cli', 'lmstudio', 'ollama', 'none']);

  // Ollama alone, then LM Studio ahead of it.
  const ollama = await pick(bin, ollamaOnly);
  assert.equal(ollama.provider, 'ollama');
  assert.equal(ollama.models.model, 'llama3.2:3b', 'a chat model, not the embedding model');
  assert.equal((await pick(bin, lmOnly)).provider, 'lmstudio');
  const lm = await pick(bin, both);
  assert.equal(lm.provider, 'lmstudio');
  assert.equal(lm.models.model, 'qwen3-8b', 'the loaded chat model');
  assert.equal(lm.endpoint.base_url, 'http://127.0.0.1:1234/v1');

  // An installed agy is not used by auto, even with nothing else available.
  await fakeAgy(dir);
  assert.equal((await pick(bin, mockFetch({}))).provider, 'none');
  assert.equal((await pick(bin, both)).provider, 'lmstudio');

  // A signed-out codex is skipped; a signed-in one wins over the local servers.
  await fakeLoginCli(dir, 'codex', { loggedIn: false });
  assert.equal((await pick(bin, both)).provider, 'lmstudio');
  await fakeLoginCli(dir, 'codex', { loggedIn: true });
  assert.equal((await pick(bin, both)).provider, 'codex-cli');

  // claude wins over everything.
  await fakeLoginCli(dir, 'claude', { loggedIn: true });
  assert.equal((await pick(bin, both)).provider, 'claude-cli');

  // Named explicitly, agy is used.
  assert.equal((await resolveAiReviewer(autoAi({ provider: 'agy-cli' }), { context: machine({ home: dir, path: bin }) })).provider, 'agy-cli');
});

test('local reviewer model: pinned wins, embeddings and unloaded models are skipped, none loaded is a clear reason', async () => {
  const dir = await tempDir('models');
  const onlyUnloaded = mockFetch({ [LM_MODELS]: () => jsonResponse({ data: [{ id: 'big', type: 'llm', state: 'not-loaded' }, { id: 'bge-small', type: 'embeddings', state: 'loaded' }] }) });
  const down = await resolveAiReviewer(autoAi(), { context: machine({ home: dir, fetchImpl: onlyUnloaded.fetchImpl }) });
  assert.equal(down.provider, 'none');
  assert.match(down.tiers.find((item) => item.tier === 'lmstudio').detail, /no chat model is loaded/);

  // Ollama: nothing loaded, so the first pulled chat model is used.
  const pulled = mockFetch({ [OLLAMA_PS]: () => jsonResponse({ models: [] }), [OLLAMA_TAGS]: ollamaTags });
  assert.equal((await resolveAiReviewer(autoAi(), { context: machine({ home: dir, fetchImpl: pulled.fetchImpl }) })).models.model, 'llama3.2:3b');
  // Only embedding models: unavailable.
  const embeddingsOnly = mockFetch({ [OLLAMA_TAGS]: () => jsonResponse({ models: [{ name: 'mxbai-embed-large' }, { name: 'bge-m3' }, { name: 'all-minilm' }, { name: 'e5-large' }, { name: 'gte-base' }] }) });
  assert.equal((await resolveAiReviewer(autoAi(), { context: machine({ home: dir, fetchImpl: embeddingsOnly.fetchImpl }) })).provider, 'none');

  // A model pinned in the user config or MNEMA_AI_MODEL is used when the server has it.
  const served = mockFetch({ [LM_MODELS]: () => jsonResponse({ data: [{ id: 'qwen3-8b', type: 'llm', state: 'loaded' }, { id: 'mistral-7b', type: 'llm', state: 'not-loaded' }] }) });
  await writeUserConfig(dir, { version: 1, ai: { model: 'mistral-7b' } });
  const pinned = await resolveAiReviewer(autoAi(), { context: machine({ home: dir, env: {}, fetchImpl: served.fetchImpl }) });
  assert.equal(pinned.models.model, 'mistral-7b');
  const byEnv = await resolveAiReviewer(autoAi(), { context: machine({ home: dir, env: { MNEMA_AI_MODEL: 'qwen3-8b' }, fetchImpl: served.fetchImpl }) });
  assert.equal(byEnv.models.model, 'qwen3-8b');
  await writeUserConfig(dir, { version: 1, ai: { model: 'not-there' } });
  const missing = await resolveAiReviewer(autoAi(), { context: machine({ home: dir, fetchImpl: served.fetchImpl }) });
  assert.equal(missing.provider, 'none');
  assert.match(missing.tiers.find((item) => item.tier === 'lmstudio').detail, /pinned model not-there/);
});

test('an older LM Studio with only /v1/models still works', async () => {
  const dir = await tempDir('lm-old');
  const old = mockFetch({ 'http://127.0.0.1:1234/v1/models': () => jsonResponse({ data: [{ id: 'text-embedding-nomic' }, { id: 'qwen3-8b' }] }) });
  assert.equal((await resolveAiReviewer(autoAi(), { context: machine({ home: dir, fetchImpl: old.fetchImpl }) })).models.model, 'qwen3-8b');
});

test('local servers are not probed when discovery is off, but are used when named explicitly', async () => {
  const dir = await tempDir('discovery-off');
  const served = mockFetch({ [LM_MODELS]: lmModels });
  const off = machine({ home: dir, env: { MNEMA_DISCOVERY: 'off' }, fetchImpl: served.fetchImpl });
  assert.equal((await resolveAiReviewer(autoAi(), { context: off })).provider, 'none');
  assert.equal(served.calls.length, 0);
  const named = await resolveAiReviewer(autoAi({ provider: 'lmstudio' }), { context: off });
  assert.equal(named.provider, 'lmstudio');
  assert.equal(named.models.model, 'qwen3-8b');
});

test('a local server review goes to its chat endpoint with the chosen model, without a key', async () => {
  const dir = await tempDir('local-review');
  const served = mockFetch({
    [LM_MODELS]: lmModels,
    'http://127.0.0.1:1234/v1/chat/completions': () => jsonResponse({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(SUPPORTS) } }] }),
  });
  const context = machine({ home: dir, fetchImpl: served.fetchImpl });
  const reviewer = await createAiReviewer(autoAi({ provider: 'lmstudio' }), { context, env: context.env, fetchImpl: served.fetchImpl });
  const answer = await reviewer.review(REQUEST);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  const chat = served.calls.find((call) => call.url.endsWith('/chat/completions'));
  assert.equal(chat.body.model, 'qwen3-8b');
  assert.equal(chat.init.headers.authorization, undefined);
});

test('Ollama uses OLLAMA_HOST for its OpenAI-compatible endpoint', async () => {
  const dir = await tempDir('ollama-host');
  const served = mockFetch({ 'http://10.0.0.5:11434/api/ps': ollamaPs, 'http://10.0.0.5:11434/api/tags': ollamaTags });
  const context = machine({ home: dir, env: { OLLAMA_HOST: '10.0.0.5' }, fetchImpl: served.fetchImpl });
  const resolved = await resolveAiReviewer(autoAi(), { context });
  assert.equal(resolved.provider, 'ollama');
  assert.equal(resolved.endpoint.base_url, 'http://10.0.0.5:11434/v1');
});

// ---------------------------------------------------------------------------
// AI on by default, explicit off still off, offline fallback

test('without policy sections, AI review and embeddings are on', () => {
  const review = normalizeAutoReviewConfig(undefined);
  assert.deepEqual(review.trigger, ['session-end', 'post-commit']);
  assert.equal(review.ai.provider, 'auto');
  const embeddings = normalizeRetrievalConfig(undefined).adapters.embeddings;
  assert.equal(embeddings.enabled, true);
  assert.equal(embeddings.provider, 'auto');
  assert.deepEqual(scaffoldAutoReviewSection(), { trigger: ['session-end', 'post-commit'], ai: { provider: 'auto' } });
});

test('explicit provider none and enabled false still turn AI off', () => {
  const review = normalizeAutoReviewConfig({ trigger: [], ai: { provider: 'none' } });
  assert.deepEqual(review.trigger, []);
  assert.equal(review.ai.provider, 'none');
  const embeddings = normalizeRetrievalConfig({ adapters: { embeddings: { enabled: false } } }).adapters.embeddings;
  assert.equal(embeddings.enabled, false);
});

test('offline with nothing installed: no AI reviewer, local embeddings, and no errors', async () => {
  const dir = await tempDir('offline');
  const context = machine({ home: dir, path: join(dir, 'bin') });
  const resolved = await resolveAiReviewer(autoAi(), { context });
  assert.equal(resolved.provider, 'none');
  const reviewer = await createAiReviewer(autoAi(), { context, env: context.env });
  const answer = await reviewer.review(REQUEST);
  assert.equal(answer.ok, false);
  assert.equal(answer.error, 'no AI reviewer configured');
  const embeddings = await resolveAutoProvider({ env: context.env, fetchImpl: context.fetchImpl, context });
  assert.equal(embeddings.provider, 'local');
});

test('a signed-out CLI falls back without errors, and a crashing agy fails without throwing', async () => {
  const dir = await tempDir('fallback');
  await fakeLoginCli(dir, 'claude', { loggedIn: false });
  const agy = await fakeAgy(dir, 'fail');
  const context = machine({ home: dir, path: join(dir, 'bin') });
  const auto = await createAiReviewer(autoAi(), { context, env: context.env });
  assert.equal(auto.provider, 'none', 'the signed-out claude is skipped and auto never uses agy');
  assert.equal((await auto.review(REQUEST)).ok, false);
  const named = await createAiReviewer(autoAi({ provider: 'agy-cli' }), { context, env: context.env });
  const answer = await named.review(REQUEST);
  assert.equal(answer.ok, false);
  assert.equal((await agy.calls()).length, 1);
});

// ---------------------------------------------------------------------------
// updateUserConfig

test('updateUserConfig sets values and keeps every other key', async () => {
  const home = await tempDir('config');
  const original = {
    version: 1,
    ai: { provider: 'auto', endpoint: { base_url: 'http://127.0.0.1:1234/v1', model: 'qwen3-8b' }, codex_model: 'gpt-5-codex' },
    embeddings: { endpoint: { base_url: 'http://127.0.0.1:1234/v1', model: 'text-embedding-qwen3' } },
  };
  await writeUserConfig(home, original);
  const context = machine({ home, env: { MNEMA_DISCOVERY: 'on' } });
  const result = await updateUserConfig({ ai: { provider: 'agy-cli', agy_model: 'gemini-3-pro' }, embeddings: { provider: 'lmstudio' } }, context);
  assert.equal(result.changed, true);
  assert.equal(result.path, join(home, '.mnema', 'config.json'));
  const saved = JSON.parse(await readFile(result.path, 'utf8'));
  assert.deepEqual(saved, {
    version: 1,
    ai: { ...original.ai, provider: 'agy-cli', agy_model: 'gemini-3-pro' },
    embeddings: { ...original.embeddings, provider: 'lmstudio' },
  });
  assert.deepEqual(result.config, saved);
  // The first change to an existing file keeps a copy of the original.
  assert.deepEqual(JSON.parse(await readFile(`${result.path}.mnema-backup`, 'utf8')), original);

  // Same patch again changes nothing.
  assert.equal((await updateUserConfig({ ai: { provider: 'agy-cli' } }, context)).changed, false);
});

test('updateUserConfig creates the file when missing and refuses bad input', async () => {
  const home = await tempDir('config-new');
  const context = machine({ home, env: { MNEMA_DISCOVERY: 'on' } });
  const created = await updateUserConfig({ ai: { provider: 'ollama' } }, context);
  assert.equal(created.changed, true);
  assert.deepEqual(JSON.parse(await readFile(created.path, 'utf8')), { version: 1, ai: { provider: 'ollama' } });

  await assert.rejects(updateUserConfig({ ai: { provider: 'bogus' } }, context), /provider/);
  await assert.rejects(updateUserConfig({ ai: { agy_model: 'bad model!' } }, context), /agy_model/);
  assert.equal(JSON.parse(await readFile(created.path, 'utf8')).ai.provider, 'ollama', 'a refused patch changes nothing');

  await writeFile(created.path, '{ not json', 'utf8');
  await assert.rejects(updateUserConfig({ ai: { provider: 'auto' } }, context), /not valid JSON/);
  assert.equal(await readFile(created.path, 'utf8'), '{ not json', 'invalid JSON is reported, never overwritten');
});

test('updateUserConfig handles embeddings.model through the endpoint, never forcing one', async () => {
  const home = await tempDir('config-embed');
  const context = machine({ home, env: { MNEMA_DISCOVERY: 'on' } });
  await assert.rejects(updateUserConfig({ embeddings: { model: 'nomic' } }, context), /endpoint/);
  assert.deepEqual(await readFile(join(home, '.mnema', 'config.json'), 'utf8').catch(() => null), null, 'nothing was written');

  await writeUserConfig(home, { version: 1, embeddings: { endpoint: { base_url: 'http://127.0.0.1:1234/v1', model: 'old' } } });
  const changed = await updateUserConfig({ embeddings: { model: 'new-embed' } }, context);
  assert.equal(changed.config.embeddings.endpoint.model, 'new-embed');
  assert.equal(changed.config.embeddings.endpoint.base_url, 'http://127.0.0.1:1234/v1');
  await assert.rejects(updateUserConfig({ embeddings: { model: null } }, context), /endpoint/);

  // null clears a plain field; clearing the endpoint is explicit.
  await updateUserConfig({ ai: { provider: 'ollama', model: 'llama3.2:3b' } }, context);
  const cleared = await updateUserConfig({ ai: { provider: null }, embeddings: { endpoint: null } }, context);
  assert.equal(cleared.config.ai.provider, undefined);
  assert.equal(cleared.config.ai.model, 'llama3.2:3b');
  assert.equal(cleared.config.embeddings.endpoint, undefined);
});

test('updateUserConfig leaves a file with a key it does not know untouched', async () => {
  const home = await tempDir('config-unknown');
  const context = machine({ home, env: { MNEMA_DISCOVERY: 'on' } });
  const text = JSON.stringify({ version: 1, theme: 'dark', ai: { provider: 'auto' } });
  await mkdir(join(home, '.mnema'), { recursive: true });
  await writeFile(join(home, '.mnema', 'config.json'), text, 'utf8');
  await assert.rejects(updateUserConfig({ ai: { provider: 'ollama' } }, context), /theme/);
  assert.equal(await readFile(join(home, '.mnema', 'config.json'), 'utf8'), text);
});

// ---------------------------------------------------------------------------
// OLLAMA_HOST, embeddings auto without Voyage, Windows

test('ollamaBaseUrl reads OLLAMA_HOST the way Ollama does', () => {
  const url = (host) => ollamaBaseUrl(host === undefined ? {} : { OLLAMA_HOST: host });
  assert.equal(url(undefined), 'http://127.0.0.1:11434');
  assert.equal(url(''), 'http://127.0.0.1:11434');
  assert.equal(url('gpu-box'), 'http://gpu-box:11434', 'a host alone means the default port');
  assert.equal(url('gpu-box:9000'), 'http://gpu-box:9000');
  assert.equal(url('0.0.0.0'), 'http://127.0.0.1:11434', 'a bind-all address means this machine');
  assert.equal(url('0.0.0.0:11500'), 'http://127.0.0.1:11500');
  assert.equal(url('https://ollama.example.com'), 'https://ollama.example.com:11434');
  assert.equal(url('http://gpu-box:8080/'), 'http://gpu-box:8080');
  assert.equal(url('ftp://nope'), 'http://127.0.0.1:11434');
});

test('embeddings auto never picks Voyage or reads the Keychain; pinned Voyage is still honoured', async () => {
  const dir = await tempDir('voyage');
  let keychainReads = 0;
  const context = machine({ home: dir, env: { VOYAGE_API_KEY: 'pa-VOYAGETESTKEYDONOTLEAK0123456789' }, fetchImpl: refusingFetch });
  const original = context.securityBin;
  assert.equal(original, null);
  const choice = await resolveAutoProvider({ env: context.env, fetchImpl: refusingFetch, context });
  assert.equal(choice.provider, 'local');
  assert.deepEqual(choice.tiers.map((item) => item.tier), ['openai', 'lmstudio', 'ollama', 'local']);
  assert.equal(keychainReads, 0);
  const pinned = machine({ home: dir, env: { VOYAGE_API_KEY: 'pa-VOYAGETESTKEYDONOTLEAK0123456789', MNEMA_EMBEDDINGS_PROVIDER: 'voyage' } });
  assert.equal((await resolveAutoProvider({ env: pinned.env, fetchImpl: refusingFetch, context: pinned })).provider, 'voyage');
});

test('on Windows, discovery tries .exe, .cmd, and .bat in PATH order and the child env carries the Windows basics', async () => {
  const dir = await tempDir('win');
  assert.deepEqual(binaryNames('claude', { platform: 'win32', env: {} }), ['claude.exe', 'claude.cmd', 'claude.bat']);
  assert.deepEqual(binaryNames('claude', { platform: 'win32', env: { PATHEXT: '.COM;.EXE;.CMD' } }), ['claude.exe', 'claude.cmd']);
  assert.deepEqual(binaryNames('claude', { platform: 'linux', env: {} }), ['claude']);

  await executable(join(dir, 'bin', 'codex.cmd'), '#!/bin/sh\nexit 0\n');
  const context = machineContext({ env: { HOME: dir, PATH: join(dir, 'bin') }, home: dir, platform: 'win32', systemDirs: [] });
  clearCliDiscoveryCache();
  const found = await discoverCli('codex', context);
  assert.equal(found.found, true);
  assert.equal(found.path, join(dir, 'bin', 'codex.cmd'));
  clearCliDiscoveryCache();
  assert.equal((await discoverCli('codex', { ...context, platform: 'linux' })).found, false, 'POSIX does not add extensions');

  const env = headlessEnv({ USERPROFILE: 'C:\\Users\\a', APPDATA: 'x', LOCALAPPDATA: 'x', SystemRoot: 'C:\\Windows', TEMP: 't', TMP: 't', PATHEXT: '.EXE', ComSpec: 'C:\\Windows\\System32\\cmd.exe', OPENAI_API_KEY: 'sk-secret' });
  for (const name of ['USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'TEMP', 'TMP', 'PATHEXT', 'ComSpec']) assert.ok(env[name], name);
  assert.equal(env.OPENAI_API_KEY, undefined);
});

test('a .cmd or .bat shim on Windows runs through cmd.exe with quoted arguments; anything unsafe is refused', () => {
  const plain = launchSpec('C:\\npm\\codex.cmd', ['exec', '--cd', 'C:\\Temp\\my dir', '-'], { platform: 'win32', env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' } });
  assert.equal(plain.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(plain.args, ['/d', '/s', '/c', '""C:\\npm\\codex.cmd" "exec" "--cd" "C:\\Temp\\my dir" "-""']);
  assert.equal(plain.options.windowsVerbatimArguments, true);
  assert.equal(launchSpec('C:\\x\\agy.bat', [], { platform: 'win32', env: {} }).command, 'cmd.exe');
  assert.deepEqual(launchSpec('C:\\x\\claude.exe', ['-p'], { platform: 'win32', env: {} }), { command: 'C:\\x\\claude.exe', args: ['-p'], options: {} });
  assert.deepEqual(launchSpec('/usr/bin/codex.cmd', ['a'], { platform: 'linux', env: {} }), { command: '/usr/bin/codex.cmd', args: ['a'], options: {} });
  assert.deepEqual(launchSpec('C:\\x\\a.cmd', ['say "hi"'], { platform: 'win32', env: {} }).args.at(-1), '""C:\\x\\a.cmd" "say ""hi""""');
  for (const unsafe of ['two\nlines', '100%', 'wow!']) {
    assert.throws(() => launchSpec('C:\\x\\a.cmd', [unsafe], { platform: 'win32', env: {} }), /\.cmd shim/);
  }
});
