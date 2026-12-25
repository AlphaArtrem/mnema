// Evidence freshness: `mnema freshness check|recheck|status`.
//
// A check re-fingerprints the evidence of every current accepted record
// against the anchors stored at review time (freshness-state.mjs) and gives
// each checkable entry one class:
//
//   fresh    the cited lines (or file, or commit) are unchanged
//   moved    the same lines, or the quote, now sit elsewhere in the file or in
//            a file git reports as renamed; the entry is re-anchored
//   changed  the file exists but the cited content differs
//   gone     the file or commit no longer exists
//
// Records reviewed without a stored verification (before Phase 13, or by hand)
// get one baseline verification. Results are appended to freshness.jsonl; the
// ledger is never edited by a check. A record with changed or gone evidence is
// `needs_recheck`: boot, search, tool lookup, guard output, projections, and
// doc blocks label it possibly stale, and the guard never blocks on it.
//
// Changes are judged where the record cites. A ref with a line range compares
// only those lines, so an edit elsewhere in the doc changes nothing. A Markdown
// ref without a range whose record carries a `section` compares that section's
// text with the section as it was at the last verification (git), not the whole
// file; a section that no longer exists is `changed` ("section not found").
// The incremental post-commit check also looks at the commit's line hunks and
// checks only records whose cited lines or section they touch.
//
// A recheck runs needs_recheck records through the Phase 13 pipeline (machine
// verification of the current content, the risk tier, the optional AI
// reviewer): still supported reconfirms with new fingerprints, contradicted
// retires the record (a `retired` tombstone with reviewer `auto` supersedes
// it), and anything unclear is escalated to the review digest. Only records
// the automatic reviewer accepted (reviewed_by `auto`) are ever retired: a
// human- or agent-reviewed record whose evidence is gone or contradicted is
// escalated to the digest as possibly stale instead, so automation never
// undoes a human decision.
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readArchivedIds, readMemoryLedger } from './store.mjs';
import { validateMemoryRecords } from './validate.mjs';
import { loadPolicy } from './policy.mjs';
import { normalizeAutoReviewConfig } from './auto-review-config.mjs';
import { normalizeFreshnessConfig } from './freshness-config.mjs';
import {
  BRANCH_COMPARE_MS,
  FILE_PROBLEMS,
  createBranchMergeCache,
  createGitRunner,
  fileLines,
  normalizeText,
  parseFileRef,
  readEvidenceFile,
  readGitBranchFile,
  readRootFile,
  readsOutsideRoot,
  sha256Fingerprint,
  storedVerification,
  verifyCommitEvidence,
  verifyFileEvidence,
  verifyRecordEvidence,
  verifyTestEvidence,
} from './evidence-verify.mjs';
import { buildReviewRequest, createAiReviewer } from './ai-reviewer.mjs';
import { describeProviderSwitch, summarizeProviders, summarizeUnavailable } from './ai-health.mjs';
import { buildRef, createRenameFinder, headChangedHunks, headChangedPaths, headChangeRange, hunksTouchCurrentRange, hunksTouchRange, locateQuoteLines, parseNameStatus, refStyle } from './reanchor.mjs';
import { acceptanceThreshold, acquireLock, cutShortByDeadline, minAiCallMs, oneLine, releaseLock, reviewDigest, riskTier, stage } from './auto-review.mjs';
import { readHookState } from './hook-state.mjs';
import { projectReviewQueue, retireAcceptedRecord } from './review.mjs';
import { MEMORY_DATA_NOTICE } from './projections.mjs';
import { cliName } from './layout.mjs';
import { currentAcceptedRecords, searchMemoryRecords } from './search.mjs';
import { stableMemoryId } from './importers/common.mjs';
import { findSection } from './importers/doc-parse.mjs';
import { reviewBatch, splitIntoBatches } from './batch-review.mjs';
import { runOrdered } from './ordered-pool.mjs';
import {
  appendFreshnessEvents,
  buildFreshnessEvent,
  checkKey,
  repeatsFreshnessState,
  effectiveRecord,
  foldFreshness,
  isCheckableAnchor,
  loadFreshnessEvents,
  settledEscalationHash,
  summarizeFreshness,
  wasStale,
} from './freshness-state.mjs';

const CLI_PATH = fileURLToPath(new URL('../../bin/mnema.mjs', import.meta.url));

export const FRESHNESS_LIMITS = Object.freeze({
  // Upper bound on line comparisons when searching a file for moved lines.
  blockSearchCost: 2_000_000,
});

const CLASS_ORDER = Object.freeze(['unchecked', 'fresh', 'moved', 'changed', 'gone']);
const STALE_CLASSES = new Set(['changed', 'gone']);
const RETIRABLE_TYPES = new Set(['script', 'workflow']);
const LOCK_POLL_MS = 250;

function diagnostic(code, path, message) {
  return { code, path, message };
}

function failure(diagnostics) {
  return { ok: false, diagnostics };
}

function isoSeconds(date) {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function worstClass(entries) {
  return entries.reduce((worst, entry) => (CLASS_ORDER.indexOf(entry.class) > CLASS_ORDER.indexOf(worst) ? entry.class : worst), 'unchecked');
}

// Checks run in the background, so comparing squash-merged branches may take
// longer than at a session start.

// ---------------------------------------------------------------------------
// Inputs

async function loadInputs(root) {
  const ledger = await readMemoryLedger(root);
  if (ledger.diagnostics.length > 0) return failure(ledger.diagnostics);
  const archivedIds = await readArchivedIds(root);
  const issues = validateMemoryRecords(ledger.records, { archivedIds });
  if (issues.length > 0) return failure(issues);
  const log = await loadFreshnessEvents(root, ledger.records);
  if (!log.ok) return log;
  const policy = await loadPolicy(root);
  if (!policy.ok) return policy;
  return {
    ok: true,
    ledger: ledger.records,
    events: log.events,
    policy: policy.policy,
    config: normalizeFreshnessConfig(policy.policy.freshness),
  };
}

// Rename lookups and the changed-path list come from reanchor.mjs, which the
// candidate re-anchor path shares with this check.
export { createRenameFinder, headChangedPaths, parseNameStatus };

// ---------------------------------------------------------------------------
// Entry classification

function nearest(positions, target) {
  let best = null;
  for (const position of positions) {
    if (best === null || Math.abs(position - target) < Math.abs(best - target)) best = position;
  }
  return best;
}

// Start indexes (0-based) of `length`-line windows whose fingerprint equals
// `fingerprint`, bounded by FRESHNESS_LIMITS.blockSearchCost.
function blockPositions(lines, length, fingerprint) {
  if (length < 1 || lines.length < length || (lines.length - length + 1) * length > FRESHNESS_LIMITS.blockSearchCost) return [];
  const positions = [];
  for (let index = 0; index + length <= lines.length; index += 1) {
    if (sha256Fingerprint(lines.slice(index, index + length).join('\n')) === fingerprint) positions.push(index);
  }
  return positions;
}

function result(klass, ref, fingerprint, reason) {
  return { class: klass, ref, fingerprint, reason };
}

// Compares the current text of a cited file with the anchor. `renamed` is the
// new path when the file was found through a rename.
function compareFileContent(text, parsed, { kind, anchor, quote, style, renamed }) {
  const path = renamed ?? parsed.path;
  const via = renamed ? ` (renamed to ${renamed})` : '';
  const lines = fileLines(text);

  if (kind === 'test' || parsed.start === null) {
    const fingerprint = sha256Fingerprint(text);
    if (fingerprint === anchor.fingerprint) {
      return result(renamed ? 'moved' : 'fresh', buildRef(style, path, parsed.start, parsed.end), fingerprint, renamed ? `the file moved${via}; content unchanged` : 'file content unchanged');
    }
    return result('changed', buildRef(style, path, parsed.start, parsed.end), fingerprint, `the cited file changed${via}`);
  }

  const length = parsed.end - parsed.start + 1;
  const inRange = parsed.end <= lines.length;
  if (inRange) {
    const fingerprint = sha256Fingerprint(lines.slice(parsed.start - 1, parsed.end).join('\n'));
    if (fingerprint === anchor.fingerprint) {
      return result(renamed ? 'moved' : 'fresh', buildRef(style, path, parsed.start, parsed.end), fingerprint, renamed ? `the file moved${via}; cited lines unchanged` : 'cited lines unchanged');
    }
  }

  const block = nearest(blockPositions(lines, length, anchor.fingerprint), parsed.start - 1);
  if (block !== null) {
    return result('moved', buildRef(style, path, block + 1, block + length), anchor.fingerprint, `the cited lines moved to lines ${block + 1}-${block + length}${via}`);
  }

  const current = inRange ? sha256Fingerprint(lines.slice(parsed.start - 1, parsed.end).join('\n')) : null;
  const reason = inRange ? `the cited lines changed${via}` : `the cited lines are past the end of the file (${lines.length} lines)${via}`;
  return result('changed', buildRef(style, path, parsed.start, parsed.end), current, reason);
}

const MARKDOWN_PATH = /\.(?:md|mdx|markdown)$/i;

// The section that judges an entry. A ref that had lines when it was recorded lost them because the claim moved, so the
// record's section no longer says where it is.
const entrySection = (record, entry) => (parseFileRef(entry.ref)?.start === null ? record.section : undefined);

// True when a record's no-range ref to `path` is judged by its `section`.
function sectionScoped(kind, section, path) {
  return kind === 'file' && typeof section === 'string' && section !== '' && MARKDOWN_PATH.test(path);
}

// The file as committed when the anchor was taken, or null.
async function readAnchorFile(git, base, path) {
  if (!base || !/^[0-9a-f]{40,64}$/.test(base) || !await git.available() || !await git.exists(base)) return null;
  return git.show(base, path);
}

// Finding the cited text again, on the same line numbers or on others, does not prove it is the cited text: with
// `workers: 8` copied from production to staging, a change to production would leave staging's line to match.
// What a line means depends on what stands above it, so all of that must be unchanged and stand there only once.
const words = (lines) => new Set(lines.join(' ').toLowerCase().match(/[\p{L}_][\p{L}\p{N}_]{2,}/gu));

async function confirmPlace(ctx, found, { text, parsed, anchor, base, style, path, stale }) {
  const inPlace = found.ref === buildRef(style, path, parsed.start, parsed.end);
  const unproven = (reason) => result('changed', buildRef(style, path, parsed.start, parsed.end), null, `the cited text is at ${found.ref}, but ${reason}`);
  const committed = await readAnchorFile(ctx.git, base, parsed.path);
  const old = committed === null ? [] : fileLines(committed);
  const hasBaseline = old.length >= parsed.end
    && sha256Fingerprint(old.slice(parsed.start - 1, parsed.end).join('\n')) === anchor.fingerprint;
  if (!hasBaseline) {
    // Text verified before it was committed counts as unchanged on its own lines, but that never clears a flag, and
    // a commit this clone no longer has proves nothing.
    const lost = base && await ctx.git.available() && !await ctx.git.exists(base);
    return inPlace && !stale && !lost ? found : unproven('the verified file is not in git to compare');
  }
  const above = old.slice(0, parsed.start - 1);
  const lines = fileLines(text);
  const start = parseFileRef(found.ref).start - 1;
  const same = start >= above.length && above.every((line, index) => line === lines[start - above.length + index]);
  if (inPlace && same) return found;
  // A new version of the claim may have been put above the old text: it would share a word with it.
  const cited = words(old.slice(parsed.start - 1, parsed.end));
  const newVersion = same && [...words(lines.slice(0, start - above.length))].some((word) => cited.has(word));
  if (same && !newVersion && above.length > 0 && blockPositions(lines, above.length, sha256Fingerprint(above.join('\n'))).length === 1) return found;
  return unproven(newVersion ? 'a line added above mentions the same thing' : 'the lines above it changed');
}

// A whole-file comparison found the file changed; when the record cites one
// section of a Markdown doc, only that section's text decides. `text` is the
// current file, `base` the commit the anchor was taken at. Returns the result
// to use instead of `whole`.
async function compareSection(ctx, whole, { text, parsed, path, section, base, anchor, style, renamed }) {
  const ref = buildRef(style, path, null, null);
  const current = findSection(text, section);
  if (!current) return result('changed', ref, whole.fingerprint, `section not found: "${section}" is no longer a heading of ${path}`);
  const old = await readAnchorFile(ctx.git, base, parsed.path);
  // The record may have been verified against text that was not committed.
  const before = old === null || sha256Fingerprint(old) !== anchor.fingerprint ? null : findSection(old, section);
  // No readable baseline for the section: the whole-file result stands.
  if (!before) return result('changed', ref, whole.fingerprint, `${whole.reason}; the section has no baseline to compare`);
  if (before.text !== current.text) return result('changed', ref, whole.fingerprint, `the cited section changed${renamed ? ` (renamed to ${renamed})` : ''}`);
  return result(renamed ? 'moved' : 'fresh', ref, whole.fingerprint, `the cited section "${section}" is unchanged; other parts of the file changed`);
}

// Reads a project file once per (scope, path) per run, sharing the exact
// branch/worktree resolution order of readEvidenceFile.
function createFreshnessReader(root, checkoutRoot, branchMergeCache, worktreeCache) {
  const fileCache = new Map();
  const readDir = (dir, path) => {
    const key = `dir:${dir}\0${path}`;
    if (!fileCache.has(key)) fileCache.set(key, readRootFile(dir, path));
    return fileCache.get(key);
  };
  const readBranch = (gitRoot, branch, path) => {
    const key = `branch:${branch}\0${path}`;
    if (!fileCache.has(key)) fileCache.set(key, Promise.resolve(readGitBranchFile(gitRoot, branch, path)));
    return fileCache.get(key);
  };
  return (path, record = null) => readEvidenceFile(root, path, {
    record,
    checkoutRoot,
    branchMergeCache,
    worktreeCache,
    readDir,
    readBranch,
  });
}

async function classifyFileEntry(ctx, { kind, ref, anchor, quote, base, anchorHead = null, section, stale = false }, record = null) {
  const parsed = parseFileRef(ref);
  if (!parsed) return result('unchecked', ref, null, 'ref is not a project-relative path');
  const style = refStyle(ref);
  const file = await ctx.read(parsed.path, record);
  const compare = async (text, renamed) => {
    const whole = compareFileContent(text, parsed, { kind, anchor, quote, style, renamed });
    const path = renamed ?? parsed.path;
    if (whole.class !== 'changed' && parsed.start !== null && kind === 'file') {
      return confirmPlace(ctx, whole, { text, parsed, anchor, base: anchorHead, style, path, stale });
    }
    // Nothing smaller than a cited range or section vouches for a changed file. Unchanged lines around a quote or a
    // name cannot: the value may sit elsewhere, or a heading, an override or the indentation may have changed.
    if (whole.class !== 'changed' || parsed.start !== null || !sectionScoped(kind, section, renamed ?? parsed.path)) return whole;
    return compareSection(ctx, whole, { text, parsed, path: renamed ?? parsed.path, section, base: anchorHead, anchor, style, renamed });
  };
  if (!file.problem) return compare(file.text, undefined);
  if (file.problem !== 'missing') return result('gone', ref, null, FILE_PROBLEMS[file.problem]);

  const renamed = await ctx.findRename(parsed.path, base);
  if (renamed) {
    const moved = await ctx.read(renamed, record);
    if (!moved.problem) return compare(moved.text, renamed);
  }
  return result('gone', ref, null, 'the cited file no longer exists and git reports no rename');
}

async function classifyCommitEntry(ctx, ref) {
  const sha = String(ref).trim().match(/^([0-9a-f]{7,64})(?::.+)?$/i)?.[1]?.toLowerCase();
  if (!sha) return result('unchecked', ref, null, 'ref is not a commit id');
  if (!await ctx.git.available()) return result('unchecked', ref, null, 'the project is not a git repository');
  if (await ctx.git.exists(sha)) return result('fresh', ref, null, 'commit exists');
  if (await ctx.git.shallow()) return result('unchecked', ref, null, 'commit not found, and the repository is shallow');
  return result('gone', ref, null, 'commit no longer exists in this repository');
}

// Full machine verification of one entry at its current ref (the baseline
// and the periodic re-verify use this).
async function verifyEntry(root, ctx, entry, record = null) {
  const fileOpts = { record, checkoutRoot: ctx.checkoutRoot ?? root, branchMergeCache: ctx.branchMergeCache, worktreeCache: ctx.worktreeCache, readFile: (path) => ctx.read(path, record) };
  if (entry.kind === 'file') return verifyFileEvidence(root, entry, fileOpts);
  if (entry.kind === 'test') return verifyTestEvidence(root, entry, fileOpts);
  if (entry.kind === 'commit') return verifyCommitEvidence(entry, ctx.git);
  return { status: 'unverifiable', reason: `${entry.kind} evidence is not re-checked`, fingerprint: null };
}

// Maps a full verification to a freshness class. A missing file is looked up
// through git renames and verified again at the new path.
async function classifyByVerification(root, ctx, entry, base, record = null) {
  const verified = await verifyEntry(root, ctx, entry, record);
  if (verified.status === 'verified') {
    const checkable = entry.kind === 'commit' || typeof verified.fingerprint === 'string';
    return result(checkable ? 'fresh' : 'unchecked', entry.ref, verified.fingerprint ?? null, verified.reason);
  }
  if (verified.status === 'contradicted') {
    const gone = entry.kind === 'commit' && /does not exist/.test(verified.reason);
    return result(gone ? 'gone' : 'changed', entry.ref, verified.fingerprint ?? null, verified.reason);
  }
  if ((entry.kind === 'file' || entry.kind === 'test') && verified.reason === FILE_PROBLEMS.missing) {
    const parsed = parseFileRef(entry.ref);
    const renamed = parsed ? await ctx.findRename(parsed.path, base) : null;
    if (renamed) {
      const ref = buildRef(refStyle(entry.ref), renamed, parsed.start, parsed.end);
      const again = await verifyEntry(root, ctx, { ...entry, ref }, record);
      if (again.status === 'verified') return result('moved', ref, again.fingerprint ?? null, `the file moved to ${renamed}; ${again.reason}`);
      return result('changed', ref, again.fingerprint ?? null, `the file moved to ${renamed}; ${again.reason}`);
    }
    return result('gone', entry.ref, null, 'the cited file no longer exists and git reports no rename');
  }
  return result('unchecked', entry.ref, null, verified.reason);
}

// Classifies every evidence entry of one record. `baseline` verifies from
// scratch; `periodic` adds a full verification to entries that still match
// their fingerprints, so a claim is re-checked at least every max_age_days.
async function classifyRecord(root, ctx, record, state, { baseline, periodic }) {
  const entries = [];
  for (const [index, evidence] of record.evidence.entries()) {
    const ref = state.refs.get(index) ?? evidence.ref;
    const current = { ...evidence, ref };
    let classified;
    if (baseline) {
      classified = await classifyByVerification(root, ctx, current, state.head, record);
    } else {
      const anchor = state.anchors.get(index);
      // An entry found changed or gone with nothing to compare against (a
      // baseline that failed) is verified again from scratch, so it stays
      // flagged until its content supports the claim again.
      if (!isCheckableAnchor(anchor) && wasStale(state, index)) classified = await classifyByVerification(root, ctx, current, state.head, record);
      else if (!isCheckableAnchor(anchor)) classified = result('unchecked', ref, null, 'no stored fingerprint for this entry');
      else if (anchor.kind === 'commit') classified = await classifyCommitEntry(ctx, ref);
      else classified = await classifyFileEntry(ctx, { kind: anchor.kind, ref, anchor, quote: evidence.quote, base: state.head, anchorHead: state.anchor_heads.get(index) ?? state.review_head, section: entrySection(record, evidence), stale: wasStale(state, index) }, record);

      if (periodic && (classified.class === 'fresh' || classified.class === 'moved')) {
        const verified = await verifyEntry(root, ctx, { ...evidence, ref: classified.ref }, record);
        if (verified.status === 'contradicted') classified = result('changed', classified.ref, classified.fingerprint, `re-verification: ${verified.reason}`);
      }
    }
    entries.push({ index, kind: evidence.kind, class: classified.class, ref: classified.ref, fingerprint: classified.fingerprint, reason: oneLine(classified.reason) });
  }
  return entries;
}

function describeEntries(entries) {
  const checked = entries.filter((entry) => entry.class !== 'unchecked');
  const notable = checked.filter((entry) => entry.class !== 'fresh');
  if (checked.length === 0) return 'no evidence entry can be machine-checked';
  if (notable.length === 0) return `${checked.length} checked evidence entr${checked.length === 1 ? 'y is' : 'ies are'} unchanged`;
  return notable.map((entry) => `evidence ${entry.index} (${entry.kind}) ${entry.class}: ${entry.reason}`).join('; ');
}

// Which event, if any, a check writes for a record.
function chooseEvent(entries, state, { baseline, periodic }) {
  if (baseline) return 'baseline';
  const stale = entries.some((entry) => STALE_CLASSES.has(entry.class));
  if (stale) return state.state === 'needs_recheck' && state.check_key === checkKey(entries) ? null : 'needs_recheck';
  // A re-anchor that repeats the last one would only add a row; with nothing
  // to re-anchor, the record is handled like an unchanged one below.
  if (entries.some((entry) => entry.class === 'moved') && !repeatsFreshnessState(state, 'reanchor', entries)) return 'reanchor';
  if (state.state === 'needs_recheck' || periodic) return 'verify';
  return null;
}

// ---------------------------------------------------------------------------
// Check

function emptyCheckCounts() {
  return { fresh: 0, moved: 0, changed: 0, gone: 0, unchecked: 0, baselined: 0, reverified: 0, written: 0 };
}

function renderCheck(output) {
  const { counts } = output;
  const lines = [
    `# Project Memory Freshness Check${output.dry_run ? ' (dry run)' : ''}`,
    '',
    MEMORY_DATA_NOTICE,
    '',
  ];
  if (output.skipped) {
    lines.push(output.skipped, '');
    return lines.join('\n');
  }
  lines.push(
    `Checked ${output.checked} current accepted record(s)${output.mode === 'incremental' ? ` whose evidence touches ${output.paths.length} changed path(s)` : ''}: ${counts.fresh} fresh, ${counts.moved} moved (re-anchored), ${counts.changed} changed, ${counts.gone} gone, ${counts.unchecked} without checkable evidence. ${counts.baselined} baselined, ${counts.reverified} re-verified for age.`,
    '',
  );
  for (const item of output.items) {
    lines.push(`- ${item.class} \`${item.id}\` [${item.type}] ${oneLine(item.subject, 120)}${item.event ? ` (${output.dry_run ? 'would write' : 'wrote'} ${item.event})` : ''}`);
    for (const entry of item.entries.filter((value) => value.class !== 'fresh' && value.class !== 'unchecked')) {
      lines.push(`  - evidence ${entry.index} (${entry.kind}) ${entry.class}: ${entry.reason}${entry.ref !== entry.previous_ref ? ` Now ${entry.ref}.` : ''}`);
    }
  }
  if (output.items.length === 0) lines.push('Nothing changed since the last check.');
  lines.push('', output.possibly_stale.length > 0
    ? `${output.possibly_stale.length} record(s) may be stale; \`${cliName()} freshness recheck\` rechecks them.`
    : 'No record needs a recheck.', '');
  if (output.dry_run) lines.push('Dry run: nothing was written.', '');
  return lines.join('\n');
}

// True when a record has file or test evidence that a commit changed. `touched`
// is the set of changed paths; `hunks` (reanchor.mjs headChangedHunks, or null)
// narrows a modified file to its changed lines: a ranged ref is touched only
// when a hunk touches or shifts its lines, and a sectioned Markdown ref only
// when a hunk touches its section. Without hunks for the path (a diff that is
// unavailable, an added, deleted or renamed file) any change to the file counts.
async function citesChange(ctx, record, state, touched, hunks) {
  for (const [index, entry] of record.evidence.entries()) {
    if (entry.kind !== 'file' && entry.kind !== 'test') continue;
    const parsed = parseFileRef(state.refs.get(index) ?? entry.ref);
    if (!parsed || !touched.has(parsed.path)) continue;
    const fileHunks = hunks?.get(parsed.path);
    if (!fileHunks || entry.kind !== 'file') return true;
    if (parsed.start !== null) {
      if (hunksTouchRange(fileHunks, parsed.start, parsed.end)) return true;
    } else if (sectionScoped(entry.kind, entrySection(record, entry), parsed.path)) {
      const file = await ctx.read(parsed.path, record);
      const found = file.problem ? null : findSection(file.text, record.section);
      // A section the file no longer has is for the check to report.
      if (!found || hunksTouchCurrentRange(fileHunks, found.start, found.end)) return true;
    } else {
      return true;
    }
  }
  return false;
}

// Checks current accepted records. Options: `paths` limits the check to
// records whose file or test evidence cites one of them (the incremental
// post-commit check; no baselines or age re-verification of other records),
// `hunks` (a Map of path to line hunks) narrows that to records whose cited
// lines or section those hunks touch, `dryRun` writes nothing, `deadline` (epoch ms) stops starting new records,
// and `now` fixes the clock.
export async function checkFreshness(root, { paths = null, hunks = null, dryRun = false, deadline = null, now = new Date(), checkoutRoot = null } = {}) {
  const inputs = await loadInputs(root);
  if (!inputs.ok) return inputs;
  const { ledger, events, config } = inputs;
  const mode = paths ? 'incremental' : 'full';
  const base = { ok: true, dry_run: dryRun, mode, paths: paths ?? [], checked: 0, counts: emptyCheckCounts(), items: [], possibly_stale: [] };
  if (!config.enabled) {
    const output = { ...base, skipped: 'Freshness checks are disabled (freshness.enabled is false in the policy).' };
    return { ...output, text: renderCheck(output) };
  }

  const states = foldFreshness(ledger, events);
  const effectiveCheckout = checkoutRoot ?? root;
  const branchMergeCache = createBranchMergeCache(effectiveCheckout, { contentBudgetMs: BRANCH_COMPARE_MS });
  const worktreeCache = new Map();
  const git = createGitRunner(root);
  const ctx = { git, checkoutRoot: effectiveCheckout, branchMergeCache, worktreeCache, read: createFreshnessReader(root, effectiveCheckout, branchMergeCache, worktreeCache), findRename: createRenameFinder(root, git) };
  const head = await git.available() ? await git.head() : null;
  const at = isoSeconds(now);
  const touched = paths ? new Set(paths.map((path) => String(path).replace(/\\/g, '/').replace(/^\.\//, ''))) : null;

  const counts = emptyCheckCounts();
  const items = [];
  const written = [];
  let checked = 0;
  for (const record of currentAcceptedRecords(ledger)) {
    const state = states.get(record.id);
    if (touched && !await citesChange(ctx, record, state, touched, hunks)) continue;
    if (deadline !== null && Date.now() >= deadline) break;
    checked += 1;

    const baseline = !state.verified;
    const periodic = !baseline && !touched && (state.verified_at === null || now.getTime() - Date.parse(state.verified_at) > config.max_age_days * 86_400_000);
    const entries = await classifyRecord(root, ctx, record, state, { baseline, periodic });
    const event = chooseEvent(entries, state, { baseline, periodic });
    const klass = worstClass(entries);
    counts[klass] += 1;
    if (baseline) counts.baselined += 1;
    else if (periodic) counts.reverified += 1;

    if (event) {
      written.push(buildFreshnessEvent({ recordId: record.id, event, at, head, reason: oneLine(describeEntries(entries)), evidence: entries }));
    }
    if (event || (klass !== 'fresh' && klass !== 'unchecked')) {
      items.push({
        id: record.id,
        type: record.type,
        subject: record.subject,
        class: klass,
        event,
        entries: entries.map((entry) => ({ ...entry, previous_ref: state.refs.get(entry.index) ?? record.evidence[entry.index].ref })),
      });
    }
  }
  counts.written = written.length;

  if (!dryRun && written.length > 0) {
    const appended = await appendFreshnessEvents(root, ledger, events, written);
    if (!appended.ok) return appended;
  }
  // Records outside an incremental check keep their recorded state.
  const after = foldFreshness(ledger, [...events, ...written]);
  const possiblyStale = currentAcceptedRecords(ledger).filter((record) => after.get(record.id).state === 'needs_recheck').map((record) => record.id);
  const output = { ...base, checked, counts, items, possibly_stale: possiblyStale };
  return { ...output, text: renderCheck(output) };
}

// ---------------------------------------------------------------------------
// Recheck

// What a recheck decision depends on: the record, the current verification
// (refs, statuses, fingerprints), and the reviewer settings. An escalated
// record is re-reviewed only when this changes.
function recheckInputHash(record, verification, autoConfig, provider) {
  const context = {
    provider,
    model: autoConfig.ai.model,
    escalation_model: autoConfig.ai.escalation_model,
    low_risk_types: autoConfig.low_risk_types,
    min_confidence: autoConfig.min_confidence,
    high_risk_min_confidence: autoConfig.high_risk_min_confidence,
    verified_evidence_min_confidence: autoConfig.verified_evidence_min_confidence,
  };
  // With the claim off its cited lines, an edit anywhere in the file is new input.
  const evidence = verification.evidence.map(({ index, status, fingerprint, file_fingerprint: file }) =>
    [index, record.evidence[index].ref, status, fingerprint, ...(file ? [file] : [])]);
  const content = { id: record.id, statement: record.statement, evidence };
  return `sha256:${createHash('sha256').update(JSON.stringify({ content, context }), 'utf8').digest('hex')}`;
}

// A cited file that no longer exists does not support the claim any more.
function recheckVerification(verification) {
  return {
    ...verification,
    evidence: verification.evidence.map((entry) => ((entry.kind === 'file' || entry.kind === 'test') && entry.status === 'unverifiable' && entry.reason === FILE_PROBLEMS.missing
      ? { ...entry, status: 'contradicted', reason: 'the cited file no longer exists' }
      : entry)),
  };
}

function recheckEvidenceStage(verification) {
  const contradicted = verification.evidence.filter((entry) => entry.status === 'contradicted');
  if (contradicted.length > 0) {
    return stage('evidence', 'fail', `${contradicted.length} contradicted: ${contradicted.map((entry) => `evidence ${entry.index} (${entry.kind}): ${entry.reason}`).join('; ')}`);
  }
  const verified = verification.evidence.filter((entry) => entry.status === 'verified').length;
  if (verified === 0) return stage('evidence', 'escalate', `no evidence entry could be machine-verified (${verification.evidence.length} unverifiable)`);
  return stage('evidence', 'pass', `${verified} verified, ${verification.evidence.length - verified} unverifiable`);
}

function deferredRecheck(unavailable) {
  return {
    decision: 'defer',
    unavailable,
    result: stage('ai', 'skip', `AI reviewer unavailable until ${unavailable.until} (${unavailable.class}); deferred to the next run`),
    model: null,
    ai: null,
  };
}

// Why a recheck makes no reviewer call right now, or null: the run's call
// budget (auto_review.ai.max_reviews_per_run) is used up, too little of its
// time box is left for a call, or the provider said it is unavailable
// (ai-health.mjs). In each case the record stays needs_recheck
// for the next run: it is never retired, reconfirmed, or escalated for want of
// an answer.
function recheckGate(reviewer, { budget, deadline, aiState }) {
  if (budget.remaining <= 0) return { decision: 'defer', result: stage('ai', 'skip', 'reviewer call budget used up for this run'), model: null, ai: null };
  if (deadline !== null && deadline - Date.now() < minAiCallMs(reviewer.provider)) return timeBoxedRecheck();
  if (aiState.unavailable) return deferredRecheck(aiState.unavailable);
  return null;
}

// A recheck that is not started because the run's time box is over.
function timeBoxedRecheck() {
  return { decision: 'defer', result: stage('ai', 'skip', 'the run time box is used up; deferred to the next run'), model: null, ai: null };
}

// One reviewer answer ({ ok, verdict, model } or a failure; from a single
// review or a batch verdict) as a recheck AI outcome: supports reconfirms
// (high risk needs `threshold`, the confidence that would accept the record
// today), contradicts with at least min_confidence retires, a call the time box
// cut short defers, anything else escalates.
function judgeRecheckAnswer(answer, { highRisk, threshold, config, cutShort = false }) {
  if (answer.unavailable) return deferredRecheck(answer.unavailable);
  if (!answer.ok && cutShort) return timeBoxedRecheck();
  if (!answer.ok) return { decision: 'escalate', result: stage('ai', 'escalate', `AI reviewer failed: ${answer.error}`), model: answer.model, ai: null };
  const { verdict, confidence } = answer.verdict;
  const label = `AI reviewer (${answer.model}) says ${verdict} with confidence ${confidence}`;
  const confident = confidence >= config.min_confidence;
  if (verdict === 'supports' && (!highRisk || confidence >= threshold)) return { decision: 'reconfirm', result: stage('ai', 'pass', label), model: answer.model, ai: answer.verdict };
  if (verdict === 'contradicts' && confident) return { decision: 'retire', result: stage('ai', 'fail', label), model: answer.model, ai: answer.verdict };
  const why = verdict === 'insufficient' ? label : `${label}, below ${verdict === 'supports' ? threshold : config.min_confidence}`;
  return { decision: 'escalate', result: stage('ai', 'escalate', why), model: answer.model, ai: answer.verdict };
}

// The AI stage for one record on its own. Without a reviewer, low risk
// reconfirms on machine verification and high risk escalates, as in Phase 13.
async function recheckAiStage(reviewer, request, { tier, threshold, config, deadline, budget, aiState }) {
  const highRisk = tier === 'high';
  if (reviewer.provider === 'none') {
    return highRisk
      ? { decision: 'escalate', result: stage('ai', 'escalate', 'high risk and no AI reviewer is configured'), model: null, ai: null }
      : { decision: 'reconfirm', result: stage('ai', 'skip', 'no AI reviewer configured; low risk reconfirms on machine verification'), model: null, ai: null };
  }
  const gated = recheckGate(reviewer, { budget, deadline, aiState });
  if (gated) return gated;
  budget.remaining -= 1;
  const answer = await reviewer.review(request, { highRisk, deadline });
  return judgeRecheckAnswer(answer, { highRisk, threshold, config, cutShort: cutShortByDeadline(deadline) });
}

// The doc a batch can show for a record: its first machine-verified file
// evidence that cites lines of a readable doc ({ path, lines, start, end,
// quote }), or, for a ref without a range, the record's `section` of a Markdown
// doc or the one place that holds the stored quote. null when there is none, and the record is reviewed on its own.
async function citedDoc(record, verification, read, stored) {
  for (const [index, entry] of record.evidence.entries()) {
    if (entry.kind !== 'file' || verification.evidence[index]?.status !== 'verified') continue;
    const ref = parseFileRef(entry.ref);
    if (!ref) continue;
    const file = await read(ref.path, record);
    if (file.problem) continue;
    const quote = entry.quote ?? null;
    if (ref.start !== null) return { path: ref.path, lines: fileLines(file.text), start: ref.start, end: ref.end, quote };
    const found = sectionScoped(entry.kind, entrySection(record, stored.evidence[index]), ref.path) ? findSection(file.text, record.section) : null;
    const lines = fileLines(file.text);
    const at = found ?? onlyPlaceOf(lines, quote);
    if (at) return { path: ref.path, lines, start: at.start, end: at.end, quote };
  }
  return null;
}

// The lines that hold `quote`, or null when it is gone, was reworded, or is in
// more than one place: a batch shows one range, and it must be the right one.
function onlyPlaceOf(lines, quote) {
  const at = (part) => {
    const found = quote ? locateQuoteLines(part, quote) : null;
    return found && found.how !== 'fuzzy' ? found : null;
  };
  const place = at(lines);
  return place && !at(lines.slice(0, place.start - 1)) && !at(lines.slice(place.end)) ? place : null;
}

// Everything about one record that does not need the reviewer. Returns
// { final } (a decision already: unchanged, or decided by the evidence, or by
// the absence of a reviewer) or { wait }: the request, the risk tier, the doc a
// batch may show, and `finish(ai)`, which turns the reviewer's outcome into
// the decision.
async function prepareRecheck(root, record, context) {
  const { ledger, policy, autoConfig, reviewer, provider, git, hookState, now, deadline, aiState, read, checkoutRoot, branchMergeCache, worktreeCache } = context;
  const verification = recheckVerification(await verifyRecordEvidence(root, record, { now, git, hookState, checkoutRoot, branchMergeCache, worktreeCache, readFile: (path) => read(path, record) }));
  const hash = recheckInputHash(record, verification, autoConfig, provider);
  const stages = [];
  const retry = context.failedHash === hash ? 1 : undefined;
  const decide = (decision, reason, extra = {}) => ({ decision, reason: oneLine(reason), stages, verification, hash, retry, tier: extra.tier ?? null, model: extra.model ?? null, ai: extra.ai ?? null });

  if (context.escalationHash === hash) return { final: { decision: 'unchanged', hash, verification } };

  const evidence = recheckEvidenceStage(verification);
  stages.push(evidence);
  if (evidence.status === 'fail') return { final: retireOrEscalate(record, decide, `evidence contradicted: ${evidence.detail}`) };
  if (evidence.status === 'escalate') return { final: decide('escalate', evidence.detail) };

  const risk = riskTier(record, policy, autoConfig, { verification });
  const threshold = acceptanceThreshold(autoConfig, verification);
  stages.push(risk.result);
  const related = searchMemoryRecords(ledger, `${record.subject} ${record.statement}`, { limit: 5 }).filter((item) => item.id !== record.id);
  const request = buildReviewRequest(record, verification, related, { maxEvidenceChars: autoConfig.ai.max_evidence_chars });

  const finish = (ai) => {
    stages.push(ai.result);
    if (ai.decision === 'defer') return { decision: 'defer', hash, verification, unavailable: ai.unavailable ?? null };
    const extra = { tier: risk.tier, model: ai.model, ai: ai.ai };
    if (ai.decision === 'retire') return retireOrEscalate(record, decide, `${ai.result.detail}; the current evidence no longer supports the record`, extra);
    if (ai.decision === 'escalate') return decide('escalate', ai.result.detail, extra);
    return decide('reconfirm', `${risk.tier} risk, machine-verified current evidence; ${ai.result.detail}`, extra);
  };
  if (reviewer.provider === 'none') {
    return { final: finish(await recheckAiStage(reviewer, request, { tier: risk.tier, threshold, config: autoConfig, deadline, budget: context.aiBudget, aiState })) };
  }
  // A batch shows one copy of the doc to every record that cites it, so a record
  // whose files are read from another checkout is reviewed on its own.
  const elsewhere = await readsOutsideRoot(root, record, { checkoutRoot, branchMergeCache, worktreeCache });
  return { wait: { request, tier: risk.tier, threshold, finish, cited: elsewhere ? null : await citedDoc(record, verification, read, context.stored) } };
}

// True when the automatic reviewer accepted the record, so the recheck may
// retire it on its own.
export function isAutoRetirable(record) {
  return record.review?.reviewed_by === 'auto';
}

// A retire decision for an `auto`-reviewed record; for any other reviewer the
// same finding escalates to the digest, marked possibly stale.
function retireOrEscalate(record, decide, reason, extra = {}) {
  if (isAutoRetirable(record)) return decide('retire', reason, extra);
  const reviewer = record.review?.reviewed_by ?? 'unknown';
  return decide('escalate', `possibly stale: ${reason}; reviewed by ${reviewer}, so it is escalated to a human instead of retired`, extra);
}

function recheckDetails(result) {
  return {
    decision: result.decision,
    tier: result.tier,
    reason: result.reason,
    stages: result.stages,
    model: result.model,
    ai: result.ai,
    input_hash: result.hash,
    // The second and last try after a failed reviewer call (freshness-state.mjs).
    ...(result.retry ? { retry: result.retry } : {}),
  };
}

// Freshness entries for a reconfirm or escalate event from the verification.
function verificationEntries(record, verification, decision) {
  return verification.evidence.map((entry) => {
    // Without the claim on its old lines, those lines say nothing about it: watch the whole file from now on. An
    // escalation keeps the lines, so restoring them clears the flag.
    const wholeFile = decision === 'reconfirm' ? entry.file_fingerprint : undefined;
    const checkable = entry.status === 'verified' && (entry.kind === 'commit' || typeof entry.fingerprint === 'string');
    return {
      index: entry.index,
      kind: entry.kind,
      class: checkable ? 'fresh' : 'unchecked',
      ref: wholeFile ? parseFileRef(record.evidence[entry.index].ref).path : record.evidence[entry.index].ref,
      fingerprint: wholeFile ?? entry.fingerprint ?? null,
      reason: oneLine(entry.reason),
    };
  });
}

// The `retired` record that retires `record`. Script and workflow records keep
// their type, so the guard and tool lookup warn about the retired command;
// anything else becomes a retired `supersession`. The statement names the
// record and the machine reason, never the AI reviewer's own text.
export function buildRetirement(record, result, now) {
  const at = isoSeconds(now);
  const why = result.stages.find((item) => item.stage === 'evidence')?.status === 'fail'
    ? 'its cited evidence is contradicted by the current project'
    : 'the AI reviewer judged that the current evidence contradicts it';
  return {
    schema_version: record.schema_version,
    id: stableMemoryId('recheck', [record.id, result.hash]),
    type: RETIRABLE_TYPES.has(record.type) ? record.type : 'supersession',
    scope: record.scope,
    subject: record.subject,
    statement: `Retired by automatic recheck: ${why}, so ${record.id} no longer holds. Previously: ${record.statement}`,
    status: 'retired',
    valid_from: at,
    valid_until: null,
    supersedes: [record.id],
    superseded_by: [],
    evidence: record.evidence.map((entry) => {
      const item = { kind: entry.kind, ref: entry.ref };
      if (entry.quote !== undefined && entry.quote !== null) item.quote = entry.quote;
      item.observed_at = at;
      return item;
    }),
    confidence: record.confidence,
    review: {
      state: 'reviewed',
      reviewed_by: 'auto',
      reviewed_at: at,
      verification: storedVerification(result.verification),
      auto_review: { ...recheckDetails(result), decision: 'retire' },
    },
    tags: [...new Set([...(record.tags ?? []), 'auto-recheck'])],
    created_by: 'agent',
    created_at: at,
  };
}

// The auto-review run lock (a run-serialising lock; data is protected by
// memory.lock). Polls until the deadline when `wait` is set. Returns the held
// lock, or null.
async function acquireRecheckLock(root, deadline, wait) {
  for (;;) {
    const lock = await acquireLock(root);
    if (lock) return lock;
    if (!wait || deadline === null || Date.now() + LOCK_POLL_MS >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
  }
}

function emptyRecheckCounts() {
  return { reconfirmed: 0, retired: 0, escalated: 0, unchanged: 0, deferred: 0, failed: 0 };
}

const RECHECK_COUNT_KEYS = Object.freeze({ reconfirm: 'reconfirmed', retire: 'retired', escalate: 'escalated' });

function renderRecheck(output) {
  const lines = [
    `# Project Memory Freshness Recheck${output.dry_run ? ' (dry run)' : ''}`,
    '',
    MEMORY_DATA_NOTICE,
    '',
    ...(output.provider ? [`AI reviewer: ${output.provider === 'none' ? 'none (machine checks only; high-risk records escalate)' : output.provider}.`] : []),
  ];
  if (output.skipped) {
    lines.push('', output.skipped, '');
    return lines.join('\n');
  }
  const { counts } = output;
  if (output.ai_switch) lines.push(`${describeProviderSwitch(output.ai_switch)}.`);
  if (output.ai_unavailable) {
    const { provider, class: failureClass, until } = output.ai_unavailable;
    lines.push(`AI reviewer unavailable: ${provider} until ${until} (${failureClass}); ${counts.deferred} record(s) deferred to a later run, ${output.ai_calls} provider call(s) made. See \`${cliName()} ai status\`.`);
  } else if (Object.keys(output.ai_failures ?? {}).length > 0) {
    lines.push(`Provider calls: ${output.ai_calls}; failed: ${Object.entries(output.ai_failures).map(([failureClass, count]) => `${failureClass} ${count}`).join(', ')}.`);
  }
  if (output.batched?.calls > 0) lines.push(`recheck: ${output.batched.records} record(s) in ${output.batched.calls} batch call(s), up to ${output.ai_concurrency} at a time.`);
  lines.push(`Result: ${counts.reconfirmed} reconfirmed, ${counts.retired} retired, ${counts.escalated} escalated to a human, ${counts.unchanged} already escalated and unchanged, ${counts.deferred} deferred, ${counts.failed} failed.`, '');
  for (const item of output.items) {
    const note = item.error ? ` (not written: ${item.error})` : '';
    lines.push(`- ${item.decision} \`${item.id}\` [${item.type}${item.tier ? `, ${item.tier} risk` : ''}] ${oneLine(item.subject, 120)}: ${item.reason}${item.retired_by ? ` Retired by \`${item.retired_by}\`.` : ''}${note}`);
  }
  if (output.items.length === 0) lines.push('No record needed a recheck.');
  lines.push('', output.dry_run ? 'Dry run: nothing was written.' : `Escalated records are listed by \`${cliName()} review digest\`.`, '');
  return lines.join('\n');
}

// Rechecks needs_recheck records. Options: dryRun, limit (default
// freshness.limit), noAi, deadline (epoch ms), waitForLock (retry the review
// lock until the deadline; the background run uses it), aiBudget (shared
// reviewer call budget from auto-review.mjs createAiBudget; upkeep passes one),
// now, env, fetchImpl, sleep, and context (AI provider injection for tests).
export async function recheckFreshness(root, {
  dryRun = false,
  limit,
  noAi = false,
  deadline = null,
  waitForLock = false,
  now = new Date(),
  env = process.env,
  fetchImpl,
  sleep,
  context: machine,
  aiBudget,
  checkoutRoot = null,
} = {}) {
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 500)) {
    return failure([diagnostic('input.invalid', 'limit', 'must be an integer from 1 to 500')]);
  }
  // A real run holds the review lock before it reads anything, so it decides
  // on what any earlier run has finished writing.
  const lock = dryRun ? null : await acquireRecheckLock(root, deadline, waitForLock);
  if (!dryRun && !lock) {
    const output = { ok: true, dry_run: dryRun, provider: null, items: [], counts: emptyRecheckCounts(), skipped: 'An auto-review or recheck run holds the review lock; nothing was done.' };
    return { ...output, text: renderRecheck(output) };
  }
  try {
    return await recheckLocked(root, { dryRun, limit, noAi, deadline, now, env, fetchImpl, sleep, machine, aiBudget, checkoutRoot });
  } finally {
    if (lock) await releaseLock(lock);
  }
}

async function recheckLocked(root, { dryRun, limit, noAi, deadline, now, env, fetchImpl, sleep, machine, aiBudget, checkoutRoot = null }) {
  const inputs = await loadInputs(root);
  if (!inputs.ok) return inputs;
  const autoConfig = normalizeAutoReviewConfig(inputs.policy.auto_review);
  const ai = noAi ? { ...autoConfig.ai, provider: 'none' } : autoConfig.ai;
  const reviewer = await createAiReviewer(ai, { root, env, ...(fetchImpl ? { fetchImpl } : {}), ...(sleep ? { sleep } : {}), ...(machine ? { context: machine } : {}) });
  const provider = reviewer.provider;
  const budget = aiBudget ?? { remaining: autoConfig.ai.max_reviews_per_run };
  const base = { ok: true, dry_run: dryRun, provider, items: [], counts: emptyRecheckCounts() };
  if (!inputs.config.enabled) {
    const output = { ...base, skipped: 'Freshness checks are disabled (freshness.enabled is false in the policy).' };
    return { ...output, text: renderRecheck(output) };
  }

  let ledger = inputs.ledger;
  let events = inputs.events;
  const states = foldFreshness(ledger, events);
  const pending = currentAcceptedRecords(ledger)
    .filter((record) => states.get(record.id).state === 'needs_recheck')
    .sort((a, b) => Number(Boolean(states.get(a.id).escalation_hash)) - Number(Boolean(states.get(b.id).escalation_hash)));
  const max = limit ?? inputs.config.limit;
  const counts = emptyRecheckCounts();
  const items = [];
  // Set by the first record that finds the provider unavailable; later records
  // that reach the AI stage are deferred without a call.
  const aiState = { unavailable: null };
  const effectiveCheckout = checkoutRoot ?? root;
  const branchMergeCache = createBranchMergeCache(effectiveCheckout, { contentBudgetMs: BRANCH_COMPARE_MS });
  const worktreeCache = new Map();
  const context = {
    policy: inputs.policy,
    autoConfig,
    reviewer,
    provider,
    git: createGitRunner(root),
    hookState: await readHookState(root),
    read: createFreshnessReader(root, effectiveCheckout, branchMergeCache, worktreeCache),
    checkoutRoot: effectiveCheckout,
    branchMergeCache,
    worktreeCache,
    now,
    deadline,
    aiBudget: budget,
    aiState,
  };

  // Everything that needs no reviewer comes first, record by record: a record
  // is either decided here or waits for the reviewer.
  const prepared = [];
  for (const [position, stored] of pending.entries()) {
    if (prepared.length >= max || (deadline !== null && Date.now() >= deadline)) {
      counts.deferred += pending.length - position;
      break;
    }
    const state = states.get(stored.id);
    const record = effectiveRecord(stored, state);
    const prep = await prepareRecheck(root, record, { ...context, ledger, escalationHash: settledEscalationHash(state), failedHash: state.failed_review, stored });
    if (prep.final?.decision === 'unchanged') {
      counts.unchanged += 1;
      continue;
    }
    prepared.push({ stored, record, wait: prep.wait ?? null, decision: prep.final ?? null });
  }

  // Applies one decision: counts it, and writes it unless this is a dry run.
  const settle = async ({ stored, record }, decision) => {
    if (decision.decision === 'defer') {
      counts.deferred += 1;
      if (decision.unavailable) aiState.unavailable ??= decision.unavailable;
      return;
    }
    const item = { id: record.id, type: record.type, subject: record.subject, decision: decision.decision, tier: decision.tier, reason: decision.reason, stages: decision.stages, model: decision.model, written: false };

    if (!dryRun) {
      let written;
      if (decision.decision === 'retire') {
        const retirement = buildRetirement(record, decision, now);
        written = await retireAcceptedRecord(projectReviewQueue(root), stored.id, retirement, { now });
        if (written.ok) item.retired_by = retirement.id;
      } else {
        const event = buildFreshnessEvent({
          recordId: record.id,
          event: decision.decision,
          at: isoSeconds(now),
          head: decision.verification.head,
          reason: decision.reason,
          evidence: verificationEntries(record, decision.verification, decision.decision),
          recheck: recheckDetails(decision),
        });
        written = await appendFreshnessEvents(root, ledger, events, [event]);
        if (written.ok) events = [...events, event];
      }
      if (written.ok) {
        item.written = true;
        if (decision.decision === 'retire') {
          const reloaded = await readMemoryLedger(root);
          if (reloaded.diagnostics.length === 0) ledger = reloaded.records;
        }
      } else {
        item.error = oneLine(written.diagnostics.map((entry) => entry.code).join(', '), 200);
      }
    } else if (decision.decision === 'retire') {
      item.retired_by = buildRetirement(record, decision, now).id;
    }
    if (item.error) counts.failed += 1;
    else counts[RECHECK_COUNT_KEYS[decision.decision]] += 1;
    items.push(item);
  };

  // Decisions are applied in the order of `pending`, as a one-at-a-time run
  // would apply them, as soon as a record and all before it are decided.
  let applied = 0;
  const applyDecided = async () => {
    while (applied < prepared.length && prepared[applied].decision) {
      await settle(prepared[applied], prepared[applied].decision);
      applied += 1;
    }
  };

  const calls = { batches: 0, records: 0 };
  const aloneOutcome = async (entry) => ({
    entry,
    ai: await recheckAiStage(reviewer, entry.wait.request, { tier: entry.wait.tier, threshold: entry.wait.threshold, config: autoConfig, deadline, budget, aiState }),
  });
  const timeBoxed = () => deadline !== null && Date.now() >= deadline;

  // One batched call for members that cite the same doc. A member the answer
  // gave no usable verdict for, or all of them when the answer was malformed
  // or failed, is reviewed on its own; an unavailable provider (or an
  // exhausted budget) defers them all.
  const runBatch = async ({ doc, lines, members }) => {
    const gated = recheckGate(reviewer, { budget, deadline, aiState });
    if (gated) return members.map(({ entry }) => ({ entry, ai: gated }));
    budget.remaining -= 1;
    let called = false;
    const answer = await reviewBatch(reviewer, {
      doc,
      lines,
      candidates: members.map(({ entry, start, end, quote }) => ({
        id: entry.record.id, type: entry.record.type, subject: entry.record.subject, statement: entry.record.statement, quote, start, end, section: entry.record.section ?? null,
      })),
    }, { maxChars: autoConfig.ai.batch_max_chars, deadline, highRisk: members.some(({ entry }) => entry.wait.tier === 'high'), onCall: () => { called = true; } });
    if (called) calls.batches += 1;
    if (answer.unavailable) {
      aiState.unavailable ??= answer.unavailable;
      return members.map(({ entry }) => ({ entry, ai: deferredRecheck(answer.unavailable) }));
    }
    if (!answer.ok && cutShortByDeadline(deadline)) return members.map(({ entry }) => ({ entry, ai: timeBoxedRecheck() }));
    const outcomes = [];
    const alone = [];
    for (const { entry } of members) {
      const verdict = answer.ok ? answer.verdicts.get(entry.record.id) : undefined;
      if (!verdict) {
        alone.push(entry);
        continue;
      }
      calls.records += 1;
      outcomes.push({ entry, ai: judgeRecheckAnswer({ ok: true, verdict, model: answer.model }, { highRisk: entry.wait.tier === 'high', threshold: entry.wait.threshold, config: autoConfig }) });
    }
    for (const entry of alone) outcomes.push(await aloneOutcome(entry));
    return outcomes;
  };

  const runJob = async (job) => {
    if (timeBoxed()) return (job.members ?? [{ entry: job.alone }]).map(({ entry }) => ({ entry, ai: timeBoxedRecheck() }));
    const outcomes = job.alone ? [await aloneOutcome(job.alone)] : await runBatch(job);
    // Known at once, so a job that has not started makes no call on a provider
    // that has said it is out.
    for (const { ai } of outcomes) if (ai.decision === 'defer' && ai.unavailable) aiState.unavailable ??= ai.unavailable;
    return outcomes;
  };

  // The jobs: records that wait for the reviewer, grouped by the doc they
  // cite (splitIntoBatches packs each doc's records in line order up to
  // ai.batch_size and ai.batch_max_chars); a record with no doc to show, or
  // alone in its batch, is reviewed on its own. batch_size 1 batches nothing.
  const jobs = [];
  const groups = new Map();
  for (const entry of prepared) {
    if (!entry.wait) continue;
    const { cited } = entry.wait;
    if (!cited || autoConfig.ai.batch_size < 2) {
      jobs.push({ alone: entry });
      continue;
    }
    if (!groups.has(cited.path)) {
      const group = { doc: cited.path, lines: cited.lines, members: [] };
      groups.set(cited.path, group);
      jobs.push({ group });
    }
    groups.get(cited.path).members.push({ entry, start: cited.start, end: cited.end, quote: cited.quote, section: entry.record.section ?? null });
  }
  const ordered = jobs.flatMap((job) => {
    if (!job.group) return [job];
    const { batches, singles } = splitIntoBatches(job.group.lines, job.group.members, { batchSize: autoConfig.ai.batch_size, maxChars: autoConfig.ai.batch_max_chars });
    return [...batches.map((members) => ({ doc: job.group.doc, lines: job.group.lines, members })), ...singles.map((member) => ({ alone: member.entry }))];
  });
  await applyDecided();
  await runOrdered(ordered, {
    concurrency: autoConfig.ai.concurrency,
    run: runJob,
    apply: async (_job, outcomes) => {
      for (const { entry, ai } of outcomes) entry.decision = entry.wait.finish(ai);
      await applyDecided();
    },
  });
  await applyDecided();
  const output = {
    ...base,
    items,
    counts,
    ai_calls: reviewer.calls,
    // Records whose verdict came from a call that judged several at once, and
    // how many such calls were made.
    batched: { calls: calls.batches, records: calls.records },
    ai_concurrency: autoConfig.ai.concurrency,
    ai_failures: reviewer.failures,
    ...summarizeProviders(reviewer),
    provider: reviewer.provider,
    ...(aiState.unavailable ? { ai_unavailable: summarizeUnavailable(aiState.unavailable) } : {}),
  };
  return { ...output, text: renderRecheck(output) };
}

// ---------------------------------------------------------------------------
// Status (read-only; CLI `freshness status` and MCP `mnema_freshness_status`)

// The recorded state plus a dry-run check of what a check would find now.
// Never writes.
export async function freshnessStatus(root, { now = new Date() } = {}) {
  const inputs = await loadInputs(root);
  if (!inputs.ok) return inputs;
  const summary = summarizeFreshness(inputs.ledger, foldFreshness(inputs.ledger, inputs.events), { now, maxAgeDays: inputs.config.max_age_days });
  const preview = await checkFreshness(root, { dryRun: true, now });
  if (!preview.ok) return preview;
  const { ok: _ok, text: previewText, ...check } = preview;
  const lines = [
    '# Project Memory Freshness Status',
    '',
    MEMORY_DATA_NOTICE,
    '',
    `Freshness checks are ${inputs.config.enabled ? 'enabled' : 'disabled'}; hook trigger: ${inputs.config.trigger.join(', ') || 'none'}; automatic recheck: ${inputs.config.auto_recheck ? 'on' : 'off'}; re-verify after ${inputs.config.max_age_days} days.`,
    `Recorded: ${summary.possibly_stale.length} of ${summary.current} current record(s) may be stale (${summary.escalated.length} escalated to a human), ${summary.unverified} never verified, ${summary.overdue} due for re-verification. Last check: ${summary.last_check_at ?? 'never'}.`,
    '',
  ];
  for (const item of summary.possibly_stale) lines.push(`- possibly stale \`${item.id}\` [${item.type}] ${oneLine(item.subject, 120)} (since ${item.since}): ${item.reason}`);
  if (summary.possibly_stale.length > 0) lines.push('');
  lines.push('## What A Check Would Find Now', '', ...previewText.split('\n').slice(4));
  return { ok: true, config: inputs.config, recorded: summary, check, text: `${lines.join('\n').trimEnd()}\n` };
}

export function freshnessPayload(result) {
  const { ok: _ok, text: _text, ...payload } = result;
  return payload;
}

// ---------------------------------------------------------------------------
// Hook trigger and background run

// [base, head] or [head] from `<sha>..<sha>` or `<sha>`; null when it is anything else.
function commitRange(value) {
  const ids = String(value ?? '').split('..');
  return ids.length <= 2 && ids.every((id) => /^[0-9a-f]{40,64}$/.test(id)) ? ids : null;
}

// Starts `mnema freshness check --background --head` detached when the
// policy enables the post-commit trigger. Returns at once; the child is
// time-boxed by freshness.timeout_ms and logs to hook.log.
export async function triggerFreshness(root, event, { spawnImpl = spawn, env = process.env } = {}) {
  if (event !== 'post-commit' && event !== 'post-merge') return { triggered: false, reason: 'event has no freshness trigger' };
  const policy = await loadPolicy(root);
  if (!policy.ok) return { triggered: false, reason: 'policy is invalid' };
  const config = normalizeFreshnessConfig(policy.policy.freshness);
  if (!config.enabled) return { triggered: false, reason: 'freshness.enabled is false' };
  if (!config.trigger.includes('post-commit')) return { triggered: false, reason: 'freshness.trigger does not include post-commit' };

  // Taken now: a second pull could move HEAD and ORIG_HEAD before the detached run reads them.
  const range = await headChangeRange(root, { postMerge: event === 'post-merge' }).catch(() => []);
  const child = spawnImpl(process.execPath, [CLI_PATH, 'freshness', 'check', '--root', root, '--head', '--background'], {
    cwd: root,
    detached: true,
    stdio: 'ignore',
    env: { ...env, MNEMA_FRESHNESS_EVENT: event, MNEMA_FRESHNESS_RANGE: range.join('..') },
  });
  child.on?.('error', () => {});
  child.unref?.();
  return { triggered: true, reason: `started background freshness check (${event})` };
}

// The background run behind the trigger: an incremental check of the records
// whose evidence touches the paths HEAD changed (or a full check without
// `head`), then, with freshness.auto_recheck, a recheck of whatever needs one
// and a digest refresh. Time-boxed by freshness.timeout_ms. Returns a one-line
// summary for hook.log.
export async function runBackgroundFreshness(root, { head = true, now = new Date(), env = process.env } = {}) {
  const policy = await loadPolicy(root);
  if (!policy.ok) return { ok: false, summary: `policy invalid: ${policy.diagnostics.map((item) => item.code).join(', ')}` };
  const config = normalizeFreshnessConfig(policy.policy.freshness);
  const deadline = Date.now() + config.timeout_ms;

  let paths = null;
  let hunks = null;
  if (head) {
    let range;
    try {
      range = commitRange(env.MNEMA_FRESHNESS_RANGE) ?? await headChangeRange(root, { postMerge: env.MNEMA_FRESHNESS_EVENT === 'post-merge' });
      paths = await headChangedPaths(root, { range });
    } catch (error) {
      return { ok: false, summary: `freshness check skipped: could not read the HEAD commit (${oneLine(error.message, 120)})` };
    }
    // Without the commit's line hunks every changed file counts as changed
    // throughout, as before.
    // They describe this range only, so a full check (no path list) must not use them.
    hunks = paths && await headChangedHunks(root, { range }).catch(() => null);
  }
  const check = await checkFreshness(root, { paths, hunks, deadline, now });
  if (!check.ok) return { ok: false, summary: `freshness check failed: ${check.diagnostics.map((item) => item.code).join(', ')}` };
  if (check.skipped) return { ok: true, summary: 'freshness check skipped: disabled in the policy' };
  const { counts } = check;
  let summary = `freshness check (${check.mode}): ${check.checked} checked, ${counts.moved} re-anchored, ${counts.changed} changed, ${counts.gone} gone; ${check.possibly_stale.length} possibly stale`;

  if (config.auto_recheck && check.possibly_stale.length > 0) {
    const recheck = await recheckFreshness(root, { deadline, waitForLock: true, now, env });
    if (!recheck.ok) summary += `; recheck failed: ${recheck.diagnostics.map((item) => item.code).join(', ')}`;
    else if (recheck.skipped) summary += '; recheck skipped: the review lock stayed busy';
    else {
      const digest = await reviewDigest(root, { now });
      summary += `; recheck (${recheck.provider}): ${recheck.counts.reconfirmed} reconfirmed, ${recheck.counts.retired} retired, ${recheck.counts.escalated} escalated, ${recheck.counts.deferred} deferred${digest.ok ? '; digest refreshed' : ''}`;
    }
  }
  return { ok: true, summary };
}

// The one-line note the session-start hook shows, or null.
export function staleNote(count) {
  if (count === 0) return null;
  return `${count} ${count === 1 ? 'memory' : 'memories'} may be stale (cited evidence changed after review; labeled POSSIBLY STALE). \`${cliName()} freshness recheck\` rechecks them.`;
}

