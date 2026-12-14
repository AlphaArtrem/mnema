import {
  ACCEPTED_BY_VALUES,
  AI_VERDICTS,
  AS_OF_PATTERN,
  AUTO_REVIEW_DECISIONS,
  AUTO_REVIEW_STAGES,
  AUTO_REVIEW_STAGE_STATUSES,
  CONFIDENCE_LEVELS,
  EVIDENCE_KINDS,
  FRESHNESS_CLASSES,
  FRESHNESS_EVENTS,
  FRESHNESS_SCHEMA_VERSION,
  MEMORY_CREATORS,
  MEMORY_SCOPES,
  MEMORY_SCHEMA_VERSION,
  MEMORY_STATUSES,
  MEMORY_TYPES,
  REVIEW_STATES,
  RECHECK_DECISIONS,
  RESERVED_RECORD_FIELDS,
  REVIEWERS,
  RISK_TIERS,
  SECTION_MAX_CHARS,
  TRUSTED_FIELDS,
  TRUSTED_OPTIONAL_FIELDS,
  TRUSTED_LIMITS,
  VERIFICATION_STATUSES,
} from './schema.mjs';
import { findRedactionIssues } from './redaction.mjs';

const enumSets = Object.freeze({
  types: new Set(MEMORY_TYPES),
  scopes: new Set(MEMORY_SCOPES),
  statuses: new Set(MEMORY_STATUSES),
  evidenceKinds: new Set(EVIDENCE_KINDS),
  confidence: new Set(CONFIDENCE_LEVELS),
  reviewStates: new Set(REVIEW_STATES),
  reviewers: new Set(REVIEWERS),
  acceptedBy: new Set(ACCEPTED_BY_VALUES),
  creators: new Set(MEMORY_CREATORS),
  verification: new Set(VERIFICATION_STATUSES),
  decisions: new Set(AUTO_REVIEW_DECISIONS),
  stages: new Set(AUTO_REVIEW_STAGES),
  stageStatuses: new Set(AUTO_REVIEW_STAGE_STATUSES),
  tiers: new Set(RISK_TIERS),
  verdicts: new Set(AI_VERDICTS),
  freshnessEvents: new Set(FRESHNESS_EVENTS),
  freshnessClasses: new Set(FRESHNESS_CLASSES),
  recheckDecisions: new Set(RECHECK_DECISIONS),
});

const REVIEW_FIELDS = Object.freeze(['state', 'reviewed_by', 'reviewed_at', 'verification', 'auto_review', 'reason']);
const VERIFICATION_FIELDS = Object.freeze(['verified_at', 'head', 'evidence']);
const VERIFICATION_ENTRY_FIELDS = Object.freeze(['index', 'kind', 'status', 'reason', 'fingerprint']);
const AUTO_REVIEW_FIELDS = Object.freeze(['decision', 'tier', 'reason', 'stages', 'model', 'ai', 'input_hash', 'merged_into', 'retry', 'elapsed_ms', 'ai_ms']);
const STAGE_FIELDS = Object.freeze(['stage', 'status', 'detail']);
const AI_FIELDS = Object.freeze(['verdict', 'confidence', 'reason']);
const SHA256_FINGERPRINT = /^sha256:[0-9a-f]{64}$/;
const GIT_OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const MAX_REVIEW_TEXT = 500;

function diagnostic(code, path, message) {
  return { code, path, message };
}

function isPlainObject(value) {
  return Object.prototype.toString.call(value) === '[object Object]';
}

function fieldPath(basePath, field) {
  return `${basePath}.${field}`;
}

function indexedPath(basePath, index) {
  return `${basePath}[${index}]`;
}

function assertString(errors, value, path) {
  if (typeof value !== 'string') {
    errors.push(diagnostic('schema.type', path, 'must be a string'));
    return false;
  }

  if (value.trim() === '') {
    errors.push(diagnostic('schema.empty', path, 'must not be empty'));
    return false;
  }

  return true;
}

function assertEnum(errors, value, values, path) {
  if (!values.has(value)) {
    errors.push(diagnostic('schema.enum', path, `must be one of: ${[...values].join(', ')}`));
  }
}

function isIsoTimestamp(value) {
  return (
    typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)
    && !Number.isNaN(Date.parse(value))
  );
}

function assertIsoTimestamp(errors, value, path) {
  if (!isIsoTimestamp(value)) {
    errors.push(diagnostic('schema.timestamp', path, 'must be a UTC ISO-8601 timestamp like 2026-09-18T04:44:16Z'));
  }
}

function assertNullableIsoTimestamp(errors, value, path) {
  if (value === null) return;
  assertIsoTimestamp(errors, value, path);
}

function assertStringArray(errors, value, path) {
  if (!Array.isArray(value)) {
    errors.push(diagnostic('schema.type', path, 'must be an array'));
    return;
  }

  for (const [index, item] of value.entries()) {
    if (assertString(errors, item, indexedPath(path, index)) && !/^mem_[a-z0-9_]+$/.test(item)) {
      errors.push(diagnostic('schema.id', indexedPath(path, index), 'must be a memory id like mem_example_0001'));
    }
  }
}

function validateEvidence(errors, evidence, path) {
  if (!isPlainObject(evidence)) {
    errors.push(diagnostic('schema.type', path, 'must be an object'));
    return;
  }

  assertEnum(errors, evidence.kind, enumSets.evidenceKinds, fieldPath(path, 'kind'));
  assertString(errors, evidence.ref, fieldPath(path, 'ref'));

  if (evidence.quote !== null && evidence.quote !== undefined) {
    if (assertString(errors, evidence.quote, fieldPath(path, 'quote'))) {
      const wordCount = evidence.quote.trim().split(/\s+/).length;
      if (wordCount > 25) {
        errors.push(diagnostic('schema.quote_length', fieldPath(path, 'quote'), 'must be 25 words or fewer'));
      }
    }
  }

  assertIsoTimestamp(errors, evidence.observed_at, fieldPath(path, 'observed_at'));
}

function checkKnownFields(errors, value, allowed, path) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      errors.push(diagnostic('schema.unknown_field', fieldPath(path, key), `is not allowed here; allowed fields: ${allowed.join(', ')}`));
    }
  }
}

// Short single-line text written by the tooling (reasons, stage details).
function assertReviewText(errors, value, path) {
  if (typeof value !== 'string' || value.trim() === '' || value.length > MAX_REVIEW_TEXT || /[\r\n]/.test(value)) {
    errors.push(diagnostic('schema.review_text', path, `must be one non-empty line of at most ${MAX_REVIEW_TEXT} characters`));
  }
}

// review.verification: the machine evidence check recorded at review time
// (evidence-verify.mjs). Each entry points at record.evidence[index].
function validateVerification(errors, verification, path, evidenceCount) {
  if (!isPlainObject(verification)) {
    errors.push(diagnostic('schema.type', path, 'must be an object'));
    return;
  }
  checkKnownFields(errors, verification, VERIFICATION_FIELDS, path);
  assertIsoTimestamp(errors, verification.verified_at, fieldPath(path, 'verified_at'));
  if (verification.head !== null && !(typeof verification.head === 'string' && GIT_OBJECT_ID.test(verification.head))) {
    errors.push(diagnostic('schema.verification', fieldPath(path, 'head'), 'must be a full git commit id or null'));
  }
  if (!Array.isArray(verification.evidence)) {
    errors.push(diagnostic('schema.type', fieldPath(path, 'evidence'), 'must be an array'));
    return;
  }
  const seen = new Set();
  verification.evidence.forEach((entry, index) => {
    const entryPath = indexedPath(fieldPath(path, 'evidence'), index);
    if (!isPlainObject(entry)) {
      errors.push(diagnostic('schema.type', entryPath, 'must be an object'));
      return;
    }
    checkKnownFields(errors, entry, VERIFICATION_ENTRY_FIELDS, entryPath);
    if (!Number.isInteger(entry.index) || entry.index < 0 || entry.index >= evidenceCount || seen.has(entry.index)) {
      errors.push(diagnostic('schema.verification', fieldPath(entryPath, 'index'), 'must be the unique index of an evidence entry on this record'));
    }
    seen.add(entry.index);
    assertEnum(errors, entry.kind, enumSets.evidenceKinds, fieldPath(entryPath, 'kind'));
    assertEnum(errors, entry.status, enumSets.verification, fieldPath(entryPath, 'status'));
    assertReviewText(errors, entry.reason, fieldPath(entryPath, 'reason'));
    if (entry.fingerprint !== null && !(typeof entry.fingerprint === 'string' && SHA256_FINGERPRINT.test(entry.fingerprint))) {
      errors.push(diagnostic('schema.verification', fieldPath(entryPath, 'fingerprint'), 'must be sha256:<64 hex> or null'));
    }
  });
}

// review.auto_review: what the automatic reviewer decided and why. The
// freshness recheck stores the same shape with its own decision set.
function validateAutoReview(errors, autoReview, path, decisions = enumSets.decisions) {
  if (!isPlainObject(autoReview)) {
    errors.push(diagnostic('schema.type', path, 'must be an object'));
    return;
  }
  checkKnownFields(errors, autoReview, AUTO_REVIEW_FIELDS, path);
  assertEnum(errors, autoReview.decision, decisions, fieldPath(path, 'decision'));
  if (autoReview.tier !== null) assertEnum(errors, autoReview.tier, enumSets.tiers, fieldPath(path, 'tier'));
  assertReviewText(errors, autoReview.reason, fieldPath(path, 'reason'));
  if (!Array.isArray(autoReview.stages) || autoReview.stages.length > AUTO_REVIEW_STAGES.length) {
    errors.push(diagnostic('schema.type', fieldPath(path, 'stages'), `must be an array of at most ${AUTO_REVIEW_STAGES.length} stage results`));
  } else {
    autoReview.stages.forEach((stage, index) => {
      const stagePath = indexedPath(fieldPath(path, 'stages'), index);
      if (!isPlainObject(stage)) {
        errors.push(diagnostic('schema.type', stagePath, 'must be an object'));
        return;
      }
      checkKnownFields(errors, stage, STAGE_FIELDS, stagePath);
      assertEnum(errors, stage.stage, enumSets.stages, fieldPath(stagePath, 'stage'));
      assertEnum(errors, stage.status, enumSets.stageStatuses, fieldPath(stagePath, 'status'));
      assertReviewText(errors, stage.detail, fieldPath(stagePath, 'detail'));
    });
  }
  if (autoReview.model !== null && (typeof autoReview.model !== 'string' || autoReview.model.trim() === '' || autoReview.model.length > 200 || /[\r\n]/.test(autoReview.model))) {
    errors.push(diagnostic('schema.type', fieldPath(path, 'model'), 'must be a single-line model id or null'));
  }
  if (autoReview.ai !== null) {
    if (!isPlainObject(autoReview.ai)) {
      errors.push(diagnostic('schema.type', fieldPath(path, 'ai'), 'must be an object or null'));
    } else {
      checkKnownFields(errors, autoReview.ai, AI_FIELDS, fieldPath(path, 'ai'));
      assertEnum(errors, autoReview.ai.verdict, enumSets.verdicts, fieldPath(path, 'ai.verdict'));
      if (typeof autoReview.ai.confidence !== 'number' || !(autoReview.ai.confidence >= 0 && autoReview.ai.confidence <= 1)) {
        errors.push(diagnostic('schema.type', fieldPath(path, 'ai.confidence'), 'must be a number from 0 to 1'));
      }
      assertReviewText(errors, autoReview.ai.reason, fieldPath(path, 'ai.reason'));
    }
  }
  if (typeof autoReview.input_hash !== 'string' || !SHA256_FINGERPRINT.test(autoReview.input_hash)) {
    errors.push(diagnostic('schema.type', fieldPath(path, 'input_hash'), 'must be sha256:<64 hex>'));
  }
  if (autoReview.merged_into !== undefined && !(typeof autoReview.merged_into === 'string' && /^mem_[a-z0-9_]+$/.test(autoReview.merged_into))) {
    errors.push(diagnostic('schema.id', fieldPath(path, 'merged_into'), 'must be a memory id'));
  }
  // How many times `--retry-escalated` re-ran this candidate at this input
  // hash (auto-review.mjs, MAX_ESCALATION_RETRIES). Absent means none.
  if (autoReview.retry !== undefined && !(Number.isInteger(autoReview.retry) && autoReview.retry > 0 && autoReview.retry <= 100)) {
    errors.push(diagnostic('schema.type', fieldPath(path, 'retry'), 'must be a positive integer of at most 100'));
  }
  // Per-decision timing (optional): the whole decision and the reviewer call.
  for (const field of ['elapsed_ms', 'ai_ms']) {
    const value = autoReview[field];
    if (value !== undefined && value !== null && !(Number.isInteger(value) && value >= 0 && value <= 86400000)) {
      errors.push(diagnostic('schema.type', fieldPath(path, field), 'must be a whole number of milliseconds or null'));
    }
  }
}

function validateTrusted(errors, trusted, path) {
  if (!isPlainObject(trusted)) {
    errors.push(diagnostic('schema.type', path, 'must be an object'));
    return;
  }
  checkKnownFields(errors, trusted, [...TRUSTED_FIELDS, ...TRUSTED_OPTIONAL_FIELDS], path);
  for (const field of TRUSTED_FIELDS) {
    const value = trusted[field];
    const limit = TRUSTED_LIMITS[field];
    if (typeof value !== 'string' || value.trim() === '' || value.length > limit || /[\r\n\u2028\u2029]/.test(value)) {
      errors.push(diagnostic('schema.trusted', fieldPath(path, field), `must be one line of 1 to ${limit} characters`));
    }
  }
  if (typeof trusted.verified_at === 'string' && !(/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}Z)?$/.test(trusted.verified_at) && !Number.isNaN(Date.parse(trusted.verified_at)))) {
    errors.push(diagnostic('schema.trusted', fieldPath(path, 'verified_at'), 'must be a day like 2026-01-10 or a UTC timestamp like 2026-01-10T08:00:00Z'));
  }
  validateTrustedRowDay(errors, trusted, path);
  if (trusted.carried !== undefined && trusted.carried !== true) {
    errors.push(diagnostic('schema.trusted', fieldPath(path, 'carried'), 'must be true when present'));
  }
  if (trusted.carried !== undefined && trusted.row_day !== undefined) {
    errors.push(diagnostic('schema.trusted', fieldPath(path, 'carried'), 'cannot be combined with row_day'));
  }
}

function validateTrustedRowDay(errors, trusted, path) {
  if (trusted.row_day === undefined) return;
  if (typeof trusted.row_day !== 'string' || !AS_OF_PATTERN.test(trusted.row_day) || Number.isNaN(Date.parse(`${trusted.row_day}T00:00:00Z`))) {
    errors.push(diagnostic('schema.trusted', fieldPath(path, 'row_day'), 'must be a day like 2026-01-12'));
  }
}

function validateReview(errors, review, path, status, evidenceCount) {
  if (!isPlainObject(review)) {
    errors.push(diagnostic('schema.type', path, 'must be an object'));
    return;
  }

  checkKnownFields(errors, review, REVIEW_FIELDS, path);
  // Why a person or agent amended the record (mnema amend); optional.
  if (review.reason !== undefined) assertReviewText(errors, review.reason, fieldPath(path, 'reason'));
  if (review.verification !== undefined) validateVerification(errors, review.verification, fieldPath(path, 'verification'), evidenceCount);
  if (review.auto_review !== undefined) {
    if (review.reviewed_by !== 'auto') {
      errors.push(diagnostic('schema.review_state', fieldPath(path, 'auto_review'), 'is only allowed when reviewed_by is auto'));
    }
    validateAutoReview(errors, review.auto_review, fieldPath(path, 'auto_review'));
  }

  assertEnum(errors, review.state, enumSets.reviewStates, fieldPath(path, 'state'));
  assertEnum(errors, review.reviewed_by, enumSets.reviewers, fieldPath(path, 'reviewed_by'));
  assertNullableIsoTimestamp(errors, review.reviewed_at, fieldPath(path, 'reviewed_at'));

  if (status === 'candidate' && review.state === 'rejected') {
    errors.push(diagnostic('schema.review_state', fieldPath(path, 'state'), 'candidate records cannot use rejected review state'));
  }

  if (['accepted', 'superseded', 'retired'].includes(status) && !['reviewed', 'needs-human'].includes(review.state)) {
    errors.push(
      diagnostic(
        'schema.review_state',
        fieldPath(path, 'state'),
        `${status} records must be reviewed or marked needs-human`,
      ),
    );
  }

  if (status === 'rejected' && review.state !== 'rejected') {
    errors.push(diagnostic('schema.review_state', fieldPath(path, 'state'), 'rejected records must use rejected review state'));
  }
}

function validateTags(errors, tags, path) {
  if (!Array.isArray(tags)) {
    errors.push(diagnostic('schema.type', path, 'must be an array'));
    return;
  }

  for (const [index, tag] of tags.entries()) {
    const tagPath = indexedPath(path, index);
    if (assertString(errors, tag, tagPath) && !/^[a-z0-9][a-z0-9-]*$/.test(tag)) {
      errors.push(diagnostic('schema.tag', tagPath, 'must be lowercase alphanumeric text with optional hyphens'));
    }
  }
}

// The guessed secret patterns (seed phrases, byte arrays) are off here: a
// guess must never invalidate a record that is stored. New text is scrubbed
// before it is written instead (redaction.mjs scrubHeuristicSecrets).
export function validateMemoryRecord(record, { path = '$' } = {}) {
  const errors = [];

  if (!isPlainObject(record)) {
    return [diagnostic('schema.type', path, 'must be an object')];
  }

  if (record.schema_version !== MEMORY_SCHEMA_VERSION) {
    errors.push(
      diagnostic(
        'schema.version',
        fieldPath(path, 'schema_version'),
        `must be ${MEMORY_SCHEMA_VERSION}`,
      ),
    );
  }

  if (assertString(errors, record.id, fieldPath(path, 'id')) && !/^mem_[a-z0-9_]+$/.test(record.id)) {
    errors.push(diagnostic('schema.id', fieldPath(path, 'id'), 'must be a stable id like mem_example_0001'));
  }

  assertEnum(errors, record.type, enumSets.types, fieldPath(path, 'type'));
  assertEnum(errors, record.scope, enumSets.scopes, fieldPath(path, 'scope'));
  assertString(errors, record.subject, fieldPath(path, 'subject'));
  assertString(errors, record.statement, fieldPath(path, 'statement'));
  assertEnum(errors, record.status, enumSets.statuses, fieldPath(path, 'status'));
  assertNullableIsoTimestamp(errors, record.valid_from, fieldPath(path, 'valid_from'));
  assertNullableIsoTimestamp(errors, record.valid_until, fieldPath(path, 'valid_until'));
  assertStringArray(errors, record.supersedes, fieldPath(path, 'supersedes'));
  assertStringArray(errors, record.superseded_by, fieldPath(path, 'superseded_by'));
  if (Object.hasOwn(record, 'archived_supersedes')) {
    assertStringArray(errors, record.archived_supersedes, fieldPath(path, 'archived_supersedes'));
  }

  if (isIsoTimestamp(record.valid_from) && isIsoTimestamp(record.valid_until)) {
    if (Date.parse(record.valid_until) < Date.parse(record.valid_from)) {
      errors.push(diagnostic('schema.validity', fieldPath(path, 'valid_until'), 'must not be before valid_from'));
    }
  }

  if (!Array.isArray(record.evidence)) {
    errors.push(diagnostic('schema.type', fieldPath(path, 'evidence'), 'must be an array'));
  } else if (record.evidence.length === 0) {
    errors.push(diagnostic('schema.evidence', fieldPath(path, 'evidence'), 'must include at least one evidence entry'));
  } else {
    record.evidence.forEach((evidence, index) => {
      validateEvidence(errors, evidence, indexedPath(fieldPath(path, 'evidence'), index));
    });
  }

  assertEnum(errors, record.confidence, enumSets.confidence, fieldPath(path, 'confidence'));
  validateReview(errors, record.review, fieldPath(path, 'review'), record.status, Array.isArray(record.evidence) ? record.evidence.length : 0);
  validateTags(errors, record.tags, fieldPath(path, 'tags'));
  assertEnum(errors, record.created_by, enumSets.creators, fieldPath(path, 'created_by'));
  assertIsoTimestamp(errors, record.created_at, fieldPath(path, 'created_at'));

  if (Object.hasOwn(record, 'accepted_by')) {
    assertEnum(errors, record.accepted_by, enumSets.acceptedBy, fieldPath(path, 'accepted_by'));
    if (['candidate', 'rejected'].includes(record.status)) {
      errors.push(diagnostic('schema.accepted_by', fieldPath(path, 'accepted_by'), 'accepted_by is not allowed when status is candidate or rejected'));
    }
  }

  // `as_of` is the day the fact is about, when its document dates it
  // (era.mjs): a day, not a timestamp, because the hour a document prints says
  // nothing more about which of two facts is current.
  if (Object.hasOwn(record, 'as_of')) {
    if (typeof record.as_of !== 'string' || !AS_OF_PATTERN.test(record.as_of) || Number.isNaN(Date.parse(`${record.as_of}T00:00:00Z`))) {
      errors.push(diagnostic('schema.as_of', fieldPath(path, 'as_of'), 'must be a day like 2026-09-19'));
    }
  }

  // `section` is the heading path a document fact was read under: metadata,
  // one line, bounded (schema.mjs).
  if (Object.hasOwn(record, 'section')) {
    if (typeof record.section !== 'string' || record.section === '' || record.section.length > SECTION_MAX_CHARS || /[\r\n\u2028\u2029]/.test(record.section)) {
      errors.push(diagnostic('schema.section', fieldPath(path, 'section'), `must be one line of 1 to ${SECTION_MAX_CHARS} characters`));
    }
  }

  // `trusted` marks a fact read from a current trusted live-state section
  // (schema.mjs, trusted-sections.mjs): four bounded one-line strings.
  if (Object.hasOwn(record, 'trusted')) validateTrusted(errors, record.trusted, fieldPath(path, 'trusted'));

  // `retired` is the typed retirement signal for a tool (schema.mjs,
  // isRetiredTool). Nothing else can be retired this way: a decision or a trap
  // is superseded or expired, not retired.
  if (Object.hasOwn(record, 'retired')) {
    if (typeof record.retired !== 'boolean') {
      errors.push(diagnostic('schema.type', fieldPath(path, 'retired'), 'must be a boolean'));
    } else if (record.type !== 'script') {
      errors.push(diagnostic('schema.retired', fieldPath(path, 'retired'), 'is only allowed on script records'));
    }
  }

  for (const field of ['origin_branch', 'origin_worktree']) {
    if (Object.hasOwn(record, field)) {
      if (typeof record[field] !== 'string' || record[field].trim().length === 0) {
        errors.push(diagnostic(`schema.${field}`, fieldPath(path, field), 'must be a non-empty string'));
      }
    }
  }

  for (const field of RESERVED_RECORD_FIELDS) {
    if (Object.hasOwn(record, field)) {
      errors.push(diagnostic('schema.reserved_field', fieldPath(path, field), 'is computed at read time and must not be stored on a record'));
    }
  }

  for (const issue of findRedactionIssues(record, path, { heuristics: false })) {
    errors.push(diagnostic(issue.code, issue.path, issue.message));
  }

  return errors;
}

export function validateMemoryRecords(records, {
  path = '$',
  requireSupersessionBacklinks = true,
  requireSupersededStatus = true,
  existingRecords = [],
  archivedIds = null,
} = {}) {
  const errors = [];

  if (!Array.isArray(records)) {
    return [diagnostic('schema.type', path, 'must be an array of memory records')];
  }

  // `existingRecords` are already in a ledger and are not checked here: a link
  // may point at one (the proposal is not applied yet, so it needs no link
  // back). A record here with the same id replaces the existing one, so an
  // edited copy of a ledger validates as a whole.
  const replacedIds = new Set(records.map((record) => record?.id));
  const existingIds = new Set(existingRecords.map((record) => record?.id).filter((id) => !replacedIds.has(id)));
  const byId = new Map();

  records.forEach((record, index) => {
    const recordPath = indexedPath(path, index);
    errors.push(...validateMemoryRecord(record, { path: recordPath }));

    if (!isPlainObject(record) || typeof record.id !== 'string') return;

    const existing = byId.get(record.id);
    if (existing) {
      errors.push(diagnostic('ledger.duplicate_id', fieldPath(recordPath, 'id'), `duplicates ${existing.path}`));
      return;
    }

    byId.set(record.id, { record, path: recordPath });
  });

  for (const { record, path: recordPath } of byId.values()) {
    for (const [field, inverseField] of [
      ['supersedes', 'superseded_by'],
      ['superseded_by', 'supersedes'],
    ]) {
      if (!Array.isArray(record[field])) continue;

      record[field].forEach((targetId, index) => {
        const targetPath = indexedPath(fieldPath(recordPath, field), index);
        if (targetId === record.id) {
          errors.push(diagnostic('ledger.supersession_self', targetPath, 'must not reference the same record'));
          return;
        }

        const target = byId.get(targetId);
        if (!target && existingIds.has(targetId)) return;
        if (!target && field === 'supersedes' && archivedIds instanceof Set && archivedIds.has(targetId)) return;
        if (!target) {
          errors.push(diagnostic('ledger.supersession_missing', targetPath, `references missing record ${targetId}`));
          return;
        }

        if (requireSupersessionBacklinks && !target.record[inverseField]?.includes(record.id)) {
          errors.push(
            diagnostic(
              'ledger.supersession_link',
              targetPath,
              `${targetId}.${inverseField} must link back to ${record.id}`,
            ),
          );
        }
      });
    }

    if (requireSupersededStatus && record.superseded_by?.length > 0 && record.status !== 'superseded') {
      errors.push(
        diagnostic(
          'ledger.supersession_status',
          fieldPath(recordPath, 'status'),
          'records with superseded_by links must use superseded status',
        ),
      );
    }

    if (Array.isArray(record.archived_supersedes)) {
      record.archived_supersedes.forEach((targetId, index) => {
        const targetPath = indexedPath(fieldPath(recordPath, 'archived_supersedes'), index);
        if (targetId === record.id) {
          errors.push(diagnostic('ledger.supersession_self', targetPath, 'must not reference the same record'));
          return;
        }
        if (archivedIds instanceof Set && !archivedIds.has(targetId)) {
          errors.push(diagnostic('ledger.supersession_missing', targetPath, `references missing archived record ${targetId}`));
        }
      });
    }
  }

  return errors;
}

export function validateAppendRecords(existingRecords, newRecords, { archivedIds = null } = {}) {
  const errors = [];
  if (!Array.isArray(newRecords)) {
    return [diagnostic('schema.type', '$', 'append input must be an array of memory records')];
  }

  if (newRecords.length === 0) {
    return [diagnostic('schema.empty', '$', 'append input must include at least one memory record')];
  }

  const existingIds = new Set(existingRecords.map((record) => record.id));
  const incomingIds = new Set();
  const allRecords = [...existingRecords, ...newRecords];

  errors.push(
    ...validateMemoryRecords(allRecords, {
      requireSupersessionBacklinks: false,
      requireSupersededStatus: false,
      archivedIds,
    }).filter((error) => !error.path.startsWith('$[') || Number(error.path.match(/^\$\[(\d+)\]/)?.[1]) >= existingRecords.length),
  );

  newRecords.forEach((record, index) => {
    const recordPath = `$[${index}]`;
    if (!record || typeof record.id !== 'string') return;

    if (existingIds.has(record.id)) {
      errors.push(diagnostic('ledger.duplicate_id', fieldPath(recordPath, 'id'), 'already exists in the memory ledger'));
    }

    if (incomingIds.has(record.id)) {
      errors.push(diagnostic('ledger.duplicate_id', fieldPath(recordPath, 'id'), 'duplicates another incoming memory record'));
    }

    incomingIds.add(record.id);

    if (!Array.isArray(record.supersedes)) return;
    for (const [targetIndex, targetId] of record.supersedes.entries()) {
      if (!existingIds.has(targetId) && !incomingIds.has(targetId) && !(archivedIds instanceof Set && archivedIds.has(targetId))) {
        errors.push(
          diagnostic(
            'ledger.supersession_missing',
            indexedPath(fieldPath(recordPath, 'supersedes'), targetIndex),
            `cannot supersede missing record ${targetId}`,
          ),
        );
      }
    }
  });

  return errors;
}

export function formatDiagnostics(diagnostics) {
  return diagnostics
    .map(({ code, path, message }) => `${code} ${path}: ${message}`)
    .join('\n');
}

// ---------------------------------------------------------------------------
// Freshness log (.mnema/freshness.jsonl, see freshness.mjs)

const FRESHNESS_EVENT_FIELDS = Object.freeze(['schema_version', 'id', 'record_id', 'event', 'at', 'head', 'reviewed_by', 'reason', 'evidence', 'recheck']);
const FRESHNESS_ENTRY_FIELDS = Object.freeze(['index', 'kind', 'class', 'ref', 'fingerprint', 'reason']);
const FRESHNESS_ID = /^fresh_[0-9a-f]{24}$/;
const MAX_FRESHNESS_REF = 1000;

// Re-anchored refs for file and test evidence stay project-relative.
function isSafeEvidenceRef(kind, ref) {
  if (typeof ref !== 'string' || ref.trim() === '' || ref.length > MAX_FRESHNESS_REF || /[\r\n\0]/.test(ref)) return false;
  if (kind !== 'file' && kind !== 'test') return true;
  const path = ref.replace(/\\/g, '/').replace(/#.*$/, '');
  return !path.startsWith('/') && !/^[A-Za-z]:/.test(path) && !path.includes('://') && !path.split('/').includes('..');
}

function validateFreshnessEntries(errors, entries, path, record) {
  if (!Array.isArray(entries)) {
    errors.push(diagnostic('schema.type', path, 'must be an array'));
    return;
  }
  const evidence = Array.isArray(record?.evidence) ? record.evidence : [];
  const seen = new Set();
  entries.forEach((entry, position) => {
    const entryPath = indexedPath(path, position);
    if (!isPlainObject(entry)) {
      errors.push(diagnostic('schema.type', entryPath, 'must be an object'));
      return;
    }
    checkKnownFields(errors, entry, FRESHNESS_ENTRY_FIELDS, entryPath);
    if (!Number.isInteger(entry.index) || entry.index < 0 || entry.index >= evidence.length || seen.has(entry.index)) {
      errors.push(diagnostic('schema.freshness', fieldPath(entryPath, 'index'), 'must be the unique index of an evidence entry on the record'));
    } else if (entry.kind !== evidence[entry.index].kind) {
      errors.push(diagnostic('schema.freshness', fieldPath(entryPath, 'kind'), 'must match the kind of the evidence entry it checks'));
    }
    seen.add(entry.index);
    assertEnum(errors, entry.kind, enumSets.evidenceKinds, fieldPath(entryPath, 'kind'));
    assertEnum(errors, entry.class, enumSets.freshnessClasses, fieldPath(entryPath, 'class'));
    if (!isSafeEvidenceRef(entry.kind, entry.ref)) {
      errors.push(diagnostic('schema.freshness', fieldPath(entryPath, 'ref'), `must be one line of at most ${MAX_FRESHNESS_REF} characters, project-relative for file and test evidence`));
    }
    if (entry.fingerprint !== null && !(typeof entry.fingerprint === 'string' && SHA256_FINGERPRINT.test(entry.fingerprint))) {
      errors.push(diagnostic('schema.freshness', fieldPath(entryPath, 'fingerprint'), 'must be sha256:<64 hex> or null'));
    }
    assertReviewText(errors, entry.reason, fieldPath(entryPath, 'reason'));
  });
}

// Validates one freshness event against the ledger record it annotates.
export function validateFreshnessEvent(event, { path = '$', recordsById = new Map() } = {}) {
  const errors = [];
  if (!isPlainObject(event)) return [diagnostic('schema.type', path, 'must be an object')];
  checkKnownFields(errors, event, FRESHNESS_EVENT_FIELDS, path);
  if (event.schema_version !== FRESHNESS_SCHEMA_VERSION) {
    errors.push(diagnostic('schema.version', fieldPath(path, 'schema_version'), `must be ${FRESHNESS_SCHEMA_VERSION}`));
  }
  if (typeof event.id !== 'string' || !FRESHNESS_ID.test(event.id)) {
    errors.push(diagnostic('schema.id', fieldPath(path, 'id'), 'must be a freshness event id like fresh_<24 hex>'));
  }
  const record = recordsById.get(event.record_id);
  if (typeof event.record_id !== 'string' || !/^mem_[a-z0-9_]+$/.test(event.record_id)) {
    errors.push(diagnostic('schema.id', fieldPath(path, 'record_id'), 'must be a memory id'));
  } else if (!record) {
    errors.push(diagnostic('freshness.missing_record', fieldPath(path, 'record_id'), `references ${event.record_id}, which is not in the ledger`));
  }
  assertEnum(errors, event.event, enumSets.freshnessEvents, fieldPath(path, 'event'));
  assertIsoTimestamp(errors, event.at, fieldPath(path, 'at'));
  if (event.head !== null && !(typeof event.head === 'string' && GIT_OBJECT_ID.test(event.head))) {
    errors.push(diagnostic('schema.freshness', fieldPath(path, 'head'), 'must be a full git commit id or null'));
  }
  if (event.reviewed_by !== 'auto') {
    errors.push(diagnostic('schema.enum', fieldPath(path, 'reviewed_by'), 'must be auto'));
  }
  assertReviewText(errors, event.reason, fieldPath(path, 'reason'));
  validateFreshnessEntries(errors, event.evidence, fieldPath(path, 'evidence'), record);

  const needsRecheck = event.event === 'reconfirm' || event.event === 'escalate';
  if (needsRecheck && event.recheck === undefined) {
    errors.push(diagnostic('schema.freshness', fieldPath(path, 'recheck'), `is required for ${event.event} events`));
  } else if (!needsRecheck && event.recheck !== undefined) {
    errors.push(diagnostic('schema.freshness', fieldPath(path, 'recheck'), 'is only allowed on reconfirm and escalate events'));
  } else if (event.recheck !== undefined) {
    validateAutoReview(errors, event.recheck, fieldPath(path, 'recheck'), enumSets.recheckDecisions);
    if (isPlainObject(event.recheck) && event.recheck.decision !== event.event) {
      errors.push(diagnostic('schema.freshness', fieldPath(path, 'recheck.decision'), 'must match the event'));
    }
  }
  for (const issue of findRedactionIssues(event, path, { heuristics: false })) errors.push(diagnostic(issue.code, issue.path, issue.message));
  return errors;
}

// Validates the whole freshness log against the ledger: every event must be
// valid and ids must be unique.
export function validateFreshnessEvents(events, ledger, { path = 'freshness.jsonl' } = {}) {
  if (!Array.isArray(events)) return [diagnostic('schema.type', path, 'must be an array of freshness events')];
  const recordsById = new Map((ledger ?? []).map((record) => [record.id, record]));
  const errors = [];
  const ids = new Set();
  events.forEach((event, index) => {
    const eventPath = `${path}[${index}]`;
    errors.push(...validateFreshnessEvent(event, { path: eventPath, recordsById }));
    if (isPlainObject(event) && typeof event.id === 'string') {
      if (ids.has(event.id)) errors.push(diagnostic('ledger.duplicate_id', fieldPath(eventPath, 'id'), 'duplicates another freshness event'));
      ids.add(event.id);
    }
  });
  return errors;
}
