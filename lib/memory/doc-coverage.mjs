// Doc coverage: which docs are represented in memory, and how far extraction
// got. One JSON file, `.mnema/doc-coverage.json`, keyed by project-relative
// doc path:
//
//   {
//     "schema": "mnema.doc-coverage.v1",
//     "docs": {
//       "docs/runbook.md": {
//         "sha256": "sha256:<content hash>",
//         "lines": 120,
//         "rules": { "facts": 12 },
//         "ai": { "state": "complete", "sections_total": 9, "sections_done": ["sha256:..."],
//                 "facts": 7, "dropped": 1, "malformed": 0, "calls": 3, "provider": "claude-cli" },
//         "fact_ids": ["mem_import_doc_..."],
//         "complete": true,
//         "updated_at": "2026-09-19T15:00:00Z"
//       }
//     }
//   }
//
// `complete` is true when the rules ran on the current content and AI
// extraction either finished every section or is turned off by policy. A doc
// whose hash changed, or whose AI state is partial, failed, or unavailable,
// is not complete, and the next `mnema import docs` or upkeep run
// continues it: sections are tracked by content hash, so unchanged sections
// are never sent twice. Candidate ids come from content, so a re-run never
// duplicates a fact. The file holds paths, hashes, counts, and ids only; a
// corrupt file is treated as empty (everything is re-extracted, idempotently).
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWriteFile } from './atomic-file.mjs';
import { memoryPaths } from './store.mjs';

export const DOC_COVERAGE_FILENAME = 'doc-coverage.json';
export const DOC_COVERAGE_SCHEMA = 'mnema.doc-coverage.v1';
export const AI_STATES = Object.freeze(['complete', 'partial', 'failed', 'unavailable', 'off']);
const MAX_IDS = 500;
const MAX_SECTIONS = 2000;

export function docCoveragePath(root) {
  return join(memoryPaths(root).dir, DOC_COVERAGE_FILENAME);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validEntry(entry) {
  return isPlainObject(entry)
    && typeof entry.sha256 === 'string'
    && isPlainObject(entry.ai)
    && Array.isArray(entry.ai.sections_done)
    && Array.isArray(entry.fact_ids)
    && typeof entry.complete === 'boolean';
}

// Returns { docs, retired_from_loop } (never throws for a missing or corrupt file).
export async function readDocCoverage(root) {
  let text;
  try {
    text = await readFile(docCoveragePath(root), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return { docs: {}, retired_from_loop: false };
    throw error;
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed?.schema !== DOC_COVERAGE_SCHEMA || !isPlainObject(parsed.docs)) return { docs: {}, retired_from_loop: false, corrupt: true };
    const docs = {};
    for (const [path, entry] of Object.entries(parsed.docs)) if (validEntry(entry)) docs[path] = entry;
    return { docs, retired_from_loop: Boolean(parsed.retired_from_loop) };
  } catch {
    return { docs: {}, retired_from_loop: false, corrupt: true };
  }
}

// Writes the coverage with entries sorted by path, so the file is stable.
export async function writeDocCoverage(root, coverage) {
  const docs = {};
  for (const path of Object.keys(coverage.docs).sort()) {
    const entry = coverage.docs[path];
    docs[path] = {
      ...entry,
      ai: { ...entry.ai, sections_done: [...new Set(entry.ai.sections_done)].slice(-MAX_SECTIONS) },
      fact_ids: [...new Set(entry.fact_ids)].sort().slice(0, MAX_IDS),
    };
  }
  const payload = {
    schema: DOC_COVERAGE_SCHEMA,
    ...(coverage.retired_from_loop ? { retired_from_loop: true } : {}),
    docs,
  };
  await atomicWriteFile(docCoveragePath(root), `${JSON.stringify(payload, null, 2)}\n`, { fsync: false });
}

// Summary counts for status output: docs complete, incomplete, and stale
// (content changed since the recorded hash; `hashes` maps path to the
// current hash when known).
export function summarizeDocCoverage(coverage, hashes = new Map()) {
  const entries = Object.entries(coverage.docs);
  const stale = entries.filter(([path, entry]) => hashes.has(path) && hashes.get(path) !== entry.sha256).map(([path]) => path);
  return {
    docs: entries.length,
    complete: entries.filter(([path, entry]) => entry.complete && !stale.includes(path)).length,
    incomplete: entries.filter(([path, entry]) => !entry.complete && !stale.includes(path)).map(([path]) => path),
    stale,
  };
}
