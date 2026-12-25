import { execFile as execFileCallback } from 'node:child_process';
import { constants as fsConstants, realpathSync } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, parse, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { atomicWriteFile } from './atomic-file.mjs';
import { discoveryEnabled, machineContext, nonGitChoicesPath } from './ai-config.mjs';
import { isHeadlessReviewer } from './headless-guard.mjs';
import { MEMORY_GITIGNORE_LINES, ensureTeamFiles } from './hook-install.mjs';
import { isOffLimitsPath } from './importers/claude-auto.mjs';
import { readJsonlFile } from './jsonl.mjs';
import { cliName, resolveStoreLayout } from './layout.mjs';
import { isStore, ownsGitDir, resolveFrom } from './memory-root.mjs';
import { registerProject } from './projects.mjs';
import { ensureSsotMigration } from './ssot-migration.mjs';
import { foldSupersession, initMemoryProject, lostLedgerNotice, memoryPaths } from './store.mjs';
import { SAFE_GIT_FLAGS } from './git-provenance.mjs';

export { isOffLimitsPath };

const execFile = promisify(execFileCallback);

const NON_GIT_CHOICES_VERSION = 1;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

const EXACT_EXCLUDED_PATHS = new Set([
  '/Users',
  '/home',
  '/var',
  '/etc',
  '/opt',
  '/usr',
  '/bin',
  '/sbin',
  '/private/var',
  '/private/etc',
]);

const SUBTREE_EXCLUDED_PREFIXES = ['/Applications', '/System', '/Library'];

const FIXED_TEMP_ROOTS = ['/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp', '/var/folders', '/private/var/folders'];

function normalizePosixPath(targetPath) {
  let posix = String(targetPath).replace(/\\/g, '/');
  if (process.platform === 'win32') posix = posix.toLowerCase();
  if (posix === '/' || /^[A-Za-z]:\/$/.test(posix)) return posix;
  return posix.replace(/\/+$/, '');
}

const nativeRealpathSync = realpathSync.native ?? realpathSync;

export function resolveWithAncestorRealpath(absPath) {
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

function isDriveOrFsRoot(absPath, posixPath) {
  if (posixPath === '/' || /^[A-Za-z]:\/?$/.test(posixPath)) return true;
  return parse(absPath).root === absPath;
}

function isSubtreeOrEqual(candidatePosix, prefixPosix) {
  return candidatePosix === prefixPosix || candidatePosix.startsWith(`${prefixPosix}/`);
}

function isStrictSubtree(candidatePosix, prefixPosix) {
  return candidatePosix.startsWith(`${prefixPosix}/`);
}

function collectCandidateHomes(env) {
  const raw = [env?.HOME, env?.MNEMA_HOME, env?.AW_HOME, env?.USERPROFILE, homedir()];
  const homes = new Set();
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim() === '') continue;
    const abs = resolve(item);
    homes.add(normalizePosixPath(abs));
    homes.add(normalizePosixPath(resolveWithAncestorRealpath(abs)));
  }
  return [...homes];
}

function collectTempRoots(env) {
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

function tmpAutoInitAllowed(env, allowTmp) {
  if (allowTmp === true) return true;
  if (allowTmp === false) return false;
  return env?.AW_MEMORY_AUTO_INIT_ALLOW_TMP === '1' || env?.MNEMA_AUTO_INIT_ALLOW_TMP === '1';
}

export function isExcludedAutoInitPath(dir, { env = process.env, allowTmp } = {}) {
  if (typeof dir !== 'string' || dir.trim() === '') return true;
  const abs = resolve(dir);
  const real = resolveWithAncestorRealpath(abs);
  const candidates = [
    { raw: abs, posix: normalizePosixPath(abs) },
    { raw: real, posix: normalizePosixPath(real) },
  ];

  for (const { raw, posix } of candidates) {
    if (isOffLimitsPath(raw) || isOffLimitsPath(posix)) return true;
    if (isDriveOrFsRoot(raw, posix)) return true;
    if (EXACT_EXCLUDED_PATHS.has(posix)) return true;
    if (SUBTREE_EXCLUDED_PREFIXES.some((prefix) => isSubtreeOrEqual(posix, prefix))) return true;
    if (/(?:^|\/)node_modules(?:\/|$)/.test(posix)) return true;
  }

  const homes = collectCandidateHomes(env);
  for (const homePosix of homes) {
    for (const { posix } of candidates) {
      if (posix === homePosix) return true;
      for (const sub of ['.cache', '.npm', '.cargo']) {
        if (isSubtreeOrEqual(posix, `${homePosix}/${sub}`)) return true;
      }
    }
  }

  const tempRoots = collectTempRoots(env);
  for (const tempRoot of tempRoots) {
    for (const { posix } of candidates) {
      if (posix === tempRoot) return true;
    }
  }

  const tmpAllowed = tmpAutoInitAllowed(env, allowTmp);
  for (const tempRoot of tempRoots) {
    for (const { posix } of candidates) {
      if (isStrictSubtree(posix, tempRoot)) {
        return !tmpAllowed;
      }
    }
  }

  return false;
}

async function statOrNull(targetPath) {
  try {
    return await stat(targetPath);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'].includes(error.code)) return null;
    throw error;
  }
}

async function lstatOrNull(targetPath) {
  try {
    return await lstat(targetPath);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) return null;
    throw error;
  }
}

async function realpathOrNull(targetPath) {
  try {
    return await realpath(targetPath);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'].includes(error.code)) return null;
    throw error;
  }
}

async function canonicalKey(dir) {
  const abs = resolve(dir);
  return (await realpathOrNull(abs)) ?? abs;
}

async function unsafeFileTarget(targetPath) {
  const info = await lstatOrNull(targetPath);
  if (!info) return null;
  if (info.isSymbolicLink()) return 'is a symlink';
  if (info.isFile() && info.nlink > 1) return 'is a hard-linked file';
  if (!info.isFile()) return 'is not a regular file';
  return null;
}

export async function readNonGitChoices(context = machineContext()) {
  const path = nonGitChoicesPath(context);
  const empty = () => ({ version: NON_GIT_CHOICES_VERSION, path, choices: Object.create(null) });
  const unsafe = await unsafeFileTarget(path);
  if (unsafe) return empty();
  let raw;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    return empty();
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty();
    const rawChoices = parsed.choices;
    if (!rawChoices || typeof rawChoices !== 'object' || Array.isArray(rawChoices)) return empty();
    const choices = Object.create(null);
    for (const [key, value] of Object.entries(rawChoices)) {
      if (typeof key === 'string' && value && typeof value === 'object' && !Array.isArray(value)) {
        Object.defineProperty(choices, key, { value, enumerable: true, writable: true, configurable: true });
      }
    }
    return { version: NON_GIT_CHOICES_VERSION, path, choices };
  } catch {
    return empty();
  }
}

export async function recordNonGitChoice(dir, choice, context = machineContext(), { now = new Date() } = {}) {
  const path = nonGitChoicesPath(context);
  const unsafe = await unsafeFileTarget(path);
  if (unsafe) {
    return { ok: false, path, skipped: `${path} ${unsafe}` };
  }
  const key = await canonicalKey(dir);
  const existing = await readNonGitChoices(context);
  const nextChoices = Object.create(null);
  for (const [entryKey, entryVal] of Object.entries(existing.choices)) {
    Object.defineProperty(nextChoices, entryKey, { value: entryVal, enumerable: true, writable: true, configurable: true });
  }

  if (choice === null || choice === 'clear') {
    if (!Object.hasOwn(nextChoices, key)) {
      return { ok: true, path, key, choice: null, changed: false, choices: nextChoices };
    }
    delete nextChoices[key];
  } else {
    const timestamp = (now instanceof Date ? now : new Date(now)).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const record = { declined: choice === 'declined', choice, updated_at: timestamp };
    Object.defineProperty(nextChoices, key, { value: record, enumerable: true, writable: true, configurable: true });
  }

  await mkdir(dirname(path), { recursive: true });
  try {
    await copyFile(path, `${path}.mnema-backup`, fsConstants.COPYFILE_EXCL);
  } catch (error) {
    if (error.code !== 'EEXIST' && error.code !== 'ENOENT') throw error;
  }
  const payload = { version: NON_GIT_CHOICES_VERSION, choices: nextChoices };
  await atomicWriteFile(path, `${JSON.stringify(payload, null, 2)}\n`);
  return { ok: true, path, key, choice, changed: true, choices: nextChoices };
}

export async function isNonGitDeclined(dir, context = machineContext()) {
  const { choices } = await readNonGitChoices(context);
  const key = await canonicalKey(dir);
  const abs = resolve(dir);
  const entry = (Object.hasOwn(choices, key) ? choices[key] : null) ?? (Object.hasOwn(choices, abs) ? choices[abs] : null);
  return entry?.declined === true || entry?.choice === 'declined';
}

export function renderNonGitBootstrapDirective({ cli = cliName() } = {}) {
  return [
    `This folder is not a git repo and has no project memory (${cli}).`,
    'Ask the user whether to turn it into a git repo with project memory.',
    `- If yes: ask for a repo name and run \`${cli} bootstrap-repo --name "<name>"\` (or MCP \`mnema_bootstrap_repo\`).`,
    `- If no: run \`${cli} bootstrap-repo --decline\` (or MCP \`mnema_bootstrap_repo\` with \`decline: true\`).`,
  ].join('\n');
}

async function hasLegacyMnemaStore(root) {
  const dir = join(root, '.mnema');
  return Boolean(await statOrNull(join(dir, 'events.jsonl')) || await statOrNull(join(dir, 'policy.yaml')));
}

export async function resolveLegacyStoreEnv(dir, env = process.env, { verifyPointer = false } = {}) {
  if (typeof dir !== 'string' || dir.trim() === '') return env;
  const absDir = resolve(dir);
  const realDir = resolveWithAncestorRealpath(absDir);
  if (isOffLimitsPath(absDir) || isOffLimitsPath(realDir)) return env;

  const configured = typeof env?.MNEMA_STORE_DIR === 'string' ? env.MNEMA_STORE_DIR.trim() : '';
  if (!configured || configured === '.mnema') return env;

  const configuredFound = await resolveFrom(absDir, 0, { untrusted: verifyPointer, env }).catch(() => null);
  if (configuredFound?.root) return env;

  const legacyEnv = { ...env, MNEMA_STORE_DIR: '.mnema' };
  const legacyFound = await resolveFrom(absDir, 0, { untrusted: verifyPointer, env: legacyEnv }).catch(() => null);
  if (legacyFound?.root && !isOffLimitsPath(legacyFound.root)) {
    return legacyEnv;
  }
  if (await hasLegacyMnemaStore(absDir)) {
    return legacyEnv;
  }
  return env;
}

async function resolveGitMainRoot(absCwd, fallbackRoot) {
  let targetRoot = fallbackRoot;
  try {
    const { stdout } = await execFile('git', [...SAFE_GIT_FLAGS, '-C', absCwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { timeout: 2000 });
    const commonDir = stdout.trim();
    if (commonDir && basename(commonDir) === '.git') {
      const gitMain = dirname(commonDir);
      if (fallbackRoot && await realpathOrNull(fallbackRoot) === await realpathOrNull(gitMain)) {
        targetRoot = fallbackRoot;
      } else {
        targetRoot = gitMain;
      }
    }
  } catch {
    // Keep fallbackRoot when git is missing or fails.
  }
  return targetRoot;
}

async function isBareGitRepoDir(dir) {
  const hasDotGit = await lstatOrNull(join(dir, '.git'));
  if (hasDotGit) return false;
  const hasHead = Boolean((await statOrNull(join(dir, 'HEAD')))?.isFile());
  const hasObjects = Boolean((await statOrNull(join(dir, 'objects')))?.isDirectory());
  const hasRefs = Boolean((await statOrNull(join(dir, 'refs')))?.isDirectory());
  if (hasHead && hasObjects && hasRefs) return true;
  try {
    const { stdout } = await execFile('git', [...SAFE_GIT_FLAGS, '-C', dir, 'rev-parse', '--is-bare-repository'], { timeout: 2000 });
    return stdout.trim() === 'true';
  } catch {
    return false;
  }
}

async function lstatChecked(targetPath) {
  try {
    return { ok: true, info: await lstat(targetPath) };
  } catch (error) {
    if (error.code === 'ENOENT') return { ok: true, info: null };
    return { ok: false, info: null };
  }
}

async function hasUnsafeStoreTarget(targetRoot, layout) {
  const dirTargets = [];
  let prefix = targetRoot;
  for (const segment of layout.dir) {
    prefix = join(prefix, segment);
    dirTargets.push(prefix);
  }
  dirTargets.push(
    join(targetRoot, ...layout.binDirSegments),
    join(targetRoot, ...layout.projections),
    join(targetRoot, ...layout.cache),
  );
  for (const dirPath of dirTargets) {
    const checked = await lstatChecked(dirPath);
    if (!checked.ok) return true;
    if (checked.info && (checked.info.isSymbolicLink() || !checked.info.isDirectory())) return true;
  }

  const fileTargets = [
    join(targetRoot, ...layout.events),
    join(targetRoot, ...layout.inbox),
    join(targetRoot, ...layout.freshness),
    join(targetRoot, ...layout.schemasLock),
    join(targetRoot, ...layout.policy),
    join(targetRoot, ...layout.cache, '.gitignore'),
    join(targetRoot, ...layout.binDirSegments, '.gitignore'),
    join(targetRoot, layout.shimPath),
  ];
  for (const filePath of fileTargets) {
    const checked = await lstatChecked(filePath);
    if (!checked.ok) return true;
    if (checked.info && (checked.info.isSymbolicLink() || !checked.info.isFile() || checked.info.nlink > 1)) return true;
  }

  return false;
}

async function isSymlinkGitEntry(dir) {
  if (!dir) return false;
  const info = await lstatOrNull(join(dir, '.git'));
  return Boolean(info?.isSymbolicLink());
}

export async function ensureMemoryInitialized(cwd, { env = process.env, preferLegacyMnema = false, allowTmp, now = new Date(), untrusted = false, verifyPointer = untrusted } = {}) {
  if (typeof cwd !== 'string' || cwd.trim() === '') {
    return { ok: false, action: 'skipped', reason: 'invalid directory', root: null, isGit: false };
  }
  const absCwd = resolve(cwd);
  const cwdStat = await statOrNull(absCwd);
  if (!cwdStat || !cwdStat.isDirectory()) {
    return { ok: false, action: 'skipped', reason: 'directory does not exist', root: null, isGit: false };
  }
  const realCwd = resolveWithAncestorRealpath(absCwd);
  if (isOffLimitsPath(absCwd) || isOffLimitsPath(realCwd)) {
    return { ok: true, action: 'skipped', reason: 'excluded path', excluded: true, root: null, isGit: false };
  }

  const found = await resolveFrom(absCwd, 0, { untrusted: verifyPointer, env });
  if (found.top && await isSymlinkGitEntry(found.top)) {
    return { ok: false, action: 'skipped', reason: 'refusing symlinked .git', root: null, isGit: true };
  }
  if (found.root && !isOffLimitsPath(found.root)) {
    return {
      ok: true,
      action: 'existing',
      root: found.root,
      storeDir: resolveStoreLayout(found.root, env).dirPosix,
      isGit: found.top !== null,
    };
  }
  const configured = typeof env?.MNEMA_STORE_DIR === 'string' ? env.MNEMA_STORE_DIR.trim() : '';
  if (configured && configured !== '.mnema') {
    const legacyFound = await resolveFrom(absCwd, 0, { untrusted: verifyPointer, env: { ...env, MNEMA_STORE_DIR: '.mnema' } });
    if (legacyFound.root && !isOffLimitsPath(legacyFound.root)) {
      return {
        ok: true,
        action: 'existing',
        root: legacyFound.root,
        storeDir: '.mnema',
        isGit: legacyFound.top !== null,
      };
    }
  }
  if (await hasLegacyMnemaStore(absCwd)) {
    return { ok: true, action: 'existing', root: absCwd, storeDir: '.mnema', isGit: found.top !== null };
  }

  if (isExcludedAutoInitPath(absCwd, { env, allowTmp })) {
    return { ok: true, action: 'skipped', reason: 'excluded path', excluded: true, root: null, isGit: false };
  }

  if (found.top === null) {
    if (await isBareGitRepoDir(absCwd)) {
      return { ok: true, action: 'skipped', reason: 'bare repository', root: null, isGit: true };
    }
    return { ok: true, action: 'non-git', root: null, isGit: false };
  }
  if (found.bare) {
    return { ok: true, action: 'skipped', reason: 'bare repository', root: null, isGit: true };
  }

  const targetRoot = verifyPointer
    ? (found.defaultRoot ?? found.top)
    : await resolveGitMainRoot(absCwd, found.defaultRoot ?? found.top);
  if (!targetRoot) {
    return { ok: true, action: 'skipped', reason: 'excluded repository root', excluded: true, root: null, isGit: true };
  }
  if (await isSymlinkGitEntry(targetRoot)) {
    return { ok: false, action: 'skipped', reason: 'refusing symlinked .git', root: null, isGit: true };
  }
  if (isOffLimitsPath(targetRoot) || isOffLimitsPath(resolveWithAncestorRealpath(targetRoot))) {
    return { ok: true, action: 'skipped', reason: 'excluded repository root', excluded: true, root: null, isGit: true };
  }

  if (await hasLegacyMnemaStore(targetRoot)) {
    return { ok: true, action: 'existing', root: targetRoot, storeDir: '.mnema', isGit: true };
  }
  if (await isStore(targetRoot, env)) {
    return { ok: true, action: 'existing', root: targetRoot, storeDir: resolveStoreLayout(targetRoot, env).dirPosix, isGit: true };
  }

  if (isExcludedAutoInitPath(targetRoot, { env, allowTmp })) {
    return { ok: true, action: 'skipped', reason: 'excluded repository root', excluded: true, root: null, isGit: true };
  }

  // The user said no to memory here. The store checks above come first, so a
  // later explicit init, stage or handoff turns memory on again.
  if (await isNonGitDeclined(targetRoot, machineContext({ env }))) {
    return { ok: true, action: 'skipped', reason: 'declined', declined: true, root: null, isGit: true };
  }

  const rootLstat = await lstatOrNull(targetRoot);
  if (!rootLstat || rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    return { ok: false, action: 'skipped', reason: 'refusing symlinked repository root', root: null, isGit: true };
  }

  const initEnv = preferLegacyMnema ? { ...env, MNEMA_STORE_DIR: '.mnema' } : env;
  const layout = resolveStoreLayout(targetRoot, initEnv);
  if (await hasUnsafeStoreTarget(targetRoot, layout)) {
    return { ok: false, action: 'skipped', reason: 'refusing unsafe or symlinked store target', root: null, isGit: true };
  }

  // Setup writes inside the git dir, which an unverified pointer would let another project choose.
  const setup = !untrusted && (!verifyPointer || await ownsGitDir(targetRoot));
  const { lostLedger } = await initMemoryProject(targetRoot, { now, setup, env: initEnv });
  if (setup) {
    await ensureTeamFiles(targetRoot, { env: initEnv }).catch(() => {});
  } else {
    const storeGitignore = join(targetRoot, layout.gitignorePath);
    if (!await unsafeFileTarget(storeGitignore) && !await lstatOrNull(storeGitignore)) {
      await writeFile(storeGitignore, `${MEMORY_GITIGNORE_LINES.join('\n')}\n`, { encoding: 'utf8', flag: 'wx' }).catch(() => {});
    }
  }
  if (discoveryEnabled(env)) {
    await registerProject(targetRoot, machineContext({ env }), { now }).catch(() => {});
  }

  return {
    ok: true,
    action: 'initialized',
    root: targetRoot,
    storeDir: layout.dirPosix,
    isGit: true,
    lostLedger,
  };
}

async function readStoreCounts(root, effEnv) {
  const paths = memoryPaths(root, effEnv);
  const ledger = await readJsonlFile(paths.events);
  const inbox = await readJsonlFile(paths.inbox);
  const folded = foldSupersession(ledger.records);
  const accepted = folded.filter((record) => record?.status === 'accepted').length;
  const candidates = inbox.records.length;
  return {
    accepted,
    candidates,
    ledger: ledger.records.length,
    total: ledger.records.length + candidates,
  };
}

// `selfHeal: false` leaves the store as it is: healing runs commands its
// policy.yaml names, which an untrusted root must not decide. `verifyPointer`: a
// `.git` file counts only when the repository it names points back to this folder.
export async function projectStatus(root, { env = process.env, now = new Date(), allowTmp, selfHeal = true, verifyPointer = false } = {}) {
  const absRoot = resolve(root ?? process.cwd());
  const excluded = isExcludedAutoInitPath(absRoot, { env, allowTmp });
  const headless = isHeadlessReviewer(env);

  let initRes = null;
  if (!excluded && !headless) {
    initRes = await ensureMemoryInitialized(absRoot, { env, now, allowTmp, verifyPointer });
  }

  const effEnv0 = await resolveLegacyStoreEnv(absRoot, env, { verifyPointer });
  const found = await resolveFrom(absRoot, 0, { untrusted: verifyPointer, env: effEnv0 });
  let resolvedRoot = initRes?.root ?? found.root ?? null;
  let storeDir = initRes?.storeDir ?? (resolvedRoot ? resolveStoreLayout(resolvedRoot, effEnv0).dirPosix : null);
  const isBare = Boolean(found.bare || await isBareGitRepoDir(absRoot));
  const isGit = initRes?.isGit ?? found.top !== null;
  const ownRoot = found.defaultRoot ?? found.top;
  const gitRoot = (isGit && !isBare) ? (resolvedRoot ?? (verifyPointer ? ownRoot : await resolveGitMainRoot(absRoot, ownRoot))) : null;

  if (!resolvedRoot && gitRoot && await hasLegacyMnemaStore(gitRoot)) {
    resolvedRoot = gitRoot;
    storeDir = '.mnema';
  } else if (!resolvedRoot && !isGit && await hasLegacyMnemaStore(absRoot)) {
    resolvedRoot = absRoot;
    storeDir = '.mnema';
  }

  const isExcluded = excluded || Boolean(initRes?.excluded);
  const initialized = Boolean(resolvedRoot && storeDir);
  const storePath = initialized ? join(resolvedRoot, ...storeDir.split('/')) : null;
  const effEnv = storeDir ? { ...env, MNEMA_STORE_DIR: storeDir } : env;
  if (selfHeal && !headless && initialized && !isExcluded && !isOffLimitsPath(resolvedRoot)) {
    await ensureSsotMigration(resolvedRoot, { env: effEnv, now }).catch(() => null);
  }
  const counts = initialized ? await readStoreCounts(resolvedRoot, effEnv) : { accepted: 0, candidates: 0, ledger: 0, total: 0 };
  const declined = !initialized && !isExcluded && !isBare
    ? await isNonGitDeclined(gitRoot ?? absRoot, machineContext({ env }))
    : false;

  // A linked worktree in an excluded folder still uses the main checkout's store, so
  // the report is about that store. What this call may write is decided above, from
  // the folder it was asked about.
  const reportedExcluded = isExcluded && !(initialized && resolvedRoot !== absRoot && !isExcludedAutoInitPath(resolvedRoot, { env, allowTmp }));
  let status = 'uninitialized';
  if (reportedExcluded) status = 'excluded';
  else if (isBare) status = 'bare';
  else if (initialized) status = 'initialized';
  else if (declined) status = 'declined';
  else if (!isGit) status = 'non-git';

  const autoInitialized = initRes?.action === 'initialized';
  const lines = [
    `Status: ${status}${autoInitialized ? ' (auto-initialized)' : ''}`,
    `Root: ${resolvedRoot ?? absRoot}`,
    `Git: ${isGit ? (gitRoot ?? 'yes') : 'no'}`,
    `Store: ${storePath ?? 'none'}`,
    `Records: ${counts.accepted} accepted, ${counts.candidates} candidate(s)`,
  ];
  if (initRes?.lostLedger) lines.push('', lostLedgerNotice(memoryPaths(resolvedRoot, effEnv), cliName(env)));
  if (status === 'non-git') {
    lines.push('', renderNonGitBootstrapDirective({ cli: cliName(env) }));
  }

  return {
    ok: true,
    text: `${lines.join('\n')}\n`,
    root: resolvedRoot ?? absRoot,
    store_dir: storeDir,
    store_path: storePath,
    initialized,
    auto_initialized: autoInitialized,
    lost_ledger: Boolean(initRes?.lostLedger),
    git: isGit,
    git_root: gitRoot,
    excluded: reportedExcluded,
    declined,
    status,
    counts,
  };
}

function diagnostic(code, path, message) {
  return { code, path, message };
}

function validateRepoName(name) {
  if (typeof name !== 'string') return 'must be a non-empty string';
  const trimmed = name.trim();
  if (trimmed.length === 0) return 'must not be blank';
  if (name.length > 120) return 'must be at most 120 characters';
  if (CONTROL_CHAR_PATTERN.test(name)) return 'must not contain control characters';
  if (name.includes('/') || name.includes('\\')) return 'must not contain path separators';
  if (trimmed === '.' || trimmed === '..') return 'must be a valid repository name';
  return null;
}

// `verifyPointer`: as in projectStatus.
export async function bootstrapRepo(targetPath, { name, decline = false, env = process.env, now = new Date(), allowTmp, verifyPointer = false } = {}) {
  if (typeof targetPath !== 'string' || targetPath.trim() === '') {
    return { ok: false, diagnostics: [diagnostic('bootstrap.invalid_path', 'path', 'target path is required')] };
  }
  const absTarget = resolve(targetPath);
  const linfo = await lstatOrNull(absTarget);
  if (!linfo || linfo.isSymbolicLink() || !linfo.isDirectory()) {
    return { ok: false, diagnostics: [diagnostic('bootstrap.invalid_path', absTarget, 'target path must be an existing non-symlink directory')] };
  }
  if (isExcludedAutoInitPath(absTarget, { env, allowTmp })) {
    return { ok: false, diagnostics: [diagnostic('bootstrap.excluded_path', absTarget, 'target path is excluded from project memory initialization')] };
  }

  const hasName = name !== undefined && name !== null;
  if (decline && hasName) {
    return { ok: false, diagnostics: [diagnostic('bootstrap.invalid_args', 'arguments', 'provide either name or decline, not both')] };
  }
  if (!decline && !hasName) {
    return { ok: false, diagnostics: [diagnostic('bootstrap.invalid_args', 'arguments', 'provide either name or decline')] };
  }

  const gitEntry = await lstatOrNull(join(absTarget, '.git'));
  if (gitEntry?.isSymbolicLink()) {
    return { ok: false, diagnostics: [diagnostic('bootstrap.symlink_git', absTarget, 'refusing symlinked .git entry')] };
  }

  const found = await resolveFrom(absTarget, 0, { untrusted: verifyPointer, env });
  const mainRoot = async (top) => (verifyPointer ? (found.defaultRoot ?? top) : resolveGitMainRoot(absTarget, found.defaultRoot ?? top));
  if (found.bare || (!gitEntry && await isBareGitRepoDir(absTarget))) {
    return { ok: false, diagnostics: [diagnostic('bootstrap.bare_repo', absTarget, 'cannot bootstrap inside a bare git repository')] };
  }

  const context = machineContext({ env });
  if (decline) {
    // In a repository the choice covers all its folders and linked worktrees.
    const declinedRoot = found.top === null ? absTarget : await mainRoot(found.top);
    const recorded = await recordNonGitChoice(declinedRoot, 'declined', context, { now });
    if (!recorded.ok) {
      return { ok: false, diagnostics: [diagnostic('bootstrap.choice_failed', recorded.path, recorded.skipped ?? 'could not record choice')] };
    }
    return {
      ok: true,
      action: 'declined',
      root: declinedRoot,
      declined: true,
      text: `Recorded that project memory is declined for ${declinedRoot}. Memory that already exists there is kept and stays in use.`,
    };
  }

  if (found.top !== null && await canonicalKey(found.top) !== await canonicalKey(absTarget)) {
    return { ok: false, diagnostics: [diagnostic('bootstrap.git_subdir', absTarget, 'target path is a subdirectory of an existing git repository')] };
  }

  const nameError = validateRepoName(name);
  if (nameError) {
    return { ok: false, diagnostics: [diagnostic('bootstrap.invalid_name', 'name', nameError)] };
  }

  if (!gitEntry) {
    await execFile('git', ['init', '-b', 'main'], { cwd: absTarget });
  }

  if (verifyPointer && !await ownsGitDir(absTarget)) {
    return { ok: false, diagnostics: [diagnostic('bootstrap.unverified_git', absTarget, 'the .git file names a repository that does not point back to this folder')] };
  }

  const initEnv = await hasLegacyMnemaStore(absTarget) ? { ...env, MNEMA_STORE_DIR: '.mnema' } : env;
  const layout = resolveStoreLayout(absTarget, initEnv);
  if (await hasUnsafeStoreTarget(absTarget, layout)) {
    return { ok: false, diagnostics: [diagnostic('bootstrap.unsafe_store', absTarget, 'refusing unsafe or symlinked store target')] };
  }

  const paths = await initMemoryProject(absTarget, { now, setup: true, env: initEnv });
  await ensureTeamFiles(absTarget, { env: initEnv }).catch(() => {});
  if (discoveryEnabled(env)) {
    await registerProject(absTarget, context, { now }).catch(() => {});
  }
  await recordNonGitChoice(await mainRoot(absTarget), null, context, { now }).catch(() => {});

  return {
    ok: true,
    action: 'bootstrapped',
    root: absTarget,
    name: name.trim(),
    store_dir: layout.dirPosix,
    store_path: paths.dir,
    git: true,
    text: `Bootstrapped git repo (${name.trim()}) and project memory at ${relative(process.cwd(), paths.dir) || paths.dir}.`,
  };
}
