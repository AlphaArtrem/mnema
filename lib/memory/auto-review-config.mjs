// Auto-review configuration: the optional `auto_review` section of
// .mnema/policy.yaml. Validation is strict like the rest of the policy, so
// a typo cannot silently widen what the automatic reviewer may accept.
//
// {
//   "auto_review": {
//     "trigger": ["session-end", "post-commit"],
//     "low_risk_types": ["script", "workflow", "result", "experiment", "failure"],
//     "low_risk_commit_artifacts": true,
//     "min_confidence": 0.8,
//     "high_risk_min_confidence": 0.7,
//     "verified_evidence_min_confidence": 0.6,
//     "allow_auto_block": false,
//     "limit": 25,
//     "free_limit": 500,
//     "timeout_ms": 120000,
//     "in_session_review": true,
//     "in_session_limit": 5,
//     "inventory_without_ai": true,
//     "verbatim_without_ai": true,
//     "priority": {
//       "types": [["operator_action", "trap", "invariant"], ["decision"], ["failure"],
//                 ["open_question", "result", "experiment"],
//                 ["script", "workflow", "artifact", "supersession"]],
//       "sources": ["recorded", "docs", "sessions", "commits", "tests", "scripts", "other"]
//     },
//     "ai": { "provider": "auto", "max_reviews_per_run": 10, "batch_size": 25, "batch_max_chars": 24000, "concurrency": 3 }
//   }
// }
//
// Review order (`priority`), most valuable first:
//   1. corrections (a candidate that retires or corrects an accepted record);
//   2. trusted and live-state facts (a `trusted` stamp, or the tag `live`);
//   3. the type tiers (`types`; a type in no tier comes last);
//   4. the source within a tier (`sources`: recorded by an agent or human, doc
//      facts, session captures, commits, test output, script inventory);
//   5. the source doc's recency, newest first (its last commit time, else its
//      file mtime; created_at for a candidate that cites no file), then
//      created_at newest first, then id.
// The queue is never oldest-first, and a large imported inventory can never
// starve the traps and invariants behind it. A configured `types` table is
// respected as written; ranks 1 and 5 apply on top of it. `free_limit` caps
// the deterministic path (quote gone, exact duplicate, trusted section,
// imported inventory), which is decided before and apart from the `limit` of
// reviewer-bound candidates. `inventory_without_ai` accepts low-risk imported inventory (script
// inventory and commit artifacts from the importers, not marked retired) on
// machine-verified evidence alone, without a reviewer call. `verbatim_without_ai`
// does the same for a low-risk fact the doc importer's rule pass read whose
// statement is the cited text itself (verbatim-facts.mjs): a quote check says
// all an AI call would.
//
// `ai.batch_size` (default 25, 1 to 50) is how many candidates of one doc one
// reviewer call judges together, packed in line order while the shared section
// text stays within `ai.batch_max_chars` (default 24000, 2000 to 100000);
// `ai.max_reviews_per_run` counts calls, so a batch costs one. 1 reviews one
// candidate per call. `ai.concurrency` (default 3, 1 to 8) is how many of those
// reviewer calls (and the one-by-one fallbacks a batch triggers) may be in
// flight at once; results are still applied one at a time in queue order, and
// the per-run call budget and the time box hold with calls in flight. 1 runs
// them one after another. Each call counts against the provider's short-term
// quota, so a small plan wants a lower number.
//
// Without the section, auto-review is on: hooks trigger it (session-end and
// post-commit) and the AI reviewer is provider "auto" (ai-resolve.mjs: a
// configured OpenAI-compatible endpoint, else the Claude Code CLI, the Codex
// CLI, the Antigravity CLI, LM Studio, Ollama, else machine checks only, so
// an offline machine just uses the machine checks). Write `trigger: []` or
// `ai.provider: none` to turn it off. An API key is never configured here: keys come
// from the environment or the macOS Keychain at run time (ai-config.mjs), and
// `ai.endpoint` holds only a base URL and model ids.

import { MEMORY_TYPES, isRetiredTool } from './schema.mjs';
import { validateEndpoint } from './ai-config.mjs';

export const AUTO_REVIEW_TRIGGERS = Object.freeze(['session-end', 'post-commit']);
export const AI_PROVIDERS = Object.freeze(['none', 'auto', 'openai', 'claude-cli', 'codex-cli', 'agy-cli', 'lmstudio', 'ollama', 'anthropic', 'command']);

// Types that are always high risk: they can block or gate actions, or rewrite
// what accepted memory means. The policy cannot list them as low risk.
export const ALWAYS_HIGH_RISK_TYPES = Object.freeze(['decision', 'invariant', 'operator_action', 'supersession']);
export const DEFAULT_LOW_RISK_TYPES = Object.freeze(['script', 'workflow', 'result', 'experiment', 'failure']);

export const DEFAULT_AI_MODEL = 'claude-haiku-4-5-20251001';
export const DEFAULT_AI_ESCALATION_MODEL = 'claude-opus-5';

const AUTO_REVIEW_FIELDS = Object.freeze(['trigger', 'low_risk_types', 'low_risk_commit_artifacts', 'min_confidence', 'high_risk_min_confidence', 'verified_evidence_min_confidence', 'allow_auto_block', 'limit', 'free_limit', 'min_interval_minutes', 'timeout_ms', 'in_session_review', 'in_session_limit', 'inventory_without_ai', 'verbatim_without_ai', 'priority', 'ai']);
const PRIORITY_FIELDS = Object.freeze(['types', 'sources']);

// Where a candidate came from, for review order (see candidateSource).
export const CANDIDATE_SOURCES = Object.freeze(['recorded', 'docs', 'sessions', 'commits', 'tests', 'scripts', 'other']);
export const DEFAULT_PRIORITY_TYPES = Object.freeze([
  Object.freeze(['operator_action', 'trap', 'invariant']),
  Object.freeze(['decision']),
  Object.freeze(['failure']),
  Object.freeze(['open_question', 'result', 'experiment']),
  Object.freeze(['script', 'workflow', 'artifact', 'supersession']),
]);
const AI_FIELDS = Object.freeze(['provider', 'model', 'escalation_model', 'endpoint', 'command', 'timeout_ms', 'cli_timeout_ms', 'max_reviews_per_run', 'batch_size', 'batch_max_chars', 'concurrency', 'max_retries', 'max_response_bytes', 'max_evidence_chars', 'cooldown_minutes']);
const MAX_COMMAND_ARGS = 20;
const MAX_ARG_LENGTH = 300;

export function defaultAutoReviewConfig() {
  return {
    trigger: [...AUTO_REVIEW_TRIGGERS],
    low_risk_types: [...DEFAULT_LOW_RISK_TYPES],
    // Commit artifacts from the git importer (the post-commit hook) are low
    // risk once their commit evidence is machine-verified: they state only
    // that a commit exists, an `artifact` never drives a guard rule, and a
    // record accepted by `auto` cannot block anyway. Without this every
    // commit would land on the human digest. See isImportedCommitArtifact.
    low_risk_commit_artifacts: true,
    // The general confidence floor: semantic near-duplicate merges and the
    // fallback for the high-risk gate.
    min_confidence: 0.8,
    // Acceptance thresholds for a high-risk candidate the reviewer supports.
    // The pilot sampled ten escalations and found three where the reviewer
    // agreed (0.68, 0.72, 0.76 on machine-verified evidence) and only the 0.8
    // floor blocked acceptance. A supporting verdict on evidence a machine
    // already verified word for word is the strongest signal available short
    // of a human, so it gets the lower floor; a supporting verdict on evidence
    // that could not be verified keeps the higher one. `contradicts` and
    // `insufficient` still escalate at any confidence.
    high_risk_min_confidence: 0.7,
    verified_evidence_min_confidence: 0.6,
    allow_auto_block: false,
    limit: 25,
    // The most candidates one run decides on the deterministic path: quote
    // gone, exact duplicate, trusted section, imported inventory, verbatim rule fact. They cost no
    // reviewer call, so `limit` does not apply to them; this bounds the run.
    free_limit: 500,
    // A background run (hook trigger) is skipped when one started less than
    // this many minutes ago; 0 turns the debounce off (auto-review-quiet.mjs).
    min_interval_minutes: 10,
    timeout_ms: 120000,
    // At Stop, ask the working agent (once per session) to review up to
    // in_session_limit low-risk candidates that escalated only because the AI
    // reviewer failed or was unavailable (in-session-review.mjs).
    in_session_review: true,
    in_session_limit: 5,
    // Imported script inventory and commit artifacts whose evidence is all
    // machine-verified are accepted without a reviewer call (low risk only).
    inventory_without_ai: true,
    // A low-risk fact the doc importer's rules read, whose statement is the
    // cited text itself and whose evidence a machine verified, is accepted
    // without a reviewer call (verbatim-facts.mjs).
    verbatim_without_ai: true,
    priority: {
      types: DEFAULT_PRIORITY_TYPES.map((tier) => [...tier]),
      sources: [...CANDIDATE_SOURCES],
    },
    ai: {
      provider: 'auto',
      model: DEFAULT_AI_MODEL,
      escalation_model: DEFAULT_AI_ESCALATION_MODEL,
      endpoint: null,
      command: null,
      timeout_ms: 30000,
      // A headless CLI review starts a whole agent session, so it gets longer.
      cli_timeout_ms: 120000,
      // Reviewer calls per run (auto-review and recheck; upkeep shares one
      // budget across both), to keep subscription and API use small.
      max_reviews_per_run: 10,
      // Candidates of one doc reviewed per call (batch-review.mjs); a call
      // counts once against max_reviews_per_run. 1 reviews one at a time.
      batch_size: 25,
      // The most characters of document text one batched call carries: the
      // cited ranges plus context, merged. A doc of many small sections packs
      // into few calls; a spread-out one splits here.
      batch_max_chars: 24000,
      // Reviewer calls in flight at once (auto-review's batched review). 1 is
      // one after another; each call still counts against max_reviews_per_run.
      concurrency: 3,
      max_retries: 2,
      max_response_bytes: 65536,
      max_evidence_chars: 8000,
      // How long a provider that is out of quota or logged out is left alone
      // when its error names no reset time (ai-health.mjs).
      cooldown_minutes: 60,
    },
  };
}

// The section the scaffold writes: hooks trigger auto-review, and the AI
// reviewer is chosen at run time (see ai-resolve.mjs).
export function scaffoldAutoReviewSection() {
  return { trigger: [...AUTO_REVIEW_TRIGGERS], ai: { provider: 'auto' } };
}

function diagnostic(code, path, message) {
  return { code, path, message };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function checkKnownFields(diagnostics, value, allowed, path, label) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      diagnostics.push(diagnostic('policy.unknown_field', `${path}.${key}`, `is not an ${label} field; allowed fields: ${allowed.join(', ')}`));
    }
  }
}

function checkInteger(diagnostics, value, path, min, max) {
  if (value !== undefined && (!Number.isInteger(value) || value < min || value > max)) {
    diagnostics.push(diagnostic('policy.range', path, `must be an integer from ${min} to ${max}`));
  }
}

function checkList(diagnostics, value, allowed, path, { allowEmpty = true } = {}) {
  if (value === undefined) return;
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
    diagnostics.push(diagnostic('policy.type', path, `must be an array of: ${allowed.join(', ')}`));
    return;
  }
  const seen = new Set();
  value.forEach((item, index) => {
    if (!allowed.includes(item)) {
      diagnostics.push(diagnostic('policy.enum', `${path}[${index}]`, `must be one of: ${allowed.join(', ')} (got ${JSON.stringify(item)})`));
    } else if (seen.has(item)) {
      diagnostics.push(diagnostic('policy.duplicate', `${path}[${index}]`, `duplicates ${JSON.stringify(item)}`));
    }
    seen.add(item);
  });
}

function checkModel(diagnostics, value, path) {
  if (value === undefined) return;
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,199}$/.test(value)) {
    diagnostics.push(diagnostic('policy.type', path, 'must be a model id of letters, digits, and . _ : @ / -'));
  }
}

function validateAi(diagnostics, ai, path) {
  if (ai === undefined) return;
  if (!isPlainObject(ai)) {
    diagnostics.push(diagnostic('policy.type', path, `must be an object with any of: ${AI_FIELDS.join(', ')}`));
    return;
  }
  checkKnownFields(diagnostics, ai, AI_FIELDS, path, 'auto_review.ai');
  if (ai.provider !== undefined && !AI_PROVIDERS.includes(ai.provider)) {
    diagnostics.push(diagnostic('policy.enum', `${path}.provider`, `must be one of: ${AI_PROVIDERS.join(', ')} (got ${JSON.stringify(ai.provider)})`));
  }
  checkModel(diagnostics, ai.model, `${path}.model`);
  checkModel(diagnostics, ai.escalation_model, `${path}.escalation_model`);
  // An OpenAI-compatible endpoint: base URL and model ids only. A key sent to
  // it must come from the owner (ai-config.mjs); credential fields are refused.
  diagnostics.push(...validateEndpoint(ai.endpoint, `${path}.endpoint`, { code: 'policy' }));

  // A command is an argv array run without a shell, like the retrieval
  // command providers.
  if (ai.command !== undefined && ai.command !== null) {
    const valid = Array.isArray(ai.command)
      && ai.command.length > 0
      && ai.command.length <= MAX_COMMAND_ARGS
      && ai.command.every((arg) => typeof arg === 'string' && arg !== '' && arg.length <= MAX_ARG_LENGTH && !/[\r\n\0]/.test(arg));
    if (!valid) {
      diagnostics.push(diagnostic('policy.command', `${path}.command`, `must be an argv array of 1 to ${MAX_COMMAND_ARGS} single-line strings; it runs without a shell`));
    }
  }
  if (ai.provider === 'command' && (ai.command === undefined || ai.command === null)) {
    diagnostics.push(diagnostic('policy.required', `${path}.command`, 'is required when provider is "command"'));
  }
  if (ai.provider !== 'command' && ai.command !== undefined && ai.command !== null) {
    diagnostics.push(diagnostic('policy.command', `${path}.command`, 'is only used when provider is "command"'));
  }
  checkInteger(diagnostics, ai.timeout_ms, `${path}.timeout_ms`, 1000, 300000);
  checkInteger(diagnostics, ai.cli_timeout_ms, `${path}.cli_timeout_ms`, 10000, 600000);
  checkInteger(diagnostics, ai.max_reviews_per_run, `${path}.max_reviews_per_run`, 1, 500);
  checkInteger(diagnostics, ai.batch_size, `${path}.batch_size`, 1, 50);
  checkInteger(diagnostics, ai.batch_max_chars, `${path}.batch_max_chars`, 2000, 100000);
  checkInteger(diagnostics, ai.concurrency, `${path}.concurrency`, 1, 8);
  checkInteger(diagnostics, ai.max_retries, `${path}.max_retries`, 0, 5);
  checkInteger(diagnostics, ai.max_response_bytes, `${path}.max_response_bytes`, 1024, 1048576);
  checkInteger(diagnostics, ai.max_evidence_chars, `${path}.max_evidence_chars`, 500, 50000);
  checkInteger(diagnostics, ai.cooldown_minutes, `${path}.cooldown_minutes`, 1, 1440);
}

function validatePriority(diagnostics, priority, path) {
  if (priority === undefined) return;
  if (!isPlainObject(priority)) {
    diagnostics.push(diagnostic('policy.type', path, `must be an object with any of: ${PRIORITY_FIELDS.join(', ')}`));
    return;
  }
  checkKnownFields(diagnostics, priority, PRIORITY_FIELDS, path, 'auto_review.priority');
  if (priority.types !== undefined) {
    if (!Array.isArray(priority.types) || priority.types.length === 0 || priority.types.length > MEMORY_TYPES.length || !priority.types.every((tier) => Array.isArray(tier) && tier.length > 0)) {
      diagnostics.push(diagnostic('policy.type', `${path}.types`, 'must be a non-empty array of non-empty arrays of memory types (tiers, most valuable first)'));
    } else {
      const seen = new Set();
      priority.types.forEach((tier, tierIndex) => tier.forEach((type, index) => {
        if (!MEMORY_TYPES.includes(type)) {
          diagnostics.push(diagnostic('policy.enum', `${path}.types[${tierIndex}][${index}]`, `must be one of: ${MEMORY_TYPES.join(', ')} (got ${JSON.stringify(type)})`));
        } else if (seen.has(type)) {
          diagnostics.push(diagnostic('policy.duplicate', `${path}.types[${tierIndex}][${index}]`, `duplicates ${JSON.stringify(type)}`));
        }
        seen.add(type);
      }));
    }
  }
  checkList(diagnostics, priority.sources, CANDIDATE_SOURCES, `${path}.sources`, { allowEmpty: false });
}

// Returns policy-style diagnostics for the `auto_review` section.
export function validateAutoReviewConfig(raw, path) {
  if (raw === undefined) return [];
  if (!isPlainObject(raw)) return [diagnostic('policy.type', path, `must be an object with any of: ${AUTO_REVIEW_FIELDS.join(', ')}`)];

  const diagnostics = [];
  checkKnownFields(diagnostics, raw, AUTO_REVIEW_FIELDS, path, 'auto_review');
  checkList(diagnostics, raw.trigger, AUTO_REVIEW_TRIGGERS, `${path}.trigger`);
  const lowRiskAllowed = MEMORY_TYPES.filter((type) => !ALWAYS_HIGH_RISK_TYPES.includes(type));
  checkList(diagnostics, raw.low_risk_types, lowRiskAllowed, `${path}.low_risk_types`);
  for (const field of ['min_confidence', 'high_risk_min_confidence', 'verified_evidence_min_confidence']) {
    if (raw[field] !== undefined && (typeof raw[field] !== 'number' || !(raw[field] >= 0.5 && raw[field] <= 1))) {
      diagnostics.push(diagnostic('policy.range', `${path}.${field}`, 'must be a number from 0.5 to 1'));
    }
  }
  validatePriority(diagnostics, raw.priority, `${path}.priority`);
  for (const field of ['allow_auto_block', 'low_risk_commit_artifacts', 'in_session_review', 'inventory_without_ai', 'verbatim_without_ai']) {
    if (raw[field] !== undefined && typeof raw[field] !== 'boolean') {
      diagnostics.push(diagnostic('policy.type', `${path}.${field}`, 'must be a boolean'));
    }
  }
  checkInteger(diagnostics, raw.limit, `${path}.limit`, 1, 500);
  checkInteger(diagnostics, raw.free_limit, `${path}.free_limit`, 1, 5000);
  checkInteger(diagnostics, raw.min_interval_minutes, `${path}.min_interval_minutes`, 0, 1440);
  checkInteger(diagnostics, raw.in_session_limit, `${path}.in_session_limit`, 1, 20);
  checkInteger(diagnostics, raw.timeout_ms, `${path}.timeout_ms`, 1000, 600000);
  validateAi(diagnostics, raw.ai, `${path}.ai`);
  return diagnostics;
}

// Effective settings: defaults with the validated section applied.
export function normalizeAutoReviewConfig(raw) {
  const config = defaultAutoReviewConfig();
  if (raw === undefined) return config;
  for (const field of ['min_confidence', 'high_risk_min_confidence', 'verified_evidence_min_confidence', 'allow_auto_block', 'low_risk_commit_artifacts', 'limit', 'free_limit', 'min_interval_minutes', 'timeout_ms', 'in_session_review', 'in_session_limit', 'inventory_without_ai', 'verbatim_without_ai']) {
    if (raw[field] !== undefined) config[field] = raw[field];
  }
  if (raw.priority !== undefined) {
    config.priority = {
      types: raw.priority.types !== undefined ? raw.priority.types.map((tier) => [...tier]) : config.priority.types,
      sources: raw.priority.sources !== undefined ? [...raw.priority.sources] : config.priority.sources,
    };
  }
  if (raw.trigger !== undefined) config.trigger = [...raw.trigger];
  if (raw.low_risk_types !== undefined) config.low_risk_types = [...raw.low_risk_types];
  if (raw.ai !== undefined) {
    config.ai = {
      ...config.ai,
      ...raw.ai,
      command: raw.ai.command ? [...raw.ai.command] : null,
      endpoint: raw.ai.endpoint ? { base_url: raw.ai.endpoint.base_url, model: raw.ai.endpoint.model, escalation_model: raw.ai.endpoint.escalation_model ?? null } : null,
    };
  }
  return config;
}

// A commit artifact exactly as the git importer creates it: type `artifact`,
// created by the importer with its `git` tag and `mem_import_git_` id, and
// only commit evidence. Agent- or human-recorded artifacts never qualify.
export function isImportedCommitArtifact(candidate) {
  return candidate.type === 'artifact'
    && candidate.created_by === 'importer'
    && typeof candidate.id === 'string'
    && candidate.id.startsWith('mem_import_git_')
    && Array.isArray(candidate.tags) && candidate.tags.includes('git')
    && Array.isArray(candidate.evidence) && candidate.evidence.length > 0
    && candidate.evidence.every((entry) => entry.kind === 'commit');
}

// Script inventory exactly as the scripts importer creates it: type `script`,
// created by the importer with its `mem_import_script_` id and `script` tag,
// not marked retired, with file evidence only.
export function isImportedScriptInventory(candidate) {
  return candidate.type === 'script'
    && candidate.created_by === 'importer'
    && typeof candidate.id === 'string'
    && candidate.id.startsWith('mem_import_script_')
    && Array.isArray(candidate.tags) && candidate.tags.includes('script') && !isRetiredTool(candidate)
    && Array.isArray(candidate.evidence) && candidate.evidence.length > 0
    && candidate.evidence.every((entry) => entry.kind === 'file');
}

// The source a candidate came from (CANDIDATE_SOURCES), from who created it
// and the importer tags.
export function candidateSource(candidate) {
  const tags = Array.isArray(candidate.tags) ? candidate.tags : [];
  if (candidate.created_by !== 'importer') return tags.includes('auto-capture') ? 'sessions' : 'recorded';
  if (tags.includes('docs')) return 'docs';
  if (tags.includes('git')) return 'commits';
  if (tags.includes('script')) return 'scripts';
  if (tags.includes('validation')) return 'tests';
  if (tags.includes('session') || tags.includes('sessions')) return 'sessions';
  return 'other';
}

// A trusted live-state fact (Phase 35.4) or one tagged `live`: current state
// that agents read first, so it is reviewed before any type tier.
export function isLiveStateCandidate(candidate) {
  return Boolean(candidate.trusted) || (Array.isArray(candidate.tags) && candidate.tags.includes('live'));
}

// Sort key for review order under `priority` (normalized): [correction rank,
// live-state rank, type tier, source rank, source recency (negated), created_at
// (negated), id]. Lower sorts first, so newest comes first within a tier.
//
// The correction rank comes first: a candidate that retires or corrects an
// accepted record is the one item the queue must never sit on, because until
// it is reviewed the record it contradicts is still served to agents as
// current (pilot defect D3). A caller passes those ids in `correcting`;
// without them every candidate ranks the same there.
//
// The live-state rank is next, above the type tiers whatever the policy
// configures: the pilot's imported facts about current state sat at queue
// positions 1,599-6,536 of 6,591. Within a tier the order is never
// oldest-first. `recency(candidate)` is the source doc's time in epoch ms
// (review-recency.mjs); without it, or when it returns null, created_at is used.
export function reviewPriorityKey(candidate, priority, correcting = null, recency = null) {
  const tier = priority.types.findIndex((types) => types.includes(candidate.type));
  const source = priority.sources.indexOf(candidateSource(candidate));
  const corrects = (candidate.supersedes ?? []).length > 0 || Boolean(correcting?.has(candidate.id));
  const created = Date.parse(candidate.created_at ?? '') || 0;
  return [
    corrects ? 0 : 1,
    isLiveStateCandidate(candidate) ? 0 : 1,
    tier === -1 ? priority.types.length : tier,
    source === -1 ? priority.sources.length : source,
    -(recency?.(candidate) ?? created),
    -created,
    String(candidate.id ?? ''),
  ];
}

// `correcting` is an optional Set of candidate ids that correct an accepted
// record but do not say so through `supersedes` (pendingCorrections in
// projections.mjs finds them by subject). `recency` is described above.
export function compareReviewPriority(priority, correcting = null, recency = null) {
  return (left, right) => {
    const a = reviewPriorityKey(left, priority, correcting, recency);
    const b = reviewPriorityKey(right, priority, correcting, recency);
    for (let index = 0; index < a.length; index += 1) {
      if (a[index] < b[index]) return -1;
      if (a[index] > b[index]) return 1;
    }
    return 0;
  };
}

// A pre-Phase-20 script inventory record: the importer used to state only
// "Review imported script command <cmd> ...", which says nothing about what
// the script does. Phase 20 replaced the wording but the id is derived from
// the file, command, and first line, so a re-import produced the same id and
// the old statement survived in accepted memory (pilot defect D4). The
// scripts importer now emits an upgrade candidate that supersedes these.
const LEGACY_SCRIPT_STATEMENT = /^(?:Review imported script command\b|Review whether .+ is retired before use; imported script text mentions\b)/;

export function isLegacyScriptPlaceholder(record) {
  return record?.type === 'script'
    && typeof record.id === 'string' && record.id.startsWith('mem_import_script_')
    && LEGACY_SCRIPT_STATEMENT.test(String(record.statement ?? ''));
}
