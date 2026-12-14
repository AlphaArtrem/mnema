// Project-local guard policy: format, defaults, loader, and strict validation.
//
// Format: `.mnema/policy.yaml` holds one JSON object. JSON is a subset of
// YAML 1.2, so the file keeps the name the plan fixes and any YAML tool can read
// it, while this repository parses it with JSON.parse and no dependency. Only
// full-line `#` comments are allowed on top of JSON. A file with nothing but
// comments and blank lines (the pre-Phase 5 placeholder) means "use defaults".
// See docs/references/project-memory-policy.md.
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { atomicWriteFile } from './atomic-file.mjs';
import { resolveStoreLayout } from './layout.mjs';
import { findRedactionIssues } from './redaction.mjs';
import { normalizeRetrievalConfig, validateRetrievalConfig } from './retrieval-adapters/config.mjs';
import { normalizeMaintenanceConfig, validateMaintenanceConfig } from './maintenance-config.mjs';
import { normalizeSharingConfig, validateSharingConfig } from './sharing-config.mjs';
import { normalizeAutoReviewConfig, validateAutoReviewConfig } from './auto-review-config.mjs';
import { defaultFreshnessConfig, normalizeFreshnessConfig, validateFreshnessConfig } from './freshness-config.mjs';
import { normalizeSemanticConfig, validateSemanticConfig } from './semantic-config.mjs';
import { defaultUpkeepConfig, normalizeUpkeepConfig, validateUpkeepConfig } from './upkeep-config.mjs';
import { normalizeDocImportConfig, validateDocImportConfig } from './doc-import-config.mjs';
import { normalizeReconcileConfig, validateReconcileConfig } from './reconcile-config.mjs';
import { defaultContextConfig, normalizeContextConfig, validateContextConfig } from './context-config.mjs';

export const POLICY_VERSION = 1;
export const POLICY_MODES = Object.freeze(['warn-only', 'block-capable']);
export const DEFAULT_POLICY_MODE = 'warn-only';
export const DOC_SYNC_MODES = Object.freeze(['explicit-only', 'auto']);

// Outcomes in increasing severity. The guard reports the most severe finding.
export const GUARD_OUTCOMES = Object.freeze(['allow', 'warn', 'needs_review', 'needs_human', 'block']);

// Rule keys for accepted (or retired) memory records that match an action.
export const RECORD_RULES = Object.freeze([
  'retired_script',
  'trap',
  'failure',
  'invariant',
  'open_question',
  'operator_action',
]);

export const DEFAULT_RECORD_OUTCOMES = Object.freeze({
  retired_script: 'warn',
  trap: 'warn',
  failure: 'warn',
  invariant: 'warn',
  open_question: 'needs_review',
  operator_action: 'needs_human',
});

// `retrieval` configures optional search adapters (retrieval-adapters/config.mjs);
// `maintenance` configures the health report and maintain (maintenance-config.mjs);
// `sharing` configures shared memory and federated search (sharing-config.mjs);
// `auto_review` configures the automatic reviewer (auto-review-config.mjs);
// `freshness` configures evidence freshness checks (freshness-config.mjs);
// `semantic` configures meaning-based judgement (semantic-config.mjs);
// `upkeep` configures the nightly upkeep job and catch-up (upkeep-config.mjs);
// `doc_import` configures doc fact extraction (doc-import-config.mjs);
// `reconcile` configures reconciliation of facts against the current docs (reconcile-config.mjs);
// `context` configures agent reads of human docs (context-config.mjs).
const POLICY_FIELDS = Object.freeze(['version', 'mode', 'doc_sync_mode', 'record_outcomes', 'human_only_commands', 'blocked_commands', 'domains', 'retrieval', 'maintenance', 'sharing', 'auto_review', 'freshness', 'semantic', 'upkeep', 'doc_import', 'reconcile', 'context']);
const DOMAIN_FIELDS = Object.freeze(['name', 'outcome', 'reason', 'commands', 'paths', 'tags']);
const DOMAIN_OUTCOMES = Object.freeze(GUARD_OUTCOMES.filter((outcome) => outcome !== 'allow'));
const NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const MAX_PATTERN_LENGTH = 300;
const MAX_LIST_LENGTH = 200;

export function defaultPolicy() {
  return {
    version: POLICY_VERSION,
    mode: DEFAULT_POLICY_MODE,
    record_outcomes: { ...DEFAULT_RECORD_OUTCOMES },
    human_only_commands: [],
    blocked_commands: [],
    domains: [],
    freshness: defaultFreshnessConfig(),
    upkeep: defaultUpkeepConfig(),
    context: defaultContextConfig(),
  };
}

// Renders a policy file: explanatory comments, then the JSON body. Callers
// validate the policy first.
export function renderPolicyFile(policy) {
  return [
    '# Project memory guard policy. JSON body (valid YAML); full-line # comments only.',
    '# mode: warn-only downgrades every block to warn; block-capable lets blocks stand.',
    '# record_outcomes: outcome when an accepted memory record matches the action.',
    '# human_only_commands / blocked_commands: command prefixes, `*` matches any text.',
    '# domains: named high-risk areas matched by command prefixes, path globs, or action tags.',
    '# auto_review: optional automatic reviewer (triggers, risk tiers, AI reviewer); never holds an API key.',
    '# freshness: optional evidence freshness checks (post-commit trigger, automatic recheck, re-verify age).',
    '# retrieval / semantic: search adapters and meaning-based judgement (embeddings provider, thresholds); never hold an API key.',
    '# upkeep: optional nightly upkeep (schedule time, time budget, steps, session-start catch-up).',
    '# doc_import: optional doc fact extraction (mode, AI extraction, heading hints, per-run caps, doc classes).',
    '#   Doc classes, not enforced until you add them under doc_import: archive docs (reports, history) are never reviewed;',
    '#   transient docs (session handoff notes) are skipped. Globs match project-relative paths.',
    '#   "classes": { "archive": ["reports/**", "**/*-report*.md", "**/history*.md"], "transient": ["**/handoff*.md"] }',
    '# reconcile: optional live-state reconciliation against the current docs (AI pass on or off, per-run call caps).',
    '# context: agent reads and edits of internal human docs (docs_access off, warn, or block; human_docs / product_docs globs); project context comes from memory.',
    '# Reference: docs/references/project-memory-policy.md',
    JSON.stringify(policy, null, 2),
    '',
  ].join('\n');
}

// The file `mnema init` writes when no policy exists: the default policy.
export function renderDefaultPolicyFile() {
  return renderPolicyFile(defaultPolicy());
}

function diagnostic(code, path, message) {
  return { code, path, message };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Blanks out full-line comments so JSON.parse positions still map to the
// original line numbers.
function stripCommentLines(text) {
  return text.split(/\r?\n/).map((line) => (line.trimStart().startsWith('#') ? '' : line)).join('\n');
}

function lineAndColumn(text, position) {
  const before = text.slice(0, position);
  const line = before.split('\n').length;
  return { line, column: position - before.lastIndexOf('\n') };
}

function describeParseError(text, error) {
  const lineMatch = /line (\d+) column (\d+)/.exec(error.message);
  if (lineMatch) return `line ${lineMatch[1]}, column ${lineMatch[2]}`;
  const positionMatch = /position (\d+)/.exec(error.message);
  if (positionMatch) {
    const { line, column } = lineAndColumn(text, Number(positionMatch[1]));
    return `line ${line}, column ${column}`;
  }
  return 'unknown position';
}

export function parsePolicyRaw(text, { file = 'policy.yaml' } = {}) {
  const body = stripCommentLines(text);
  if (body.trim() === '') return { raw: null, source: 'empty', diagnostics: [] };

  let raw;
  try {
    raw = JSON.parse(body);
  } catch (error) {
    return {
      raw: null,
      source: 'file',
      diagnostics: [diagnostic(
        'policy.parse',
        file,
        `is not valid JSON at ${describeParseError(body, error)} (${error.message}). The policy body must be one JSON object; YAML block syntax is not supported.`,
      )],
    };
  }

  const diagnostics = validatePolicy(raw, { file });
  if (diagnostics.length > 0) return { raw: null, source: 'file', diagnostics };
  return { raw, source: 'file', diagnostics: [] };
}

// Parses policy text. Returns { policy, source, diagnostics } where source is
// 'file' or 'empty' (comments only, defaults apply).
export function parsePolicyText(text, { file = 'policy.yaml' } = {}) {
  const parsed = parsePolicyRaw(text, { file });
  if (parsed.source === 'empty') return { policy: defaultPolicy(), source: 'empty', diagnostics: [] };
  if (parsed.diagnostics.length > 0) return { policy: null, source: 'file', diagnostics: parsed.diagnostics };
  return { policy: normalizePolicy(parsed.raw), source: 'file', diagnostics: [] };
}

function checkKnownFields(diagnostics, value, allowed, path) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      diagnostics.push(diagnostic('policy.unknown_field', `${path}.${key}`, `is not a policy field; allowed fields: ${allowed.join(', ')}`));
    }
  }
}

function checkEnum(diagnostics, value, allowed, path) {
  if (!allowed.includes(value)) {
    diagnostics.push(diagnostic('policy.enum', path, `must be one of: ${allowed.join(', ')} (got ${JSON.stringify(value)})`));
    return false;
  }
  return true;
}

function checkPatternList(diagnostics, value, path, { tags = false } = {}) {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    diagnostics.push(diagnostic('policy.type', path, 'must be an array of strings'));
    return;
  }
  if (value.length > MAX_LIST_LENGTH) {
    diagnostics.push(diagnostic('policy.too_many', path, `must include at most ${MAX_LIST_LENGTH} entries`));
  }
  const seen = new Set();
  value.forEach((item, index) => {
    const itemPath = `${path}[${index}]`;
    if (typeof item !== 'string' || item.trim() === '') {
      diagnostics.push(diagnostic('policy.pattern', itemPath, 'must be a non-empty string'));
      return;
    }
    if (item.length > MAX_PATTERN_LENGTH || /[\r\n]/.test(item)) {
      diagnostics.push(diagnostic('policy.pattern', itemPath, `must be one line of at most ${MAX_PATTERN_LENGTH} characters`));
      return;
    }
    if (tags && !NAME_PATTERN.test(item)) {
      diagnostics.push(diagnostic('policy.pattern', itemPath, 'must be a lowercase tag with optional hyphens, like live-data'));
      return;
    }
    if (seen.has(item)) diagnostics.push(diagnostic('policy.duplicate', itemPath, `duplicates ${JSON.stringify(item)}`));
    seen.add(item);
  });
}

function validateRecordOutcomes(diagnostics, value, path) {
  if (value === undefined) return;
  if (!isPlainObject(value)) {
    diagnostics.push(diagnostic('policy.type', path, 'must be an object mapping record rules to outcomes'));
    return;
  }
  checkKnownFields(diagnostics, value, RECORD_RULES, path);
  for (const rule of RECORD_RULES) {
    if (value[rule] !== undefined) checkEnum(diagnostics, value[rule], GUARD_OUTCOMES, `${path}.${rule}`);
  }
}

function validateDomain(diagnostics, domain, path, names) {
  if (!isPlainObject(domain)) {
    diagnostics.push(diagnostic('policy.type', path, 'must be an object with name, outcome, reason, and commands, paths, or tags'));
    return;
  }
  checkKnownFields(diagnostics, domain, DOMAIN_FIELDS, path);

  if (typeof domain.name !== 'string' || !NAME_PATTERN.test(domain.name)) {
    diagnostics.push(diagnostic('policy.required', `${path}.name`, 'must be a lowercase name with optional hyphens, like live-data'));
  } else if (names.has(domain.name)) {
    diagnostics.push(diagnostic('policy.duplicate', `${path}.name`, `duplicates domain ${domain.name}`));
  } else {
    names.add(domain.name);
  }

  if (domain.outcome === undefined) {
    diagnostics.push(diagnostic('policy.required', `${path}.outcome`, `is required; use one of: ${DOMAIN_OUTCOMES.join(', ')}`));
  } else {
    checkEnum(diagnostics, domain.outcome, DOMAIN_OUTCOMES, `${path}.outcome`);
  }

  if (typeof domain.reason !== 'string' || domain.reason.trim() === '' || domain.reason.length > 500) {
    diagnostics.push(diagnostic('policy.required', `${path}.reason`, 'must be a non-empty string of at most 500 characters explaining the risk'));
  }

  checkPatternList(diagnostics, domain.commands, `${path}.commands`);
  checkPatternList(diagnostics, domain.paths, `${path}.paths`);
  checkPatternList(diagnostics, domain.tags, `${path}.tags`, { tags: true });

  const matchers = ['commands', 'paths', 'tags'].filter((field) => Array.isArray(domain[field]) && domain[field].length > 0);
  if (matchers.length === 0) {
    diagnostics.push(diagnostic('policy.required', path, 'must list at least one entry in commands, paths, or tags'));
  }
}

// Strict validation with actionable diagnostics. Unknown fields are errors so a
// typo (for example `blocked_command`) cannot silently disable a rule.
export function validatePolicy(raw, { file = 'policy.yaml' } = {}) {
  const root = `${file}:$`;
  if (!isPlainObject(raw)) {
    return [diagnostic('policy.type', root, 'must be a JSON object like {"version": 1, "mode": "warn-only"}')];
  }

  const diagnostics = [];
  checkKnownFields(diagnostics, raw, POLICY_FIELDS, root);

  if (raw.version !== POLICY_VERSION) {
    diagnostics.push(diagnostic('policy.version', `${root}.version`, `must be ${POLICY_VERSION}`));
  }
  if (raw.mode !== undefined) checkEnum(diagnostics, raw.mode, POLICY_MODES, `${root}.mode`);
  if (raw.doc_sync_mode !== undefined) checkEnum(diagnostics, raw.doc_sync_mode, DOC_SYNC_MODES, `${root}.doc_sync_mode`);

  validateRecordOutcomes(diagnostics, raw.record_outcomes, `${root}.record_outcomes`);
  checkPatternList(diagnostics, raw.human_only_commands, `${root}.human_only_commands`);
  checkPatternList(diagnostics, raw.blocked_commands, `${root}.blocked_commands`);

  if (raw.domains !== undefined) {
    if (!Array.isArray(raw.domains)) {
      diagnostics.push(diagnostic('policy.type', `${root}.domains`, 'must be an array of domain objects'));
    } else {
      const names = new Set();
      raw.domains.forEach((domain, index) => validateDomain(diagnostics, domain, `${root}.domains[${index}]`, names));
    }
  }

  diagnostics.push(...validateRetrievalConfig(raw.retrieval, `${root}.retrieval`));
  diagnostics.push(...validateMaintenanceConfig(raw.maintenance, `${root}.maintenance`));
  diagnostics.push(...validateSharingConfig(raw.sharing, `${root}.sharing`));
  diagnostics.push(...validateAutoReviewConfig(raw.auto_review, `${root}.auto_review`));
  diagnostics.push(...validateFreshnessConfig(raw.freshness, `${root}.freshness`));
  diagnostics.push(...validateSemanticConfig(raw.semantic, `${root}.semantic`));
  diagnostics.push(...validateUpkeepConfig(raw.upkeep, `${root}.upkeep`));
  diagnostics.push(...validateDocImportConfig(raw.doc_import, `${root}.doc_import`));
  diagnostics.push(...validateReconcileConfig(raw.reconcile, `${root}.reconcile`));
  diagnostics.push(...validateContextConfig(raw.context, `${root}.context`));

  // Policies are usually committed, so they get the same secret checks as memory.
  for (const issue of findRedactionIssues(raw, root, { heuristics: false })) diagnostics.push(issue);

  return diagnostics;
}

// Fills defaults for omitted optional fields. Call only on a validated policy.
// `retrieval`, `maintenance`, `sharing`, `auto_review`, `freshness`, `semantic`, and `upkeep` are only
// present when the file has the section; callers use normalizeRetrievalConfig(policy.retrieval),
// normalizeMaintenanceConfig(policy.maintenance), normalizeSharingConfig(policy.sharing),
// normalizeAutoReviewConfig(policy.auto_review), and
// normalizeFreshnessConfig(policy.freshness), and
// normalizeSemanticConfig(policy.semantic), normalizeUpkeepConfig(policy.upkeep),
// normalizeDocImportConfig(policy.doc_import), normalizeReconcileConfig(policy.reconcile), and normalizeContextConfig(policy.context)
// for the effective settings.
export function normalizePolicy(raw) {
  const docSyncMode = raw.doc_sync_mode === undefined ? {} : { doc_sync_mode: raw.doc_sync_mode };
  const retrieval = raw.retrieval === undefined ? {} : { retrieval: normalizeRetrievalConfig(raw.retrieval) };
  const maintenance = raw.maintenance === undefined ? {} : { maintenance: normalizeMaintenanceConfig(raw.maintenance) };
  const sharing = raw.sharing === undefined ? {} : { sharing: normalizeSharingConfig(raw.sharing) };
  const autoReview = raw.auto_review === undefined ? {} : { auto_review: normalizeAutoReviewConfig(raw.auto_review) };
  const freshness = raw.freshness === undefined ? {} : { freshness: normalizeFreshnessConfig(raw.freshness) };
  const semantic = raw.semantic === undefined ? {} : { semantic: normalizeSemanticConfig(raw.semantic) };
  const upkeep = raw.upkeep === undefined ? {} : { upkeep: normalizeUpkeepConfig(raw.upkeep) };
  const docImport = raw.doc_import === undefined ? {} : { doc_import: normalizeDocImportConfig(raw.doc_import) };
  const reconcile = raw.reconcile === undefined ? {} : { reconcile: normalizeReconcileConfig(raw.reconcile) };
  const context = raw.context === undefined ? {} : { context: normalizeContextConfig(raw.context) };
  return {
    version: POLICY_VERSION,
    mode: raw.mode ?? DEFAULT_POLICY_MODE,
    ...docSyncMode,
    record_outcomes: { ...DEFAULT_RECORD_OUTCOMES, ...raw.record_outcomes },
    human_only_commands: [...(raw.human_only_commands ?? [])],
    blocked_commands: [...(raw.blocked_commands ?? [])],
    domains: (raw.domains ?? []).map((domain) => ({
      name: domain.name,
      outcome: domain.outcome,
      reason: domain.reason,
      commands: [...(domain.commands ?? [])],
      paths: [...(domain.paths ?? [])],
      tags: [...(domain.tags ?? [])],
    })),
    ...retrieval,
    ...maintenance,
    ...sharing,
    ...autoReview,
    ...freshness,
    ...semantic,
    ...upkeep,
    ...docImport,
    ...reconcile,
    ...context,
  };
}

export function policyPath(root) {
  return join(resolve(root), ...resolveStoreLayout(root).policy);
}

// Loads the project policy. A missing file means defaults (source 'default');
// a malformed or invalid file is an error, never a silent fallback.
export async function loadPolicy(root) {
  const path = policyPath(root);
  const display = relative(process.cwd(), path) || path;
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { ok: true, policy: defaultPolicy(), source: 'default', path };
    throw error;
  }

  const parsed = parsePolicyText(text, { file: display });
  if (parsed.diagnostics.length > 0) return { ok: false, diagnostics: parsed.diagnostics };
  return { ok: true, policy: parsed.policy, source: parsed.source, path };
}

const POLICY_UPGRADE_SECTIONS = Object.freeze([
  ['context', { docs_access: 'block' }],
  ['upkeep', { catch_up_hours: 36 }],
  ['freshness', { enabled: true }],
]);

export function leadingComments(text) {
  const kept = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith('#')) kept.push(line);
    else if (trimmed === '' && kept.length > 0) kept.push(line);
    else if (trimmed !== '') break;
  }
  while (kept.length > 0 && kept.at(-1).trim() === '') kept.pop();
  return kept.length > 0 ? `${kept.join('\n')}\n` : '';
}

// Adds missing top-level policy sections with C4 defaults without overwriting
// any existing section or value. Idempotent.
export async function upgradePolicy(root, { dryRun = false, onlyIfExists = false } = {}) {
  const path = policyPath(root);
  const display = relative(process.cwd(), path) || path;
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (onlyIfExists) return { ok: true, action: 'skipped', changed: false, added: [], path };
    if (!dryRun) {
      await mkdir(dirname(path), { recursive: true });
      await atomicWriteFile(path, renderDefaultPolicyFile());
    }
    return { ok: true, action: 'created', changed: true, added: ['context', 'upkeep', 'freshness'], path };
  }

  const parsed = parsePolicyRaw(text, { file: display });
  if (parsed.source === 'empty') return { ok: true, action: 'unchanged', changed: false, added: [], source: 'empty', path };
  if (parsed.diagnostics.length > 0) return { ok: false, diagnostics: parsed.diagnostics, path };

  const updated = { ...parsed.raw };
  const added = [];
  for (const [key, section] of POLICY_UPGRADE_SECTIONS) {
    if (updated[key] === undefined) {
      updated[key] = { ...section };
      added.push(key);
    }
  }
  if (added.length === 0) return { ok: true, action: 'unchanged', changed: false, added: [], path };

  if (!dryRun) {
    const nextText = `${leadingComments(text)}${JSON.stringify(updated, null, 2)}\n`;
    await atomicWriteFile(path, nextText);
  }
  return { ok: true, action: 'upgraded', changed: true, added, path };
}
