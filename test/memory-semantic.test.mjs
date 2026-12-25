// Phase 15: meaning-based retrieval and AI judgement. Everything runs offline:
// HTTP providers get a mocked fetch, the "semantic" provider is a
// deterministic concept-count command, and the AI reviewer is a stub command.
import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { defaultPolicy, parsePolicyText } from '../lib/memory/policy.mjs';
import { validateMemoryRecords } from '../lib/memory/validate.mjs';
import { storedVerification, verifyRecordEvidence } from '../lib/memory/evidence-verify.mjs';
import { reviewDigest, runAutoReview } from '../lib/memory/auto-review.mjs';
import { checkFreshness, recheckFreshness } from '../lib/memory/freshness.mjs';
import { checkDocsDrift, closeSession, guardAction, memoryReport, searchMemory } from '../lib/memory/operations.mjs';
import { runHook } from '../lib/memory/hooks.mjs';
import { semanticGuardFindings, warmSemanticCache, lexicalAgreement, sameWording } from '../lib/memory/semantic.mjs';
import { stemWord, cacheEntryKey, embedWithCache, readAutoResolution } from '../lib/memory/retrieval-adapters/embeddings.mjs';
import {
  DEFAULT_VOYAGE_MODEL,
  VOYAGE_EMBEDDINGS_URL,
  clearProbeCache,
  createOllamaProvider,
  createOpenAiEmbeddingsProvider,
  createVoyageProvider,
  lmStudioEndpoint,
  resolveAutoProvider,
} from '../lib/memory/retrieval-adapters/embedding-providers.mjs';

// Hermetic: never discover AI CLIs, LM Studio, the user config, or the Keychain
// on the machine running the tests (ai-config.mjs). Tests that exercise
// discovery pass their own environment.
process.env.MNEMA_DISCOVERY = 'off';
const NO_DISCOVERY = Object.freeze({ MNEMA_DISCOVERY: 'off' });

const execFile = promisify(execFileCallback);
const T0 = '2026-09-01T10:00:00Z';
const T1 = '2026-09-05T10:00:00Z';
const NOW = new Date('2026-09-10T12:00:00Z');
const LATER = new Date('2026-09-11T12:00:00Z');
// Shaped like a real key so a leak would be obvious in any output.
const FAKE_VOYAGE_KEY = 'pa-TESTKEYDONOTLEAK0123456789abcdefghij';
const fixtureDir = fromRepoRoot('test', 'fixtures', 'evals', 'fixtures');
const evalDir = fromRepoRoot('test', 'fixtures', 'evals', 'expected');

// ---------------------------------------------------------------------------
// Fixtures

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const name of ['CLAUDE_PROJECT_DIR', 'MNEMA_BIN', 'ANTHROPIC_API_KEY', 'VOYAGE_API_KEY', 'OLLAMA_HOST', 'MNEMA_EMBEDDINGS_PROVIDER']) delete env[name];
  return { ...env, GIT_AUTHOR_DATE: T0, GIT_COMMITTER_DATE: T0, ...extra };
}

async function git(cwd, args) {
  const { stdout } = await execFile('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, env: cleanEnv() });
  return stdout.trim();
}

function record(id, overrides = {}) {
  return {
    schema_version: 'project-memory.event.v1',
    id,
    type: 'script',
    scope: 'project',
    subject: id.replace(/^mem_/, '').replace(/_/g, ' '),
    statement: 'placeholder statement',
    status: 'candidate',
    valid_from: T0,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: 'docs/build.md:3', quote: 'npm run build', observed_at: T0 }],
    confidence: 'medium',
    review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null },
    tags: [],
    created_by: 'agent',
    created_at: T0,
    ...overrides,
  };
}

function accepted(id, overrides = {}) {
  return record(id, { status: 'accepted', review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: T0 }, ...overrides });
}

function cites(ref, quote) {
  return [{ kind: 'file', ref, quote, observed_at: T0 }];
}

function toJsonl(records) {
  return records.map((item) => JSON.stringify(item)).join('\n') + (records.length > 0 ? '\n' : '');
}

const DOCS = {
  'docs/build.md': ['# Build', '', 'Run npm run build before every release.', 'The build cache lives in .cache/build and is cleared by scripts/clear-cache.sh.', ''].join('\n'),
  'docs/old.md': ['# Old', 'Export rows with scripts/old-export.sh nightly.', ''].join('\n'),
  'docs/guide.md': ['# Guide', 'Seed the database with scripts/seed.sh first.', ''].join('\n'),
};

// Counts concept groups per text: a stand-in for an embedding model that
// knows synonyms. Reads the groups from the file named by its argument.
const CONCEPT_EMBEDDER = `
import { readFileSync } from 'node:fs';
const concepts = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const input = JSON.parse(readFileSync(0, 'utf8'));
const vector = (text) => {
  const words = String(text).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return concepts.map((stems) => words.filter((word) => stems.some((stem) => word.startsWith(stem))).length);
};
process.stdout.write(JSON.stringify({ vectors: input.texts.map(vector) }));
`;

// AI reviewer stub: answers per request task (candidate review is `review`)
// from ai-verdicts.json and logs what it was asked.
const AI_STUB = `
import { appendFileSync, readFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(0, 'utf8'));
const task = input.request.task ?? 'review';
appendFileSync(new URL('./ai-requests.jsonl', import.meta.url), JSON.stringify({ kind: input.kind, task, high_risk: input.high_risk, request: input.request }) + '\\n');
const verdicts = JSON.parse(readFileSync(new URL('./ai-verdicts.json', import.meta.url), 'utf8'));
process.stdout.write(JSON.stringify(verdicts[task] ?? verdicts.default));
`;

const SUPPORTS = { verdict: 'supports', confidence: 0.95, reason: 'Stub says yes.' };
const CONTRADICTS = { verdict: 'contradicts', confidence: 0.9, reason: 'Stub says they conflict.' };
const INSUFFICIENT = { verdict: 'insufficient', confidence: 0.5, reason: 'Stub cannot tell.' };
const COMMAND_AI = { provider: 'command', command: ['node', 'ai-stub.mjs'] };

function conceptEmbeddings(extra = {}) {
  return { enabled: true, provider: 'command', command: ['node', 'embed.mjs', 'concepts.json'], model: 'concept-stub', ...extra };
}

// A git repository with memory initialized, the cited docs committed, the
// concept embedder and AI stub, and an optional policy, ledger, and inbox.
async function project({ policy, events = [], inbox = [], concepts = [], verdicts = null } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-semantic-'));
  await git(root, ['init', '-q', '-b', 'main']);
  for (const [path, contents] of Object.entries(DOCS)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), contents, 'utf8');
  }
  await git(root, ['add', '-A']);
  await git(root, ['commit', '-q', '-m', 'Add docs']);
  await initMemoryProject(root, { now: new Date(T0) });
  const dir = join(root, '.mnema');
  await writeFile(join(dir, 'events.jsonl'), toJsonl(events), 'utf8');
  await writeFile(join(dir, 'inbox.jsonl'), toJsonl(inbox), 'utf8');
  if (policy) await writeFile(join(dir, 'policy.yaml'), JSON.stringify({ ...defaultPolicy(), ...policy }, null, 2), 'utf8');
  await writeFile(join(root, 'embed.mjs'), CONCEPT_EMBEDDER, 'utf8');
  await writeFile(join(root, 'concepts.json'), JSON.stringify(concepts), 'utf8');
  await writeFile(join(root, 'ai-stub.mjs'), AI_STUB, 'utf8');
  if (verdicts) await setVerdicts(root, verdicts);
  return root;
}

async function setVerdicts(root, verdicts) {
  await writeFile(join(root, 'ai-verdicts.json'), JSON.stringify(verdicts), 'utf8');
}

async function readJsonl(root, name) {
  try {
    return (await readFile(join(root, '.mnema', name), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function aiRequests(root) {
  try {
    return (await readFile(join(root, 'ai-requests.jsonl'), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function readTree(dir) {
  const texts = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) texts.push(await readFile(join(entry.parentPath ?? entry.path, entry.name), 'utf8'));
  }
  return texts.join('\n');
}

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

// A mocked fetch that routes by URL and records every request. `routes` maps
// a URL suffix to a handler (request info -> Response, or throws).
function mockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const call = { url: String(url), method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : null };
    calls.push(call);
    const route = Object.keys(routes).find((suffix) => call.url.endsWith(suffix));
    if (!route) throw new TypeError('fetch failed');
    return routes[route](call, init);
  };
  return { fetchImpl, calls };
}

const refused = () => {
  throw new TypeError('fetch failed');
};

// A deterministic two-number vector per text, so mocked providers are stable.
function fakeVector(text) {
  return [String(text).length % 7 + 1, (String(text).match(/e/g) ?? []).length + 1];
}

function ollamaRoutes({ models = ['nomic-embed-text:latest'], embed } = {}) {
  return {
    '/api/tags': () => jsonResponse({ models: models.map((name) => ({ name, model: name })) }),
    '/api/embed': embed ?? ((call) => jsonResponse({ model: call.body.model, embeddings: call.body.input.map(fakeVector) })),
  };
}

async function withGlobalFetch(fetchImpl, task) {
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  clearProbeCache();
  try {
    return await task();
  } finally {
    globalThis.fetch = original;
    clearProbeCache();
  }
}

async function withEnv(values, task) {
  const saved = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return await task();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

// The retrieval-eval corpus as a memory project.
async function corpusProject(retrieval) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-semantic-eval-'));
  await initMemoryProject(root, { now: new Date(T0) });
  const records = (await readFile(join(fixtureDir, 'retrieval-eval.events.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  await writeFile(join(root, '.mnema', 'events.jsonl'), toJsonl(records.filter((item) => item.status !== 'candidate')), 'utf8');
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), toJsonl(records.filter((item) => item.status === 'candidate')), 'utf8');
  if (retrieval) await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify({ version: 1, retrieval }, null, 2), 'utf8');
  return { root, records };
}

// ---------------------------------------------------------------------------
// Providers

test('auto picks ollama, then local (never voyage), and search falls back to local when ollama fails', async () => {
  const down = mockFetch({});
  assert.deepEqual((await resolveAutoProvider({ env: NO_DISCOVERY, fetchImpl: down.fetchImpl })).provider, 'local');
  assert.equal((await resolveAutoProvider({ env: { ...NO_DISCOVERY, VOYAGE_API_KEY: FAKE_VOYAGE_KEY }, fetchImpl: down.fetchImpl })).provider, 'local', 'a Voyage key alone is not consent to send text there');
  assert.equal((await resolveAutoProvider({ env: { ...NO_DISCOVERY, VOYAGE_API_KEY: FAKE_VOYAGE_KEY, MNEMA_EMBEDDINGS_PROVIDER: 'voyage' }, fetchImpl: down.fetchImpl })).provider, 'voyage');
  const up = mockFetch(ollamaRoutes());
  const chosen = await resolveAutoProvider({ env: { ...NO_DISCOVERY, VOYAGE_API_KEY: FAKE_VOYAGE_KEY }, fetchImpl: up.fetchImpl });
  assert.equal(chosen.provider, 'ollama');
  assert.equal(up.calls[0].url, 'http://127.0.0.1:11434/api/tags');
  const unpulled = await resolveAutoProvider({ env: NO_DISCOVERY, fetchImpl: mockFetch(ollamaRoutes({ models: ['llama3:8b'] })).fetchImpl });
  assert.equal(unpulled.provider, 'local');
  assert.match(unpulled.reason, /nomic-embed-text is not pulled/);
  assert.equal((await resolveAutoProvider({ env: { ...NO_DISCOVERY, MNEMA_EMBEDDINGS_PROVIDER: 'local' }, fetchImpl: up.fetchImpl })).provider, 'local');

  // The probe is cached per process: a second resolution makes no request.
  const cached = mockFetch(ollamaRoutes());
  await resolveAutoProvider({ env: NO_DISCOVERY, fetchImpl: cached.fetchImpl });
  await resolveAutoProvider({ env: NO_DISCOVERY, fetchImpl: cached.fetchImpl });
  assert.equal(cached.calls.length, 1);

  // A hanging ollama costs at most the probe timeout.
  const hanging = (url, init) => new Promise((resolvePromise, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
  const started = Date.now();
  const slow = await resolveAutoProvider({ env: NO_DISCOVERY, fetchImpl: hanging, probeTimeoutMs: 50 });
  assert.equal(slow.provider, 'local');
  assert.match(slow.reason, /did not answer within 50ms/);
  assert.ok(Date.now() - started < 1000);

  // Search: ollama answers the probe but fails to embed, so the session falls
  // back to local, the results stay correct, and the resolution is recorded.
  const { root } = await corpusProject({ adapters: { embeddings: { enabled: true, provider: 'auto', max_retries: 0 } } });
  const failing = mockFetch(ollamaRoutes({ embed: () => jsonResponse({ error: 'boom' }, 500) }));
  const result = await withEnv({ VOYAGE_API_KEY: undefined, MNEMA_EMBEDDINGS_PROVIDER: undefined, OLLAMA_HOST: undefined }, () => withGlobalFetch(failing.fetchImpl, () => searchMemory(root, 'cache invalidation', { explain: true })));
  assert.equal(result.ok, true);
  const embeddings = result.retrieval.adapters.find((adapter) => adapter.name === 'embeddings');
  assert.equal(embeddings.status, 'used');
  assert.match(embeddings.detail, /^auto: ollama provider \(nomic-embed-text\)/);
  assert.match(embeddings.notes.join(' '), /ollama failed \(ollama: status 500 \(unknown_error\) after 1 attempt\(s\)\); fell back to the local provider/);
  assert.equal(result.records[0].id, 'mem_retrieval_0002');
  assert.equal((await readAutoResolution(root)).provider, 'ollama');

  // With nothing reachable and no key, auto is the offline local provider.
  const offline = await withEnv({ VOYAGE_API_KEY: undefined, MNEMA_EMBEDDINGS_PROVIDER: undefined }, () => withGlobalFetch(down.fetchImpl, () => searchMemory(root, 'migrating the schema', { explain: true })));
  assert.match(offline.retrieval.adapters.find((adapter) => adapter.name === 'embeddings').detail, /^auto: local hashed-token provider/);
  assert.equal(offline.records[0].id, 'mem_retrieval_0003');
});

test('ollama and voyage send the documented request shapes, batch, retry, and cap', async () => {
  const ollama = mockFetch(ollamaRoutes());
  const provider = createOllamaProvider({ batch_size: 2, timeout_ms: 1000, max_retries: 0 }, { env: { OLLAMA_HOST: 'localhost:9999' }, fetchImpl: ollama.fetchImpl });
  const texts = ['one', 'two', 'three', 'four', `token sk-ant-api03-${'x'.repeat(40)} here`];
  const vectors = await provider.embed(texts);
  assert.equal(vectors.length, 5);
  assert.equal(ollama.calls.length, 3, 'five texts in batches of two');
  assert.equal(ollama.calls[0].url, 'http://localhost:9999/api/embed');
  assert.equal(ollama.calls[0].method, 'POST');
  assert.deepEqual(ollama.calls[0].body, { model: 'nomic-embed-text', input: ['search_document: one', 'search_document: two'], truncate: true });
  assert.deepEqual(ollama.calls[2].body.input, ['search_document: [withheld: possible secret]'], 'a secret-looking line is never sent');
  await provider.embed(['find it'], { inputType: 'query' });
  assert.deepEqual(ollama.calls.at(-1).body.input, ['search_query: find it']);
  assert.equal(provider.key, 'ollama:nomic-embed-text');

  const voyage = mockFetch({
    '/v1/embeddings': (call) => jsonResponse({
      object: 'list',
      data: call.body.input.map((text, index) => ({ object: 'embedding', embedding: [index + 1, text.length], index })).reverse(),
      model: call.body.model,
      usage: { total_tokens: 3 },
    }),
  });
  const voyageProvider = createVoyageProvider({ timeout_ms: 1000, max_retries: 0 }, { env: { VOYAGE_API_KEY: FAKE_VOYAGE_KEY }, fetchImpl: voyage.fetchImpl });
  assert.deepEqual(await voyageProvider.embed(['a', 'bb']), [[1, 1], [2, 2]], 'data is put back in index order');
  assert.equal(voyage.calls[0].url, VOYAGE_EMBEDDINGS_URL);
  assert.equal(voyage.calls[0].headers.authorization, `Bearer ${FAKE_VOYAGE_KEY}`);
  assert.deepEqual(voyage.calls[0].body, { input: ['a', 'bb'], model: DEFAULT_VOYAGE_MODEL, input_type: 'document', truncation: true });
  await voyageProvider.embed(['q'], { inputType: 'query' });
  assert.equal(voyage.calls.at(-1).body.input_type, 'query');
  assert.equal(DEFAULT_VOYAGE_MODEL, 'voyage-4');

  // Retries: a retryable status is retried within max_retries, others are not.
  let attempts = 0;
  const waits = [];
  const flaky = createVoyageProvider({ timeout_ms: 1000, max_retries: 2 }, {
    env: { VOYAGE_API_KEY: FAKE_VOYAGE_KEY },
    sleep: async (ms) => waits.push(ms),
    fetchImpl: async () => {
      attempts += 1;
      return attempts === 1 ? jsonResponse({ error: { type: 'rate_limited' } }, 429, { 'retry-after': '1' }) : jsonResponse({ data: [{ embedding: [1, 2], index: 0 }] });
    },
  });
  assert.deepEqual(await flaky.embed(['x']), [[1, 2]]);
  assert.equal(attempts, 2);
  assert.deepEqual(waits, [1000]);
  const rejecting = createVoyageProvider({ timeout_ms: 1000, max_retries: 2 }, { env: { VOYAGE_API_KEY: FAKE_VOYAGE_KEY }, fetchImpl: async () => jsonResponse({ error: { type: 'invalid_request_error' } }, 400) });
  await assert.rejects(rejecting.embed(['x']), /voyage: status 400 \(invalid_request_error\)$/);

  // Timeouts, wrong counts, and a missing key are errors, never hangs.
  const hanging = createOllamaProvider({ timeout_ms: 100, max_retries: 0 }, { env: {}, fetchImpl: (url, init) => new Promise((resolvePromise, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))) });
  await assert.rejects(hanging.embed(['x']), /ollama: request timed out after 100ms after 1 attempt/);
  const short = createOllamaProvider({ max_retries: 0 }, { env: {}, fetchImpl: async () => jsonResponse({ embeddings: [[1]] }) });
  await assert.rejects(short.embed(['a', 'b']), /ollama returned 1 vectors for 2 texts/);
  await assert.rejects(createVoyageProvider({}, { env: {}, fetchImpl: voyage.fetchImpl }).embed(['x']), /VOYAGE_API_KEY is not set/);
  const budgeted = createOllamaProvider({ timeout_ms: 5000, max_retries: 0 }, { env: {}, fetchImpl: ollama.fetchImpl });
  await assert.rejects(budgeted.embed(['x'], { deadline: Date.now() - 1 }), /time budget reached/);

  // Policy: providers and fields are validated strictly; no key field exists.
  const diagnosticsFor = (embeddings) => parsePolicyText(JSON.stringify({ version: 1, retrieval: { adapters: { embeddings } } })).diagnostics.map((item) => item.code);
  assert.deepEqual(diagnosticsFor({ enabled: true, provider: 'auto' }), []);
  assert.deepEqual(diagnosticsFor({ enabled: true, provider: 'voyage', model: 'voyage-4-lite', batch_size: 128, max_retries: 1 }), []);
  assert.deepEqual(diagnosticsFor({ provider: 'auto', model: 'x' }), ['policy.model']);
  assert.ok(diagnosticsFor({ provider: 'voyage', api_key: 'x' }).includes('policy.unknown_field'), 'there is no field for an API key');
  assert.deepEqual(diagnosticsFor({ batch_size: 0, max_retries: 9 }), ['policy.type', 'policy.type']);
});

test('API keys never reach errors, notes, cache files, or results', async () => {
  const echo = mockFetch({ '/v1/embeddings': (call) => jsonResponse({ error: { type: `bad key ${call.headers.authorization}`, message: call.headers.authorization } }, 401) });
  const provider = createVoyageProvider({ max_retries: 0 }, { env: { VOYAGE_API_KEY: FAKE_VOYAGE_KEY }, fetchImpl: echo.fetchImpl });
  const failure = await provider.embed(['x']).catch((error) => error);
  assert.equal(failure.message, 'voyage: status 401 (unknown_error)');
  const throwing = createVoyageProvider({ max_retries: 0 }, {
    env: { VOYAGE_API_KEY: FAKE_VOYAGE_KEY },
    fetchImpl: async (url, init) => {
      throw new Error(`connect failed for ${init.headers.authorization}`, { cause: init });
    },
  });
  const networkFailure = await throwing.embed(['x']).catch((error) => error);
  assert.equal(networkFailure.message, 'voyage: request failed (network error) after 1 attempt(s)');
  assert.doesNotMatch(`${networkFailure.message} ${networkFailure.stack}`, /TESTKEYDONOTLEAK/);

  // End to end: a pinned voyage resolves from the environment; the key is in
  // no file, note, or result, and a failing call falls back without it.
  const { root } = await corpusProject({ adapters: { embeddings: { enabled: true, provider: 'auto', max_retries: 0 } } });
  const working = mockFetch({ '/v1/embeddings': (call) => jsonResponse({ data: call.body.input.map((text, index) => ({ embedding: fakeVector(text), index })) }) });
  const env = { VOYAGE_API_KEY: FAKE_VOYAGE_KEY, MNEMA_EMBEDDINGS_PROVIDER: 'voyage', OLLAMA_HOST: undefined };
  const ok = await withEnv(env, () => withGlobalFetch(working.fetchImpl, () => searchMemory(root, 'cache invalidation', { explain: true })));
  assert.match(ok.retrieval.adapters.find((adapter) => adapter.name === 'embeddings').detail, /^auto: voyage provider \(voyage-4\)/);
  const failed = await withEnv(env, () => withGlobalFetch(echo.fetchImpl, async () => {
    await rm(join(root, '.mnema', 'cache', 'embeddings', 'voyage.idx.json'));
    await rm(join(root, '.mnema', 'cache', 'embeddings', 'voyage.vec'));
    return searchMemory(root, 'cache invalidation', { explain: true });
  }));
  assert.match(failed.retrieval.adapters.find((adapter) => adapter.name === 'embeddings').notes.join(' '), /voyage failed .*fell back to the local provider/);
  for (const output of [JSON.stringify(ok), JSON.stringify(failed), ok.text, failed.text, await readTree(join(root, '.mnema'))]) {
    assert.doesNotMatch(output, /TESTKEYDONOTLEAK/);
  }
  assert.equal(working.calls.find((call) => call.url === VOYAGE_EMBEDDINGS_URL).headers.authorization, `Bearer ${FAKE_VOYAGE_KEY}`, 'the key only travels in the request header');
});

test('the embedding cache is keyed by provider, model, and text, and a model change invalidates it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mnema-semantic-cache-'));
  await initMemoryProject(root, { now: new Date(T0) });
  const server = mockFetch(ollamaRoutes());
  const embedded = () => server.calls.reduce((total, call) => total + call.body.input.length, 0);
  const modelA = createOllamaProvider({ model: 'embed-a', max_retries: 0 }, { env: {}, fetchImpl: server.fetchImpl });
  const modelB = createOllamaProvider({ model: 'embed-b', max_retries: 0 }, { env: {}, fetchImpl: server.fetchImpl });
  const texts = ['first record', 'second record', 'third record'];

  assert.equal((await embedWithCache(modelA, texts, null, { root })).computed, 3);
  assert.equal((await embedWithCache(modelA, texts, null, { root })).computed, 0, 'unchanged texts are embedded once');
  assert.equal(embedded(), 3);
  const cachePath = join(root, '.mnema', 'cache', 'embeddings', 'ollama.idx.json');
  assert.equal(JSON.parse(await readFile(cachePath, 'utf8')).provider, 'ollama:embed-a');

  const notes = [];
  assert.equal((await embedWithCache(modelB, texts, null, { root, notes })).computed, 3, 'a new model recomputes everything');
  assert.match(notes.join(' '), /different format, provider, or model/);
  assert.equal(JSON.parse(await readFile(cachePath, 'utf8')).provider, 'ollama:embed-b');
  assert.equal((await embedWithCache(modelA, texts, null, { root })).computed, 3, 'switching back recomputes too');
  assert.notEqual(cacheEntryKey(modelA, 'x'), cacheEntryKey(modelB, 'x'));
  assert.equal((await embedWithCache(modelA, [...texts, 'fourth record'], null, { root })).computed, 1, 'only the changed record is embedded');

  // Cache-only reads never compute and report what is missing.
  const only = await embedWithCache(modelA, ['fifth record', 'first record'], null, { root, cacheOnly: true });
  assert.equal(only.missing, 1);
  assert.equal(only.vectors[0], null);
  assert.ok(only.vectors[1] instanceof Float32Array);
  assert.doesNotMatch(await readFile(cachePath, 'utf8'), /first record/, 'record text is not stored, only its hash');
});

// ---------------------------------------------------------------------------
// Request sizing, timeouts, and a warm that never swaps providers

const hangingFetch = (url, init) => new Promise((resolvePromise, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));

test('embedding requests are split by text count and by total characters', async () => {
  const server = mockFetch(ollamaRoutes());
  const provider = createOllamaProvider({ max_retries: 0 }, { env: {}, fetchImpl: server.fetchImpl });
  const sizes = () => server.calls.map((call) => call.body.input.length);

  // Ten 5,000-character texts at the default 16,000-character cap: three per request.
  const texts = Array.from({ length: 10 }, (_, index) => `${index}`.padEnd(5000, 'x'));
  assert.equal((await provider.embed(texts)).length, 10);
  assert.deepEqual(sizes(), [3, 3, 3, 1]);
  assert.ok(server.calls.every((call) => call.body.input.length <= 3));

  // A text over the cap goes alone, between its neighbours, and order is kept.
  server.calls.length = 0;
  const mixed = ['first', 'second', 'y'.repeat(20000), 'third'];
  const vectors = await provider.embed(mixed);
  assert.deepEqual(sizes(), [2, 1, 1]);
  assert.equal(vectors.length, 4);
  assert.deepEqual(vectors[3], fakeVector('search_document: third'));

  // The cap is configurable, and batch_size still caps the count.
  server.calls.length = 0;
  const small = createOllamaProvider({ max_retries: 0, batch_size: 2, batch_max_chars: 1000 }, { env: {}, fetchImpl: server.fetchImpl });
  await small.embed(Array.from({ length: 5 }, () => 'z'.repeat(400)));
  assert.deepEqual(sizes(), [2, 2, 1], 'two 400-character texts fit 1,000; a third would not');
  server.calls.length = 0;
  await small.embed(['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(sizes(), [2, 2, 1], 'batch_size caps the count when the texts are short');
});

test('local servers default to a 60 second request timeout and remote providers to 10 seconds', () => {
  const fetchImpl = async () => jsonResponse({});
  assert.equal(createOllamaProvider({}, { env: {}, fetchImpl }).timeout_ms, 60000);
  assert.equal(createOllamaProvider({ timeout_ms: 5000 }, { env: {}, fetchImpl }).timeout_ms, 5000);
  const lmstudio = createOpenAiEmbeddingsProvider({}, lmStudioEndpoint('http://127.0.0.1:1234/v1', 'embed-m'), { name: 'lmstudio', env: {}, fetchImpl });
  assert.equal(lmstudio.timeout_ms, 60000);
  assert.equal(createOpenAiEmbeddingsProvider({ timeout_ms: 20000 }, lmStudioEndpoint('http://127.0.0.1:1234/v1', 'embed-m'), { name: 'lmstudio', env: {}, fetchImpl }).timeout_ms, 20000);
  const loopback = createOpenAiEmbeddingsProvider({}, lmStudioEndpoint('http://localhost:8080/v1', 'embed-m'), { name: 'openai', env: {}, fetchImpl });
  assert.equal(loopback.timeout_ms, 60000, 'an OpenAI-compatible server on loopback is a local server');
  const remote = createOpenAiEmbeddingsProvider({}, { base_url: 'https://api.example.com/v1', model: 'embed-m', origin: 'https://api.example.com', loopback: false }, { name: 'openai', env: {}, fetchImpl });
  assert.equal(remote.timeout_ms, 10000);
  assert.equal(createVoyageProvider({}, { env: {}, fetchImpl }).timeout_ms, 10000);
});

const WARM_RECORDS = [
  accepted('mem_warm_one', { subject: 'cache policy', statement: 'The build cache is cleared nightly.' }),
  accepted('mem_warm_two', { subject: 'release policy', statement: 'Releases ship on the first Monday.' }),
];
const embeddingsDir = (root) => join(root, '.mnema', 'cache', 'embeddings');

test('embeddings warm stops with the provider error and a hint, keeps the cache, and never uses the local provider', async () => {
  const policy = { retrieval: { adapters: { embeddings: { enabled: true, provider: 'ollama', max_retries: 0, timeout_ms: 100 } } } };
  const root = await project({ policy, events: WARM_RECORDS.slice(0, 1) });
  const working = mockFetch(ollamaRoutes());
  const first = await warmSemanticCache(root, { version: 1, ...policy }, { env: NO_DISCOVERY, fetchImpl: working.fetchImpl, ledger: WARM_RECORDS.slice(0, 1) });
  assert.equal(first.ok, true);
  assert.equal(first.embedded, 1);
  const cachePaths = ['ollama.idx.json', 'ollama.vec'].map((name) => join(embeddingsDir(root), name));
  const readBoth = async () => Promise.all(cachePaths.map((path) => readFile(path)));
  const before = await readBoth();

  const hanging = mockFetch(ollamaRoutes({ embed: hangingFetch }));
  const failed = await warmSemanticCache(root, { version: 1, ...policy }, { env: NO_DISCOVERY, fetchImpl: hanging.fetchImpl, ledger: WARM_RECORDS });
  assert.equal(failed.ok, false);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.provider, 'ollama');
  assert.match(failed.detail, /ollama: request timed out after 100ms after 1 attempt/);
  assert.match(failed.detail, /lower retrieval\.adapters\.embeddings\.batch_size \/ batch_max_chars or raise timeout_ms/);
  assert.equal(failed.embedded, 0);
  assert.deepEqual(await readBoth(), before, 'the existing cache is untouched');
  assert.deepEqual((await readdir(embeddingsDir(root))).sort(), ['ollama.idx.json', 'ollama.vec'], 'nothing was embedded with the local provider');
});

test('embeddings warm with auto stops when the resolved provider fails instead of falling back to local', async () => {
  const policy = { retrieval: { adapters: { embeddings: { enabled: true, provider: 'auto', max_retries: 0 } } } };
  const root = await project({ policy, events: WARM_RECORDS });
  const failing = mockFetch(ollamaRoutes({ embed: () => jsonResponse({ error: 'boom' }, 500) }));
  clearProbeCache();
  const failed = await warmSemanticCache(root, { version: 1, ...policy }, { env: NO_DISCOVERY, fetchImpl: failing.fetchImpl, ledger: WARM_RECORDS });
  clearProbeCache();
  assert.equal(failed.ok, false);
  assert.equal(failed.status, 'failed');
  assert.match(failed.detail, /ollama: status 500/);
  assert.match(failed.detail, /raise timeout_ms/);
  assert.equal((await readdir(embeddingsDir(root))).some((name) => name.startsWith('local.')), false);
  assert.equal((await readdir(embeddingsDir(root))).some((name) => name.startsWith('ollama.')), false, 'nothing was computed, so nothing was written');
});

test('embeddings warm keeps the vectors computed before the provider failed', async () => {
  const policy = { retrieval: { adapters: { embeddings: { enabled: true, provider: 'ollama', max_retries: 0, batch_size: 1 } } } };
  const root = await project({ policy, events: WARM_RECORDS });
  let calls = 0;
  const flaky = mockFetch(ollamaRoutes({
    embed: (call) => {
      calls += 1;
      return calls === 1 ? jsonResponse({ embeddings: call.body.input.map(fakeVector) }) : jsonResponse({ error: 'boom' }, 500);
    },
  }));
  const failed = await warmSemanticCache(root, { version: 1, ...policy }, { env: NO_DISCOVERY, fetchImpl: flaky.fetchImpl, ledger: WARM_RECORDS });
  assert.equal(failed.ok, false);
  assert.equal(failed.embedded, 1, 'one vector was computed and kept');
  assert.match(failed.detail, /1 vector\(s\) computed before the failure were kept/);
  assert.equal(Object.keys(JSON.parse(await readFile(join(embeddingsDir(root), 'ollama.idx.json'), 'utf8')).slots).length, 1);

  // The next warm only embeds what is missing.
  const working = mockFetch(ollamaRoutes());
  const retried = await warmSemanticCache(root, { version: 1, ...policy }, { env: NO_DISCOVERY, fetchImpl: working.fetchImpl, ledger: WARM_RECORDS });
  assert.equal(retried.ok, true);
  assert.equal(retried.embedded, 1);
});

test('search falls back to the local provider when the provider fails and says so in its output', async () => {
  const { root } = await corpusProject({ adapters: { embeddings: { enabled: true, provider: 'auto', max_retries: 0 } } });
  const failing = mockFetch(ollamaRoutes({ embed: () => jsonResponse({ error: 'boom' }, 500) }));
  const result = await withEnv({ VOYAGE_API_KEY: undefined, MNEMA_EMBEDDINGS_PROVIDER: undefined, OLLAMA_HOST: undefined }, () => withGlobalFetch(failing.fetchImpl, () => searchMemory(root, 'cache invalidation')));
  assert.equal(result.ok, true);
  assert.equal(result.records[0].id, 'mem_retrieval_0002', 'the query is still answered');
  assert.match(result.text, /embeddings: ollama failed \(ollama: status 500 \(unknown_error\) after 1 attempt\(s\)\); used local/);
});

// ---------------------------------------------------------------------------
// Auto-review

const BUILD_CONCEPTS = [['build', 'compil'], ['releas', 'ship'], ['cache'], ['clear', 'clean'], ['command', 'script'], ['automat', 'itself']];

test('only the same wording merges without a reviewer', () => {
  assert.ok(sameWording('Clear the build cache before release.', 'clear build cache before the release'));
  for (const [left, right] of [
    ['latency < 5 ms', 'latency > 5 ms'], ['write it in C++', 'write it in C#'], ['returns -1', 'returns 1'],
    ['the cache was enabled', 'the cache is enabled'], ['3 workers, 5 retries', '5 workers, 3 retries'],
  ]) assert.ok(!sameWording(left, right), `${left} / ${right}`);
});

test('auto-review merges semantic near-duplicates and escalates unconfirmed ones', async () => {
  const existing = accepted('mem_build_rule', { subject: 'build command', statement: 'Run npm run build before every release.' });
  const reworded = record('mem_build_reworded', { subject: 'build command', statement: 'Run npm run build before each release.' });
  const paraphrase = record('mem_build_paraphrase', { subject: 'command to build', statement: 'Ship by compiling with npm run build first.' });
  assert.ok(lexicalAgreement(existing.statement, reworded.statement) >= 0.5);
  assert.ok(lexicalAgreement(existing.statement, paraphrase.statement) < 0.5);

  // No AI reviewer: high lexical+semantic agreement merges, a paraphrase escalates.
  const policy = { retrieval: { adapters: { embeddings: conceptEmbeddings() } } };
  const root = await project({ policy, events: [existing], inbox: [reworded, paraphrase], concepts: BUILD_CONCEPTS });
  const result = await runAutoReview(root, { now: NOW, env: cleanEnv() });
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  assert.match(result.semantic, /^command provider/);
  const items = Object.fromEntries(result.items.map((item) => [item.id, item]));
  assert.equal(items.mem_build_reworded.decision, 'merge', items.mem_build_reworded.reason);
  assert.equal(items.mem_build_reworded.merged_into, 'mem_build_rule');
  assert.match(items.mem_build_reworded.reason, /semantic near-duplicate of mem_build_rule \(cosine 1, lexical agreement 0\.\d+\)/);
  assert.equal(items.mem_build_paraphrase.decision, 'escalate');
  assert.match(items.mem_build_paraphrase.reason, /possible near-duplicate of mem_build_rule \(cosine 0\.9\d+, lexical agreement 0\.\d+ below 0\.5\); no AI reviewer to confirm/);
  const ledger = await readJsonl(root, 'events.jsonl');
  assert.deepEqual(validateMemoryRecords(ledger), []);
  assert.equal(ledger.filter((item) => item.status === 'accepted').length, 1, 'no second accepted copy of the same fact');
  assert.match((await reviewDigest(root, { now: NOW })).text, /mem_build_paraphrase/);

  // With an AI reviewer the paraphrase merges once the judge confirms it.
  const judged = await project({
    policy: { ...policy, auto_review: { ai: COMMAND_AI } },
    events: [existing],
    inbox: [paraphrase],
    concepts: BUILD_CONCEPTS,
    verdicts: { same_fact: SUPPORTS, review: SUPPORTS },
  });
  const confirmed = await runAutoReview(judged, { now: NOW, env: cleanEnv() });
  assert.equal(confirmed.items[0].decision, 'merge');
  assert.match(confirmed.items[0].reason, /semantic near-duplicate of mem_build_rule .*AI reviewer \(command:[^)]+\) says supports with confidence 0\.95/);
  const requests = await aiRequests(judged);
  assert.deepEqual(requests.map((item) => [item.kind, item.task]), [['mnema.semantic-judge', 'same_fact']]);
  assert.equal(requests[0].request.left.id, 'mem_build_rule');
  assert.equal(requests[0].request.right.id, 'mem_build_paraphrase');
  const merged = (await readJsonl(judged, 'events.jsonl')).find((item) => item.id === 'mem_build_rule');
  assert.equal(merged.status, 'accepted');
});

test('a similar subject with a different claim escalates, or follows the AI judge', async () => {
  const existing = accepted('mem_cache_rule', { subject: 'cache clearing command', statement: 'Clear the build cache with scripts/clear-cache.sh after upgrades.' });
  const changed = record('mem_cache_changed', {
    subject: 'command for clearing the cache',
    statement: 'The cache clears itself automatically; no command is needed.',
    evidence: cites('docs/build.md:4', 'build cache'),
  });
  const policy = { retrieval: { adapters: { embeddings: conceptEmbeddings() } } };

  const root = await project({ policy, events: [existing], inbox: [changed], concepts: BUILD_CONCEPTS });
  const plain = await runAutoReview(root, { now: NOW, env: cleanEnv() });
  assert.equal(plain.items[0].decision, 'escalate');
  assert.match(plain.items[0].reason, /possible semantic conflict: similar subject to accepted mem_cache_rule \(subject cosine 1\) with a different claim; no AI reviewer to judge it/);

  const judged = await project({ policy: { ...policy, auto_review: { ai: COMMAND_AI } }, events: [existing], inbox: [changed], concepts: BUILD_CONCEPTS, verdicts: { same_fact: CONTRADICTS, review: SUPPORTS } });
  const conflict = await runAutoReview(judged, { now: NOW, env: cleanEnv() });
  assert.equal(conflict.items[0].decision, 'escalate');
  assert.match(conflict.items[0].reason, /semantic conflict: similar subject to accepted mem_cache_rule .* says contradicts/);

  // The judge says they are compatible facts: review continues and accepts.
  await setVerdicts(judged, { same_fact: INSUFFICIENT, review: SUPPORTS });
  await writeFile(join(judged, '.mnema', 'inbox.jsonl'), toJsonl([changed]), 'utf8');
  const compatible = await runAutoReview(judged, { now: NOW, env: cleanEnv() });
  assert.equal(compatible.items[0].decision, 'accept');
  assert.equal(compatible.items[0].stages.find((item) => item.stage === 'duplicates').status, 'pass');
});

// ---------------------------------------------------------------------------
// Guard

const OPERATOR = accepted('mem_restore_operator', {
  type: 'operator_action',
  subject: 'production database restore',
  statement: 'Only the operator may restore the production database with scripts/restore-prod.mjs.',
  evidence: cites('docs/guide.md:2', 'database'),
});

test('a path-less guard match warns from meaning, capped at warn, within the hook budget', async () => {
  const policy = {
    mode: 'block-capable',
    record_outcomes: { ...defaultPolicy().record_outcomes, operator_action: 'block' },
    retrieval: { adapters: { embeddings: { enabled: true, provider: 'local' } } },
    semantic: { guard_threshold: 0.2 },
  };
  const root = await project({ policy, events: [OPERATOR] });
  const command = 'pg_restore --clean --dbname production_database nightly.dump';

  const full = await guardAction(root, { command });
  assert.equal(full.ok, true);
  assert.equal(full.outcome, 'warn', 'a block-configured operator action only warns on a semantic match');
  assert.equal(full.findings.length, 1);
  assert.equal(full.findings[0].rule, 'semantic.similar_record');
  assert.deepEqual(full.findings[0].record_ids, ['mem_restore_operator']);
  assert.match(full.text, /operator-only action `mem_restore_operator` shares words with this action \(cosine 0\.\d+, local\)/);
  assert.match(full.text, /semantic: Semantic matches are suggestions from meaning/);
  assert.deepEqual(full.records.map((item) => item.id), ['mem_restore_operator']);

  // A path match takes precedence; the semantic step does not run.
  const byPath = await guardAction(root, { command: 'node scripts/restore-prod.mjs' });
  assert.equal(byPath.outcome, 'block');
  assert.equal(byPath.semantic.status, 'off');

  // The hook reads cached vectors only; after warming it warns inside budget.
  const hookInput = JSON.stringify({ tool_name: 'Bash', tool_input: { command } });
  await rm(join(root, '.mnema', 'cache', 'embeddings'), { recursive: true, force: true });
  const cold = await runHook('pre-tool-use', hookInput, { root, env: cleanEnv() });
  assert.equal(cold.exitCode, 0);
  assert.equal(cold.stdout, '', 'nothing cached yet, so the hook skips the semantic step');
  const coldResult = await semanticGuardFindings(root, { version: 1, ...policy }, [OPERATOR], { command }, { mode: 'cache-only' });
  assert.equal(coldResult.status, 'skipped');
  assert.match(coldResult.detail, /1 record vector\(s\) are not cached yet/);

  const warm = await warmSemanticCache(root, { version: 1, ...policy }, { ledger: [OPERATOR] });
  assert.equal(warm.status, 'used');
  const hot = await runHook('pre-tool-use', hookInput, { root, env: cleanEnv() });
  assert.equal(hot.exitCode, 0, 'semantic matches never block');
  assert.match(hot.stdout, /shares words with/);
  const timed = await semanticGuardFindings(root, { version: 1, ...policy }, [OPERATOR], { command }, { mode: 'cache-only' });
  assert.equal(timed.status, 'used');
  assert.ok(timed.elapsed_ms <= 150, `cache-only step took ${timed.elapsed_ms}ms`);

  // A provider that cannot answer within the budget is skipped, fast.
  const slowPolicy = { ...policy, retrieval: { adapters: { embeddings: { enabled: true, provider: 'ollama' } } }, semantic: { guard_threshold: 0.2, guard_budget_ms: 50 } };
  const slowFetch = mockFetch(ollamaRoutes({ embed: (call, init) => new Promise((resolvePromise, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))) }));
  const started = Date.now();
  const slow = await semanticGuardFindings(root, { version: 1, ...slowPolicy }, [OPERATOR], { command }, { mode: 'cache-only', fetchImpl: slowFetch.fetchImpl });
  assert.equal(slow.status, 'skipped');
  assert.ok(Date.now() - started < 500);
  const commandPolicy = { ...policy, retrieval: { adapters: { embeddings: conceptEmbeddings() } } };
  assert.match((await semanticGuardFindings(root, { version: 1, ...commandPolicy }, [OPERATOR], { command }, { mode: 'cache-only' })).detail, /command embeddings provider cannot run inside the hook budget/);
  const autoPolicy = { ...policy, retrieval: { adapters: { embeddings: { enabled: true, provider: 'auto' } } } };
  const fresh = await project({ policy: autoPolicy, events: [OPERATOR] });
  assert.match((await semanticGuardFindings(fresh, { version: 1, ...autoPolicy }, [OPERATOR], { command }, { mode: 'cache-only' })).detail, /auto provider has not been resolved yet/);

  // With AI confirmation on (CLI and MCP only), a rejected match is dropped.
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify({ ...defaultPolicy(), ...policy, semantic: { guard_threshold: 0.2, guard_ai_confirm: true }, auto_review: { ai: COMMAND_AI } }), 'utf8');
  await setVerdicts(root, { guard_relevance: CONTRADICTS });
  const confirmed = await guardAction(root, { command });
  assert.equal(confirmed.outcome, 'allow');
  assert.deepEqual((await aiRequests(root)).map((item) => item.task), ['guard_relevance']);
});

test('in warn-only mode the hook shows a semantic-only match only when it is strong', async () => {
  const basePolicy = {
    mode: 'warn-only',
    retrieval: { adapters: { embeddings: { enabled: true, provider: 'local' } } },
    semantic: { guard_threshold: 0.2 },
  };
  const command = 'pg_restore --clean --dbname production_database nightly.dump';
  const hookInput = (session) => JSON.stringify({ session_id: session, tool_name: 'Bash', tool_input: { command } });
  const root = await project({ policy: basePolicy, events: [OPERATOR] });
  await warmSemanticCache(root, { version: 1, ...basePolicy }, { ledger: [OPERATOR] });

  // The match is found (the CLI and MCP guard always show it) ...
  const found = await guardAction(root, { command });
  const [finding] = found.findings;
  assert.equal(finding.rule, 'semantic.similar_record');
  const score = finding.score;

  // ... but with the threshold at its cosine it is not strong, so the hook is silent.
  const weakPolicy = { ...defaultPolicy(), ...basePolicy, semantic: { guard_threshold: score - 0.001 } };
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify(weakPolicy), 'utf8');
  assert.equal((await guardAction(root, { command })).findings[0].strong, false);
  const weak = await runHook('pre-tool-use', hookInput('weak'), { root, env: cleanEnv() });
  assert.deepEqual([weak.exitCode, weak.stdout, weak.stderr], [0, '', ''], 'a weak semantic-only finding is not shown in warn-only mode');

  // 0.05 or more above the threshold is strong and shown.
  const strongPolicy = { ...weakPolicy, semantic: { guard_threshold: Math.max(0.05, score - 0.06) } };
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify(strongPolicy), 'utf8');
  assert.equal((await guardAction(root, { command })).findings[0].strong, true);
  const strong = await runHook('pre-tool-use', hookInput('strong'), { root, env: cleanEnv() });
  assert.match(strong.stdout, /shares words with/);

  // block-capable mode keeps showing weak matches (the pre-Phase-37 behaviour).
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify({ ...weakPolicy, mode: 'block-capable' }), 'utf8');
  const capable = await runHook('pre-tool-use', hookInput('capable'), { root, env: cleanEnv() });
  assert.match(capable.stdout, /shares words with/);
});

// ---------------------------------------------------------------------------
// Suggestions and closing questions

const QUESTION_CONCEPTS = [['cache', 'caching'], ['warm', 'prewarm'], ['deploy'], ['latency', 'cold']];
const QUESTION = accepted('mem_warmup_question', {
  type: 'open_question',
  subject: 'cache warmup on deploy',
  statement: 'Decide whether caches should be prewarmed after each deployment.',
  created_at: T0,
});

test('session close and the report suggest answered open questions with scores', async () => {
  const answer = accepted('mem_warmup_result', {
    type: 'result',
    subject: 'prewarming results',
    statement: 'Prewarming caches after every deploy cut cold-start latency in half.',
    created_at: T1,
  });
  const policy = { retrieval: { adapters: { embeddings: conceptEmbeddings() } } };
  const root = await project({ policy, events: [QUESTION], concepts: QUESTION_CONCEPTS });

  const close = await closeSession(root, { learned: ['Prewarming caches after every deploy cut cold-start latency in half.'], dry_run: true }, { now: NOW });
  assert.equal(close.ok, true, JSON.stringify(close.diagnostics));
  const pair = close.stale_questions.find((item) => item.question_id === 'mem_warmup_question');
  assert.equal(pair.basis, 'session-candidate');
  assert.ok(pair.reasons.some((reason) => /^semantic:0\.\d+$/.test(reason)), pair.reasons.join('; '));
  assert.match(close.text, /Suggestions only/);
  assert.match(close.text, /may be answered by `mem_session_[a-z0-9_]+` \[result, session-candidate\]: .*semantic:0\.\d+/);

  await writeFile(join(root, '.mnema', 'events.jsonl'), toJsonl([QUESTION, answer]), 'utf8');
  const report = await memoryReport(root, { now: NOW });
  assert.equal(report.ok, true, JSON.stringify(report.diagnostics));
  const suggestion = report.possibly_answered_questions.find((item) => item.answer_id === 'mem_warmup_result');
  assert.ok(suggestion.reasons.some((reason) => reason.startsWith('semantic:')));
  assert.match(report.text, /## Possibly Answered Open Questions \(suggestions\)/);
  const ledger = await readJsonl(root, 'events.jsonl');
  assert.equal(ledger.find((item) => item.id === 'mem_warmup_question').status, 'accepted', 'a suggestion never closes anything');

  // Without semantic retrieval there are no semantic reasons.
  const plain = await project({ events: [QUESTION, answer] });
  const plainReport = await memoryReport(plain, { now: NOW });
  assert.ok(plainReport.possibly_answered_questions.every((item) => item.reasons.every((reason) => !reason.startsWith('semantic:'))));
});

test('auto-review closes an open question only when the AI reviewer confirms with enough confidence', async () => {
  const answer = record('mem_warmup_answer', {
    type: 'result',
    subject: 'prewarming results',
    statement: 'Prewarming caches after every deploy cut cold-start latency in half.',
    created_at: T1,
  });
  const policy = { retrieval: { adapters: { embeddings: conceptEmbeddings() } }, auto_review: { ai: COMMAND_AI } };

  // Similarity alone (no AI reviewer) never closes.
  const noAi = await project({ policy, events: [QUESTION], inbox: [answer], concepts: QUESTION_CONCEPTS, verdicts: { review: SUPPORTS, answers_question: SUPPORTS } });
  const machine = await runAutoReview(noAi, { now: NOW, env: cleanEnv(), noAi: true });
  assert.equal(machine.items[0].decision, 'accept');
  assert.deepEqual(machine.closed, []);

  // A low-confidence confirmation does not close.
  const weak = await project({ policy, events: [QUESTION], inbox: [answer], concepts: QUESTION_CONCEPTS, verdicts: { review: SUPPORTS, answers_question: { verdict: 'supports', confidence: 0.8, reason: 'Probably.' } } });
  assert.deepEqual((await runAutoReview(weak, { now: NOW, env: cleanEnv() })).closed, []);

  // A confident confirmation closes it with an `auto` review event.
  const root = await project({ policy, events: [QUESTION], inbox: [answer], concepts: QUESTION_CONCEPTS, verdicts: { review: SUPPORTS, answers_question: SUPPORTS } });
  const dry = await runAutoReview(root, { now: NOW, env: cleanEnv(), dryRun: true });
  assert.equal(dry.closed.length, 1);
  assert.equal(dry.closed[0].written, false);
  const result = await runAutoReview(root, { now: NOW, env: cleanEnv() });
  assert.equal(result.items[0].decision, 'accept');
  assert.equal(result.closed.length, 1);
  assert.equal(result.closed[0].question_id, 'mem_warmup_question');
  assert.equal(result.closed[0].written, true);
  assert.match(result.text, /close open question `mem_warmup_question`: answered by `mem_warmup_answer`/);
  const judge = (await aiRequests(root)).filter((item) => item.task === 'answers_question');
  assert.equal(judge.at(-1).high_risk, true, 'closing uses the escalation model');

  const ledger = await readJsonl(root, 'events.jsonl');
  assert.deepEqual(validateMemoryRecords(ledger), []);
  const question = ledger.find((item) => item.id === 'mem_warmup_question');
  const tombstone = ledger.find((item) => item.id === result.closed[0].closed_by);
  assert.equal(question.status, 'superseded');
  assert.deepEqual(question.superseded_by, [tombstone.id]);
  assert.equal(tombstone.status, 'retired');
  assert.equal(tombstone.review.reviewed_by, 'auto');
  assert.equal(tombstone.review.auto_review.decision, 'close');
  assert.equal(tombstone.review.auto_review.ai.verdict, 'supports');
  const digest = await reviewDigest(root, { now: NOW });
  assert.deepEqual(digest.closed.map((item) => item.id), [tombstone.id]);
  assert.match(digest.text, /## Open Questions Closed Automatically \(1\)/);
});

test('docs drift suggests paraphrased stale claims with scores and never reports drift for them', async () => {
  const old = accepted('mem_cache_ttl', {
    type: 'decision',
    subject: 'cache expiry strategy',
    statement: 'Cache entries expire after 24 hours.',
    status: 'superseded',
    superseded_by: ['mem_cache_events'],
  });
  const current = accepted('mem_cache_events', {
    type: 'decision',
    subject: 'cache expiry strategy',
    statement: 'Cache entries are invalidated by change events.',
    supersedes: ['mem_cache_ttl'],
  });
  const concepts = [['cache', 'stored', 'respons'], ['expir', 'evict', 'ttl'], ['day', 'hour', '24'], ['event', 'change', 'emit']];
  const policy = { retrieval: { adapters: { embeddings: conceptEmbeddings() } } };
  const root = await project({ policy, events: [old, current], concepts });
  await writeFile(join(root, 'docs', 'cache.md'), [
    '# Cache',
    '',
    'Stored responses are evicted once a day has passed.',
    '',
    'Previously, stored responses were evicted once a day had passed.',
    '',
    '```',
    'stored responses are evicted once a day has passed in this sample',
    '```',
    '',
  ].join('\n'), 'utf8');

  const result = await checkDocsDrift(root, { paths: ['docs/cache.md'] });
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  assert.equal(result.drift, false, 'suggestions never count as drift');
  assert.equal(result.suggestions.length, 1, 'qualified and fenced lines are not suggested');
  assert.deepEqual(result.suggestions[0], {
    category: 'paraphrased_claim',
    severity: 'suggestion',
    path: 'docs/cache.md',
    line: 3,
    record_ids: ['mem_cache_ttl'],
    replaced_by: ['mem_cache_events'],
    score: 0.943,
    replacement_score: 0.68,
    message: 'may restate superseded decision mem_cache_ttl in other words (cosine 0.943; its replacement scores 0.68)',
  });
  assert.match(result.text, /## Possibly Paraphrased Stale Claims \(suggestions\)/);
  assert.match(result.text, /docs\/cache\.md:3 may restate superseded decision mem_cache_ttl/);

  // A passage that already matches the replacement is not suggested.
  await writeFile(join(root, 'docs', 'cache.md'), 'Stored responses are evicted when change events are emitted.\n', 'utf8');
  assert.deepEqual((await checkDocsDrift(root, { paths: ['docs/cache.md'] })).suggestions, []);
});

// ---------------------------------------------------------------------------
// Freshness fix

test('freshness recheck retires only auto-reviewed records; human-reviewed ones escalate', async () => {
  const root = await project();
  const human = accepted('mem_human_export', { statement: 'Export rows with scripts/old-export.sh nightly.', evidence: cites('docs/old.md:2', 'scripts/old-export.sh') });
  human.review.verification = storedVerification(await verifyRecordEvidence(root, human, { now: new Date(T0) }));
  await writeFile(join(root, '.mnema', 'events.jsonl'), toJsonl([human]), 'utf8');
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), toJsonl([record('mem_auto_seed', { statement: 'Seed with scripts/seed.sh.', evidence: cites('docs/guide.md:2', 'scripts/seed.sh') })]), 'utf8');
  assert.equal((await runAutoReview(root, { noAi: true, now: new Date(T0), env: cleanEnv() })).counts.accepted, 1);

  await rm(join(root, 'docs', 'old.md'));
  await rm(join(root, 'docs', 'guide.md'));
  await checkFreshness(root, { now: NOW });
  const result = await recheckFreshness(root, { now: LATER, env: cleanEnv() });
  const decisions = Object.fromEntries(result.items.map((item) => [item.id, item.decision]));
  assert.deepEqual(decisions, { mem_auto_seed: 'retire', mem_human_export: 'escalate' });
  const digest = await reviewDigest(root, { now: LATER });
  assert.deepEqual(digest.stale.map((item) => item.id), ['mem_human_export']);
  assert.match(digest.stale[0].reason, /possibly stale: .*reviewed by human/);
});

// ---------------------------------------------------------------------------
// Eval

function evaluate(results, relevantById, k) {
  let recall = 0;
  let reciprocal = 0;
  for (const [queryId, rankedIds] of results) {
    const relevant = relevantById.get(queryId);
    recall += relevant.filter((id) => rankedIds.slice(0, k).includes(id)).length / relevant.length;
    const first = rankedIds.findIndex((id) => relevant.includes(id));
    reciprocal += first === -1 ? 0 : 1 / (first + 1);
  }
  return { recall_at_k: Number((recall / results.size).toFixed(4)), mrr: Number((reciprocal / results.size).toFixed(4)) };
}

async function runEval(spec, name, queries, concepts) {
  const configuration = spec.configurations[name];
  const retrieval = configuration.embeddings ? { adapters: { embeddings: configuration.embeddings } } : undefined;
  const { root } = await corpusProject(retrieval);
  await writeFile(join(root, 'embed.mjs'), CONCEPT_EMBEDDER, 'utf8');
  await writeFile(join(root, 'concepts.json'), JSON.stringify(concepts), 'utf8');
  if (configuration.embeddings?.provider === 'command') {
    await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify({ version: 1, retrieval: { adapters: { embeddings: { ...configuration.embeddings, command: ['node', join(root, 'embed.mjs'), join(root, 'concepts.json')] } } } }), 'utf8');
  }
  const results = new Map();
  for (const query of queries) {
    const search = await searchMemory(root, query.query, { adapters: configuration.adapters, limit: spec.limit });
    assert.equal(search.ok, true, `${name}: ${query.id}`);
    const ids = search.records.map((item) => item.id);
    for (const forbidden of query.must_not_include ?? []) assert.equal(ids.includes(forbidden), false, `${name}: ${query.id} returned ${forbidden}`);
    results.set(query.id, ids);
  }
  return evaluate(results, new Map(queries.map((query) => [query.id, query.relevant])), spec.k);
}

test('paraphrase eval: recall@3 and MRR for lexical, local, and a stubbed semantic provider', async () => {
  const spec = JSON.parse(await readFile(join(evalDir, 'retrieval-eval-paraphrase.json'), 'utf8'));
  const base = JSON.parse(await readFile(join(evalDir, 'retrieval-eval.json'), 'utf8'));
  const records = (await readFile(join(fixtureDir, spec.corpus), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));

  // Paraphrase queries share no content word (after stemming) with their target.
  const stop = new Set(spec.stopwords);
  const words = (text) => new Set(String(text).toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length >= 3 && !stop.has(word)).map(stemWord));
  for (const query of spec.queries) {
    const target = records.find((item) => item.id === query.relevant[0]);
    const shared = [...words(query.query)].filter((word) => words(`${target.subject} ${target.statement} ${target.tags.join(' ')}`).has(word));
    assert.deepEqual(shared, [], `${query.id} shares ${shared.join(', ')} with ${target.id}`);
  }

  const metrics = {};
  for (const name of Object.keys(spec.configurations)) metrics[name] = await runEval(spec, name, spec.queries, spec.stub_concepts);
  assert.deepEqual(metrics, spec.measured, `update "measured" in retrieval-eval-paraphrase.json if this change is intended: ${JSON.stringify(metrics)}`);
  for (const [name, minimum] of Object.entries(spec.minimums)) {
    assert.ok(metrics[name].recall_at_k >= minimum.recall_at_k && metrics[name].mrr >= minimum.mrr, `${name} below its minimum`);
  }
  assert.ok(metrics['semantic-stub'].recall_at_k > metrics.lexical.recall_at_k);
  assert.ok(metrics['semantic-stub'].recall_at_k > metrics.local.recall_at_k);

  // No regression on the original queries with the semantic provider on.
  const original = await runEval(spec, 'semantic-stub', base.queries, spec.stub_concepts);
  assert.ok(original.recall_at_k >= base.minimums.baseline.recall_at_k, `semantic-stub recall ${original.recall_at_k} on the original queries`);
  assert.ok(original.mrr >= base.minimums.baseline.mrr, `semantic-stub MRR ${original.mrr} on the original queries`);
});
