// Phase 34.7: supersession links - accept and reject always leave a valid ledger.
//
// A pilot could not accept or reject `mem_doc_reconcile_*` candidates
// ("superseded_by must link back"); Phase 33 fixed the main cause. These tests
// pin the edge cases around it:
//
//   1 a target that is already superseded by another record,
//   2 an id that is not in the inbox (already decided),
//   3 an unrelated one-sided link already in the ledger,
//   4 accept and supersede write both sides of the link in one operation,
//   5 rejecting an in-inbox reconciliation candidate leaves its target alone.
//
// Each test checks the outcome and that the ledger validates afterwards.
// Hermetic: discovery off, temp projects only, no network, no model.
import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { runAutoReview } from '../lib/memory/auto-review.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { runReviewAction } from '../lib/memory/operations.mjs';
import { retireAcceptedRecord, projectReviewQueue, reviewCandidate } from '../lib/memory/review.mjs';
import { validateMemoryRecords } from '../lib/memory/validate.mjs';
import { fromRepoRoot } from './helpers/paths.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');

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
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: T0 },
    tags: ['doc-fact'],
    created_by: 'importer',
    created_at: T0,
    ...overrides,
  };
}

// A reconciliation finding: a supersession candidate naming the record it disputes.
function reconcileCandidate(id, targetId, overrides = {}) {
  return {
    ...accepted(id, { type: 'supersession', supersedes: [targetId], tags: ['doc-reconciled'], ...overrides }),
    status: 'candidate',
    confidence: 'medium',
    review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null },
  };
}

function toJsonl(records) {
  return records.length === 0 ? '' : `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
}

async function fixtureProject({ records = [], inbox = [] } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-p34-supersession-'));
  await initMemoryProject(root);
  await writeFile(join(root, '.mnema', 'events.jsonl'), toJsonl(records), 'utf8');
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), toJsonl(inbox), 'utf8');
  return root;
}

async function readJsonl(root, file) {
  const text = await readFile(join(root, '.mnema', file), 'utf8');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

const ledgerOf = (root) => readJsonl(root, 'events.jsonl');
const inboxOf = (root) => readJsonl(root, 'inbox.jsonl');

function review(root, action, id, options = {}) {
  return reviewCandidate(root, id, { action, reviewer: 'human', now: NOW, ...options });
}

function describe(result) {
  return JSON.stringify(result.diagnostics ?? result);
}

async function runCli(args) {
  try {
    const { stdout, stderr } = await execFile(process.execPath, [cliPath, ...args], { cwd: fromRepoRoot() });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

// ---------------------------------------------------------------------------
// 1. A target that is already superseded by another record

test('1: two candidates superseding one target - accepting both chains the links and the ledger stays valid', async () => {
  const root = await fixtureProject({
    records: [accepted('mem_target')],
    inbox: [reconcileCandidate('mem_fix_one', 'mem_target'), reconcileCandidate('mem_fix_two', 'mem_target')],
  });

  const first = await review(root, 'accept', 'mem_fix_one');
  assert.equal(first.ok, true, describe(first));
  const second = await review(root, 'accept', 'mem_fix_two');
  assert.equal(second.ok, true, describe(second));

  const ledger = await ledgerOf(root);
  assert.deepEqual(validateMemoryRecords(ledger), []);
  const target = ledger.find((record) => record.id === 'mem_target');
  assert.equal(target.status, 'superseded');
  assert.deepEqual(target.superseded_by, ['mem_fix_one', 'mem_fix_two'], 'the target lists every record that replaced it');
  for (const id of ['mem_fix_one', 'mem_fix_two']) {
    assert.deepEqual(ledger.find((record) => record.id === id).supersedes, ['mem_target']);
  }
  assert.deepEqual(await inboxOf(root), []);
});

test('1: accepting one candidate and rejecting the other leaves one clean link', async () => {
  const root = await fixtureProject({
    records: [accepted('mem_target')],
    inbox: [reconcileCandidate('mem_fix_one', 'mem_target'), reconcileCandidate('mem_fix_two', 'mem_target')],
  });

  assert.equal((await review(root, 'accept', 'mem_fix_one')).ok, true);
  const rejected = await review(root, 'reject', 'mem_fix_two');
  assert.equal(rejected.ok, true, describe(rejected));

  const ledger = await ledgerOf(root);
  assert.deepEqual(validateMemoryRecords(ledger), []);
  assert.deepEqual(ledger.find((record) => record.id === 'mem_target').superseded_by, ['mem_fix_one']);
  const rejectedRecord = ledger.find((record) => record.id === 'mem_fix_two');
  assert.equal(rejectedRecord.status, 'rejected');
  assert.deepEqual(rejectedRecord.supersedes, []);
});

// ---------------------------------------------------------------------------
// 2. An id that is not in the inbox

test('2: rejecting a retired or superseded record names where it is and how to undo it', async () => {
  const root = await fixtureProject({
    records: [accepted('mem_stale_fact'), accepted('mem_old_fact')],
    inbox: [reconcileCandidate('mem_new_fact', 'mem_old_fact')],
  });
  const tombstone = accepted('mem_stale_fact_retired', {
    type: 'supersession',
    status: 'retired',
    supersedes: ['mem_stale_fact'],
    review: { state: 'reviewed', reviewed_by: 'auto', reviewed_at: T0 },
    valid_until: T0,
  });
  assert.equal((await retireAcceptedRecord(projectReviewQueue(root), 'mem_stale_fact', tombstone, { now: NOW })).ok, true);
  assert.equal((await review(root, 'accept', 'mem_new_fact')).ok, true);
  const before = await ledgerOf(root);

  for (const id of ['mem_stale_fact_retired', 'mem_stale_fact', 'mem_old_fact']) {
    const result = await runReviewAction(root, { action: 'reject', id, reviewer: 'human', now: NOW });
    assert.equal(result.ok, false, `${id} is not a candidate`);
    assert.equal(result.diagnostics.length, 1);
    assert.equal(result.diagnostics[0].code, 'review.not_in_inbox');
    assert.match(result.diagnostics[0].message, /already decided/);
    assert.match(result.diagnostics[0].message, /review supersede/);
  }
  // The message says which state the record is in, so nobody has to look it up.
  const retiredResult = await runReviewAction(root, { action: 'reject', id: 'mem_stale_fact_retired', reviewer: 'human' });
  assert.match(retiredResult.diagnostics[0].message, /retired/);
  const supersededResult = await runReviewAction(root, { action: 'reject', id: 'mem_old_fact', reviewer: 'human' });
  assert.match(supersededResult.diagnostics[0].message, /superseded by mem_new_fact/);

  // Nothing was written.
  assert.deepEqual(await ledgerOf(root), before);
  assert.deepEqual(validateMemoryRecords(before), []);
});

test('2: an id that is nowhere keeps the plain missing-candidate diagnostic', async () => {
  const root = await fixtureProject({ records: [accepted('mem_target')] });
  const result = await runReviewAction(root, { action: 'reject', id: 'mem_nowhere', reviewer: 'human' });
  assert.equal(result.ok, false);
  assert.equal(result.diagnostics[0].code, 'review.missing_candidate');
});

test('2: the CLI exits 1 with the not-in-inbox message and no stack trace', async () => {
  const root = await fixtureProject({ records: [accepted('mem_target')] });
  const result = await runCli(['review', 'reject', 'mem_target', '--root', root, '--reviewer', 'human']);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /review\.not_in_inbox/);
  assert.match(result.stderr, /already decided/);
  assert.doesNotMatch(result.stderr, /\n\s+at /);
});

// ---------------------------------------------------------------------------
// 3. An unrelated one-sided link already in the ledger

// mem_hand_a names mem_hand_b, which does not link back (a hand edit).
function handEditedLedger() {
  return [
    accepted('mem_hand_a', { supersedes: ['mem_hand_b'] }),
    accepted('mem_hand_b'),
    accepted('mem_target'),
  ];
}

test('3: an unrelated one-sided link does not block accepting or rejecting', async () => {
  const root = await fixtureProject({
    records: handEditedLedger(),
    inbox: [reconcileCandidate('mem_fix_one', 'mem_target'), reconcileCandidate('mem_fix_two', 'mem_target')],
  });
  assert.notDeepEqual(validateMemoryRecords(await ledgerOf(root)), [], 'the fixture really has a problem');

  const accepted1 = await review(root, 'accept', 'mem_fix_one');
  assert.equal(accepted1.ok, true, describe(accepted1));
  assert.equal(accepted1.warnings.length, 1, 'the pre-existing problem is reported as a warning');
  assert.equal(accepted1.warnings[0].code, 'ledger.supersession_link');
  assert.match(accepted1.warnings[0].message, /mem_hand_b/);

  const rejected = await review(root, 'reject', 'mem_fix_two');
  assert.equal(rejected.ok, true, describe(rejected));

  const ledger = await ledgerOf(root);
  const target = ledger.find((record) => record.id === 'mem_target');
  assert.deepEqual(target.superseded_by, ['mem_fix_one']);
  // The only remaining problem is the one that was already there.
  const remaining = validateMemoryRecords(ledger);
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].code, 'ledger.supersession_link');
});

test('3: a problem on a record the review touches still blocks it, and nothing is written', async () => {
  const root = await fixtureProject({
    // mem_target already names a replacement that does not link back.
    records: [accepted('mem_target', { status: 'superseded', superseded_by: ['mem_hand_c'] }), accepted('mem_hand_c')],
    inbox: [reconcileCandidate('mem_fix_one', 'mem_target')],
  });
  const before = await ledgerOf(root);
  const result = await review(root, 'accept', 'mem_fix_one');
  assert.equal(result.ok, false);
  assert.equal(result.diagnostics[0].code, 'ledger.supersession_link');
  assert.deepEqual(await ledgerOf(root), before);
  assert.equal((await inboxOf(root)).length, 1, 'the candidate stays in the inbox');
});

test('3: `validate` still reports the pre-existing problem; the CLI review prints a warning line', async () => {
  const root = await fixtureProject({
    records: handEditedLedger(),
    inbox: [reconcileCandidate('mem_fix_one', 'mem_target')],
  });
  const done = await runCli(['review', 'accept', 'mem_fix_one', '--root', root, '--reviewer', 'human']);
  assert.equal(done.code, 0, done.stderr);
  assert.match(done.stdout, /Reviewed mem_fix_one as accepted/);
  assert.match(done.stderr + done.stdout, /warning: ledger\.supersession_link/);

  const validated = await runCli(['validate', '--root', root]);
  assert.equal(validated.code, 1);
  assert.match(validated.stderr, /ledger\.supersession_link/);
  assert.match(validated.stderr, /mem_hand_b/);
});

// ---------------------------------------------------------------------------
// 4. Accept and supersede write both links in one journaled operation

test('4: accept writes the link on the target and the replacement together', async () => {
  const root = await fixtureProject({
    records: [accepted('mem_target')],
    inbox: [reconcileCandidate('mem_fix_one', 'mem_target')],
  });
  const result = await review(root, 'accept', 'mem_fix_one');
  assert.equal(result.ok, true, describe(result));
  assert.deepEqual(result.warnings ?? [], []);

  const ledger = await ledgerOf(root);
  assert.deepEqual(validateMemoryRecords(ledger), []);
  const target = ledger.find((record) => record.id === 'mem_target');
  const replacement = ledger.find((record) => record.id === 'mem_fix_one');
  assert.equal(target.status, 'superseded');
  assert.deepEqual(target.superseded_by, ['mem_fix_one']);
  assert.equal(replacement.status, 'accepted');
  assert.deepEqual(replacement.supersedes, ['mem_target']);
  assert.deepEqual(await inboxOf(root), []);
});

test('4: supersede with an explicit target writes both links too', async () => {
  const root = await fixtureProject({
    records: [accepted('mem_target')],
    inbox: [{ ...reconcileCandidate('mem_plain_new', 'mem_target'), type: 'result', supersedes: [] }],
  });
  const result = await review(root, 'supersede', 'mem_plain_new', { supersedes: ['mem_target'] });
  assert.equal(result.ok, true, describe(result));

  const ledger = await ledgerOf(root);
  assert.deepEqual(validateMemoryRecords(ledger), []);
  assert.deepEqual(ledger.find((record) => record.id === 'mem_target').superseded_by, ['mem_plain_new']);
  assert.deepEqual(ledger.find((record) => record.id === 'mem_plain_new').supersedes, ['mem_target']);
});

// ---------------------------------------------------------------------------
// 5. Rejecting an in-inbox reconciliation candidate

test('5: rejecting a reconciliation candidate leaves its target accepted and unlinked', async () => {
  const root = await fixtureProject({
    records: [accepted('mem_target')],
    inbox: [reconcileCandidate('mem_fix_one', 'mem_target')],
  });
  const result = await review(root, 'reject', 'mem_fix_one');
  assert.equal(result.ok, true, describe(result));

  const ledger = await ledgerOf(root);
  assert.deepEqual(validateMemoryRecords(ledger), []);
  const target = ledger.find((record) => record.id === 'mem_target');
  assert.equal(target.status, 'accepted');
  assert.deepEqual(target.superseded_by, []);
  const rejected = ledger.find((record) => record.id === 'mem_fix_one');
  assert.equal(rejected.status, 'rejected');
  assert.deepEqual(rejected.supersedes, []);
  assert.deepEqual(await inboxOf(root), []);
});

test('auto-review leaves a candidate whose target was replaced meanwhile to a person', async () => {
  const root = await fixtureProject({
    records: [accepted('mem_target', { status: 'superseded', valid_until: '2026-12-01T00:00:00Z', superseded_by: ['mem_head'] }), accepted('mem_head', { supersedes: ['mem_target'] })],
    inbox: [reconcileCandidate('mem_late', 'mem_target', { type: 'result' })],
  });
  await mkdir(join(root, 'docs'));
  await writeFile(join(root, 'docs', 'limits.md'), '1\n2\n3\n4\ncited text\n', 'utf8');
  const result = await runAutoReview(root, { noAi: true, dryRun: true, now: NOW });
  assert.equal(result.ok, true, describe(result));
  const [item] = result.items;
  const stage = item.stages.find(({ stage: name }) => name === 'duplicates');
  assert.equal(stage.status, 'escalate', describe(item));
  assert.match(stage.detail, /supersedes mem_target, which something else already replaced/);
});
