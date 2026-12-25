// Which AI reviewer runs: the provider order for auto-review, the freshness
// recheck, and semantic confirmation.
//
// With `auto_review.ai.provider: auto` (the scaffold default), the first that
// is available wins:
//   1. openai     an OpenAI-compatible chat endpoint the owner configured
//                 (base URL + model, key from the environment or Keychain; a
//                 loopback server such as LM Studio needs no key). Covers
//                 OpenAI, DeepSeek, Anthropic's OpenAI-compatible endpoint,
//                 OpenRouter, and local servers.
//   2. claude-cli the Claude Code CLI, headless, on the owner's login
//                 (skipped when `claude auth status` says it is signed out).
//   3. codex-cli  the Codex CLI, headless, on the owner's login (skipped when
//                 `codex login status` says it is signed out).
//   4. lmstudio   a local LM Studio server with a chat model loaded
//                 (OpenAI-compatible chat, no key).
//   5. ollama     a local Ollama server with a chat model (no key).
//   6. none       machine checks only (high risk escalates).
// The Antigravity CLI (`agy-cli`) is never part of `auto`: it cannot be run
// without tools, so it is used only when named (policy, user config, or
// MNEMA_AI_PROVIDER).
// The local servers are probed only when discovery is on (MNEMA_DISCOVERY is
// not off) or when named explicitly; probes are cached for a minute.
// The native `anthropic` provider (ANTHROPIC_API_KEY) is used only when named
// explicitly; the key alone never jumps ahead of the CLIs.
//
// Under `auto`, a tier that ai-health.mjs records as unavailable now (out of
// quota, signed out, failing) is skipped, and when every usable tier is down the
// first one is still chosen so callers defer instead of deciding without a
// reviewer. The reviewer (ai-reviewer.mjs) re-resolves once mid-run the same way.
//
// Precedence: a project policy `none` is final (the project opted out of
// sending data to any model); an explicit policy provider wins; with `auto`,
// the owner may pin a provider with MNEMA_AI_PROVIDER or the user config's
// `ai.provider`.
import { CLI_LIMITS, cliLoginStatus, discoverCli } from './ai-cli.mjs';
import { describeEndpointKey, discoveryEnabled, loadUserConfig, machineContext, parseBaseUrl, resolveEndpoint, userProviderOverride } from './ai-config.mjs';
import { providerAvailability, readAiHealth } from './ai-health.mjs';
import { keychainReader } from './keychain.mjs';
import { DEFAULT_LMSTUDIO_URL, ollamaBaseUrl } from './retrieval-adapters/embedding-providers.mjs';

const CODEX_MODEL_ENV = 'MNEMA_CODEX_MODEL';

function tier(name, status, detail) {
  return { tier: name, status, detail };
}

// The tier-1 endpoint, usable when a key is available or the host is
// loopback. Returns { usable, endpoint, key, detail }.
async function endpointTier(ai, userConfig, context, notes) {
  const endpoint = resolveEndpoint('ai', { userConfig, policyEndpoint: ai.endpoint ?? null, env: context.env, notes });
  if (!endpoint) return { usable: false, endpoint: null, key: null, detail: 'no OpenAI-compatible endpoint configured' };
  const key = await describeEndpointKey('ai', endpoint, { env: context.env, readSecret: keychainReader(context) });
  if (key.set || endpoint.loopback) {
    return { usable: true, endpoint, key, detail: `${endpoint.base_url} (${endpoint.model}) from ${endpoint.source}; key ${key.set ? `${key.name} from ${key.from}` : 'not needed (loopback)'}` };
  }
  return { usable: false, endpoint, key, detail: `${endpoint.base_url} from ${endpoint.source}, but no usable key (${key.reason})` };
}

// ---------------------------------------------------------------------------
// Local model servers (LM Studio, Ollama): OpenAI-compatible chat endpoints.

const LOCAL_PROBE_MS = 1500;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/+-]{0,199}$/;
// Names of embedding-only models, which cannot answer a review.
const EMBEDDING_NAME = /embed|bge|minilm|(^|[^a-z0-9])e5|gte/i;
const LOCAL_SERVERS = Object.freeze({
  lmstudio: { label: 'LM Studio', chatBase: () => DEFAULT_LMSTUDIO_URL },
  ollama: { label: 'Ollama', chatBase: (env) => `${ollamaBaseUrl(env)}/v1` },
});
// Probe answers, cached per fetch function (a test's own fetch gets its own
// cache) and key for CLI_LIMITS.discoveryCacheMs.
const localProbeCache = new WeakMap();

export function isEmbeddingModel({ id = '', type = '', family = '', families = [] } = {}) {
  if (/embed/i.test(type)) return true;
  if ([family, ...families].some((name) => /bert|embed/i.test(String(name ?? '')))) return true;
  return EMBEDDING_NAME.test(id);
}

// First usable chat model id of `items` ({ id, ... }), or null.
export function pickChatModel(items) {
  return items.find((item) => typeof item?.id === 'string' && MODEL_ID.test(item.id) && !isEmbeddingModel(item))?.id ?? null;
}

async function getJson(url, context) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LOCAL_PROBE_MS);
  try {
    const response = await context.fetchImpl(url, { method: 'GET', signal: controller.signal });
    return response.ok ? await response.json() : null;
  } catch {
    return null; // refused, timed out, or not JSON: the server is not usable
  } finally {
    clearTimeout(timer);
  }
}

// LM Studio: /api/v0/models says which models are loaded and their type; an
// older server only has /v1/models (loaded models, no type).
async function lmStudioModels(origin, base, context) {
  const rich = await getJson(`${origin}/api/v0/models`, context);
  if (Array.isArray(rich?.data)) {
    const chat = rich.data.filter((item) => /^(llm|vlm)$/.test(String(item?.type ?? '')));
    return { reachable: true, loaded: chat.filter((item) => item.state === 'loaded'), installed: chat };
  }
  const plain = await getJson(`${base}/models`, context);
  if (Array.isArray(plain?.data)) return { reachable: true, loaded: plain.data, installed: plain.data };
  return { reachable: false };
}

// Ollama: /api/ps lists loaded models, /api/tags every pulled one (Ollama
// loads on demand, so a pulled chat model is usable).
async function ollamaModels(origin, context) {
  const asItem = (entry) => ({ id: entry?.name ?? entry?.model, family: entry?.details?.family, families: entry?.details?.families ?? [] });
  const loaded = await getJson(`${origin}/api/ps`, context);
  const tags = await getJson(`${origin}/api/tags`, context);
  if (!Array.isArray(tags?.models) && !Array.isArray(loaded?.models)) return { reachable: false };
  return {
    reachable: true,
    loaded: (loaded?.models ?? []).map(asItem),
    installed: (tags?.models ?? []).map(asItem),
  };
}

// The model the owner pinned for the AI reviewer: MNEMA_AI_MODEL, else the
// user config's ai.model.
function pinnedModel(userConfig, env) {
  const fromEnv = typeof env.MNEMA_AI_MODEL === 'string' ? env.MNEMA_AI_MODEL.trim() : '';
  if (MODEL_ID.test(fromEnv)) return fromEnv;
  return userConfig?.config?.ai?.model ?? null;
}

async function probeLocalServer(name, context, pinned = null) {
  const spec = LOCAL_SERVERS[name];
  const base = parseBaseUrl(spec.chatBase(context.env));
  if (!base.ok || typeof context.fetchImpl !== 'function') return { ok: false, reason: `${spec.label} address is not usable` };
  const key = `${name}|${base.url}|${pinned ?? ''}`;
  const cache = localProbeCache.get(context.fetchImpl) ?? new Map();
  localProbeCache.set(context.fetchImpl, cache);
  const cached = cache.get(key);
  if (cached && context.now() - cached.at < CLI_LIMITS.discoveryCacheMs) return cached.result;

  const listed = name === 'lmstudio' ? await lmStudioModels(base.origin, base.url, context) : await ollamaModels(base.origin, context);
  let result;
  if (!listed.reachable) {
    result = { ok: false, reason: `${spec.label} is not reachable at ${base.url}` };
  } else {
    // Unpinned: the first loaded chat model, then (Ollama only) the first pulled one.
    // A pinned model is the only choice: a server without it is unavailable.
    const model = pinned
      ? ([...listed.installed, ...listed.loaded].some((item) => item.id === pinned) ? pinned : null)
      : pickChatModel(listed.loaded) ?? (name === 'ollama' ? pickChatModel(listed.installed) : null);
    result = model
      ? { ok: true, model, endpoint: { base_url: base.url, model, escalation_model: model, origin: base.origin, loopback: base.loopback, source: name } }
      : { ok: false, reason: pinned ? `${spec.label} is running but does not have the pinned model ${pinned}` : `${spec.label} is running but no chat model is loaded` };
  }
  cache.set(key, { at: context.now(), result });
  return result;
}

function localResolution(name, probe, { via, notes }) {
  const label = LOCAL_SERVERS[name].label;
  return probe.ok
    ? { provider: name, via, notes, reason: `${label} at ${probe.endpoint.base_url} (${probe.model}) (${via})`, endpoint: probe.endpoint, key: null, models: { model: probe.model, escalation_model: probe.model } }
    : { provider: name, via, notes, reason: `unavailable: ${probe.reason} (${via})`, endpoint: null, key: null, models: null };
}

function codexModel(userConfig, env) {
  const fromEnv = typeof env[CODEX_MODEL_ENV] === 'string' ? env[CODEX_MODEL_ENV].trim() : '';
  if (/^[A-Za-z0-9][A-Za-z0-9._:@/+-]{0,199}$/.test(fromEnv)) return fromEnv;
  return userConfig.config.ai.codex_model ?? null;
}

// The API takes full ids only. Every id is a pinned snapshot, so these need a
// refresh when a family gets a new version.
const ANTHROPIC_MODEL_ALIASES = Object.freeze({
  haiku: 'claude-haiku-5-5',
  sonnet: 'claude-sonnet-5-6',
  opus: 'claude-opus-5-6',
});

function anthropicModelId(model) {
  return ANTHROPIC_MODEL_ALIASES[model] ?? model;
}

// Builds the resolution for one concrete provider name.
async function concrete(provider, ai, { userConfig, context, notes, via }) {
  const base = { provider, via, notes };
  if (provider === 'none') return { ...base, reason: `no AI reviewer (${via})`, models: null };
  if (provider === 'command') return { ...base, reason: `project command ${ai.command?.[0] ?? '(missing)'} (${via})`, models: { model: ai.model, escalation_model: ai.escalation_model } };
  if (provider === 'anthropic') {
    return {
      ...base,
      reason: `Anthropic Messages API with ANTHROPIC_API_KEY (${via})`,
      models: { model: anthropicModelId(ai.model), escalation_model: anthropicModelId(ai.escalation_model) },
    };
  }
  if (provider === 'openai') {
    const endpoint = await endpointTier(ai, userConfig, context, notes);
    return {
      ...base,
      reason: `OpenAI-compatible endpoint ${endpoint.detail} (${via})`,
      endpoint: endpoint.endpoint,
      key: endpoint.key,
      models: endpoint.endpoint ? { model: endpoint.endpoint.model, escalation_model: endpoint.endpoint.escalation_model ?? endpoint.endpoint.model } : null,
    };
  }
  if (provider === 'lmstudio' || provider === 'ollama') {
    return localResolution(provider, await probeLocalServer(provider, context, pinnedModel(userConfig, context.env)), { via, notes });
  }
  const tool = provider === 'claude-cli' ? 'claude' : provider === 'agy-cli' ? 'agy' : 'codex';
  const cli = await discoverCli(tool, context);
  const models = tool === 'claude'
    ? { model: ai.model, escalation_model: ai.escalation_model }
    : tool === 'agy'
      ? { model: userConfig.config.ai.agy_model, escalation_model: userConfig.config.ai.agy_model }
      : { model: codexModel(userConfig, context.env), escalation_model: codexModel(userConfig, context.env) };
  const login = cli.found ? await cliLoginStatus(tool, cli.path, { env: context.env, now: context.now, platform: context.platform }) : null;
  const detail = !cli.found ? `unavailable: ${cli.reason}` : login.state === 'logged-out' ? `${cli.reason}, but ${login.detail}` : cli.reason;
  return { ...base, reason: `${detail} (${via})`, bin: cli.found ? cli.path : null, cli, login, models };
}

// The recorded health for a resolution: the caller's own copy (a reviewer adds
// what it marked in memory), else the project's cache file, else none. A cache
// that cannot be read means no provider is known to be down.
async function healthFor(root, health) {
  if (health) return health;
  if (!root) return null;
  try {
    return await readAiHealth(root);
  } catch {
    return null;
  }
}

function unavailableNow(health, provider, context) {
  if (!health) return null;
  const status = providerAvailability(health, provider, typeof context.now === 'function' ? context.now() : Date.now());
  return status.available ? null : { provider, class: status.class, until: status.until };
}

function describeUnavailable(item) {
  return `unavailable until ${item.until} (${item.class})`;
}

// Resolves the reviewer for the normalized `auto_review.ai` settings. Returns
// { provider, reason, via, tiers, models, endpoint?, key?, bin?, notes,
// userConfig, skipped, exhausted }. `key` describes where a key comes from,
// never its value.
//
// Under `auto`, a tier that ai-health.mjs records as unavailable now is skipped
// (the tier says why) and `skipped` lists it. When every usable tier is
// unavailable the first usable one is still resolved, with `exhausted` set: its
// callers get the `unavailable` answer and defer, which resolving to `none`
// would not do (a low-risk candidate would be accepted on machine checks).
// Options: context (a machineContext), userConfig (reuse), root (reads the
// health cache), health (a readAiHealth-shaped object, instead of root).
export async function resolveAiReviewer(ai, { context = machineContext(), userConfig = null, root = null, health = null } = {}) {
  const config = userConfig ?? await loadUserConfig(context);
  const notes = config.diagnostics.map((item) => `user config ignored: ${item.path} ${item.message}`);
  const options = { userConfig: config, context, notes };

  if (ai.provider !== 'auto') {
    return { ...await concrete(ai.provider, ai, { ...options, via: 'set in the project policy' }), tiers: [], skipped: [], exhausted: false, userConfig: config };
  }
  const pinned = userProviderOverride('ai', config, context.env, notes);
  if (pinned && pinned.provider !== 'auto') {
    return { ...await concrete(pinned.provider, ai, { ...options, via: `pinned by ${pinned.source}` }), tiers: [], skipped: [], exhausted: false, userConfig: config };
  }

  const known = await healthFor(root, health);
  const tiers = [];
  const skipped = [];
  // The first usable tier that is unavailable, kept for when no tier is free.
  let fallback = null;

  // Records one usable tier: returns true when it is the one to use.
  const consider = (name, build, detail) => {
    const down = unavailableNow(known, name, context);
    if (!down) {
      tiers.push(tier(name, 'used', detail));
      return true;
    }
    skipped.push(down);
    tiers.push(tier(name, 'skipped', `${describeUnavailable(down)}; ${detail}`));
    fallback ??= { name, build, detail, index: tiers.length - 1 };
    return false;
  };
  const chosen = (resolved) => ({ ...resolved, tiers, skipped, exhausted: false, userConfig: config });

  const endpoint = await endpointTier(ai, config, context, notes);
  const openaiResolution = () => ({
    provider: 'openai',
    via: 'auto',
    reason: `OpenAI-compatible endpoint ${endpoint.detail}`,
    endpoint: endpoint.endpoint,
    key: endpoint.key,
    models: { model: endpoint.endpoint.model, escalation_model: endpoint.endpoint.escalation_model ?? endpoint.endpoint.model },
    notes,
  });
  if (endpoint.usable) {
    if (consider('openai', openaiResolution, endpoint.detail)) return chosen(openaiResolution());
  } else {
    tiers.push(tier('openai', 'skipped', endpoint.detail));
  }
  for (const tool of ['claude', 'codex']) {
    const cli = await discoverCli(tool, context);
    const provider = tool === 'claude' ? 'claude-cli' : 'codex-cli';
    // Installed but signed out: skip rather than escalate every candidate.
    const login = cli.found ? await cliLoginStatus(tool, cli.path, { env: context.env, now: context.now, platform: context.platform }) : null;
    const usable = cli.found && login.state !== 'logged-out';
    const detail = cli.found ? `${cli.reason}; ${login.detail}` : cli.reason;
    if (!usable) {
      tiers.push(tier(provider, 'skipped', detail));
      continue;
    }
    const build = () => concrete(provider, ai, { ...options, via: 'auto' });
    if (consider(provider, build, detail)) return chosen(await build());
  }
  // Local model servers, probed only with discovery on.
  for (const name of ['lmstudio', 'ollama']) {
    if (!discoveryEnabled(context.env)) {
      tiers.push(tier(name, 'skipped', 'discovery is off (MNEMA_DISCOVERY=off)'));
      continue;
    }
    const probe = await probeLocalServer(name, context, pinnedModel(config, context.env));
    if (!probe.ok) {
      tiers.push(tier(name, 'skipped', probe.reason));
      continue;
    }
    const detail = `${probe.endpoint.base_url} (${probe.model})`;
    const build = () => localResolution(name, probe, { via: 'auto', notes });
    if (consider(name, build, detail)) return chosen(build());
  }
  if (fallback) {
    // Every usable tier is down: resolve the first anyway so callers defer.
    tiers[fallback.index] = tier(fallback.name, 'used', `${tiers[fallback.index].detail}; every usable provider is unavailable, so this one is asked and callers defer`);
    return { ...chosen(await fallback.build()), exhausted: true };
  }
  tiers.push(tier('none', 'used', 'machine checks only; high-risk items escalate'));
  return { provider: 'none', via: 'auto', reason: 'no usable OpenAI-compatible endpoint, signed-in Claude Code or Codex CLI, or local LM Studio or Ollama chat model', models: null, tiers, skipped, exhausted: false, notes, userConfig: config };
}
