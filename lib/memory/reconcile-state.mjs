// Reconciliation state: what the AI live-state pass has already decided, and
// which parts of the documents memory holds no accepted fact for.
//
// One JSON file, `.mnema/reconcile-state.json`:
//
//   {
//     "schema": "mnema.reconcile-state.v1",
//     "facts": {
//       "mem_import_doc_0e07": {
//         "doc": "docs/runbook.md",
//         "fingerprint": "sha256:<statement + the documents that were shown>",
//         "verdict": "current",
//         "at": "2026-09-23T10:00:00Z",
//         "model": "claude-cli:default"
//       }
//     },
//     "gaps": [
//       { "doc": "docs/runbook.md", "heading": "Current state", "topic": "worker roster",
//         "start": 40, "end": 41, "at": "..." }
//     ]
//   }
//
// Two jobs:
//
// - a fact confirmed as still current is confirmed AGAINST A FINGERPRINT of
//   the exact text that was shown. The next run re-checks it only when that
//   text changes, so a confirmed value costs one model call per document
//   revision rather than one per run;
// - a "current state" section of a document that no accepted fact cites is a
//   coverage gap. Memory answering "I have nothing on this" is the honest
//   answer and an agent cannot give it unless something says so, which is
//   what `gaps` carries into the boot and search notes (gapNote).
//
// The file holds paths, headings, line numbers, hashes, and verdict names
// only: no document text and no model output. A corrupt or missing file is
// treated as empty, which costs re-checks and never wrong answers.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWriteFile } from './atomic-file.mjs';
import { readDocCoverage } from './doc-coverage.mjs';
import { queryTerms, rankLexical, tokenize } from './lexical.mjs';
import { memoryPaths } from './store.mjs';

export const RECONCILE_STATE_FILENAME = 'reconcile-state.json';
export const RECONCILE_STATE_SCHEMA = 'mnema.reconcile-state.v1';
export const STATE_LIMITS = Object.freeze({
  facts: 5000,
  gaps: 200,
  // Gaps named in one note, and how much of a heading it prints.
  noteGaps: 2,
  headingChars: 80,
});

export function reconcileStatePath(root) {
  return join(memoryPaths(root).dir, RECONCILE_STATE_FILENAME);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validFact(entry) {
  return isPlainObject(entry)
    && typeof entry.doc === 'string'
    && typeof entry.fingerprint === 'string'
    && typeof entry.verdict === 'string'
    && typeof entry.at === 'string';
}

function validGap(entry) {
  return isPlainObject(entry)
    && typeof entry.doc === 'string'
    && typeof entry.heading === 'string'
    && Number.isInteger(entry.start)
    && Number.isInteger(entry.end);
}

// Returns { facts, gaps } (never throws for a missing or corrupt file).
export async function readReconcileState(root) {
  let text;
  try {
    text = await readFile(reconcileStatePath(root), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return { facts: {}, gaps: [] };
    throw error;
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed?.schema !== RECONCILE_STATE_SCHEMA || !isPlainObject(parsed.facts) || !Array.isArray(parsed.gaps)) {
      return { facts: {}, gaps: [], corrupt: true };
    }
    const facts = {};
    for (const [id, entry] of Object.entries(parsed.facts)) if (validFact(entry)) facts[id] = entry;
    return { facts, gaps: parsed.gaps.filter(validGap) };
  } catch {
    return { facts: {}, gaps: [], corrupt: true };
  }
}

export async function writeReconcileState(root, state) {
  const ids = Object.keys(state.facts).sort().slice(0, STATE_LIMITS.facts);
  const facts = Object.fromEntries(ids.map((id) => [id, state.facts[id]]));
  const gaps = [...state.gaps]
    .sort((left, right) => left.doc.localeCompare(right.doc) || left.start - right.start)
    .slice(0, STATE_LIMITS.gaps);
  await atomicWriteFile(reconcileStatePath(root), `${JSON.stringify({ schema: RECONCILE_STATE_SCHEMA, facts, gaps }, null, 2)}\n`, { fsync: false });
}

// What a verdict was reached about: the record's own statement and the exact
// document text it was judged against. Any edit to either re-opens the check.
export function checkFingerprint(record, shownText) {
  const input = `${record.id}\n${record.statement}\n${shownText}`;
  return `sha256:${createHash('sha256').update(input, 'utf8').digest('hex')}`;
}

// Has this fact already been judged against exactly this text?
export function alreadyChecked(state, record, fingerprint) {
  const entry = state.facts[record.id];
  return Boolean(entry && entry.fingerprint === fingerprint);
}

function shorten(text, limit) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > limit ? `${value.slice(0, limit - 3).trimEnd()}...` : value;
}

// How many of the question's own words a gap has to carry before it is worth
// a line of the answer. One shared word is a coincidence - "startup" in a
// question about the startup guard and in a demo's configuration heading -
// and a note that fires on coincidences is a note agents learn to skip.
const MIN_SHARED_TERMS = 2;

function gapText(gap) {
  return `${gap.topic ?? ''} ${gap.heading ?? ''} ${gap.doc ?? ''}`;
}

// Gaps that match the topic, best first: the Phase 28 lexical ranker over the
// headings and topics memory recorded, so the note costs one small JSON read
// and no document access at all, and then the shared-word floor.
export function rankGaps(gaps, topic, { limit = STATE_LIMITS.noteGaps } = {}) {
  if (typeof topic !== 'string' || topic.trim() === '' || gaps.length === 0) return [];
  const documents = gaps.map((gap, index) => ({
    id: `gap_${index}`,
    type: 'artifact',
    scope: 'project',
    subject: gap.topic ?? gap.heading,
    statement: `${gap.topic ?? ''} ${gap.heading} in ${gap.doc}`.trim(),
    tags: [],
    evidence: [],
    status: 'accepted',
  }));
  const wanted = new Set(queryTerms(topic).terms);
  return rankLexical(documents, topic)
    .map((match) => gaps[Number(match.record.id.slice(4))])
    .filter((gap) => new Set(tokenize(gapText(gap)).filter((word) => wanted.has(word))).size >= MIN_SHARED_TERMS)
    .slice(0, limit);
}

// The one-line note for boot and search: this topic matches a part of a
// document that no accepted fact comes from. Returns null when nothing
// matches, so a project with full coverage never sees it.
export function gapNote(state, topic, { compact = false } = {}) {
  const matched = rankGaps(state.gaps ?? [], topic);
  if (matched.length === 0) return null;
  if (compact) {
    const first = matched[0];
    const text = `Coverage gap: no accepted fact from \`${first.doc}\` "${shorten(first.topic ?? first.heading, 40)}"${matched.length > 1 ? ` (+${matched.length - 1} more)` : ''}; say memory has nothing rather than use an older record.`;
    return text.length > 200 ? `${text.slice(0, 199).trimEnd()}…` : text;
  }
  const named = matched.map((gap) => `\`${gap.doc}\` "${shorten(gap.topic ?? gap.heading, STATE_LIMITS.headingChars)}" (${shorten(gap.heading, STATE_LIMITS.headingChars)}, lines ${gap.start}-${gap.end})`).join(' and ');
  return `Coverage gap for this topic: memory holds no accepted fact from ${named}. If the question is about what is current there, say memory has nothing on it rather than answering from an older record.`;
}

// The note for one topic, read from the project's state file. Never throws:
// a project that has not run reconciliation has no gaps and no note.
export async function memoryGapNote(root, topic, options) {
  if (typeof topic !== 'string' || topic.trim() === '') return null;
  try {
    const note = gapNote(await readReconcileState(root), topic, options);
    // Once a project's documents left the loop, nothing closes their gaps any more.
    return note !== null && (await readDocCoverage(root)).retired_from_loop ? null : note;
  } catch {
    return null;
  }
}
