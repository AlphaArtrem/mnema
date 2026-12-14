// Doc update request: the "update docs for humans" half of the memory-first
// protocol. Agents take context from memory, but people still read the docs,
// so when a session changes behaviour the docs that describe it should follow.
//
// At Stop (hooks.mjs), when `context.docs_access` is not `off`, the hook looks
// at the files the session edited (from the transcript). Behaviour-bearing
// files are the edited files that are not docs, tests, or tool state. A human
// doc is related to one when a fact memory extracted from that doc
// (doc-coverage.json `fact_ids`) names the file: its statement, subject, or
// evidence quote holds the file's path, a path ending in it, a directory
// above it, or its file name. When related docs exist that the session did
// not touch, the Stop hook asks once per session (never while
// `stop_hook_active`) that the agent update them concisely where the change
// made them wrong, and capture the learning in memory. The request only asks;
// docs are never edited automatically. The docs it names are recorded as
// edit intents, so reading them to update them is allowed (docs-access.mjs).
import { basename } from 'node:path';
import { extractPathTokens } from './guard.mjs';
import { isHumanDoc } from './human-docs.mjs';
import { DOC_FILE_EXTENSIONS } from './doc-files.mjs';

export const DOC_UPDATE_LIMITS = Object.freeze({ docs: 5, pathsPerDoc: 3, changed: 5 });

const TOOL_DIRS = /^(?:\.mnema|\.claude|\.codex|\.cursor|\.agents|\.git|node_modules)\//;
const TEST_FILE = /(^|\/)(test|tests|__tests__|spec)\/|\.(test|spec)\.[a-z0-9]+$|(^|\/)test_[^/]+\.py$/;

function isDocFile(path) {
  const dot = path.lastIndexOf('.');
  return dot > 0 && DOC_FILE_EXTENSIONS.includes(path.slice(dot).toLowerCase());
}

// Edited files whose change can alter what a doc says.
export function behaviourFiles(files) {
  return files.filter((path) => !TOOL_DIRS.test(path) && !isDocFile(path) && !TEST_FILE.test(path));
}

// True when a path token from a doc fact names `changed`.
export function tokenNamesPath(token, changed) {
  if (token === changed) return true;
  if (token.includes('/')) return changed.endsWith(`/${token}`) || changed.startsWith(`${token}/`);
  return /\.[A-Za-z0-9]{1,8}$/.test(token) && basename(changed) === token;
}

function factText(record) {
  return [record.subject, record.statement, ...(record.evidence ?? []).map((entry) => entry.quote ?? '')].join(' ');
}

// Human docs related to the changed files through their extracted facts.
// `coverage` is readDocCoverage(); `records` the corpus (ledger and inbox).
// Returns [{ doc, paths }] in doc order.
export function relatedDocs({ changed, coverage, records, docs }) {
  if (changed.length === 0) return [];
  const byId = new Map(records.filter((record) => record.status !== 'rejected').map((record) => [record.id, record]));
  const related = [];
  for (const [doc, entry] of Object.entries(coverage.docs).sort(([left], [right]) => (left < right ? -1 : Number(left > right)))) {
    if (!isHumanDoc(doc, docs)) continue;
    const tokens = new Set();
    for (const id of entry.fact_ids ?? []) {
      const record = byId.get(id);
      if (record) for (const token of extractPathTokens(factText(record))) tokens.add(token);
    }
    const paths = changed.filter((path) => [...tokens].some((token) => tokenNamesPath(token, path)));
    if (paths.length > 0) related.push({ doc, paths });
  }
  return related;
}

// Retired: Stop/SessionEnd no longer ask agents to update internal docs.
// Returns { ask: false, why } unconditionally.
export function planDocUpdate(_options = {}) {
  return { ask: false, why: 'retired: memory is SSOT; update internal docs only on explicit user request' };
}
