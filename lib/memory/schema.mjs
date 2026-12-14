export const MEMORY_SCHEMA_VERSION = 'project-memory.event.v1';

export const MEMORY_TYPES = Object.freeze([
  'decision',
  'trap',
  'invariant',
  'script',
  'experiment',
  'result',
  'open_question',
  'operator_action',
  'artifact',
  'workflow',
  'failure',
  'supersession',
  'state',
  'handoff',
]);

export const MEMORY_SCOPES = Object.freeze([
  'project',
  'workspace',
  'repo',
  'module',
  'file',
  'command',
]);

export const MEMORY_STATUSES = Object.freeze([
  'candidate',
  'accepted',
  'superseded',
  'rejected',
  'retired',
]);

export const EVIDENCE_KINDS = Object.freeze([
  'file',
  'command',
  'commit',
  'test',
  'url',
  'conversation',
]);

export const CONFIDENCE_LEVELS = Object.freeze(['low', 'medium', 'high']);
export const REVIEW_STATES = Object.freeze(['unreviewed', 'reviewed', 'needs-human', 'rejected']);
// `auto` is the automatic reviewer (auto-review.mjs). Only that pipeline writes
// it; the review CLI and MCP accept `agent` or `human`.
export const REVIEWERS = Object.freeze(['human', 'agent', 'auto', null]);
export const ACCEPTED_BY_VALUES = Object.freeze(['agent-direct', 'human', 'agent', 'auto']);

// Machine evidence verification (evidence-verify.mjs), stored on the review
// object as `review.verification` so later freshness checks can detect drift.
export const VERIFICATION_STATUSES = Object.freeze(['verified', 'unverifiable', 'contradicted']);

// Automatic review (auto-review.mjs), stored as `review.auto_review`.
// `retire` is written only by the freshness recheck (freshness.mjs) on the
// tombstone record that retires an accepted record whose evidence no longer
// supports it. `close` is written only by auto-review (semantic.mjs) on the
// tombstone that closes an open question the AI reviewer confirmed answered.
export const AUTO_REVIEW_DECISIONS = Object.freeze(['accept', 'reject', 'merge', 'escalate', 'retire', 'close']);
// `reanchor` runs between schema and evidence: it moves a candidate's cited
// line numbers to where its quote actually is now (reanchor.mjs) and is
// recorded only when something moved. `trusted` (Phase 35.4) is the check that
// a record from a trusted live-state section still sits in a current section
// (trusted-sections.mjs); it replaces risk and ai when it passes.
export const AUTO_REVIEW_STAGES = Object.freeze(['schema', 'reanchor', 'evidence', 'duplicates', 'trusted', 'risk', 'ai']);
export const AUTO_REVIEW_STAGE_STATUSES = Object.freeze(['pass', 'fail', 'skip', 'escalate']);
export const RISK_TIERS = Object.freeze(['low', 'high']);
export const AI_VERDICTS = Object.freeze(['supports', 'contradicts', 'insufficient']);
// Evidence freshness (freshness.mjs): an append-only sidecar log of checks
// against the fingerprints stored at review time. Events never rewrite a
// ledger record; they are folded into a per-record state at read time.
export const FRESHNESS_SCHEMA_VERSION = 'project-memory.freshness.v1';
export const FRESHNESS_EVENTS = Object.freeze(['baseline', 'verify', 'reanchor', 'needs_recheck', 'reconfirm', 'escalate']);
// Per evidence entry: fresh (unchanged), moved (found elsewhere and
// re-anchored), changed (content differs), gone (file or commit missing),
// unchecked (not machine-checkable, or no stored fingerprint to compare).
export const FRESHNESS_CLASSES = Object.freeze(['fresh', 'moved', 'changed', 'gone', 'unchecked']);
export const RECHECK_DECISIONS = Object.freeze(['reconfirm', 'escalate']);
// Fields computed at read time that a stored record must never carry.
export const RESERVED_RECORD_FIELDS = Object.freeze(['freshness', 'pending_correction', 'disputed']);

// Optional typed field, only on `script` records: the tool this record names
// is retired. Before Phase 28 the only signal was the `retired-tool` tag, and
// the scripts importer set that tag whenever the words "retired", "legacy" or
// "deprecated" appeared anywhere in the file. On the pilot that caught
// thirteen current, load-bearing scripts by their own vocabulary — the script
// that retires a wallet, the script that qualifies a wallet — and kept every
// one of them out of the free review path and off `tool find` (defect D2).
// The importer now sets `retired: true` only when the file's header comment
// declares it, and cites the declaring line. A person or agent recording a
// retired tool by hand still uses the `retired-tool` tag; `isRetiredTool`
// reads both, so no caller keyword-matches tags itself.
export function isRetiredTool(record) {
  if (record?.retired === true) return true;
  return Array.isArray(record?.tags) && record.tags.includes('retired-tool');
}

// Optional typed field on any record: the day the fact is ABOUT, when a
// document dates it - a change-log row, a dated section heading, an "as of
// <date>" block (era.mjs). `valid_from` cannot carry it: that is when the
// importer read the file, the same instant for every fact of one run.
// `YYYY-MM-DD`, because an era is a day.
export const AS_OF_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

// Optional typed field on a record imported from a document: the heading path
// the fact sits under, joined with " > " ("Operations > Service limits").
// Metadata about where the fact was read, never part of its subject: a heading
// is edited, renumbered, and re-dated far more often than the fact beneath it.
// One line of at most this many characters.
export const SECTION_MAX_CHARS = 200;

// Optional typed field on a fact read from a trusted live-state section while
// that section is current (Phase 35.4, trusted-sections.mjs): where it was
// read and which verification stamp it carried. The record is current: it has
// no `as_of`. Every value is one line; `verified_at` is the stamp's day or UTC
// timestamp. A change-row record (Phase 41, importers/change-rows.mjs) also has
// the optional `row_day` (YYYY-MM-DD): the day of the applied change row it was
// read from, in a section that is stale because of that row. A value of a
// stale section that no later row touched (Phase 41.1b) has `carried: true`
// instead (never with `row_day`).
export const TRUSTED_FIELDS = Object.freeze(['doc', 'heading', 'stamp', 'verified_at']);
export const TRUSTED_OPTIONAL_FIELDS = Object.freeze(['row_day', 'carried']);
export const TRUSTED_LIMITS = Object.freeze({ doc: 300, heading: SECTION_MAX_CHARS, stamp: 120, verified_at: 40 });

// A read-time copy back to its stored shape, so code that validates or hashes
// a loaded record is not tripped by labels the loader attached. Strip every
// reserved field, not one of them: `report` broke when `pending_correction`
// joined the list and only `freshness` was being removed.
export function withoutReadTimeLabels(record) {
  if (!RESERVED_RECORD_FIELDS.some((field) => Object.hasOwn(record, field))) return record;
  const stored = { ...record };
  for (const field of RESERVED_RECORD_FIELDS) delete stored[field];
  return stored;
}

// Optional typed field on any surviving hot record after compaction: ids of
// cold-archived records that this record superseded (migrated from `supersedes`
// when those targets move to events.archive.jsonl).
export const ARCHIVED_SUPERSEDES_FIELD = 'archived_supersedes';

export const MEMORY_CREATORS = Object.freeze(['agent', 'human', 'importer']);

export const MEMORY_LAYOUT = Object.freeze({
  dir: ['.mnema'],
  events: ['.mnema', 'events.jsonl'],
  inbox: ['.mnema', 'inbox.jsonl'],
  freshness: ['.mnema', 'freshness.jsonl'],
  schemasLock: ['.mnema', 'schemas.lock.json'],
  policy: ['.mnema', 'policy.yaml'],
  projections: ['.mnema', 'projections'],
  cache: ['.mnema', 'cache'],
  index: ['.mnema', 'cache', 'memory.sqlite'],
});
