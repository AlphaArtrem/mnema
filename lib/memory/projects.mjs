// Machine-level registry of Mnema-enabled project roots: `~/.mnema/projects.json`.
//
// Used by the single global nightly upkeep scheduler (`mnema upkeep --all`)
// so projects are tracked in one place instead of registering one OS schedule
// per repository. Missing or non-directory roots are pruned on read (in memory)
// and persisted on write.
import { realpathSync } from 'node:fs';
import { lstat, mkdir, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { atomicWriteFile } from './atomic-file.mjs';
import { machineContext, projectsRegistryPath } from './ai-config.mjs';
import { resolveStoreLayout } from './layout.mjs';

export const PROJECTS_REGISTRY_VERSION = 1;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const FIXED_TEMP_ROOTS = ['/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp', '/var/folders', '/private/var/folders'];
const nativeRealpathSync = realpathSync.native ?? realpathSync;

function normalizePosixPath(targetPath) {
  let posix = String(targetPath).replace(/\\/g, '/');
  if (process.platform === 'win32') posix = posix.toLowerCase();
  if (posix === '/' || /^[A-Za-z]:\/$/.test(posix)) return posix;
  return posix.replace(/\/+$/, '');
}

function resolveWithAncestorRealpath(absPath) {
  const missing = [];
  let current = absPath;
  for (;;) {
    try {
      const real = nativeRealpathSync(current);
      return missing.length === 0 ? real : join(real, ...missing.reverse());
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
        return absPath;
      }
      const parent = dirname(current);
      if (parent === current) return absPath;
      missing.push(basename(current));
      current = parent;
    }
  }
}

function isSubtreeOrEqual(candidatePosix, prefixPosix) {
  return candidatePosix === prefixPosix || candidatePosix.startsWith(`${prefixPosix}/`);
}

function collectTempRoots(env = process.env) {
  const raw = [...FIXED_TEMP_ROOTS, tmpdir(), env?.TMPDIR, env?.TEMP, env?.TMP, env?.RUNNER_TEMP];
  const roots = new Set();
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim() === '') continue;
    const abs = resolve(item);
    roots.add(normalizePosixPath(abs));
    roots.add(normalizePosixPath(resolveWithAncestorRealpath(abs)));
  }
  return [...roots];
}

function tempRootFamily(targetPath, env = process.env) {
  if (typeof targetPath !== 'string' || targetPath.trim() === '') return null;
  const abs = resolve(targetPath);
  const real = resolveWithAncestorRealpath(abs);
  const candidates = [normalizePosixPath(abs), normalizePosixPath(real)];
  for (const posix of candidates) {
    if (isSubtreeOrEqual(posix, '/tmp') || isSubtreeOrEqual(posix, '/private/tmp')) return 'tmp';
    if (isSubtreeOrEqual(posix, '/var/tmp') || isSubtreeOrEqual(posix, '/private/var/tmp')) return 'var-tmp';
    if (isSubtreeOrEqual(posix, '/var/folders') || isSubtreeOrEqual(posix, '/private/var/folders')) return 'var-folders';
  }
  for (const tempRoot of collectTempRoots(env)) {
    for (const posix of candidates) {
      if (isSubtreeOrEqual(posix, tempRoot)) return tempRoot;
    }
  }
  return null;
}

export function isTempProjectPath(targetPath, env = process.env) {
  return tempRootFamily(targetPath, env) !== null;
}

function isoTimestamp(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function hasControlChars(value) {
  return typeof value !== 'string' || value.trim() === '' || CONTROL_CHAR_PATTERN.test(value);
}

async function isDirectory(path) {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

async function isBrokenGitWorktree(projectRoot) {
  const dotGit = join(projectRoot, '.git');
  let info;
  try {
    info = await lstat(dotGit);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
  if (!info.isFile()) return false;
  let text;
  try {
    text = await readFile(dotGit, 'utf8');
  } catch {
    return false;
  }
  const match = text.match(/^gitdir:\s*(.+?)\s*$/m);
  if (!match) return true;
  const gitdir = resolve(projectRoot, match[1]);
  return !(await isDirectory(gitdir));
}

function isExcludedTempEntry(projectRoot, context) {
  if (!isTempProjectPath(projectRoot, context?.env)) return false;
  if (context?.env?.MNEMA_AUTO_INIT_ALLOW_TMP === '1' || context?.env?.AW_MEMORY_AUTO_INIT_ALLOW_TMP === '1') {
    return false;
  }
  if (!isTempProjectPath(context?.home, context?.env)) return true;
  return tempRootFamily(projectRoot, context?.env) !== tempRootFamily(context?.home, context?.env);
}

function pickTimestamp(a, b, preferLatest = false) {
  const va = typeof a === 'string' && a.trim() !== '' ? a : null;
  const vb = typeof b === 'string' && b.trim() !== '' ? b : null;
  if (!va) return vb;
  if (!vb) return va;
  if (preferLatest) return va >= vb ? va : vb;
  return va <= vb ? va : vb;
}

async function loadRegistry(context = machineContext()) {
  const path = projectsRegistryPath(context);
  let raw = null;
  let fileExists = true;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      fileExists = false;
    } else {
      throw error;
    }
  }
  if (!fileExists || raw === null) {
    return { version: PROJECTS_REGISTRY_VERSION, path, projects: [], pruned: [], dirty: false, exists: false };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { version: PROJECTS_REGISTRY_VERSION, path, projects: [], pruned: [], dirty: false, exists: true };
  }

  const entries = Array.isArray(parsed?.projects) ? parsed.projects : [];
  const byRoot = new Map();
  const pruned = [];
  let dirty = parsed?.version !== PROJECTS_REGISTRY_VERSION || !Array.isArray(parsed?.projects);

  for (const entry of entries) {
    const rawRoot = typeof entry === 'string' ? entry : entry?.root;
    if (hasControlChars(rawRoot)) {
      dirty = true;
      continue;
    }
    const resolved = resolve(rawRoot);
    if (resolved !== rawRoot) dirty = true;
    if (!await isDirectory(resolved) || await isBrokenGitWorktree(resolved) || isExcludedTempEntry(resolved, context)) {
      pruned.push(resolved);
      dirty = true;
      continue;
    }
    const registeredAt = typeof entry?.registered_at === 'string' && entry.registered_at.trim() !== ''
      ? entry.registered_at
      : null;
    const lastSeenAt = typeof entry?.last_seen_at === 'string' && entry.last_seen_at.trim() !== ''
      ? entry.last_seen_at
      : null;
    const prev = byRoot.get(resolved);
    if (prev) {
      dirty = true;
      byRoot.set(resolved, {
        root: resolved,
        registered_at: pickTimestamp(prev.registered_at, registeredAt, false),
        last_seen_at: pickTimestamp(prev.last_seen_at, lastSeenAt, true),
      });
    } else {
      byRoot.set(resolved, {
        root: resolved,
        registered_at: registeredAt,
        last_seen_at: lastSeenAt,
      });
    }
  }

  return {
    version: PROJECTS_REGISTRY_VERSION,
    path,
    projects: [...byRoot.values()],
    pruned,
    dirty,
    exists: true,
  };
}

async function writeRegistry(path, projects) {
  await mkdir(dirname(path), { recursive: true });
  const payload = { version: PROJECTS_REGISTRY_VERSION, projects };
  await atomicWriteFile(path, `${JSON.stringify(payload, null, 2)}\n`);
}

/**
 * Reads `~/.mnema/projects.json` and filters out missing/non-directory roots
 * in memory without modifying the file.
 */
export async function readProjectsRegistry(context = machineContext()) {
  const { version, path, projects, pruned } = await loadRegistry(context);
  return { version, path, projects, pruned };
}

/**
 * Registers a project directory in `~/.mnema/projects.json`. Validates `root`,
 * skips non-directories, prunes missing entries, deduplicates, and writes
 * atomically only when the registry actually changes.
 */
export async function registerProject(root, context = machineContext(), { now = new Date(), allowTemp } = {}) {
  const loaded = await loadRegistry(context);
  if (hasControlChars(root)) {
    return {
      ok: false,
      version: PROJECTS_REGISTRY_VERSION,
      path: loaded.path,
      changed: false,
      skipped: 'project path is empty or contains a control character',
      project: null,
      projects: loaded.projects,
      pruned: loaded.pruned,
    };
  }
  const projectRoot = resolve(root);
  if (!await isDirectory(projectRoot)) {
    return {
      ok: true,
      version: PROJECTS_REGISTRY_VERSION,
      path: loaded.path,
      changed: false,
      skipped: 'project directory does not exist',
      project: null,
      projects: loaded.projects,
      pruned: loaded.pruned,
    };
  }
  if (isTempProjectPath(projectRoot, context?.env)) {
    const allowTmpEnv = context?.env?.MNEMA_AUTO_INIT_ALLOW_TMP === '1'
      || context?.env?.AW_MEMORY_AUTO_INIT_ALLOW_TMP === '1';
    const sameTmpFamily = isTempProjectPath(context?.home, context?.env)
      && tempRootFamily(projectRoot, context?.env) === tempRootFamily(context?.home, context?.env);
    const shouldSkip = allowTemp === false || (allowTemp !== true && !allowTmpEnv && !sameTmpFamily);
    if (shouldSkip) {
      return {
        ok: true,
        version: PROJECTS_REGISTRY_VERSION,
        path: loaded.path,
        changed: false,
        skipped: 'temporary directory excluded from projects registry',
        project: null,
        projects: loaded.projects,
        pruned: loaded.pruned,
      };
    }
  }

  const timestamp = isoTimestamp(now);
  const projects = [...loaded.projects];
  const index = projects.findIndex((entry) => entry.root === projectRoot);
  let changed = loaded.dirty || loaded.pruned.length > 0;
  let project;

  if (index === -1) {
    project = { root: projectRoot, registered_at: timestamp, last_seen_at: timestamp };
    projects.push(project);
    changed = true;
  } else {
    const existing = projects[index];
    const missingLastSeen = !existing.last_seen_at;
    const missingRegistered = !existing.registered_at;
    project = {
      root: projectRoot,
      registered_at: existing.registered_at ?? timestamp,
      last_seen_at: existing.last_seen_at ?? timestamp,
    };
    if (missingLastSeen || missingRegistered) {
      projects[index] = project;
      changed = true;
    }
  }

  if (changed) {
    await writeRegistry(loaded.path, projects);
  }

  return {
    ok: true,
    version: PROJECTS_REGISTRY_VERSION,
    path: loaded.path,
    changed,
    project,
    projects,
    pruned: loaded.pruned,
  };
}

/**
 * Prunes missing or non-directory paths from `~/.mnema/projects.json` and
 * rewrites the file if any entries were pruned or normalized.
 */
export async function pruneProjectsRegistry(context = machineContext()) {
  const loaded = await loadRegistry(context);
  const changed = loaded.pruned.length > 0 || (loaded.exists && loaded.dirty);
  if (changed) {
    await writeRegistry(loaded.path, loaded.projects);
  }
  return {
    version: PROJECTS_REGISTRY_VERSION,
    path: loaded.path,
    projects: loaded.projects,
    pruned: loaded.pruned,
    changed,
  };
}

/**
 * Lists registered projects, optionally pruning stale entries on disk first.
 */
export async function listRegisteredProjects(context = machineContext(), { prune = false } = {}) {
  if (prune) return pruneProjectsRegistry(context);
  return readProjectsRegistry(context);
}

/**
 * Returns true when `events.jsonl` or `inbox.jsonl` under `root` exists and
 * has size > 0.
 */
export async function isNonEmptyStore(root, env = process.env) {
  const projectRoot = resolve(root);
  const layout = resolveStoreLayout(projectRoot, env);
  for (const segments of [layout.events, layout.inbox]) {
    try {
      const info = await stat(join(projectRoot, ...segments));
      if (info.isFile() && info.size > 0) return true;
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    }
  }
  return false;
}
