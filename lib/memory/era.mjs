// Era markers: WHEN a fact was true.
//
// A document states two kinds of thing about one setting. "The timeout is 30
// seconds" is a claim about now. "| 2026-09-19 | DEPLOYED | the timeout went
// 15 -> 30 |" is a claim about one day, and so is "written 2026-09-16: at the
// 0.02 ticket ...". Memory stored both the same way, as present-tense facts,
// and then served the older one as the current value: on the pilot a ticket
// size lifted out of a dated analysis section was answered as live while the
// live value was fifteen times larger (Phase 33 finding d).
//
// So a fact taken from a dated change-log row, a dated section heading, or a
// "written <date>" block carries that day as its `as_of`, and from there:
//
//   - every read path prints "as of <date>" before the statement, so an agent
//     never mistakes an era fact for the present state (projections.mjs);
//   - an era fact does not outrank a current fact about the same thing when
//     the reader asked what is true now (projections.mjs
//     preferCurrentAnswers);
//   - two statements about DIFFERENT eras never contradict each other, so
//     neither the dispute detector nor reconciliation files one against the
//     other (projections.mjs, reconcile.mjs). Two dated reads of one wallet,
//     taken two days apart, were 4 of the pilot's 9 false disputes.
//
// The vocabulary is deliberately retrospective. "verified", "current", "live
// since" and a bare "since <date>" are CURRENCY markers: a live-config section
// that says it was verified this morning is the present state, and reading its
// facts as era facts would push a project's own live values below undated
// ones. A "since" statement is only outdated RELATIVE to a newer statement
// about the same thing; that judgement is made on the ranked pool, never here
// (since-currency.mjs).
//
// A commit message is history too: "Cohort LIVE 2026-09-23: the first pooled
// book (24 wallets ...)" was true about the day of the commit, and the pilot
// served it as the present roster. A record whose only evidence is a commit is
// an era fact on its commit day (recordEra).
//
// Records written before this phase carry no `as_of`. Nothing about them
// changes on disk; where a record's own subject or quoted row names its day,
// the read paths and reconciliation use that (recordEra), so a store imported
// earlier gets the protection without waiting for a re-import.

// A day, as `as_of` stores it. Not a timestamp: an era is a day, and the hour
// a document happens to print says nothing more about which fact is current.
const AS_OF = /^\d{4}-\d{2}-\d{2}$/;

// A date the text presents as when something was true.
const ERA_MARKER = /\b(?:as of|written|recorded|logged|measured|re-measured|read|reading|dated|sampled|captured|observed|diagnosed|snapshot|snapshotted|taken)\b[^.\n]{0,40}?(\d{4}-\d{2}-\d{2})/i;

// A change-log row, an era-table row, or a dated heading names its day first:
// "| **2026-09-23** | APPLIED | ...", "- 2026-09-19: the window was widened",
// "### 2026-09-15 qualification read". The list, table, emphasis, and heading
// markers are part of the row, not part of the date.
const DATED_ROW = /^[\s#|>*_-]*(?:\*\*)?\s*(\d{4}-\d{2}-\d{2})/;

const HEADING = /^\s{0,3}#{1,6}\s/;

export const ERA_LIMITS = Object.freeze({
  // Lines walked up from a citation looking for the heading of its section.
  sectionScan: 60,
  // Lines after a heading that may carry the section's "written <date>" note.
  headerLines: 3,
});

// A reviewer said this fact is not about one day (`amend --as-of none`).
export const UNDATED_TAG = 'undated';

export function isAsOfDate(value) {
  return typeof value === 'string' && AS_OF.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}

// The stored era of a record, or '' when it has none.
export function storedAsOf(record) {
  return isAsOfDate(record?.as_of) ? record.as_of : '';
}

// The day a line OPENS with (a change-log row, a dated list item or heading),
// or ''. Narrower than eraDateInText: no "as of" marker anywhere in the line.
export function datedRowDate(text) {
  return DATED_ROW.exec(String(text ?? ''))?.[1] ?? '';
}

// The day one line presents as an era, or ''.
export function eraDateInText(text) {
  const line = String(text ?? '');
  const row = DATED_ROW.exec(line);
  if (row) return row[1];
  const marker = ERA_MARKER.exec(line);
  return marker ? marker[1] : '';
}

// The era a section states for everything under its heading: a date in the
// heading itself, or a "written <date>" note in the lines right below it.
function sectionEraDate(lines, start) {
  const limit = Math.max(1, start - ERA_LIMITS.sectionScan);
  for (let at = Math.min(start, lines.length); at >= limit; at -= 1) {
    if (!HEADING.test(lines[at - 1] ?? '')) continue;
    for (let offset = 0; offset <= ERA_LIMITS.headerLines && at + offset <= lines.length; offset += 1) {
      const date = eraDateInText(lines[at + offset - 1]);
      if (date !== '') return date;
    }
    return '';
  }
  return '';
}

// The era of a fact drawn from `lines` between `start` and `end` (1-based, the
// lines it cites): the newest era date those lines and their section state.
// '' when nothing dates them, which is what an undated live-config line looks
// like.
export function docEraDate(lines, { start, end } = {}) {
  if (!Array.isArray(lines) || !Number.isInteger(start)) return '';
  const last = Math.min(Number.isInteger(end) && end >= start ? end : start, lines.length);
  let newest = '';
  for (let at = Math.max(1, start); at <= last; at += 1) {
    const date = eraDateInText(lines[at - 1]);
    if (date > newest) newest = date;
  }
  const section = sectionEraDate(lines, start);
  return section > newest ? section : newest;
}

// The era of every citation a record has in one document.
export function citedEraDate(lines, ranges = []) {
  let newest = '';
  for (const range of ranges) {
    const date = docEraDate(lines, range);
    if (date > newest) newest = date;
  }
  return newest;
}

function isDay(value) {
  return typeof value === 'string' && isAsOfDate(value.slice(0, 10));
}

// True when the record cites evidence and every entry is a commit: what the
// git importer writes. A commit beside a file, a test, or a conversation is a
// record about something else that happens to name a commit.
export function isCommitOnly(record) {
  const evidence = Array.isArray(record?.evidence) ? record.evidence : [];
  return evidence.length > 0 && evidence.every((entry) => entry?.kind === 'commit');
}

// The day of a commit-only record, or ''. The git importer stores it as
// `as_of`; a record imported before that reads it from the evidence's
// `observed_at`, which is the day of the IMPORT, so it can be later than the
// commit but never earlier. The earliest such day is used, then the record's
// own `valid_from` and `created_at`.
export function commitDay(record) {
  if (!isCommitOnly(record)) return '';
  const observed = record.evidence.map((entry) => entry.observed_at).filter(isDay).map((value) => value.slice(0, 10)).sort();
  if (observed.length > 0) return observed[0];
  const own = [record.valid_from, record.created_at].find(isDay);
  return own === undefined ? '' : own.slice(0, 10);
}

// The era of a record without reading its document: the stored `as_of` first,
// then the commit day of a commit-only record, then the day its own subject
// names ("... the qualification read 2026-09-15", "written 2026-09-16"), then
// a quoted row that opens with a date. The statement is deliberately not searched: "as of now the limit is 6
// (raised 2026-09-19)" is a claim about today that mentions a day, and reading
// it as an era fact would demote the project's own current value.
export function recordEra(record) {
  if ((record?.tags ?? []).includes(UNDATED_TAG)) return '';
  // A change row after a stale trusted stamp (trusted.row_day, Phase 41) is the
  // newest word on its setting: its dated quote is where it was read, not an era.
  if (record?.trusted?.row_day) return '';
  // A value carried forward (Phase 41.1b) is current: a date in its quote is not an era.
  if (record?.trusted?.carried) return '';
  const stored = storedAsOf(record);
  if (stored !== '') return stored;
  const commit = commitDay(record);
  if (commit !== '') return commit;
  const subject = eraDateInText(String(record?.subject ?? ''));
  if (subject !== '') return subject;
  let newest = '';
  for (const entry of record?.evidence ?? []) {
    const row = DATED_ROW.exec(String(entry?.quote ?? ''));
    if (row && row[1] > newest) newest = row[1];
  }
  return newest;
}

// A day written anywhere in a statement or a quote. ERA_MARKER needs a date
// after its marker word, so this one test also covers every marked read
// ("read 2026-01-05", "measured 2026-01-05").
const ANY_DAY = /\d{4}-\d{2}-\d{2}/;

// Does the record present itself as a dated read: its statement or a quote
// names a day, though nothing stored (`as_of`, a dated subject or row) says
// which day it is about? Two dated reads of one metric are two true facts, not
// a dispute (dispute-gate.mjs), whether or not the importer stored their day.
export function isDatedRead(record) {
  const texts = [record?.statement, ...(record?.evidence ?? []).map((entry) => entry?.quote)];
  return texts.some((text) => typeof text === 'string' && ANY_DAY.test(text));
}

export function isEraFact(record) {
  return recordEra(record) !== '';
}
