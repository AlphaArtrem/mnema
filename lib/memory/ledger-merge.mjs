// Three-way merge of the JSONL memory files, and the git merge driver built
// on it (`mnema merge-driver %O %A %B %P`, wired by the
// `.mnema/*.jsonl merge=mnema-ledger` attribute).
//
// Git's union driver keeps both versions of a line edited in place (amend,
// review supersede/retire, retention's archive rewrite), which leaves a
// duplicate id that blocks every later write. This merge works per record
// key instead: `id` for events, inbox and archive; the whole line for
// freshness.jsonl, whose rows have no stable key of their own.
//
// Rules per key (base B, ours O, theirs T):
//   in all three, unchanged           keep
//   changed on one side only          take that side
//   deleted on one side, unchanged    delete
//   deleted on both                   delete
//   deleted on one side, changed      keep the changed one (note)
//   added on one or both sides        keep; both added differently -> merge
//   changed on both sides differently merge (note): supersedes/superseded_by
//                                     unioned, status and review from the most
//                                     decided copy (superseded > retired >
//                                     rejected > accepted > candidate; always
//                                     superseded while a superseded_by link
//                                     remains), earliest valid_until, other
//                                     fields from the later copy
// Later copy: review.reviewed_at ?? updated_at ?? created_at; a tie keeps ours.
// Output order: base order for kept keys, then ours-only additions in ours
// order, then theirs-only additions in theirs order. A malformed line never
// throws: it is kept verbatim (from ours, then theirs, once each) at the end
// and reported as a conflict.
import { readFile, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';

// Key of a parsed record line: its id (a string), else the line itself.
export function idKey(record, line) {
  return typeof record?.id === 'string' ? record.id : line;
}

// Key that is the whole line (freshness.jsonl).
export function lineKey(_record, line) {
  return line;
}

// The key function for a file inside .mnema.
export function keyOfPath(pathname) {
  return basename(String(pathname ?? '')) === 'freshness.jsonl' ? lineKey : idKey;
}

// { entries: Map key -> line (first occurrence order), malformed: [lines],
// duplicates: [keys] } for one side.
function parseSide(text, keyOf) {
  const entries = new Map();
  const malformed = [];
  const duplicates = [];
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line.trim() === '') continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      malformed.push(line);
      continue;
    }
    const key = keyOf(record, line);
    if (entries.has(key)) {
      // A side that already holds a key twice: keep the later-dated copy.
      duplicates.push(key);
      entries.set(key, later(entries.get(key), line));
      continue;
    }
    entries.set(key, line);
  }
  return { entries, malformed, duplicates };
}

function stampOf(line) {
  try {
    const record = JSON.parse(line);
    const value = record?.review?.reviewed_at ?? record?.updated_at ?? record?.created_at;
    const time = Date.parse(value ?? '');
    return Number.isFinite(time) ? time : -Infinity;
  } catch (error) {
    if (error instanceof SyntaxError) return -Infinity;
    throw error;
  }
}

// The later-dated of two lines; a tie keeps the first (ours).
function later(first, second) {
  return stampOf(second) > stampOf(first) ? second : first;
}

// How decided a status is: a merge keeps the most decided of two copies.
const STATUS_RANK = Object.freeze({ candidate: 0, accepted: 1, rejected: 2, retired: 3, superseded: 4 });

function parseRecord(line) {
  try {
    const value = JSON.parse(line);
    return value !== null && typeof value === 'object' && !Array.isArray(value) && typeof value.id === 'string' ? value : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function union(left, right) {
  if (!Array.isArray(left) && !Array.isArray(right)) return undefined;
  return [...new Set([...(left ?? []), ...(right ?? [])])];
}

function earliest(left, right) {
  if (left == null) return right ?? null;
  if (right == null) return left;
  return Date.parse(right) < Date.parse(left) ? right : left;
}

// Two different copies of one record (both sides edited it in place, e.g. two
// amends of the same decision). Supersession links are unioned, so neither
// successor loses its backlink; status and review come from the most decided
// copy (and the status is superseded whenever a superseded_by link remains,
// as the validator requires); valid_until is the earliest end; every other
// field comes from the later copy. Lines that are not records fall back to
// the later line.
function mergeLines(oursLine, theirsLine) {
  const ours = parseRecord(oursLine);
  const theirs = parseRecord(theirsLine);
  if (!ours || !theirs) return later(oursLine, theirsLine);
  const newer = later(oursLine, theirsLine) === oursLine ? ours : theirs;
  const decided = (STATUS_RANK[theirs.status] ?? -1) > (STATUS_RANK[ours.status] ?? -1) ? theirs : ours;
  const merged = { ...newer, status: decided.status, review: decided.review };
  const supersededBy = union(ours.superseded_by, theirs.superseded_by);
  const supersedes = union(ours.supersedes, theirs.supersedes);
  const archivedSupersedes = union(ours.archived_supersedes, theirs.archived_supersedes);
  if (supersededBy !== undefined) merged.superseded_by = supersededBy;
  if (supersedes !== undefined) merged.supersedes = supersedes;
  if (archivedSupersedes !== undefined) merged.archived_supersedes = archivedSupersedes;
  if (merged.superseded_by?.length > 0) merged.status = 'superseded';
  if ('valid_until' in ours || 'valid_until' in theirs) merged.valid_until = earliest(ours.valid_until, theirs.valid_until);
  if (merged.review === undefined) delete merged.review;
  return JSON.stringify(merged);
}

// Resolves one key. Returns { line | null, reason | null }.
function resolveKey(base, ours, theirs) {
  if (base !== undefined) {
    if (ours === undefined && theirs === undefined) return { line: null, reason: null };
    if (ours === undefined) return theirs === base ? { line: null, reason: null } : { line: theirs, reason: 'deleted in ours, changed in theirs; kept the change' };
    if (theirs === undefined) return ours === base ? { line: null, reason: null } : { line: ours, reason: 'deleted in theirs, changed in ours; kept the change' };
    if (ours === theirs) return { line: ours, reason: null };
    if (ours === base) return { line: theirs, reason: null };
    if (theirs === base) return { line: ours, reason: null };
    return { line: mergeLines(ours, theirs), reason: 'changed on both sides; merged (links unioned, most decided status)' };
  }
  if (ours === undefined) return { line: theirs, reason: null };
  if (theirs === undefined || ours === theirs) return { line: ours, reason: null };
  return { line: mergeLines(ours, theirs), reason: 'added on both sides with different content; merged (links unioned, most decided status)' };
}

// Merges three versions of a JSONL file. Options: keyOf(record, line) -> key
// (default: idKey). Returns { text, conflicts: [{ key, reason }] }.
export function mergeJsonlThreeWay(baseText, oursText, theirsText, { keyOf = idKey } = {}) {
  const base = parseSide(baseText, keyOf);
  const ours = parseSide(oursText, keyOf);
  const theirs = parseSide(theirsText, keyOf);
  const conflicts = [];
  for (const [side, parsed] of [['ours', ours], ['theirs', theirs]]) {
    for (const key of parsed.duplicates) conflicts.push({ key, reason: `duplicate key in ${side}; kept the later copy` });
  }

  const order = [
    ...base.entries.keys(),
    ...[...ours.entries.keys()].filter((key) => !base.entries.has(key)),
    ...[...theirs.entries.keys()].filter((key) => !base.entries.has(key) && !ours.entries.has(key)),
  ];
  const lines = [];
  for (const key of order) {
    const { line, reason } = resolveKey(base.entries.get(key), ours.entries.get(key), theirs.entries.get(key));
    if (reason) conflicts.push({ key, reason });
    if (line !== null && line !== undefined) lines.push(line);
  }

  const malformed = [...new Set([...ours.malformed, ...theirs.malformed])];
  for (const line of malformed) {
    conflicts.push({ key: line, reason: 'malformed line kept verbatim' });
    lines.push(line);
  }
  return { text: lines.length > 0 ? `${lines.join('\n')}\n` : '', conflicts };
}

async function readOrEmpty(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    // Git passes an empty file for a missing base; a missing path is the same.
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

// The git merge driver: merges base/ours/theirs, writes the result to
// `oursPath` (git reads it from there) and returns the exit code: 0 when the
// merge is clean or resolved. When an input has a malformed line it writes
// nothing and returns 1: the driver command then falls back to
// `git merge-file`, which leaves a normal conflict with markers.
export async function runMergeDriver(basePath, oursPath, theirsPath, pathname = oursPath) {
  const [baseText, oursText, theirsText] = await Promise.all([basePath, oursPath, theirsPath].map(readOrEmpty));
  const merged = mergeJsonlThreeWay(baseText, oursText, theirsText, { keyOf: keyOfPath(pathname) });
  if (merged.conflicts.some((item) => item.reason === 'malformed line kept verbatim')) return 1;
  await writeFile(oursPath, merged.text, 'utf8');
  return 0;
}
