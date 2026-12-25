import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { ARCHIVE_FILENAME, archiveLineId, foldSupersession, memoryPaths, readArchivedIds, scrubNewRecords, writeJsonlRecords } from './store.mjs';
import { appendText, parseJsonl, readJsonlFile, renderJsonl, replaceJsonlLines } from './jsonl.mjs';
import { commitJournaled } from './journal.mjs';
import { withQueueLock, writeTargetFor } from './write-layer.mjs';
import { validateMemoryRecord, validateMemoryRecords } from './validate.mjs';
import { stableMemoryId } from './importers/common.mjs';
import { checkCitedEvidence, parseFileRef } from './evidence-verify.mjs';
import { readGitProvenance } from './git-provenance.mjs';
import { carryFreshnessEvents, effectiveRecord, foldFreshness, loadFreshnessEvents } from './freshness-state.mjs';
import { UNDATED_TAG } from './era.mjs';
import { cliName } from './layout.mjs';

// Fields a reviewer may amend on a candidate before promotion. Evidence, ids,
// status, review state, and timestamps are deliberately not editable so the
// original citations survive review.
export const EDITABLE_CANDIDATE_FIELDS = Object.freeze([
  'type',
  'scope',
  'subject',
  'statement',
  'confidence',
  'tags',
]);

const REVIEWER_VALUES = new Set(['agent', 'human']);

function diagnostic(code, path, message) {
  return { code, path, message };
}

function failure(...diagnostics) {
  return { ok: false, diagnostics };
}

function reviewTimestamp(now) {
  return now.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// Expiry must never predate valid_from, even when a record was created with a
// valid_from later than the reviewer's clock.
function expiryTimestamp(record, now) {
  const timestamp = reviewTimestamp(now);
  if (typeof record.valid_from === 'string' && Date.parse(record.valid_from) > Date.parse(timestamp)) {
    return record.valid_from;
  }
  return timestamp;
}

// `details` adds the automatic reviewer's `verification` and `auto_review`
// fields to the review object (validate.mjs checks their shape).
function reviewedRecord(record, { status, reviewer, now, overrides = {}, details = {} }) {
  return {
    ...record,
    ...overrides,
    status,
    valid_until: status === 'accepted' ? record.valid_until : record.valid_until ?? expiryTimestamp(record, now),
    review: {
      state: status === 'rejected' ? 'rejected' : 'reviewed',
      reviewed_by: reviewer,
      reviewed_at: reviewTimestamp(now),
      ...details,
    },
  };
}

// A rejection is the opposite of a supersession: nothing was replaced. The
// links have to go with it, because the ledger requires both directions
// (validate.mjs ledger.supersession_link) and the record the candidate named
// must NOT gain a backlink to a rejected claim. Leaving them on made every
// reconciliation candidate impossible to reject - `review reject` failed with
// `ledger.supersession_link` on each of the pilot's nine (Phase 33 finding a),
// which is also why the label on a correct fact could not be cleared. The
// rejected record stays in the ledger and its statement still names the record
// it was about, so nothing is lost but the claim.
function withoutSupersessionLinks(record) {
  if ((record.supersedes ?? []).length === 0 && (record.superseded_by ?? []).length === 0) return record;
  return { ...record, supersedes: [], superseded_by: [] };
}

function withSupersededBy(record, replacementId, now) {
  return {
    ...record,
    status: 'superseded',
    valid_until: record.valid_until ?? expiryTimestamp(record, now),
    superseded_by: [...new Set([...(record.superseded_by ?? []), replacementId])],
  };
}

function evidenceKey(evidence) {
  return JSON.stringify([evidence.kind, evidence.ref, evidence.quote ?? null]);
}

function unionEvidence(records) {
  const seen = new Set();
  const evidence = [];
  for (const record of records) {
    for (const entry of record.evidence ?? []) {
      const key = evidenceKey(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      evidence.push(entry);
    }
  }
  return evidence;
}

// Citation lock: nothing is promoted into accepted memory without evidence.
function citationLock(record) {
  if (Array.isArray(record.evidence) && record.evidence.length > 0) return [];
  return [diagnostic('review.citation_lock', record.id, 'candidate has no evidence; add evidence before promotion')];
}

// A review queue is a ledger file plus an inbox file. The project queue is
// .mnema/{events,inbox}.jsonl and its ledger must exist; the shared store
// (federation.mjs) reuses the same review rules on its own files. Every
// mutation below runs inside the queue's memory lock (write-layer.mjs) and
// reads the queue there, so concurrent reviews never act on a stale read.
export function projectReviewQueue(root) {
  const paths = memoryPaths(root);
  return { kind: 'project', root: paths.root, events: paths.events, inbox: paths.inbox, freshness: paths.freshness, stateDir: paths.cache, ledgerRequired: true };
}

async function queueArchivedIds(queue) {
  if (queue.kind === 'project' && queue.root) return readArchivedIds(queue.root);
  const text = await readText(join(dirname(queue.events), ARCHIVE_FILENAME));
  const ids = new Set();
  if (!text) return ids;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const id = archiveLineId(line);
    if (id !== null) ids.add(id);
  }
  return ids;
}

async function readText(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function loadReviewState(queue) {
  const [ledgerText, inboxText] = await Promise.all([readText(queue.events), readText(queue.inbox)]);
  if (ledgerText === null && queue.ledgerRequired !== false) {
    const ledger = await readJsonlFile(queue.events, { required: true });
    return { ledger: [], inbox: [], ledgerText: '', inboxText: '', diagnostics: ledger.diagnostics };
  }
  const ledger = parseJsonl(ledgerText ?? '', { source: relative(process.cwd(), queue.events) || queue.events });
  const inbox = parseJsonl(inboxText ?? '', { source: relative(process.cwd(), queue.inbox) || queue.inbox });
  const diagnostics = [...ledger.diagnostics, ...inbox.diagnostics];
  return { ledger: foldSupersession(ledger.records), inbox: inbox.records, ledgerText: ledgerText ?? '', inboxText: inboxText ?? '', diagnostics };
}

function findCandidate(inbox, id) {
  return inbox.find((record) => record.id === id && record.status === 'candidate') ?? null;
}

// An id that is not an inbox candidate. When the ledger holds it, it was
// already decided (accepted, rejected, superseded, retired): say so, and say
// what is still possible, instead of the bare "not found". An id found
// nowhere keeps `review.missing_candidate`.
function missingCandidate(id, ledger = []) {
  const decided = ledger.find((record) => record.id === id);
  if (!decided) return diagnostic('review.missing_candidate', id, 'candidate was not found in inbox');
  const replacedBy = (decided.superseded_by ?? []).length > 0 ? ` by ${decided.superseded_by.join(', ')}` : '';
  return diagnostic(
    'review.not_in_inbox',
    id,
    `is not in the inbox: it is already decided (${decided.status}${replacedBy}) and lives in events.jsonl. `
      + 'The inbox holds undecided candidates only. To replace this record with a newer one, review that candidate with '
      + `"review supersede <candidate-id> --supersedes ${id}"; to correct an accepted record in place, run "mnema amend ${id}".`,
  );
}

// JSON with object keys sorted, so equal content always hashes equal.
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).filter((key) => value[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

// Hash of a candidate's content: everything except its review object. The
// automatic reviewer records it when it reads a candidate and passes it back as
// `expect.contentHash`, so a decision is applied only to the content it was made on.
export function candidateContentHash(candidate) {
  const { review: _review, ...content } = candidate;
  return `sha256:${createHash('sha256').update(canonicalJson(content), 'utf8').digest('hex')}`;
}

// The automatic reviewer's apply-time check, run inside the memory lock on the
// candidate just read: refuses when a human or agent has reviewed it since, or
// when its content no longer matches what the decision was made on. No
// `expect` (every other caller) checks nothing.
function checkExpectation(candidate, expect) {
  if (!expect) return null;
  if (['human', 'agent'].includes(candidate.review?.reviewed_by)) {
    return diagnostic('review.candidate_changed', candidate.id, `candidate was reviewed by ${candidate.review.reviewed_by} after the automatic reviewer read it`);
  }
  if (candidateContentHash(candidate) !== expect.contentHash) {
    return diagnostic('review.candidate_changed', candidate.id, 'candidate was edited after the automatic reviewer read it');
  }
  return null;
}

function checkReviewer(reviewer) {
  if (REVIEWER_VALUES.has(reviewer)) return [];
  return [diagnostic('review.reviewer', String(reviewer), 'reviewer must be agent or human')];
}

// The ledger errors a review is answerable for: those on a record it wrote or
// changed (`touched`) or on a record one of those links to. Anything else is a
// problem the ledger already had - a hand-edited one-sided link, say - that no
// review caused and no review can fix, so it is reported as a warning instead
// of refusing every unrelated accept and reject. `validate` still fails on it.
function splitLedgerErrors(errors, ledger, touchedIds) {
  const byId = new Map(ledger.map((record) => [record.id, record]));
  const strictIds = new Set(touchedIds);
  for (const id of touchedIds) {
    const record = byId.get(id);
    for (const partner of [...(record?.supersedes ?? []), ...(record?.superseded_by ?? [])]) strictIds.add(partner);
  }
  const blocking = [];
  const warnings = [];
  for (const error of errors) {
    const index = /^\$\[(\d+)\]/.exec(error.path)?.[1];
    const recordId = index === undefined ? undefined : ledger[Number(index)]?.id;
    // An error with no record to attribute it to is never downgraded.
    (recordId !== undefined && !strictIds.has(recordId) ? warnings : blocking).push(error);
  }
  return { blocking, warnings };
}

// Validates the resulting ledger (see splitLedgerErrors for what blocks), then writes both files as one journaled
// operation (journal.mjs): appended records go to the end of events.jsonl;
// supersession backlinks (the only in-place change) replace the ledger file
// atomically; the inbox is a work queue and is rewritten last. A crash at any
// point is rolled forward or back at the next lock, so a reviewed candidate is
// never left in both files.
async function commitReview(queue, state, { appended: incoming, replacements = new Map(), reviewedIds, freshness = [] }) {
  // Whatever reaches events.jsonl is new text (an accepted candidate, an
  // edit, a merge, a successor): guessed secrets are redacted, not rejected.
  const { records: appended, notes } = scrubNewRecords(incoming);
  const nextLedger = [
    ...state.ledger.map((record) => replacements.get(record.id) ?? record),
    ...appended,
  ];
  const touchedIds = [...appended.map((record) => record.id), ...replacements.keys()];
  const archivedIds = await queueArchivedIds(queue);
  const { blocking, warnings } = splitLedgerErrors(validateMemoryRecords(nextLedger, { archivedIds }), nextLedger, touchedIds);
  if (blocking.length > 0) return failure(...blocking);

  const remainingInbox = state.inbox.filter((record) => !reviewedIds.has(record.id));
  const steps = [replacements.size > 0
    ? { path: queue.events, contents: replaceJsonlLines(state.ledgerText, replacements, appended) }
    : { path: queue.events, append: appendText(state.ledgerText, appended) }];
  // Nothing left the inbox (a freshness retirement), so it is not rewritten.
  if (reviewedIds.size > 0) steps.push({ path: queue.inbox, contents: renderJsonl(remainingInbox) });
  if (freshness.length > 0) steps.push({ path: queue.freshness, append: appendText(await readText(queue.freshness) ?? '', freshness) });
  await commitJournaled(writeTargetFor(queue).stateDir, 'review', steps);
  return { ok: true, remaining: remainingInbox.length, diagnostics: [], warnings, redactions: notes };
}

export async function listReviewCandidates(root) {
  return listQueueCandidates(projectReviewQueue(root));
}

export async function listQueueCandidates(queue) {
  const inbox = await readJsonlFile(queue.inbox);
  return {
    records: inbox.records.filter((record) => record.status === 'candidate'),
    diagnostics: inbox.diagnostics,
  };
}

// The ids in `targetIds` that the ledger holds. The merge paths append a
// record carrying the `supersedes` of the candidate they keep, and the ledger
// requires a backlink for every link (validate.mjs): the ones this finds get
// one, and a link to a record appended in the same commit already has its own.
function ledgerTargets(ledger, targetIds) {
  const known = new Set(ledger.map((record) => record.id));
  return [...new Set(targetIds)].filter((targetId) => known.has(targetId));
}

function supersedeReplacements(ledger, targetIds, replacementId, now) {
  const byId = new Map(ledger.map((record) => [record.id, record]));
  const diagnostics = [];
  const replacements = new Map();

  for (const targetId of targetIds) {
    const target = byId.get(targetId);
    if (!target) {
      diagnostics.push(diagnostic('review.missing_target', targetId, 'supersession target was not found in the ledger'));
      continue;
    }
    replacements.set(targetId, withSupersededBy(target, replacementId, now));
  }

  return { replacements, diagnostics };
}

export async function reviewCandidate(root, id, options = {}) {
  return reviewQueueCandidate(projectReviewQueue(root), id, options);
}

// accept, reject, or supersede one inbox candidate of `queue`.
export async function reviewQueueCandidate(queue, id, {
  action,
  reviewer = 'agent',
  supersedes = [],
  evidenceDir = null,
  now = new Date(),
} = {}) {
  const reviewerIssues = checkReviewer(reviewer);
  if (reviewerIssues.length > 0) return failure(...reviewerIssues);
  return performReview(queue, id, { action, reviewer, supersedes, evidenceDir, now });
}

// The automatic reviewer's accept, reject, or supersede (auto-review.mjs).
// It is the only caller that records reviewer `auto`, and it always passes the
// verification and decision details that make the outcome auditable.
export async function applyAutoReview(queue, id, { action, supersedes = [], now = new Date(), details, expect }) {
  return performReview(queue, id, { action, reviewer: 'auto', supersedes, now, details, expect });
}

async function performReview(queue, id, { action, reviewer, supersedes, evidenceDir, now, details = {}, expect }) {
  if (!['accept', 'reject', 'supersede'].includes(action)) {
    return failure(diagnostic('review.action', String(action), 'action must be accept, reject, or supersede'));
  }
  return withQueueLock(queue, () => performLockedReview(queue, id, { action, reviewer, supersedes, evidenceDir, now, details, expect }), { purpose: `review ${action}` });
}

// The fingerprint a manual accept or merge stores, so a later change to the
// cited content is noticed from the first check on. Only a project queue has a
// checkout to read; a decision that brings its own verification keeps it.
async function reviewDetails(queue, record, { now, evidenceDir, details = {} }) {
  if (queue.kind !== 'project' || details.verification) return details;
  const { fingerprint } = await checkCitedEvidence(queue.root, record, { now, evidenceDir });
  return fingerprint ? { ...details, verification: fingerprint } : details;
}

// Accepting a candidate against a record something else already replaced is
// allowed, but leaves two current records: name the other one.
function replacedTargetWarnings(ledger, targetIds, id) {
  return targetIds.flatMap((targetId) => {
    const target = ledger.find((record) => record.id === targetId);
    const head = target ? currentHead(ledger, target) : null;
    if (!head || head.id === targetId || head.status !== 'accepted') return [];
    return [diagnostic('review.target_replaced', targetId, `was already replaced; ${head.id} is current beside ${id}, so supersede one with the other if they disagree`)];
  });
}

async function performLockedReview(queue, id, { action, reviewer, supersedes, evidenceDir, now, details, expect }) {
  const state = await loadReviewState(queue);
  if (state.diagnostics.length > 0) return failure(...state.diagnostics);

  const candidate = findCandidate(state.inbox, id);
  if (!candidate) return failure(missingCandidate(id, state.ledger));
  const changed = checkExpectation(candidate, expect);
  if (changed) return failure(changed);

  if (action === 'reject') {
    const rejected = reviewedRecord(withoutSupersessionLinks(candidate), { status: 'rejected', reviewer, now, details });
    const result = await commitReview(queue, state, { appended: [rejected], reviewedIds: new Set([id]) });
    return result.ok ? { ...result, record: rejected } : result;
  }

  const lock = citationLock(candidate);
  if (lock.length > 0) return failure(...lock);

  // Accept and supersede differ only in where the targets come from. A
  // candidate that already names records in `supersedes` - every reconciliation
  // finding does - is accepted as the supersession it says it is, backlinks and
  // all; before Phase 33, `review accept` on one of those was refused by the
  // ledger's own contract and only `review supersede` worked.
  const targetIds = [...new Set([
    ...(candidate.supersedes ?? []),
    ...(action === 'supersede' && Array.isArray(supersedes) ? supersedes : []),
  ])];
  if (action === 'supersede' && targetIds.length === 0) {
    return failure(diagnostic('review.missing_target', id, 'supersede requires at least one --supersedes target'));
  }

  const { replacements, diagnostics } = supersedeReplacements(state.ledger, targetIds, id, now);
  if (diagnostics.length > 0) return failure(...diagnostics);

  // The record keeps the candidate's own type: a trap that supersedes a stale
  // trap must stay a trap so the guard keeps warning. The `supersedes` link,
  // not the type, is what records the replacement.
  const accepted = reviewedRecord(candidate, {
    status: 'accepted',
    reviewer,
    now,
    details: await reviewDetails(queue, candidate, { now, evidenceDir, details }),
    overrides: { supersedes: targetIds },
  });
  const result = await commitReview(queue, state, {
    appended: [accepted],
    replacements,
    reviewedIds: new Set([id]),
  });
  return result.ok
    ? { ...result, record: accepted, warnings: [...result.warnings, ...replacedTargetWarnings(state.ledger, targetIds, id)] }
    : result;
}

// Merges duplicate candidates into `id` and promotes it. The kept record gains
// the union of all evidence and tags; merged-away candidates are appended to the
// ledger as superseded records linked to the kept one, so they stay auditable.
export async function mergeCandidates(root, id, {
  from = [],
  reviewer = 'agent',
  evidenceDir = null,
  now = new Date(),
} = {}) {
  const reviewerIssues = checkReviewer(reviewer);
  if (reviewerIssues.length > 0) return failure(...reviewerIssues);

  const duplicateIds = [...new Set(from)].filter((duplicateId) => duplicateId !== id);
  if (duplicateIds.length === 0) {
    return failure(diagnostic('review.merge_sources', id, 'merge requires at least one other candidate id in --from'));
  }

  const queue = projectReviewQueue(root);
  return withQueueLock(queue, () => mergeLocked(queue, id, { duplicateIds, reviewer, evidenceDir, now }), { purpose: 'review merge' });
}

async function mergeLocked(queue, id, { duplicateIds, reviewer, evidenceDir, now }) {
  const state = await loadReviewState(queue);
  if (state.diagnostics.length > 0) return failure(...state.diagnostics);

  const kept = findCandidate(state.inbox, id);
  if (!kept) return failure(missingCandidate(id, state.ledger));

  const duplicates = duplicateIds.map((duplicateId) => findCandidate(state.inbox, duplicateId));
  const missing = duplicateIds.filter((_, index) => duplicates[index] === null);
  if (missing.length > 0) return failure(...missing.map((missingId) => missingCandidate(missingId, state.ledger)));

  const evidence = unionEvidence([kept, ...duplicates]);
  const lock = citationLock({ id, evidence });
  if (lock.length > 0) return failure(...lock);

  // The kept record carries every claim the merged candidates made, including
  // what they said they supersede; the merged-away records give theirs up, so
  // one claim is recorded once and the ledger is asked for one backlink rather
  // than one per duplicate.
  const merged = reviewedRecord(kept, {
    status: 'accepted',
    reviewer,
    now,
    details: await reviewDetails(queue, { ...kept, evidence }, { now, evidenceDir }),
    overrides: {
      evidence,
      tags: [...new Set([kept, ...duplicates].flatMap((record) => record.tags ?? []))],
      supersedes: [...new Set([
        ...(kept.supersedes ?? []),
        ...duplicates.flatMap((duplicate) => duplicate.supersedes ?? []).filter((target) => target !== id),
        ...duplicateIds,
      ])],
    },
  });
  const mergedAway = duplicates.map((duplicate) => withSupersededBy(
    reviewedRecord({ ...duplicate, supersedes: [] }, { status: 'superseded', reviewer, now }),
    id,
    now,
  ));
  // The kept candidate may itself supersede accepted records (a reconciliation
  // finding merged with its duplicate). Those get their backlink here, or the
  // merge would be refused by the ledger contract.
  const { replacements, diagnostics } = supersedeReplacements(
    state.ledger,
    ledgerTargets(state.ledger, merged.supersedes ?? []),
    id,
    now,
  );
  if (diagnostics.length > 0) return failure(...diagnostics);

  const result = await commitReview(queue, state, {
    appended: [...mergedAway, merged],
    replacements,
    reviewedIds: new Set([id, ...duplicateIds]),
  });
  return result.ok ? { ...result, record: merged, merged: mergedAway.map((record) => record.id) } : result;
}

// Merges one inbox candidate into an accepted ledger record it duplicates
// (automatic reviewer only). The candidate is appended as `superseded` with
// `superseded_by` pointing to the kept record, and the kept record gains the
// candidate id in `supersedes`, the same links `merge` writes between
// candidates. The kept record's statement and evidence are not changed.
export async function mergeCandidateIntoRecord(queue, id, targetId, { now = new Date(), details, expect }) {
  return withQueueLock(queue, () => mergeIntoRecordLocked(queue, id, targetId, { now, details, expect }), { purpose: 'review merge' });
}

async function mergeIntoRecordLocked(queue, id, targetId, { now, details, expect }) {
  const state = await loadReviewState(queue);
  if (state.diagnostics.length > 0) return failure(...state.diagnostics);

  const candidate = findCandidate(state.inbox, id);
  if (!candidate) return failure(missingCandidate(id, state.ledger));
  const changed = checkExpectation(candidate, expect);
  if (changed) return failure(changed);
  const target = state.ledger.find((record) => record.id === targetId && record.status === 'accepted');
  if (!target) return failure(diagnostic('review.missing_target', targetId, 'merge target is not an accepted ledger record'));

  // A merge decides that the candidate adds nothing new, and nothing more. Its
  // own supersession claims are dropped rather than carried out: the accepted
  // record it was merged into is not the reviewer of them, and superseding a
  // third record as a side effect of "this is a duplicate" is an action nobody
  // decided. The merged-away record keeps its statement, so the claim stays
  // readable, and the ledger keeps the one link the merge did decide.
  const mergedAway = withSupersededBy(
    reviewedRecord({ ...candidate, supersedes: [] }, { status: 'superseded', reviewer: 'auto', now, details }),
    targetId,
    now,
  );
  const kept = { ...target, supersedes: [...new Set([...(target.supersedes ?? []), id])] };

  const result = await commitReview(queue, state, {
    appended: [mergedAway],
    replacements: new Map([[targetId, kept]]),
    reviewedIds: new Set([id]),
  });
  return result.ok ? { ...result, record: mergedAway, merged_into: targetId } : result;
}

// Retires an accepted ledger record whose cited evidence no longer supports
// it (the freshness recheck in freshness.mjs is the only caller). `tombstone`
// is a new `retired` record with reviewer `auto` that lists the target in
// `supersedes`; it is appended, and the target gets the supersession backlink
// (status `superseded`, `valid_until`, `superseded_by`), which is the one
// in-place change the ledger contract allows. The inbox is not touched.
export async function retireAcceptedRecord(queue, targetId, tombstone, { now = new Date() } = {}) {
  return withQueueLock(queue, () => retireLocked(queue, targetId, tombstone, { now }), { purpose: 'retire' });
}

async function retireLocked(queue, targetId, tombstone, { now }) {
  const state = await loadReviewState(queue);
  if (state.diagnostics.length > 0) return failure(...state.diagnostics);

  const target = state.ledger.find((record) => record.id === targetId);
  if (!target || target.status !== 'accepted' || (target.superseded_by ?? []).length > 0) {
    return failure(diagnostic('review.missing_target', targetId, 'retirement target is not a current accepted ledger record'));
  }
  if (tombstone?.status !== 'retired' || tombstone.review?.reviewed_by !== 'auto' || !(tombstone.supersedes ?? []).includes(targetId)) {
    return failure(diagnostic('review.retire', String(tombstone?.id), 'a retirement record must be retired, reviewed by auto, and supersede its target'));
  }
  const lock = citationLock(tombstone);
  if (lock.length > 0) return failure(...lock);

  const result = await commitReview(queue, state, {
    appended: [tombstone],
    replacements: new Map([[targetId, withSupersededBy(target, tombstone.id, now)]]),
    reviewedIds: new Set(),
  });
  return result.ok ? { ...result, record: tombstone, retired: targetId } : result;
}

// Retires a group of records in one journaled commit under the memory lock:
// the trusted-section re-stamp (trusted-restamp.mjs) takes back everything a
// section's old stamp vouched for at once, or none of it. `retire` is
// [{ id, tombstone }]: current accepted ledger records, each with the `retired`
// auto tombstone that supersedes it (the same shape retireAcceptedRecord takes).
// `reject` is [{ id, details }]: inbox candidates, rejected by reviewer `auto`
// with `details` (a `review.auto_review`). A target that is no longer current
// (another run got to it first) is skipped, not an error. Returns
// { ok, retired: [ids], rejected: [ids], skipped: [{ id, reason }] }.
export async function retireRecordGroup(queue, { retire = [], reject = [] }, { now = new Date() } = {}) {
  return withQueueLock(queue, () => retireGroupLocked(queue, { retire, reject }, now), { purpose: 'retire group' });
}

async function retireGroupLocked(queue, { retire, reject }, now) {
  const state = await loadReviewState(queue);
  if (state.diagnostics.length > 0) return failure(...state.diagnostics);

  const appended = [];
  const replacements = new Map();
  const retired = [];
  const rejected = [];
  const skipped = [];
  for (const { id, tombstone } of retire) {
    const target = state.ledger.find((record) => record.id === id);
    if (!target || target.status !== 'accepted' || (target.superseded_by ?? []).length > 0) {
      skipped.push({ id, reason: 'not a current accepted ledger record' });
      continue;
    }
    if (tombstone?.status !== 'retired' || tombstone.review?.reviewed_by !== 'auto' || !(tombstone.supersedes ?? []).includes(id)) {
      return failure(diagnostic('review.retire', String(tombstone?.id), 'a retirement record must be retired, reviewed by auto, and supersede its target'));
    }
    const lock = citationLock(tombstone);
    if (lock.length > 0) return failure(...lock);
    appended.push(tombstone);
    replacements.set(id, withSupersededBy(target, tombstone.id, now));
    retired.push(id);
  }
  const reviewedIds = new Set();
  for (const { id, details } of reject) {
    const candidate = findCandidate(state.inbox, id);
    if (!candidate) {
      skipped.push({ id, reason: 'not an inbox candidate' });
      continue;
    }
    appended.push(reviewedRecord(withoutSupersessionLinks(candidate), { status: 'rejected', reviewer: 'auto', now, details }));
    reviewedIds.add(id);
    rejected.push(id);
  }
  if (appended.length === 0) return { ok: true, retired, rejected, skipped, diagnostics: [] };

  const result = await commitReview(queue, state, { appended, replacements, reviewedIds });
  return result.ok ? { ...result, retired, rejected, skipped } : result;
}

// The record that now stands where `record` stood: follows `superseded_by`
// to the end of the chain. Stops at a missing record or a cycle.
export function currentHead(ledger, record) {
  const byId = new Map(ledger.map((entry) => [entry.id, entry]));
  const seen = new Set([record.id]);
  let head = record;
  while ((head.superseded_by ?? []).length > 0) {
    const next = byId.get(head.superseded_by[0]);
    if (!next || seen.has(next.id)) break;
    seen.add(next.id);
    head = next;
  }
  return head;
}

// Why `id` cannot be amended, or null when it is a current accepted record.
function amendRefusal(state, id) {
  const record = state.ledger.find((entry) => entry.id === id);
  if (!record) {
    if (state.inbox.some((entry) => entry.id === id)) {
      return diagnostic('amend.not_accepted', id, `is a candidate in the inbox, not an accepted record; use "${cliName()} review edit" to change its wording`);
    }
    return diagnostic('amend.missing', id, 'was not found in the ledger');
  }
  if (record.status === 'candidate') {
    return diagnostic('amend.not_accepted', id, `is a candidate, not an accepted record; use "${cliName()} review edit" to change its wording`);
  }
  if (record.status === 'accepted' && (record.superseded_by ?? []).length === 0) return null;
  const head = currentHead(state.ledger, record);
  const replaced = head.id === record.id
    ? ''
    : `; its current head is ${head.id} (${head.status})${head.status === 'accepted' ? ', amend that one instead' : ''}`;
  return diagnostic('amend.not_current', id, `is ${record.status}, not a current accepted record${replaced}`);
}

// Corrects a current accepted record without touching the file by hand:
// appends an accepted successor that supersedes it (new id, the old record's
// type, scope, subject, tags, and confidence unless `changes` overrides them,
// the old evidence unless `evidence` is given) and marks the old record
// `superseded` with the backlink, in one journaled commit under the memory
// lock. The reviewer is recorded as who made the correction; `reason`, when
// given, is stored as `review.reason`. `asOf` dates the fact (a day), or says
// it is not about one day (`none`). New `evidence` must verify in `evidenceDir`
// (default: the project).
export async function amendAcceptedRecord(root, id, { changes = {}, evidence, reason, asOf, reviewer, evidenceDir = null, now = new Date() } = {}) {
  const reviewerIssues = checkReviewer(reviewer);
  if (reviewerIssues.length > 0) return failure(...reviewerIssues);

  const fields = Object.keys(changes).filter((field) => changes[field] !== undefined);
  const forbidden = fields.filter((field) => !EDITABLE_CANDIDATE_FIELDS.includes(field));
  if (forbidden.length > 0) {
    return failure(...forbidden.map((field) => diagnostic('amend.field', field, `only ${EDITABLE_CANDIDATE_FIELDS.join(', ')} and evidence can be amended`)));
  }
  if (fields.length === 0 && evidence === undefined && asOf === undefined) {
    return failure(diagnostic('amend.empty', id, 'amend requires at least one change: a field, --evidence or --as-of'));
  }

  const queue = projectReviewQueue(root);
  return withQueueLock(queue, () => amendLocked(queue, id, { changes, fields, evidence, reason, asOf, reviewer, evidenceDir, now }), { purpose: 'amend' });
}

// The old record as the correction starts from it: evidence where the last check
// found it. A cited range that became a whole-file ref drops the section, which
// would otherwise judge a claim that has moved out of it (freshness.mjs).
function amendBase(old, freshness) {
  const base = effectiveRecord(old, freshness);
  const lostRange = base.evidence.some((entry, index) => parseFileRef(entry.ref)?.start === null
    && Number.isInteger(parseFileRef(old.evidence[index].ref)?.start));
  if (!lostRange || base.section === undefined) return base;
  const { section: _section, ...rest } = base;
  return rest;
}

// `asOf` applied to a corrected record: a day replaces a trusted section's
// stamp; `none` is a tag, because older engines refuse an unknown field.
function withAsOf(record, asOf) {
  if (asOf === undefined) return record;
  const { as_of: _asOf, ...rest } = record;
  const tags = (record.tags ?? []).filter((tag) => tag !== UNDATED_TAG);
  if (asOf === 'none') return { ...rest, tags: [...tags, UNDATED_TAG] };
  const { trusted: _trusted, ...undated } = rest;
  return { ...undated, tags, as_of: asOf };
}

// What the successor knows about its evidence: { verification, events }, or
// { diagnostics } when new evidence does not verify. The same claim on the same
// evidence keeps the old anchors and stale flag, so amending a tag never adopts
// changed lines; a new claim or new evidence is checked now.
async function amendVerification(queue, { old, freshness, events, successor, newEvidence, now, evidenceDir }) {
  if (!newEvidence && successor.statement === old.statement && freshness.verified) {
    return { verification: old.review?.verification ?? null, events: carryFreshnessEvents(events, old.id, successor.id) };
  }
  const { unverified, fingerprint } = await checkCitedEvidence(queue.root, successor, { now, evidenceDir });
  if (newEvidence && unverified.length > 0) {
    return {
      diagnostics: unverified.map((entry) => diagnostic(
        'evidence.unverified',
        `evidence[${entry.index}]`,
        `${entry.kind}:${successor.evidence[entry.index].ref} could not be verified (${entry.status}: ${entry.reason}); cite evidence that exists, or amend without --evidence to keep the old evidence`,
      )),
    };
  }
  return { verification: fingerprint, events: [] };
}

function withoutPlace({ origin_branch: _branch, origin_worktree: _worktree, ...record }) {
  return record;
}

async function amendLocked(queue, id, { changes, fields, evidence, reason, asOf, reviewer, evidenceDir, now }) {
  const state = await loadReviewState(queue);
  if (state.diagnostics.length > 0) return failure(...state.diagnostics);

  const refusal = amendRefusal(state, id);
  if (refusal) return failure(refusal);
  const old = state.ledger.find((record) => record.id === id);

  const timestamp = reviewTimestamp(now);
  const log = await loadFreshnessEvents(queue.root, state.ledger);
  if (!log.ok) return failure(...log.diagnostics);
  const freshness = foldFreshness([old], log.events).get(old.id);
  const base = amendBase(old, freshness);
  let edited = { ...base };
  for (const field of fields) edited[field] = changes[field];
  // A person who rewrote the claim has reviewed it; an agent cannot clear its own label.
  if (reviewer === 'human' && edited.statement !== old.statement) edited.tags = (edited.tags ?? []).filter((tag) => tag !== 'agent-recorded');
  edited = withAsOf(edited, asOf);
  const nextEvidence = evidence ?? base.evidence;
  // The successor is new text: redact guessed secrets before its id is derived.
  const { records: [safeEdited], notes: amendNotes } = scrubNewRecords([edited]);
  const amended = {
    ...safeEdited,
    id: stableMemoryId('amend', [old.id, safeEdited.type, safeEdited.scope, safeEdited.subject, safeEdited.statement, canonicalJson(nextEvidence)]),
    status: 'accepted',
    valid_from: timestamp,
    valid_until: null,
    supersedes: [old.id],
    superseded_by: [],
    evidence: nextEvidence,
    review: {
      state: 'reviewed',
      reviewed_by: reviewer,
      reviewed_at: timestamp,
      ...(reason === undefined ? {} : { reason }),
    },
    created_by: reviewer,
    created_at: timestamp,
  };
  const verify = (record) => amendVerification(queue, { old, freshness, events: log.events, successor: record, newEvidence: evidence !== undefined, now, evidenceDir });
  // New evidence is where the correction is made, which may be another branch or
  // worktree than the old record's; else it may still be where that one was.
  let successor = evidence === undefined ? amended : { ...withoutPlace(amended), ...await readGitProvenance(evidenceDir ?? queue.root, queue.root) };
  let checked = await verify(successor);
  if (checked.diagnostics && evidence !== undefined) {
    const there = await verify(amended);
    if (!there.diagnostics) [successor, checked] = [amended, there];
  }
  if (checked.diagnostics) return failure(...checked.diagnostics);
  if (checked.verification) successor.review.verification = checked.verification;
  const validation = validateMemoryRecord(successor, { path: successor.id });
  if (validation.length > 0) return failure(...validation);

  const { replacements, diagnostics } = supersedeReplacements(state.ledger, [old.id], successor.id, now);
  if (diagnostics.length > 0) return failure(...diagnostics);
  const result = await commitReview(queue, state, { appended: [successor], replacements, reviewedIds: new Set(), freshness: checked.events });
  return result.ok ? { ...result, record: successor, old: old.id, new: successor.id, redactions: amendNotes } : result;
}

// Marks an inbox candidate as escalated to a human by the automatic reviewer:
// review state `needs-human`, reviewer `auto`, and the decision details. The
// candidate stays in the inbox; nothing is written to events.jsonl.
export async function escalateCandidate(queue, id, { now = new Date(), details, expect }) {
  return withQueueLock(queue, () => escalateLocked(queue, id, { now, details, expect }), { purpose: 'escalate' });
}

async function escalateLocked(queue, id, { now, details, expect }) {
  const state = await loadReviewState(queue);
  if (state.diagnostics.length > 0) return failure(...state.diagnostics);

  const candidate = findCandidate(state.inbox, id);
  if (!candidate) return failure(missingCandidate(id, state.ledger));
  const changed = checkExpectation(candidate, expect);
  if (changed) return failure(changed);

  const escalated = {
    ...candidate,
    review: { state: 'needs-human', reviewed_by: 'auto', reviewed_at: reviewTimestamp(now), ...details },
  };
  const validation = validateMemoryRecord(escalated, { path: id });
  if (validation.length > 0) return failure(...validation);

  await writeJsonlRecords(queue.inbox, state.inbox.map((record) => (record.id === id ? escalated : record)));
  return { ok: true, record: escalated, remaining: state.inbox.length, diagnostics: [] };
}

// Moves an inbox candidate's evidence refs to where its quotes are now
// (reanchor.mjs). This is the one change to a candidate's evidence the queue
// allows, and it is deliberately narrow: only `ref` may differ, and only for
// entries the caller re-located. Quotes, kinds, order, and count are compared
// entry by entry and any other difference is refused, so nothing can rewrite a
// citation under the name of re-anchoring. The review state is not touched.
export async function reanchorCandidateEvidence(queue, id, { evidence, expect }) {
  return withQueueLock(queue, () => reanchorLocked(queue, id, evidence, expect), { purpose: 'reanchor' });
}

function onlyRefsDiffer(before, after) {
  if (!Array.isArray(after) || before.length !== after.length) return false;
  return before.every((entry, index) => {
    const next = after[index];
    if (typeof next?.ref !== 'string') return false;
    const { ref: _before, ...rest } = entry;
    const { ref: _after, ...nextRest } = next;
    return JSON.stringify(rest) === JSON.stringify(nextRest);
  });
}

async function reanchorLocked(queue, id, evidence, expect) {
  const state = await loadReviewState(queue);
  if (state.diagnostics.length > 0) return failure(...state.diagnostics);

  const candidate = findCandidate(state.inbox, id);
  if (!candidate) return failure(missingCandidate(id, state.ledger));
  const changed = checkExpectation(candidate, expect);
  if (changed) return failure(changed);
  if (!onlyRefsDiffer(candidate.evidence ?? [], evidence)) {
    return failure(diagnostic('review.reanchor', id, 'a re-anchor may only change evidence refs'));
  }

  const moved = { ...candidate, evidence };
  const validation = validateMemoryRecord(moved, { path: id });
  if (validation.length > 0) return failure(...validation);

  await writeJsonlRecords(queue.inbox, state.inbox.map((record) => (record.id === id ? moved : record)));
  return { ok: true, record: moved, diagnostics: [] };
}

// Takes a candidate's `trusted` mark back before the automatic reviewer decides
// it as an ordinary fact: its section was no longer current when the review
// came (auto-review.mjs). The candidate is dated by the stamp's day (`as_of`)
// and loses the `live` tag, as a stale section's facts are at import; nothing
// else changes. Refused when the candidate changed since the reviewer read it.
export async function demoteTrustedCandidate(queue, id, { asOf, expect }) {
  return withQueueLock(queue, () => demoteTrustedLocked(queue, id, asOf, expect), { purpose: 'trusted demote' });
}

async function demoteTrustedLocked(queue, id, asOf, expect) {
  const state = await loadReviewState(queue);
  if (state.diagnostics.length > 0) return failure(...state.diagnostics);

  const candidate = findCandidate(state.inbox, id);
  if (!candidate) return failure(missingCandidate(id, state.ledger));
  const changed = checkExpectation(candidate, expect);
  if (changed) return failure(changed);

  const { trusted: _trusted, ...rest } = candidate;
  const demoted = { ...rest, as_of: asOf, tags: (candidate.tags ?? []).filter((tag) => tag !== 'live') };
  const validation = validateMemoryRecord(demoted, { path: id });
  if (validation.length > 0) return failure(...validation);

  await writeJsonlRecords(queue.inbox, state.inbox.map((record) => (record.id === id ? demoted : record)));
  return { ok: true, record: demoted, diagnostics: [] };
}

// Takes the `trusted` mark off records whose trusted section went stale
// (trusted-restamp.mjs demoteStaleTrusted): inbox candidates and current
// accepted ledger records alike get `as_of` = the stamp's day and lose `trusted`
// and the `live` tag, in one journaled write under the memory lock. Metadata
// only: id, statement, status, and review are untouched. `updates` is
// [{ id, stamp, as_of }]; one whose record no longer carries that stamp (a
// concurrent change) is skipped. Returns { ok, applied: [ids], skipped }.
export async function demoteTrustedRecords(queue, updates) {
  return withQueueLock(queue, () => demoteRecordsLocked(queue, updates), { purpose: 'trusted demote' });
}

async function demoteRecordsLocked(queue, updates) {
  const state = await loadReviewState(queue);
  if (state.diagnostics.length > 0) return failure(...state.diagnostics);

  const inboxChanges = new Map();
  const ledgerChanges = new Map();
  const applied = [];
  const skipped = [];
  for (const { id, stamp, as_of: asOf } of updates) {
    const inboxRecord = findCandidate(state.inbox, id);
    const ledgerRecord = state.ledger.find((record) => record.id === id && record.status === 'accepted' && (record.superseded_by ?? []).length === 0);
    const record = inboxRecord ?? ledgerRecord;
    // `stamp: null` dates a record that cites a stale trusted section without a trusted mark
    // (Phase 41.1c): it must still have no mark and no date of its own.
    const matches = stamp === null ? record && !record.trusted && !record.as_of : record?.trusted?.stamp === stamp;
    if (!matches) {
      skipped.push({ id, reason: stamp === null ? 'no longer an undated record without a trusted mark' : 'no longer a current record with that trusted stamp' });
      continue;
    }
    const { trusted: _trusted, ...rest } = record;
    const changed = { ...rest, as_of: asOf, tags: (record.tags ?? []).filter((tag) => tag !== 'live' && tag !== 'carried') };
    const validation = validateMemoryRecord(changed, { path: id });
    if (validation.length > 0) return failure(...validation);
    (inboxRecord ? inboxChanges : ledgerChanges).set(id, changed);
    applied.push(id);
  }

  const steps = [];
  if (ledgerChanges.size > 0) steps.push({ path: queue.events, contents: replaceJsonlLines(state.ledgerText, ledgerChanges) });
  if (inboxChanges.size > 0) steps.push({ path: queue.inbox, contents: renderJsonl(state.inbox.map((record) => inboxChanges.get(record.id) ?? record)) });
  if (steps.length > 0) await commitJournaled(writeTargetFor(queue).stateDir, 'trusted-demote', steps);
  return { ok: true, applied, skipped, diagnostics: [] };
}

// Sets the `section` metadata (the heading path a document fact was read
// under) on current records after a doc re-import found their heading renamed.
// `updates` is [{ id, from, to }]: `from` is the section the caller read ('' for
// none) and the update is skipped when the record holds something else by now,
// so a concurrent change is never overwritten. Only inbox candidates and
// current accepted ledger records are touched, and only the `section` field:
// ids, statements, status, review, and evidence are unchanged, so nothing is
// re-decided. The ledger and inbox files are rewritten as one journaled
// operation under the memory lock, like every other queue mutation.
export async function setRecordSections(queue, updates) {
  return withQueueLock(queue, () => setSectionsLocked(queue, updates), { purpose: 'section' });
}

async function setSectionsLocked(queue, updates) {
  const state = await loadReviewState(queue);
  if (state.diagnostics.length > 0) return failure(...state.diagnostics);

  const inboxChanges = new Map();
  const ledgerChanges = new Map();
  const applied = [];
  const skipped = [];
  for (const { id, from = '', to } of updates) {
    const inboxRecord = findCandidate(state.inbox, id);
    const ledgerRecord = state.ledger.find((record) => record.id === id && record.status === 'accepted' && (record.superseded_by ?? []).length === 0);
    const record = inboxRecord ?? ledgerRecord;
    if (!record) {
      skipped.push({ id, reason: 'not a candidate or current accepted record' });
      continue;
    }
    if ((record.section ?? '') !== from) {
      skipped.push({ id, reason: 'section changed since it was read' });
      continue;
    }
    const changed = { ...record, section: to };
    const validation = validateMemoryRecord(changed, { path: id });
    if (validation.length > 0) return failure(...validation);
    (inboxRecord ? inboxChanges : ledgerChanges).set(id, changed);
    applied.push(id);
  }

  const steps = [];
  if (ledgerChanges.size > 0) steps.push({ path: queue.events, contents: replaceJsonlLines(state.ledgerText, ledgerChanges) });
  if (inboxChanges.size > 0) steps.push({ path: queue.inbox, contents: renderJsonl(state.inbox.map((record) => inboxChanges.get(record.id) ?? record)) });
  await commitJournaled(writeTargetFor(queue).stateDir, 'section', steps);
  return { ok: true, applied, skipped, diagnostics: [] };
}

// Amends a candidate in the inbox before promotion. Only the editable fields may
// change; evidence is preserved exactly. The candidate stays unreviewed.
export async function editCandidate(root, id, changes = {}) {
  const fields = Object.keys(changes).filter((field) => changes[field] !== undefined);
  const forbidden = fields.filter((field) => !EDITABLE_CANDIDATE_FIELDS.includes(field));
  if (forbidden.length > 0) {
    return failure(...forbidden.map((field) => diagnostic(
      'review.edit_field',
      field,
      `only ${EDITABLE_CANDIDATE_FIELDS.join(', ')} can be edited`,
    )));
  }
  if (fields.length === 0) {
    return failure(diagnostic('review.edit_empty', id, 'edit requires at least one field change'));
  }

  const queue = projectReviewQueue(root);
  return withQueueLock(queue, () => editLocked(queue, id, fields, changes), { purpose: 'edit' });
}

async function editLocked(queue, id, fields, changes) {
  const state = await loadReviewState(queue);
  if (state.diagnostics.length > 0) return failure(...state.diagnostics);

  const candidate = findCandidate(state.inbox, id);
  if (!candidate) return failure(missingCandidate(id, state.ledger));

  const changed = { ...candidate };
  for (const field of fields) changed[field] = changes[field];
  const { records: [edited], notes } = scrubNewRecords([changed]);

  const validation = validateMemoryRecord(edited, { path: id });
  if (validation.length > 0) return failure(...validation);

  const nextInbox = state.inbox.map((record) => (record.id === id ? edited : record));
  await writeJsonlRecords(queue.inbox, nextInbox);
  return { ok: true, record: edited, changed: fields, diagnostics: [], redactions: notes };
}
