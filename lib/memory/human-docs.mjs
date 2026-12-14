// Human docs: which project files are documentation kept for people, and how
// much of it memory covers.
//
// Agents take project context from memory; docs are human reference. A path
// is a human doc when it has a prose extension (doc-files.mjs) and either
// matches a `context.human_docs` glob (default `docs/**`) or is a doc memory
// has imported (doc-coverage.json). These never count, whatever the globs
// say: agent instruction files (AGENTS.md, CLAUDE.md, AGENT.md, GEMINI.md),
// READMEs outside `docs/` (they document tooling and source code), and tool
// directories (`.mnema/`, `.claude/`, `.codex/`, `.cursor/`, `.agents/`,
// `.github/`, `node_modules/`).
//
// The coverage summary (summarizeMemoryCoverage) is the one-line note in boot
// context that tells an agent when memory may be incomplete: human docs not
// imported yet, changed since their import, or with extraction unfinished,
// and doc facts still waiting for review.
import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { DOC_FILE_EXTENSIONS } from './doc-files.mjs';
import { pathPatternMatches } from './guard.mjs';
import { docClass } from './doc-scan.mjs';

export const INSTRUCTION_FILE_NAMES = Object.freeze(['agents.md', 'claude.md', 'agent.md', 'gemini.md']);
const TOOL_DIRS = new Set(['.mnema', '.claude', '.codex', '.cursor', '.agents', '.github', '.git', 'node_modules']);
const WALK_SKIP = new Set(['.git', '.mnema', 'node_modules', 'dist', 'build', 'out', 'coverage', '.next']);
export const HUMAN_DOC_LIMITS = Object.freeze({ files: 500, bytes: 2 * 1024 * 1024, depth: 6, listed: 3 });

// Project-relative posix form of `path` (absolute paths inside `root` are made
// relative), or null for a path outside the project.
export function projectRelative(path, root) {
  let value = String(path ?? '').trim().replace(/\\/g, '/');
  if (value === '') return null;
  if (isAbsolute(value)) {
    if (!root) return null;
    value = relative(resolve(root), value).replace(/\\/g, '/');
  }
  while (value.startsWith('./')) value = value.slice(2);
  value = value.replace(/\/+$/, '');
  if (value === '' || value === '.' || value === '..' || value.startsWith('../') || isAbsolute(value)) return null;
  return value;
}

// True when a path can never be a human doc: tool directories, agent
// instruction files, and READMEs outside docs/.
function excludedDocPath(path) {
  const segments = path.split('/');
  if (TOOL_DIRS.has(segments[0])) return true;
  const name = basename(path).toLowerCase();
  if (INSTRUCTION_FILE_NAMES.includes(name)) return true;
  return /^readme(\.|$)/.test(name) && segments[0] !== 'docs';
}

function hasDocExtension(path) {
  return DOC_FILE_EXTENSIONS.includes(extname(path).toLowerCase());
}

// `covered` is a Set of project-relative doc paths memory has imported.
export function isHumanDoc(path, { globs = [], covered = new Set() } = {}) {
  if (typeof path !== 'string' || path === '' || !hasDocExtension(path) || excludedDocPath(path)) return false;
  return covered.has(path) || globs.some((glob) => pathPatternMatches(glob, path));
}

// The directory part of a glob before its first wildcard segment
// (`docs/**` -> `docs`, `*.md` -> '').
function staticPrefix(glob) {
  const segments = [];
  for (const segment of glob.split('/')) {
    if (/[*?[]/.test(segment)) break;
    segments.push(segment);
  }
  return segments.join('/');
}

// True for a directory that only holds human docs (a Grep or Glob inside it
// reads docs): it is, or is inside, the static prefix of a `**` glob.
export function isHumanDocDir(path, { globs = [] } = {}) {
  if (typeof path !== 'string' || path === '' || excludedDocPath(`${path}/x.md`)) return false;
  return globs.some((glob) => {
    if (!glob.includes('**')) return false;
    const prefix = staticPrefix(glob);
    return prefix !== '' && (path === prefix || path.startsWith(`${prefix}/`));
  });
}

async function fileSize(path) {
  try {
    const info = await stat(path);
    return info.isFile() ? info.size : null;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

// Bounded walk of `start` (project-relative), posix paths of files with a doc
// extension. Symlinks and generated directories are skipped.
async function walkDocs(root, start, found, depth = 0) {
  if (found.size >= HUMAN_DOC_LIMITS.files || depth > HUMAN_DOC_LIMITS.depth) return;
  let entries;
  try {
    entries = await readdir(join(root, start), { withFileTypes: true });
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) return;
    throw error;
  }
  for (const entry of entries.sort((left, right) => (left.name < right.name ? -1 : Number(left.name > right.name)))) {
    if (found.size >= HUMAN_DOC_LIMITS.files) return;
    const path = start ? `${start}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (!WALK_SKIP.has(entry.name)) await walkDocs(root, path, found, depth + 1);
    } else if (entry.isFile() && hasDocExtension(path)) {
      found.add(path);
    }
  }
}

// Every existing human doc: coverage entries plus files matching the globs.
// Globs without `**` are walked from their static prefix one level deep.
export async function listHumanDocs(root, { globs = [], covered = new Set() } = {}) {
  const projectRoot = resolve(root);
  const candidates = new Set();
  for (const path of covered) if (await fileSize(join(projectRoot, path)) !== null) candidates.add(path);
  for (const glob of globs) {
    const prefix = staticPrefix(glob);
    if (prefix === glob) {
      if (await fileSize(join(projectRoot, prefix)) !== null) candidates.add(prefix);
      continue;
    }
    const found = new Set();
    if (glob.includes('**')) await walkDocs(projectRoot, prefix, found);
    else await walkDocs(projectRoot, prefix, found, HUMAN_DOC_LIMITS.depth);
    for (const path of found) candidates.add(path);
  }
  return [...candidates].filter((path) => isHumanDoc(path, { globs, covered })).sort();
}

// Current content hash of a doc, or null when it is missing or oversized.
async function docHash(root, path) {
  const absolute = join(root, path);
  const size = await fileSize(absolute);
  if (size === null || size > HUMAN_DOC_LIMITS.bytes) return null;
  // The same hash the doc importer records (importers/docs.mjs sha256Text).
  return `sha256:${createHash('sha256').update(await readFile(absolute, 'utf8'), 'utf8').digest('hex')}`;
}

// Coverage of the human docs by memory. `coverage` is readDocCoverage();
// `pendingDocFacts` the number of doc-fact candidates waiting in the inbox.
// `classes` is doc_import.classes: archive and transient docs are never
// imported as facts, so they leave the counts (`docs`, `missing`) and only
// `archive` counts the archive ones (searchable as dated chunks).
// Returns { docs, current, missing, changed, incomplete, archive, pending_doc_facts, retired? }.
export async function summarizeMemoryCoverage(root, { globs, coverage, pendingDocFacts = 0, classes, upkeep = true }) {
  const retired = upkeep === false || coverage?.retired_from_loop === true;
  const projectRoot = resolve(root);
  const covered = new Set(Object.keys(coverage.docs));
  const all = await listHumanDocs(projectRoot, { globs, covered });
  const kinds = new Map(all.map((path) => [path, docClass(path, classes)]));
  const docs = all.filter((path) => kinds.get(path) === 'default');
  const archive = all.filter((path) => kinds.get(path) === 'archive').length;
  const summary = {
    docs: docs.length,
    current: 0,
    missing: [],
    changed: [],
    incomplete: [],
    archive,
    pending_doc_facts: pendingDocFacts,
    ...(retired ? { retired: true } : {}),
  };
  for (const path of docs) {
    const entry = coverage.docs[path];
    if (!entry) {
      summary.missing.push(path);
      continue;
    }
    if (retired) {
      summary.current += 1;
      continue;
    }
    if (await docHash(projectRoot, path) !== entry.sha256) summary.changed.push(path);
    else if (!entry.complete) summary.incomplete.push(path);
    else summary.current += 1;
  }
  return summary;
}

function listed(paths) {
  const shown = paths.slice(0, HUMAN_DOC_LIMITS.listed).map((path) => `\`${path}\``).join(', ');
  return paths.length > HUMAN_DOC_LIMITS.listed ? `${shown} (+${paths.length - HUMAN_DOC_LIMITS.listed} more)` : shown;
}

// The one-line boot note, or null when the project has no human docs.
export function coverageNote(summary) {
  if (summary.retired) {
    return summary.pending_doc_facts > 0 ? `${summary.pending_doc_facts} doc fact(s) await review.` : null;
  }
  if (summary.docs === 0) return null;
  const gaps = [];
  if (summary.missing.length > 0) gaps.push(`not imported: ${listed(summary.missing)}`);
  if (summary.changed.length > 0) gaps.push(`changed since import: ${listed(summary.changed)}`);
  if (summary.incomplete.length > 0) gaps.push(`extraction unfinished: ${listed(summary.incomplete)}`);
  if (summary.pending_doc_facts > 0) gaps.push(`${summary.pending_doc_facts} doc fact(s) await review`);
  if (gaps.length === 0) return `Memory coverage: all ${summary.docs} human doc(s) imported and current.`;
  return `Memory coverage: ${summary.current} of ${summary.docs} human doc(s) imported and current; ${gaps.join('; ')}. Memory may be incomplete there: say so rather than guessing, and read a doc only if the user asks.`;
}

// The coverage part of the compact session status line, or null when the
// project has no importable docs and no archive docs. No file names: they
// are in `mnema status`.
export function coverageFragment(summary) {
  if (summary.retired) return null;
  if (summary.docs === 0 && !summary.archive) return null;
  const parts = [`${summary.current}/${summary.docs} docs current${summary.archive ? ` (${summary.archive} archive, searchable as dated chunks)` : ''}`];
  if (summary.missing.length > 0) parts.push(`${summary.missing.length} not imported`);
  if (summary.changed.length > 0) parts.push(`${summary.changed.length} changed since import`);
  if (summary.incomplete.length > 0) parts.push(`${summary.incomplete.length} unfinished`);
  return parts.join(', ');
}
