// Evidence re-anchoring: find where a cited quote lives *now* and move the
// evidence ref to it.
//
// Accepted records are re-anchored by the freshness check (freshness.mjs)
// against the fingerprints stored at review time. Inbox candidates have no
// stored fingerprints, so before Phase 24 nothing moved their refs: a doc
// edited after import left every candidate citing stale line offsets, the
// reviewer was handed the text at those offsets, and it answered
// "insufficient" about an unrelated excerpt. That one bug caused ~110 of the
// pilot's 233 escalations.
//
// This module is the shared, ledger-free half of that work. Given a record and
// the project root it re-locates each file or test evidence quote:
//
//   exact       the quote appears verbatim in a window of lines
//   normalized  it appears once whitespace is collapsed
//   fuzzy       no literal match, but one window shares most of the quote's
//               words (bounded; see REANCHOR_LIMITS)
//
// and follows git renames the way freshness does. The occurrence nearest the
// cited line wins, so a quote repeated in a file keeps its original context.
//
// Re-anchoring only ever changes a ref. It never changes a quote and never
// decides that evidence is supported: a quote that exists nowhere in the file
// is left where it is, so evidence verification still reports it as
// contradicted. A fuzzy re-anchor likewise only improves the excerpt the
// reviewer reads; verification still requires normalized containment.
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { fileLines, normalizeText, parseFileRef, readRootFile } from './evidence-verify.mjs';
import { SAFE_GIT_FLAGS } from './git-provenance.mjs';

const execFile = promisify(execFileCallback);

export const REANCHOR_LIMITS = Object.freeze({
  // Upper bound on (lines x window) comparisons when scanning one file.
  searchCost: 2_000_000,
  // Extra lines a quote may span beyond the lines it literally contains.
  windowSlack: 4,
  maxWindow: 24,
  // Fuzzy acceptance: share of the quote's distinctive words a window must
  // carry, and the fewest such words worth matching on.
  fuzzyMinRatio: 0.75,
  fuzzyMinWords: 4,
  minWordLength: 3,
  gitTimeoutMs: 10000,
  renameLogCommits: 200,
  renameChain: 10,
  changedPaths: 2000,
});

// ---------------------------------------------------------------------------
// Git renames (no shell, validated arguments). Shared with freshness.mjs.

async function gitOutput(root, args) {
  const { stdout } = await execFile('git', [...SAFE_GIT_FLAGS, '-c', 'core.quotePath=false', ...args], {
    cwd: root,
    timeout: REANCHOR_LIMITS.gitTimeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

// Parses `--name-status -z` output into [{ status, path, from }].
export function parseNameStatus(output) {
  const tokens = output.split('\0').map((token) => token.replace(/^\n+/, '')).filter((token) => token !== '');
  const changes = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const status = tokens[index];
    if (/^[RC]\d*$/.test(status)) {
      const from = tokens[index + 1];
      const path = tokens[index + 2];
      if (from !== undefined && path !== undefined) changes.push({ status: status[0], from, path });
      index += 2;
    } else if (/^[AMDTUXB]$/.test(status)) {
      if (tokens[index + 1] !== undefined) changes.push({ status, path: tokens[index + 1] });
      index += 1;
    }
  }
  return changes;
}

// Rename lookups for one run, cached. From a known commit (the head recorded
// at the last verification) renames come from `git diff -M <head>` against the
// working tree, which also sees staged renames; without one, from the last
// REANCHOR_LIMITS.renameLogCommits commits of `git log -M`. Chains are
// followed. Any git failure means "no rename found".
export function createRenameFinder(root, git) {
  const maps = new Map();
  async function renameMap(base) {
    const key = base ?? 'log';
    if (!maps.has(key)) {
      maps.set(key, (async () => {
        const map = new Map();
        try {
          if (!await git.available()) return map;
          let output;
          if (base && /^[0-9a-f]{40,64}$/.test(base) && await git.exists(base)) {
            output = await gitOutput(root, ['diff', '-M', '--name-status', '-z', base, '--']);
          } else {
            output = await gitOutput(root, ['log', '-M', '--diff-filter=R', '--name-status', '-z', '--format=', `-n${REANCHOR_LIMITS.renameLogCommits}`, '--reverse', 'HEAD']);
          }
          for (const change of parseNameStatus(output)) {
            if (change.status === 'R') map.set(change.from, change.path);
          }
        } catch (error) {
          // No repository, no HEAD, or git failed: no renames are known, and
          // a missing file is then classified as gone.
          if (typeof error.code !== 'number' && error.code !== 'ENOENT' && !error.killed) throw error;
          return new Map();
        }
        return map;
      })());
    }
    return maps.get(key);
  }
  return async (path, base) => {
    const map = await renameMap(base);
    let current = path;
    for (let hop = 0; hop < REANCHOR_LIMITS.renameChain && map.has(current); hop += 1) current = map.get(current);
    return current === path ? null : current;
  };
}

export async function headChangeRange(root, { postMerge = false } = {}) {
  const [head, firstParent] = (await gitOutput(root, ['rev-list', '--parents', '-n', '1', 'HEAD'])).trim().split(/\s+/);
  if (postMerge) {
    try {
      const original = (await gitOutput(root, ['rev-parse', '--verify', 'ORIG_HEAD^{commit}'])).trim();
      if (/^[0-9a-f]{40,64}$/.test(original)) {
        await gitOutput(root, ['merge-base', '--is-ancestor', original, head]);
        return [original, head];
      }
    } catch (error) {
      // An absent or unrelated ORIG_HEAD cannot describe this merge.
      if (error.code !== 1 && error.code !== 128) throw error;
    }
  }
  return firstParent ? [firstParent, head] : [head];
}

// Changed paths include both sides of a rename. Null when there are too many to list: check everything instead.
export async function headChangedPaths(root, options = {}) {
  const range = options.range ?? await headChangeRange(root, options);
  const output = await gitOutput(root, ['diff-tree', '--no-commit-id', '--root', '-r', '-M', '--name-status', '-z', ...range]);
  const paths = new Set();
  for (const change of parseNameStatus(output)) {
    paths.add(change.path);
    if (change.from) paths.add(change.from);
  }
  return paths.size > REANCHOR_LIMITS.changedPaths ? null : [...paths];
}

// The line hunks of the HEAD commit, for the files it modified in place:
// Map(path -> [{ oldStart, oldCount, newStart, newCount }]) from
// `git diff-tree --unified=0`. Added, deleted, renamed, copied and binary files
// are left out, and so is any file whose patch header cannot be read: a caller
// treats a path without hunks as changed throughout. Rename detection is off,
// so a rename is a delete plus an add and both sides are left out.
export async function headChangedHunks(root, options = {}) {
  const range = options.range ?? await headChangeRange(root, options);
  const output = await gitOutput(root, ['diff-tree', '--no-commit-id', '--root', '-r', '-p', '--unified=0', '--no-renames', '--no-color', '--no-ext-diff', ...range]);
  return parseHunks(output);
}

// Parses a `--unified=0` patch into the Map described at headChangedHunks.
export function parseHunks(patch) {
  const files = new Map();
  let current = null;
  let whole = false;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const header = line.match(/^diff --git a\/(.+) b\/\1$/);
      current = header ? header[1] : null;
      whole = false;
      if (current && !files.has(current)) files.set(current, []);
    } else if (current && (/^(new|deleted) file mode /.test(line) || line.startsWith('Binary files ') || line.startsWith('GIT binary patch'))) {
      whole = true;
      files.delete(current);
    } else if (current && !whole && line.startsWith('@@ ')) {
      const hunk = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (hunk) {
        files.get(current).push({ oldStart: Number(hunk[1]), oldCount: hunk[2] === undefined ? 1 : Number(hunk[2]), newStart: Number(hunk[3]), newCount: hunk[4] === undefined ? 1 : Number(hunk[4]) });
      }
    }
  }
  // A modified file with no readable hunk (a mode change) is changed throughout.
  for (const [path, hunks] of files) if (hunks.length === 0) files.delete(path);
  return files;
}

// True when `hunks` (headChangedHunks) touch the cited lines `start`-`end`, in
// the numbering of the file before the commit, or move them: a hunk wholly
// above the lines that adds or removes lines shifts them, so the ref has to be
// re-anchored. An edit below them, or an equal-length edit above, does not.
export function hunksTouchRange(hunks, start, end) {
  return hunks.some((hunk) => {
    // A pure insertion sits after old line `oldStart`; any other hunk covers
    // old lines oldStart to oldStart + oldCount - 1.
    const first = hunk.oldCount === 0 ? hunk.oldStart + 1 : hunk.oldStart;
    const last = hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart + hunk.oldCount - 1;
    if (hunk.oldCount === 0 ? hunk.oldStart >= start && hunk.oldStart < end : first <= end && last >= start) return true;
    return last < start && hunk.oldCount !== hunk.newCount;
  });
}

// True when `hunks` touch lines `start`-`end` of the file as it is now.
export function hunksTouchCurrentRange(hunks, start, end) {
  return hunks.some((hunk) => (hunk.newCount === 0 ? hunk.newStart >= start && hunk.newStart <= end : hunk.newStart <= end && hunk.newStart + hunk.newCount - 1 >= start));
}

// ---------------------------------------------------------------------------
// Locating a quote

export function refStyle(ref) {
  if (/#L\d+(?:-L?\d+)?$/.test(ref)) return 'anchor';
  if (/:\d+(?:-\d+)?$/.test(ref)) return 'colon';
  return 'none';
}

export function buildRef(style, path, start, end) {
  if (start === null || start === undefined) return path;
  if (style === 'anchor') return start === end ? `${path}#L${start}` : `${path}#L${start}-L${end}`;
  return start === end ? `${path}:${start}` : `${path}:${start}-${end}`;
}

// How many lines a window may span for this quote: the lines the quote itself
// occupies, plus slack for the wrapping a doc edit introduces.
function windowLimit(quote) {
  const own = String(quote).split(/\r?\n/).length;
  return Math.min(REANCHOR_LIMITS.maxWindow, own + REANCHOR_LIMITS.windowSlack);
}

function distinctiveWords(text) {
  return normalizeText(text)
    .toLowerCase()
    // Hyphens split: a doc edit that turns "double-counts" into "double
    // counts" must not look like a different word.
    .split(/[^a-z0-9_./]+/)
    .filter((word) => word.length >= REANCHOR_LIMITS.minWordLength);
}

// The smallest window at each start index that satisfies `matches`, scanned
// from the top of the file. Returns [{ start, end }] 0-based inclusive.
function scanWindows(lines, span, matches) {
  if (lines.length === 0 || span < 1 || lines.length * span > REANCHOR_LIMITS.searchCost) return [];
  const found = [];
  for (let index = 0; index < lines.length; index += 1) {
    for (let size = 1; size <= span && index + size <= lines.length; size += 1) {
      if (matches(lines.slice(index, index + size).join('\n'))) {
        found.push({ start: index, end: index + size - 1 });
        break;
      }
    }
  }
  return found;
}

// The tightest window wins, then the one nearest the line the record cited.
// Size first: a five-line window that happens to start nearer the old offset
// still points the reviewer at four lines of unrelated text.
function bestWindow(windows, target) {
  let best = null;
  for (const window of windows) {
    const size = window.end - window.start + 1;
    if (best === null
      || size < best.end - best.start + 1
      || (size === best.end - best.start + 1 && Math.abs(window.start - target) < Math.abs(best.start - target))) {
      best = window;
    }
  }
  return best;
}

// The best fuzzy window: the one sharing the largest share of the quote's
// distinctive words, at or above REANCHOR_LIMITS.fuzzyMinRatio. Ties go to the
// window nearest `target`.
function bestFuzzyWindow(lines, span, quote, target) {
  const wanted = new Set(distinctiveWords(quote));
  if (wanted.size < REANCHOR_LIMITS.fuzzyMinWords) return null;
  if (lines.length * span > REANCHOR_LIMITS.searchCost) return null;
  let best = null;
  for (let index = 0; index < lines.length; index += 1) {
    for (let size = 1; size <= span && index + size <= lines.length; size += 1) {
      const present = new Set(distinctiveWords(lines.slice(index, index + size).join('\n')));
      let hits = 0;
      for (const word of wanted) if (present.has(word)) hits += 1;
      const ratio = hits / wanted.size;
      if (ratio < REANCHOR_LIMITS.fuzzyMinRatio) continue;
      const window = { start: index, end: index + size - 1, ratio };
      // Best overlap wins; then the tightest window; then the one nearest the
      // line the record cited.
      if (best === null
        || window.ratio > best.ratio
        || (window.ratio === best.ratio && size < best.end - best.start + 1)
        || (window.ratio === best.ratio && size === best.end - best.start + 1 && Math.abs(window.start - target) < Math.abs(best.start - target))) {
        best = window;
      }
      break;
    }
  }
  return best;
}

// Where `quote` sits in `lines` now. `hint` is the 1-based line it was last
// cited at (null when the ref carried no line). Returns { start, end, how }
// with 1-based inclusive lines, or null when nothing matched.
export function locateQuoteLines(lines, quote, hint = null) {
  const raw = String(quote ?? '');
  if (raw.trim() === '') return null;
  const span = windowLimit(raw);
  const target = hint === null ? 0 : Math.max(0, hint - 1);

  const exact = scanWindows(lines, span, (text) => text.includes(raw));
  const chosenExact = bestWindow(exact, target);
  if (chosenExact) return { start: chosenExact.start + 1, end: chosenExact.end + 1, how: 'exact' };

  const needle = normalizeText(raw);
  const normalized = scanWindows(lines, span, (text) => normalizeText(text).includes(needle));
  const chosenNormalized = bestWindow(normalized, target);
  if (chosenNormalized) return { start: chosenNormalized.start + 1, end: chosenNormalized.end + 1, how: 'normalized' };

  const fuzzy = bestFuzzyWindow(lines, span, raw, target);
  if (fuzzy) return { start: fuzzy.start + 1, end: fuzzy.end + 1, how: 'fuzzy' };
  return null;
}

// ---------------------------------------------------------------------------
// Re-anchoring a record

const ANCHORABLE_KINDS = new Set(['file', 'test']);

function cachedReader(root) {
  const cache = new Map();
  return (path) => {
    if (!cache.has(path)) cache.set(path, readRootFile(root, path));
    return cache.get(path);
  };
}

// A reader + rename finder shared by every record in one pass, so a batch of
// candidates reads each doc once. `git` is a createGitRunner from
// evidence-verify; without one, renames are not followed.
export function createReanchorContext(root, { git = null, read = cachedReader(root) } = {}) {
  return { root, read, findRename: git ? createRenameFinder(root, git) : async () => null };
}

// Re-anchors one record's evidence. Returns { evidence, moves } where `moves`
// is [{ index, from, to, how }] and `evidence` is the record's evidence with
// those refs replaced (the same array object when nothing moved).
export async function reanchorEvidence(record, context, { base = null } = {}) {
  const evidence = record.evidence ?? [];
  const moves = [];
  const next = [];
  for (const [index, entry] of evidence.entries()) {
    next.push(entry);
    if (!ANCHORABLE_KINDS.has(entry.kind)) continue;
    if (typeof entry.quote !== 'string' || entry.quote.trim() === '') continue;
    const parsed = parseFileRef(entry.ref);
    if (!parsed) continue;
    // A ref with no line number cites the whole file on purpose (the script
    // and provenance importers do this). There is nothing to move.
    if (parsed.start === null) continue;

    let path = parsed.path;
    let file = await context.read(path);
    if (file.problem === 'missing') {
      const renamed = await context.findRename(path, base);
      if (!renamed) continue;
      const moved = await context.read(renamed);
      if (moved.problem) continue;
      path = renamed;
      file = moved;
    }
    if (file.problem) continue;

    const lines = fileLines(file.text);
    // Already right: the quote is inside the cited lines of the cited file.
    if (path === parsed.path
      && parsed.end <= lines.length
      && normalizeText(lines.slice(parsed.start - 1, parsed.end).join('\n')).includes(normalizeText(entry.quote))) {
      continue;
    }
    const located = locateQuoteLines(lines, entry.quote, parsed.start);
    if (!located) continue;

    const ref = buildRef(refStyle(entry.ref), path, located.start, located.end);
    if (ref === entry.ref) continue;
    next[index] = { ...entry, ref };
    moves.push({ index, from: entry.ref, to: ref, how: path === parsed.path ? located.how : `${located.how}-renamed` });
  }
  return moves.length === 0 ? { evidence, moves } : { evidence: next, moves };
}

// One line describing a set of moves, for the review stage detail.
export function describeMoves(moves) {
  return moves.map((move) => `${move.from} -> ${move.to} (${move.how})`).join('; ');
}
