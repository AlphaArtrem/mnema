// Retrieval configuration: the optional `retrieval` section of
// .mnema/policy.yaml. Validation is strict like the rest of the policy, so
// a typo cannot silently enable or disable an adapter. Optional adapters are
// off unless the section enables them or a caller names them for one call.
//
// {
//   "retrieval": {
//     "rrf_k": 60,
//     "lexical_index": false,
//     "currency": { "trusted": 1.3, "era": 0.6, "dated_row_only": 0.7, "archive": 0.5, "inventory": 0.6, "open_question": 0.5, "plan": 0.5 },
//     "adapters": {
//       "embeddings": { "enabled": true, "provider": "auto", "weight": 0.5, "min_score": 0.2, "archive": true },
//       "code-graph": { "enabled": true, "files": "git", "weight": 0.5 }
//     },
//     "diversity": { "per_source": 3, "same_lines": true },
//     "rerank": { "enabled": true, "provider": "auto-local", "top_n": 20 }
//   }
// }
//
// `rerank` is not an adapter: it is a relevance judgement on the top candidates
// of a finished fusion, for `search` and `boot --task` only (rerank.mjs). It is
// off unless enabled here. Like the other providers it never holds a key.
// Provider `ai` runs it through the project's AI reviewer (`auto_review.ai`)
// with `model` as an override, for example "opus". `when` (ambiguous | always),
// `cache_days` and `max_calls_per_day` spend model calls only where they help:
// rerank-gate.mjs, rerank-cache.mjs, rerank-guarded.mjs.
//
// Embedding providers: `local` (built-in, offline), `command` (a project argv),
// `openai` (an OpenAI-compatible endpoint: `base_url` and `model` here or in
// the owner's user config), `lmstudio` (a local LM Studio server),
// `ollama` (local HTTP), `voyage` (Voyage AI API, key from VOYAGE_API_KEY), and
// `auto` (the owner's endpoint, then LM Studio, then ollama, else local; voyage
// only when named; see embedding-providers.mjs). No API key is ever
// configured here: keys come from the environment or the macOS Keychain at
// call time, and OLLAMA_HOST picks the ollama host.
import { parseBaseUrl } from '../ai-config.mjs';

export const LEXICAL_ADAPTER = 'sqlite-fts';
export const OPTIONAL_ADAPTERS = Object.freeze(['embeddings', 'code-graph']);
export const EMBEDDING_PROVIDERS = Object.freeze(['auto', 'local', 'command', 'openai', 'lmstudio', 'ollama', 'voyage']);
export const CODE_GRAPH_FILE_SOURCES = Object.freeze(['records', 'git']);
export const RERANK_PROVIDERS = Object.freeze(['auto-local', 'openai-compatible', 'command', 'ai']);
export const RERANK_WHEN = Object.freeze(['ambiguous', 'always']);
// The rerank time limit when `timeout_ms` is unset.
export const RERANK_TIMEOUT_MS = Object.freeze({ ai: 120000, other: 20000 });

export function resolveRerankTimeout(settings) {
  return settings.timeout_ms ?? (settings.provider === 'ai' ? RERANK_TIMEOUT_MS.ai : RERANK_TIMEOUT_MS.other);
}

// With provider `ai` the default candidate window widens so answers outside the top 15 still reach the reranker.
export const RERANK_AI_TOP_N = 40;

const RETRIEVAL_FIELDS = Object.freeze(['rrf_k', 'lexical_index', 'currency', 'adapters', 'rerank', 'diversity']);
const DIVERSITY_FIELDS = Object.freeze(['per_source', 'same_lines']);
const RERANK_FIELDS = Object.freeze(['enabled', 'provider', 'base_url', 'model', 'top_n', 'timeout_ms', 'weight', 'command', 'when', 'cache_days', 'max_calls_per_day']);
// Score multipliers that order answers by currency (currency-rank.mjs).
export const CURRENCY_FIELDS = Object.freeze(['trusted', 'era', 'dated_row_only', 'archive', 'inventory', 'open_question', 'plan']);
const CURRENCY_RANGE = Object.freeze({ min: 0.1, max: 3 });
const ADAPTER_FIELDS = Object.freeze({
  embeddings: Object.freeze(['enabled', 'provider', 'command', 'model', 'base_url', 'timeout_ms', 'batch_size', 'batch_max_chars', 'max_retries', 'weight', 'min_score', 'archive']),
  'code-graph': Object.freeze(['enabled', 'files', 'command', 'timeout_ms', 'weight']),
});
const MAX_COMMAND_ARGS = 20;
const MAX_ARG_LENGTH = 300;

export function defaultRetrievalConfig() {
  return {
    rrf_k: 60,
    // Accepted because policies carry it; it has no effect. The SQLite index it turned
    // on never changed a result and is gone.
    lexical_index: false,
    currency: { trusted: 1.3, era: 0.6, dated_row_only: 0.7, archive: 0.5, inventory: 0.6, open_question: 0.5, plan: 0.5 },
    adapters: {
      embeddings: {
        // On by default; `auto` falls back to the built-in offline provider.
        enabled: true,
        provider: 'auto',
        command: null,
        model: null,
        base_url: null,
        // null: 60000 for a local server (lmstudio, ollama, openai on
        // loopback), 10000 for a remote provider and the command provider.
        timeout_ms: null,
        batch_size: 64,
        batch_max_chars: 16000,
        max_retries: 2,
        weight: 0.5,
        min_score: 0.2,
        // Archive chunks are embedded and scored like records (cache only at
        // query time; `embeddings warm` fills the cache).
        archive: true,
      },
      'code-graph': {
        enabled: false,
        files: 'records',
        command: null,
        timeout_ms: 10000,
        weight: 0.5,
      },
    },
    // The last step before the limit (diversify.mjs). A large per_source
    // effectively turns the per-source cap off.
    diversity: { per_source: 3, same_lines: true },
    rerank: {
      enabled: false,
      provider: 'auto-local',
      base_url: null,
      model: null,
      top_n: 20,
      // null: 120000 for provider `ai` (a CLI model session is slow, and a
      // timed-out call still spends credit), 20000 for the others.
      timeout_ms: null,
      weight: 2,
      command: null,
      // 'ambiguous' skips the call when the results are already clear
      // (rerank-gate.mjs); 'always' never skips.
      when: 'ambiguous',
      // Days a ranking is reused for the same question over the same
      // candidates; 0 turns the cache off (rerank-cache.mjs).
      cache_days: 30,
      // Real provider calls per UTC day; 0 never calls, cache only.
      max_calls_per_day: 40,
    },
  };
}

// The section the scaffold writes: semantic retrieval on with the best
// provider available at run time and the offline `local` fallback.
export function scaffoldRetrievalSection() {
  return { adapters: { embeddings: { enabled: true, provider: 'auto' } } };
}

function diagnostic(code, path, message) {
  return { code, path, message };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function checkKnownFields(diagnostics, value, allowed, path) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      diagnostics.push(diagnostic('policy.unknown_field', `${path}.${key}`, `is not a retrieval field; allowed fields: ${allowed.join(', ')}`));
    }
  }
}

function checkNumber(diagnostics, value, path, { min, max, integer = false, exclusiveMin = false }) {
  if (value === undefined) return;
  const typeOk = integer ? Number.isInteger(value) : typeof value === 'number' && Number.isFinite(value);
  const lowOk = exclusiveMin ? value > min : value >= min;
  if (!typeOk || !lowOk || value > max) {
    const range = `${exclusiveMin ? 'greater than' : 'at least'} ${min} and at most ${max}`;
    diagnostics.push(diagnostic('policy.type', path, `must be ${integer ? 'an integer' : 'a number'} ${range}`));
  }
}

function checkEnum(diagnostics, value, allowed, path) {
  if (value !== undefined && !allowed.includes(value)) {
    diagnostics.push(diagnostic('policy.enum', path, `must be one of: ${allowed.join(', ')} (got ${JSON.stringify(value)})`));
  }
}

// A command is an argv array run without a shell, so no quoting or expansion
// applies and the project decides exactly what executes.
function checkCommand(diagnostics, value, path) {
  if (value === undefined || value === null) return;
  const valid = Array.isArray(value)
    && value.length > 0
    && value.length <= MAX_COMMAND_ARGS
    && value.every((arg) => typeof arg === 'string' && arg !== '' && arg.length <= MAX_ARG_LENGTH && !/[\r\n\0]/.test(arg));
  if (!valid) {
    diagnostics.push(diagnostic('policy.command', path, `must be an argv array of 1 to ${MAX_COMMAND_ARGS} single-line strings, like ["node", "tools/embed.mjs"]; it runs without a shell`));
  }
}

function validateEmbeddings(diagnostics, value, path) {
  checkKnownFields(diagnostics, value, ADAPTER_FIELDS.embeddings, path);
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') diagnostics.push(diagnostic('policy.type', `${path}.enabled`, 'must be a boolean'));
  if (value.archive !== undefined && typeof value.archive !== 'boolean') diagnostics.push(diagnostic('policy.type', `${path}.archive`, 'must be a boolean'));
  checkEnum(diagnostics, value.provider, EMBEDDING_PROVIDERS, `${path}.provider`);
  checkCommand(diagnostics, value.command, `${path}.command`);
  if (value.provider === 'command' && (value.command === undefined || value.command === null)) {
    diagnostics.push(diagnostic('policy.required', `${path}.command`, 'is required when provider is "command"'));
  }
  if (value.provider !== 'command' && value.command !== undefined && value.command !== null) {
    diagnostics.push(diagnostic('policy.command', `${path}.command`, 'is only used when provider is "command"'));
  }
  if (value.model !== undefined && value.model !== null
    && (typeof value.model !== 'string' || value.model.trim() === '' || value.model.length > 200 || /[\r\n]/.test(value.model))) {
    diagnostics.push(diagnostic('policy.type', `${path}.model`, 'must be a single-line string of at most 200 characters'));
  }
  if ((value.provider === 'auto' || value.provider === 'local') && value.model !== undefined && value.model !== null) {
    diagnostics.push(diagnostic('policy.model', `${path}.model`, `is not used with provider "${value.provider}"; name an explicit provider (openai, lmstudio, ollama, voyage, command) to choose a model`));
  }
  if (value.base_url !== undefined && value.base_url !== null) {
    const base = parseBaseUrl(value.base_url);
    if (!base.ok) diagnostics.push(diagnostic('policy.base_url', `${path}.base_url`, base.error));
    if (!['openai', 'lmstudio'].includes(value.provider)) {
      diagnostics.push(diagnostic('policy.base_url', `${path}.base_url`, 'is only used with provider "openai" or "lmstudio"'));
    } else if (value.provider === 'openai' && (value.model === undefined || value.model === null)) {
      diagnostics.push(diagnostic('policy.required', `${path}.model`, 'is required with base_url for provider "openai"'));
    }
  }
  checkNumber(diagnostics, value.timeout_ms, `${path}.timeout_ms`, { min: 100, max: 120000, integer: true });
  checkNumber(diagnostics, value.batch_size, `${path}.batch_size`, { min: 1, max: 1000, integer: true });
  checkNumber(diagnostics, value.batch_max_chars, `${path}.batch_max_chars`, { min: 1000, max: 200000, integer: true });
  checkNumber(diagnostics, value.max_retries, `${path}.max_retries`, { min: 0, max: 5, integer: true });
  checkNumber(diagnostics, value.weight, `${path}.weight`, { min: 0, max: 1, exclusiveMin: true });
  checkNumber(diagnostics, value.min_score, `${path}.min_score`, { min: 0, max: 1 });
}

function validateCodeGraph(diagnostics, value, path) {
  checkKnownFields(diagnostics, value, ADAPTER_FIELDS['code-graph'], path);
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') diagnostics.push(diagnostic('policy.type', `${path}.enabled`, 'must be a boolean'));
  checkEnum(diagnostics, value.files, CODE_GRAPH_FILE_SOURCES, `${path}.files`);
  checkCommand(diagnostics, value.command, `${path}.command`);
  checkNumber(diagnostics, value.timeout_ms, `${path}.timeout_ms`, { min: 100, max: 120000, integer: true });
  checkNumber(diagnostics, value.weight, `${path}.weight`, { min: 0, max: 1, exclusiveMin: true });
}

function validateRerank(diagnostics, value, path) {
  if (!isPlainObject(value)) {
    diagnostics.push(diagnostic('policy.type', path, `must be an object with any of: ${RERANK_FIELDS.join(', ')}`));
    return;
  }
  checkKnownFields(diagnostics, value, RERANK_FIELDS, path);
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') diagnostics.push(diagnostic('policy.type', `${path}.enabled`, 'must be a boolean'));
  checkEnum(diagnostics, value.provider, RERANK_PROVIDERS, `${path}.provider`);
  const provider = value.provider ?? 'auto-local';
  checkCommand(diagnostics, value.command, `${path}.command`);
  if (provider === 'command' && (value.command === undefined || value.command === null)) {
    diagnostics.push(diagnostic('policy.required', `${path}.command`, 'is required when provider is "command"'));
  }
  if (provider !== 'command' && value.command !== undefined && value.command !== null) {
    diagnostics.push(diagnostic('policy.command', `${path}.command`, 'is only used when provider is "command"'));
  }
  const modelOk = value.model === undefined || value.model === null
    || (typeof value.model === 'string' && value.model.trim() !== '' && value.model.length <= 200 && !/[\r\n]/.test(value.model));
  if (!modelOk) diagnostics.push(diagnostic('policy.type', `${path}.model`, 'must be a single-line string of at most 200 characters'));
  else if (provider === 'command' && value.model !== undefined && value.model !== null) {
    diagnostics.push(diagnostic('policy.model', `${path}.model`, 'is not used with provider "command"'));
  }
  if (value.base_url !== undefined && value.base_url !== null) {
    const base = parseBaseUrl(value.base_url);
    if (!base.ok) diagnostics.push(diagnostic('policy.base_url', `${path}.base_url`, base.error));
    else if (provider !== 'openai-compatible') diagnostics.push(diagnostic('policy.base_url', `${path}.base_url`, 'is only used with provider "openai-compatible"'));
    else if (modelOk && (value.model === undefined || value.model === null)) {
      diagnostics.push(diagnostic('policy.required', `${path}.model`, 'is required with base_url for provider "openai-compatible"'));
    }
  }
  checkNumber(diagnostics, value.top_n, `${path}.top_n`, { min: 5, max: 50, integer: true });
  checkNumber(diagnostics, value.timeout_ms, `${path}.timeout_ms`, { min: 1000, max: 300000, integer: true });
  checkNumber(diagnostics, value.weight, `${path}.weight`, { min: 0.1, max: 10 });
  checkEnum(diagnostics, value.when, RERANK_WHEN, `${path}.when`);
  checkNumber(diagnostics, value.cache_days, `${path}.cache_days`, { min: 0, max: 365, integer: true });
  checkNumber(diagnostics, value.max_calls_per_day, `${path}.max_calls_per_day`, { min: 0, max: 1000, integer: true });
}

function validateCurrency(diagnostics, value, path) {
  if (!isPlainObject(value)) {
    diagnostics.push(diagnostic('policy.type', path, `must be an object with: ${CURRENCY_FIELDS.join(', ')}`));
    return;
  }
  checkKnownFields(diagnostics, value, CURRENCY_FIELDS, path);
  for (const field of CURRENCY_FIELDS) checkNumber(diagnostics, value[field], `${path}.${field}`, CURRENCY_RANGE);
}

function validateDiversity(diagnostics, value, path) {
  if (!isPlainObject(value)) {
    diagnostics.push(diagnostic('policy.type', path, `must be an object with: ${DIVERSITY_FIELDS.join(', ')}`));
    return;
  }
  checkKnownFields(diagnostics, value, DIVERSITY_FIELDS, path);
  checkNumber(diagnostics, value.per_source, `${path}.per_source`, { min: 1, max: 10, integer: true });
  if (value.same_lines !== undefined && typeof value.same_lines !== 'boolean') diagnostics.push(diagnostic('policy.type', `${path}.same_lines`, 'must be a boolean'));
}

// Returns policy-style diagnostics for the `retrieval` section. `path` is the
// JSON path of the section, for example `policy.yaml:$.retrieval`.
export function validateRetrievalConfig(raw, path) {
  if (raw === undefined) return [];
  if (!isPlainObject(raw)) return [diagnostic('policy.type', path, 'must be an object with rrf_k, currency, adapters, and rerank')];

  const diagnostics = [];
  checkKnownFields(diagnostics, raw, RETRIEVAL_FIELDS, path);
  checkNumber(diagnostics, raw.rrf_k, `${path}.rrf_k`, { min: 1, max: 1000, integer: true });
  if (raw.lexical_index !== undefined && typeof raw.lexical_index !== 'boolean') diagnostics.push(diagnostic('policy.type', `${path}.lexical_index`, 'must be a boolean'));
  if (raw.currency !== undefined) validateCurrency(diagnostics, raw.currency, `${path}.currency`);
  if (raw.rerank !== undefined) validateRerank(diagnostics, raw.rerank, `${path}.rerank`);
  if (raw.diversity !== undefined) validateDiversity(diagnostics, raw.diversity, `${path}.diversity`);

  if (raw.adapters !== undefined) {
    if (!isPlainObject(raw.adapters)) {
      diagnostics.push(diagnostic('policy.type', `${path}.adapters`, `must be an object keyed by adapter name: ${OPTIONAL_ADAPTERS.join(', ')}`));
    } else {
      checkKnownFields(diagnostics, raw.adapters, OPTIONAL_ADAPTERS, `${path}.adapters`);
      for (const name of OPTIONAL_ADAPTERS) {
        const value = raw.adapters[name];
        const adapterPath = `${path}.adapters.${name}`;
        if (value === undefined) continue;
        if (!isPlainObject(value)) {
          diagnostics.push(diagnostic('policy.type', adapterPath, 'must be an object'));
        } else if (name === 'embeddings') {
          validateEmbeddings(diagnostics, value, adapterPath);
        } else {
          validateCodeGraph(diagnostics, value, adapterPath);
        }
      }
    }
  }
  return diagnostics;
}

// Fills defaults. Call only on a validated section (or undefined).
export function normalizeRetrievalConfig(raw) {
  const config = defaultRetrievalConfig();
  if (raw === undefined) return config;
  if (raw.rrf_k !== undefined) config.rrf_k = raw.rrf_k;
  if (raw.lexical_index !== undefined) config.lexical_index = raw.lexical_index;
  if (raw.currency !== undefined) config.currency = { ...config.currency, ...raw.currency };
  if (raw.diversity !== undefined) config.diversity = { ...config.diversity, ...raw.diversity };
  if (raw.rerank !== undefined) {
    config.rerank = { ...config.rerank, ...raw.rerank, command: raw.rerank.command ? [...raw.rerank.command] : null };
    if (raw.rerank.provider === 'ai' && raw.rerank.top_n === undefined) config.rerank.top_n = RERANK_AI_TOP_N;
  }
  for (const name of OPTIONAL_ADAPTERS) {
    const value = raw.adapters?.[name];
    if (!value) continue;
    config.adapters[name] = {
      ...config.adapters[name],
      ...value,
      command: value.command ? [...value.command] : null,
    };
  }
  return config;
}

// Parses a per-call adapter selection such as "embeddings,code-graph" or
// "none". The lexical adapter always runs, so naming it is allowed and has no
// effect. Returns { names } or { diagnostics }.
export function parseAdapterSelection(value) {
  const items = Array.isArray(value)
    ? value
    : String(value ?? '').split(',').map((item) => item.trim()).filter(Boolean);
  if (items.length === 0) {
    return { diagnostics: [diagnostic('input.invalid', 'adapters', `must name at least one adapter: ${[...OPTIONAL_ADAPTERS, 'none'].join(', ')}`)] };
  }
  if (items.includes('none')) {
    return items.length === 1
      ? { names: [] }
      : { diagnostics: [diagnostic('input.invalid', 'adapters', '"none" cannot be combined with adapter names')] };
  }
  const known = new Set([LEXICAL_ADAPTER, ...OPTIONAL_ADAPTERS]);
  const unknown = items.filter((item) => !known.has(item));
  if (unknown.length > 0) {
    return { diagnostics: [diagnostic('retrieval.adapter', 'adapters', `unknown adapter(s): ${unknown.join(', ')}; known: ${[...known].join(', ')}`)] };
  }
  return { names: [...new Set(items.filter((item) => item !== LEXICAL_ADAPTER))] };
}

// Applies a per-call selection to a normalized config: named optional adapters
// run for this call (with their configured or default settings) and the others
// do not. With no selection the config's enabled flags stand.
export function applyAdapterSelection(config, names) {
  if (names === undefined || names === null) return config;
  const selected = new Set(names);
  const adapters = {};
  for (const name of OPTIONAL_ADAPTERS) {
    adapters[name] = { ...config.adapters[name], enabled: selected.has(name) };
  }
  return { ...config, adapters };
}
