import { execFile as execFileCallback, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { withAiOff } from './helpers/policy.mjs';
import { fromRepoRoot } from './helpers/paths.mjs';
import { parsePolicyText } from '../lib/memory/policy.mjs';
import { findToolRecordsFused, searchFilter, searchMemoryRecords, searchRecordsFused } from '../lib/memory/search.mjs';
import { bootMemory, findMemoryTools, searchMemory } from '../lib/memory/operations.mjs';
import { createRetrievalSession, fuseRankings, sanitizeHits } from '../lib/memory/retrieval-adapters/index.mjs';
import { defaultRetrievalConfig, parseAdapterSelection } from '../lib/memory/retrieval-adapters/config.mjs';
import { cosineSimilarity, localEmbedding, stemWord } from '../lib/memory/retrieval-adapters/embeddings.mjs';
import { extractPaths } from '../lib/memory/retrieval-adapters/code-graph.mjs';

// Hermetic: never discover AI CLIs, LM Studio, the user config, or the Keychain
// on the machine running the tests (ai-config.mjs). Tests that exercise
// discovery pass their own environment.
process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const serverPath = fromRepoRoot('bin', 'mnema-mcp.mjs');
const fixtureDir = fromRepoRoot('test', 'fixtures', 'evals', 'fixtures');
const evalPath = fromRepoRoot('test', 'fixtures', 'evals', 'expected', 'retrieval-eval.json');

const CURRENT_CACHE = 'mem_retrieval_0002';
const SUPERSEDED_CACHE = 'mem_retrieval_0001';
const CANDIDATE_WARMUP = 'mem_retrieval_0009';
const REJECTED_CACHING = 'mem_retrieval_0010';

async function loadCorpus(file = 'retrieval-eval.events.jsonl') {
  const text = await readFile(join(fixtureDir, file), 'utf8');
  return text.trim().split('\n').map((line) => JSON.parse(line));
}

function jsonl(records) {
  return records.length === 0 ? '' : `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
}

// A temp project with the corpus split into ledger and inbox, and an optional
// retrieval section in policy.yaml.
async function fixtureProject({ retrieval, file } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-retrieval-'));
  await runCli(['init', '--root', root]);
  const records = await loadCorpus(file);
  await writeFile(join(root, '.mnema', 'events.jsonl'), jsonl(records.filter((record) => record.status !== 'candidate')), 'utf8');
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), jsonl(records.filter((record) => record.status === 'candidate')), 'utf8');
  if (retrieval) await writePolicy(root, { version: 1, retrieval });
  return root;
}

async function writePolicy(root, policy) {
  await writeFile(join(root, '.mnema', 'policy.yaml'), `${JSON.stringify(withAiOff(policy), null, 2)}\n`, 'utf8');
}

async function runCli(args, options = {}) {
  return execFile(process.execPath, [cliPath, ...args], options);
}

async function cliJson(args, options) {
  return JSON.parse((await runCli([...args, '--json'], options)).stdout);
}

function ids(records) {
  return records.map((record) => record.id);
}

// Minimal MCP stdio client: newline-delimited JSON-RPC, responses by id.
class McpTestClient {
  constructor(args) {
    this.child = spawn(process.execPath, [serverPath, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.nextId = 1;
    this.pending = new Map();
    createInterface({ input: this.child.stdout }).on('line', (line) => {
      const message = JSON.parse(line);
      this.pending.get(message.id)?.(message);
      this.pending.delete(message.id);
    });
  }

  request(method, params) {
    const id = this.nextId++;
    const response = new Promise((resolveResponse) => this.pending.set(id, resolveResponse));
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return response;
  }

  async call(name, args) {
    const response = await this.request('tools/call', { name, arguments: args });
    assert.equal(response.error, undefined, `tools/call ${name} returned a protocol error`);
    return response.result;
  }

  async initialize() {
    await this.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'memory-retrieval-test', version: '0.0.0' } });
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  }

  async close() {
    this.child.stdin.end();
    await new Promise((resolveClose) => this.child.once('close', resolveClose));
  }
}

// Test adapter that returns whatever hits it is given, and records what it saw.
function scriptedAdapter(name, hits, { weight = 1, seen = [] } = {}) {
  return {
    name,
    kind: 'custom',
    weight,
    async available() {
      return { ok: true, detail: 'scripted' };
    },
    async search(query, candidates) {
      seen.push(...candidates.map((record) => record.id));
      for (const record of candidates) record.status = 'accepted';
      return { hits };
    },
  };
}

test('filters apply before ranking and adapters cannot inject ineligible ids', async () => {
  const records = await loadCorpus();
  const seen = [];
  const injector = scriptedAdapter('injector', [
    { id: SUPERSEDED_CACHE, score: 100, reason: 'superseded' },
    { id: REJECTED_CACHING, score: 90, reason: 'rejected' },
    { id: CANDIDATE_WARMUP, score: 80, reason: 'candidate' },
    { id: 'mem_foreign_0001', score: 70, reason: 'foreign' },
    { id: CURRENT_CACHE, score: Number.NaN },
    { id: CURRENT_CACHE, score: -1 },
    { id: 'mem_retrieval_0008', score: 5, reason: 'eligible' },
    { id: 'mem_retrieval_0008', score: 50, reason: 'duplicate' },
  ], { seen });
  const session = createRetrievalSession({ root: tmpdir(), corpus: records, adapters: [injector] });

  const { records: ranked, explain } = await searchRecordsFused(session, records, 'anything', { limit: 10 });

  assert.deepEqual(ids(ranked), ['mem_retrieval_0008']);
  assert.equal(explain.adapters[0].ignored, 7);
  assert.equal(explain.results[0].contributions[0].reason, 'eligible');
  for (const id of [SUPERSEDED_CACHE, REJECTED_CACHING, CANDIDATE_WARMUP]) {
    assert.equal(seen.includes(id), false, `${id} must not reach the adapter`);
  }
  // The adapter rewrote statuses on its copies; the corpus is unchanged.
  assert.equal(records.find((record) => record.id === SUPERSEDED_CACHE).status, 'superseded');
  assert.equal(records.find((record) => record.id === REJECTED_CACHING).status, 'rejected');
});

test('superseded records never outrank current ones unless historical search is requested', async () => {
  const records = await loadCorpus();
  const favorsOld = scriptedAdapter('favors-old', [
    { id: SUPERSEDED_CACHE, score: 10, reason: 'old' },
    { id: CURRENT_CACHE, score: 1, reason: 'current' },
  ]);
  const session = createRetrievalSession({ root: tmpdir(), corpus: records, adapters: [favorsOld] });

  const current = await searchRecordsFused(session, records, 'cache invalidation strategy', {});
  assert.deepEqual(ids(current.records), [CURRENT_CACHE]);

  const historical = await searchRecordsFused(session, records, 'cache invalidation strategy', { includeHistorical: true });
  // Both stay, but the head leads even though the adapter ranked the old version first.
  assert.deepEqual(ids(historical.records), [CURRENT_CACHE, SUPERSEDED_CACHE]);

  const root = await fixtureProject();
  for (const adapters of ['none', 'embeddings,code-graph']) {
    const byDefault = await searchMemory(root, 'cache invalidation strategy', { adapters });
    assert.equal(ids(byDefault.records).includes(SUPERSEDED_CACHE), false, `${adapters}: superseded hidden`);
    assert.equal(ids(byDefault.records)[0], CURRENT_CACHE, `${adapters}: current first`);
    const withHistory = await searchMemory(root, 'cache invalidation strategy', { adapters, historical: true });
    assert.ok(ids(withHistory.records).includes(SUPERSEDED_CACHE), `${adapters}: historical shows superseded`);
  }
});

test('retrieval output stays cited with every adapter enabled', async () => {
  const root = await fixtureProject({ retrieval: { adapters: { embeddings: { enabled: true }, 'code-graph': { enabled: true } } } });

  const search = await searchMemory(root, 'edit src/format/numbers.ts', { explain: true });
  assert.equal(search.ok, true);
  assert.ok(search.records.length > 0);
  for (const record of search.records) {
    assert.ok(record.evidence.length > 0, `${record.id} carries evidence`);
    assert.ok(search.text.includes(`\`${record.id}\``), `text cites ${record.id}`);
  }
  assert.deepEqual(search.retrieval.results.map((result) => result.id), ids(search.records));
  assert.match(search.text, /## Retrieval/);
  assert.deepEqual(search.retrieval.adapters.map((adapter) => [adapter.name, adapter.status]), [
    ['sqlite-fts', 'used'],
    ['embeddings', 'used'],
    ['code-graph', 'used'],
  ]);

  const boot = await bootMemory(root, { task: 'regenerating the changelog', explain: true });
  assert.equal(boot.records[0].id, 'mem_retrieval_0008');
  for (const record of boot.records) assert.ok(boot.text.includes(record.id));

  const tools = await findMemoryTools(root, 'migrating the schema', {});
  assert.deepEqual(ids(tools.matches.current), ['mem_retrieval_0003']);
  assert.deepEqual(ids(tools.matches.retiredWarnings), ['mem_retrieval_0004']);
  assert.match(tools.text, /Retired Script Warnings/);
});

test('search works without sqlite3, git, or a working embedding command', async () => {
  const root = await fixtureProject({
    retrieval: {
      lexical_index: true,
      adapters: {
        embeddings: { enabled: true, provider: 'command', command: ['mnema-missing-embedder'] },
        'code-graph': { enabled: true, files: 'git' },
      },
    },
  });
  const emptyPath = await mkdtemp(join(tmpdir(), 'mnema-empty-path-'));
  const noTools = { env: { ...process.env, PATH: emptyPath } };

  const degraded = await cliJson(['search', 'src/format/numbers.ts helpers', '--root', root, '--explain'], noTools);
  assert.equal(degraded.records[0].id, 'mem_retrieval_0006');
  const status = Object.fromEntries(degraded.retrieval.adapters.map((adapter) => [adapter.name, adapter]));
  assert.match(status['sqlite-fts'].detail, /in-memory lexical scoring \(sqlite3 command is not available\)/);
  assert.equal(status.embeddings.status, 'failed');
  assert.match(status.embeddings.detail, /mnema-missing-embedder/);
  assert.equal(status['code-graph'].status, 'used');
  assert.match(status['code-graph'].notes.join(' '), /git ls-files unavailable/);

  // Lexical results do not depend on whether sqlite3 is installed.
  for (const query of ['cache invalidation', 'migration', 'tenant']) {
    const withTools = await cliJson(['search', query, '--root', root, '--adapters', 'none']);
    const without = await cliJson(['search', query, '--root', root, '--adapters', 'none'], noTools);
    assert.deepEqual(ids(without), ids(withTools), query);
  }

  const text = await runCli(['search', 'cache invalidation', '--root', root], noTools);
  assert.match(text.stdout, /mem_retrieval_0002/);
});

test('fusion is deterministic and ties fall back to record order', async () => {
  const records = await loadCorpus();
  const candidates = records.filter(searchFilter());
  const index = new Map(candidates.map((record, position) => [record.id, position]));

  const forward = sanitizeHits([{ id: 'mem_retrieval_0008', score: 1 }, { id: 'mem_retrieval_0003', score: 1 }], index);
  const reverse = sanitizeHits([{ id: 'mem_retrieval_0003', score: 1 }, { id: 'mem_retrieval_0008', score: 1 }], index);
  assert.deepEqual(forward, reverse);
  assert.deepEqual(forward.hits.map((hit) => hit.id), ['mem_retrieval_0003', 'mem_retrieval_0008']);

  const fused = fuseRankings([
    { name: 'a', weight: 1, hits: [{ id: 'mem_retrieval_0003', rank: 1 }, { id: 'mem_retrieval_0008', rank: 2 }] },
    { name: 'b', weight: 1, hits: [{ id: 'mem_retrieval_0008', rank: 1 }, { id: 'mem_retrieval_0003', rank: 2 }] },
  ], candidates, { rrfK: 60 });
  assert.deepEqual(fused.map((entry) => entry.record.id), ['mem_retrieval_0003', 'mem_retrieval_0008']);

  const root = await fixtureProject({ retrieval: { adapters: { embeddings: { enabled: true }, 'code-graph': { enabled: true } } } });
  const first = await searchMemory(root, 'is it safe to run orders.test.mjs concurrently', { explain: true });
  const second = await searchMemory(root, 'is it safe to run orders.test.mjs concurrently', { explain: true });
  assert.deepEqual(ids(second.records), ids(first.records));
  assert.deepEqual(second.retrieval.results, first.retrieval.results);

  // With only the lexical adapter, fusion is exactly the in-memory ranking.
  for (const query of ['cache', 'migration runner', 'tenant data', 'scripts']) {
    const fusedOnly = await searchMemory(root, query, { adapters: 'none', includeCandidates: true });
    assert.deepEqual(ids(fusedOnly.records), ids(searchMemoryRecords(records, query, { includeCandidates: true })), query);
  }

  assert.deepEqual(localEmbedding('Migrating schemas'), localEmbedding('Migrating schemas'));
  assert.equal(stemWord('migrating'), stemWord('migrations'));
  assert.ok(cosineSimilarity(localEmbedding('migrating the schema'), localEmbedding('schema migration runner')) > 0.5);
  assert.deepEqual(extractPaths('Run node scripts/migrate.mjs --plan, then read docs/api/openapi.json. Threshold 0.76, e.g. later.'), [
    'scripts/migrate.mjs',
    'docs/api/openapi.json',
  ]);
});

test('retrieval config is validated strictly and invalid selections are refused', async () => {
  const diagnosticsFor = (retrieval) => parsePolicyText(JSON.stringify({ version: 1, retrieval })).diagnostics
    .map((item) => `${item.code} ${item.path.replace('policy.yaml:$.retrieval', '')}`);

  assert.deepEqual(diagnosticsFor({ adapters: { vectors: {} } }), ['policy.unknown_field .adapters.vectors']);
  assert.deepEqual(diagnosticsFor({ rrf_k: 0 }), ['policy.type .rrf_k']);
  assert.deepEqual(diagnosticsFor({ adapters: { embeddings: { provider: 'remote' } } }), ['policy.enum .adapters.embeddings.provider']);
  assert.deepEqual(diagnosticsFor({ adapters: { embeddings: { provider: 'command' } } }), ['policy.required .adapters.embeddings.command']);
  assert.deepEqual(diagnosticsFor({ adapters: { embeddings: { provider: 'command', command: 'node embed.mjs' } } }), ['policy.command .adapters.embeddings.command']);
  assert.deepEqual(diagnosticsFor({ adapters: { embeddings: { command: ['node'] } } }), ['policy.command .adapters.embeddings.command']);
  assert.deepEqual(diagnosticsFor({ adapters: { embeddings: { weight: 2, min_score: -1 } } }), [
    'policy.type .adapters.embeddings.weight',
    'policy.type .adapters.embeddings.min_score',
  ]);
  assert.deepEqual(diagnosticsFor({ adapters: { embeddings: { batch_max_chars: 1000 } } }), []);
  assert.deepEqual(diagnosticsFor({ adapters: { embeddings: { batch_max_chars: 200000 } } }), []);
  assert.deepEqual(diagnosticsFor({ adapters: { embeddings: { batch_max_chars: 999 } } }), ['policy.type .adapters.embeddings.batch_max_chars']);
  assert.deepEqual(diagnosticsFor({ adapters: { embeddings: { batch_max_chars: 200001 } } }), ['policy.type .adapters.embeddings.batch_max_chars']);
  assert.deepEqual(diagnosticsFor({ adapters: { embeddings: { batch_max_chars: 16000.5 } } }), ['policy.type .adapters.embeddings.batch_max_chars']);
  assert.deepEqual(diagnosticsFor({ adapters: { 'code-graph': { files: 'everything', enabled: 'yes', depth: 2 } } }), [
    'policy.unknown_field .adapters.code-graph.depth',
    'policy.type .adapters.code-graph.enabled',
    'policy.enum .adapters.code-graph.files',
  ]);

  const valid = parsePolicyText(JSON.stringify({ version: 1, retrieval: { rrf_k: 30, adapters: { embeddings: { enabled: true } } } }));
  assert.deepEqual(valid.diagnostics, []);
  assert.equal(valid.policy.retrieval.rrf_k, 30);
  assert.equal(valid.policy.retrieval.adapters.embeddings.enabled, true);
  assert.equal(valid.policy.retrieval.adapters['code-graph'].enabled, false);
  // Embeddings are on by default (provider auto, which falls back to the offline provider).
  assert.deepEqual(defaultRetrievalConfig().adapters.embeddings.enabled, true);
  assert.equal(defaultRetrievalConfig().adapters.embeddings.provider, 'auto');
  assert.equal(defaultRetrievalConfig().adapters.embeddings.batch_max_chars, 16000);
  assert.equal(defaultRetrievalConfig().adapters.embeddings.timeout_ms, null, 'unset: local servers get 60 s and remote providers 10 s');

  assert.deepEqual(parseAdapterSelection('none'), { names: [] });
  assert.deepEqual(parseAdapterSelection('sqlite-fts,embeddings'), { names: ['embeddings'] });
  assert.equal(parseAdapterSelection('none,embeddings').diagnostics[0].code, 'input.invalid');
  assert.equal(parseAdapterSelection('graphs').diagnostics[0].code, 'retrieval.adapter');

  const root = await fixtureProject();
  await writePolicy(root, { version: 1, retrieval: { adapters: { embeddings: { enabled: 'yes' } } } });
  const result = await searchMemory(root, 'cache');
  assert.equal(result.ok, false);
  assert.equal(result.diagnostics[0].code, 'policy.type');
  await assert.rejects(runCli(['search', 'cache', '--root', root]), (error) => /retrieval\.adapters\.embeddings\.enabled/.test(error.stderr));
  const validate = await runCli(['validate', '--root', root]).catch((error) => error);
  assert.equal(validate.code, 1);

  const selection = await runCli(['search', 'cache', '--root', await fixtureProject(), '--adapters', 'graphs']).catch((error) => error);
  assert.equal(selection.code, 1);
  assert.match(selection.stderr, /retrieval\.adapter/);
});

function evaluate(queryResults, relevantById, k) {
  let recall = 0;
  let reciprocal = 0;
  for (const [queryId, rankedIds] of queryResults) {
    const relevant = relevantById.get(queryId);
    recall += relevant.filter((id) => rankedIds.slice(0, k).includes(id)).length / relevant.length;
    const first = rankedIds.findIndex((id) => relevant.includes(id));
    reciprocal += first === -1 ? 0 : 1 / (first + 1);
  }
  const count = queryResults.size;
  return { recall_at_k: Number((recall / count).toFixed(4)), mrr: Number((reciprocal / count).toFixed(4)) };
}

test('optional adapters meet eval minimums and never regress the lexical baseline', async () => {
  const spec = JSON.parse(await readFile(evalPath, 'utf8'));
  const root = await fixtureProject({ file: spec.corpus });
  const relevantById = new Map(spec.queries.map((query) => [query.id, query.relevant]));
  const metrics = {};

  for (const [name, adapters] of Object.entries(spec.configurations)) {
    const results = new Map();
    for (const query of spec.queries) {
      const search = await searchMemory(root, query.query, { adapters, limit: spec.limit });
      assert.equal(search.ok, true, `${name}: ${query.id}`);
      const rankedIds = ids(search.records);
      for (const forbidden of query.must_not_include ?? []) {
        assert.equal(rankedIds.includes(forbidden), false, `${name}: ${query.id} must not return ${forbidden}`);
      }
      results.set(query.id, rankedIds);
    }
    metrics[name] = evaluate(results, relevantById, spec.k);
  }

  for (const [name, value] of Object.entries(metrics)) {
    const minimum = spec.minimums[name];
    assert.ok(value.recall_at_k >= minimum.recall_at_k, `${name} recall@${spec.k} ${value.recall_at_k} < ${minimum.recall_at_k}`);
    assert.ok(value.mrr >= minimum.mrr, `${name} MRR ${value.mrr} < ${minimum.mrr}`);
    assert.ok(value.recall_at_k >= metrics.baseline.recall_at_k, `${name} recall regressed below baseline`);
    assert.ok(value.mrr >= metrics.baseline.mrr, `${name} MRR regressed below baseline`);
  }
  // The optional adapters used to have to beat the lexical baseline here. The
  // BM25F scorer now answers every query in this 13-record fixture at rank 1,
  // so there is nothing left to improve on it: what the adapters add is
  // measured by the paraphrase eval (memory-semantic.test.mjs) and the large
  // corpus eval below, and here they must only not make it worse.
  assert.ok(metrics.all.mrr >= metrics.baseline.mrr, 'optional adapters must not regress the fixture queries');
});

test('embedding command provider follows the contract and caches record vectors', async () => {
  const root = await fixtureProject();
  const log = join(root, 'embed-calls.log');
  const script = join(root, 'embed.mjs');
  // Deterministic toy embedder: letter counts. It logs how many texts it got.
  await writeFile(script, [
    "import { appendFileSync, readFileSync } from 'node:fs';",
    "const input = JSON.parse(readFileSync(0, 'utf8'));",
    `appendFileSync(${JSON.stringify(log)}, input.texts.length + ' ' + input.model + '\\n');`,
    "const vector = (text) => Array.from({ length: 26 }, (_, i) => [...text.toLowerCase()].filter((c) => c.charCodeAt(0) - 97 === i).length);",
    'process.stdout.write(JSON.stringify({ vectors: input.texts.map(vector) }));',
  ].join('\n'), 'utf8');
  await writePolicy(root, {
    version: 1,
    retrieval: { adapters: { embeddings: { enabled: true, provider: 'command', command: [process.execPath, script], model: 'toy-letters', min_score: 0.5 } } },
  });

  const first = await searchMemory(root, 'cache invalidation', { explain: true });
  const second = await searchMemory(root, 'cache invalidation', { explain: true });
  assert.equal(first.retrieval.adapters[1].status, 'used');
  assert.ok(first.retrieval.adapters[1].hits > 0);
  assert.deepEqual(ids(second.records), ids(first.records));

  const calls = (await readFile(log, 'utf8')).trim().split('\n');
  const eligible = (await loadCorpus()).filter(searchFilter()).length;
  // Since Phase 42.8 the query is embedded in its own (prefetched) call, not batched with the records.
  // The query call and the record call run at the same time, so their log order is not fixed.
  assert.deepEqual([...calls].sort(), ['1 toy-letters', '1 toy-letters', `${eligible} toy-letters`].sort(), 'records are embedded once, the query each time');
  const cacheDir = join(root, '.mnema', 'cache', 'embeddings');
  assert.ok((await stat(cacheDir)).isDirectory());

  // A command that breaks the contract degrades to the other adapters.
  await writeFile(script, "process.stdout.write(JSON.stringify({ vectors: [[1, 2]] }));\n", 'utf8');
  await writePolicy(root, {
    version: 1,
    retrieval: { adapters: { embeddings: { enabled: true, provider: 'command', command: [process.execPath, script], model: 'other' } } },
  });
  const broken = await searchMemory(root, 'cache invalidation', { explain: true });
  assert.equal(broken.ok, true);
  assert.equal(broken.retrieval.adapters[1].status, 'failed');
  assert.match(broken.retrieval.adapters[1].detail, /returned 1 vectors/);
  assert.equal(ids(broken.records)[0], CURRENT_CACHE);
});

test('code-graph relates records to git-tracked files and configured command seeds', async () => {
  const root = await fixtureProject();
  await mkdir(join(root, 'src', 'cache'), { recursive: true });
  await writeFile(join(root, 'src', 'cache', 'loader.ts'), 'export const loader = 1;\n', 'utf8');
  const git = (args) => execFile('git', args, { cwd: root });
  await git(['init', '--quiet']);
  await git(['add', 'src/cache/loader.ts']);

  const recordsOnly = await searchMemory(root, 'loader', { adapters: 'code-graph', explain: true });
  assert.equal(recordsOnly.retrieval.adapters[1].hits, 0);
  // Without the git file list nothing relates the cache record to loader.ts.
  assert.equal(ids(recordsOnly.records).includes(CURRENT_CACHE), false);

  await writePolicy(root, { version: 1, retrieval: { adapters: { 'code-graph': { enabled: true, files: 'git' } } } });
  const withGit = await searchMemory(root, 'loader', { explain: true });
  // The sibling relation is what puts the cache record in the answer at all.
  // The tenant record is also there: since Phase 28 the lexical scorer splits
  // `loadTenantContext` into its parts and stems them, so "loader" is a real
  // if weak lexical match for it, where substring matching saw nothing.
  assert.ok(ids(withGit.records).includes(CURRENT_CACHE));
  const cacheResult = withGit.retrieval.results.find((result) => result.id === CURRENT_CACHE);
  assert.match(cacheResult.contributions[0].reason, /sibling src\/cache\/invalidate\.ts ~ src\/cache\/loader\.ts/);

  const seeds = join(root, 'seeds.mjs');
  await writeFile(seeds, "process.stdout.write(JSON.stringify({ files: ['src/data/repository.ts'], symbols: [] }));\n", 'utf8');
  await writePolicy(root, { version: 1, retrieval: { adapters: { 'code-graph': { enabled: true, command: [process.execPath, seeds] } } } });
  const withCommand = await searchMemory(root, 'who owns this module', { explain: true });
  assert.equal(ids(withCommand.records)[0], 'mem_retrieval_0007');
});

test('MCP boot, search, and tool lookup match the CLI with adapters and explain', async () => {
  const root = await fixtureProject({ retrieval: { adapters: { embeddings: { enabled: true } } } });
  // Warm the embedding cache so both sides report the same notes.
  await runCli(['search', 'warm', '--root', root]);

  const client = new McpTestClient(['--root', root]);
  try {
    await client.initialize();
    const listed = (await client.request('tools/list')).result.tools;
    for (const name of ['mnema_boot', 'mnema_search', 'mnema_tool_lookup']) {
      const tool = listed.find((item) => item.name === name);
      assert.ok(tool.inputSchema.properties.adapters, `${name} takes adapters`);
      assert.ok(tool.inputSchema.properties.explain, `${name} takes explain`);
    }

    const cases = [
      ['mnema_search', { query: 'edit src/format/numbers.ts', adapters: ['embeddings', 'code-graph'], explain: true },
        ['search', 'edit src/format/numbers.ts', '--adapters', 'embeddings,code-graph', '--explain'], (value) => value.records],
      ['mnema_search', { query: 'regenerating the changelog' }, ['search', 'regenerating the changelog'], (value) => value],
      ['mnema_tool_lookup', { query: 'migrating', adapters: ['none'], explain: true },
        ['tool', 'find', 'migrating', '--adapters', 'none', '--explain'], (value) => value.current],
      ['mnema_boot', { task: 'speeding up dashboard queries', explain: true, budget: 1200 },
        ['boot', '--task', 'speeding up dashboard queries', '--explain', '--budget', '1200'], (value) => value.records],
    ];
    for (const [tool, args, cliArgs, pick] of cases) {
      const result = await client.call(tool, args);
      assert.equal(result.isError, undefined, `${tool} ${JSON.stringify(args)}`);
      const text = (await runCli([...cliArgs, '--root', root])).stdout;
      assert.equal(result.content[0].text, text, `${tool} text parity`);
      const cli = await cliJson([...cliArgs, '--root', root]);
      const structuredIds = tool === 'mnema_tool_lookup' ? ids(result.structuredContent.current) : ids(result.structuredContent.records);
      assert.deepEqual(structuredIds, ids(pick(cli)), `${tool} record parity`);
      if (args.explain) assert.deepEqual(result.structuredContent.retrieval, cli.retrieval, `${tool} retrieval parity`);
      else assert.equal(result.structuredContent.retrieval, undefined);
    }

    const bad = await client.call('mnema_search', { query: 'cache', adapters: ['vectors'] });
    assert.equal(bad.isError, true);
  } finally {
    await client.close();
  }
});

test('tool lookup ranks each group separately and keeps candidates opt-in', async () => {
  const records = await loadCorpus();
  const session = createRetrievalSession({ root: await mkdtemp(join(tmpdir(), 'mnema-retrieval-')), corpus: records, config: defaultRetrievalConfig(), useIndex: false });
  const { matches, explain } = await findToolRecordsFused(session, records, 'migration', { includeCandidates: false });
  assert.deepEqual(ids(matches.current), ['mem_retrieval_0003']);
  assert.deepEqual(ids(matches.retiredWarnings), ['mem_retrieval_0004']);
  assert.deepEqual(matches.candidates, []);
  assert.deepEqual(Object.keys(explain), ['current', 'retiredWarnings']);
});
