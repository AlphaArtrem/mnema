import { execFile as execFileCallback, execFileSync } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

const execFile = promisify(execFileCallback);

// Git flags for every git call a hook makes in the user's repo: a repo-controlled
// core.fsmonitor command must never run from a hook, and no git hook may fire.
export const SAFE_GIT_FLAGS = Object.freeze(['-c', 'core.fsmonitor=', '-c', `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`]);

const GIT_TIMEOUT_MS = 5000;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;
export const MAX_GIT_BLOB_BYTES = 2 * 1024 * 1024;
const REGULAR_BLOB_MODES = new Set(['100644', '100755']);

function isGitMissingOrNonZero(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR' || typeof error?.code === 'number' || Boolean(error?.killed);
}

async function runGitQuery(gitOrRoot, args) {
  if (typeof gitOrRoot === 'function') return String(await gitOrRoot(args) ?? '');
  if (typeof gitOrRoot === 'string' && gitOrRoot !== '') {
    const { stdout } = await execFile('git', [...SAFE_GIT_FLAGS, ...args], { cwd: gitOrRoot, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER });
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

// Inspects whether `branch` is an existing unmerged branch relative to `HEAD` in `gitOrRoot`.
export async function getBranchMergeState(gitOrRoot, branch) {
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

  return {
    branch: target,
    currentBranch,
    exists,
    merged,
    branchOnly: Boolean(target && target !== currentBranch && exists && !merged),
  };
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
