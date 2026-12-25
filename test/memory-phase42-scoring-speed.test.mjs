// Phase 42.10: lexical scoring finds term counts and phrase pairs per query
// instead of building per-part Maps and pair Sets. These are parity guards:
// the golden file holds ids and exact scores recorded from the code before the
// change (scripts/fixtures/phase42-scoring-golden.json). The values were
// recorded on arm64, where old and new code matched bit for bit. On another CPU
// architecture (x64 CI) JIT-compiled float arithmetic can round the last bit
// differently (~4e-16), and documents that tie on score can then swap places or
// trade the last places of a truncated ranking. So: every position's score
// must match the recorded one to a relative 1e-12, and within each run of tied
// scores the set of ids must match, except the last run, which the top-40 cut
// may truncate. Seven rankings with `maxTerms` were recorded again when words no
// record holds stopped taking the place of known ones (review round 7).
// Hermetic: temp projects, no network.
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { LEXICAL_FIELD_COUNT, lexicalVersion, prepareCorpus, queryTerms, rankLexical, scoreDocument } from '../lib/memory/lexical.mjs';
import { openLexicalStore } from '../lib/memory/lexical-store.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const fixtureDir = fromRepoRoot('test', 'fixtures', 'evals', 'fixtures');
const golden = JSON.parse(await readFile(fromRepoRoot('test', 'fixtures', 'phase42-scoring-golden.json'), 'utf8'));

async function loadCorpus(file) {
  const text = await readFile(join(fixtureDir, file), 'utf8');
  return text.trim().split('\n').map((line) => JSON.parse(line));
}

async function openStore() {
  const root = await mkdtemp(join(tmpdir(), 'mnema-scoring-speed-'));
  await initMemoryProject(root, { now: new Date('2026-09-01T10:00:00Z') });
  return { root, open: async () => openLexicalStore(root, { version: await lexicalVersion(), fields: LEXICAL_FIELD_COUNT, notes: [] }) };
}

function actualFor(records, entry, store) {
  const corpus = prepareCorpus(records, store ? { store } : undefined);
  return entry.queries.map((query) => entry.optionSets.map((options) => rankLexical(records, query, corpus, options ?? undefined)
    .slice(0, 40).map((match) => [match.record.id, match.score])));
}

const SCORE_TOLERANCE = 1e-12;

const close = (left, right) => Math.abs(left - right) <= SCORE_TOLERANCE * Math.max(1, Math.abs(right));

// One ranking against its recorded version: same length, each position's score
// within SCORE_TOLERANCE, and the same ids within every run of tied scores
// except the last (which a truncated ranking may cut through).
function assertRankingMatches(actual, expected, label) {
  assert.equal(actual.length, expected.length, `${label}: length`);
  actual.forEach(([id, score], position) => assert.ok(close(score, expected[position][1]), `${label}: position ${position} (${id}) scored ${score}, recorded ${expected[position][1]}`));
  let start = 0;
  while (start < expected.length) {
    let end = start + 1;
    while (end < expected.length && close(expected[end][1], expected[start][1])) end += 1;
    if (end < expected.length) {
      const ids = (ranking) => ranking.slice(start, end).map(([id]) => id).sort();
      assert.deepEqual(ids(actual), ids(expected), `${label}: ids at positions ${start}-${end - 1}`);
    }
    start = end;
  }
}

function assertMatchesGolden(actual, expected, label) {
  actual.forEach((query, queryIndex) => query.forEach((ranking, optionIndex) => assertRankingMatches(ranking, expected[queryIndex][optionIndex], `${label} query ${queryIndex} options ${optionIndex}`)));
}

test('the golden file covers every fixture corpus with at least 30 queries', () => {
  assert.equal(Object.keys(golden).length, 4);
  for (const entry of Object.values(golden)) assert.ok(entry.queries.length >= 30);
});

test('golden parity: ids match and scores match the recorded ones without a store', async () => {
  for (const [file, entry] of Object.entries(golden)) {
    assertMatchesGolden(actualFor(structuredClone(await loadCorpus(file)), entry, null), entry.expected, file);
  }
});

test('golden parity: a cold store, then a warm reopened store, score identically', async () => {
  for (const [file, entry] of Object.entries(golden)) {
    const base = await loadCorpus(file);
    const { open } = await openStore();
    const cold = await open();
    assertMatchesGolden(actualFor(structuredClone(base), entry, cold), entry.expected, `${file} cold`);
    await cold.persist();
    const warm = await open();
    assertMatchesGolden(actualFor(structuredClone(base), entry, warm), entry.expected, `${file} warm`);
    assert.equal(warm.dirty, false, `${file}: documents came from the file`);
  }
});

test('one document scored for two queries in a row scores like a fresh one for each', async () => {
  const base = await loadCorpus('retrieval-eval.events.jsonl');
  const queries = ['cache invalidation strategy', 'migrating the schema', 'cache cache', 'scripts/migrate.mjs --plan', 'cache invalidation strategy'].map(queryTerms);
  const shared = structuredClone(base);
  const sharedCorpus = prepareCorpus(shared);
  for (const parsed of queries) {
    const fresh = structuredClone(base);
    const freshCorpus = prepareCorpus(fresh);
    shared.forEach((record, index) => {
      const expected = scoreDocument(freshCorpus, freshCorpus.documents.get(fresh[index].id), parsed);
      assert.equal(scoreDocument(sharedCorpus, sharedCorpus.documents.get(record.id), parsed), expected, `${record.id} ${parsed.sequence.join(' ')}`);
    });
  }
});
