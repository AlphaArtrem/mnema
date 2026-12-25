// Freshness state: the append-only log `.mnema/freshness.jsonl` and the
// per-record state folded from it. Pure apart from reading the log; the checks
// that write events live in freshness.mjs.
//
// A record's starting anchors are the fingerprints its review stored
// (`review.verification`, Phase 13): one per verified `file`, `test`, or
// `commit` entry. Events then move the state forward, in log order:
//
//   baseline      first verification of a record reviewed without one
//   verify        a check found everything unchanged (a periodic re-verify, or
//                 content that came back after a needs_recheck)
//   reanchor      cited lines moved (same file or a renamed one); new refs
//   needs_recheck cited content changed or is gone
//   reconfirm     the automatic recheck found the claim still supported
//   escalate      the automatic recheck could not decide; the digest lists it
//
// Anchors (ref and fingerprint) change only on fresh or moved entries of
// check events and on reconfirm, so a record stays `needs_recheck` until a
// recheck reconfirms it or the original content returns. Escalate events never
// move anchors. A contradicted recheck retires the record in the ledger
// instead (review.mjs retireAcceptedRecord), so it leaves current memory.
import { createHash } from 'node:crypto';
import { FRESHNESS_SCHEMA_VERSION } from './schema.mjs';
import { appendJsonlRecords, memoryPaths, readJsonlFile } from './store.mjs';
import { validateFreshnessEvents } from './validate.mjs';
import { withMemoryLock } from './write-layer.mjs';
import { currentAcceptedRecords } from './search.mjs';

const CHECKABLE_KINDS = new Set(['file', 'test', 'commit']);
const CHECK_EVENTS = new Set(['baseline', 'verify', 'reanchor', 'needs_recheck']);
const ANCHOR_EVENTS = new Set(['baseline', 'verify', 'reanchor', 'needs_recheck', 'reconfirm']);
const STALE_CLASSES = new Set(['changed', 'gone']);
const DAY_MS = 86_400_000;

function failure(diagnostics) {
  return { ok: false, diagnostics };
}

// ---------------------------------------------------------------------------
// Log

// Reads and validates the log against `ledger`. A missing log is empty.
// The caller read `ledger` earlier without the memory lock, so the log may
// already hold events for records accepted since; those events are left out
// when the ledger on disk now has their records (they belong to a later
// snapshot), and are an error otherwise.
//
// `trust` ({ snapshot, section }, validated-snapshot.mjs) lets a load skip the
// validation when the snapshot already vouches for these exact files.
export async function loadFreshnessEvents(root, ledger, { trust = null } = {}) {
  const log = await readJsonlFile(memoryPaths(root).freshness);
  if (log.diagnostics.length > 0) return failure(log.diagnostics);
  let events = log.records;
  if (trust && await trust.snapshot.trusts(trust.section)) return { ok: true, events };
  let issues = validateFreshnessEvents(events, ledger);
  // Only a log that validated as it is on disk is remembered; the filtered
  // case below depends on a later ledger read and is always validated in full.
  if (trust && issues.length === 0) trust.snapshot.remember(trust.section, true);
  if (issues.length > 0) {
    const known = new Set(ledger.map((record) => record.id));
    const later = events.filter((event) => !known.has(event?.record_id));
    if (later.length > 0) {
      const current = await readJsonlFile(memoryPaths(root).events, { required: true });
      const now = new Set(current.records.map((record) => record.id));
      if (later.every((event) => now.has(event.record_id))) {
        events = events.filter((event) => known.has(event?.record_id));
        issues = validateFreshnessEvents(events, ledger);
      }
    }
  }
  if (issues.length > 0) return failure(issues);
  return { ok: true, events };
}

// Content-derived id: the same event at the same time gets the same id.
export function freshnessEventId(event) {
  const { id: _id, ...content } = event;
  return `fresh_${createHash('sha256').update(JSON.stringify(content), 'utf8').digest('hex').slice(0, 24)}`;
}

export function buildFreshnessEvent({ recordId, event, at, head, reason, evidence, recheck }) {
  const value = {
    schema_version: FRESHNESS_SCHEMA_VERSION,
    record_id: recordId,
    event,
    at,
    head: head ?? null,
    reviewed_by: 'auto',
    reason,
    evidence,
  };
  if (recheck) value.recheck = recheck;
  return { schema_version: value.schema_version, id: freshnessEventId(value), ...value };
}

// Appends events inside the memory lock: the ledger and the log are read
// again there (the caller's `ledger` and `existing` may be stale by then),
// events whose content-derived id is already logged are skipped (a concurrent
// check wrote the same event), and the whole log is validated with the rest
// before one append. Existing lines are never rewritten.
export async function appendFreshnessEvents(root, _ledger, _existing, events) {
  if (events.length === 0) return { ok: true, appended: 0 };
  const paths = memoryPaths(root);
  return withMemoryLock(root, async () => {
    const [ledger, log] = await Promise.all([readJsonlFile(paths.events, { required: true }), readJsonlFile(paths.freshness)]);
    const readIssues = [...ledger.diagnostics, ...log.diagnostics];
    if (readIssues.length > 0) return failure(readIssues);
    const logged = new Set(log.records.map((event) => event?.id));
    const fresh = events.filter((event) => !logged.has(event.id));
    const issues = validateFreshnessEvents([...log.records, ...fresh], ledger.records);
    if (issues.length > 0) return failure(issues);
    await appendJsonlRecords(paths.freshness, fresh);
    return { ok: true, appended: fresh.length, skipped: events.length - fresh.length };
  }, { purpose: 'freshness append' });
}

// ---------------------------------------------------------------------------
// Fold

// Anchors from the fingerprints stored at review time.
export function reviewAnchors(record) {
  const anchors = new Map();
  for (const entry of record.review?.verification?.evidence ?? []) {
    if (entry.status !== 'verified' || !CHECKABLE_KINDS.has(entry.kind)) continue;
    if (entry.kind !== 'commit' && !entry.fingerprint) continue;
    anchors.set(entry.index, { kind: entry.kind, fingerprint: entry.fingerprint ?? null });
  }
  return anchors;
}

function initialState(record) {
  const verification = record.review?.verification;
  return {
    record_id: record.id,
    state: 'fresh',
    verified: Boolean(verification),
    verified_at: verification?.verified_at ?? null,
    head: verification?.head ?? null,
    review_head: verification?.head ?? null,
    anchors: reviewAnchors(record),
    // The commit each entry's anchor was taken at (`review_head`, until a
    // fresh or moved entry re-anchors it). Unlike `head`, a check that finds
    // the entry changed does not move it, so it stays the baseline for a
    // section-scoped comparison.
    anchor_heads: new Map(),
    refs: new Map(),
    // The class each entry had at the last check or reconfirm.
    classes: new Map(),
    last_event: null,
    last_at: null,
    reason: null,
    check_key: null,
    escalation_hash: null,
    // The input whose reviewer call failed and was not retried yet.
    failed_review: null,
  };
}

// True when review stages end in a reviewer call that failed. That says nothing
// about the record.
export function reviewerCallFailed(stages) {
  const last = stages?.at(-1);
  return Boolean(last && last.stage === 'ai' && last.status === 'escalate' && String(last.detail ?? '').startsWith('AI reviewer failed'));
}

// The input hash whose escalation stands: the same input is not reviewed again,
// except once after a failed reviewer call.
export function settledEscalationHash({ escalation_hash: hash, failed_review: failed }) {
  return failed === hash ? null : hash;
}

// A stable key for the classes and refs a check found, so an unchanged
// needs_recheck is not written again.
export function checkKey(entries) {
  return JSON.stringify(entries.map((entry) => [entry.index, entry.class, entry.ref]));
}

function applyEvent(state, event) {
  for (const entry of event.evidence) {
    state.refs.set(entry.index, entry.ref);
    if (!ANCHOR_EVENTS.has(event.event)) continue;
    state.classes.set(entry.index, entry.class);
    if (entry.class === 'fresh' || entry.class === 'moved') {
      state.anchors.set(entry.index, { kind: entry.kind, fingerprint: entry.fingerprint });
      state.anchor_heads.set(entry.index, event.head);
    }
  }
  const stale = event.event === 'needs_recheck'
    || event.event === 'escalate'
    || (event.event === 'baseline' && event.evidence.some((entry) => STALE_CLASSES.has(entry.class)));
  state.state = stale ? 'needs_recheck' : 'fresh';
  state.verified = true;
  if (event.event !== 'escalate') {
    state.verified_at = event.at;
    state.head = event.head;
  }
  if (CHECK_EVENTS.has(event.event)) state.check_key = checkKey(event.evidence);
  const failed = event.event === 'escalate' && !event.recheck.retry && reviewerCallFailed(event.recheck.stages);
  state.failed_review = failed ? event.recheck.input_hash : null;
  state.escalation_hash = event.event === 'escalate' ? event.recheck.input_hash : null;
  state.last_event = event.event;
  state.last_at = event.at;
  state.reason = event.reason;
}

// Map of record id -> freshness state for every ledger record.
export function foldFreshness(ledger, events = []) {
  const states = new Map(ledger.map((record) => [record.id, initialState(record)]));
  for (const event of events) {
    const state = states.get(event.record_id);
    if (state) applyEvent(state, event);
  }
  return states;
}

// True when writing `event` with `entries` would not move the folded state:
// the last event was the same kind, it found the same classes and refs, and
// every fresh or moved entry has the same anchor fingerprint. The check uses
// it to skip a re-anchor that repeats the previous one.
export function repeatsFreshnessState(state, event, entries) {
  if (!state || state.last_event !== event || state.check_key !== checkKey(entries)) return false;
  return entries.every((entry) => (entry.class !== 'fresh' && entry.class !== 'moved')
    || state.anchors.get(entry.index)?.fingerprint === entry.fingerprint);
}

// The events of `events` that decide the folded state, in log order: folding
// the result gives the same state as folding all of them, for every record in
// `ledgerIds` (events for other records are dropped). Per record that is the
// last event (state, reason, escalation), the last non-escalate event
// (verified_at, head), the last check event (check_key), and per evidence
// index the last event naming it (ref), the last anchor event naming it
// (class) and the last fresh or moved anchor event naming it (anchor). Every
// other event was overwritten by a later one, so dropping it changes nothing.
export function compactFreshnessEvents(events, ledgerIds) {
  const last = new Map();
  events.forEach((event, position) => {
    if (!ledgerIds.has(event?.record_id)) return;
    const mark = (key) => last.set(`${event.record_id}\0${key}`, position);
    mark('last');
    if (event.event !== 'escalate') mark('verified');
    if (CHECK_EVENTS.has(event.event)) mark('check');
    for (const entry of event.evidence ?? []) {
      mark(`ref:${entry.index}`);
      if (!ANCHOR_EVENTS.has(event.event)) continue;
      mark(`class:${entry.index}`);
      if (entry.class === 'fresh' || entry.class === 'moved') mark(`anchor:${entry.index}`);
    }
  });
  const kept = new Set(last.values());
  return events.filter((_event, position) => kept.has(position));
}

// True when the last check found this entry changed or gone.
export function wasStale(state, index) {
  return STALE_CLASSES.has(state.classes.get(index));
}

// An anchor can be compared: a commit id, or a stored fingerprint.
export function isCheckableAnchor(anchor) {
  return Boolean(anchor) && (anchor.kind === 'commit' || typeof anchor.fingerprint === 'string');
}

// The record with its evidence refs moved to their re-anchored locations.
export function effectiveRecord(record, state) {
  if (!state || state.refs.size === 0) return record;
  return {
    ...record,
    evidence: record.evidence.map((entry, index) => (state.refs.has(index) ? { ...entry, ref: state.refs.get(index) } : entry)),
  };
}

// The events that give record `to` the freshness state `from` has now: its
// anchors, moved refs, stale flag and escalation. An amended record keeps the
// claim, so it keeps what is known about the claim's evidence.
export function carryFreshnessEvents(events, from, to) {
  return compactFreshnessEvents(events, new Set([from])).map(({ id: _id, schema_version, ...event }) => {
    const value = { ...event, record_id: to };
    return { schema_version, id: freshnessEventId(value), ...value };
  });
}

// ---------------------------------------------------------------------------
// Read-time labels

// Current accepted records with their evidence refs where the last check found
// them, and those that need a recheck with a read-time `freshness` field, on
// shallow copies. Stored records never carry the field
// (validate.mjs rejects it), and every other record is returned unchanged.
export function annotateFreshness(records, states) {
  const current = new Set(currentAcceptedRecords(records).map((record) => record.id));
  return records.map((record) => {
    const state = states.get(record.id);
    if (!current.has(record.id) || !state) return record;
    const located = effectiveRecord(record, state);
    if (state.state !== 'needs_recheck') return located;
    return {
      ...located,
      freshness: { state: 'needs_recheck', since: state.last_at, event: state.last_event, reason: state.reason },
    };
  });
}

// Validates the log against the ledger records in `records` and annotates
// them. Returns { ok, records } or a failure with the log's diagnostics.
export async function annotateWithFreshness(root, records, { trust = null } = {}) {
  const ledger = records.filter((record) => record.status !== 'candidate');
  const loaded = await loadFreshnessEvents(root, records, { trust });
  if (!loaded.ok) return loaded;
  if (loaded.events.length === 0) return { ok: true, records };
  return { ok: true, records: annotateFreshness(records, foldFreshness(ledger, loaded.events)) };
}

// ---------------------------------------------------------------------------
// Summaries (report, doctor, digest, session start)

function brief(record, state) {
  return { id: record.id, type: record.type, status: record.status, subject: record.subject, since: state.last_at, event: state.last_event, reason: state.reason };
}

// Freshness of current accepted memory at `now`: possibly stale records,
// records never verified, and records whose last verification is older than
// `maxAgeDays`. Deterministic for the same inputs.
export function summarizeFreshness(ledger, states, { now, maxAgeDays }) {
  const current = currentAcceptedRecords(ledger);
  const stale = [];
  let unverified = 0;
  let overdue = 0;
  let lastCheck = null;
  for (const record of current) {
    const state = states.get(record.id) ?? initialState(record);
    if (state.state === 'needs_recheck') stale.push(brief(record, state));
    if (!state.verified) unverified += 1;
    else if (state.verified_at && now.getTime() - Date.parse(state.verified_at) > maxAgeDays * DAY_MS) overdue += 1;
    if (state.last_at && (lastCheck === null || state.last_at > lastCheck)) lastCheck = state.last_at;
  }
  return {
    current: current.length,
    possibly_stale: stale,
    escalated: stale.filter((item) => item.event === 'escalate').map((item) => item.id),
    unverified,
    overdue,
    max_age_days: maxAgeDays,
    last_check_at: lastCheck,
  };
}
