// Re-stamp retirement for trusted live-state sections (Phase 35.4).
//
// A trusted section vouches for its facts under one verification stamp
// (trusted-sections.mjs). When the doc is read again and the same section
// carries a different stamp, what the old stamp vouched for is no longer
// vouched for: the facts may have changed value, or been removed, and the
// importer cannot tell which. So every record that carries the old stamp for
// that doc and heading is taken back as one group:
//
//   - an accepted record gets a `retired` tombstone by reviewer `auto`
//     (the same shape the freshness recheck and placeholder retirement write);
//   - an inbox candidate is rejected by reviewer `auto`.
//
// Both carry `review.auto_review` with the reason "trusted section re-stamped
// <old id> -> <new id>". The group is one journaled commit (review.mjs
// retireRecordGroup), so a reader sees the old facts or their replacements,
// never a half-retired section. The importer appends the new stamp's facts
// before this runs, and they are never in the group: they carry the new stamp.
//
// A section that went STALE without a new stamp (a change applied after it)
// no longer vouches for its facts either, but nothing says what the new value
// is. demoteStaleTrusted takes the mark off in place instead: `trusted` and the
// `live` tag go, `as_of` becomes the stamp's day, and the record stays what it
// was otherwise. It is never promoted back: if the newer row is removed, a
// re-stamp is the signal that the section was verified again.
//
// A section whose heading no longer exists, or lost its stamp, is not a
// re-stamp; those records fall to the ordinary evidence checks.
import { createHash } from 'node:crypto';
import { analyzeTrustedSections, appliedChangeRows, headingIdentity, trustedEntriesFor, trustedSectionLines } from './trusted-sections.mjs';
import { parseMarkdownDoc } from './importers/doc-parse.mjs';
import { sectionEntities, touchingDays } from './importers/carry-forward.mjs';
import { isoNow, readProjectFile, stableMemoryId } from './importers/common.mjs';
import { demoteTrustedRecords, projectReviewQueue, retireRecordGroup } from './review.mjs';
import { readMemoryCorpus } from './store.mjs';

// The record's stored date (`as_of`), '' when none.
function storedDate(record) {
  return typeof record.as_of === 'string' ? record.as_of : '';
}

// Does any file evidence of the record cite `doc` at a line inside `range`?
function citesLines(record, doc, range) {
  return (record.evidence ?? []).some((entry) => {
    const match = /^(.+):(\d+)(?:-(\d+))?$/.exec(String(entry?.ref ?? ''));
    if (!match || match[1] !== doc) return false;
    const start = Number(match[2]);
    return start >= range.start && start <= range.end;
  });
}

function sha256(text) {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

function isCurrent(record) {
  if (record.status === 'candidate') return true;
  return record.status === 'accepted' && (record.superseded_by ?? []).length === 0 && (record.valid_until ?? null) === null;
}

// The auditable decision stored as `review.auto_review`.
function decisionDetails(record, change, decision) {
  return {
    decision,
    tier: null,
    reason: `trusted section re-stamped ${change.from} → ${change.to}`,
    stages: [{ stage: 'trusted', status: 'pass', detail: `${change.doc} § ${change.heading}: stamp ${change.from} (${record.trusted.verified_at}) replaced by ${change.to} (${change.verified_at})` }],
    model: null,
    ai: null,
    input_hash: sha256(`${record.id} ${change.to} ${change.verified_at}`),
  };
}

// The `retired` tombstone for an accepted record of the old stamp.
export function restampTombstone(record, change, now) {
  const at = isoNow(now);
  const quote = record.evidence?.find((item) => item.kind === 'file')?.quote;
  return {
    schema_version: record.schema_version,
    id: stableMemoryId('trusted_retire', [record.id, change.to, change.verified_at]),
    type: 'supersession',
    scope: record.scope,
    subject: record.subject,
    statement: `Retired automatically: the trusted section "${change.heading}" of ${change.doc} was re-stamped (${change.from} → ${change.to}), so ${record.id} is no longer vouched for. Previously: ${record.statement}`.slice(0, 1000),
    status: 'retired',
    valid_from: at,
    valid_until: null,
    supersedes: [record.id],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: change.doc, ...(quote ? { quote } : {}), observed_at: at }],
    confidence: record.confidence ?? 'medium',
    review: { state: 'reviewed', reviewed_by: 'auto', reviewed_at: at, auto_review: decisionDetails(record, change, 'retire') },
    tags: [...new Set([...(record.tags ?? []), 'trusted-retired'])].slice(0, 20),
    created_by: 'agent',
    created_at: at,
  };
}

// The sections of `doc` as they stand now, by stamp-free heading.
async function currentSections(root, doc, entries) {
  let text;
  try {
    text = await readProjectFile(root, doc);
  } catch (error) {
    // A doc that cannot be read now has no section to compare against.
    if (error.code === 'ENOENT') return new Map();
    throw error;
  }
  const parsed = parseMarkdownDoc(text);
  const byIdentity = new Map();
  const analysis = analyzeTrustedSections(parsed, entries);
  // Each section's entities ride along too: a carried value naming an entity a row changed is demoted.
  byIdentity.entities = new Map();
  // And each section's line range, for records that cite it without a trusted mark (Phase 41.1c).
  byIdentity.ranges = new Map();
  for (const info of analysis.sections) {
    if (byIdentity.has(info.identity)) continue;
    byIdentity.set(info.identity, info);
    byIdentity.entities.set(info.identity, sectionEntities(trustedSectionLines(parsed, analysis.owner, info)));
    const owned = parsed.sections.filter((section) => analysis.owner.get(section) === info);
    if (owned.length > 0) byIdentity.ranges.set(info.identity, { start: Math.min(...owned.map((section) => section.start)), end: Math.max(...owned.map((section) => section.end)) });
  }
  // The doc's applied change rows ride along: a carried value is demoted by them.
  byIdentity.rows = appliedChangeRows(parsed.lines);
  return byIdentity;
}

// Retires or rejects, per re-read doc in `docs`, every current record whose
// `trusted` stamp is no longer the one its section carries. `trustedSections`
// is the policy's normalized doc_import.trusted_sections. With `dryRun` it
// only reports. Returns
//   { ok, trusted_retired: [{ doc, heading, from, to, retired: [ids], rejected: [ids], kept?: [ids] }] }
// `kept` are records a person reviewed (an amend, an accept): a new stamp does
// not retire those, the report names them so the person can compare.
// or { ok: false, diagnostics }.
export async function retireRestampedTrusted(root, docs, { trustedSections, now = new Date(), dryRun = false } = {}) {
  if (docs.length === 0 || trustedSections.length === 0) return { ok: true, trusted_retired: [] };
  const corpus = await readMemoryCorpus(root);
  if (corpus.diagnostics.length > 0) return { ok: false, diagnostics: corpus.diagnostics };

  const groups = new Map();
  for (const doc of docs) {
    const entries = trustedEntriesFor(doc, trustedSections);
    if (entries.length === 0) continue;
    const sections = await currentSections(root, doc, entries);
    for (const record of corpus.records) {
      if (!record.trusted || record.trusted.doc !== doc || !isCurrent(record)) continue;
      const latest = sections.get(headingIdentity(record.trusted.heading, entries));
      if (!latest || (latest.stamp === record.trusted.stamp && latest.verified_at === record.trusted.verified_at)) continue;
      const change = { doc, heading: latest.heading, from: record.trusted.stamp, to: latest.stamp, verified_at: latest.verified_at };
      const key = JSON.stringify([doc, latest.heading, change.from, change.to]);
      if (!groups.has(key)) groups.set(key, { change, retire: [], reject: [], kept: [] });
      const group = groups.get(key);
      if (record.status === 'accepted' && record.review?.reviewed_by === 'human') group.kept.push(record.id);
      else if (record.status === 'accepted') group.retire.push({ record });
      else group.reject.push({ record });
    }
  }

  const report = [];
  const retire = [];
  const reject = [];
  for (const { change, retire: accepted, reject: candidates, kept } of groups.values()) {
    report.push({ doc: change.doc, heading: change.heading, from: change.from, to: change.to, retired: accepted.map(({ record }) => record.id), rejected: candidates.map(({ record }) => record.id), ...(kept.length > 0 ? { kept } : {}) });
    retire.push(...accepted.map(({ record }) => ({ id: record.id, tombstone: restampTombstone(record, change, now) })));
    reject.push(...candidates.map(({ record }) => ({ id: record.id, details: { auto_review: decisionDetails(record, change, 'reject') } })));
  }
  if (dryRun || (retire.length === 0 && reject.length === 0)) return { ok: true, trusted_retired: report };

  const written = await retireRecordGroup(projectReviewQueue(root), { retire, reject }, { now });
  if (!written.ok) return written;
  // What a concurrent run already took care of is not reported as ours.
  const done = new Set([...written.retired, ...written.rejected]);
  return {
    ok: true,
    trusted_retired: report
      .map((item) => ({ ...item, retired: item.retired.filter((id) => done.has(id)), rejected: item.rejected.filter((id) => done.has(id)) }))
      .filter((item) => item.retired.length + item.rejected.length + (item.kept?.length ?? 0) > 0),
  };
}

// Demotes, per re-read doc in `docs`, every current record whose trusted
// section (same heading, same stamp) is now stale. Run after
// retireRestampedTrusted, so a re-stamped section's old records are already
// gone. Returns
//   { ok, trusted_demoted: [{ doc, heading, stamp, newest_applied, facts: [ids] }] }
// or { ok: false, diagnostics }. With `dryRun` it only reports.
export async function demoteStaleTrusted(root, docs, { trustedSections, dryRun = false } = {}) {
  if (docs.length === 0 || trustedSections.length === 0) return { ok: true, trusted_demoted: [] };
  const corpus = await readMemoryCorpus(root);
  if (corpus.diagnostics.length > 0) return { ok: false, diagnostics: corpus.diagnostics };

  const groups = new Map();
  for (const doc of docs) {
    const entries = trustedEntriesFor(doc, trustedSections);
    if (entries.length === 0) continue;
    const sections = await currentSections(root, doc, entries);
    for (const record of corpus.records) {
      // A change-row record is in a stale section because of its own row: not demoted.
      if (!record.trusted || record.trusted.row_day !== undefined || record.trusted.doc !== doc || !isCurrent(record)) continue;
      const latest = sections.get(headingIdentity(record.trusted.heading, entries));
      if (!latest || latest.state !== 'stale' || latest.stamp !== record.trusted.stamp || latest.verified_at !== record.trusted.verified_at) continue;
      // A carried value stays current until a later row touches it (Phase 41.1b).
      if (record.trusted.carried && touchingDays((sections.rows ?? []).filter((row) => row.day > latest.day), record, sections.entities?.get(latest.identity)).length === 0) continue;
      const key = JSON.stringify([doc, latest.heading, latest.stamp]);
      if (!groups.has(key)) groups.set(key, { doc, heading: latest.heading, stamp: latest.stamp, newest_applied: latest.newest_applied, as_of: latest.day, facts: [] });
      groups.get(key).facts.push(record.id);
    }
  }

  // Records accepted before the section was trusted (or read by another importer) cite its lines
  // but carry no `trusted` mark and no date, so the pass above never saw them, and a value a later
  // row changed was still served as current. They get the carry-forward test: touched by a later
  // applied row → dated by the stamp; untouched → left as they are (Phase 41.1c).
  for (const doc of docs) {
    const entries = trustedEntriesFor(doc, trustedSections);
    if (entries.length === 0) continue;
    const sections = await currentSections(root, doc, entries);
    for (const [identity, latest] of sections) {
      const range = sections.ranges?.get(identity);
      if (!range || latest.state !== 'stale') continue;
      const later = (sections.rows ?? []).filter((row) => row.day > latest.day);
      for (const record of corpus.records) {
        if (record.trusted || !isCurrent(record) || storedDate(record) !== '' || !citesLines(record, doc, range)) continue;
        if (touchingDays(later, record, sections.entities?.get(identity)).length === 0) continue;
        const key = JSON.stringify([doc, latest.heading, latest.stamp]);
        if (!groups.has(key)) groups.set(key, { doc, heading: latest.heading, stamp: latest.stamp, newest_applied: latest.newest_applied, as_of: latest.day, facts: [] });
        groups.get(key).facts.push(record.id);
        (groups.get(key).untrusted ??= new Set()).add(record.id);
      }
    }
  }

  const report = [...groups.values()];
  if (dryRun || report.length === 0) return { ok: true, trusted_demoted: report.map(({ as_of: _day, untrusted: _set, ...item }) => item) };
  const written = await demoteTrustedRecords(projectReviewQueue(root), report.flatMap((group) => group.facts.map((id) => ({ id, stamp: group.untrusted?.has(id) ? null : group.stamp, as_of: group.as_of }))));
  if (!written.ok) return written;
  const done = new Set(written.applied);
  return {
    ok: true,
    trusted_demoted: report
      .map(({ as_of: _day, untrusted: _set, ...item }) => ({ ...item, facts: item.facts.filter((id) => done.has(id)) }))
      .filter((item) => item.facts.length > 0),
  };
}
