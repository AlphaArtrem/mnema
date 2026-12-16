// Which docs `mnema import docs` reads.
//
// Before Phase 28 a run with no path argument walked every Markdown file under
// the project root. On the pilot that reached `.claude/worktrees/*/` — three
// other Claude sessions' live git checkouts of the same repo — and
// `outputs/box-archive-*/`, snapshots of docs deleted weeks earlier. One run
// imported 341 "docs" where the project has 16, appended 1,877 candidates from
// stale duplicates, and grew per-doc coverage from 16 entries to 116 (defect
// D6). It had to be unwound by hand.
//
// Three rules now decide the set, in this order:
//
//   1. The walk never enters a nested checkout (any directory holding its own
//      `.git`), a worktree directory, a tool directory, or a build, archive,
//      or output directory. A path named on the command line is where a walk
//      starts, and the rules apply to everything below it: naming the root
//      still never reaches another session's checkout, while naming an
//      archive directory or a single file reads exactly what was asked for.
//   2. Files git reports as ignored are dropped. If git is missing or the root
//      is not a repository the check is skipped, never fatal.
//   3. With no explicit paths, only the project's tracked doc set is imported:
//      a `context.human_docs` glob, a doc memory has already imported, or one
//      of the root files the project-docs layout defines. `--include` and
//      `--exclude` globs narrow or widen that within the same safety rules.
//
// Phase 35 doc classes (`doc_import.classes`) adjust rules 1 and 3 for one
// kind of doc: a doc matching an `archive` glob is in the doc set even when it
// is not tracked and even inside an archive or output directory (the names a
// frozen copy of docs lives under, ARCHIVE_ENTERABLE_DIRS). Worktrees, tool and
// build directories, nested checkouts, and git-ignored files still apply. Each
// selected doc is tagged with its class (docClass); `transient` docs stay in
// the set so the import can report them as skipped.
//
// A run that would import an unusual number of docs memory has never seen
// stops with a clear error rather than filling the review queue.
import { execFile as execFileCallback } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import { basename, extname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { pathPatternMatches } from './guard.mjs';
import { SAFE_GIT_FLAGS } from './git-provenance.mjs';

const execFile = promisify(execFileCallback);

// Directory names a doc walk never enters. Tool and dependency directories
// hold other agents' and other packages' copies of docs; build, archive, and
// output directories hold generated or frozen copies of the project's own.
export const SKIPPED_DOC_DIRS = Object.freeze([
  '.git', '.mnema', '.agents', '.claude', '.codex', '.cursor', '.github', '.hg', '.svn',
  'node_modules', 'vendor', 'bower_components',
  'dist', 'build', 'out', 'target', 'coverage', '.next', '.nuxt', '.cache', '.venv', 'venv', '__pycache__',
  'worktrees', '.worktrees',
  'outputs', 'output', 'archive', 'archives', 'snapshots',
]);
const SKIPPED = new Set(SKIPPED_DOC_DIRS);
// The skipped names an `archive` glob may enter: directories that hold
// reports, snapshots, or earlier copies of docs, which is where a project
// keeps the history it wants indexed. Worktrees, tool and build directories
// stay closed whatever the policy says.
export const ARCHIVE_ENTERABLE_DIRS = Object.freeze(['outputs', 'output', 'archive', 'archives', 'snapshots']);
const ARCHIVE_ENTERABLE = new Set(ARCHIVE_ENTERABLE_DIRS);

// Root-level docs the project-docs layout defines, imported by default even
// when no `context.human_docs` glob covers them.
export const DEFAULT_ROOT_DOCS = Object.freeze(['README.md', 'AGENTS.md', 'CLAUDE.md', 'AGENT.md', 'GEMINI.md']);

export const DOC_SCAN_LIMITS = Object.freeze({ files: 2000, depth: 12 });
// Paths are passed to git as arguments, so the batch stays well inside the
// platform's argument-length limit.
const MAX_GIT_PATHS = 1000;

function diagnostic(code, path, message) {
  return { code, path, message };
}

function toPosix(path) {
  return path.split('\\').join('/');
}

async function statOrNull(path) {
  return stat(path).catch((error) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  });
}

// A directory that carries its own `.git` is a separate checkout: another
// worktree, a submodule, or a vendored clone. Its docs are some other tree's,
// even when the bytes look familiar.
async function isNestedCheckout(directory) {
  return (await statOrNull(join(directory, '.git'))) !== null;
}

// Could `glob` match a file somewhere under the directory `directory`? Compared
// segment by segment, so a glob like `reports/**` opens only `reports`, while a
// leading `**` opens every directory. A glob shorter than the directory also
// matches everything under it (pathPatternMatches).
function globMayMatchUnder(glob, directory) {
  const globSegments = normalizeGlob(glob).split('/');
  const dirSegments = directory.split('/');
  for (let index = 0; index < dirSegments.length; index += 1) {
    const segment = globSegments[index];
    if (segment === undefined || segment.includes('**')) return true;
    if (!pathPatternMatches(segment, dirSegments[index])) return false;
  }
  return true;
}

function normalizeGlob(glob) {
  return glob.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '');
}

// `ctx.archive` holds the archive globs; `ctx.only` is set inside an archive
// directory a glob opened, where only archive-class files are kept.
async function walk(root, directory, extensions, found, depth, skipped, ctx = { archive: [], only: null }) {
  if (found.length >= DOC_SCAN_LIMITS.files || depth > DOC_SCAN_LIMITS.depth) return;
  const entries = (await readdir(directory, { withFileTypes: true })).sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    // A symlink is never followed: it can leave the root or loop.
    if (entry.isSymbolicLink()) continue;
    const absolute = join(directory, entry.name);
    if (entry.isDirectory()) {
      const directoryPath = toPosix(relative(root, absolute));
      const opened = ARCHIVE_ENTERABLE.has(entry.name) && ctx.archive.some((glob) => globMayMatchUnder(glob, directoryPath));
      if ((SKIPPED.has(entry.name) && !opened) || await isNestedCheckout(absolute)) {
        skipped.push(directoryPath);
        continue;
      }
      await walk(root, absolute, extensions, found, depth + 1, skipped, SKIPPED.has(entry.name) ? { ...ctx, only: ctx.archive } : ctx);
    } else if (entry.isFile() && extensions.has(extname(entry.name).toLowerCase())) {
      const filePath = toPosix(relative(root, absolute));
      if (ctx.only && !classGlobMatches(ctx.only, filePath)) continue;
      found.push(filePath);
      if (found.length >= DOC_SCAN_LIMITS.files) return;
    }
  }
}

// Paths git reports as ignored, as a Set. Empty when git is unavailable or the
// root is not a repository: the ignore check is a courtesy, not a gate.
export async function gitIgnoredPaths(root, paths) {
  if (paths.length === 0 || paths.length > MAX_GIT_PATHS) return new Set();
  const lines = (text) => new Set(String(text ?? '').split('\n').map((line) => line.trim()).filter(Boolean));
  try {
    const { stdout } = await execFile('git', [...SAFE_GIT_FLAGS, '-C', root, 'check-ignore', '--', ...paths], { maxBuffer: 4 * 1024 * 1024 });
    return lines(stdout);
  } catch (error) {
    // `check-ignore` exits 1 when nothing matched, which is the common case,
    // and 128 when git is missing or the root is not a repository.
    return error.code === 1 ? lines(error.stdout) : new Set();
  }
}

// The default doc set when no paths are given: a `context.human_docs` glob, a
// doc already in coverage, or a root doc the project-docs layout defines.
export function isTrackedDoc(path, { globs = [], covered = new Set() } = {}) {
  if (covered.has(path)) return true;
  if (!path.includes('/') && DEFAULT_ROOT_DOCS.some((name) => name.toLowerCase() === path.toLowerCase())) return true;
  return globs.some((glob) => pathPatternMatches(glob, path));
}

function matchesAny(globs, path) {
  return globs.some((glob) => pathPatternMatches(glob, path));
}

// Class globs read the way a person writes them: `**/handoff*.md` also names
// `handoff.md` at the project root. The shared matcher needs a `/` before the
// name, so the leading `**/` is dropped and the rest tried again.
export function classGlobMatches(globs, path) {
  return globs.some((glob) => {
    const trimmed = normalizeGlob(glob);
    return pathPatternMatches(trimmed, path) || (trimmed.startsWith('**/') && pathPatternMatches(trimmed.slice(3), path));
  });
}

// The class of one doc path under `doc_import.classes` (a normalized
// { archive, transient } of globs): 'transient' (skipped by the import),
// 'archive' (selected, indexed, never reviewed), or 'default'. Transient wins
// when both match. Pure; paths are project-relative with forward slashes.
export function docClass(path, classes) {
  if (classGlobMatches(classes?.transient ?? [], path)) return 'transient';
  if (classGlobMatches(classes?.archive ?? [], path)) return 'archive';
  return 'default';
}

// Resolves the doc files one import run should read.
//
// Options: `paths` (explicit files or directories), `extensions` (a Set),
// `include` / `exclude` globs, `globs` (context.human_docs), `covered` (paths
// already in doc coverage), `classes` (doc_import.classes: { archive,
// transient } globs), `maxNewDocs` (the safety cap; null disables it).
//
// Returns { ok: true, files, excluded, classes } or { ok: false, diagnostics }.
// `excluded` counts what each rule dropped, so a dry run can say why;
// `classes` maps every selected path to 'default', 'archive', or 'transient'.
// Only default docs count toward `maxNewDocs`: the cap protects the review
// queue, and neither class reaches it.
export async function selectDocFiles(root, {
  paths = [],
  extensions,
  include = [],
  exclude = [],
  globs = [],
  covered = new Set(),
  classes = { archive: [], transient: [] },
  maxNewDocs = null,
} = {}) {
  const projectRoot = resolve(root);
  const excluded = { not_tracked: 0, not_included: 0, excluded_glob: 0, git_ignored: 0 };
  const explicitFiles = [];
  const walked = [];
  const skippedDirs = [];

  const walkContext = { archive: classes.archive ?? [], only: null };
  if (paths.length === 0) {
    await walk(projectRoot, projectRoot, extensions, walked, 0, skippedDirs, walkContext);
  } else {
    for (const input of paths) {
      const absolute = resolve(projectRoot, input);
      const relativePath = toPosix(relative(projectRoot, absolute));
      if (relativePath.startsWith('..')) {
        return { ok: false, diagnostics: [diagnostic('docs.outside_root', input, 'path must be inside the project root')] };
      }
      const info = await statOrNull(absolute);
      if (!info) continue;
      // An explicitly named file is read even inside a skipped directory: the
      // caller said exactly which file they mean.
      if (info.isFile()) explicitFiles.push(relativePath);
      else if (info.isDirectory()) await walk(projectRoot, absolute, extensions, walked, 0, skippedDirs, walkContext);
    }
  }

  const before = walked.length;
  let files = walked;
  if (paths.length === 0) {
    files = files.filter((path) => isTrackedDoc(path, { globs, covered }) || docClass(path, classes) === 'archive');
    excluded.not_tracked = before - files.length;
  }
  if (include.length > 0) {
    const kept = files.filter((path) => matchesAny(include, path));
    excluded.not_included = files.length - kept.length;
    files = kept;
  }
  files = [...new Set([...files, ...explicitFiles])];
  if (exclude.length > 0) {
    const kept = files.filter((path) => !matchesAny(exclude, path));
    excluded.excluded_glob = files.length - kept.length;
    files = kept;
  }

  const ignored = await gitIgnoredPaths(projectRoot, files);
  if (ignored.size > 0) {
    const kept = files.filter((path) => !ignored.has(path));
    excluded.git_ignored = files.length - kept.length;
    files = kept;
  }

  files.sort();
  const docClasses = Object.fromEntries(files.map((path) => [path, docClass(path, classes)]));
  const fresh = files.filter((path) => !covered.has(path) && docClasses[path] === 'default');
  if (maxNewDocs !== null && fresh.length > maxNewDocs) {
    return {
      ok: false,
      diagnostics: [diagnostic(
        'docs.too_many_new',
        'paths',
        `this run would import ${fresh.length} doc(s) memory has never seen, over the ${maxNewDocs} allowed by doc_import.max_new_docs. `
        + `Name the docs to import, narrow them with --include, or raise doc_import.max_new_docs if the project really has this many new docs. `
        + `First few: ${fresh.slice(0, 5).join(', ')}${fresh.length > 5 ? ', ...' : ''}`,
      )],
    };
  }

  return { ok: true, files, excluded, classes: docClasses, skipped_dirs: skippedDirs.sort(), new_docs: fresh.length };
}
