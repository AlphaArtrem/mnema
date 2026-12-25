// Project stage and session handoff: two light record kinds that pass "where
// are we" and "what is next" between sessions. They are written by dedicated
// commands, accepted at once (reviewed_by auto, never in the inbox), and
// latest-wins: each write supersedes the previous current record of its type
// through the ledger's own supersession links. The text is redacted first.
import { MEMORY_SCHEMA_VERSION } from './schema.mjs';
import { redactSecrets } from './redaction.mjs';
import { stableMemoryId } from './importers/common.mjs';
import { memoryPaths } from './store.mjs';
import { gitShortSha, isCurrent, isLatestWinsSlot, isoSecond, readLedger, writeLatestWins } from './latest-wins.mjs';
import { readGitProvenance } from './git-provenance.mjs';
import { cliName } from './layout.mjs';

export const STAGE_MAX_CHARS = 500;
export const HANDOFF_MAX_CHARS = 6000;
export const HANDOFF_MAX_LINES = 80;

export const HANDOFF_REQUIRED_FIELDS = Object.freeze([
  'stage',
  'open tasks',
  'files touched',
  'failing tests',
  'next command',
]);

const HANDOFF_FIELD_KEYS = Object.freeze({
  stage: ['stage'],
  'open tasks': ['open tasks', 'open_tasks', 'opentasks', 'open-tasks'],
  'files touched': ['files touched', 'files_touched', 'filestouched', 'files-touched'],
  'failing tests': ['failing tests', 'failing_tests', 'failingtests', 'failing-tests'],
  'next command': ['next command', 'next_command', 'nextcommand', 'next-command'],
});

// A stage saved with its own command this close to the handoff still describes the same work.
const SAVED_STAGE_MS = 24 * 60 * 60 * 1000;

const ALIAS_TO_FIELD = new Map(
  Object.entries(HANDOFF_FIELD_KEYS).flatMap(([field, aliases]) =>
    aliases.map((alias) => [alias.toLowerCase(), field]),
  ),
);

// Short labels agents write for the open tasks. In a list under another field they are ordinary words (`- todo: a.test.mjs`).
const SHORT_TASK_LABELS = new Set(['open', 'next', 'next step', 'next steps', 'not done', 'remaining', 'todo']);
const fieldFor = (label) => ALIAS_TO_FIELD.get(label) ?? (SHORT_TASK_LABELS.has(label) ? 'open tasks' : undefined);
const LIST_ITEM = /^(\s*)(?:[-*+]|\d+[.)])\s/;

function normalizeFieldKey(key) {
  return String(key ?? '')
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ');
}

function matchHandoffHeader(rawLine) {
  const headingMatch = /^\s*#{1,6}\s+(?:\*\*|__)?([A-Za-z][A-Za-z _-]{1,30}?)(?:\*\*|__)?(?:\s*:(?!\/\/)\s*(?:\*\*|__)?\s*(.*))?$/.exec(rawLine);
  if (headingMatch) {
    const field = fieldFor(normalizeFieldKey(headingMatch[1]));
    return field ? { field, inlineValue: (headingMatch[2] ?? '').trim() } : null;
  }
  const match = /^\s*(?:[-*+]\s+|\d+[.)]\s+)?(?:\*\*|__)?([A-Za-z][A-Za-z _-]{1,30}?)(?:\*\*|__)?\s*:(?!\/\/)\s*(?:\*\*|__)?\s*(.*)$/.exec(rawLine);
  if (!match) return null;
  const label = normalizeFieldKey(match[1]);
  const field = fieldFor(label);
  if (!field) return null;
  return { field, inlineValue: match[2].trim(), short: SHORT_TASK_LABELS.has(label) };
}

function isSectionBoundary(rawLine) {
  return /^\s*#{1,6}\s+/.test(rawLine)
    || /^\s*(?:\*\*|__)?[A-Za-z][A-Za-z _-]{1,30}?(?:\*\*|__)?\s*:(?!\/\/)/.test(rawLine);
}

function hasNonEmptyValue(value) {
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.some((item) => String(item ?? '').trim() !== '');
  return false;
}

function completenessFromPresentSet(presentSet) {
  const present = HANDOFF_REQUIRED_FIELDS.filter((field) => presentSet.has(field));
  const missing = HANDOFF_REQUIRED_FIELDS.filter((field) => !presentSet.has(field));
  return { complete: missing.length === 0, missing, present };
}

// Checks whether a handoff packet (raw text, currentHandoff record, or
// structured packet object) covers all five HANDOFF_REQUIRED_FIELDS.
export function handoffCompleteness(packet) {
  const presentSet = new Set();
  if (packet === null || packet === undefined) return completenessFromPresentSet(presentSet);

  let text = null;
  if (typeof packet === 'string') {
    text = packet;
  } else if (typeof packet === 'object' && !Array.isArray(packet)) {
    const entries = Object.entries(packet);
    let hasStructuredKey = false;
    for (const [rawKey, value] of entries) {
      const field = ALIAS_TO_FIELD.get(rawKey.trim().toLowerCase())
        ?? ALIAS_TO_FIELD.get(normalizeFieldKey(rawKey));
      if (!field) continue;
      hasStructuredKey = true;
      if (hasNonEmptyValue(value)) presentSet.add(field);
    }
    if (hasStructuredKey) return completenessFromPresentSet(presentSet);
    if (typeof packet.text === 'string') text = packet.text;
    else if (typeof packet.statement === 'string') text = packet.statement;
    else return completenessFromPresentSet(presentSet);
  } else {
    return completenessFromPresentSet(presentSet);
  }

  let currentField = null;
  // Below a `Field:` line without a value, list items indented deeper than this are its content.
  let listIndent = Infinity;
  for (const rawLine of text.split(/\r?\n/)) {
    const header = matchHandoffHeader(rawLine);
    const itemIndent = LIST_ITEM.exec(rawLine)?.[1].length ?? -1;
    if (header && !(header.short && itemIndent > listIndent)) {
      currentField = header.field;
      listIndent = header.inlineValue === '' ? itemIndent : Infinity;
      if (header.inlineValue !== '') presentSet.add(currentField);
      continue;
    }
    if (isSectionBoundary(rawLine)) {
      currentField = null;
      listIndent = Infinity;
      continue;
    }
    if (!currentField) continue;
    const stripped = rawLine.replace(/^\s*(?:[-*+]|\d+[.)])\s*/, '').trim();
    if (stripped !== '') presentSet.add(currentField);
  }

  return completenessFromPresentSet(presentSet);
}

const KINDS = Object.freeze({
  state: { subject: 'project stage', command: 'stage', prefix: 'stage' },
  handoff: { subject: 'session handoff', command: 'handoff', prefix: 'handoff' },
});

// Returns the trimmed text, or throws an Error naming the limit that failed.
export function checkStageText(text) {
  const value = String(text ?? '').trim();
  if (value === '') throw new Error('stage text must not be empty');
  if (value.length > STAGE_MAX_CHARS) throw new Error(`stage text is ${value.length} characters; the limit is ${STAGE_MAX_CHARS}`);
  return value;
}

export function checkHandoffText(text) {
  const value = String(text ?? '').trim();
  if (value === '') throw new Error('handoff text must not be empty');
  if (value.length > HANDOFF_MAX_CHARS) throw new Error(`handoff text is ${value.length} characters; the limit is ${HANDOFF_MAX_CHARS}`);
  const lines = value.split(/\r?\n/).length;
  if (lines > HANDOFF_MAX_LINES) throw new Error(`handoff text is ${lines} lines; the limit is ${HANDOFF_MAX_LINES}`);
  return value;
}

// Every current record of `type`: accepted, no superseded_by, and not named
// in a later record's `supersedes` (so an append-only ledger reads the same
// as one with backlinks). Normally one; two after a merge of two branches
// that each re-recorded it.
// `writable: true` keeps only the writer's records and their corrections: the fold
// closes only those (store.mjs), so the next write never names a
// hand-appended record it could not close (that would block every write).
export function currentRecords(records, type, { writable = false } = {}) {
  const replaced = new Set();
  for (const record of records) for (const id of record.supersedes ?? []) replaced.add(id);
  return records.filter((record) => record.type === type && (!writable || isLatestWinsSlot(record)) && isCurrent(record) && !replaced.has(record.id));
}

function createdTime(record) {
  const time = Date.parse(record.created_at ?? record.valid_from ?? '');
  return Number.isFinite(time) ? time : -Infinity;
}

// The current record of `type` with the latest created_at (a tie keeps the
// later line), or null. Line order alone would pick whichever branch a merge
// put last.
export function pickCurrent(records, type, { writable = false } = {}) {
  let current = null;
  for (const record of currentRecords(records, type, { writable })) {
    if (current === null || createdTime(record) >= createdTime(current)) current = record;
  }
  return current;
}

function summarize(record) {
  if (!record) return null;
  return {
    id: record.id,
    text: record.statement,
    created_at: record.created_at,
    ...(record.origin_branch ? { origin_branch: record.origin_branch } : {}),
    ...(record.origin_worktree ? { origin_worktree: record.origin_worktree } : {}),
  };
}

// { id, text, created_at } of the current record of `type` among already
// loaded records, or null. The card loaders use this so the ledger is not
// read a second and third time for the stage and the handoff.
export function summarizeCurrent(records, type) {
  return summarize(pickCurrent(records, type));
}

// The handoff to show in one checkout, from already loaded records. There is one
// handoff per project, so work in another worktree can replace this one's while its
// branch is still unmerged. Then this is the newest handoff that is not from such a
// branch, with `newer`: { id, created_at, origin_branch } naming the current one.
// Reading only: the ledger keeps its single current handoff. With no other handoff
// the current one is returned, marked `branchOnly`.
// `branchMergeCache` is createBranchMergeCache(checkout).
export async function handoffForCheckout(records, branchMergeCache) {
  const current = pickCurrent(records, 'handoff');
  if (!current?.origin_branch || !(await branchMergeCache(current.origin_branch)).branchOnly) return summarize(current);
  const replaced = records
    .filter((record) => record.type === 'handoff' && record.status === 'superseded' && createdTime(record) <= createdTime(current))
    .sort((left, right) => createdTime(right) - createdTime(left));
  for (const record of replaced) {
    if (record.origin_branch && (await branchMergeCache(record.origin_branch)).branchOnly) continue;
    return { ...summarize(record), newer: { id: current.id, created_at: current.created_at, origin_branch: current.origin_branch } };
  }
  return { ...summarize(current), branchOnly: true };
}

async function currentOf(root, type) {
  const { records } = await readLedger(memoryPaths(root).events);
  return summarizeCurrent(records, type);
}

// { id, text, created_at } of the current stage, or null.
export function currentStage(root) {
  return currentOf(root, 'state');
}

// { id, text, created_at } of the current handoff, or null. With a
// `branchMergeCache` it is the one to show in that checkout (handoffForCheckout).
export async function currentHandoff(root, { branchMergeCache } = {}) {
  if (!branchMergeCache) return currentOf(root, 'handoff');
  const { records } = await readLedger(memoryPaths(root).events);
  return handoffForCheckout(records, branchMergeCache);
}

// The current handoff and its completeness. Every session card prints the saved stage next to the handoff, so a
// recent one counts as the handoff's stage.
export async function currentHandoffStatus(root, { branchMergeCache } = {}) {
  const { records } = await readLedger(memoryPaths(root).events);
  const handoff = branchMergeCache ? await handoffForCheckout(records, branchMergeCache) : summarizeCurrent(records, 'handoff');
  const status = handoffCompleteness(handoff);
  const stage = handoff && summarizeCurrent(records, 'state');
  const stageIsRecent = Boolean(stage) && Math.abs(Date.parse(handoff.created_at) - Date.parse(stage.created_at)) <= SAVED_STAGE_MS;
  return { handoff, status: stageIsRecent ? completenessFromPresentSet(new Set([...status.present, 'stage'])) : status };
}

function buildRecord(kind, text, { now, sha, previous, all = previous ? [previous] : [], provenance = {}, details = {} }) {
  const at = isoSecond(now);
  const info = KINDS[kind];
  return {
    ...(provenance.origin_branch ? { origin_branch: provenance.origin_branch } : {}),
    ...(provenance.origin_worktree ? { origin_worktree: provenance.origin_worktree } : {}),
    schema_version: MEMORY_SCHEMA_VERSION,
    id: stableMemoryId(info.prefix, [text, at, previous?.id ?? '']),
    type: kind,
    scope: 'project',
    subject: info.subject,
    statement: text,
    status: 'accepted',
    valid_from: at,
    valid_until: null,
    supersedes: all.map((record) => record.id),
    superseded_by: [],
    // The given evidence comes first: its verification refers to it by index.
    evidence: [...(details.evidence ?? []), { kind: 'conversation', ref: `cli: ${cliName()} ${info.command}${sha ? ` @ ${sha}` : ''}`, observed_at: at }],
    confidence: details.confidence ?? 'high',
    review: { state: 'reviewed', reviewed_by: 'auto', reviewed_at: at, ...(details.verification ? { verification: details.verification } : {}) },
    tags: [...new Set([info.command, ...(details.tags ?? [])])],
    created_by: 'agent',
    created_at: at,
  };
}

// True when `current` already has the evidence, tags and confidence of `details`.
function holdsDetails(current, details) {
  if (details === undefined) return true;
  const has = (entry) => current.evidence.some(({ kind, ref }) => kind === entry.kind && ref === entry.ref);
  return (details.evidence ?? []).every(has)
    && (details.tags ?? []).every((tag) => current.tags.includes(tag))
    && (details.confidence ?? current.confidence) === current.confidence;
}

// Records `text` as the current stage or handoff. Returns
// { changed, record: {id,text,created_at}, superseded } or { ok:false, diagnostics }.
// An identical text is a no-op (changed: false). `details` is what `record` was
// given beside the text: { evidence, tags, confidence, verification }, already checked.
export async function writeStageOrHandoff(root, kind, rawText, { now = new Date(), evidenceDir, details } = {}) {
  const text = redactSecrets(kind === 'state' ? checkStageText(rawText) : checkHandoffText(rawText), { keepIds: true });
  const gitDir = evidenceDir ?? root;
  const [sha, provenance] = await Promise.all([gitShortSha(gitDir), readGitProvenance(gitDir, root)]);
  const result = await writeLatestWins(root, {
    purpose: `${KINDS[kind].command} write`,
    journal: 'stage-handoff',
    findCurrent: (records) => pickCurrent(records, kind, { writable: true }),
    // Every current one is closed by the next write, not only the newest.
    findAllCurrent: (records) => currentRecords(records, kind, { writable: true }),
    isUnchanged: (current) => current.statement === text && holdsDetails(current, details),
    build: (previous, all) => buildRecord(kind, text, { now, sha, previous, all, provenance, details }),
  });
  if (!result.ok) return result;
  if (!result.changed) return { ok: true, changed: false, record: summarize(result.current), superseded: null };
  return { ok: true, changed: true, record: summarize(result.record), superseded: result.superseded };
}
