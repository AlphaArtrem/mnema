// Phase 42.6: a search does less work per call (each word tokenized once, phrase
// pairs and statement parts built only for scored records, no copy of the
// records for the built-in adapters, no second lexical ranking without the
// index, adapters overlapped, embedding rows decoded on demand, sort keys built
// once) and returns exactly what it returned before.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareCorpus, rankLexical, tokenize } from '../lib/memory/lexical.mjs';
import { createRetrievalSession } from '../lib/memory/retrieval-adapters/index.mjs';
import { defaultRetrievalConfig } from '../lib/memory/retrieval-adapters/config.mjs';
import { createSqliteFtsAdapter } from '../lib/memory/retrieval-adapters/sqlite-fts.mjs';
import { cacheEntryKey, createEmbeddingsAdapter, embedWithCache } from '../lib/memory/retrieval-adapters/embeddings.mjs';
import { readBinaryStore } from '../lib/memory/retrieval-adapters/embeddings-store.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';

// Hermetic: never probe LM Studio or other providers on the test machine.
process.env.MNEMA_DISCOVERY = 'off';

let sequence = 0;
function record(subject, statement, extra = {}) {
  sequence += 1;
  return {
    id: `mem_speed_${String(sequence).padStart(4, '0')}`,
    type: 'decision',
    scope: 'project',
    status: 'accepted',
    created_at: `2026-11-${String(sequence % 28 + 1).padStart(2, '0')}T00:00:00Z`,
    subject,
    statement,
    tags: [],
    evidence: [{ ref: 'docs/notes.md:1', quote: '' }],
    ...extra,
  };
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

const ids = (matches) => matches.map((match) => match.record.id);

test('a word tokenizes the same way every time and a caller cannot change the cached tokens', () => {
  const first = tokenize('dailyTipCeilingSol dailyTipCeilingSol');
  assert.deepEqual(first, ['dailytipceilingsol', 'dai', 'tip', 'ceil', 'sol', 'dailytipceilingsol', 'dai', 'tip', 'ceil', 'sol']);
  first.length = 0;
  first.push('changed');
  assert.deepEqual(tokenize('dailyTipCeilingSol'), ['dailytipceilingsol', 'dai', 'tip', 'ceil', 'sol']);
  assert.deepEqual(tokenize("a wallet's cap"), tokenize('a wallets cap'));
});

test('an adjacent phrase still earns the phrase bonus when pairs are built on demand', () => {
  const together = record('fee note', 'The daily tip ceiling holds for every wallet on the box.');
  const apart = record('fee note', 'The daily ceiling holds; each tip for every wallet on the box.');
  const ranked = rankLexical([apart, together], 'daily tip ceiling');
  assert.deepEqual(ids(ranked), [together.id, apart.id]);
  assert.ok(ranked[0].score > ranked[1].score);
});

test('multi-part statements rank and score the same cold, warm, or on copied records', () => {
  const table = record('roster', 'Wallet ferre runs exit B. Wallet Anglio buys at 0.20 SOL with a 30% target. Wallet martinshkreli is paused until the bucket is topped up. Wallet sh4vwty is retired.');
  const loose = record('wallet note', 'Anglio was a finalist; its ticket and target were set later in another document with many other words.');
  const records = [loose, table];
  const query = 'Anglio ticket target';
  const cold = rankLexical(records, query);
  const warm = rankLexical(records, query, prepareCorpus(records));
  const copied = rankLexical(structuredClone(records), query);
  assert.deepEqual(ids(warm), ids(cold));
  assert.deepEqual(ids(copied), ids(cold));
  assert.deepEqual(cold.map((match) => match.score), warm.map((match) => match.score));
  assert.deepEqual(cold.map((match) => match.score), copied.map((match) => match.score));
});

test('the built-in adapters read frozen records without changing them', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mnema-speed-'));
  const records = deepFreeze([
    record('daily tip ceiling', 'The daily tip ceiling is 2 SOL across all wallets.'),
    record('rent sweep', 'rentSweep runs every 30 minutes with minClosableAccounts 15.'),
    { ...record('archive chunk', 'A dated report about the daily tip ceiling.'), kind: 'archive', status: 'archive' },
  ]);
  const lexical = createSqliteFtsAdapter();
  const embeddings = createEmbeddingsAdapter({ ...defaultRetrievalConfig().adapters.embeddings, enabled: true, provider: 'local' });
  for (const adapter of [lexical, embeddings]) {
    assert.equal(adapter.readOnly, true, `${adapter.name} is marked read-only`);
    const context = { root, corpus: records };
    assert.equal((await adapter.available(context)).ok, true, `${adapter.name} available`);
    const output = await adapter.search('daily tip ceiling', records, { context, limit: 5 });
    assert.ok(output.hits.length > 0, `${adapter.name} returns hits`);
  }
});

test('the lexical adapter ranks archive chunks with the records and adds no note', async () => {
  const records = [
    record('daily tip ceiling', 'The daily tip ceiling is 2 SOL across all wallets.'),
    { ...record('archive chunk', 'A dated report about the daily tip ceiling.'), kind: 'archive', status: 'archive' },
  ];
  const adapter = createSqliteFtsAdapter();
  const context = { root: await mkdtemp(join(tmpdir(), 'mnema-search-speed-')), corpus: records };
  await adapter.available(context);
  const output = await adapter.search('daily tip ceiling', records, { context, limit: 5 });
  assert.deepEqual(output.hits.map((hit) => hit.id), ids(rankLexical(records, 'daily tip ceiling')));
  assert.deepEqual(output.notes, []);
});

test('adapters run at the same time, optional ones started first, and report in configured order', async () => {
  const first = record('alpha', 'alpha beta');
  const second = record('beta', 'beta gamma');
  const started = [];
  const adapter = (name, hits, delay) => ({
    name,
    kind: 'custom',
    weight: 1,
    async available() {
      return { ok: true, detail: 'scripted' };
    },
    async search() {
      started.push(name);
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      return { hits };
    },
  });
  const leading = adapter('leading', [{ id: first.id, score: 2 }, { id: second.id, score: 1 }], 0);
  const slow = adapter('slow', [{ id: second.id, score: 3 }], 20);
  const session = createRetrievalSession({ root: tmpdir(), corpus: [first, second], adapters: [leading, slow] });

  const ranked = await session.rank('alpha', [first, second], { limit: 5 });

  assert.deepEqual(started, ['slow', 'leading']);
  assert.deepEqual(ranked.explain.adapters.map((report) => report.name), ['leading', 'slow']);
  // Weighted RRF with k=60: second is #2 for leading and #1 for slow, first is #1 for leading only.
  assert.deepEqual(ranked.records.map((entry) => entry.id), [second.id, first.id]);
});

test('the embeddings store decodes rows on demand and returns the same vectors as a fresh run', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mnema-speed-store-'));
  await initMemoryProject(root, { now: new Date('2026-09-01T10:00:00Z') });
  const byText = new Map([
    ['alpha', [0.5, -0.25, 0.125, 0.75]],
    ['beta', [-0.5, 0.25, 0.625, -0.125]],
    ['gamma', [0.1, 0.2, 0.3, 0.4]],
  ]);
  const provider = { name: 'local', key: 'stub-lazy', inputTypes: false, async embed(texts) { return texts.map((text) => byText.get(text)); } };
  const first = await embedWithCache(provider, ['alpha', 'beta', 'gamma'], null, { root });
  assert.equal(first.computed, 3);

  const base = join(root, '.mnema', 'cache', 'embeddings', provider.name);
  const { state, store } = await readBinaryStore(base, provider.key, []);
  assert.equal(state, 'ok');
  assert.equal(store.vectors.size, 3);
  const key = cacheEntryKey(provider, 'beta');
  assert.equal(store.vectors.has(key), true);
  assert.equal(store.vectors.get('missing'), undefined);
  assert.deepEqual([...store.vectors.get(key)], [...first.vectors[1]]);
  assert.equal(store.vectors.get(key), store.vectors.get(key), 'a decoded row is kept');
  assert.deepEqual(new Set(store.vectors.keys()), new Set(['alpha', 'beta', 'gamma'].map((text) => cacheEntryKey(provider, text))));
  assert.equal([...store.vectors].length, 3);

  const cached = await embedWithCache(provider, ['gamma', 'alpha'], null, { root });
  assert.equal(cached.computed, 0);
  assert.deepEqual(cached.vectors.map((vector) => [...vector]), [[...first.vectors[2]], [...first.vectors[0]]]);
});
