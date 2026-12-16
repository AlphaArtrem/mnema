// Optional code-reference retrieval adapter. Off unless
// `retrieval.adapters.code-graph` enables it (or a caller names it for one
// call). It relates records to code through the file paths and symbols their
// statements and evidence name, then scores records against the files and
// symbols a query points at.
//
// Query seeds:
// - path-like tokens in the query (`src/cache/ttl.ts`, `scripts/`)
// - query words equal to a known file's name or stem (`migrate` for
//   `scripts/migrate.mjs`); known files are record paths plus, with
//   `files: "git"`, the output of `git ls-files`
// - with `command`, the files and symbols a project-configured code-structure
//   tool returns for {"query"} on stdin as {"files": [...], "symbols": [...]}
//
// Relations and weights: same file 1.0, a file under a seed directory (or the
// reverse) 0.8, same symbol 0.8, a sibling in the same non-root directory 0.3.
// Everything is local and deterministic; a failing git or command degrades to
// record paths only with a note.
import { execFile as execFileCallback } from 'node:child_process';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import { runJsonCommand } from './command.mjs';
import { SAFE_GIT_FLAGS } from '../git-provenance.mjs';

const execFile = promisify(execFileCallback);
const MAX_GIT_FILES = 100000;
const MAX_COMMAND_SEEDS = 200;
const RELATION_WEIGHTS = Object.freeze({ file: 1, contains: 0.8, symbol: 0.8, sibling: 0.3 });
const PATH_EVIDENCE_KINDS = new Set(['file', 'command', 'test']);

function normalizePath(value) {
  let path = String(value ?? '').trim().replace(/^[`'"(<[]+|[`'")>\],;:]+$/g, '');
  path = path.replace(/[.,;:]+$/, '').replace(/^\.\//, '').replace(/\/+$/, '');
  return path;
}

// A token is a path when it has a directory separator or a file extension, is
// not a URL or flag, and its name has a letter (so `0.76` and `e.g` are not).
export function isPathLike(token) {
  if (token === '' || token.includes('://') || token.startsWith('-') || token.startsWith('/')) return false;
  if (!/^[A-Za-z0-9_.\-/]+$/.test(token) || token.includes('..')) return false;
  const name = posix.basename(token);
  const hasExtension = /^[A-Za-z0-9_][A-Za-z0-9_.-]+\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(name) || /^\.[A-Za-z][A-Za-z0-9_-]+$/.test(name);
  return token.includes('/') ? /[A-Za-z]/.test(name) : hasExtension;
}

export function extractPaths(text) {
  return String(text ?? '')
    .split(/[\s,;()<>"'`[\]{}=]+/)
    .map(normalizePath)
    .filter(isPathLike);
}

const SYMBOL_PATTERNS = [
  /\b([a-z][a-z0-9]*[A-Z][A-Za-z0-9]*)\b/g, // camelCase
  /\b([A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*)\b/g, // PascalCase with two humps
  /\b([a-z][a-z0-9]*_[a-z0-9_]*[a-z0-9])\b/g, // snake_case
  /\b([A-Za-z_][A-Za-z0-9_]*)\(/g, // call syntax
];

export function extractSymbols(text) {
  const symbols = new Set();
  for (const pattern of SYMBOL_PATTERNS) {
    for (const match of String(text ?? '').matchAll(pattern)) symbols.add(match[1].toLowerCase());
  }
  return symbols;
}

// Paths come from the statement and from file, command, and test evidence
// refs; symbols from the statement and evidence quotes.
export function recordCodeReferences(record) {
  const refs = (record.evidence ?? []).filter((evidence) => PATH_EVIDENCE_KINDS.has(evidence.kind)).map((evidence) => evidence.ref);
  const paths = new Set([record.statement, ...refs].flatMap(extractPaths));
  const symbols = extractSymbols([record.statement, ...(record.evidence ?? []).map((evidence) => evidence.quote ?? '')].join('\n'));
  return { paths, symbols };
}

function fileStem(path) {
  const name = posix.basename(path).toLowerCase();
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

// Query words that name a known file by basename or stem become file seeds.
function seedsFromWords(query, knownFiles) {
  const byName = new Map();
  for (const file of knownFiles) {
    for (const key of new Set([posix.basename(file).toLowerCase(), fileStem(file)])) {
      if (key.length < 3) continue;
      if (!byName.has(key)) byName.set(key, []);
      byName.get(key).push(file);
    }
  }
  const words = String(query).toLowerCase().split(/[^a-z0-9_.-]+/).filter(Boolean);
  return words.flatMap((word) => byName.get(word) ?? []);
}

function relation(seed, path) {
  if (seed === path) return 'file';
  if (path.startsWith(`${seed}/`) || seed.startsWith(`${path}/`)) return 'contains';
  const seedDir = posix.dirname(seed);
  if (seedDir !== '.' && seedDir === posix.dirname(path)) return 'sibling';
  return null;
}

// Best relation between one seed and a record's paths.
function bestRelation(seed, paths) {
  let best = null;
  for (const path of paths) {
    const kind = relation(seed, path);
    if (kind && (!best || RELATION_WEIGHTS[kind] > RELATION_WEIGHTS[best.kind])) best = { kind, path };
  }
  return best;
}

export function scoreCodeReferences(references, seedFiles, seedSymbols) {
  let score = 0;
  const reasons = [];
  for (const seed of seedFiles) {
    const best = bestRelation(seed, references.paths);
    if (!best) continue;
    score += RELATION_WEIGHTS[best.kind];
    reasons.push(best.kind === 'file' ? `path ${seed}` : `${best.kind} ${best.path} ~ ${seed}`);
  }
  for (const symbol of seedSymbols) {
    if (!references.symbols.has(symbol)) continue;
    score += RELATION_WEIGHTS.symbol;
    reasons.push(`symbol ${symbol}`);
  }
  return { score, reasons };
}

async function gitFiles(root) {
  const { stdout } = await execFile('git', [...SAFE_GIT_FLAGS, 'ls-files', '-z'], { cwd: root, timeout: 10000, maxBuffer: 64 * 1024 * 1024 });
  return stdout.split('\0').filter(Boolean).slice(0, MAX_GIT_FILES);
}

function commandSeeds(output) {
  const strings = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === 'string').slice(0, MAX_COMMAND_SEEDS) : []);
  return {
    files: strings(output.files).map(normalizePath).filter(Boolean),
    symbols: strings(output.symbols).map((symbol) => symbol.toLowerCase()),
  };
}

export function createCodeGraphAdapter(settings) {
  let trackedFiles = [];
  let availabilityNote = null;

  return {
    name: 'code-graph',
    kind: 'graph',
    weight: settings.weight,
    async available(context) {
      if (settings.files !== 'git') return { ok: true, detail: 'record paths' };
      try {
        trackedFiles = await gitFiles(context.root);
        return { ok: true, detail: `record paths and ${trackedFiles.length} git-tracked file(s)` };
      } catch (error) {
        trackedFiles = [];
        availabilityNote = `git ls-files unavailable (${error.code ?? error.message.split('\n')[0]}); using record paths only`;
        return { ok: true, detail: 'record paths (git unavailable)' };
      }
    },
    async search(query, candidates, { context }) {
      const notes = availabilityNote ? [availabilityNote] : [];
      const references = new Map(candidates.map((record) => [record.id, recordCodeReferences(record)]));
      const knownFiles = new Set([...trackedFiles, ...[...references.values()].flatMap((refs) => [...refs.paths])]);

      const seedFiles = new Set([...extractPaths(query), ...seedsFromWords(query, knownFiles)]);
      const seedSymbols = extractSymbols(query);
      if (settings.command) {
        try {
          const seeds = commandSeeds(await runJsonCommand(settings.command, { query }, { cwd: context.root, timeoutMs: settings.timeout_ms }));
          seeds.files.forEach((file) => seedFiles.add(file));
          seeds.symbols.forEach((symbol) => seedSymbols.add(symbol));
        } catch (error) {
          notes.push(`code-graph command failed (${error.message}); using local references only`);
        }
      }

      const hits = [];
      for (const record of candidates) {
        const { score, reasons } = scoreCodeReferences(references.get(record.id), seedFiles, seedSymbols);
        if (score > 0) hits.push({ id: record.id, score: Number(score.toFixed(6)), reason: reasons.slice(0, 3).join('; ') });
      }
      return { hits, notes };
    },
  };
}
