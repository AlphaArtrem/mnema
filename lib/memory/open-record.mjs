// Opens one stored memory record by id, wherever it is kept: the ledger, the
// archive index, the cold archive or the review inbox. `show`, `resume` and the
// mnema_resume MCP tool share it, so an id one of them prints opens in all.
import { findArchiveChunk } from './archive-index.mjs';
import { createBranchMergeCache, unmergedBranches } from './evidence-verify.mjs';
import { annotateWithFreshness } from './freshness-state.mjs';
import { annotateDisputes, annotatePendingCorrections, branchLabel, pendingCorrections, recordLabels, withBranchOnlyRecords } from './projections.mjs';
import { findArchived } from './retention.mjs';
import { readMemoryInbox, readMemoryLedger } from './store.mjs';

export const RECORD_ID_PATTERN = /^mem_[a-z0-9_]{1,120}$/;

export function isRecordId(value) {
  return typeof value === 'string' && RECORD_ID_PATTERN.test(value);
}

// Freshness, pending-correction and dispute labels. Labels are optional: an
// unreadable freshness log never hides the record itself.
async function annotate(root, records, candidates) {
  const labelled = await withFreshness(root, records);
  return annotateDisputes(annotatePendingCorrections(labelled, pendingCorrections([...labelled, ...candidates])));
}

async function withFreshness(root, records) {
  const fresh = await annotateWithFreshness(root, records).catch(() => null);
  return fresh?.ok ? fresh.records : records;
}

// The records as stored, except that cited lines are where they are now.
async function relocated(root, records) {
  const located = await withFreshness(root, records);
  return records.map((record, index) => (located[index].evidence === record.evidence ? record : { ...record, evidence: located[index].evidence }));
}

// { ok: true, found: [{ id, record, place }] } in the order asked, `record`
// null for an unknown id; or { ok: false, diagnostics } when the ledger itself
// cannot be read. `place` is 'ledger', 'archive' or 'inbox'.
export async function openRecords(root, ids, { annotated = true, checkoutRoot = root } = {}) {
  const ledger = await readMemoryLedger(root);
  if (ledger.diagnostics.length > 0) return { ok: false, diagnostics: ledger.diagnostics };
  // An unreadable inbox must not hide a ledger record.
  const inbox = await readMemoryInbox(root).catch(() => null);
  const candidates = inbox && inbox.diagnostics.length === 0 ? inbox.records : [];
  const records = annotated ? await annotate(root, ledger.records, candidates) : await relocated(root, ledger.records);
  const found = [];
  for (const id of ids) {
    const current = records.find((record) => record.id === id);
    // An archive chunk (derived from an archive-class doc) is not in the ledger, and
    // retention moves long-inactive records into the cold archive.
    const archived = current ? null : await findArchiveChunk(root, id) ?? await findArchived(root, id);
    const candidate = current || archived ? null : candidates.find((record) => record.id === id);
    if (current) found.push({ id, record: current, place: 'ledger' });
    else if (archived) found.push({ id, record: archived, place: 'archive' });
    else found.push({ id, record: candidate ?? null, place: candidate ? 'inbox' : null });
  }
  if (!annotated) return { ok: true, found };
  const branches = await unmergedBranches(found.map(({ record }) => record), createBranchMergeCache(checkoutRoot));
  return { ok: true, found: found.map((item) => ({ ...item, record: item.record && withBranchOnlyRecords([item.record], branches)[0] })) };
}

export function renderRecord(record, { place = 'ledger' } = {}) {
  const unreviewed = place === 'inbox' ? ' (unreviewed: not accepted as fact)' : '';
  const lines = [`${record.id} ${record.type} ${record.status}${unreviewed}`, ...[branchLabel(record), ...recordLabels(record)].filter(Boolean)];
  const dates = ['created_at', 'updated_at', 'valid_from', 'valid_until', 'as_of']
    .filter((field) => record[field])
    .map((field) => `${field} ${record[field]}`);
  if (dates.length) lines.push(dates.join(' · '));
  lines.push(record.subject, record.statement);
  const reasons = new Map((record.review?.verification?.evidence ?? []).map(({ index, reason }) => [index, reason]));
  for (const [index, { kind, ref }] of (record.evidence ?? []).entries()) {
    const reason = reasons.get(index);
    lines.push(`- ${kind}:${ref}${reason ? ` (${reason})` : ''}`);
  }
  for (const field of ['supersedes', 'superseded_by']) {
    if (record[field]?.length) lines.push(`${field} ${record[field].join(', ')}`);
  }
  return lines.join('\n');
}
