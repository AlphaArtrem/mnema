import { execFile as execFileCallback, execFileSync, spawn } from 'node:child_process';
import { readFile, realpath, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFile = promisify(execFileCallback);

// Git flags for every git call a hook makes in the user's repo: a repo-controlled
// core.fsmonitor command must never run from a hook, and no git hook may fire.
export const SAFE_GIT_FLAGS = Object.freeze(['-c', 'core.fsmonitor=', '-c', `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`]);

// Environment for every git call that reads objects. In a partial clone git
// fetches a missing object by itself, which runs the program that
// `remote.<name>.uploadpack` names; with this it reports the object missing.
export function safeGitEnv() {
  return { ...process.env, GIT_NO_LAZY_FETCH: '1' };
}

const GIT_TIMEOUT_MS = 5000;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;
export const MAX_GIT_BLOB_BYTES = 2 * 1024 * 1024;
const REGULAR_BLOB_MODES = new Set(['100644', '100755']);

function isGitMissingOrNonZero(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR' || typeof error?.code === 'number' || Boolean(error?.killed);
}

async function runGitQuery(gitOrRoot, args, { timeout = GIT_TIMEOUT_MS } = {}) {
  if (typeof gitOrRoot === 'function') return String(await gitOrRoot(args) ?? '');
  if (typeof gitOrRoot === 'string' && gitOrRoot !== '') {
    const { stdout } = await execFile('git', [...SAFE_GIT_FLAGS, ...args], { cwd: gitOrRoot, env: safeGitEnv(), timeout, maxBuffer: GIT_MAX_BUFFER });
    return stdout;
  }
  return '';
}

async function safeRealpath(dir) {
  if (!dir) return null;
  try {
    return await realpath(dir);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return resolve(dir);
    throw error;
  }
}

// Resolves git provenance for a write originating in `evidenceDir` targeting `storeRoot`.
// Returns `{ origin_branch?, origin_worktree? }`:
// - `origin_branch` is set when on a named branch (omitted on detached HEAD or non-git).
// - `origin_worktree` is set when `evidenceDir`'s git toplevel differs from `storeRoot`.
export async function readGitProvenance(evidenceDir, storeRoot) {
  if (!evidenceDir) return {};
  let topRaw = '';
  try {
    topRaw = (await runGitQuery(evidenceDir, ['rev-parse', '--show-toplevel'])).trim();
  } catch (error) {
    if (isGitMissingOrNonZero(error)) return {};
    throw error;
  }
  if (!topRaw) return {};

  const worktreeTop = await safeRealpath(topRaw);
  const realStore = await safeRealpath(storeRoot);

  let branch = '';
  try {
    branch = (await runGitQuery(worktreeTop, ['symbolic-ref', '--short', '-q', 'HEAD'])).trim();
  } catch (error) {
    if (!isGitMissingOrNonZero(error)) throw error;
  }

  const provenance = {};
  if (branch) provenance.origin_branch = branch;
  if (worktreeTop && realStore && worktreeTop !== realStore) provenance.origin_worktree = worktreeTop;
  return provenance;
}

// Time the comparisons below may take in total, shared by every branch one
// caller asks about: a session start asks about each branch memory names.
const CONTENT_BUDGET_MS = 2000;

export function createContentBudget(ms = CONTENT_BUDGET_MS) {
  let left = ms;
  let turn = Promise.resolve();
  return {
    // Runs `compare(remaining)` after the ones before it, where `remaining()` is
    // the time still allowed. False once the time is used up.
    run(compare) {
      const result = turn.then(async () => {
        if (left <= 0) return false;
        const started = Date.now();
        try {
          return await compare(() => Math.max(1, left - (Date.now() - started)));
        } finally {
          left -= Date.now() - started;
        }
      });
      // A failed comparison is its caller's to handle; the next one still runs.
      turn = result.catch(() => {});
      return result;
    },
  };
}

// The patch ids of the diffs `git diff-tree <args>` prints (`input` is its
// stdin). Plumbing on purpose: no pager, signature check, external diff or
// textconv program of the repository can run. White space counts: a re-indented
// YAML or Python line is another change. Rejects on any error or timeout, also
// where git is older than 2.39 and has no --verbatim.
function patchIds(root, args, { input = '', timeout }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const options = { cwd: root, env: safeGitEnv(), timeout, stdio: ['pipe', 'pipe', 'ignore'] };
    const diff = spawn('git', [...SAFE_GIT_FLAGS, 'diff-tree', '-p', '--full-index', '--no-ext-diff', '--no-textconv', ...args], options);
    const ids = spawn('git', [...SAFE_GIT_FLAGS, 'patch-id', '--verbatim'], options);
    let output = '';
    let running = 2;
    const fail = (error) => {
      diff.kill();
      ids.kill();
      rejectPromise(error);
    };
    for (const child of [diff, ids]) {
      child.on('error', fail);
      // The other side of the pipe ended first; its exit code says why.
      child.stdin.on('error', (error) => { if (error.code !== 'EPIPE') fail(error); });
      child.on('close', (code) => {
        if (code !== 0) return fail(Object.assign(new Error('git patch comparison failed'), { code: code ?? 1 }));
        running -= 1;
        if (running === 0) resolvePromise(output.split('\n').filter(Boolean).map((line) => line.split(' ')[0]));
      });
    }
    ids.stdout.setEncoding('utf8');
    ids.stdout.on('data', (chunk) => { output += chunk; });
    diff.stdout.pipe(ids.stdin);
    diff.stdin.end(input);
  });
}

// Files of a branch used to narrow down the commits on HEAD (argument length).
const MAX_PATHSPECS = 200;

// True when HEAD already holds the branch's work under other commit ids:
// - rebase merge: every commit of the branch has the same patch on HEAD (a
//   branch with a merge commit is not judged, since `git cherry` skips those);
// - squash merge: one commit on HEAD makes the same change as the whole branch.
// A squash whose conflicts were resolved by hand differs, and stays unmerged.
async function landedByContent(root, ref, remaining) {
  const git = (...args) => runGitQuery(root, args, { timeout: remaining() });
  const lines = async (...args) => (await git(...args)).split('\n').filter(Boolean);
  const base = (await git('merge-base', 'HEAD', ref)).trim();
  const files = (await git('diff-tree', '-r', '-z', '--name-only', '--no-renames', base, ref)).split('\0').filter(Boolean);
  if (files.length === 0) return false;
  // The patch ids of the commits on HEAD that touch one of `paths`.
  const landedPatches = async (paths) => {
    const commits = await lines('rev-list', '--no-merges', `${base}..HEAD`, '--', ...paths.map((file) => `:(top,literal)${file}`));
    return new Set(commits.length === 0 ? [] : await patchIds(root, ['--stdin'], { input: `${commits.join('\n')}\n`, timeout: remaining() }));
  };

  if ((await lines('rev-list', '--max-count=1', '--min-parents=2', `HEAD..${ref}`)).length === 0) {
    // `git cherry` is quick but ignores white space, so its yes is checked.
    const commits = await lines('cherry', 'HEAD', ref);
    if (commits.length > 0 && commits.every((line) => line.startsWith('- '))) {
      const wanted = await patchIds(root, ['--stdin'], { input: `${commits.map((line) => line.slice(2)).join('\n')}\n`, timeout: remaining() });
      // From the commits, because a file one adds and another deletes is not in `files`.
      const touched = await git('log', '--no-show-signature', '--no-merges', '--no-renames', '--name-only', '--pretty=format:', '-z', `HEAD..${ref}`);
      const landed = await landedPatches([...new Set(touched.split('\0').filter(Boolean))].slice(0, MAX_PATHSPECS));
      if (wanted.length === commits.length && wanted.every((id) => landed.has(id))) return true;
    }
  }
  const [wanted] = await patchIds(root, [base, ref], { timeout: remaining() });
  // The squash commit touches every file of the branch, so one file finds it.
  return wanted !== undefined && (await landedPatches(files.slice(0, 1))).has(wanted);
}

// Inspects whether `branch` is an existing unmerged branch relative to `HEAD` in
// `gitOrRoot`. Merged means its commits, or the same changes after a squash or
// rebase merge, are in HEAD. When the comparison fails or runs out of
// `contentBudget`, the branch counts as unmerged.
export async function getBranchMergeState(gitOrRoot, branch, { contentBudget = createContentBudget() } = {}) {
  if (typeof branch !== 'string' || branch.trim() === '' || !gitOrRoot) {
    return { branch: branch ?? null, currentBranch: null, exists: false, merged: false, branchOnly: false };
  }
  const target = branch.trim();
  let currentBranch = null;
  try {
    currentBranch = (await runGitQuery(gitOrRoot, ['symbolic-ref', '--short', '-q', 'HEAD'])).trim() || null;
  } catch (error) {
    if (!isGitMissingOrNonZero(error)) throw error;
  }

  let exists = false;
  try {
    await runGitQuery(gitOrRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${target}^{commit}`]);
    exists = true;
  } catch (error) {
    if (!isGitMissingOrNonZero(error)) throw error;
  }

  let merged = false;
  if (exists) {
    try {
      await runGitQuery(gitOrRoot, ['merge-base', '--is-ancestor', `refs/heads/${target}`, 'HEAD']);
      merged = true;
    } catch (error) {
      if (!isGitMissingOrNonZero(error)) throw error;
    }
  }
  if (exists && !merged && target !== currentBranch && typeof gitOrRoot === 'string') {
    try {
      merged = await contentBudget.run((remaining) => landedByContent(gitOrRoot, `refs/heads/${target}`, remaining));
    } catch (error) {
      if (!isGitMissingOrNonZero(error)) throw error;
    }
  }

  return {
    branch: target,
    currentBranch,
    exists,
    merged,
    branchOnly: Boolean(target && target !== currentBranch && exists && !merged),
  };
}

// True when `worktree` holds a file `relPath` that differs from its HEAD commit:
// edited, untracked or ignored. The bytes are compared here, because `git
// status` runs the clean filter the repository configures; line endings do not
// count. False when there is no such file to read.
export async function isUncommittedIn(worktree, relPath) {
  const path = join(worktree, relPath);
  let held;
  try {
    const info = await stat(path);
    if (!info.isFile()) return false;
    // Too large to compare. Counted as changed, so the evidence check reads
    // this file and says it is too large, not an older copy elsewhere.
    if (info.size > MAX_GIT_BLOB_BYTES) return true;
    held = await readFile(path, 'utf8');
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EISDIR', 'EACCES', 'ELOOP'].includes(error.code)) return false;
    throw error;
  }
  try {
    const committed = await runGitQuery(worktree, ['cat-file', 'blob', `HEAD:${relPath}`]);
    return committed.replaceAll('\r\n', '\n') !== held.replaceAll('\r\n', '\n');
  } catch (error) {
    // The committed file is far larger than the one held, so they differ.
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return true;
    if (!isGitMissingOrNonZero(error)) throw error;
    return true;
  }
}

// True when the commit checked out in `worktree` is already part of `checkout`'s HEAD.
export async function isWorktreeHeadLanded(checkout, worktree) {
  try {
    const head = (await runGitQuery(worktree, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
    await runGitQuery(checkout, ['merge-base', '--is-ancestor', head, 'HEAD']);
    return true;
  } catch (error) {
    if (!isGitMissingOrNonZero(error)) throw error;
    return false;
  }
}

// Returns true when `candidatePath` resolves to a currently registered worktree
// of the git repository at `root` (verified via `git worktree list --porcelain -z`).
// When `cache` (a Map) is supplied, the worktree set is cached per `root` for that run.
export async function isRegisteredRepoWorktree(root, candidatePath, { cache = null } = {}) {
  if (typeof root !== 'string' || root.trim() === '' || typeof candidatePath !== 'string' || candidatePath.trim() === '') {
    return false;
  }
  let realCandidate;
  try {
    realCandidate = await realpath(candidatePath);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
  const realRoot = await safeRealpath(root);
  const loadRegistered = async () => {
    let stdout = '';
    try {
      stdout = await runGitQuery(realRoot, ['worktree', 'list', '--porcelain', '-z']);
    } catch (error) {
      if (isGitMissingOrNonZero(error)) return new Set();
      throw error;
    }
    const entries = stdout.split('\0').filter((line) => line.startsWith('worktree '));
    const paths = await Promise.all(entries.map((line) => safeRealpath(line.slice('worktree '.length))));
    return new Set(paths.filter(Boolean));
  };
  let registered;
  if (cache instanceof Map) {
    if (!cache.has(realRoot)) cache.set(realRoot, loadRegistered());
    registered = await cache.get(realRoot);
  } else {
    registered = await loadRegistered();
  }
  return registered.has(realCandidate);
}

function normalizeBlobSpec(ref, relPath) {
  if (typeof ref !== 'string' || ref.trim() === '') return null;
  if (typeof relPath !== 'string' || relPath.trim() === '') return null;
  const cleanRef = ref.trim();
  if (cleanRef.startsWith('-') || cleanRef.includes('\0') || cleanRef.includes(':') || cleanRef.includes('..') || /\s/.test(cleanRef)) {
    return null;
  }
  if (relPath.includes('\0') || relPath.includes(':')) return null;
  let posixRel = relPath.replace(/\\/g, '/');
  if (posixRel.startsWith('/') || posixRel.startsWith('-')) return null;
  while (posixRel.startsWith('./')) posixRel = posixRel.slice(2);
  if (!posixRel || posixRel.startsWith('/') || posixRel.startsWith('-') || posixRel.split('/').includes('..')) {
    return null;
  }
  const qualifiedRef = cleanRef.startsWith('refs/heads/') ? cleanRef : `refs/heads/${cleanRef}`;
  return { ref: qualifiedRef, path: posixRel, spec: `${qualifiedRef}:${posixRel}` };
}

function isRegularFileBlob(root, parsed) {
  try {
    const lsOut = execFileSync('git', [...SAFE_GIT_FLAGS, 'ls-tree', '-z', parsed.ref, '--', parsed.path], {
      env: safeGitEnv(),
      cwd: root,
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const entry = lsOut.split('\0').find(Boolean);
    if (!entry) return false;
    const match = /^(\d{6}) (blob|tree|commit) ([0-9a-f]+)\t([\s\S]+)$/.exec(entry);
    if (!match || match[2] !== 'blob' || !REGULAR_BLOB_MODES.has(match[1]) || match[4] !== parsed.path) {
      return false;
    }
    const sizeOut = execFileSync('git', [...SAFE_GIT_FLAGS, 'cat-file', '-s', parsed.spec], {
      env: safeGitEnv(),
      cwd: root,
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const size = Number(sizeOut.trim());
    return Number.isInteger(size) && size >= 0 && size <= MAX_GIT_BLOB_BYTES;
  } catch {
    return false;
  }
}

// Returns true when `${ref}:${relPath}` exists as a regular file blob (not a symlink) within MAX_GIT_BLOB_BYTES.
export function gitTreeFileExists(root, ref, relPath) {
  if (!root) return false;
  const parsed = normalizeBlobSpec(ref, relPath);
  if (!parsed) return false;
  return isRegularFileBlob(root, parsed);
}

// Safely reads `${ref}:${relPath}` from git object database, returning `string | null`.
export function readGitBlob(root, ref, relPath) {
  if (!root) return null;
  const parsed = normalizeBlobSpec(ref, relPath);
  if (!parsed || !isRegularFileBlob(root, parsed)) return null;
  try {
    return execFileSync('git', [...SAFE_GIT_FLAGS, 'show', parsed.spec], {
      env: safeGitEnv(),
      cwd: root,
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    return null;
  }
}
