// `mnema migrate`: brings a store made before Phases 34-36 up to date.
//
// Three repairs, all metadata only. Ids, statements, status, review, evidence,
// and every other field are never touched:
//
//   subjects  (opt-in: only with --only subjects) a doc fact imported before Phase 34.9 has the subject
//             `<heading>: <lead>`. When the prefix is the heading the cited
//             line sits under NOW (or the record's own `section`), the subject
//             becomes the statement's lead, as the importer writes it today,
//             and `section` gets the heading path if it has none.
//   as_of     a doc fact whose cited lines are dated (a dated row, a dated
//             heading, a "written <date>" note) gets that day; a commit-only
//             record gets its commit's author day from git.
//   links     a supersession link written on one side only gets the missing
//             back-link, when both records agree on their status. Links are
//             never deleted; a pair that cannot be completed safely is
//             reported with both ids.
//
// A dry run (the default) reads and reports; it takes no lock and writes
// nothing. `apply` runs under the memory lock: it plans from the files as they
// are inside the lock, validates the result, refuses (with no change) when the
// result has a diagnostic the store did not already have, copies events.jsonl
// and inbox.jsonl to `<cache>/migrate-backup-<timestamp>/`, rewrites both in
// ONE journaled operation (journal.mjs), and appends a summary to
// `<cache>/recovery.jsonl`. Records with nothing to change keep their exact
// line. A second run finds nothing and writes nothing.
import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { writeFileDurably } from './atomic-file.mjs';
import { docEraDate, isAsOfDate, isCommitOnly } from './era.mjs';
import { locateQuote, parseFileRef, readRootFile } from './evidence-verify.mjs';
import { factSubject } from './importers/doc-rules.mjs';
import { parseMarkdownDoc, sectionLabel } from './importers/doc-parse.mjs';
import { commitJournaled } from './journal.mjs';
import { parseJsonl, replaceJsonlLines, withoutPartialTail } from './jsonl.mjs';
import { foldSupersession, memoryPaths, readArchivedIds } from './store.mjs';
import { validateMemoryRecord, validateMemoryRecords } from './validate.mjs';
import { logRecovery, projectWriteTarget, withMemoryLock } from './write-layer.mjs';
import { cliName } from './layout.mjs';

const execFile = promisify(execFileCallback);

export const MIGRATE_STEPS = Object.freeze(['subjects', 'as_of', 'links']);
// `subjects` is opt-in: on a real store, rewriting heading-prefixed subjects
// lowered a retrieval benchmark (the heading words help search), while as_of
// and links alone gave the best result. Name it with --only to run it.
export const DEFAULT_MIGRATE_STEPS = Object.freeze(['as_of', 'links']);
export const MIGRATE_LIMITS = Object.freeze({
  // Examples printed per step.
  examples: 10,
  // Shas per `git log` call.
  gitBatch: 200,
  gitTimeoutMs: 20_000,
});
export const BACKUP_PREFIX = 'migrate-backup-';

const DOC_ID_PREFIX = 'mem_import_doc_';
const SHA = /^[0-9a-f]{7,64}$/i;

export const SKIP_REASONS = Object.freeze({
  doc_missing: 'the cited document is gone',
  line_missing: 'the cited line is past the end of the document',
  heading_differs: 'the subject prefix is not the heading the cited line sits under now',
  no_heading: 'the cited line sits under no heading',
  not_cited: 'no usable line citation',
  no_date: 'the cited lines carry no date',
  stale_citation: 'the quote is no longer near the cited lines',
  live_fact: 'a current live-state fact is deliberately undated',
  invalid_date: 'the cited date is not a real day',
  no_commit_sha: 'no commit id on the record',
  unknown_commit: 'git does not know the commit',
  no_git: 'git could not be run in the project',
});

function failure(message, diagnostics = []) {
  const error = new Error(message);
  error.diagnostics = diagnostics;
  return error;
}

// ---------------------------------------------------------------------------
// Options

export function parseOnly(value) {
  if (value === undefined || value === null) return [...DEFAULT_MIGRATE_STEPS];
  const wanted = String(value).split(',').map((item) => item.trim()).filter(Boolean);
  const unknown = wanted.filter((item) => !MIGRATE_STEPS.includes(item));
  if (wanted.length === 0 || unknown.length > 0) {
    throw failure(`--only takes ${MIGRATE_STEPS.join(', ')} (comma-separated)${unknown.length > 0 ? `; unknown: ${unknown.join(', ')}` : ''}`);
  }
  return MIGRATE_STEPS.filter((step) => wanted.includes(step));
}

// ---------------------------------------------------------------------------
// Working copy of the store

async function readTextOrNull(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function loadStore(root) {
  const paths = memoryPaths(root);
  const ledgerText = await readTextOrNull(paths.events);
  if (ledgerText === null) throw failure(`the memory ledger does not exist; run ${cliName()} init first`);
  const inboxText = (await readTextOrNull(paths.inbox)) ?? '';
  const ledger = parseJsonl(withoutPartialTail(ledgerText), { source: 'events.jsonl' });
  const inbox = parseJsonl(withoutPartialTail(inboxText), { source: 'inbox.jsonl' });
  const diagnostics = [...ledger.diagnostics, ...inbox.diagnostics];
  if (diagnostics.length > 0) throw failure(`the ledger or inbox does not parse; run ${cliName()} validate and fix it first`, diagnostics);
  return { paths, ledgerText: withoutPartialTail(ledgerText), inboxText: withoutPartialTail(inboxText), ledger: foldSupersession(ledger.records), inbox: inbox.records };
}

// Records are copied on first change, so the originals stay for comparison.
class WorkingStore {
  constructor(store) {
    this.records = { ledger: store.ledger.map((record) => record), inbox: store.inbox.map((record) => record) };
    this.original = { ledger: store.ledger, inbox: store.inbox };
    this.changed = { ledger: new Set(), inbox: new Set() };
  }

  *each() {
    for (const kind of ['ledger', 'inbox']) {
      for (const [index, record] of this.records[kind].entries()) yield { kind, index, record };
    }
  }

  patch(kind, index, fields) {
    this.records[kind][index] = { ...this.records[kind][index], ...fields };
    this.changed[kind].add(index);
  }

  changesFor(kind) {
    return new Map([...this.changed[kind]].map((index) => [this.records[kind][index].id, this.records[kind][index]]));
  }
}

function newStepReport() {
  return { changes: 0, examples: [], skipped: {} };
}

function note(report, example) {
  report.changes += 1;
  if (report.examples.length < MIGRATE_LIMITS.examples) report.examples.push(example);
}

function skip(report, reason) {
  report.skipped[reason] = (report.skipped[reason] ?? 0) + 1;
}

// ---------------------------------------------------------------------------
// Documents

// Parsed documents by path; null when missing or unreadable.
function createDocCache(root) {
  const cache = new Map();
  return async (path) => {
    if (!cache.has(path)) {
      const file = await readRootFile(root, path);
      cache.set(path, file.text === undefined ? null : parseMarkdownDoc(file.text));
    }
    return cache.get(path);
  };
}

// The first file citation of a record: { path, start, end, quote }, or null.
function firstFileCitation(record) {
  for (const entry of Array.isArray(record.evidence) ? record.evidence : []) {
    if (entry?.kind !== 'file') continue;
    const ref = parseFileRef(entry.ref);
    if (ref) return { path: ref.path, start: ref.start, end: ref.end, quote: entry.quote ?? '' };
  }
  return null;
}

// What the doc importer wrote before Phase 34.9: the heading lowercased with
// markup characters dropped and whitespace collapsed.
function headingKey(text) {
  return String(text ?? '').toLowerCase().replace(/[`*_[\]()"']/g, '').replace(/\s+/g, ' ').trim();
}

// The innermost heading title of a stored `section` label.
function titleOfLabel(label) {
  return String(label).split(' > ').at(-1);
}

// The section that holds a 1-based line: the last one that starts at or before it.
function sectionAt(parsed, line) {
  let found = null;
  for (const section of parsed.sections) {
    if (section.start > line) break;
    found = section;
  }
  return found;
}

// ---------------------------------------------------------------------------
// Step: subjects

async function migrateSubjects(work, report, docOf) {
  for (const { kind, index, record } of [...work.each()]) {
    if (typeof record.id !== 'string' || !record.id.startsWith(DOC_ID_PREFIX)) continue;
    if (typeof record.subject !== 'string' || !record.subject.includes(': ')) continue;

    let title = typeof record.section === 'string' && record.section !== '' ? titleOfLabel(record.section) : null;
    let label = record.section;
    if (title === null) {
      const citation = firstFileCitation(record);
      if (!citation || citation.start === null) {
        skip(report, 'not_cited');
        continue;
      }
      const parsed = await docOf(citation.path);
      if (!parsed) {
        skip(report, 'doc_missing');
        continue;
      }
      if (citation.start > parsed.lines.length) {
        skip(report, 'line_missing');
        continue;
      }
      const section = sectionAt(parsed, citation.start);
      if (!section || section.level === 0) {
        skip(report, 'no_heading');
        continue;
      }
      title = section.title;
      label = sectionLabel(section.path);
    }

    const key = headingKey(title);
    if (key === '' || !headingKey(record.subject).startsWith(`${key}: `)) {
      skip(report, 'heading_differs');
      continue;
    }

    const fields = {};
    const subject = factSubject(record.statement);
    if (subject !== record.subject) fields.subject = subject;
    if (typeof record.section !== 'string' || record.section === '') fields.section = label;
    if (Object.keys(fields).length === 0) continue;
    work.patch(kind, index, fields);
    note(report, `${record.id}: "${record.subject}" -> "${fields.subject ?? record.subject}"${fields.section ? ` [section: ${fields.section}]` : ''}`);
  }
}

// ---------------------------------------------------------------------------
// Step: as_of

// Author days for commit ids, with `git log --no-walk` in batches. One id git
// does not know fails its whole call, so a failing batch is halved until the
// unknown id stands alone. Returns Map(sha -> day); an absent sha is unknown.
async function commitDays(root, shas) {
  const days = new Map();
  let gitMissing = false;

  const lookup = async (batch) => {
    if (batch.length === 0 || gitMissing) return;
    try {
      const { stdout } = await execFile('git', ['log', '--no-walk', '--format=%H %ad', '--date=short', ...batch, '--'], { cwd: root, timeout: MIGRATE_LIMITS.gitTimeoutMs, maxBuffer: 16 * 1024 * 1024 });
      for (const line of stdout.split(/\r?\n/)) {
        const [full, day] = line.trim().split(' ');
        if (!full || !isAsOfDate(day)) continue;
        for (const sha of batch) if (full.toLowerCase().startsWith(sha.toLowerCase())) days.set(sha, day);
      }
    } catch (error) {
      if (error.code === 'ENOENT') {
        gitMissing = true;
        return;
      }
      if (batch.length === 1) return;
      const half = Math.ceil(batch.length / 2);
      await lookup(batch.slice(0, half));
      await lookup(batch.slice(half));
    }
  };

  const unique = [...new Set(shas)];
  for (let at = 0; at < unique.length; at += MIGRATE_LIMITS.gitBatch) await lookup(unique.slice(at, at + MIGRATE_LIMITS.gitBatch));
  return { days, gitMissing };
}

function commitShaOf(record) {
  const ref = record.evidence.find((entry) => entry?.kind === 'commit')?.ref;
  const fromRef = typeof ref === 'string' ? ref.split(':')[0] : '';
  if (SHA.test(fromRef)) return fromRef;
  const fromSubject = /^commit ([0-9a-f]{7,64})$/i.exec(String(record.subject ?? ''));
  return fromSubject ? fromSubject[1] : '';
}

async function migrateAsOf(root, work, report, docOf) {
  const commits = [];
  for (const { kind, index, record } of [...work.each()]) {
    if (Object.hasOwn(record, 'as_of')) continue;

    if (isCommitOnly(record)) {
      const sha = commitShaOf(record);
      if (sha === '') skip(report, 'no_commit_sha');
      else commits.push({ kind, index, sha });
      continue;
    }

    if (typeof record.id !== 'string' || !record.id.startsWith(DOC_ID_PREFIX)) continue;
    // A current live-state fact is undated on purpose (trusted-sections.mjs).
    if (record.trusted || (record.tags ?? []).includes('live')) {
      skip(report, 'live_fact');
      continue;
    }
    const citation = firstFileCitation(record);
    if (!citation || citation.start === null) {
      skip(report, 'not_cited');
      continue;
    }
    const parsed = await docOf(citation.path);
    if (!parsed) {
      skip(report, 'doc_missing');
      continue;
    }
    if (citation.start > parsed.lines.length) {
      skip(report, 'line_missing');
      continue;
    }
    // The cited lines must still be where the record says, or a date read
    // from them would describe other text.
    if (locateQuote(parsed.lines, citation.quote, citation.start, citation.end) !== 'near') {
      skip(report, 'stale_citation');
      continue;
    }
    const day = docEraDate(parsed.lines, { start: citation.start, end: citation.end });
    if (day === '') {
      skip(report, 'no_date');
      continue;
    }
    if (!isAsOfDate(day)) {
      skip(report, 'invalid_date');
      continue;
    }
    work.patch(kind, index, { as_of: day });
    note(report, `${record.id}: as_of ${day} (from ${citation.path}:${citation.start})`);
  }

  if (commits.length === 0) return;
  const { days, gitMissing } = await commitDays(root, commits.map((item) => item.sha));
  for (const { kind, index, sha } of commits) {
    const day = days.get(sha);
    if (!day) {
      skip(report, gitMissing ? 'no_git' : 'unknown_commit');
      continue;
    }
    const record = work.records[kind][index];
    work.patch(kind, index, { as_of: day });
    note(report, `${record.id}: as_of ${day} (commit ${sha.slice(0, 12)})`);
  }
}

// ---------------------------------------------------------------------------
// Step: links

// A back-link can be added when the older record is already `superseded` (the
// ledger refuses a superseded_by link on any other status, validate.mjs) and
// the newer one is live or itself superseded.
function linkProblem(newer, older) {
  if (!newer) return 'the newer record is not in the ledger';
  if (!older) return 'the older record is not in the ledger';
  if (newer.id === older.id) return 'a record cannot supersede itself';
  if (older.status !== 'superseded') return `the older record is ${older.status}, but a superseded_by link needs superseded status`;
  if (!['accepted', 'superseded'].includes(newer.status)) return `the newer record is ${newer.status}, not accepted or superseded`;
  return null;
}

function migrateLinks(work, report) {
  const byId = new Map(work.records.ledger.map((record, index) => [record.id, { record, index }]));
  const pairs = new Map();
  for (const record of work.records.ledger) {
    for (const olderId of Array.isArray(record.supersedes) ? record.supersedes : []) pairs.set(`${record.id}\u0000${olderId}`, [record.id, olderId]);
    for (const newerId of Array.isArray(record.superseded_by) ? record.superseded_by : []) pairs.set(`${newerId}\u0000${record.id}`, [newerId, record.id]);
  }

  report.needs_human = [];
  for (const [newerId, olderId] of pairs.values()) {
    const newer = byId.get(newerId);
    const older = byId.get(olderId);
    const forward = newer?.record.supersedes?.includes(olderId) ?? false;
    const back = older?.record.superseded_by?.includes(newerId) ?? false;
    if (forward && back) continue;

    const problem = linkProblem(newer?.record, older?.record);
    if (problem) {
      report.needs_human.push({ newer: newerId, older: olderId, reason: problem });
      continue;
    }
    if (!back) {
      work.patch('ledger', older.index, { superseded_by: [...older.record.superseded_by, newerId] });
      note(report, `${olderId}.superseded_by += ${newerId}`);
    } else {
      work.patch('ledger', newer.index, { supersedes: [...newer.record.supersedes, olderId] });
      note(report, `${newerId}.supersedes += ${olderId}`);
    }
    // The patch replaced the record object: later pairs read the new one.
    byId.set(olderId, { record: work.records.ledger[older.index], index: older.index });
    byId.set(newerId, { record: work.records.ledger[newer.index], index: newer.index });
  }
}

// ---------------------------------------------------------------------------
// Validation

function diagnosticsOf(ledger, inbox, { archivedIds = null } = {}) {
  return [
    ...validateMemoryRecords(ledger, { path: 'events', archivedIds }),
    ...inbox.flatMap((record, index) => validateMemoryRecord(record, { path: `inbox[${index}]` })),
  ];
}

const diagnosticKey = (item) => `${item.code}\u0000${item.path}\u0000${item.message}`;

// Diagnostics the migrated store has and the store did not. A store that was
// already invalid for other reasons can still be migrated; one that the
// migration would make worse cannot.
function newIssues(store, work, { archivedIds = null } = {}) {
  const known = new Set(diagnosticsOf(store.ledger, store.inbox, { archivedIds }).map(diagnosticKey));
  return diagnosticsOf(work.records.ledger, work.records.inbox, { archivedIds }).filter((item) => !known.has(diagnosticKey(item)));
}

// ---------------------------------------------------------------------------
// Plan and apply

async function planMigration(root, steps) {
  const store = await loadStore(root);
  const archivedIds = await readArchivedIds(root);
  const work = new WorkingStore(store);
  const docOf = createDocCache(root);
  const reports = {};
  for (const step of steps) {
    reports[step] = newStepReport();
    if (step === 'subjects') await migrateSubjects(work, reports[step], docOf);
    else if (step === 'as_of') await migrateAsOf(root, work, reports[step], docOf);
    else migrateLinks(work, reports[step]);
  }
  const issues = newIssues(store, work, { archivedIds }).map((item) => `${item.code} ${item.path}: ${item.message}`);
  const total = Object.values(reports).reduce((sum, item) => sum + item.changes, 0);
  return { store, work, reports, total, issues };
}

function renderPlan(plan) {
  return {
    ledger: plan.work.changed.ledger.size > 0 ? replaceJsonlLines(plan.store.ledgerText, plan.work.changesFor('ledger')) : null,
    inbox: plan.work.changed.inbox.size > 0 ? replaceJsonlLines(plan.store.inboxText, plan.work.changesFor('inbox')) : null,
  };
}

function stamp(now) {
  return now.toISOString().replace(/[:.]/g, '-');
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

// Copies the two files migrate rewrites; returns the directory and the command
// that puts them back.
async function backUp(plan, now) {
  const { paths } = plan.store;
  const dir = join(paths.cache, `${BACKUP_PREFIX}${stamp(now)}`);
  await mkdir(dir, { recursive: true });
  const restore = [];
  for (const [source, name, text] of [[paths.events, 'events.jsonl', plan.store.ledgerText], [paths.inbox, 'inbox.jsonl', plan.store.inboxText]]) {
    // The bytes on disk, not the re-rendered text: a restore is byte for byte.
    const bytes = await readFile(source).catch((error) => {
      if (error.code === 'ENOENT' && text === '') return null;
      throw error;
    });
    if (bytes === null) continue;
    await writeFileDurably(join(dir, name), bytes);
    restore.push(`cp ${shellQuote(join(dir, name))} ${shellQuote(source)}`);
  }
  return { dir, rollback: restore.join(' && ') };
}

function summarize(plan, steps, extra) {
  const out = {};
  for (const step of steps) out[step] = { ...plan.reports[step], ...(extra ? { changed: plan.reports[step].changes } : {}) };
  return out;
}

// Plans a migration and, with `apply`, performs it. Returns
// { applied, total, steps, validation: { new_issues }, aborted?, backup?, rollback? }.
// Throws an error carrying `diagnostics` when the store cannot be read.
export async function migrateMemory(root, { apply = false, only, now = new Date() } = {}) {
  const steps = parseOnly(only);

  if (!apply) {
    const plan = await planMigration(root, steps);
    const summary = summarize(plan, steps);
    // The opt-in step is counted on its own copy of the store so the owner sees
    // what naming it would do; its count stays out of `total` and nothing is written.
    if (!steps.includes('subjects')) {
      const optIn = await planMigration(root, ['subjects']);
      summary.subjects = { ...optIn.reports.subjects, not_run: true };
    }
    return { applied: false, dry_run: true, total: plan.total, steps: summary, validation: { new_issues: plan.issues } };
  }

  return withMemoryLock(root, async () => {
    // Planned again inside the lock: nothing read before it is trusted.
    const plan = await planMigration(root, steps);
    const base = { dry_run: false, total: plan.total, steps: summarize(plan, steps, true), validation: { new_issues: plan.issues } };
    if (plan.issues.length > 0) return { ...base, applied: false, aborted: 'validation' };
    if (plan.total === 0) return { ...base, applied: false };

    const contents = renderPlan(plan);
    const backup = await backUp(plan, now);
    const writes = [];
    if (contents.ledger !== null) writes.push({ path: plan.store.paths.events, contents: contents.ledger });
    if (contents.inbox !== null) writes.push({ path: plan.store.paths.inbox, contents: contents.inbox });
    await commitJournaled(projectWriteTarget(root).stateDir, 'migrate', writes);

    const counts = Object.fromEntries(steps.map((step) => [step, plan.reports[step].changes]));
    await logRecovery(projectWriteTarget(root).stateDir, { kind: 'migrate', action: 'applied', steps: counts, backup: backup.dir });
    return { ...base, applied: true, backup: backup.dir, rollback: backup.rollback };
  }, { purpose: 'migrate' });
}

// ---------------------------------------------------------------------------
// Text

function plural(count, word) {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

export function renderMigration(result) {
  const verb = result.dry_run ? 'would change' : 'changed';
  const lines = [`# Project Memory Migration${result.dry_run ? ' (dry run)' : ''}`, ''];
  for (const [step, report] of Object.entries(result.steps)) {
    if (report.not_run) {
      lines.push(`${step}: not run (opt-in: --only ${step} ...); would change ${report.changes}`);
      continue;
    }
    lines.push(`${step}: ${verb} ${report.changes}`);
    for (const example of report.examples) lines.push(`  - ${example}`);
    if (report.changes > report.examples.length) lines.push(`  - ... and ${report.changes - report.examples.length} more`);
    for (const [reason, count] of Object.entries(report.skipped)) lines.push(`  skipped ${count}: ${SKIP_REASONS[reason] ?? reason}`);
    if (report.needs_human?.length > 0) {
      lines.push(`  needs a human (${plural(report.needs_human.length, 'link')}, left as found):`);
      for (const item of report.needs_human.slice(0, MIGRATE_LIMITS.examples)) lines.push(`  - ${item.newer} supersedes ${item.older}: ${item.reason}`);
    }
  }
  lines.push('');
  if (result.aborted) {
    lines.push(`Aborted, nothing changed: the migrated store would not validate (${plural(result.validation.new_issues.length, 'new problem')}):`);
    for (const issue of result.validation.new_issues.slice(0, MIGRATE_LIMITS.examples)) lines.push(`  - ${issue}`);
  } else if (result.total === 0) {
    lines.push('Nothing to migrate.');
  } else if (result.dry_run) {
    if (result.validation.new_issues.length > 0) {
      lines.push(`Warning: --apply would abort, the result would not validate (${plural(result.validation.new_issues.length, 'new problem')}):`);
      for (const issue of result.validation.new_issues.slice(0, MIGRATE_LIMITS.examples)) lines.push(`  - ${issue}`);
    }
    lines.push('Dry run: nothing was written. Run again with --apply to migrate (events and inbox are backed up first).');
  } else {
    lines.push(`Migrated ${plural(result.total, 'change')} in one journaled operation.`);
    lines.push(`Backup: ${result.backup}`);
    lines.push(`Rollback: ${result.rollback}`);
    lines.push(`After a rollback, run ${cliName()} validate; after either, ${cliName()} index rebuild refreshes the search index.`);
  }
  return `${lines.join('\n')}\n`;
}
