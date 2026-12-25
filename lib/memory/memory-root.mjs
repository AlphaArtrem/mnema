// Which project memory a command uses when no explicit root is given. ONE
// resolver serves the CLI (start = cwd) and the hooks (start = the session
// project dir, the hook's cwd, the process cwd), so both always choose the
// same store. It reads the filesystem only (no git subprocess), because hooks
// must stay fast.
//
// Invariants:
//  - A "store" is `.mnema` holding `events.jsonl` or `policy.yaml`; an
//    empty or cache-only directory is not one and is never adopted.
//  - The nearest store walking up from the start wins, never above the
//    checkout's top (the first directory with a `.git` entry).
//  - Failing that: a submodule uses its superproject's store, a linked
//    worktree its main checkout's.
//  - A linked worktree's own store (tracked or untracked) is shadowed by the
//    main checkout's store and never written to, with a warning.
//  - Outside git, the nearest real store up to (not including) $HOME; with
//    none, the CLI uses the start directory.
import { execFile as execFileCallback } from 'node:child_process';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { resolveStoreLayout, resolveStoreSegments } from './layout.mjs';
import { SAFE_GIT_FLAGS } from './git-provenance.mjs';

const execFile = promisify(execFileCallback);

// Setup commands that act on the directory they are run in.
export const CWD_ROOT_COMMANDS = new Set(['init', 'setup', 'scaffold', 'hooks', 'schedule', 'ai', 'status', 'bootstrap-repo']);

// Commands whose evidence is THIS checkout's own working changes (or that
// edit its files): in a linked worktree or submodule without a store of its
// own, those changes do not exist in the main checkout's store's world yet,
// so recording them there would be wrong. Everything else is safe to run on
// the shared store.
const CHECKOUT_CHANGE_COMMANDS = new Set(['close-session', 'instructions']);

// Reads that report "no project memory" instead of failing when no store can
// be chosen at all (a worktree of a bare repository).
const READ_COMMANDS = new Set(['search', 'boot', 'show', 'list', 'tool', 'guard', 'validate', 'doctor', 'report']);
const READ_SUBCOMMANDS = { freshness: new Set(['status']), review: new Set(['list', 'digest']) };

export function classifyCommand(command, positional = [], options = {}) {
  if (CWD_ROOT_COMMANDS.has(command)) return 'cwd';
  if (command === 'import' && positional[0] === 'claude-auto') return 'cwd';
  // `instructions status` only reads; propose/apply write this checkout's files.
  if (command === 'instructions' && positional[0] === 'status') return 'read';
  if (CHECKOUT_CHANGE_COMMANDS.has(command)) return 'checkout-changes';
  if (READ_COMMANDS.has(command) || READ_SUBCOMMANDS[command]?.has(positional[0])) return 'read';
  // Bare, these read; with text from stdin or a file, or an attempt verdict, they write.
  if (['attempt', 'stage', 'handoff'].includes(command) && positional.length === 0) {
    const writes = Boolean(options.stdin || options.file || (command === 'attempt' && options.verdict));
    return writes ? 'write' : 'read';
  }
  return 'write';
}

async function exists(path) {
  try {
    return await stat(path);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

// True when `dir` holds a project memory store (see the invariants above).
export async function isStore(dir, env = process.env) {
  const base = join(dir, ...resolveStoreSegments(dir, env));
  return Boolean(await exists(join(base, 'events.jsonl')) || await exists(join(base, 'policy.yaml')));
}

async function readGitPointer(top) {
  try {
    const match = (await readFile(join(top, '.git'), 'utf8')).match(/^gitdir:\s*(.+?)\s*$/m);
    return match ? resolve(top, match[1]) : null;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

// A borrowed main store is appropriate only if its registered worktree
// points back to this checkout. A standalone .git pointer can be fabricated.
async function registeredWorktree(top, gitDir, common) {
  try {
    const realGitDir = await realpath(gitDir);
    if (dirname(realGitDir) !== join(await realpath(common), 'worktrees')) return false;
    const backlink = (await readFile(join(realGitDir, 'gitdir'), 'utf8')).trim();
    return await realpath(resolve(realGitDir, backlink)) === join(await realpath(top), '.git');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

// `core.worktree` of a git dir. Git moves it to config.worktree under a sparse checkout, and
// quotes a path that holds `#`, `;` or outer spaces.
async function configuredWorktree(gitDir) {
  let value;
  for (const name of ['config', 'config.worktree']) {
    try {
      value = (await readFile(join(gitDir, name), 'utf8')).match(/^\s*worktree\s*=\s*(.+?)\s*$/m)?.[1] ?? value;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return value?.replace(/^"(.*)"$/, '$1').replace(/\\(["\\])/g, '$1');
}

// The same check for a submodule: its git dir names its checkout in `core.worktree`.
async function registeredSubmodule(top, gitDir) {
  try {
    const realGitDir = await realpath(gitDir);
    const worktree = await configuredWorktree(realGitDir);
    return worktree !== undefined && await realpath(resolve(realGitDir, worktree)) === await realpath(top);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

// What a checkout whose `.git` is a file points at:
// { kind: 'worktree', main } (main null for a bare repository), or
// { kind: 'submodule', superproject }, or null for anything unreadable.
async function describeGitFile(top, untrusted) {
  if (untrusted && !(await lstat(join(top, '.git'))).isFile()) return null;
  const gitDir = await readGitPointer(top);
  if (!gitDir) return null;
  let common = null;
  try {
    common = resolve(gitDir, (await readFile(join(gitDir, 'commondir'), 'utf8')).trim());
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
  if (common) {
    if (untrusted && !await registeredWorktree(top, gitDir, common)) return null;
    return { kind: 'worktree', main: basename(common) === '.git' ? dirname(common) : null };
  }
  // A submodule's git dir lives at <superproject>/.git/modules/<name>.
  if (untrusted && !await registeredSubmodule(top, gitDir)) return null;
  const parts = (untrusted ? await realpath(gitDir) : gitDir).split(sep);
  const at = parts.indexOf('.git');
  if (at > 0 && parts[at + 1] === 'modules') return { kind: 'submodule', superproject: parts.slice(0, at).join(sep) || sep };
  return null;
}

// True when git's own files for this checkout may be written on an unverified project's word: `.git`
// is a real folder, or a pointer to a repository that points back here.
export async function ownsGitDir(top) {
  const info = await lstat(join(top, '.git')).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (info === null || info.isDirectory()) return true;
  return await describeGitFile(top, true) !== null;
}

// First directory from `start` up to and including `top` that has a store.
async function nearestStore(start, top, env = process.env) {
  let current = start;
  for (;;) {
    if (await isStore(current, env)) return current;
    if (current === top) return null;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

// The first directory from `start` upward with a `.git` entry, with its kind.
async function findTop(start) {
  let current = start;
  for (;;) {
    const info = await exists(join(current, '.git'));
    if (info) return { top: current, kind: info.isDirectory() ? 'dir' : 'file' };
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

// Outside git the project's own subfolders are still part of the project
// (hooks report a subdirectory cwd), so walk up for a real store; stop before
// $HOME and the filesystem root, where a store is never the project's.
// Cache-only `.mnema` directories are not stores (see isStore).
async function nearestStoreOutsideGit(start, env = process.env) {
  const home = resolve(homedir());
  let current = start;
  for (;;) {
    if (current === home && current !== start) return null;
    if (await isStore(current, env)) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

// True when git tracks `<store>/events.jsonl` inside `dir`. Runs git, but
// only for a linked worktree that has a store beside the main checkout's.
async function isTracked(dir, env = process.env) {
  try {
    const eventsRel = resolveStoreLayout(dir, env).events.join('/');
    await execFile('git', [...SAFE_GIT_FLAGS, 'ls-files', '--error-unmatch', '--', eventsRel], { cwd: dir });
    return true;
  } catch (error) {
    if (typeof error.code === 'number') return false;
    throw error;
  }
}

// A linked worktree with a store of its own while the main checkout exists:
// the main checkout's store always wins (tracked or untracked), and the
// worktree store is shadowed with a warning. Sets result.root, result.via,
// result.worktreeTop, result.shadowedWorktreeStore, result.trackedWorktreeStore,
// and result.warning.
async function settleWorktreeStore(result, own, top, untrusted, env = process.env) {
  const described = await describeGitFile(top, untrusted);
  if (described?.kind !== 'worktree' || !described.main) return;
  const mainHasStore = await isStore(described.main, env);
  const tracked = !untrusted && await isTracked(own, env);
  const ownMemory = join(own, ...resolveStoreSegments(own, env));
  const mainMemory = join(described.main, ...resolveStoreSegments(described.main, env));
  result.root = mainHasStore ? described.main : null;
  result.via = 'worktree';
  result.defaultRoot = described.main;
  result.worktreeTop = top;
  result.shadowedTop = null;
  result.shadowedWorktreeStore = own;
  result.trackedWorktreeStore = tracked ? own : null;
  if (untrusted) {
    result.warning = 'using the main checkout memory; the Codex user hook does not inspect the Git index to choose between linked-worktree stores';
  } else if (tracked) {
    result.warning = `ignoring the git-tracked store ${ownMemory} in this linked worktree; using the main checkout's store ${mainMemory}`;
  } else {
    result.warning = `ignoring the untracked store ${ownMemory} in this linked worktree; using the main checkout's store ${mainMemory}. Move its records into that store, then remove it`;
  }
}

// Resolves one start directory. Returns
// { root, defaultRoot, top, via, shadowedTop, worktreeTop, shadowedWorktreeStore, trackedWorktreeStore }:
//  - root: the store to use, or null when there is none;
//  - defaultRoot: where a first write belongs when there is no store (the
//    main checkout / superproject, never a subfolder or linked worktree);
//  - top: the checkout the start lives in (null outside git);
//  - via: 'worktree' or 'submodule' when root is another checkout's;
//  - shadowedTop: the toplevel when a nested store was chosen over a store
//    that the toplevel also has;
//  - worktreeTop: the linked worktree's checkout top when `via === 'worktree'`;
//  - shadowedWorktreeStore / trackedWorktreeStore: the worktree store shadowed by main.
export async function resolveFrom(start, depth = 0, { untrusted = false, env = process.env } = {}) {
  const result = {
    root: null,
    defaultRoot: null,
    top: null,
    via: null,
    shadowedTop: null,
    worktreeTop: null,
    shadowedWorktreeStore: null,
    trackedWorktreeStore: null,
    bare: false,
    warning: null,
  };
  const located = await findTop(start);
  if (!located) {
    result.root = await nearestStoreOutsideGit(start, env);
    return result;
  }
  const { top, kind } = located;
  result.top = top;
  result.defaultRoot = top;

  const own = await nearestStore(start, top, env);
  if (own) {
    result.root = own;
    if (own !== top && await isStore(top, env)) result.shadowedTop = top;
    if (kind === 'file') await settleWorktreeStore(result, own, top, untrusted, env);
    return result;
  }
  if (kind !== 'file') return result;

  const described = await describeGitFile(top, untrusted);
  if (!described) return result;
  if (described.kind === 'submodule') {
    result.via = 'submodule';
    if (depth >= 5) return result;
    const outer = await resolveFrom(described.superproject, depth + 1, { untrusted, env });
    result.defaultRoot = outer.root ?? outer.defaultRoot ?? top;
    result.root = outer.root;
    return result;
  }
  result.via = 'worktree';
  if (!described.main) {
    // A worktree of a bare repository has no main checkout to hold memory.
    result.bare = true;
    result.via = null;
    return result;
  }
  result.worktreeTop = top;
  result.defaultRoot = described.main;
  if (await isStore(described.main, env)) result.root = described.main;
  return result;
}

// `path` relative to the linked worktree it lies in, when that worktree uses the memory at `root`;
// null for any other path. The file itself need not exist yet.
export async function worktreeRelativePath(path, root, { untrusted = false, env = process.env } = {}) {
  if (typeof path !== 'string' || !isAbsolute(path)) return null;
  try {
    const found = await resolveFrom(dirname(path), 0, { untrusted, env });
    if (found.via !== 'worktree' || !found.root || !found.worktreeTop) return null;
    if (await realpath(found.root) !== await realpath(root)) return null;
    return relative(found.worktreeTop, path).replace(/\\/g, '/');
  } catch {
    // An unreadable git folder: the path is matched as it was given.
    return null;
  }
}

// The CLI's entry. Returns { root, reason, toplevel, crossCheckout,
// shadowedTop, via, bare }. reason: explicit, command, no-git, found,
// superproject, main-checkout, toplevel, bare-no-memory.
export async function resolveCliRoot({ cwd, explicitRoot, command, positional = [] }) {
  const base = {
    toplevel: null,
    crossCheckout: false,
    shadowedTop: null,
    worktreeTop: null,
    shadowedWorktreeStore: null,
    trackedWorktreeStore: null,
    via: null,
    bare: false,
    warning: null,
  };
  if (explicitRoot) return { ...base, root: resolve(explicitRoot), reason: 'explicit' };
  if (CWD_ROOT_COMMANDS.has(command) || (command === 'import' && positional[0] === 'claude-auto')) {
    return { ...base, root: cwd, reason: 'command' };
  }

  const found = await resolveFrom(cwd);
  if (found.top === null) return { ...base, root: found.root ?? cwd, reason: 'no-git' };
  const shared = {
    ...base,
    toplevel: found.top,
    shadowedTop: found.shadowedTop,
    worktreeTop: found.worktreeTop,
    shadowedWorktreeStore: found.shadowedWorktreeStore,
    trackedWorktreeStore: found.trackedWorktreeStore,
    via: found.via,
    bare: found.bare,
    warning: found.warning,
  };
  if (found.bare) return { ...shared, root: found.top, reason: 'bare-no-memory' };
  const root = found.root ?? found.defaultRoot;
  const cross = found.via !== null && root !== found.top;
  let reason = 'toplevel';
  if (found.root && !cross) reason = 'found';
  else if (cross) reason = found.via === 'submodule' ? 'superproject' : 'main-checkout';
  return { ...shared, root, reason, crossCheckout: cross };
}

// Checks an explicit --root before a write that would start a store there:
// { error } when the folder does not exist, { warning } when commands run in
// that folder without --root would use another project's memory.
export async function checkExplicitRoot(root) {
  const info = await exists(root);
  if (!info?.isDirectory()) return { error: `--root ${root} is not an existing directory; nothing was written` };
  const usual = await resolveCliRoot({ cwd: root, command: 'stage' });
  if (await realpath(usual.root) === await realpath(root)) return {};
  return { warning: `writing to ${root} because of --root; without it, commands run there use the memory at ${usual.root}` };
}

// The error a command must stop with under this resolution, or null.
export function rootRefusal(resolution, command, positional = [], options = {}) {
  const kind = classifyCommand(command, positional, options);
  if (kind === 'cwd' || kind === 'read') return null;
  if (resolution.bare) {
    return `this worktree belongs to a bare repository and has no project memory; ${command} cannot choose where to write, so pass --root <dir> to name the project memory`;
  }
  if (resolution.crossCheckout && kind === 'checkout-changes' && resolution.via === 'submodule') {
    return `${command} captures this checkout's own changes, but this submodule has no project memory of its own and its changes do not exist in the main checkout yet. Run it in the main checkout after merging.`;
  }
  return null;
}

// True when the resolved root is not the checkout the user is standing in,
// so a write deserves a one-line notice.
export function isRedirected(resolution) {
  return resolution.toplevel !== null && resolution.root !== resolution.toplevel;
}
