import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, extname, join, relative, resolve } from 'node:path';
import { MEMORY_SCHEMA_VERSION } from '../schema.mjs';

const IGNORED_DIRS = new Set(['.git', '.mnema', '.agents', 'node_modules', 'dist', 'build']);

export function stableMemoryId(prefix, parts) {
  const digest = createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 12);
  return `mem_${prefix}_${digest}`;
}

export function isoNow(now = new Date()) {
  return now.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function firstUsefulLine(contents) {
  return contents
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^#+\s*/, '').replace(/^[-*]\s*/, ''))
    .find((line) => line.length > 0 && !/^```/.test(line)) ?? 'Imported file needs review.';
}

export function shortQuote(value) {
  return String(value ?? '')
    .trim()
    .split(/\s+/)
    .slice(0, 25)
    .join(' ');
}

export function subjectFromPath(path) {
  return basename(path, extname(path))
    .replace(/[-_]+/g, ' ')
    .trim()
    .toLowerCase();
}

// Subject from a project-relative path without its extension, keeping the
// directories, so README.md, docs/README.md, and docs/book/README.md get
// distinct subjects (readme, docs/readme, docs/book/readme).
export function subjectFromQualifiedPath(path) {
  const normalized = String(path).replace(/\\/g, '/');
  const extension = extname(normalized);
  return (extension ? normalized.slice(0, -extension.length) : normalized)
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// Short lowercase subject derived from free text (first eight words).
export function subjectFromText(text) {
  const words = String(text ?? '')
    .toLowerCase()
    .replace(/[`*_[\]()"']/g, '')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 8);
  return words.length > 0 ? words.join(' ') : 'imported note';
}

// Caps imported statements so one long line cannot flood the review queue.
export function boundedStatement(text, maxLength = 400) {
  const value = String(text ?? '').trim();
  return value.length > maxLength ? `${value.slice(0, maxLength - 3)}...` : value;
}

export function candidateRecord({
  id,
  type,
  scope,
  subject,
  statement,
  evidence,
  tags,
  confidence = 'low',
  createdBy = 'importer',
  supersedes = [],
  // Only for `script` records; omitted entirely when not passed, so no other
  // importer carries the field (schema.mjs, isRetiredTool).
  retired = null,
  // The day a dated document says this fact is about (era.mjs). Omitted when
  // nothing dates it, which is what a live-config line looks like.
  asOf = '',
  // The heading path a document fact was read under (doc-parse.mjs
  // sectionLabel). Metadata, omitted when empty.
  section = '',
  // { doc, heading, stamp, verified_at } for a fact read from a current trusted
  // live-state section (trusted-sections.mjs). Omitted when null.
  trusted = null,
  originBranch = null,
  originWorktree = null,
  origin_branch = originBranch,
  origin_worktree = originWorktree,
  now = new Date(),
}) {
  const timestamp = isoNow(now);
  return {
    ...(retired === null ? {} : { retired }),
    ...(asOf === '' || asOf === null || asOf === undefined ? {} : { as_of: asOf }),
    ...(section === '' || section === null || section === undefined ? {} : { section }),
    ...(trusted === null ? {} : { trusted }),
    ...(typeof origin_branch === 'string' && origin_branch.trim() !== '' ? { origin_branch: origin_branch.trim() } : {}),
    ...(typeof origin_worktree === 'string' && origin_worktree.trim() !== '' ? { origin_worktree: origin_worktree.trim() } : {}),
    schema_version: MEMORY_SCHEMA_VERSION,
    id,
    type,
    scope,
    subject,
    statement,
    status: 'candidate',
    valid_from: timestamp,
    valid_until: null,
    supersedes: [...supersedes],
    superseded_by: [],
    evidence,
    confidence,
    review: {
      state: 'unreviewed',
      reviewed_by: null,
      reviewed_at: null,
    },
    tags,
    created_by: createdBy,
    created_at: timestamp,
  };
}

export async function collectFiles(root, paths, extensions) {
  const projectRoot = resolve(root);
  const starts = paths.length > 0 ? paths : ['.'];
  const files = [];

  async function visit(path) {
    const absolute = resolve(projectRoot, path);
    const info = await stat(absolute).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!info) return;

    if (info.isDirectory()) {
      if (IGNORED_DIRS.has(basename(absolute))) return;
      const entries = await readdir(absolute);
      for (const entry of entries.sort()) {
        await visit(join(relative(projectRoot, absolute), entry));
      }
      return;
    }

    if (!info.isFile()) return;
    if (!extensions.has(extname(absolute).toLowerCase())) return;
    files.push(relative(projectRoot, absolute));
  }

  for (const start of starts) await visit(start);
  return files.sort();
}

export async function readProjectFile(root, relativePath) {
  return readFile(resolve(root, relativePath), 'utf8');
}
