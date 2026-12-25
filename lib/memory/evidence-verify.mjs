// Deterministic machine verification of memory evidence. Each evidence entry
// is checked against the project as it is now and gets one status:
//
// - verified: the cited source exists and says what the entry claims
// - unverifiable: a machine cannot check it (url, conversation, a missing or
//   outside-the-root file, no git, no captured session source)
// - contradicted: the source exists and disagrees (a quote that is not there,
//   a line range past the end of the file, a commit that does not exist or
//   does not touch the claimed paths, test counts that do not match)
//
// No model or network call is involved. Files are read only inside the project
// root (symlinks are resolved first), at most VERIFY_LIMITS.fileBytes each, and
// git runs without a shell on validated commit ids. The result carries a
// sha256 fingerprint of each cited file or line range and the HEAD commit, so a
// later freshness check can tell whether the cited content changed.
//
// Per-kind rules are documented in project-memory-model.md (Evidence
// Verification).
import { createHash } from 'node:crypto';
import { execFile as execFileCallback } from 'node:child_process';
import { readFile, realpath, stat } from 'node:fs/promises';
import { basename, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { EXISTS_ONLY_REASONS } from './schema.mjs';
import { readHookState, transcriptPathForLabel } from './hook-state.mjs';
import { createContentBudget, getBranchMergeState, gitTreeFileExists, isRegisteredRepoWorktree, isUncommittedIn, isWorktreeHeadLanded, readGitBlob } from './git-provenance.mjs';
import { parseTranscript, readTranscriptTail, TRANSCRIPT_TAIL_BYTES } from './transcript.mjs';
import { parseValidationOutput } from './importers/tests.mjs';
import { SAFE_GIT_FLAGS, safeGitEnv } from './git-provenance.mjs';

const execFile = promisify(execFileCallback);

export const VERIFY_LIMITS = Object.freeze({
  fileBytes: 2 * 1024 * 1024,
  quoteWindowLines: 5,
  // How far past the cited lines the reviewer's excerpt may reach to show a
  // whole quote (see quoteExcerpt).
  excerptWindowLines: 25,
  // Lines of surrounding document always included either side of the cited
  // range. A stored quote is a short fragment, so an excerpt widened only
  // until it contains that fragment is often the single cited line with no
  // antecedent ("so do not delete it, and never read it as the live route"),
  // and the reviewer rightly answers "insufficient" to a statement the
  // document does establish one line earlier.
  excerptContextLines: 8,
  excerptChars: 2000,
  gitTimeoutMs: 10000,
  claimedPaths: 20,
});

const COMMIT_REF = /^([0-9a-f]{7,64})(?::(.+))?$/i;
const TRANSCRIPT_REF = /^transcript:([A-Za-z0-9._-]{1,64})(?::\d+)?$/;
const TEST_COUNT_QUOTE = /^pass (\d+) fail (\d+)$/;
const PROVENANCE_QUOTE = /^referenced by (\S+)$/;

// ---------------------------------------------------------------------------
// Small helpers

export function normalizeText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

export function sha256Fingerprint(text) {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

function outcome(status, reason, { fingerprint = null, excerpt = '', fileFingerprint } = {}) {
  return { status, reason, fingerprint, excerpt: excerpt.slice(0, VERIFY_LIMITS.excerptChars), ...(fileFingerprint ? { file_fingerprint: fileFingerprint } : {}) };
}

// Splits file text into lines without the empty element a final newline adds.
export function fileLines(text) {
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines.at(-1) === '') lines.pop();
  return lines;
}

// Parses a file or test ref: `path`, `path:12`, `path:12-20`, `path#L12`, or
// `path#L12-L20`. Returns null for refs that are not project-relative paths
// (absolute, URLs, `..` segments) or have an inverted line range.
export function parseFileRef(ref) {
  let value = String(ref ?? '').trim().replace(/\\/g, '/');
  let start = null;
  let end = null;
  const anchor = value.match(/#L(\d+)(?:-L?(\d+))?$/);
  const suffix = anchor ? null : value.match(/:(\d+)(?:-(\d+))?$/);
  const range = anchor ?? suffix;
  if (range) {
    start = Number(range[1]);
    end = range[2] === undefined ? start : Number(range[2]);
    value = value.slice(0, range.index);
  }
  value = value.replace(/#.*$/, '');
  while (value.startsWith('./')) value = value.slice(2);
  if (value === '' || value.includes('://') || value.includes('\0') || value.startsWith('/') || /^[A-Za-z]:/.test(value)) return null;
  if (value.split('/').includes('..')) return null;
  if (start !== null && (start < 1 || end < start)) return null;
  return { path: value, start, end };
}

// Reads a project file, refusing anything that resolves outside the root.
// Returns { text } or { problem } with a short reason.
export async function readRootFile(root, path) {
  let real;
  try {
    real = await realpath(resolve(root, path));
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return { problem: 'missing' };
    throw error;
  }
  const realRoot = await realpath(root);
  if (real !== realRoot && !real.startsWith(`${realRoot}${sep}`)) return { problem: 'outside' };
  const info = await stat(real);
  if (info.isDirectory()) return { problem: 'directory' };
  if (!info.isFile()) return { problem: 'special' };
  if (info.size > VERIFY_LIMITS.fileBytes) return { problem: 'too_large' };
  return { text: await readFile(real, 'utf8') };
}

export const FILE_PROBLEMS = Object.freeze({
  missing: 'cited file does not exist',
  outside: 'cited file resolves outside the project root',
  directory: 'cited path is a directory, not a file',
  special: 'cited path is not a regular file',
  too_large: `cited file is larger than ${VERIFY_LIMITS.fileBytes} bytes`,
});

// Where the quote appears: 'near' the cited lines, elsewhere in the 'file',
// or null when it is not there.
export function locateQuote(lines, quote, start, end) {
  const needle = normalizeText(quote);
  if (needle === '') return 'file';
  if (start !== null) {
    const from = Math.max(0, start - 1 - VERIFY_LIMITS.quoteWindowLines);
    const to = Math.min(lines.length, end + VERIFY_LIMITS.quoteWindowLines);
    if (normalizeText(lines.slice(from, to).join('\n')).includes(needle)) return 'near';
  }
  return normalizeText(lines.join('\n')).includes(needle) ? 'file' : null;
}

function escapePattern(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function recordIdentifiers(record) {
  const text = `${record?.subject ?? ''} ${record?.statement ?? ''}`;
  const names = [...text.matchAll(/`([^`\n]+)`/g)].map((match) => normalizeText(match[1]));
  for (const [word] of text.matchAll(/--[\w-]+|(?:\.{1,2}\/)?[\w$-]+(?:[./][\w$-]+)*/g)) {
    if (/^--|[_./]|[a-z0-9][A-Z]/.test(word)) names.push(word);
  }
  return [...new Set(names.filter(Boolean))];
}

function identifierPattern(name) {
  return new RegExp(`(?<![\\w$-])${escapePattern(name)}(?![\\w$-])`);
}

function excerptWindow(lines, start, end, budget, matchOffset = 0) {
  const context = VERIFY_LIMITS.excerptContextLines;
  const before = lines.slice(Math.max(0, start - context), start).join('\n');
  const after = lines.slice(end + 1, end + 1 + context).join('\n');
  const focus = lines.slice(start, end + 1).join('\n').slice(Math.max(0, matchOffset - Math.floor(budget / 4)));
  const prefixSize = Math.min(Math.floor(budget / 4), Math.max(0, budget - focus.length));
  const prefix = before && prefixSize > 0 ? `${before}\n`.slice(-prefixSize) : '';
  return `${prefix}${focus}${after ? `\n${after}` : ''}`.slice(0, budget);
}

function mentionedExcerpt(lines, record) {
  const scores = new Float64Array(lines.length);
  const patterns = recordIdentifiers(record).map(identifierPattern);
  for (const pattern of patterns) {
    const hits = [];
    for (const [index, line] of lines.entries()) if (pattern.test(line)) hits.push(index);
    // An occurrence of a rare name is a stronger signal than a repeated one.
    for (const index of hits) scores[index] += 1 / hits.length;
  }
  const centers = [];
  const width = 2 * VERIFY_LIMITS.excerptContextLines + 1;
  while (centers.length < 3) {
    let best = -1;
    for (const [index, score] of scores.entries()) {
      if (score > (scores[best] ?? 0)) best = index;
    }
    if (best === -1) break;
    centers.push(best);
    scores.fill(0, Math.max(0, best - width), best + width + 1);
  }
  if (centers.length === 0) return lines.slice(0, 40).join('\n');
  const gap = '\n...\n';
  const budget = Math.floor((VERIFY_LIMITS.excerptChars - (centers.length - 1) * gap.length) / centers.length);
  return centers.sort((a, b) => a - b).map((index) => {
    // A long line is cut around the name that selected it.
    const column = Math.min(...patterns.map((pattern) => lines[index].search(pattern)).filter((at) => at >= 0));
    return excerptWindow(lines, index, index, budget, column);
  }).join(gap);
}

function citedExcerpt(lines, quote, record) {
  const needle = normalizeText(quote);
  if (!needle) return mentionedExcerpt(lines, record);
  const match = new RegExp(needle.split(' ').map(escapePattern).join('\\s+')).exec(lines.join('\n'));
  if (!match) return lines.slice(0, 40).join('\n');
  const preceding = match.input.slice(0, match.index);
  const start = preceding.split('\n').length - 1;
  const end = start + match[0].split('\n').length - 1;
  return excerptWindow(lines, start, end, VERIFY_LIMITS.excerptChars, match.index - preceding.lastIndexOf('\n') - 1);
}

// The excerpt the AI reviewer reads: the cited lines, plus
// VERIFY_LIMITS.excerptContextLines of surrounding document either side so a
// one-line citation keeps its antecedent, widened further (up to
// excerptWindowLines) if the stored quote still runs past that window. The
// cited range alone cuts a quote that runs past its last cited line in half,
// and the reviewer then reports the tail "unverified" (pilot: two of ten
// sampled escalations); with no context either side it reports the whole
// statement unestablished (pilot phase 25: the dominant escalation cause).
export function quoteExcerpt(lines, quote, start, end, record = null) {
  if (start === null) return citedExcerpt(lines, quote, record);
  const context = VERIFY_LIMITS.excerptContextLines;
  let from = Math.max(0, start - 1 - context);
  let to = Math.min(lines.length, end + context);
  const needle = normalizeText(quote ?? '');
  if (needle === '') return lines.slice(from, to).join('\n');
  const floor = Math.max(0, start - 1 - VERIFY_LIMITS.excerptWindowLines);
  const ceiling = Math.min(lines.length, end + VERIFY_LIMITS.excerptWindowLines);
  while (!normalizeText(lines.slice(from, to).join('\n')).includes(needle) && (from > floor || to < ceiling)) {
    if (to < ceiling) to += 1;
    else from -= 1;
  }
  return lines.slice(from, to).join('\n');
}

// ---------------------------------------------------------------------------
// File and test evidence

// Cached per-run branch merge-state lookup against `checkoutRoot`. All lookups
// share one time budget (git-provenance.mjs), so pass one cache to everything
// that runs in a hook. `contentBudgetMs` raises it for background work.
export function createBranchMergeCache(checkoutRoot, { contentBudgetMs } = {}) {
  const cache = new Map();
  const contentBudget = createContentBudget(contentBudgetMs);
  return (branch) => {
    if (typeof branch !== 'string' || branch.trim() === '' || !checkoutRoot) {
      return Promise.resolve({ branch: branch ?? null, currentBranch: null, exists: false, merged: false, branchOnly: false });
    }
    const key = branch.trim();
    if (!cache.has(key)) cache.set(key, getBranchMergeState(checkoutRoot, key, { contentBudget }));
    return cache.get(key);
  };
}

// The time background work gives to comparing branches.
export const BRANCH_COMPARE_MS = 15_000;

// The branches named by `items` (records or attempts) that exist and are not
// merged into the cache's checkout.
export async function unmergedBranches(items, branchMergeCache) {
  const names = [...new Set((items ?? []).map((item) => item?.origin_branch).filter(Boolean))];
  const states = await Promise.all(names.map((name) => branchMergeCache(name)));
  return new Set(names.filter((_name, index) => states[index].branchOnly));
}

async function isDirectoryOnDisk(dir) {
  if (typeof dir !== 'string' || dir.trim() === '') return false;
  try {
    return (await stat(dir)).isDirectory();
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

// Reads `relPath` from git tree `refs/heads/${branch}:${relPath}` under `gitRoot`.
export function readGitBranchFile(gitRoot, branch, relPath) {
  if (!gitRoot || typeof branch !== 'string' || branch.trim() === '') return { problem: 'missing' };
  const clean = branch.trim();
  const qualifiedRef = clean.startsWith('refs/heads/') ? clean : `refs/heads/${clean}`;
  if (!gitTreeFileExists(gitRoot, qualifiedRef, relPath)) return { problem: 'missing' };
  const blob = readGitBlob(gitRoot, qualifiedRef, relPath);
  if (blob === null) return { problem: 'missing' };
  if (Buffer.byteLength(blob, 'utf8') > VERIFY_LIMITS.fileBytes) return { problem: 'too_large' };
  return { text: blob };
}

// Resolves a cited file for `record`:
// - If `origin_branch` is already merged into HEAD, reads from `root`; only a
//   file `root` does not have and that is still uncommitted in the registered
//   `origin_worktree` is read there (a new branch without commits looks merged).
// - Without `origin_branch` (a detached worktree), the same when the worktree's
//   commit is part of HEAD and the file is committed there.
// - Otherwise (unmerged or no `origin_branch`): registered `origin_worktree`
//   -> `checkoutRoot` (when `currentBranch === origin_branch`) -> `root` ->
//   `refs/heads/${origin_branch}` git blob (when `exists && !merged`).
export async function readEvidenceFile(root, relPath, {
  record = null,
  checkoutRoot = root,
  branchMergeCache = null,
  worktreeCache = null,
  readDir = readRootFile,
  readBranch = readGitBranchFile,
} = {}) {
  const effectiveCheckout = checkoutRoot ?? root;
  const branch = typeof record?.origin_branch === 'string' && record.origin_branch.trim() !== ''
    ? record.origin_branch.trim()
    : null;
  const getBranchState = branchMergeCache ?? createBranchMergeCache(effectiveCheckout);
  const mergeState = branch ? await getBranchState(branch) : null;

  const worktree = record?.origin_worktree && await isRegisteredRepoWorktree(root, record.origin_worktree, { cache: worktreeCache })
    ? record.origin_worktree
    : null;

  if (mergeState?.merged && mergeState.currentBranch !== branch) {
    const merged = await readDir(root, relPath);
    return merged.problem === 'missing' && worktree && await isUncommittedIn(worktree, relPath)
      ? readDir(worktree, relPath)
      : merged;
  }

  if (worktree && !branch && await isWorktreeHeadLanded(effectiveCheckout, worktree) && !await isUncommittedIn(worktree, relPath)) {
    return readDir(root, relPath);
  }

  if (worktree) {
    const wtFile = await readDir(record.origin_worktree, relPath);
    if (!wtFile.problem || wtFile.problem !== 'missing') return wtFile;
  }

  if (
    branch
    && mergeState?.currentBranch === branch
    && effectiveCheckout
    && effectiveCheckout !== root
    && effectiveCheckout !== record?.origin_worktree
    && await isDirectoryOnDisk(effectiveCheckout)
    && await isRegisteredRepoWorktree(root, effectiveCheckout, { cache: worktreeCache })
  ) {
    const coFile = await readDir(effectiveCheckout, relPath);
    if (!coFile.problem || coFile.problem !== 'missing') return coFile;
  }

  // The checked-out copy is another branch's: this record's own branch comes first.
  if (mergeState?.branchOnly) {
    const branchFile = await readBranch(effectiveCheckout, branch, relPath);
    if (branchFile.problem !== 'missing') return branchFile;
  }

  const rootFile = await readDir(root, relPath);
  if (!rootFile.problem || rootFile.problem !== 'missing') return rootFile;

  if (branch && mergeState?.exists && !mergeState?.merged) {
    return readBranch(effectiveCheckout, branch, relPath);
  }
  return rootFile;
}

// True when readEvidenceFile may read this record's files somewhere other than
// `root`: from its unmerged branch, its worktree, or the session's checkout.
export async function readsOutsideRoot(root, record, { checkoutRoot = root, branchMergeCache, worktreeCache = null }) {
  const branch = record.origin_branch?.trim();
  const state = branch ? await branchMergeCache(branch) : null;
  if (state?.branchOnly) return true;
  if (state && state.currentBranch === branch && resolve(checkoutRoot) !== resolve(root)) return true;
  if (state?.merged) return false;
  return Boolean(record.origin_worktree) && resolve(record.origin_worktree) !== resolve(root)
    && isRegisteredRepoWorktree(root, record.origin_worktree, { cache: worktreeCache });
}

// Scripts importer evidence cites an owning doc with the provenance quote
// `referenced by <script>`: the doc must exist and the script must name it.
async function verifyProvenanceQuote(root, parsed, referrer, fingerprint, excerpt, readFileFn) {
  const source = parseFileRef(referrer);
  if (!source) return outcome('unverifiable', 'provenance quote names a path outside the project', { fingerprint });
  const file = await readFileFn(source.path);
  if (file.problem) return outcome('unverifiable', `referring file: ${FILE_PROBLEMS[file.problem]}`, { fingerprint });
  const mentioned = file.text.includes(parsed.path) || file.text.includes(basename(parsed.path));
  return mentioned
    ? outcome('verified', 'cited file exists and the referring file names it', { fingerprint, excerpt })
    : outcome('contradicted', 'the referring file does not name the cited file', { fingerprint });
}

async function readCitedLines(root, evidence, readFileFn) {
  const parsed = parseFileRef(evidence.ref);
  if (!parsed) return { result: outcome('unverifiable', 'ref is not a project-relative path') };
  const file = await readFileFn(parsed.path);
  if (file.problem) return { result: outcome('unverifiable', FILE_PROBLEMS[file.problem]) };
  const lines = fileLines(file.text);
  if (parsed.start !== null && parsed.end > lines.length) {
    return {
      result: outcome('contradicted', `cited lines ${parsed.start}-${parsed.end} are past the end of the file (${lines.length} lines)`),
    };
  }
  return { parsed, text: file.text, lines };
}

function makeEvidenceReader(root, { record = null, checkoutRoot = root, branchMergeCache = null, worktreeCache = null, readFile = null } = {}) {
  if (typeof readFile === 'function') return readFile;
  if (!record?.origin_worktree && !record?.origin_branch) return (relPath) => readRootFile(root, relPath);
  return (relPath) => readEvidenceFile(root, relPath, { record, checkoutRoot, branchMergeCache, worktreeCache });
}

export async function verifyFileEvidence(root, evidence, opts = {}) {
  const readFileFn = makeEvidenceReader(root, opts);
  const cited = await readCitedLines(root, evidence, readFileFn);
  if (cited.result) return cited.result;
  const { parsed, text, lines } = cited;
  const fingerprint = sha256Fingerprint(parsed.start === null ? text : lines.slice(parsed.start - 1, parsed.end).join('\n'));
  const excerpt = quoteExcerpt(lines, evidence.quote, parsed.start, parsed.end, opts.record);

  // Set when nothing shows that the claim is still on the cited lines.
  const fileFingerprint = parsed.start === null ? undefined : sha256Fingerprint(text);
  if (evidence.quote === undefined || evidence.quote === null) {
    return outcome('verified', parsed.start === null ? EXISTS_ONLY_REASONS.file : EXISTS_ONLY_REASONS.lines, { fingerprint, excerpt, fileFingerprint });
  }
  const provenance = normalizeText(evidence.quote).match(PROVENANCE_QUOTE);
  if (provenance) return verifyProvenanceQuote(root, parsed, provenance[1], fingerprint, excerpt, readFileFn);

  const found = locateQuote(lines, evidence.quote, parsed.start, parsed.end);
  if (!found) return outcome('contradicted', 'quoted text does not appear in the cited file', { fingerprint });
  const onItsLines = parsed.start !== null && normalizeText(lines.slice(parsed.start - 1, parsed.end).join('\n')).includes(normalizeText(evidence.quote));
  let reason = 'quote found in the cited file';
  if (found === 'near') reason = 'quote found at the cited lines';
  else if (parsed.start !== null) reason = 'quote found in the file, away from the cited lines';
  return outcome('verified', reason, { fingerprint, excerpt, fileFingerprint: onItsLines ? undefined : fileFingerprint });
}

export async function verifyTestEvidence(root, evidence, opts = {}) {
  const readFileFn = makeEvidenceReader(root, opts);
  const cited = await readCitedLines(root, evidence, readFileFn);
  if (cited.result) return cited.result;
  const { parsed, text, lines } = cited;
  const fingerprint = sha256Fingerprint(text);
  const excerpt = quoteExcerpt(lines, evidence.quote, parsed.start, parsed.end, opts.record);

  if (evidence.quote === undefined || evidence.quote === null) {
    return outcome('verified', 'test output file exists', { fingerprint, excerpt });
  }
  const counts = normalizeText(evidence.quote).match(TEST_COUNT_QUOTE);
  if (counts) {
    const parsedCounts = parseValidationOutput(text).counts;
    const pass = parsedCounts.pass ?? null;
    const fail = parsedCounts.fail ?? null;
    if (pass === Number(counts[1]) && (fail ?? 0) === Number(counts[2])) {
      return outcome('verified', 'parsed pass and fail counts match the quote', { fingerprint, excerpt: `pass ${pass} fail ${fail ?? 0}` });
    }
    return outcome('contradicted', `parsed counts (pass ${pass ?? 'none'}, fail ${fail ?? 'none'}) do not match the quote`, { fingerprint });
  }
  const found = locateQuote(lines, evidence.quote, parsed.start, parsed.end);
  if (!found) return outcome('contradicted', 'quoted text does not appear in the test output', { fingerprint });
  return outcome('verified', found === 'near' ? 'quote found at the cited lines of the test output' : 'quote found in the test output', { fingerprint, excerpt });
}

// ---------------------------------------------------------------------------
// Commit evidence

// Git access for one verification run, cached. Every method fails soft: a
// missing git binary or a non-repository makes `available` false.
// Paths per `git log` in lastCommitTimes, to stay under the argv size limit.
const TIME_CHUNK = 400;

export function createGitRunner(root) {
  const cache = new Map();
  async function run(args) {
    const { stdout } = await execFile('git', [...SAFE_GIT_FLAGS, '-c', 'core.quotePath=false', ...args], { env: safeGitEnv(),
      cwd: root,
      timeout: VERIFY_LIMITS.gitTimeoutMs,
      maxBuffer: 8 * 1024 * 1024,
    });
    return stdout;
  }
  function cached(key, compute) {
    if (!cache.has(key)) cache.set(key, compute());
    return cache.get(key);
  }
  const available = () => cached('available', async () => {
    try {
      return (await run(['rev-parse', '--is-inside-work-tree'])).trim() === 'true';
    } catch {
      return false;
    }
  });
  return {
    available,
    head: () => cached('head', async () => {
      try {
        return (await run(['rev-parse', 'HEAD'])).trim() || null;
      } catch {
        return null;
      }
    }),
    shallow: () => cached('shallow', async () => {
      try {
        return (await run(['rev-parse', '--is-shallow-repository'])).trim() === 'true';
      } catch {
        return false;
      }
    }),
    exists: (sha) => cached(`exists:${sha}`, async () => {
      try {
        await run(['cat-file', '-e', `${sha}^{commit}`]);
        return true;
      } catch (error) {
        if (typeof error.code === 'number') return false;
        throw error;
      }
    }),
    changedPaths: (sha) => cached(`paths:${sha}`, async () => (await run(['show', '--name-only', '--pretty=format:', '-z', sha]))
      .split(/[\0\n]/).filter(Boolean)),
    // The last commit time (epoch ms) of each path that git knows, in one
    // `git log` per chunk of paths. A path git does not know, and every path
    // when git is unavailable or the log fails, is simply absent: callers
    // fall back to the file mtime.
    lastCommitTimes: async (paths) => {
      const times = new Map();
      if (paths.length === 0 || !await available()) return times;
      for (let index = 0; index < paths.length; index += TIME_CHUNK) {
        const wanted = new Set(paths.slice(index, index + TIME_CHUNK));
        let stdout;
        try {
          // Newest commit first, so the first time a path is seen is its last
          // change. --relative keeps paths relative to the project root.
          stdout = await run(['--literal-pathspecs', 'log', '--no-renames', '--relative', '--format=%x01%ct', '--name-only', '--', ...wanted]);
        } catch {
          continue;
        }
        let at = null;
        for (const line of stdout.split('\n')) {
          if (line.startsWith('\u0001')) at = Number(line.slice(1)) * 1000;
          else if (line !== '' && at !== null && wanted.has(line) && !times.has(line)) times.set(line, at);
        }
      }
      return times;
    },
    message: (sha) => cached(`message:${sha}`, async () => run(['log', '-1', '--format=%B', sha])),
    // The text of `path` (relative to the project root) as of commit `sha`,
    // or null when git has no such file at that commit.
    show: (sha, path) => cached(`show:${sha}:${path}`, async () => {
      try {
        return await run(['show', `${sha}:./${path}`]);
      } catch (error) {
        if (typeof error.code === 'number') return null;
        throw error;
      }
    }),
  };
}

export async function verifyCommitEvidence(evidence, git) {
  const match = String(evidence.ref ?? '').trim().match(COMMIT_REF);
  if (!match) return outcome('unverifiable', 'ref is not a commit id (optionally followed by :path,path)');
  const sha = match[1].toLowerCase();
  const claimed = match[2] === undefined
    ? []
    : match[2].split(',').map((path) => path.trim().replace(/^\.\//, '')).filter(Boolean).slice(0, VERIFY_LIMITS.claimedPaths);

  if (!await git.available()) return outcome('unverifiable', 'the project is not a git repository');
  if (!await git.exists(sha)) {
    return await git.shallow()
      ? outcome('unverifiable', 'commit not found, and the repository is shallow')
      : outcome('contradicted', 'commit does not exist in this repository');
  }

  const changed = await git.changedPaths(sha);
  const untouched = claimed.filter((path) => !changed.some((item) => item === path || item.startsWith(`${path}/`)));
  if (untouched.length > 0) return outcome('contradicted', `commit does not touch ${untouched.length} of ${claimed.length} claimed path(s)`);

  const message = await git.message(sha);
  if (evidence.quote !== undefined && evidence.quote !== null && !normalizeText(message).includes(normalizeText(evidence.quote))) {
    return outcome('contradicted', 'quoted text is not in the commit message');
  }
  const excerpt = `${message.trim().split('\n')[0]}\nchanged: ${changed.slice(0, 30).join(', ')}`;
  const detail = claimed.length > 0 ? `commit exists and touches the ${claimed.length} claimed path(s)` : 'commit exists';
  return outcome('verified', evidence.quote ? `${detail}; quote is in the commit message` : detail, { excerpt });
}

// ---------------------------------------------------------------------------
// Command evidence

// Session sources a record cites through its conversation evidence: a hook
// transcript (`transcript:<session>:<line>`, found through hook-state.json) or
// a project file (`notes/session.md:12`). Unknown or unreadable sources are
// skipped.
async function commandSources(root, record, hookState) {
  const sources = [];
  for (const entry of record.evidence ?? []) {
    if (entry.kind !== 'conversation') continue;
    const transcript = String(entry.ref).match(TRANSCRIPT_REF);
    if (transcript) {
      const path = transcriptPathForLabel(hookState, transcript[1]);
      if (!path) continue;
      let info;
      try {
        info = await stat(path);
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      if (!info.isFile()) continue;
      const parsed = parseTranscript(await readTranscriptTail(path, info.size), { root });
      sources.push({ commands: parsed.commands, complete: info.size <= TRANSCRIPT_TAIL_BYTES });
      continue;
    }
    const parsed = parseFileRef(entry.ref);
    if (!parsed) continue;
    const file = await readRootFile(root, parsed.path);
    if (!file.problem) sources.push({ text: file.text, complete: true });
  }
  return sources;
}

export function verifyCommandAgainstSources(evidence, sources) {
  if (sources.length === 0) {
    return outcome('unverifiable', 'no captured transcript or session source is available to check the command');
  }
  // Session close caps command refs at 200 characters with a trailing "...".
  const needle = normalizeText(evidence.ref).replace(/\.\.\.$/, '').trim();
  if (needle === '') return outcome('unverifiable', 'command ref is empty');
  const found = sources.some((source) => (source.commands
    ? source.commands.some((command) => normalizeText(command).includes(needle))
    : normalizeText(source.text).includes(needle)));
  // Absence is not a contradiction: a command can be cited without being in
  // the session source the record happens to name.
  return found
    ? outcome('verified', 'command appears in the cited session source', { excerpt: needle })
    : outcome('unverifiable', 'command does not appear in the available session sources');
}

// ---------------------------------------------------------------------------
// Record verification

// Verifies every evidence entry of `record`. Options: `now` (Date), `git`
// (a runner from createGitRunner, shared across records in one run), and
// `hookState` (defaults to the project's hook-state.json).
// Returns { verified_at, head, evidence: [{ index, kind, status, reason,
// fingerprint, excerpt }] }. `excerpt` is cited text for the AI reviewer and is
// never stored; storedVerification() drops it.
export async function verifyRecordEvidence(root, record, { now = new Date(), git = createGitRunner(root), hookState, checkoutRoot = root, branchMergeCache = null, worktreeCache = null, readFile = null } = {}) {
  const state = hookState ?? await readHookState(root);
  const effectiveCheckout = checkoutRoot ?? root;
  const branchCache = branchMergeCache ?? createBranchMergeCache(effectiveCheckout);
  const wtCache = worktreeCache ?? new Map();
  const fileOpts = { record, checkoutRoot: effectiveCheckout, branchMergeCache: branchCache, worktreeCache: wtCache, readFile };
  let sources = null;
  const evidence = [];
  for (const [index, entry] of (record.evidence ?? []).entries()) {
    let result;
    if (entry.kind === 'file') result = await verifyFileEvidence(root, entry, fileOpts);
    else if (entry.kind === 'test') result = await verifyTestEvidence(root, entry, fileOpts);
    else if (entry.kind === 'commit') result = await verifyCommitEvidence(entry, git);
    else if (entry.kind === 'command') {
      sources ??= await commandSources(root, record, state);
      result = verifyCommandAgainstSources(entry, sources);
    } else {
      result = outcome('unverifiable', `${entry.kind} evidence is not machine-checkable`);
    }
    evidence.push({ index, kind: entry.kind, ...result });
  }
  return {
    verified_at: now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    head: await git.available() ? await git.head() : null,
    evidence,
  };
}

// The evidence kinds a machine can check against the project.
const CHECKED_KINDS = new Set(['file', 'commit', 'test']);

// Verifies `record` where the work happened (`evidenceDir`, a linked worktree,
// or `root`). `unverified` lists the checkable entries that did not verify.
// `fingerprint` is what the record may store: null when nothing it cites can be
// checked or when any checkable entry failed, so a record never carries a
// fingerprint of evidence that does not support it.
export async function checkCitedEvidence(root, record, { now, evidenceDir = null } = {}) {
  const checkoutRoot = evidenceDir ?? root;
  const verification = await verifyRecordEvidence(root, record, { now, checkoutRoot, git: createGitRunner(checkoutRoot) });
  const checkable = verification.evidence.filter((entry) => CHECKED_KINDS.has(entry.kind));
  const unverified = checkable.filter((entry) => entry.status !== 'verified');
  return { verification, unverified, fingerprint: checkable.length > 0 && unverified.length === 0 ? storedVerification(verification) : null };
}

export function verificationCounts(verification) {
  const counts = { verified: 0, unverifiable: 0, contradicted: 0 };
  for (const entry of verification.evidence) counts[entry.status] += 1;
  return counts;
}

// The shape stored on `review.verification` (validate.mjs checks it).
export function storedVerification(verification) {
  return {
    verified_at: verification.verified_at,
    head: verification.head,
    evidence: verification.evidence.map(({ index, kind, status, reason, fingerprint }) => ({ index, kind, status, reason, fingerprint })),
  };
}
