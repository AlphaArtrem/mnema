// Phase 33: rejecting a reconciliation candidate, disputes that need the same
// subject, era markers, and change-log precedence.
//
// The pilot's owner verified their live memory against the box config and
// reported four things:
//
//   a `review reject` failed on every reconciliation candidate with
//     `ledger.supersession_link`, so a false correction could not be cleared
//     and the record it labelled stayed PENDING CORRECTION - including a
//     record that was right;
//   b all nine candidates were false: each paired two statements that are both
//     true about different subjects or different days;
//   c the dispute detector needs the same subject or the same configuration
//     key, not shared number words;
//   d a fact taken from a dated row or a "written <date>" section must carry
//     that day, not be stored as a present-tense claim. Memory had served a
//     batch size of 0.02 from a dated analysis section while the live value
//     was 0.30.
//
// And one rule to build in: a DEPLOY or APPLIED row in a dated change log
// outranks a PENDING or staged line anywhere else. Their live-config table read
// PENDING DEPLOY for a change the change log had recorded DEPLOYED nine days
// earlier, and memory imported the stale line.
//
// Hermetic: discovery off, temp projects only, no network, no model.
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { initMemoryProject, readMemoryCorpus } from '../lib/memory/store.mjs';
import { runDocImport } from '../lib/memory/doc-import.mjs';
import { searchMemory } from '../lib/memory/operations.mjs';
import { applyAutoReview, listReviewCandidates, mergeCandidates, projectReviewQueue, reviewCandidate } from '../lib/memory/review.mjs';
import { runReconcile } from '../lib/memory/reconcile.mjs';
import { validateMemoryRecords } from '../lib/memory/validate.mjs';
import { validateReconcileConfig, normalizeReconcileConfig } from '../lib/memory/reconcile-config.mjs';
import { changeState, recordChangeState, appliedOutranksPending, changeLogVocabulary } from '../lib/memory/change-log.mjs';
import { docEraDate, eraDateInText, recordEra } from '../lib/memory/era.mjs';
import {
  currencyPrecedence,
  findDisputedFacts,
  memoryDoctorReport,
  pendingCorrections,
  preferCurrentAnswers,
  rankBootRecords,
  recordLine,
} from '../lib/memory/projections.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const T0 = '2026-09-20T10:00:00Z';
const NOW = new Date('2026-09-28T10:00:00Z');

function accepted(id, overrides = {}) {
  return {
    schema_version: 'project-memory.event.v1',
    id,
    type: 'result',
    scope: 'project',
    subject: id.replace(/^mem_/, '').replace(/_/g, ' '),
    statement: `Statement for ${id}.`,
    status: 'accepted',
    valid_from: T0,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: 'docs/limits.md:5', quote: 'cited text', observed_at: T0 }],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'auto', reviewed_at: T0 },
    tags: ['doc-fact'],
    created_by: 'importer',
    created_at: T0,
    ...overrides,
  };
}

function candidate(id, overrides = {}) {
  return {
    ...accepted(id, overrides),
    status: 'candidate',
    confidence: 'medium',
    review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null },
  };
}

function toJsonl(records) {
  return records.length === 0 ? '' : `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
}

function coverageEntry(factIds) {
  return {
    sha256: 'sha256:current',
    lines: 40,
    rules: { facts: factIds.length },
    ai: { state: 'off', sections_total: 1, sections_done: [], facts: 0, dropped: 0, malformed: 0, calls: 0 },
    fact_ids: factIds,
    complete: true,
    updated_at: T0,
  };
}

async function fixtureProject({ records = [], inbox = [], coverage = null, files = {}, policy = { version: 1 } } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-p33-'));
  await initMemoryProject(root);
  await writeFile(join(root, '.mnema', 'events.jsonl'), toJsonl(records), 'utf8');
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), toJsonl(inbox), 'utf8');
  await writeFile(join(root, '.mnema', 'policy.yaml'), `${JSON.stringify(policy, null, 2)}\n`, 'utf8');
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text, 'utf8');
  }
  if (coverage) {
    await writeFile(join(root, '.mnema', 'doc-coverage.json'),
      `${JSON.stringify({ schema: 'mnema.doc-coverage.v1', docs: coverage }, null, 2)}\n`, 'utf8');
  }
  return root;
}

async function ledgerOf(root) {
  const text = await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

// ---------------------------------------------------------------------------
// a) Rejecting a reconciliation candidate
//
// The document no longer contains what the record quotes, and the record was
// reviewed by a human, so reconciliation files a `supersession` candidate that
// names it in `supersedes`. That is what labels the record PENDING CORRECTION -
// and what made it unrejectable: the rejected record went into the ledger with
// the link still on it, and the ledger requires the other side to link back.

const LIMITS_DOC = [
  '# Limits',
  '',
  '| setting | live value |',
  '| --- | --- |',
  '| retry ceiling | `worker.retries` is capped at 5 attempts and every worker must read it |',
  '',
].join('\n');

const HUMAN_REVIEWED = accepted('mem_retry_rule', {
  type: 'invariant',
  subject: 'retry ceiling',
  statement: 'Every worker must read `worker.retries`, which is capped at 3 attempts.',
  review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: T0 },
  evidence: [{ kind: 'file', ref: 'docs/limits.md:5', quote: 'the ceiling for `worker.retries` is three attempts per worker', observed_at: T0 }],
});

async function projectWithDispute() {
  const root = await fixtureProject({
    records: [HUMAN_REVIEWED],
    files: { 'docs/limits.md': LIMITS_DOC },
    coverage: { 'docs/limits.md': coverageEntry([]) },
  });
  const run = await runReconcile(root, { ai: 'off', now: NOW });
  assert.equal(run.ok, true);
  assert.equal(run.totals.disputed, 1, 'the quote is gone and a human reviewed the record, so it is disputed');
  const queue = await listReviewCandidates(root);
  const filed = queue.records.find((record) => record.tags.includes('doc-reconciled'));
  assert.ok(filed, 'the reconciliation candidate is in the inbox');
  assert.deepEqual(filed.supersedes, ['mem_retry_rule']);
  return { root, filed };
}

test('a: a reconciliation candidate can be rejected, and the label it put on a correct fact goes with it', async () => {
  const { root, filed } = await projectWithDispute();

  // Before: the record it names is labelled everywhere it is read.
  const before = await searchMemory(root, 'retry ceiling', {});
  assert.match(before.records.filter((record) => record.id === 'mem_retry_rule').map(recordLine).join('\n'), /PENDING CORRECTION/);

  const rejected = await reviewCandidate(root, filed.id, { action: 'reject', reviewer: 'human', now: NOW });
  assert.equal(rejected.ok, true, rejected.ok ? '' : JSON.stringify(rejected.diagnostics));
  assert.equal(rejected.record.status, 'rejected');
  // The claim goes with the rejection: nothing in the ledger asks the record it
  // named for a backlink to a rejected candidate.
  assert.deepEqual(rejected.record.supersedes, []);
  assert.deepEqual(validateMemoryRecords(await ledgerOf(root)), []);

  const corpus = await readMemoryCorpus(root);
  assert.equal(pendingCorrections(corpus.records).size, 0, 'the PENDING CORRECTION label is gone');
  const after = await searchMemory(root, 'retry ceiling', {});
  const line = after.records.filter((record) => record.id === 'mem_retry_rule').map(recordLine).join('\n');
  assert.equal(line.includes('PENDING CORRECTION'), false);
  // The record itself is untouched and still current.
  assert.equal(corpus.records.find((record) => record.id === 'mem_retry_rule').status, 'accepted');

  // And the rejection is auditable: the rejected record is in the ledger and
  // still names in its statement what it was about.
  const stored = (await ledgerOf(root)).find((record) => record.id === filed.id);
  assert.equal(stored.review.state, 'rejected');
  assert.match(stored.statement, /mem_retry_rule/);
});

test('a: accepting the same candidate writes the supersession links instead of failing', async () => {
  const { root, filed } = await projectWithDispute();
  const promoted = await reviewCandidate(root, filed.id, { action: 'accept', reviewer: 'human', now: NOW });
  assert.equal(promoted.ok, true, promoted.ok ? '' : JSON.stringify(promoted.diagnostics));
  assert.deepEqual(promoted.record.supersedes, ['mem_retry_rule']);

  const ledger = await ledgerOf(root);
  assert.deepEqual(validateMemoryRecords(ledger), [], 'both sides of the link are written');
  const target = ledger.find((record) => record.id === 'mem_retry_rule');
  assert.equal(target.status, 'superseded');
  assert.deepEqual(target.superseded_by, [filed.id]);
});

// `review auto` and `review auto --retry-escalated` decide through the same
// three actions, so the automatic reviewer's reject is the same path with
// reviewer `auto` and its decision details attached. An escalation is not: it
// leaves the candidate in the inbox and writes no ledger line at all.
test('a: the automatic reviewer can reject one too, with its decision recorded', async () => {
  const { root, filed } = await projectWithDispute();
  const details = {
    auto_review: {
      decision: 'reject',
      tier: 'low',
      reason: 'the document was reorganised; the record still holds',
      stages: [{ stage: 'evidence', status: 'fail', detail: 'quote not found at the cited lines' }],
      model: null,
      ai: null,
      input_hash: `sha256:${'a'.repeat(64)}`,
    },
  };
  const rejected = await applyAutoReview(projectReviewQueue(root), filed.id, { action: 'reject', now: NOW, details });
  assert.equal(rejected.ok, true, rejected.ok ? '' : JSON.stringify(rejected.diagnostics));
  assert.equal(rejected.record.review.reviewed_by, 'auto');
  assert.deepEqual(rejected.record.supersedes, []);
  assert.deepEqual(validateMemoryRecords(await ledgerOf(root)), []);
});

test('a: merging two reconciliation candidates keeps the links the ledger requires', async () => {
  const { root, filed } = await projectWithDispute();
  // A second run of the same finding, worded differently: the shape the pilot
  // had twice for one record.
  const second = {
    ...filed,
    id: 'mem_doc_reconcile_second',
    statement: `${filed.statement} Second reading.`,
  };
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), toJsonl([filed, second]), 'utf8');

  const merged = await mergeCandidates(root, filed.id, { from: [second.id], reviewer: 'human', now: NOW });
  assert.equal(merged.ok, true, merged.ok ? '' : JSON.stringify(merged.diagnostics));
  const ledger = await ledgerOf(root);
  assert.deepEqual(validateMemoryRecords(ledger), []);
  assert.deepEqual(ledger.find((record) => record.id === 'mem_retry_rule').superseded_by, [filed.id]);
});

// ---------------------------------------------------------------------------
// c) The four false shapes, and the true one
//
// Every pair below gives different numbers for a word the two statements share.
// Only the last is a disagreement.

const DATED_READ_EARLY = accepted('mem_read_early', {
  subject: 'collector alpha — the qualification read 2026-09-15: entry cost',
  statement: 'Entry cost reads p50 4.13% over 216 legs.',
});
const DATED_READ_LATE = accepted('mem_read_late', {
  subject: 'collector alpha — the qualification read 2026-09-17: entry cost',
  statement: 'Entry cost reads p50 9.83% over 57 legs.',
});

const FAILURE_RULE = accepted('mem_crash_rule', {
  subject: 'entry removal incomplete configuration',
  statement: 'Removing an entry from `service.sources` without also removing it from `service.buckets` causes a 90-second crash loop.',
});
const BUCKET_TABLE = accepted('mem_bucket_values', {
  subject: 'service buckets table: seeds per collector',
  statement: 'Seeds per collector in `service.buckets`: alpha 0.5, beta 0.15, and 25 pooled collectors at 0.1025 each.',
});

const RULE_HALF_ONE = accepted('mem_rule_verdict', {
  type: 'decision',
  subject: 'beta verdict pass fail criteria',
  statement: 'Collector beta passes at 600 closed runs if the mean at the promotion read is above 0%; it fails otherwise and pauses.',
});
const RULE_HALF_TWO = accepted('mem_rule_checkpoint', {
  type: 'decision',
  subject: 'beta checkpoint continue criteria',
  statement: 'At 300 closed runs, continue if the mean at the promotion read is above -3%; otherwise reassess.',
});

const DATED_DIAGNOSIS = accepted('mem_drop_diagnosis', {
  type: 'trap',
  subject: 'route d drop diagnosis, measured 2026-09-20',
  statement: 'All 27 route d drop diagnoses showed `route.shares.d` sending 1 share and landing none.',
});
const CURRENT_SHARES = accepted('mem_shares_now', {
  subject: 'route d drop share setting',
  statement: '`route.shares.d` is set to 0 shares and route d takes no traffic.',
});

// The true one: the same named quantity, both current, two values.
const LIVE_BATCH_OLD = accepted('mem_batch_low', {
  type: 'decision',
  subject: 'collector alpha live configuration',
  statement: 'Collector alpha is live with follow-on reads only and a 0.02 batch size.',
});
const LIVE_BATCH_NEW = accepted('mem_batch_high', {
  type: 'decision',
  subject: 'collector alpha strategy configuration',
  statement: 'Collector alpha configuration: 0.30 batch size, follow-on reads only.',
});

test('c: a dispute needs the same subject or configuration key, and the same day', () => {
  const quiet = [
    ['two dated reads of one collector', [DATED_READ_EARLY, DATED_READ_LATE]],
    ['a rule about a failure mode against a table of values', [FAILURE_RULE, BUCKET_TABLE]],
    ['the two halves of one rule', [RULE_HALF_ONE, RULE_HALF_TWO]],
    ['a dated diagnosis against the current setting', [DATED_DIAGNOSIS, CURRENT_SHARES]],
  ];
  for (const [name, pair] of quiet) {
    assert.deepEqual(findDisputedFacts(pair).map((dispute) => dispute.detail), [], name);
  }

  const real = findDisputedFacts([LIVE_BATCH_OLD, LIVE_BATCH_NEW]);
  assert.equal(real.length, 1, 'two current values for one named quantity still dispute');
  assert.match(real[0].detail, /0\.02.*0\.30|0\.30.*0\.02/);
  // And the pair's days are reported, so an era mismatch would be visible.
  assert.deepEqual(real[0].eras, ['', '']);

  // All eight records together: only the true pair is reported, and nothing
  // new appears from mixing them.
  const all = [DATED_READ_EARLY, DATED_READ_LATE, FAILURE_RULE, BUCKET_TABLE, RULE_HALF_ONE, RULE_HALF_TWO, DATED_DIAGNOSIS, CURRENT_SHARES, LIVE_BATCH_OLD, LIVE_BATCH_NEW];
  assert.deepEqual(findDisputedFacts(all).map((dispute) => dispute.records.map((record) => record.id)), [['mem_batch_high', 'mem_batch_low']]);
});

test('c: two different tools are not a disagreement', () => {
  const alpha = accepted('mem_script_alpha', {
    type: 'script',
    scope: 'command',
    subject: 'scripts/apply alpha batch30',
    statement: 'Script `bash scripts/apply-alpha-batch30.sh`: alpha batch 0.02 -> 0.30, host cap 0.2 -> 0.90.',
    evidence: [{ kind: 'file', ref: 'scripts/apply-alpha-batch30.sh', quote: 'alpha batch 0.02 -> 0.30', observed_at: T0 }],
  });
  const beta = accepted('mem_script_beta', {
    type: 'script',
    scope: 'command',
    subject: 'scripts/apply beta batch30',
    statement: 'Script `bash scripts/apply-beta-batch30.sh`: beta batch 0.50 -> 0.30, host cap 2.5 -> 1.5.',
    evidence: [{ kind: 'file', ref: 'scripts/apply-beta-batch30.sh', quote: 'beta batch 0.50 -> 0.30', observed_at: T0 }],
  });
  assert.deepEqual(findDisputedFacts([alpha, beta]), []);
});

// ---------------------------------------------------------------------------
// d) Era markers

const ERA_DOC = [
  '# Service notes',                                                                   // 1
  '',
  '## 3. Change log — newest first',                                                   // 3
  '',
  '| when | state | change |',                                                         // 5
  '| --- | --- | --- |',                                                               // 6
  '| 2026-09-19T16:06:04Z | DEPLOYED | `worker.window` 360 to 1440 minutes, and every estimator must read the wider window |', // 7
  '',
  '## Batch analysis written 2026-09-16',                                              // 9
  '',
  'At this reading the batch size is 0.02 units and every level below 30% is worse.',  // 11
  '',
  '## 1. Current state — verified 2026-09-28T00:35Z against the box config',           // 13
  '',
  '| key | live value |',                                                              // 15
  '| --- | --- |',                                                                     // 16
  '| batch size | 0.30 units, and every collector must read it |',                     // 17
  '',
].join('\n');

test('d: era detection reads a dated row, a dated heading, and a "written <date>" section', () => {
  assert.equal(eraDateInText('| 2026-09-19T16:06:04Z | DEPLOYED | anything |'), '2026-09-19');
  assert.equal(eraDateInText('- 2026-09-10: the floor was raised.'), '2026-09-10');
  assert.equal(eraDateInText('### 2026-09-15 qualification read'), '2026-09-15');
  assert.equal(eraDateInText('## Batch analysis written 2026-09-16'), '2026-09-16');
  // Currency markers are not era markers: a live section verified this morning
  // is the present state, and its facts must not be demoted.
  assert.equal(eraDateInText('## 1. Current state — verified 2026-09-28T00:35Z against the box config'), '');
  assert.equal(eraDateInText('The limit has been 6 since 2026-09-13.'), '');

  const lines = ERA_DOC.split('\n');
  assert.equal(docEraDate(lines, { start: 7, end: 7 }), '2026-09-19', 'the change-log row');
  assert.equal(docEraDate(lines, { start: 11, end: 11 }), '2026-09-16', 'the written-on section');
  assert.equal(docEraDate(lines, { start: 17, end: 17 }), '', 'the live-config row is about now');
});

test('d: the doc importer stores the day, and every read path says it', async () => {
  const root = await fixtureProject({ files: { 'docs/notes.md': ERA_DOC } });
  const imported = await runDocImport(root, { paths: ['docs/notes.md'], ai: 'off', now: NOW });
  assert.equal(imported.ok, true, imported.ok ? '' : JSON.stringify(imported.diagnostics));

  const corpus = await readMemoryCorpus(root);
  const byEra = corpus.records.filter((record) => record.status === 'candidate').map((record) => [record.as_of ?? '', record.statement]);
  const era = (day) => byEra.filter(([value]) => value === day);
  assert.ok(era('2026-09-19').some(([, statement]) => /1440/.test(statement)), `the change-log fact is dated: ${JSON.stringify(byEra)}`);
  assert.ok(era('2026-09-16').some(([, statement]) => /0\.02/.test(statement)), 'the analysis fact carries the day it was written');
  assert.ok(era('').some(([, statement]) => /0\.30/.test(statement)), 'the live-config fact claims no day');

  const dated = corpus.records.find((record) => record.as_of === '2026-09-16');
  assert.match(recordLine(dated), /AS OF 2026-09-16:/);
  // A fact with no era reads exactly as it did before.
  const undated = corpus.records.find((record) => record.status === 'candidate' && !record.as_of);
  assert.equal(recordLine(undated).includes('AS OF'), false);

  // The candidates validate, so the new field is part of the schema rather
  // than smuggled past it.
  assert.deepEqual(validateMemoryRecords(corpus.records, { requireSupersessionBacklinks: false }), []);
});

test('d: an era fact never answers "what is it now" over a current fact', async () => {
  const eraFact = accepted('mem_batch_era', {
    as_of: '2026-09-16',
    type: 'decision',
    subject: 'collector alpha batch size, written 2026-09-16',
    statement: 'At this reading the batch size is 0.02 units, and `collector.batch` is read from the analysis.',
    tags: ['current-state'],
  });
  const liveFact = accepted('mem_batch_live', {
    type: 'decision',
    subject: 'collector alpha batch size now',
    statement: 'The live batch size is 0.30 units and `collector.batch` is set to it.',
    tags: ['current-state'],
  });

  // Ranking: an era fact follows the facts that claim no day of their own in
  // "what is live or configured now".
  const groups = rankBootRecords([eraFact, liveFact], { now: NOW }).groups;
  const current = groups.find((group) => group.title.startsWith('Current State'));
  assert.deepEqual(current.records.map((record) => record.id), ['mem_batch_live', 'mem_batch_era']);

  // Retrieval: whatever relevance says, the current fact is read first.
  assert.deepEqual(
    preferCurrentAnswers([eraFact, liveFact]).map((record) => record.id),
    ['mem_batch_live', 'mem_batch_era'],
  );
  assert.equal(currencyPrecedence(eraFact, liveFact) > 0, true);

  // And it never disputes the current fact.
  assert.deepEqual(findDisputedFacts([eraFact, liveFact]), []);
});

test('d: a fact the document dates is not disputed by a later dated line about the same key', async () => {
  const eraDoc = [
    '# Live settings',
    '',
    '| key | value |',
    '| --- | --- |',
    '| routes | `route.shares` a/b/c/d **1/0/0/0 since 2026-09-22T21:51:04Z** |',
    '',
    '## Era boundaries — newest first',
    '',
    '| 2026-09-20T17:05:26Z | APPLIED | route d retired: `route.shares.d` 1 to 0, config only |',
    '',
  ].join('\n');
  const fromEraRow = accepted('mem_shares_row', {
    type: 'decision',
    subject: 'route d retirement',
    statement: 'Route d is retired; `route.shares.d` went from 1 to 0; traffic is now split a/b/c a third each.',
    evidence: [{ kind: 'file', ref: 'docs/live.md:9', quote: 'route d retired: `route.shares.d` 1 to 0, config only', observed_at: T0 }],
  });
  const root = await fixtureProject({
    records: [fromEraRow],
    files: { 'docs/live.md': eraDoc },
    coverage: { 'docs/live.md': coverageEntry([]) },
  });
  const run = await runReconcile(root, { ai: 'off', dryRun: true, now: NOW });
  assert.equal(run.totals.findings, 0, 'the row dates the fact, so the later row is not a correction');

  // The day is visible instead, read from the row the record cites.
  assert.equal(recordEra({ ...fromEraRow, evidence: [{ ...fromEraRow.evidence[0], quote: '| 2026-09-20T17:05:26Z | APPLIED | route d retired' }] }), '2026-09-20');
});

// Phase 36.3: a commit message is history, true about the day of the commit.
test('d: a record whose only evidence is a commit is an era fact on the commit day', () => {
  const commit = { kind: 'commit', ref: 'abc123def456', quote: 'Cohort LIVE: the first pooled run', observed_at: '2026-01-05T10:00:00Z' };
  const file = { kind: 'file', ref: 'docs/notes.md:3', quote: 'pool is 11 workers', observed_at: '2026-03-01T10:00:00Z' };
  const base = { subject: 'commit abc123def456', statement: 'Commit abc123def456: Cohort LIVE.', created_at: '2026-03-01T10:00:00Z', valid_from: '2026-03-01T10:00:00Z' };

  assert.equal(recordEra({ ...base, evidence: [commit] }), '2026-01-05');
  // The ledger can carry the day explicitly, and that wins.
  assert.equal(recordEra({ ...base, as_of: '2026-01-04', evidence: [commit] }), '2026-01-04');
  // A commit beside any other kind of evidence says nothing about a day.
  assert.equal(recordEra({ ...base, evidence: [commit, file] }), '');
  // No evidence, or an unreadable day, is not a commit-only record.
  assert.equal(recordEra({ ...base, evidence: [] }), '');
  assert.equal(recordEra({ ...base, evidence: [{ kind: 'commit', ref: 'abc123def456', observed_at: 'yesterday' }], valid_from: 'x', created_at: 'y' }), '');
});

// ---------------------------------------------------------------------------
// The precedence rule: the pilot's exact shape
//
// A live-config table says the change is PENDING DEPLOY. The dated change log,
// nine days earlier, records it DEPLOYED. The change log is right.

const PRECEDENCE_DOC = [
  '# Service limits',                                                                    // 1
  '',
  '## 1. Current state — verified 2026-09-28T00:35Z against the box config',             // 3
  '',
  '| key | live value |',                                                                // 5
  '| --- | --- |',                                                                       // 6
  '| `service.timeout` | 15 seconds, PENDING DEPLOY of the wider ceiling; every worker must read it |', // 7
  '',
  '## 3. Change log — newest first',                                                     // 9
  '',
  '| when | state | change |',                                                           // 11
  '| --- | --- | --- |',                                                                 // 12
  '| 2026-09-19T09:10:00Z | DEPLOYED | `service.timeout` widened to 30 seconds; every worker must read the new ceiling |', // 13
  '',
].join('\n');

const PENDING_FACT = accepted('mem_timeout_pending', {
  type: 'invariant',
  subject: '1. current state: key service.timeout live value',
  statement: 'key: `service.timeout`; live value: 15 seconds, PENDING DEPLOY of the wider ceiling; every worker must read it',
  evidence: [{ kind: 'file', ref: 'docs/limits.md:7', quote: '`service.timeout` | 15 seconds, PENDING DEPLOY of the wider ceiling; every worker must read it', observed_at: T0 }],
});

const DEPLOYED_FACT = candidate('mem_timeout_deployed', {
  type: 'invariant',
  as_of: '2026-09-19',
  subject: '3. change log — newest first: when 2026-09-19t09:10:00z state deployed',
  statement: 'when: 2026-09-19T09:10:00Z; state: DEPLOYED; change: `service.timeout` widened to 30 seconds; every worker must read the new ceiling',
  evidence: [{ kind: 'file', ref: 'docs/limits.md:13', quote: '2026-09-19T09:10:00Z | DEPLOYED | `service.timeout` widened to 30 seconds; every worker must read the new ceiling', observed_at: T0 }],
});

test('precedence: a DEPLOYED change-log row supersedes a PENDING live-config line', async () => {
  const root = await fixtureProject({
    records: [PENDING_FACT],
    inbox: [DEPLOYED_FACT],
    files: { 'docs/limits.md': PRECEDENCE_DOC },
    coverage: { 'docs/limits.md': coverageEntry(['mem_timeout_deployed']) },
  });

  const dry = await runReconcile(root, { ai: 'off', dryRun: true, now: NOW });
  assert.equal(dry.totals.findings, 1, JSON.stringify(dry.docs));
  const finding = dry.docs[0].findings[0];
  assert.equal(finding.record_id, 'mem_timeout_pending');
  assert.equal(finding.kind, 'value_contradicted');
  assert.equal(finding.action, 'supersede', 'the change log decides, whichever line is newer');
  assert.match(finding.reason, /records that change as applied where this record has it pending/);

  const run = await runReconcile(root, { ai: 'off', now: NOW });
  assert.equal(run.totals.superseded, 1);
  const ledger = await ledgerOf(root);
  assert.deepEqual(validateMemoryRecords(ledger), []);
  assert.equal(ledger.find((record) => record.id === 'mem_timeout_pending').status, 'superseded');

  // The stale line is gone from what an agent is served.
  const search = await searchMemory(root, 'service.timeout ceiling', {});
  assert.equal(search.records.some((record) => record.id === 'mem_timeout_pending'), false);
});

test('precedence: the applied entry outranks the pending line in a ranked answer', () => {
  const applied = accepted('mem_applied', { ...DEPLOYED_FACT, id: 'mem_applied', status: 'accepted', review: { state: 'reviewed', reviewed_by: 'auto', reviewed_at: T0 } });
  const pending = PENDING_FACT;
  assert.equal(appliedOutranksPending(applied, pending), true);
  assert.equal(appliedOutranksPending(pending, applied), false);
  assert.deepEqual(preferCurrentAnswers([pending, applied]).map((record) => record.id), ['mem_applied', 'mem_timeout_pending']);
});

test('precedence: the vocabulary is policy, and negated wording is pending', () => {
  assert.equal(changeState('| 2026-09-19 | APPLIED | anything |'), 'applied');
  assert.equal(changeState('the commit is NOT deployed yet'), 'pending');
  assert.equal(changeState('the ceiling is 30 seconds'), null);
  assert.equal(recordChangeState({ statement: 'nothing here', evidence: [{ quote: 'rolled out 2026-09-19' }] }), 'applied');

  // A project's own words, from the policy.
  const config = normalizeReconcileConfig({ applied_words: ['in flight'], pending_words: ['on deck'] });
  assert.deepEqual(validateReconcileConfig({ applied_words: ['in flight'], pending_words: ['on deck'] }, '$.reconcile'), []);
  const vocabulary = changeLogVocabulary(config);
  assert.equal(changeState('the change is in flight', vocabulary), 'applied');
  assert.equal(changeState('the change is on deck', vocabulary), 'pending');
  assert.equal(changeState('the change is deployed', vocabulary), null, 'the default words are replaced, not extended');

  // Invalid lists are refused like the rest of the policy.
  assert.equal(validateReconcileConfig({ applied_words: [] }, '$.reconcile').length, 1);
  assert.equal(validateReconcileConfig({ pending_words: ['x'.repeat(41)] }, '$.reconcile').length, 1);
});

test('doctor shows the day each side of a disputed pair is about', () => {
  const report = memoryDoctorReport([LIVE_BATCH_OLD, LIVE_BATCH_NEW]);
  assert.equal(report.disputed.length, 1);
  assert.deepEqual(report.disputed[0].eras, ['', '']);
});
