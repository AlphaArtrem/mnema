// Automatic next-visit self-healing for SSOT migration (`ensureSsotMigration`).
// Runs idempotently and fail-open on SessionStart, MCP boot/status, and upkeep --all:
// 1. Synchronous phase (<30ms): upgrades policy.yaml, freezes doc-coverage.json,
//    refreshes managed post-commit hook & pin, and patches legacy AGENTS.md/CLAUDE.md.
// 2. Background compaction phase: runs or spawns `compact --apply --purge-doc-facts --background`
//    when hot ledger or projections need SSOT compaction, then stamps ssot-migration.json.
import { spawn } from 'node:child_process';
import { lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFile } from './atomic-file.mjs';
import { docCoveragePath, readDocCoverage, writeDocCoverage } from './doc-coverage.mjs';
import { detectBuiltDocSurfaces } from './doc-surfaces.mjs';
import {
  DEFAULT_MEMORY_BIN,
  applyPin,
  gitCommonDir,
  gitHooksDir,
  isTrackedHooksDir,
  isManagedGitHook,
  readPin,
  renderGitHook,
} from './hook-install.mjs';
import { planInstructionPatch } from './instructions.mjs';
import { withStoreEnv } from './layout.mjs';
import { leadingComments, parsePolicyRaw, validatePolicy } from './policy.mjs';
import { compactApply, needsSsotCompaction } from './retention.mjs';
import { memoryPaths } from './store.mjs';

export const SSOT_MIGRATION_VERSION = 1;
export const SSOT_MIGRATION_FILENAME = 'ssot-migration.json';
export const SSOT_MIGRATION_SCHEMA = 'mnema.ssot-migration.v1';

const CLI_PATH = fileURLToPath(new URL('../../bin/mnema.mjs', import.meta.url));
const SPAWN_COOLDOWN_MS = 60_000;

function isoNow(now = new Date()) {
  return now.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function lstatOrNull(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

async function isRegularFile(path) {
  if (!path) return false;
  const info = await lstatOrNull(path);
  return info !== null && !info.isSymbolicLink() && info.isFile();
}

function stateFilePath(root, env = process.env) {
  return join(memoryPaths(root, env).cache, SSOT_MIGRATION_FILENAME);
}

async function readMigrationState(path) {
  const info = await lstatOrNull(path);
  if (!info || info.isSymbolicLink() || !info.isFile()) return null;
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function writeMigrationState(root, state, env = process.env) {
  const paths = memoryPaths(root, env);
  const cacheInfo = await lstatOrNull(paths.cache);
  if (cacheInfo?.isSymbolicLink()) return;
  await mkdir(paths.cache, { recursive: true });
  await atomicWriteFile(stateFilePath(root, env), `${JSON.stringify(state, null, 2)}\n`, { fsync: false });
}

async function healPolicy(root, paths) {
  const info = await lstatOrNull(paths.policy);
  if (!info || info.isSymbolicLink() || !info.isFile()) return false;
  const text = await readFile(paths.policy, 'utf8');
  const parsed = parsePolicyRaw(text, { file: 'policy.yaml' });
  if (parsed.source !== 'file' || parsed.diagnostics.length > 0 || !isPlainObject(parsed.raw)) return false;

  const next = { ...parsed.raw };
  let changed = false;

  if (next.doc_sync_mode !== 'explicit-only') {
    next.doc_sync_mode = 'explicit-only';
    changed = true;
  }

  if (isPlainObject(next.doc_import) && next.doc_import.upkeep !== false) {
    next.doc_import = { ...next.doc_import, upkeep: false };
    changed = true;
  }

  const nextContext = isPlainObject(next.context) ? { ...next.context } : {};
  let contextChanged = !isPlainObject(next.context);
  if (nextContext.docs_access === undefined || nextContext.docs_access === 'warn') {
    nextContext.docs_access = 'block';
    contextChanged = true;
  }

  const detected = await detectBuiltDocSurfaces(root);
  if (detected.globs.length > 0) {
    const existing = Array.isArray(nextContext.product_docs) ? nextContext.product_docs : [];
    const missing = detected.globs.filter((glob) => !existing.includes(glob));
    if (missing.length > 0) {
      nextContext.product_docs = [...existing, ...missing];
      contextChanged = true;
    }
  }
  if (contextChanged) {
    next.context = nextContext;
    changed = true;
  }

  if (!changed || validatePolicy(next).length > 0) return false;
  await atomicWriteFile(paths.policy, `${leadingComments(text)}${JSON.stringify(next, null, 2)}\n`, {
    mode: info.mode & 0o777,
    fsync: false,
  });
  return true;
}

async function freezeDocCoverage(root) {
  const covPath = docCoveragePath(root);
  const info = await lstatOrNull(covPath);
  if (!info || info.isSymbolicLink() || !info.isFile()) return false;
  const cov = await readDocCoverage(root);
  if (cov.corrupt || cov.retired_from_loop) return false;
  await writeDocCoverage(root, { ...cov, retired_from_loop: true });
  return true;
}

function isWithin(parentReal, childReal) {
  const rel = relative(parentReal, childReal);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

async function refreshGitHookAndPin(root, env) {
  const dotGitPath = join(root, '.git');
  const dotGit = await lstatOrNull(dotGitPath);
  if (!dotGit || dotGit.isSymbolicLink()) return false;

  let hooksDir = null;
  let commonDir = null;
  if (dotGit.isDirectory()) {
    commonDir = dotGitPath;
    hooksDir = join(dotGitPath, 'hooks');
  } else if (dotGit.isFile()) {
    commonDir = await gitCommonDir(resolve(root));
    hooksDir = await gitHooksDir(root);
  } else {
    return false;
  }
  if (!hooksDir || !commonDir) return false;

  const hooksDirInfo = await lstatOrNull(hooksDir);
  if (hooksDirInfo && (hooksDirInfo.isSymbolicLink() || !hooksDirInfo.isDirectory())) return false;
  if (hooksDirInfo) {
    const [realRoot, realCommon, realHooks] = await Promise.all([
      realpath(resolve(root)),
      realpath(commonDir),
      realpath(hooksDir),
    ]);
    if (!isWithin(realRoot, realHooks) && !isWithin(realCommon, realHooks)) {
      return false;
    }
  }

  // A tracked core.hooksPath (e.g. .githooks) is the team's; never touch it.
  if (await isTrackedHooksDir(root, hooksDir)) return false;

  const existingPin = await readPin(root, env);
  const postCommitPath = join(hooksDir, 'post-commit');
  const postCommitInfo = await lstatOrNull(postCommitPath);
  const hasPostCommit = postCommitInfo !== null
    && !postCommitInfo.isSymbolicLink()
    && postCommitInfo.isFile()
    && postCommitInfo.nlink === 1;
  if (existingPin === null && !hasPostCommit) return false;

  const effectiveBin = existingPin && await isRegularFile(existingPin) ? existingPin : DEFAULT_MEMORY_BIN;
  await applyPin(root, { action: 'install', bin: effectiveBin, dryRun: false, overwrite: false, env });

  if (hasPostCommit) {
    const existingHook = await readFile(postCommitPath, 'utf8');
    if (isManagedGitHook(existingHook)) {
      const wanted = renderGitHook('post-commit', effectiveBin, env);
      if (existingHook !== wanted) {
        await atomicWriteFile(postCommitPath, wanted, { mode: 0o755, fsync: false });
      }
    }
  }
  return true;
}

async function upgradeLegacyInstructions(root, paths, now) {
  if ((await lstatOrNull(paths.cache))?.isSymbolicLink()) return [];
  const plan = await planInstructionPatch(root, { createMissing: false });
  const ts = now.toISOString().replace(/[:.]/g, '-');
  const realRoot = await realpath(resolve(root));
  const patched = [];
  for (const target of plan.targets) {
    if (target.action !== 'patch') continue;
    if (target.protocol !== 'replace' && target.context_blocks.length === 0) continue;
    const absPath = join(root, target.path);
    const info = await lstatOrNull(absPath);
    if (!info || info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) continue;
    const realParent = await realpath(dirname(absPath)).catch(() => null);
    if (!realParent || !isWithin(realRoot, realParent)) continue;

    const original = await readFile(absPath, 'utf8');
    const backupRoot = join(paths.cache, `instructions-pre-ssot-${ts}`);
    if ((await lstatOrNull(backupRoot))?.isSymbolicLink()) continue;
    const backupPath = join(backupRoot, target.path);
    await mkdir(dirname(backupPath), { recursive: true });
    await atomicWriteFile(backupPath, original, { fsync: false });
    await atomicWriteFile(absPath, target.proposed, { mode: info.mode & 0o777, fsync: false });
    patched.push(target.path);
  }
  return patched;
}

export async function markSsotCompactDone(root, { version = SSOT_MIGRATION_VERSION, env = process.env, now = new Date() } = {}) {
  return withStoreEnv(env, async () => {
    const prev = await readMigrationState(stateFilePath(root, env));
    const stamp = isoNow(now);
    const state = {
      schema: SSOT_MIGRATION_SCHEMA,
      version,
      step_sync_done: prev?.step_sync_done ?? true,
      step_compact_done: true,
      migrated_at: prev?.migrated_at ?? stamp,
      compact_at: stamp,
      ...(prev?.compact_spawned_at ? { compact_spawned_at: prev.compact_spawned_at } : {}),
    };
    await writeMigrationState(root, state, env);
    return state;
  });
}

export async function ensureSsotMigration(root, {
  version = SSOT_MIGRATION_VERSION,
  background = true,
  skipCompact = false,
  spawnImpl = spawn,
  env = process.env,
  now = new Date(),
} = {}) {
  return withStoreEnv(env, async () => {
    const paths = memoryPaths(root, env);
    const prev = await readMigrationState(stateFilePath(root, env));
    if (
      prev
      && prev.schema === SSOT_MIGRATION_SCHEMA
      && prev.version === version
      && prev.step_sync_done === true
      && (skipCompact || prev.step_compact_done === true)
    ) {
      return { ok: true, skipped: true, reason: 'already migrated', state: prev };
    }

    const dirInfo = await lstatOrNull(paths.dir);
    if (!dirInfo || dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
      return { ok: true, skipped: true, reason: 'store not initialized', state: prev };
    }

    if (!prev || prev.schema !== SSOT_MIGRATION_SCHEMA || prev.version !== version || prev.step_sync_done !== true) {
      await healPolicy(root, paths).catch(() => false);
      await freezeDocCoverage(root).catch(() => false);
      await refreshGitHookAndPin(root, env).catch(() => false);
      await upgradeLegacyInstructions(root, paths, now).catch(() => []);
    }

    const migratedAt = prev?.migrated_at ?? isoNow(now);
    if (skipCompact) {
      const state = {
        schema: SSOT_MIGRATION_SCHEMA,
        version,
        step_sync_done: true,
        step_compact_done: Boolean(prev?.step_compact_done),
        migrated_at: migratedAt,
        ...(prev?.compact_at ? { compact_at: prev.compact_at } : {}),
        ...(prev?.compact_spawned_at ? { compact_spawned_at: prev.compact_spawned_at } : {}),
      };
      await writeMigrationState(root, state, env);
      return { ok: true, skipped: false, state };
    }

    const lastSpawnMs = Date.parse(prev?.compact_spawned_at ?? '');
    const recentlySpawned = Number.isFinite(lastSpawnMs) && (now.getTime() - lastSpawnMs) < SPAWN_COOLDOWN_MS;
    if (background && recentlySpawned) {
      const state = {
        schema: SSOT_MIGRATION_SCHEMA,
        version,
        step_sync_done: true,
        step_compact_done: false,
        migrated_at: migratedAt,
        compact_spawned_at: prev.compact_spawned_at,
      };
      if (prev?.step_sync_done !== true) await writeMigrationState(root, state, env);
      return { ok: true, skipped: false, spawned: false, state };
    }

    const needs = await needsSsotCompaction(root, { env, now });
    if (needs.unreadable) {
      const state = {
        schema: SSOT_MIGRATION_SCHEMA,
        version,
        step_sync_done: true,
        step_compact_done: false,
        migrated_at: migratedAt,
        ...(prev?.compact_spawned_at ? { compact_spawned_at: prev.compact_spawned_at } : {}),
      };
      await writeMigrationState(root, state, env);
      return { ok: true, skipped: false, unreadable: true, state };
    }

    if (!needs.needed) {
      const state = {
        schema: SSOT_MIGRATION_SCHEMA,
        version,
        step_sync_done: true,
        step_compact_done: true,
        migrated_at: migratedAt,
        compact_at: isoNow(now),
      };
      await writeMigrationState(root, state, env);
      return { ok: true, skipped: false, state };
    }

    if (!background) {
      const compactRes = await compactApply(root, { purgeDocFacts: true, now, env });
      const done = Boolean(compactRes?.ok);
      const state = {
        schema: SSOT_MIGRATION_SCHEMA,
        version,
        step_sync_done: true,
        step_compact_done: done,
        migrated_at: migratedAt,
        ...(done ? { compact_at: isoNow(now) } : {}),
      };
      await writeMigrationState(root, state, env);
      return { ok: true, skipped: false, state, compact: compactRes };
    }

    const spawnedAt = isoNow(now);
    const state = {
      schema: SSOT_MIGRATION_SCHEMA,
      version,
      step_sync_done: true,
      step_compact_done: false,
      migrated_at: migratedAt,
      compact_spawned_at: spawnedAt,
    };
    await writeMigrationState(root, state, env);
    const child = spawnImpl(
      process.execPath,
      [CLI_PATH, 'compact', '--apply', '--purge-doc-facts', '--background', '--root', root],
      { detached: true, stdio: 'ignore', env },
    );
    child?.unref?.();
    return { ok: true, skipped: false, spawned: true, state };
  });
}
