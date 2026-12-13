// Embedding providers that call a model over HTTP, and `auto` resolution.
//
// - openai: an OpenAI-compatible embeddings endpoint (POST <base>/embeddings)
//   with a base URL and model the owner configured (environment, user config,
//   or policy). The key, when one is needed, comes from the environment or the
//   macOS Keychain under the trust rule in ai-config.mjs.
// - lmstudio: the same protocol against a local LM Studio server
//   (http://127.0.0.1:1234/v1 unless configured), choosing a loaded embedding
//   model: Qwen3-Embedding first, then nomic-embed-text, then any id with
//   "embed".
// - ollama: a local Ollama server at OLLAMA_HOST (default
//   http://127.0.0.1:11434), POST /api/embed, default model nomic-embed-text.
// - voyage: the Voyage AI embeddings API, POST https://api.voyageai.com/v1/embeddings,
//   default model voyage-4, with input_type `query` or `document`. The key is
//   read from VOYAGE_API_KEY at call time only; it is never stored, logged,
//   cached, echoed in errors, or read from configuration.
// - auto, in order: an OpenAI-compatible endpoint the owner configured
//   (environment or user config), LM Studio when it answers a short probe
//   with an embedding model, ollama when it answers with the model pulled,
//   else the built-in local provider. Voyage is never chosen by `auto` (it
//   would send project text to a remote service without a choice): name it
//   with provider `voyage` or MNEMA_EMBEDDINGS_PROVIDER=voyage. The default
//   `auto` path never reads the Keychain. Probe results are cached per process.
//   MNEMA_EMBEDDINGS_PROVIDER (or the user config's embeddings.provider)
//   pins one choice. MNEMA_DISCOVERY=off skips the LM Studio probe, the
//   user config, and the Keychain.
//
// Model families that expect task prefixes get them from EMBEDDING_PREFIXES:
// Qwen3-Embedding takes an instruction on queries only (documents are sent
// as-is); nomic-embed-text takes `search_query: ` / `search_document: `.
//
// Every call has a timeout (`timeout_ms`; 60 s for a local server such as LM
// Studio, Ollama, or an OpenAI-compatible server on loopback, which can take
// that long to embed a batch of long texts, and 10 s for a remote provider), a
// retry limit (retryable statuses and network errors only), requests of at
// most `batch_size` texts and `batch_max_chars` characters together (a single
// larger text goes alone), a per-text character cap, and a response size cap. Texts are redacted line by line first, so a
// line that looks like it carries a secret is never sent.
import { findRedactionIssues } from '../redaction.mjs';
import { RETRYABLE_STATUSES, defaultSleep, describeFetchError, errorType, readCappedText, retryDelay } from '../http.mjs';
import {
  describeEndpointKey,
  discoveryEnabled,
  loadUserConfig,
  machineContext,
  parseBaseUrl,
  resolveEndpoint,
  resolveEndpointKey,
  userProviderOverride,
} from '../ai-config.mjs';
import { keychainReader } from '../keychain.mjs';

export const DEFAULT_OLLAMA_HOST = 'http://127.0.0.1:11434';
export const DEFAULT_OLLAMA_MODEL = 'nomic-embed-text';
export const VOYAGE_EMBEDDINGS_URL = 'https://api.voyageai.com/v1/embeddings';
// Voyage's recommended general-purpose model (docs.voyageai.com, checked
// 2026-09): voyage-4, 1024 dimensions, 1000 texts and 320K tokens per request.
export const DEFAULT_VOYAGE_MODEL = 'voyage-4';
export const PROVIDER_OVERRIDE_ENV = 'MNEMA_EMBEDDINGS_PROVIDER';
export const DEFAULT_LMSTUDIO_URL = 'http://127.0.0.1:1234/v1';
export const AUTO_PROVIDERS = Object.freeze(['openai', 'lmstudio', 'ollama', 'local']);

// Task prefixes by model family: [pattern, query prefix, document prefix].
// Qwen3-Embedding is instruction-aware on the query side only.
export const QWEN3_QUERY_TASK = 'Given a question or note about a software project, retrieve the project memory records that answer or match it';
export const EMBEDDING_PREFIXES = Object.freeze([
  Object.freeze({ family: 'qwen3-embedding', pattern: /qwen3[-_.]?embedding/i, query: `Instruct: ${QWEN3_QUERY_TASK}\nQuery: `, document: '' }),
  Object.freeze({ family: 'nomic-embed-text', pattern: /nomic-embed-text/i, query: 'search_query: ', document: 'search_document: ' }),
]);

// The prefix for one text of `inputType` (query or document) for `model`.
export function embeddingPrefix(model, inputType) {
  const family = EMBEDDING_PREFIXES.find((entry) => entry.pattern.test(String(model ?? '')));
  if (!family) return '';
  return inputType === 'query' ? family.query : family.document;
}

export const EMBEDDING_LIMITS = Object.freeze({
  maxTextChars: 8000,
  maxBatchTexts: 1000,
  defaultBatchTexts: 64,
  defaultBatchChars: 16000,
  remoteTimeoutMs: 10000,
  localTimeoutMs: 60000,
  maxResponseBytes: 64 * 1024 * 1024,
  maxDimensions: 8192,
  probeTimeoutMs: 300,
  maxRetryWaitMs: 5000,
});

const WITHHELD = '[withheld: possible secret]';

// Withholds each line that looks like it carries a secret, then caps length.
export function prepareEmbeddingText(text) {
  return String(text ?? '')
    .split('\n')
    .map((line) => (findRedactionIssues(line).length > 0 ? WITHHELD : line))
    .join('\n')
    .slice(0, EMBEDDING_LIMITS.maxTextChars);
}

export function checkVectors(vectors, count, label) {
  if (!Array.isArray(vectors) || vectors.length !== count) {
    throw new Error(`${label} returned ${Array.isArray(vectors) ? vectors.length : 'no'} vectors for ${count} texts`);
  }
  if (count === 0) return vectors;
  const dimensions = vectors[0]?.length;
  const valid = Number.isInteger(dimensions) && dimensions > 0 && dimensions <= EMBEDDING_LIMITS.maxDimensions
    && vectors.every((vector) => Array.isArray(vector) && vector.length === dimensions && vector.every(Number.isFinite));
  if (!valid) throw new Error(`${label} vectors must be finite number arrays of one length up to ${EMBEDDING_LIMITS.maxDimensions}`);
  return vectors;
}

// The Ollama server origin (no path), from OLLAMA_HOST. It may be `host`,
// `host:port`, or a full http(s) URL. A missing port means 11434 (Ollama's own
// default), a wildcard bind address (0.0.0.0, [::]) means this machine, and
// anything unusable falls back to the default host.
export function ollamaBaseUrl(env = process.env) {
  const raw = typeof env.OLLAMA_HOST === 'string' ? env.OLLAMA_HOST.trim() : '';
  if (raw === '') return DEFAULT_OLLAMA_HOST;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return DEFAULT_OLLAMA_HOST;
    const explicitPort = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/@]*@)?(?:\[[^\]]*\]|[^/:]*):\d+/i.test(withScheme);
    const host = url.hostname === '0.0.0.0' || url.hostname === '[::]' ? '127.0.0.1' : url.hostname;
    return `${url.protocol}//${host}:${explicitPort ? url.port || (url.protocol === 'http:' ? '80' : '443') : '11434'}`;
  } catch {
    return DEFAULT_OLLAMA_HOST;
  }
}

// Kept for existing callers.
export const ollamaHost = ollamaBaseUrl;

function voyageKey(env) {
  const key = env.VOYAGE_API_KEY;
  return typeof key === 'string' && key.trim() !== '' ? key.trim() : null;
}

// VOYAGE_API_KEY from the environment, else (macOS, discovery on) the Keychain.
async function voyageKeyWithKeychain(env, context) {
  const fromEnv = voyageKey(env);
  if (fromEnv || !context) return fromEnv;
  return keychainReader(context)('VOYAGE_API_KEY');
}

// POSTs JSON and returns the parsed body. Throws Errors with fixed messages.
// `deadline` (epoch ms) cuts the timeout short; retries stop at the deadline.
async function postJson(url, body, { headers = {}, timeoutMs, maxRetries, deadline = null, fetchImpl, sleep, label }) {
  if (typeof fetchImpl !== 'function') throw new Error(`${label}: fetch is not available in this Node.js`);
  const payload = JSON.stringify(body);
  let lastError = 'no attempt made';
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const remaining = deadline === null ? timeoutMs : Math.min(timeoutMs, deadline - Date.now());
    if (remaining <= 0) throw new Error(`${label}: ${lastError}; time budget reached`);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remaining);
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: payload,
        signal: controller.signal,
      });
      if (response.ok) {
        const text = await readCappedText(response, EMBEDDING_LIMITS.maxResponseBytes);
        try {
          return JSON.parse(text);
        } catch {
          throw new Error(`${label}: response is not valid JSON`);
        }
      }
      lastError = `status ${response.status} (${await errorType(response, 65536)})`;
      if (!RETRYABLE_STATUSES.has(response.status)) throw new Error(`${label}: ${lastError}`);
    } catch (error) {
      if (String(error?.message ?? '').startsWith(`${label}:`)) throw error;
      lastError = describeFetchError(error, { aborted: controller.signal.aborted, timeoutMs: remaining });
      if (/larger than/.test(lastError)) throw new Error(`${label}: ${lastError}`);
    } finally {
      clearTimeout(timer);
    }
    if (attempt < maxRetries) await sleep(retryDelay(response, attempt, EMBEDDING_LIMITS.maxRetryWaitMs));
  }
  throw new Error(`${label}: ${lastError} after ${maxRetries + 1} attempt(s)`);
}

// The per-request timeout: the configured `timeout_ms`, else a default by
// where the model runs. A local server (`local: true`) gets longer because a
// model on the user's own machine may need many seconds for one batch.
export function embeddingTimeoutMs(settings, { local = false } = {}) {
  return settings.timeout_ms ?? (local ? EMBEDDING_LIMITS.localTimeoutMs : EMBEDDING_LIMITS.remoteTimeoutMs);
}

// Splits texts, in order, into requests of at most `maxTexts` texts and, when
// `maxChars` is given, at most that many characters together. A text longer
// than `maxChars` goes alone. Characters are those of the text as given (the
// per-text cap is applied later, so this over-counts a very long text, which
// is the safe side).
export function splitIntoRequests(texts, maxTexts, maxChars) {
  const count = Math.max(1, Math.min(maxTexts, EMBEDDING_LIMITS.maxBatchTexts));
  const batches = [];
  let current = [];
  let chars = 0;
  for (const text of texts) {
    const length = String(text ?? '').length;
    if (current.length > 0 && (current.length >= count || chars + length > maxChars)) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    current.push(text);
    chars += length;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

// Embeds texts in order, one request per batch. When a batch fails, the error
// carries `partialVectors`, the vectors of the batches that did complete, so
// the caller can keep that work (embedWithCache caches it).
async function embedInBatches(texts, settings, embedBatch) {
  const batches = splitIntoRequests(texts, settings.batch_size ?? EMBEDDING_LIMITS.defaultBatchTexts, settings.batch_max_chars ?? EMBEDDING_LIMITS.defaultBatchChars);
  const vectors = [];
  for (const batch of batches) {
    try {
      vectors.push(...await embedBatch(batch));
    } catch (error) {
      if (error && typeof error === 'object') error.partialVectors = vectors;
      throw error;
    }
  }
  return vectors;
}

export function createOllamaProvider(settings, { env = process.env, fetchImpl = globalThis.fetch, sleep = defaultSleep } = {}) {
  const model = settings.model ?? DEFAULT_OLLAMA_MODEL;
  const host = ollamaBaseUrl(env);
  const timeoutMs = embeddingTimeoutMs(settings, { local: true });
  return {
    name: 'ollama',
    key: `ollama:${model}`,
    model,
    remote: true,
    inputTypes: true,
    timeout_ms: timeoutMs,
    description: `ollama provider (${model})`,
    async embed(texts, { inputType = 'document', deadline = null, maxRetries = settings.max_retries ?? 2 } = {}) {
      const prefix = embeddingPrefix(model, inputType);
      return embedInBatches(texts, settings, async (batch) => {
        const body = await postJson(`${host}/api/embed`, {
          model,
          input: batch.map((text) => `${prefix}${prepareEmbeddingText(text)}`),
          truncate: true,
        }, { timeoutMs, maxRetries, deadline, fetchImpl, sleep, label: 'ollama' });
        return checkVectors(body?.embeddings, batch.length, 'ollama');
      });
    },
  };
}

export function createVoyageProvider(settings, { env = process.env, fetchImpl = globalThis.fetch, sleep = defaultSleep, context = null } = {}) {
  const model = settings.model ?? DEFAULT_VOYAGE_MODEL;
  const timeoutMs = embeddingTimeoutMs(settings);
  return {
    name: 'voyage',
    key: `voyage:${model}`,
    model,
    remote: true,
    inputTypes: true,
    timeout_ms: timeoutMs,
    description: `voyage provider (${model})`,
    async embed(texts, { inputType = 'document', deadline = null, maxRetries = settings.max_retries ?? 2 } = {}) {
      // Read at call time and passed only in the header.
      const apiKey = await voyageKeyWithKeychain(env, context);
      if (!apiKey) throw new Error('voyage: VOYAGE_API_KEY is not set');
      return embedInBatches(texts, settings, async (batch) => {
        const body = await postJson(VOYAGE_EMBEDDINGS_URL, {
          input: batch.map(prepareEmbeddingText),
          model,
          input_type: inputType === 'query' ? 'query' : 'document',
          truncation: true,
        }, { headers: { authorization: `Bearer ${apiKey}` }, timeoutMs, maxRetries, deadline, fetchImpl, sleep, label: 'voyage' });
        const data = Array.isArray(body?.data) ? [...body.data].sort((left, right) => (left?.index ?? 0) - (right?.index ?? 0)) : null;
        return checkVectors(data?.map((item) => item?.embedding), batch.length, 'voyage');
      });
    },
  };
}

// OpenAI-compatible embeddings (`openai`, and `lmstudio` for a local LM
// Studio server). `endpoint` is { base_url, model, origin, loopback, source }
// from ai-config.mjs resolveEndpoint (or the LM Studio probe). The key is
// resolved per call and goes only into the Authorization header.
export function createOpenAiEmbeddingsProvider(settings, endpoint, { name = 'openai', env = process.env, fetchImpl = globalThis.fetch, sleep = defaultSleep, context = null, aiEndpoint = null } = {}) {
  const model = endpoint.model;
  const host = parseBaseUrl(endpoint.base_url);
  // LM Studio, and any OpenAI-compatible server on loopback, runs on this machine.
  const timeoutMs = embeddingTimeoutMs(settings, { local: name === 'lmstudio' || Boolean(endpoint.loopback) });
  return {
    name,
    key: `${name}:${model}@${host.ok ? host.origin : endpoint.base_url}`,
    model,
    base_url: endpoint.base_url,
    remote: true,
    inputTypes: true,
    timeout_ms: timeoutMs,
    description: `${name} provider (${model} at ${endpoint.base_url})`,
    async embed(texts, { inputType = 'document', deadline = null, maxRetries = settings.max_retries ?? 2 } = {}) {
      const key = await resolveEndpointKey('embeddings', endpoint, { env, readSecret: context ? keychainReader(context) : null, aiEndpoint });
      if (!key.value && !endpoint.loopback) throw new Error(`${name}: no API key for ${endpoint.origin}`);
      const headers = key.value ? { authorization: `Bearer ${key.value}` } : {};
      const prefix = embeddingPrefix(model, inputType);
      return embedInBatches(texts, settings, async (batch) => {
        const body = await postJson(`${endpoint.base_url}/embeddings`, {
          model,
          input: batch.map((text) => `${prefix}${prepareEmbeddingText(text)}`),
          encoding_format: 'float',
        }, { headers, timeoutMs, maxRetries, deadline, fetchImpl, sleep, label: name });
        const data = Array.isArray(body?.data) ? [...body.data].sort((left, right) => (left?.index ?? 0) - (right?.index ?? 0)) : null;
        return checkVectors(data?.map((item) => item?.embedding), batch.length, name);
      });
    },
  };
}

// The LM Studio endpoint object for a base URL and model.
export function lmStudioEndpoint(baseUrl, model) {
  const base = parseBaseUrl(baseUrl ?? DEFAULT_LMSTUDIO_URL);
  return { base_url: base.url, model, origin: base.origin, loopback: base.loopback, source: 'lmstudio' };
}

// Picks the embedding model from LM Studio model ids: Qwen3-Embedding (ids
// LM Studio names `text-embedding-...` first), then nomic-embed-text, then any
// id containing "embed". Ties sort by id. Returns null when none qualifies.
export function pickLmStudioModel(ids) {
  const valid = [...new Set(ids.filter((id) => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:@/+-]{0,199}$/.test(id)))];
  const rank = (id) => {
    const family = /qwen3[-_.]?embedding/i.test(id) ? 0 : /nomic-embed-text/i.test(id) ? 2 : /embed/i.test(id) ? 4 : null;
    if (family === null) return null;
    return family + (id.startsWith('text-embedding-') ? 0 : 1);
  };
  const ranked = valid.map((id) => ({ id, rank: rank(id) })).filter((item) => item.rank !== null);
  ranked.sort((left, right) => left.rank - right.rank || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  return ranked[0]?.id ?? null;
}

// True when LM Studio answers GET <base>/models within the timeout with an
// embedding model. Returns { ok, model, base_url } or { ok: false, reason }.
// Never throws.
export async function probeLmStudio({ fetchImpl = globalThis.fetch, baseUrl = DEFAULT_LMSTUDIO_URL, timeoutMs = EMBEDDING_LIMITS.probeTimeoutMs } = {}) {
  if (typeof fetchImpl !== 'function') return { ok: false, reason: 'fetch is not available' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${baseUrl}/models`, { method: 'GET', signal: controller.signal });
    if (!response.ok) return { ok: false, reason: `LM Studio answered status ${response.status}` };
    const body = JSON.parse(await readCappedText(response, 1024 * 1024));
    const ids = (Array.isArray(body?.data) ? body.data : []).map((item) => item?.id);
    const model = pickLmStudioModel(ids);
    return model ? { ok: true, model, base_url: baseUrl } : { ok: false, reason: 'LM Studio is running but lists no embedding model' };
  } catch (error) {
    return { ok: false, reason: controller.signal.aborted ? `LM Studio did not answer within ${timeoutMs}ms` : `LM Studio is not reachable (${describeFetchError(error, { aborted: false, timeoutMs })})` };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// auto

// Probe results per fetch implementation, then per host and timeout, so a
// test's mocked fetch never sees another fetch's cached answer.
let probeCache = new WeakMap();

// True when Ollama answers GET /api/tags within the timeout and lists `model`
// (with or without a tag). Never throws.
export async function probeOllama({ env = process.env, fetchImpl = globalThis.fetch, model = DEFAULT_OLLAMA_MODEL, timeoutMs = EMBEDDING_LIMITS.probeTimeoutMs } = {}) {
  if (typeof fetchImpl !== 'function') return { ok: false, reason: 'fetch is not available' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${ollamaBaseUrl(env)}/api/tags`, { method: 'GET', signal: controller.signal });
    if (!response.ok) return { ok: false, reason: `ollama answered status ${response.status}` };
    const tags = JSON.parse(await readCappedText(response, 1024 * 1024));
    const names = (Array.isArray(tags?.models) ? tags.models : []).flatMap((item) => [item?.name, item?.model]).filter((name) => typeof name === 'string');
    const pulled = names.some((name) => name === model || name.startsWith(`${model}:`));
    return pulled ? { ok: true } : { ok: false, reason: `ollama is running but ${model} is not pulled` };
  } catch (error) {
    return { ok: false, reason: controller.signal.aborted ? `ollama did not answer within ${timeoutMs}ms` : `ollama is not reachable (${describeFetchError(error, { aborted: false, timeoutMs })})` };
  } finally {
    clearTimeout(timer);
  }
}

export function clearProbeCache() {
  probeCache = new WeakMap();
}

function cachedProbe(fetchImpl, cacheKey, run) {
  const owner = typeof fetchImpl === 'function' ? fetchImpl : resolveAutoProvider;
  if (!probeCache.has(owner)) probeCache.set(owner, new Map());
  const probes = probeCache.get(owner);
  if (!probes.has(cacheKey)) probes.set(cacheKey, run());
  return probes.get(cacheKey);
}

// The owner's OpenAI-compatible embeddings endpoint (environment or user
// config), usable when a key is available or the host is loopback. The
// project policy cannot name one for `auto`.
async function ownerEndpoint(userConfig, context, notes) {
  const endpoint = resolveEndpoint('embeddings', { userConfig, env: context.env, notes });
  if (!endpoint) return { usable: false, reason: 'no OpenAI-compatible embeddings endpoint configured' };
  const aiEndpoint = resolveEndpoint('ai', { userConfig, env: context.env });
  const key = await describeEndpointKey('embeddings', endpoint, { env: context.env, readSecret: keychainReader(context), aiEndpoint });
  if (key.set || endpoint.loopback) return { usable: true, endpoint, aiEndpoint, reason: `${endpoint.base_url} (${endpoint.model}) from ${endpoint.source}` };
  return { usable: false, reason: `${endpoint.base_url} from ${endpoint.source} has no usable key (${key.reason})` };
}

// Picks the provider `auto` means right now: { provider, reason, tiers,
// endpoint? } (endpoint for openai and lmstudio). Probes are cached per
// process and host; `probeTimeoutMs` bounds each. Options: env, fetchImpl,
// probeTimeoutMs, context (a machineContext; built from env and fetchImpl
// when absent), userConfig (a loadUserConfig result).
export async function resolveAutoProvider({ env = process.env, fetchImpl = globalThis.fetch, probeTimeoutMs = EMBEDDING_LIMITS.probeTimeoutMs, context = null, userConfig = null } = {}) {
  const machine = context ?? machineContext({ env, fetchImpl });
  const config = userConfig ?? await loadUserConfig(machine);
  const notes = [];
  const pinned = userProviderOverride('embeddings', config, env, notes);
  const tiers = [];
  const pin = pinned && pinned.provider !== 'auto' ? pinned : null;

  if (!pin || pin.provider === 'openai') {
    const owner = await ownerEndpoint(config, machine, notes);
    tiers.push({ tier: 'openai', status: owner.usable ? 'used' : 'skipped', detail: owner.reason });
    if (owner.usable) return { provider: 'openai', reason: `OpenAI-compatible endpoint ${owner.reason}${pin ? ` (pinned by ${pin.source})` : ''}`, endpoint: owner.endpoint, aiEndpoint: owner.aiEndpoint, tiers, notes };
    if (pin) return { provider: 'local', reason: `pinned openai by ${pin.source}, but ${owner.reason}; using local`, tiers, notes };
  }
  if (pin && pin.provider !== 'lmstudio') {
    return { provider: pin.provider, reason: pin.source.startsWith('env') ? `${PROVIDER_OVERRIDE_ENV}=${pin.provider}` : `pinned by ${pin.source}`, tiers, notes };
  }

  if (discoveryEnabled(env) || pin?.provider === 'lmstudio') {
    const lm = await cachedProbe(fetchImpl, `lmstudio|${DEFAULT_LMSTUDIO_URL}|${probeTimeoutMs}`, () => probeLmStudio({ fetchImpl, timeoutMs: probeTimeoutMs }));
    tiers.push({ tier: 'lmstudio', status: lm.ok ? 'used' : 'skipped', detail: lm.ok ? `${lm.model} at ${DEFAULT_LMSTUDIO_URL}` : lm.reason });
    if (lm.ok) return { provider: 'lmstudio', reason: `LM Studio answered with ${lm.model}`, endpoint: lmStudioEndpoint(DEFAULT_LMSTUDIO_URL, lm.model), tiers, notes };
    if (pin) return { provider: 'local', reason: `pinned lmstudio by ${pin.source}, but ${lm.reason}; using local`, tiers, notes };
  } else {
    tiers.push({ tier: 'lmstudio', status: 'skipped', detail: 'discovery is off (MNEMA_DISCOVERY=off)' });
  }

  const probe = await cachedProbe(fetchImpl, `ollama|${ollamaBaseUrl(env)}|${probeTimeoutMs}`, () => probeOllama({ env, fetchImpl, timeoutMs: probeTimeoutMs }));
  tiers.push({ tier: 'ollama', status: probe.ok ? 'used' : 'skipped', detail: probe.ok ? `${DEFAULT_OLLAMA_MODEL} at ${ollamaBaseUrl(env)}` : probe.reason });
  if (probe.ok) return { provider: 'ollama', reason: `ollama answered with ${DEFAULT_OLLAMA_MODEL}`, tiers, notes };
  tiers.push({ tier: 'local', status: 'used', detail: 'built-in offline provider' });
  return { provider: 'local', reason: `${probe.reason}; using the built-in offline provider`, tiers, notes };
}
