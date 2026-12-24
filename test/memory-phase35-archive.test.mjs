// Phase 35.2: archive docs become dated, searchable chunks that are never reviewed.
//
// A doc in the `archive` class (a dated report, a history page) is not turned
// into candidate facts: a pilot's report tables made thousands of unreviewable
// one-row "facts". Instead each section is indexed as a dated chunk in
// `.mnema/cache/archive-index.jsonl` (derived, rebuildable, never in the
// ledger). Search returns chunks as results labelled `AS OF <date> (archive)`,
// ranked below records of similar relevance. Nothing here reaches the inbox,
// review, reconciliation, disputes, or the guard.
// See website/docs/project-memory/design/adoption-and-ranking.md.
//
// Hermetic: discovery off, temp projects only, no network, no model.
import { execFile as execFileCallback, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { runDocImport } from '../lib/memory/doc-import.mjs';
import { runAutoReview } from '../lib/memory/auto-review.mjs';
import { bootMemory, searchMemory } from '../lib/memory/operations.mjs';
import { defaultPolicy } from '../lib/memory/policy.mjs';
import { fuseRankings } from '../lib/memory/retrieval-adapters/index.mjs';
import { defaultRetrievalConfig } from '../lib/memory/retrieval-adapters/config.mjs';
import { applyCurrency } from '../lib/memory/currency-rank.mjs';
import { ARCHIVE_LIMITS, buildArchiveChunks, readArchiveIndex, refreshArchiveIndex } from '../lib/memory/archive-index.mjs';
import { fromRepoRoot } from './helpers/paths.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const serverPath = fromRepoRoot('bin', 'mnema-mcp.mjs');
const NOW = new Date('2026-10-08T10:00:00Z');
const CLASSES = { archive: ['reports/**'], transient: [] };

function cleanEnv() {
  const env = { ...process.env };
  delete env.CLAUDE_PROJECT_DIR;
  delete env.MNEMA_BIN;
  delete env.ANTHROPIC_API_KEY;
  delete env.MNEMA_AI_PROVIDER;
  return env;
}

const REPORT = [
  '# Benchmark Report',
  '',
  'Measured 2025-12-14 against the staging environment.',
  '',
  '## Throughput by worker count',
  '',
  '| Workers | Jobs per second | Queue depth |',
  '| --- | --- | --- |',
  '| 4 | 155 | 555 |',
  '| 12 | 395 | 215 |',
  '',
  '## Cache hit rate by TTL',
  '',
  '| TTL | Hit rate |',
  '| --- | --- |',
  '| 60 seconds | 57% |',
  '| 300 seconds | 77% |',
  '',
  '## 2025-11-03 incident review',
  '',
  'The replica lagged for nine minutes after the failover.',
  '',
].join('\n');

const TRAPS = [
  '# Operations',
  '',
  '- Never restart the primary replica during a backup window.',
  '',
].join('\n');

async function fixtureProject({ files = { 'reports/2025-12-benchmark.md': REPORT }, classes = CLASSES } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-p35-archive-'));
  await initMemoryProject(root, { now: NOW });
  const policy = { ...defaultPolicy(), doc_import: { classes } };
  await writeFile(join(root, '.mnema', 'policy.yaml'), `${JSON.stringify(policy, null, 2)}\n`, 'utf8');
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text, 'utf8');
  }
  return root;
}

async function importDocs(root, options = {}) {
  const result = await runDocImport(root, { ai: 'off', now: NOW, env: cleanEnv(), ...options });
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.diagnostics));
  return result;
}

async function search(root, query, options = {}) {
  const result = await searchMemory(root, query, options);
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.diagnostics));
  return result;
}

const indexPath = (root) => join(root, '.mnema', 'cache', 'archive-index.jsonl');

async function readText(path) {
  return readFile(path, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
}

function accepted(id, fields) {
  return {
    schema_version: 'project-memory.event.v1',
    id,
    type: 'result',
    scope: 'project',
    status: 'accepted',
    valid_from: '2026-01-11T00:00:00Z',
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: 'docs/ops.md', quote: 'measured', observed_at: '2026-01-11T00:00:00Z' }],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: '2026-01-11T00:00:00Z' },
    tags: [],
    created_by: 'importer',
    created_at: '2026-01-11T00:00:00Z',
    ...fields,
  };
}

async function addAccepted(root, records) {
  const path = join(root, '.mnema', 'events.jsonl');
  await writeFile(path, `${await readText(path)}${records.map((record) => JSON.stringify(record)).join('\n')}\n`, 'utf8');
}

// ---------------------------------------------------------------------------
// Chunking

test('chunking: one chunk per section, dated by the section or by the doc\'s measured line', () => {
  const chunks = buildArchiveChunks('reports/r.md', REPORT.split('\n'));
  assert.deepEqual(chunks.map((chunk) => chunk.section), [
    'Benchmark Report',
    'Benchmark Report > Throughput by worker count',
    'Benchmark Report > Cache hit rate by TTL',
    'Benchmark Report > 2025-11-03 incident review',
  ]);
  const [intro, throughput, cache, incident] = chunks;
  for (const chunk of chunks) {
    assert.match(chunk.id, /^mem_archive_[0-9a-f]{12}$/);
    assert.equal(chunk.kind, 'archive');
    assert.equal(chunk.doc, 'reports/r.md');
    assert.match(chunk.doc_sha, /^sha256:[0-9a-f]{64}$/);
    assert.ok(chunk.statement.length > 0 && chunk.statement.length <= ARCHIVE_LIMITS.chunkChars);
    assert.ok(!/\s{2}|\n/.test(chunk.statement), 'whitespace is collapsed');
  }
  assert.equal(intro.as_of, '2025-12-14', 'the measured line dates its own section');
  assert.equal(throughput.as_of, '2025-12-14', 'a section with no date takes the doc\'s newest era date');
  assert.equal(cache.as_of, '2025-12-14');
  assert.equal(incident.as_of, '2025-11-03', 'a section with its own date keeps it');
  assert.equal(throughput.subject, 'benchmark report > throughput by worker count');
  assert.deepEqual(throughput.evidence, [{ kind: 'file', ref: 'reports/r.md:5-10' }]);
  assert.ok(throughput.statement.includes('395'), 'table rows are in the chunk text');
  assert.ok(throughput.statement.includes('Jobs per second'), 'the header travels with its rows');
});

test('chunking: a section\'s own date is used when the doc has no newer one', () => {
  const lines = ['# Log', '', '## 2025-11-03 incident review', '', 'The replica lagged.', '', '## Notes', '', 'Nothing dated here.'];
  const [incident, notes] = buildArchiveChunks('reports/log.md', lines);
  assert.equal(incident.as_of, '2025-11-03');
  assert.equal(notes.as_of, '2025-11-03', 'an undated section falls back to the doc\'s newest era date');
  const undated = buildArchiveChunks('reports/plain.md', ['# Plain', '', 'No dates at all.']);
  assert.equal(undated[0].as_of, '');
});

test('chunking: a long section splits at row and paragraph boundaries, never mid-row', () => {
  const rows = Array.from({ length: 60 }, (_, index) => `| /api/path-${index} | p50 ${40 + index} ms | p99 ${180 + index} ms | ${1000 + index} req |`);
  const lines = ['# Latency', '', 'Measured 2025-12-14.', '', '| Endpoint | p50 | p99 | Volume |', '| --- | --- | --- | --- |', ...rows];
  const chunks = buildArchiveChunks('reports/latency.md', lines).filter((chunk) => chunk.section === 'Latency' && chunk.statement.includes('/api/path-'));
  assert.ok(chunks.length >= 3, `the table is split: ${chunks.length}`);
  const seen = [];
  for (const chunk of chunks) {
    assert.ok(chunk.statement.length <= ARCHIVE_LIMITS.chunkChars, `chunk of ${chunk.statement.length} chars`);
    assert.equal(chunk.as_of, '2025-12-14');
    for (const match of chunk.statement.matchAll(/\/api\/path-(\d+) \| p50 \d+ ms \| p99 \d+ ms \| \d+ req \|/g)) seen.push(Number(match[1]));
    const [, start, end] = chunk.evidence[0].ref.match(/:(\d+)-(\d+)$/);
    assert.ok(Number(start) <= Number(end));
  }
  assert.deepEqual(seen, rows.map((_, index) => index), 'every row appears once, whole, in order');
  assert.equal(new Set(chunks.map((chunk) => chunk.id)).size, chunks.length, 'chunk ids are distinct');
});

test('chunking: ids are stable across rebuilds and change with the text', () => {
  const first = buildArchiveChunks('reports/r.md', REPORT.split('\n'));
  const again = buildArchiveChunks('reports/r.md', REPORT.split('\n'));
  assert.deepEqual(again.map((chunk) => chunk.id), first.map((chunk) => chunk.id));
  const edited = buildArchiveChunks('reports/r.md', REPORT.replace('| 12 | 395 | 215 |', '| 12 | 401 | 215 |').split('\n'));
  assert.notEqual(edited[1].id, first[1].id);
  assert.equal(edited[2].id, first[2].id, 'an unedited section after it keeps its id');
  const moved = buildArchiveChunks('reports/other.md', REPORT.split('\n'));
  assert.notEqual(moved[1].id, first[1].id, 'the path is part of the id');
});

test('chunking: at most 200 chunks per doc', () => {
  const lines = Array.from({ length: 300 }, (_, index) => [`## Section ${index}`, '', `Fact number ${index}.`, '']).flat();
  const chunks = buildArchiveChunks('reports/many.md', lines);
  assert.equal(ARCHIVE_LIMITS.chunksPerDoc, 200);
  assert.equal(chunks.length, 200);
  assert.equal(chunks[0].section, 'Section 0');
});

test('chunking: an empty or heading-only doc yields no chunks', () => {
  assert.deepEqual(buildArchiveChunks('reports/empty.md', []), []);
  assert.deepEqual(buildArchiveChunks('reports/headings.md', ['# One', '', '## Two']), []);
});

// ---------------------------------------------------------------------------
// The index file

test('refresh: indexes archive docs, keeps an unchanged doc, re-chunks an edited one', async () => {
  const root = await fixtureProject();
  const first = await refreshArchiveIndex(root, ['reports/2025-12-benchmark.md'], { classes: CLASSES });
  assert.equal(first.ok, true);
  assert.equal(first.docs, 1);
  assert.equal(first.chunks, 4);
  assert.deepEqual(first.rebuilt, ['reports/2025-12-benchmark.md']);
  const before = await readArchiveIndex(root);
  assert.equal(before.chunks.length, 4);
  assert.deepEqual(before.diagnostics, []);

  const unchanged = await refreshArchiveIndex(root, ['reports/2025-12-benchmark.md'], { classes: CLASSES });
  assert.deepEqual(unchanged.rebuilt, []);
  assert.deepEqual(unchanged.reused, ['reports/2025-12-benchmark.md']);
  assert.deepEqual((await readArchiveIndex(root)).chunks, before.chunks);

  await writeFile(join(root, 'reports', '2025-12-benchmark.md'), REPORT.replace('395', '401'), 'utf8');
  const edited = await refreshArchiveIndex(root, ['reports/2025-12-benchmark.md'], { classes: CLASSES });
  assert.deepEqual(edited.rebuilt, ['reports/2025-12-benchmark.md']);
  const after = (await readArchiveIndex(root)).chunks;
  assert.equal(after.length, 4);
  assert.ok(after.some((chunk) => chunk.statement.includes('401')));
  assert.ok(!after.some((chunk) => chunk.statement.includes('395')));
});

test('refresh: a run over some docs keeps the chunks of archive docs it did not read', async () => {
  const root = await fixtureProject({ files: { 'reports/a.md': REPORT, 'reports/b.md': REPORT.replace('Throughput', 'Capacity') } });
  await refreshArchiveIndex(root, ['reports/a.md', 'reports/b.md'], { classes: CLASSES });
  const total = (await readArchiveIndex(root)).chunks.length;
  const second = await refreshArchiveIndex(root, ['reports/a.md'], { classes: CLASSES });
  assert.equal(second.chunks, total, 'reports/b.md is still archive-class and still on disk');
});

test('refresh: a doc no longer archive-class, or deleted, loses its chunks', async () => {
  const root = await fixtureProject({ files: { 'reports/a.md': REPORT, 'reports/b.md': REPORT.replace('Throughput', 'Capacity') } });
  await refreshArchiveIndex(root, ['reports/a.md', 'reports/b.md'], { classes: CLASSES });

  await rm(join(root, 'reports', 'b.md'));
  const deleted = await refreshArchiveIndex(root, ['reports/a.md'], { classes: CLASSES });
  assert.deepEqual(deleted.dropped, ['reports/b.md']);
  assert.deepEqual([...new Set((await readArchiveIndex(root)).chunks.map((chunk) => chunk.doc))], ['reports/a.md']);

  const declassed = await refreshArchiveIndex(root, [], { classes: { archive: [], transient: [] } });
  assert.deepEqual(declassed.dropped, ['reports/a.md']);
  assert.deepEqual((await readArchiveIndex(root)).chunks, []);
});

test('refresh: with nothing to index and no index file, nothing is written', async () => {
  const root = await fixtureProject({ files: {} });
  const result = await refreshArchiveIndex(root, [], { classes: CLASSES });
  assert.equal(result.ok, true);
  assert.equal(result.chunks, 0);
  assert.equal(await readText(indexPath(root)), '');
  await assert.rejects(stat(indexPath(root)), { code: 'ENOENT' });
});

test('refresh: a dry run counts the chunks and writes nothing', async () => {
  const root = await fixtureProject();
  const result = await refreshArchiveIndex(root, ['reports/2025-12-benchmark.md'], { classes: CLASSES, dryRun: true });
  assert.equal(result.chunks, 4);
  await assert.rejects(stat(indexPath(root)), { code: 'ENOENT' });
});

test('index: a missing file is empty and a corrupt line is skipped, reported, and repaired by the next refresh', async () => {
  const root = await fixtureProject();
  assert.deepEqual(await readArchiveIndex(root), { chunks: [], diagnostics: [] });

  await refreshArchiveIndex(root, ['reports/2025-12-benchmark.md'], { classes: CLASSES });
  const lines = (await readText(indexPath(root))).split('\n').filter(Boolean);
  lines.splice(1, 0, '{"id": "mem_archive_broken", ');
  await writeFile(indexPath(root), `${lines.join('\n')}\n`, 'utf8');

  const read = await readArchiveIndex(root);
  assert.equal(read.chunks.length, 4, 'the good lines are all returned');
  assert.equal(read.diagnostics.length, 1);
  assert.equal(read.diagnostics[0].code, 'archive.malformed_line');
  assert.match(read.diagnostics[0].path, /archive-index\.jsonl:2$/);

  const repaired = await refreshArchiveIndex(root, ['reports/2025-12-benchmark.md'], { classes: CLASSES });
  assert.deepEqual(repaired.rebuilt, ['reports/2025-12-benchmark.md'], 'a damaged index is rebuilt rather than trusted');
  assert.deepEqual((await readArchiveIndex(root)).diagnostics, []);
});

// ---------------------------------------------------------------------------
// Import

test('import: archive docs are indexed, reported, and produce no candidates', async () => {
  const root = await fixtureProject({ files: { 'docs/traps.md': TRAPS, 'reports/2025-12-benchmark.md': REPORT } });
  const result = await importDocs(root, { paths: ['docs', 'reports'] });
  assert.equal(result.totals.archive_docs, 1);
  assert.equal(result.archive_chunks, 4);
  assert.match(result.text, /Archive: 1 doc\(s\) indexed as 4 dated chunk\(s\) \(not reviewed\)/);
  const inbox = (await readText(join(root, '.mnema', 'inbox.jsonl'))).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.ok(inbox.length > 0);
  for (const record of inbox) {
    assert.ok(!record.evidence.some((item) => item.ref.startsWith('reports/')), `${record.id} cites the archive doc`);
    assert.ok(!record.id.startsWith('mem_archive_'));
  }
  assert.equal((await readArchiveIndex(root)).chunks.length, 4);
});

test('import: a dry run reports the chunk count and writes no index', async () => {
  const root = await fixtureProject();
  const result = await importDocs(root, { paths: ['reports'], dryRun: true });
  assert.equal(result.archive_chunks, 4);
  assert.match(result.text, /Archive: 1 doc\(s\) indexed as 4 dated chunk\(s\) \(not reviewed\)/);
  await assert.rejects(stat(indexPath(root)), { code: 'ENOENT' });
});

test('import: indexing never touches the ledger or the inbox', async () => {
  const root = await fixtureProject();
  const events = join(root, '.mnema', 'events.jsonl');
  const inbox = join(root, '.mnema', 'inbox.jsonl');
  const before = [await readText(events), await readText(inbox)];
  await importDocs(root, { paths: ['reports'] });
  assert.deepEqual([await readText(events), await readText(inbox)], before);
  assert.equal((await readText(indexPath(root))).split('\n').filter(Boolean).length, 4);

  const review = await runAutoReview(root, { noAi: true, now: NOW, env: cleanEnv() });
  assert.equal(review.ok, true);
  assert.deepEqual([await readText(events), await readText(inbox)], before, 'auto-review has nothing to see');
  assert.ok(!JSON.stringify(review).includes('mem_archive_'));
});

test('import: removing the archive glob drops the chunks on the next import', async () => {
  const root = await fixtureProject({ files: { 'docs/traps.md': TRAPS, 'reports/2025-12-benchmark.md': REPORT } });
  await importDocs(root, { paths: ['docs', 'reports'] });
  assert.equal((await readArchiveIndex(root)).chunks.length, 4);
  await writeFile(join(root, '.mnema', 'policy.yaml'), `${JSON.stringify(defaultPolicy(), null, 2)}\n`, 'utf8');
  await importDocs(root, { paths: ['docs'] });
  assert.deepEqual((await readArchiveIndex(root)).chunks, []);
});

// ---------------------------------------------------------------------------
// Search

test('search: an archive chunk is a dated result labelled as archive', async () => {
  const root = await fixtureProject();
  await importDocs(root, { paths: ['reports'] });
  const result = await search(root, 'jobs per second at 12 workers');
  const [top] = result.records;
  assert.ok(top, 'the report answers');
  assert.equal(top.kind, 'archive');
  assert.equal(top.status, 'archive');
  assert.equal(top.as_of, '2025-12-14');
  assert.equal(top.doc, 'reports/2025-12-benchmark.md');
  assert.equal(top.section, 'Benchmark Report > Throughput by worker count');
  assert.match(top.id, /^mem_archive_[0-9a-f]{12}$/);
  assert.ok(top.statement.includes('395'));
  assert.match(result.text, /AS OF 2025-12-14 \(archive\):/);
  assert.match(result.text, new RegExp(`\`${top.id}\``));
  assert.match(result.text, /Evidence: file:reports\/2025-12-benchmark\.md:5-10/);
});

test('search: an undated chunk prints ARCHIVE:', async () => {
  const root = await fixtureProject({ files: { 'reports/plain.md': '# Plain\n\n## Zebra census\n\nThe zebra herd numbers forty.\n' } });
  await importDocs(root, { paths: ['reports'] });
  const result = await search(root, 'zebra herd');
  assert.equal(result.records[0].as_of, '');
  assert.match(result.text, /ARCHIVE: /);
  assert.doesNotMatch(result.text, /AS OF/);
});

test('search: --no-archive (includeArchive false) excludes chunks, and a project with no index is unaffected', async () => {
  const root = await fixtureProject();
  await importDocs(root, { paths: ['reports'] });
  const without = await search(root, 'jobs per second', { includeArchive: false });
  assert.deepEqual(without.records, []);
  assert.doesNotMatch(without.text, /archive/i);

  const bare = await fixtureProject({ files: {} });
  const none = await search(bare, 'jobs per second');
  assert.deepEqual(none.records, []);
});

test('search: the limit applies to the fused list that includes chunks', async () => {
  const root = await fixtureProject();
  await importDocs(root, { paths: ['reports'] });
  const result = await search(root, 'benchmark report measured', { limit: 2 });
  assert.equal(result.records.length, 2);
});

test('search: an accepted record of similar relevance outranks the archive chunk', async () => {
  const root = await fixtureProject();
  await importDocs(root, { paths: ['reports'] });
  await addAccepted(root, [accepted('mem_live_throughput', {
    subject: 'throughput by worker count',
    statement: 'Throughput by worker count: 12 workers run 395 jobs per second at queue depth 215.',
  })]);
  const result = await search(root, 'throughput by worker count jobs per second');
  const ids = result.records.map((record) => record.id);
  assert.equal(ids[0], 'mem_live_throughput');
  assert.ok(result.records.some((record) => record.kind === 'archive'), 'the chunk is still returned');
});

test('search: the archive handicap is a currency multiplier, and a lone chunk is still returned', () => {
  const record = { id: 'mem_a', created_at: '2026-01-01T00:00:00Z', status: 'accepted' };
  const chunk = { id: 'mem_archive_aaaaaaaaaaaa', kind: 'archive', status: 'archive' };
  const hits = (...ids) => ids.map((id, index) => ({ id, score: 10 - index, rank: index + 1 }));
  const currency = defaultRetrievalConfig().currency;
  const rank = (intent, ...ids) => applyCurrency(
    fuseRankings([{ name: 'lexical', weight: 1, hits: hits(...ids) }], [record, chunk], { rrfK: 60 }),
    intent,
    currency,
  );
  const present = rank('present', chunk.id, record.id);
  assert.deepEqual(present.map((entry) => entry.record.id), [record.id, chunk.id], 'rank 1 chunk falls below rank 2 record');
  assert.equal(present[1].fused, 0.5 / 61);
  // Half strength for a question with no time in it; none for a question about the past.
  assert.equal(rank('neutral', chunk.id, record.id)[1].fused, 0.75 / 61);
  assert.equal(rank('past', chunk.id, record.id)[0].record.id, chunk.id, 'a question about the past leaves the chunk at rank 1');
  assert.deepEqual(rank('present', chunk.id).map((entry) => entry.record.id), [chunk.id]);
});

test('search: chunks never take part in disputes', async () => {
  const root = await fixtureProject({
    files: {
      'reports/ttl-a.md': '# TTL\n\nMeasured 2025-11-01.\n\n## Cache TTL setting\n\nThe cache TTL is 60 seconds.\n',
      'reports/ttl-b.md': '# TTL\n\nMeasured 2025-12-01.\n\n## Cache TTL setting\n\nThe cache TTL is 120 seconds.\n',
    },
  });
  await importDocs(root, { paths: ['reports'] });
  const result = await search(root, 'cache TTL setting seconds');
  const chunks = result.records.filter((record) => record.kind === 'archive' && record.section.endsWith('Cache TTL setting'));
  assert.equal(chunks.length, 2, 'two chunks that give the setting different values');
  for (const chunk of result.records) {
    assert.equal(chunk.disputed, undefined);
    assert.equal(chunk.pending_correction, undefined);
  }
  assert.doesNotMatch(result.text, /DISPUTED/);
});

test('search: a damaged index line is skipped and noted, not thrown', async () => {
  const root = await fixtureProject();
  await importDocs(root, { paths: ['reports'] });
  await writeFile(indexPath(root), `${await readText(indexPath(root))}not json\n`, 'utf8');
  const result = await search(root, 'jobs per second');
  assert.equal(result.records[0].kind, 'archive');
  assert.match(result.text, /1 unreadable line\(s\) in the archive index were skipped/);
});

// ---------------------------------------------------------------------------
// Boot

test('boot: a briefing without a task never includes chunks, a task includes the matching ones', async () => {
  const root = await fixtureProject();
  await importDocs(root, { paths: ['reports'] });
  await addAccepted(root, [accepted('mem_unrelated', { type: 'trap', scope: 'file', subject: 'primary restarts', statement: 'Never restart the primary during a backup.' })]);

  const plain = await bootMemory(root, {});
  assert.equal(plain.ok, true);
  assert.ok(!plain.text.includes('mem_archive_'));
  assert.ok(plain.records.every((record) => record.kind !== 'archive'));

  const task = await bootMemory(root, { task: 'jobs per second at 12 workers' });
  assert.equal(task.ok, true);
  assert.ok(task.records.some((record) => record.kind === 'archive'));
  assert.match(task.text, /AS OF 2025-12-14 \(archive\):/);
});

// ---------------------------------------------------------------------------
// CLI and MCP

async function cli(root, args) {
  return execFile(process.execPath, [cliPath, ...args, '--root', root], { cwd: fromRepoRoot(), env: cleanEnv() });
}

class McpClient {
  constructor(root) {
    this.child = spawn(process.execPath, [serverPath, '--root', root], { stdio: ['pipe', 'pipe', 'pipe'], env: cleanEnv() });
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
    const response = new Promise((resolve) => this.pending.set(id, resolve));
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return response;
  }

  async call(name, args) {
    const response = await this.request('tools/call', { name, arguments: args });
    assert.equal(response.error, undefined);
    return response.result;
  }

  async close() {
    this.child.stdin.end();
    await new Promise((resolve) => this.child.once('close', resolve));
  }
}

test('CLI: search labels chunks, --no-archive excludes them, --json carries the archive fields, show prints the chunk', async () => {
  const root = await fixtureProject();
  await importDocs(root, { paths: ['reports'] });

  const text = (await cli(root, ['search', 'jobs per second'])).stdout;
  assert.match(text, /archive AS OF 2025-12-14:/);
  assert.match((await cli(root, ['search', 'jobs per second', '--full'])).stdout, /AS OF 2025-12-14 \(archive\):/);

  const json = JSON.parse((await cli(root, ['search', 'jobs per second', '--json'])).stdout);
  assert.equal(json[0].kind, 'archive');
  assert.equal(json[0].as_of, '2025-12-14');
  assert.equal(json[0].doc, 'reports/2025-12-benchmark.md');
  assert.equal(json[0].section, 'Benchmark Report > Throughput by worker count');

  const excluded = (await cli(root, ['search', 'jobs per second', '--no-archive'])).stdout;
  assert.match(excluded, /No matching memory records/);

  const shown = JSON.parse((await cli(root, ['show', json[0].id, '--json'])).stdout);
  assert.deepEqual(shown, json[0], 'show prints the chunk search returned');
  assert.ok(shown.statement.includes('395'));

  await assert.rejects(cli(root, ['show', 'mem_archive_000000000000']), /not found/i);
});

test('MCP: search returns the same chunks as the CLI and no_archive excludes them', async () => {
  const root = await fixtureProject();
  await importDocs(root, { paths: ['reports'] });
  const client = new McpClient(root);
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'archive-test', version: '0.0.0' } });
    const result = await client.call('mnema_search', { query: 'jobs per second' });
    const cliJson = JSON.parse((await cli(root, ['search', 'jobs per second', '--json'])).stdout);
    assert.deepEqual(result.structuredContent.records.map((record) => record.id), cliJson.map((record) => record.id));
    assert.equal(result.structuredContent.records[0].kind, 'archive');
    assert.equal(result.content[0].text, (await cli(root, ['search', 'jobs per second'])).stdout);

    const excluded = await client.call('mnema_search', { query: 'jobs per second', no_archive: true });
    assert.deepEqual(excluded.structuredContent.records, []);
  } finally {
    await client.close();
  }
});
