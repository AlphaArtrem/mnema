// The archive chunk index: dated, searchable text from archive-class docs.
//
// A doc in the `archive` class (doc_import.classes, doc-scan.mjs docClass) is a
// dated report or a history page. Turning its tables into candidate facts
// produced thousands of one-row "facts" nobody could review, so it is indexed
// instead: one chunk per section (a long section splits at paragraph and table
// row boundaries), each dated by the lines it came from (era.mjs), stored in
// `.mnema/cache/archive-index.jsonl`.
//
// The index is derived and rebuildable. It is never part of the ledger or the
// inbox, so chunks are never reviewed, reconciled, disputed, or shown to the
// guard; search and boot read them as human-doc results labelled "archive"
// (projections.mjs recordLine). A chunk is
//
//   { id, kind: 'archive', doc, section, subject, statement, as_of, ref,
//     evidence: [{ kind: 'file', ref }], doc_sha }
//
// `id` is `mem_archive_` plus 12 hex digits of a hash of the doc path, section,
// first line and text, so a rebuild of an unchanged doc yields the same ids.
// `as_of` is the newest era date of the chunk's own lines or its section
// heading, else the newest era date anywhere in the doc (a "Measured
// 2025-12-14" line dates every table below it), else ''.
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { basename, extname, join, relative } from 'node:path';
import { atomicWriteFile } from './atomic-file.mjs';
import { docClass } from './doc-scan.mjs';
import { docEraDate, eraDateInText, ERA_LIMITS } from './era.mjs';
import { parseMarkdownDoc, sectionLabel } from './importers/doc-parse.mjs';
import { stableMemoryId } from './importers/common.mjs';
import { withStoreEnv } from './layout.mjs';
import { memoryPaths } from './store.mjs';
import { withCacheLock } from './write-layer.mjs';

export const ARCHIVE_INDEX_FILENAME = 'archive-index.jsonl';
export const COLD_ARCHIVE_INDEX_FILENAME = 'archive-index.json';
export const COLD_ARCHIVE_INDEX_SCHEMA = 'mnema.cold-archive-index.v1';
export const ARCHIVE_ID_PREFIX = 'mem_archive_';
export const ARCHIVE_LIMITS = Object.freeze({
  // Characters of text in one chunk (and the statement field).
  chunkChars: 1200,
  chunksPerDoc: 200,
  subjectChars: 160,
  // An archive doc larger than this is not indexed (the doc importer's cap).
  docBytes: 2 * 1024 * 1024,
});

function collapse(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function sha256Text(text) {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

function newestDate(left, right) {
  return right > left ? right : left;
}

// ---------------------------------------------------------------------------
// Chunking

// A section's text as units that may be packed into chunks: { start, end,
// text, header?, isHead? } with 1-based line numbers. A table is one unit for
// its header and one per data row, and a row unit remembers the header so a
// chunk that starts mid-table still names its columns. Any other block is one
// unit, or one per line when the block alone is too long for a chunk.
function sectionUnits(section, lines) {
  const units = [];
  for (const block of section.blocks) {
    if (block.kind === 'table') {
      const header = collapse(lines[block.start - 1]);
      units.push({ start: block.start, end: Math.min(block.start + 1, block.end), text: header, isHead: true });
      for (const row of block.rows) units.push({ start: row.line, end: row.line, text: collapse(row.raw), header });
      continue;
    }
    const raw = lines.slice(block.start - 1, block.end);
    const text = collapse(raw.join(' '));
    if (text === '') continue;
    if (text.length <= ARCHIVE_LIMITS.chunkChars) {
      units.push({ start: block.start, end: block.end, text });
      continue;
    }
    raw.forEach((line, offset) => {
      const lineText = collapse(line);
      if (lineText !== '') units.push({ start: block.start + offset, end: block.start + offset, text: lineText });
    });
  }
  return units;
}

// Packs consecutive units into chunks of at most chunkChars characters.
// Returns [{ start, end, text }].
function packUnits(units) {
  const packed = [];
  let current = null;
  const flush = () => {
    if (current && current.parts.length > 0) packed.push({ start: current.start, end: current.end, text: current.parts.join(' ') });
    current = null;
  };
  for (const unit of units) {
    if (current && current.length + 1 + unit.text.length > ARCHIVE_LIMITS.chunkChars) flush();
    if (!current) {
      const lead = unit.header && !unit.isHead ? [unit.header] : [];
      current = { start: unit.start, end: unit.end, parts: lead, length: lead.join(' ').length };
    }
    current.parts.push(unit.text);
    current.end = unit.end;
    current.length += (current.length > 0 ? 1 : 0) + unit.text.length;
  }
  flush();
  return packed;
}

// The newest era date stated anywhere in the doc.
function newestDocDate(lines) {
  let newest = '';
  for (const line of lines) newest = newestDate(newest, eraDateInText(line));
  return newest;
}

// Chunks for one archive doc: `lines` are its text lines. `docSha` overrides
// the hash recorded on each chunk (the caller's hash of the file's bytes).
export function buildArchiveChunks(path, lines, { docSha } = {}) {
  const parsed = parseMarkdownDoc((lines ?? []).join('\n'));
  const sha = docSha ?? sha256Text((lines ?? []).join('\n'));
  const docDate = newestDocDate(parsed.lines);
  const fallbackSubject = basename(path, extname(path)).replace(/[-_]+/g, ' ').toLowerCase();
  const chunks = [];

  for (const section of parsed.sections) {
    if (chunks.length >= ARCHIVE_LIMITS.chunksPerDoc) break;
    const label = sectionLabel(section.path);
    const headerEnd = Math.min(section.end, section.start + ERA_LIMITS.headerLines);
    const sectionDate = docEraDate(parsed.lines, { start: section.start, end: headerEnd });
    packUnits(sectionUnits(section, parsed.lines)).forEach((piece, position) => {
      if (chunks.length >= ARCHIVE_LIMITS.chunksPerDoc) return;
      // The first chunk of a section cites its heading line too.
      const start = position === 0 && section.level > 0 ? section.start : piece.start;
      const statement = piece.text.slice(0, ARCHIVE_LIMITS.chunkChars);
      const ownDate = docEraDate(parsed.lines, { start, end: piece.end });
      const ref = `${path}:${start}-${piece.end}`;
      chunks.push({
        id: stableMemoryId('archive', [path, label, String(start), statement]),
        kind: 'archive',
        doc: path,
        section: label,
        subject: (label === '' ? fallbackSubject : label.toLowerCase()).slice(0, ARCHIVE_LIMITS.subjectChars),
        statement,
        as_of: newestDate(ownDate, sectionDate) || docDate,
        ref,
        evidence: [{ kind: 'file', ref }],
        doc_sha: sha,
      });
    });
  }
  return chunks;
}

// ---------------------------------------------------------------------------
// The index file

export function archiveIndexPath(root) {
  return join(memoryPaths(root).cache, ARCHIVE_INDEX_FILENAME);
}

function isChunk(value) {
  return value !== null && typeof value === 'object' && value.kind === 'archive'
    && typeof value.id === 'string' && value.id.startsWith(ARCHIVE_ID_PREFIX)
    && typeof value.doc === 'string' && typeof value.statement === 'string' && Array.isArray(value.evidence);
}

// Reads the index. Returns { chunks, diagnostics }: a missing file is empty,
// and a line that is not a chunk is skipped and named in `diagnostics`, so a
// damaged cache never fails a search.
export async function readArchiveIndex(root) {
  const path = archiveIndexPath(root);
  const source = relative(root, path);
  let contents;
  try {
    contents = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { chunks: [], diagnostics: [] };
    return { chunks: [], diagnostics: [{ code: 'archive.unreadable', path: source, message: error.message }] };
  }
  const chunks = [];
  const diagnostics = [];
  contents.split(/\r?\n/).forEach((line, index) => {
    if (line.trim() === '') return;
    try {
      const value = JSON.parse(line);
      if (isChunk(value)) {
        chunks.push(value);
        return;
      }
      diagnostics.push({ code: 'archive.malformed_line', path: `${source}:${index + 1}`, message: 'not an archive chunk' });
    } catch (error) {
      diagnostics.push({ code: 'archive.malformed_line', path: `${source}:${index + 1}`, message: error.message });
    }
  });
  return { chunks, diagnostics };
}

// A chunk as a search candidate: a result with status `archive`, so the
// ranking and every read path can tell it from a ledger record.
export function archiveSearchRecord(chunk) {
  return { ...chunk, status: 'archive' };
}

export async function findArchiveChunk(root, id) {
  const { chunks } = await readArchiveIndex(root);
  const chunk = chunks.find((item) => item.id === id);
  return chunk ? archiveSearchRecord(chunk) : null;
}

function renderIndex(chunks) {
  return chunks.length > 0 ? `${chunks.map((chunk) => JSON.stringify(chunk)).join('\n')}\n` : '';
}

async function readDoc(root, doc) {
  try {
    return { text: await readFile(join(root, doc), 'utf8') };
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'EISDIR') return { missing: true };
    return { error };
  }
}

// Brings the index in line with the docs. `archiveDocs` are the archive-class
// docs this run read; `classes` is the policy's doc_import.classes. The result
// holds, for every doc of the index afterwards, its chunks:
//
//   - a doc whose hash is unchanged keeps its chunks (`reused`);
//   - a new or edited doc is chunked again (`rebuilt`);
//   - a doc the run did not read stays while it is still archive-class and on
//     disk, so importing one directory never empties the rest;
//   - any other doc is `dropped`.
//
// A damaged index (a line that does not parse) is rebuilt from the docs rather
// than trusted. With `dryRun` nothing is written. The file is written
// atomically under the archive-index cache lock. Returns { ok, docs, chunks,
// rebuilt, reused, dropped, skipped, repaired } or { ok: false, diagnostics }.
export async function refreshArchiveIndex(root, archiveDocs, { classes = null, dryRun = false } = {}) {
  const path = archiveIndexPath(root);
  const run = async () => {
    const existing = await readArchiveIndex(root);
    const result = { ...emptyRefresh(), repaired: existing.diagnostics.length };
    if (existing.chunks.length === 0 && existing.diagnostics.length === 0 && archiveDocs.length === 0) return result;

    const indexed = new Map();
    for (const chunk of existing.chunks) indexed.set(chunk.doc, [...(indexed.get(chunk.doc) ?? []), chunk]);
    const readThisRun = new Set(archiveDocs);
    const damaged = existing.diagnostics.length > 0;
    const kept = [];

    for (const doc of [...new Set([...archiveDocs, ...indexed.keys()])].sort()) {
      if (!readThisRun.has(doc) && docClass(doc, classes) !== 'archive') {
        result.dropped.push(doc);
        continue;
      }
      const read = await readDoc(root, doc);
      if (read.error) throw read.error;
      if (read.missing) {
        if (indexed.has(doc)) result.dropped.push(doc);
        continue;
      }
      if (Buffer.byteLength(read.text) > ARCHIVE_LIMITS.docBytes) {
        result.skipped.push({ doc, reason: `larger than ${ARCHIVE_LIMITS.docBytes} bytes` });
        if (indexed.has(doc)) result.dropped.push(doc);
        continue;
      }
      const sha = sha256Text(read.text);
      const prior = indexed.get(doc);
      if (!damaged && prior && prior.every((chunk) => chunk.doc_sha === sha)) {
        result.reused.push(doc);
        kept.push(...prior);
      } else {
        result.rebuilt.push(doc);
        kept.push(...buildArchiveChunks(doc, read.text.split(/\r?\n/), { docSha: sha }));
      }
    }

    const keptDocs = new Set(kept.map((chunk) => chunk.doc));
    result.docs = keptDocs.size;
    result.chunks = kept.length;
    // A rebuilt doc with no chunks that was never indexed changes nothing.
    const changed = damaged || result.dropped.length > 0 || result.rebuilt.some((doc) => keptDocs.has(doc) || indexed.has(doc));
    if (!dryRun && changed) {
      await mkdir(memoryPaths(root).cache, { recursive: true });
      await atomicWriteFile(path, renderIndex(kept), { fsync: false });
    }
    return result;
  };

  try {
    // Most projects have no archive docs: neither a lock nor a file for them.
    if (archiveDocs.length === 0 && !await fileExists(path)) return emptyRefresh();
    return dryRun ? await run() : await withLockedCache(root, run);
  } catch (error) {
    return { ok: false, diagnostics: [{ code: 'archive.index_failed', path: relative(root, path), message: String(error.message ?? error).split('\n')[0] }] };
  }
}

function emptyRefresh() {
  return { ok: true, docs: 0, chunks: 0, rebuilt: [], reused: [], dropped: [], skipped: [], repaired: 0 };
}

async function fileExists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function withLockedCache(root, fn) {
  await mkdir(memoryPaths(root).cache, { recursive: true });
  return withCacheLock(root, 'archive-index', fn);
}

// ---------------------------------------------------------------------------
// Cold-ledger archive index (.mnema/cache/archive-index.json)

export function coldArchiveIndexPath(root, { env = process.env } = {}) {
  return join(memoryPaths(root, env).cache, COLD_ARCHIVE_INDEX_FILENAME);
}

function emptyColdArchiveIndex(archiveSize = 0) {
  return {
    schema: COLD_ARCHIVE_INDEX_SCHEMA,
    archive_size: archiveSize,
    count: 0,
    entries: {},
  };
}

function buildColdArchiveIndexFromBuffer(buf) {
  const entries = {};
  let offset = 0;
  while (offset < buf.length) {
    let nl = buf.indexOf(0x0a, offset);
    if (nl === -1) nl = buf.length;
    let lineEnd = nl;
    if (lineEnd > offset && buf[lineEnd - 1] === 0x0d) lineEnd -= 1;
    const length = lineEnd - offset;
    if (length > 0) {
      const lineText = buf.subarray(offset, lineEnd).toString('utf8').trim();
      if (lineText !== '') {
        try {
          const parsed = JSON.parse(lineText);
          if (parsed && typeof parsed.id === 'string' && /^mem_[a-z0-9_]+$/.test(parsed.id)) {
            entries[parsed.id] = {
              offset,
              length,
              type: parsed.type ?? null,
              scope: parsed.scope ?? null,
              subject: parsed.subject ?? null,
              status: parsed.status ?? null,
              created_by: parsed.created_by ?? null,
            };
          }
        } catch {
          // Skip torn or malformed JSONL line (interrupted append).
        }
      }
    }
    offset = nl + 1;
  }
  return {
    schema: COLD_ARCHIVE_INDEX_SCHEMA,
    archive_size: buf.length,
    count: Object.keys(entries).length,
    entries,
  };
}

// `write: false` builds the index in memory only, for a project that is read but not owned.
export async function rebuildColdArchiveIndex(root, { env = process.env, write = true } = {}) {
  return withStoreEnv(env, async () => {
    const paths = memoryPaths(root, env);
    const indexPath = coldArchiveIndexPath(root, { env });
    let buf;
    try {
      buf = await readFile(paths.archive);
    } catch (error) {
      if (error.code === 'ENOENT') {
        const empty = emptyColdArchiveIndex(0);
        if (write && await fileExists(indexPath)) {
          await withCacheLock(root, 'cold-archive-index', () => atomicWriteFile(indexPath, `${JSON.stringify(empty)}\n`, { fsync: false }), { onBusy: () => {} });
        }
        return empty;
      }
      throw error;
    }

    const index = buildColdArchiveIndexFromBuffer(buf);
    if (write && (buf.length > 0 || await fileExists(indexPath))) {
      await mkdir(paths.cache, { recursive: true });
      await withCacheLock(
        root,
        'cold-archive-index',
        () => atomicWriteFile(indexPath, `${JSON.stringify(index)}\n`, { fsync: false }),
        { onBusy: () => {} },
      );
    }
    return index;
  });
}

export async function readColdArchiveIndex(root, { env = process.env, write = true } = {}) {
  return withStoreEnv(env, async () => {
    const paths = memoryPaths(root, env);
    let archiveStat;
    try {
      archiveStat = await stat(paths.archive);
    } catch (error) {
      if (error.code === 'ENOENT') return emptyColdArchiveIndex(0);
      throw error;
    }
    if (archiveStat.size === 0) return emptyColdArchiveIndex(0);

    const indexPath = coldArchiveIndexPath(root, { env });
    try {
      const parsed = JSON.parse(await readFile(indexPath, 'utf8'));
      if (
        parsed
        && parsed.schema === COLD_ARCHIVE_INDEX_SCHEMA
        && parsed.archive_size === archiveStat.size
        && parsed.entries
        && typeof parsed.entries === 'object'
        && !Array.isArray(parsed.entries)
      ) {
        return parsed;
      }
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }

    return rebuildColdArchiveIndex(root, { env, write });
  });
}
