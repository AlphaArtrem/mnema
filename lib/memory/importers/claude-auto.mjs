import { execFile as execFileCallback } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readdir, readFile, realpath, rename, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { atomicWriteFile } from '../atomic-file.mjs';
import { isStore } from '../memory-root.mjs';
import { appendImportCandidates } from '../operations.mjs';
import { redactSecrets } from '../redaction.mjs';
import { initMemoryProject, memoryPaths, readMemoryCorpus } from '../store.mjs';
import { validateMemoryRecord } from '../validate.mjs';
import { recoverPendingWrites } from '../write-layer.mjs';
import {
  boundedStatement,
  candidateRecord,
  firstUsefulLine,
  isoNow,
  shortQuote,
  stableMemoryId,
  subjectFromQualifiedPath,
} from './common.mjs';

const execFile = promisify(execFileCallback);

const CHUNK_MAX_CHARS = 1600;
const MAX_JSONL_FILES = 10;
const MAX_JSONL_LINES = 25;
const MAX_JSONL_BYTES = 256 * 1024;
const MAX_WALK_STEPS = 5000;
const MAX_EVIDENCE_REF_CHARS = 1000;
const LEDGER_FILENAME = 'claude-auto-ledger.json';

const FRONTMATTER_TYPE_MAP = Object.freeze({
  feedback: 'trap',
  project: 'decision',
  reference: 'artifact',
  user: 'workflow',
});

const OFF_LIMITS_PATH_PATTERNS = Object.freeze([
  /(?:^|\/)tor[_-]vm\/(?:shared|vm-docs)(?:\/|$)/i,
  /^(?:[A-Za-z]:)?\/Users\/Shared\/torvm-handoff(?:\/|$)/i,
  /^(?:[A-Za-z]:)?\/Users\/vault(?:\/|$)/i,
  /(?:^|\/)[^/]+\.utm(?:\/|$)/i,
]);

const OFF_LIMITS_SLUG_PATTERNS = Object.freeze([
  /^(?:[A-Za-z]-)?-Users-vault(?:-|$)/i,
  /^(?:[A-Za-z]-)?-Users-Shared-torvm-handoff(?:-|$)/i,
  /tor[-_]vm[-_](?:shared|vm[-_]docs)(?:-|$)/i,
  /[^-]+-utm$/i,
]);

export function encodeClaudeProjectSlug(absPath) {
  return String(absPath).replace(/[^a-zA-Z0-9]/g, '-');
}

export function isOffLimitsPath(targetPath) {
  if (typeof targetPath !== 'string' || targetPath.trim() === '') return false;
  const normalized = targetPath.replace(/\\/g, '/');
  return OFF_LIMITS_PATH_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function isOffLimitsSlug(slug) {
  if (typeof slug !== 'string' || slug.trim() === '') return false;
  return OFF_LIMITS_SLUG_PATTERNS.some((pattern) => pattern.test(slug));
}

async function statOrNull(path) {
  try {
    return await stat(path);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'EACCES' || error.code === 'ELOOP') {
      return null;
    }
    throw error;
  }
}

async function lstatOrNull(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'EACCES') {
      return null;
    }
    throw error;
  }
}

async function isDirectoryPath(path) {
  const info = await statOrNull(path);
  return Boolean(info?.isDirectory());
}

async function realpathOrNull(path) {
  try {
    return await realpath(path);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'EACCES' || error.code === 'ELOOP') {
      return null;
    }
    throw error;
  }
}

async function readFirstLines(filePath, maxLines = MAX_JSONL_LINES, maxBytes = MAX_JSONL_BYTES) {
  let handle;
  try {
    handle = await open(filePath, 'r');
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    if (bytesRead === 0) return [];
    const lines = buffer.subarray(0, bytesRead).toString('utf8').split(/\r?\n/);
    const result = [];
    for (const line of lines) {
      if (line.trim() === '') continue;
      result.push(line);
      if (result.length >= maxLines) break;
    }
    return result;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'EACCES' || error.code === 'EISDIR') return [];
    throw error;
  } finally {
    if (handle) await handle.close();
  }
}

async function inspectJsonlSlug(slug, projectDir) {
  let entries;
  try {
    entries = await readdir(projectDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'EACCES') {
      return { cwd: null, offLimitsMatch: false };
    }
    throw error;
  }

  const jsonlFiles = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
    .map((entry) => entry.name)
    .sort()
    .slice(0, MAX_JSONL_FILES);

  let offLimitsMatch = false;
  for (const name of jsonlFiles) {
    const lines = await readFirstLines(join(projectDir, name));
    for (const line of lines) {
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof obj?.cwd !== 'string' || obj.cwd === '') continue;
      if (encodeClaudeProjectSlug(obj.cwd) !== slug) continue;
      if (isOffLimitsPath(obj.cwd)) {
        offLimitsMatch = true;
        continue;
      }
      const realCwd = await realpathOrNull(obj.cwd);
      if (!realCwd) continue;
      if (isOffLimitsPath(realCwd)) {
        offLimitsMatch = true;
        continue;
      }
      if (await isDirectoryPath(realCwd)) return { cwd: obj.cwd, offLimitsMatch: false };
    }
  }
  return { cwd: null, offLimitsMatch };
}

function walkRootFromSlug(slug, fsRoot) {
  if (fsRoot) {
    const rootSlug = encodeClaudeProjectSlug(fsRoot);
    if (slug === rootSlug) return { startDir: fsRoot, rest: '' };
    if (slug.startsWith(`${rootSlug}-`)) return { startDir: fsRoot, rest: slug.slice(rootSlug.length + 1) };
    if (/^[A-Za-z]--/.test(slug)) return { startDir: fsRoot, rest: slug.slice(3) };
    if (/^[A-Za-z]-/.test(slug)) return { startDir: fsRoot, rest: slug.slice(2) };
    if (slug.startsWith('-')) return { startDir: fsRoot, rest: slug.slice(1) };
    return { startDir: fsRoot, rest: slug };
  }

  if (/^[A-Za-z]--/.test(slug)) return { startDir: `${slug[0]}:\\`, rest: slug.slice(3) };
  if (/^[A-Za-z]-/.test(slug)) return { startDir: `${slug[0]}:/`, rest: slug.slice(2) };
  if (slug.startsWith('-')) return { startDir: '/', rest: slug.slice(1) };
  return null;
}

async function decodeFromWalk(slug, fsRoot) {
  const rootInfo = walkRootFromSlug(slug, fsRoot);
  if (!rootInfo) return null;
  if (isOffLimitsPath(rootInfo.startDir)) return null;
  if (!await isDirectoryPath(rootInfo.startDir)) return null;
  if (rootInfo.rest === '') return rootInfo.startDir;

  let steps = 0;

  async function walk(dir, rem) {
    steps += 1;
    if (steps > MAX_WALK_STEPS) return null;

    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'EACCES' || error.code === 'EPERM' || error.code === 'ENOENT' || error.code === 'ENOTDIR') {
        return null;
      }
      throw error;
    }

    const candidates = [];
    for (const entry of entries) {
      if (entry.name.toLowerCase().endsWith('.utm')) continue;
      const enc = encodeClaudeProjectSlug(entry.name);
      if (enc.length === 0) continue;

      const isLeaf = rem === enc;
      const isBranch = rem.startsWith(`${enc}-`);
      if (!isLeaf && !isBranch) continue;

      const fullPath = join(dir, entry.name);
      if (isOffLimitsPath(fullPath)) continue;

      const isDir = entry.isDirectory() || (entry.isSymbolicLink() && await isDirectoryPath(fullPath));
      if (!isDir) continue;
      const realEntry = await realpathOrNull(fullPath);
      if (!realEntry || isOffLimitsPath(realEntry)) continue;

      candidates.push({
        fullPath,
        encLength: enc.length,
        isLeaf,
        nextRem: isLeaf ? '' : rem.slice(enc.length + 1),
      });
    }

    // Longest segment match first handles hyphenated directory names before
    // shorter prefixes (e.g., `web-app` before `web`).
    candidates.sort((a, b) => (
      b.encLength - a.encLength
      || (a.isLeaf === b.isLeaf ? 0 : a.isLeaf ? -1 : 1)
      || a.fullPath.localeCompare(b.fullPath)
    ));

    for (const match of candidates) {
      if (match.isLeaf) return match.fullPath;
      const found = await walk(match.fullPath, match.nextRem);
      if (found) return found;
    }
    return null;
  }

  return walk(rootInfo.startDir, rootInfo.rest);
}

export async function decodeClaudeProjectSlug(slug, projectDir, { fsRoot } = {}) {
  if (isOffLimitsSlug(slug)) return null;
  const { cwd } = await inspectJsonlSlug(slug, projectDir);
  if (cwd) return cwd;
  return decodeFromWalk(slug, fsRoot);
}

async function resolveGitRepoRoot(decodedPath) {
  let stdout;
  try {
    ({ stdout } = await execFile('git', ['-C', decodedPath, 'rev-parse', '--show-toplevel', '--git-common-dir']));
  } catch {
    return { status: 'non_git', decodedPath };
  }

  const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return { status: 'non_git', decodedPath };

  const toplevel = lines[0];
  const commonDir = resolve(decodedPath, lines[1]);
  const rawRoot = basename(commonDir) === '.git' ? dirname(commonDir) : toplevel;
  if (!rawRoot) return { status: 'non_git', decodedPath };

  const repoRoot = await realpath(rawRoot);
  if (isOffLimitsPath(repoRoot)) return { status: 'off_limits', repoRoot };
  return { status: 'git', repoRoot };
}

async function collectMarkdownFiles(memoryDir) {
  const files = [];

  async function visit(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const fullPath = join(dir, entry.name);
      if (isOffLimitsPath(fullPath)) continue;
      const realEntry = await realpathOrNull(fullPath);
      if (!realEntry || isOffLimitsPath(realEntry)) continue;
      const info = await statOrNull(realEntry);
      if (info?.isDirectory()) {
        await visit(fullPath);
      } else if (info?.isFile() && extname(entry.name).toLowerCase() === '.md') {
        files.push(fullPath);
      }
    }
  }

  await visit(memoryDir);
  return files.sort();
}

function parseFrontmatter(text) {
  const cleaned = text.replace(/^\uFEFF/, '');
  const match = cleaned.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return { meta: {}, body: cleaned };

  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    let value = kv[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2)
      || (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    meta[kv[1].toLowerCase()] = value;
  }
  return { meta, body: cleaned.slice(match[0].length) };
}

function firstHeadingText(body) {
  const match = body.match(/^#{1,6}\s+(.+?)\s*#*$/m);
  return match ? match[1].trim() : '';
}

function splitToLimit(text, maxChars, separatorRegex, joiner) {
  const pieces = text.split(separatorRegex);
  const packed = [];
  let current = '';

  const pushPiece = (piece) => {
    if (piece.length <= maxChars) {
      packed.push(piece);
      return;
    }
    for (let offset = 0; offset < piece.length; offset += maxChars) {
      packed.push(piece.slice(offset, offset + maxChars));
    }
  };

  for (const rawPiece of pieces) {
    const piece = rawPiece.trim();
    if (!piece) continue;
    if (piece.length > maxChars) {
      if (current) {
        packed.push(current);
        current = '';
      }
      if (separatorRegex !== '\n' && /\r?\n/.test(piece)) {
        for (const sub of splitToLimit(piece, maxChars, /\r?\n/, '\n')) pushPiece(sub);
      } else {
        pushPiece(piece);
      }
      continue;
    }
    const candidate = current ? `${current}${joiner}${piece}` : piece;
    if (candidate.length <= maxChars) {
      current = candidate;
    } else {
      if (current) packed.push(current);
      current = piece;
    }
  }
  if (current) packed.push(current);
  return packed;
}

function chunkMarkdownBody(body, maxChars = CHUNK_MAX_CHARS) {
  const trimmed = body.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChars) {
    return [{ heading: null, text: trimmed }];
  }

  // Split by `## ` headings while keeping each heading attached to its section.
  const sections = trimmed.split(/(?=^##\s+)/m).map((part) => part.trim()).filter(Boolean);
  const chunks = [];
  for (const section of sections) {
    const headingMatch = section.match(/^##\s+(.+?)(?:\r?\n|$)/);
    const heading = headingMatch ? headingMatch[1].trim() : null;
    if (section.length <= maxChars) {
      chunks.push({ heading, text: section });
      continue;
    }
    const parts = splitToLimit(section, maxChars, /\r?\n\s*\r?\n/, '\n\n');
    for (const part of parts) {
      if (part.trim()) chunks.push({ heading, text: part.trim() });
    }
  }
  return chunks;
}

function buildCandidatesForNote({ notePath, relNotePath, rawContent, contentHash, now }) {
  const redacted = redactSecrets(rawContent, { segmented: true, keepHex: true });
  const { meta, body } = parseFrontmatter(redacted);
  const type = FRONTMATTER_TYPE_MAP[String(meta.type ?? '').trim().toLowerCase()] ?? 'result';

  const effectiveBody = body.trim() || [meta.name, meta.description].filter(Boolean).join('\n\n').trim();
  const chunks = chunkMarkdownBody(effectiveBody, CHUNK_MAX_CHARS);
  if (chunks.length === 0) return [];

  const baseSubject = (
    meta.name
    || meta.description
    || firstHeadingText(effectiveBody)
    || subjectFromQualifiedPath(relNotePath)
  ).replace(/\s+/g, ' ').trim();

  const bodyQuote = shortQuote(firstUsefulLine(effectiveBody)) || `sha256:${contentHash.slice(0, 12)}`;
  const observedAt = isoNow(now);
  const cleanNotePath = notePath.replace(/[\r\n\0]/g, '');
  const rawEvidenceRef = `file:${cleanNotePath}`;
  const evidenceRef = rawEvidenceRef.length <= MAX_EVIDENCE_REF_CHARS
    ? rawEvidenceRef
    : `file:...${cleanNotePath.slice(-(MAX_EVIDENCE_REF_CHARS - 'file:...'.length))}`;

  return chunks.map((chunk, chunkIdx) => {
    const subjectText = chunks.length > 1 && chunk.heading && !baseSubject.includes(chunk.heading)
      ? `${baseSubject}: ${chunk.heading}`
      : baseSubject;

    return candidateRecord({
      id: stableMemoryId('claude_auto', [contentHash, String(chunkIdx)]),
      type,
      scope: 'project',
      subject: boundedStatement(subjectText, 180),
      statement: chunk.text,
      createdBy: 'agent',
      tags: ['claude-auto-memory', 'imported'],
      confidence: 'low',
      evidence: [{
        kind: 'conversation',
        ref: evidenceRef,
        sha256: contentHash,
        quote: shortQuote(firstUsefulLine(chunk.text)) || bodyQuote,
        observed_at: observedAt,
      }],
      now,
    });
  });
}

async function readLedger(ledgerPath) {
  try {
    const parsed = JSON.parse(await readFile(ledgerPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.imported && typeof parsed.imported === 'object') {
      return { ok: true, data: parsed };
    }
    return { ok: true, data: { schema_version: 1, imported: {} } };
  } catch (error) {
    if (error.code === 'ENOENT') return { ok: true, data: { schema_version: 1, imported: {} } };
    return { ok: false, error: `invalid ledger ${ledgerPath}: ${error.message}` };
  }
}

async function loadRepoState(repoRoot, stateCache, { dryRun }) {
  if (stateCache.has(repoRoot)) return stateCache.get(repoRoot);

  const paths = memoryPaths(repoRoot);
  const ledgerPath = join(paths.cache, LEDGER_FILENAME);
  const ledgerResult = await readLedger(ledgerPath);
  if (!ledgerResult.ok) {
    const state = { ok: false, error: ledgerResult.error };
    stateCache.set(repoRoot, state);
    return state;
  }

  const knownHashes = new Set(Object.keys(ledgerResult.data.imported));
  const storeExists = await isStore(repoRoot);
  if (storeExists) {
    if (!dryRun) await recoverPendingWrites(repoRoot);
    const corpus = await readMemoryCorpus(repoRoot, { recover: !dryRun });
    if (corpus.diagnostics.length > 0) {
      const state = {
        ok: false,
        error: corpus.diagnostics.map((d) => `${d.code} ${d.path}: ${d.message}`).join('; '),
      };
      stateCache.set(repoRoot, state);
      return state;
    }
    for (const record of corpus.records) {
      for (const ev of record.evidence ?? []) {
        if (typeof ev?.sha256 === 'string' && /^[0-9a-f]{64}$/.test(ev.sha256)) {
          knownHashes.add(ev.sha256);
        }
      }
    }
  }

  const state = {
    ok: true,
    storeExists,
    ledgerPath,
    ledgerData: ledgerResult.data,
    knownHashes,
  };
  stateCache.set(repoRoot, state);
  return state;
}

async function archiveMemoryDir(projectDir, now) {
  const dateStr = now.toISOString().slice(0, 10);
  const source = join(projectDir, 'memory');
  const baseName = `memory.migrated-to-aw-${dateStr}`;
  let target = join(projectDir, baseName);
  let suffix = 2;
  while (await lstatOrNull(target)) {
    target = join(projectDir, `${baseName}-${suffix}`);
    suffix += 1;
  }
  await rename(source, target);
  return target;
}

function renderHumanSummary(report) {
  const lines = [
    `Claude auto-memory import (${report.dry_run ? 'dry run' : 'applied'}) from ${report.claude_dir}`,
    `Projects scanned: ${report.totals.projects_scanned}, imported notes: ${report.totals.imported_notes}, imported records: ${report.totals.imported_records}, duplicates: ${report.totals.duplicates}, archived: ${report.totals.archived}, empty: ${report.totals.empty}, non-git: ${report.totals.non_git}, missing path: ${report.totals.missing_path}, off-limits skipped: ${report.totals.off_limits}, errors: ${report.totals.errors}`,
  ];
  for (const project of report.projects) {
    const dest = project.repo_root ?? project.decoded_path ?? project.slug;
    const detail = project.error ? ` (${project.error})` : '';
    lines.push(`- [${project.status}] ${project.slug} -> ${dest}: +${project.imported_records} record(s), ${project.duplicates} duplicate(s)${detail}`);
  }
  return `${lines.join('\n')}\n`;
}

export async function importClaudeAuto({
  claudeDir = join(homedir(), '.claude'),
  dryRun = false,
  now = new Date(),
  fsRoot,
} = {}) {
  const resolvedClaudeDir = resolve(claudeDir);
  const projectsDir = join(resolvedClaudeDir, 'projects');
  const totals = {
    projects_scanned: 0,
    imported_notes: 0,
    imported_records: 0,
    duplicates: 0,
    archived: 0,
    empty: 0,
    non_git: 0,
    missing_path: 0,
    off_limits: 0,
    errors: 0,
  };
  const projects = [];
  const stateCache = new Map();

  let dirEntries;
  try {
    dirEntries = await readdir(projectsDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') {
      const report = {
        ok: true,
        claude_dir: resolvedClaudeDir,
        claude_dir_exists: false,
        dry_run: Boolean(dryRun),
        totals,
        projects,
      };
      return { ...report, text: renderHumanSummary(report) };
    }
    throw error;
  }

  const slugDirs = dirEntries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  for (const slug of slugDirs) {
    const projectDir = join(projectsDir, slug);
    const entryBase = {
      slug,
      project_dir: projectDir,
      decoded_path: null,
      repo_root: null,
      status: 'skipped',
      imported_notes: 0,
      imported_records: 0,
      duplicates: 0,
      archived_to: null,
      error: null,
    };

    if (isOffLimitsSlug(slug)) {
      totals.projects_scanned += 1;
      totals.off_limits += 1;
      projects.push({ ...entryBase, status: 'off_limits' });
      continue;
    }

    const memoryDir = join(projectDir, 'memory');
    if (!await isDirectoryPath(memoryDir)) continue;
    const realMemoryDir = await realpathOrNull(memoryDir);
    if (isOffLimitsPath(memoryDir) || (realMemoryDir && isOffLimitsPath(realMemoryDir))) {
      totals.projects_scanned += 1;
      totals.off_limits += 1;
      projects.push({ ...entryBase, status: 'off_limits' });
      continue;
    }

    totals.projects_scanned += 1;
    const { cwd: jsonlCwd, offLimitsMatch } = await inspectJsonlSlug(slug, projectDir);
    const decodedPath = jsonlCwd ?? await decodeFromWalk(slug, fsRoot);
    if (!decodedPath) {
      if (offLimitsMatch) {
        totals.off_limits += 1;
        projects.push({ ...entryBase, status: 'off_limits' });
      } else {
        totals.missing_path += 1;
        projects.push({ ...entryBase, status: 'missing_path' });
      }
      continue;
    }

    if (isOffLimitsPath(decodedPath)) {
      totals.off_limits += 1;
      projects.push({ ...entryBase, decoded_path: decodedPath, status: 'off_limits' });
      continue;
    }

    const gitRes = await resolveGitRepoRoot(decodedPath);
    if (gitRes.status === 'off_limits') {
      totals.off_limits += 1;
      projects.push({ ...entryBase, decoded_path: decodedPath, repo_root: gitRes.repoRoot, status: 'off_limits' });
      continue;
    }
    if (gitRes.status === 'non_git') {
      totals.non_git += 1;
      projects.push({ ...entryBase, decoded_path: decodedPath, status: 'non_git' });
      continue;
    }

    const repoRoot = gitRes.repoRoot;
    const mdFiles = await collectMarkdownFiles(memoryDir);
    const nonEmptyNotes = [];
    for (const notePath of mdFiles) {
      const rawContent = await readFile(notePath, 'utf8');
      if (rawContent.trim() === '') continue;
      const { meta, body } = parseFrontmatter(rawContent);
      if (!body.trim() && !meta.name && !meta.description) continue;
      nonEmptyNotes.push({
        notePath,
        relNotePath: relative(memoryDir, notePath),
        rawContent,
        contentHash: createHash('sha256').update(rawContent).digest('hex'),
      });
    }

    if (nonEmptyNotes.length === 0) {
      totals.empty += 1;
      projects.push({ ...entryBase, decoded_path: decodedPath, repo_root: repoRoot, status: 'empty' });
      continue;
    }

    const repoState = await loadRepoState(repoRoot, stateCache, { dryRun });
    if (!repoState.ok) {
      totals.errors += 1;
      projects.push({
        ...entryBase,
        decoded_path: decodedPath,
        repo_root: repoRoot,
        status: 'error',
        error: repoState.error,
      });
      continue;
    }

    const newRecords = [];
    const newlyImportedEntries = [];
    const stagedHashes = new Set();
    let duplicates = 0;
    let validationError = null;

    for (const note of nonEmptyNotes) {
      if (repoState.knownHashes.has(note.contentHash) || stagedHashes.has(note.contentHash)) {
        duplicates += 1;
        continue;
      }

      const candidates = buildCandidatesForNote({ ...note, now });
      for (const candidate of candidates) {
        const diagnostics = validateMemoryRecord(candidate, { path: candidate.id });
        if (diagnostics.length > 0) {
          validationError = diagnostics.map((d) => `${d.code} ${d.path}: ${d.message}`).join('; ');
          break;
        }
      }
      if (validationError) break;

      stagedHashes.add(note.contentHash);
      newRecords.push(...candidates);
      newlyImportedEntries.push({
        hash: note.contentHash,
        relPath: note.relNotePath,
        recordIds: candidates.map((c) => c.id),
      });
    }

    if (validationError) {
      totals.errors += 1;
      projects.push({
        ...entryBase,
        decoded_path: decodedPath,
        repo_root: repoRoot,
        status: 'error',
        error: validationError,
      });
      continue;
    }

    if (!dryRun && newRecords.length > 0) {
      if (!repoState.storeExists) {
        await initMemoryProject(repoRoot, { now });
        repoState.storeExists = true;
      }
      const appendResult = await appendImportCandidates(repoRoot, newRecords, { dryRun: false, reanchor: false });
      if (!appendResult.ok || appendResult.invalid.length > 0) {
        const reason = !appendResult.ok
          ? appendResult.diagnostics.map((d) => `${d.code} ${d.path}: ${d.message}`).join('; ')
          : `invalid candidates: ${appendResult.invalid.map((item) => item.id).join(', ')}`;
        totals.errors += 1;
        projects.push({
          ...entryBase,
          decoded_path: decodedPath,
          repo_root: repoRoot,
          status: 'error',
          error: reason,
        });
        continue;
      }

      const timestamp = isoNow(now);
      for (const item of newlyImportedEntries) {
        repoState.ledgerData.imported[item.hash] = {
          imported_at: timestamp,
          source_slug: slug,
          note: item.relPath,
          record_ids: item.recordIds,
        };
      }
      await mkdir(dirname(repoState.ledgerPath), { recursive: true });
      await atomicWriteFile(repoState.ledgerPath, `${JSON.stringify(repoState.ledgerData, null, 2)}\n`);
    }

    for (const hash of stagedHashes) repoState.knownHashes.add(hash);

    let archivedTo = null;
    if (!dryRun) {
      archivedTo = await archiveMemoryDir(projectDir, now);
      totals.archived += 1;
    }

    totals.imported_notes += newlyImportedEntries.length;
    totals.imported_records += newRecords.length;
    totals.duplicates += duplicates;
    projects.push({
      ...entryBase,
      decoded_path: decodedPath,
      repo_root: repoRoot,
      status: newRecords.length > 0 ? 'imported' : 'duplicates_only',
      imported_notes: newlyImportedEntries.length,
      imported_records: newRecords.length,
      duplicates,
      archived_to: archivedTo,
    });
  }

  const report = {
    ok: totals.errors === 0,
    claude_dir: resolvedClaudeDir,
    claude_dir_exists: true,
    dry_run: Boolean(dryRun),
    totals,
    projects,
  };
  return { ...report, text: renderHumanSummary(report) };
}
