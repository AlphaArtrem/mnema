// `mnema ai status` and `mnema ai set-key`: which AI each memory role
// resolves to on this machine and why, and storing a key in the macOS
// Keychain. Nothing here ever returns, prints, or writes a key value.
import { loadPolicy } from './policy.mjs';
import { normalizeAutoReviewConfig } from './auto-review-config.mjs';
import { normalizeRetrievalConfig } from './retrieval-adapters/config.mjs';
import { resolveAiReviewer } from './ai-resolve.mjs';
import { discoverCli } from './ai-cli.mjs';
import { AI_KEY_ENV, discoveryEnabled, EMBEDDINGS_KEY_ENV, isValidEnvName, loadUserConfig, machineContext, WELL_KNOWN_KEYS } from './ai-config.mjs';
import { readKeychainSecret, writeKeychainSecret } from './keychain.mjs';
import { resolveAutoProvider } from './retrieval-adapters/embedding-providers.mjs';
import { countersFor, readRerankState, utcDay } from './retrieval-adapters/rerank-cache.mjs';
import { describeReset, providerAvailability, readAiHealth, resetAiHealth } from './ai-health.mjs';
import { cliName } from './layout.mjs';

function diagnostic(code, path, message) {
  return { code, path, message };
}

// Where each known key name is set (environment, Keychain), never its value.
async function keyPresence(context) {
  const names = [AI_KEY_ENV, EMBEDDINGS_KEY_ENV, ...new Set(Object.values(WELL_KNOWN_KEYS))];
  const keys = [];
  for (const name of names) {
    const env = typeof context.env[name] === 'string' && context.env[name].trim() !== '';
    const keychain = Boolean(await readKeychainSecret(name, context));
    keys.push({ name, env, keychain });
  }
  return keys;
}

function endpointSummary(endpoint) {
  return endpoint ? { base_url: endpoint.base_url, origin: endpoint.origin, source: endpoint.source, model: endpoint.model, escalation_model: endpoint.escalation_model ?? null } : null;
}

// Whether each provider the project has recorded as unavailable may be called
// now (ai-health.mjs), plus the resolved provider. A provider with no entry, or
// an expired one, is available.
async function availabilityStatus(root, provider, context) {
  const health = await readAiHealth(root);
  const at = context.now();
  const describe = (name) => {
    const status = providerAvailability(health, name, at);
    return status.available
      ? { provider: name, available: true }
      : { provider: name, available: false, class: status.class, until: status.until, reason: status.reason };
  };
  const others = Object.keys(health.providers).filter((name) => name !== provider).map(describe).filter((item) => !item.available);
  return { availability: describe(provider), others };
}

async function reviewerStatus(root, policy, context, userConfig) {
  const config = normalizeAutoReviewConfig(policy.auto_review);
  const resolved = await resolveAiReviewer(config.ai, { context, userConfig, root });
  const { availability, others } = await availabilityStatus(root, resolved.provider, context);
  return {
    availability,
    other_unavailable: others,
    cooldown_minutes: config.ai.cooldown_minutes,
    roles: ['auto-review', 'freshness recheck', 'semantic confirmation'],
    policy_provider: config.ai.provider,
    configured: policy.auto_review !== undefined,
    provider: resolved.provider,
    via: resolved.via,
    reason: resolved.reason,
    models: resolved.models,
    endpoint: endpointSummary(resolved.endpoint),
    key: resolved.key ?? null,
    bin: resolved.bin ?? null,
    tiers: resolved.tiers,
    skipped: resolved.skipped,
    exhausted: resolved.exhausted,
    notes: resolved.notes,
    max_reviews_per_run: config.ai.max_reviews_per_run,
    in_session_review: config.in_session_review,
    in_session_limit: config.in_session_limit,
  };
}

async function embeddingsStatus(policy, context, userConfig) {
  const settings = normalizeRetrievalConfig(policy.retrieval).adapters.embeddings;
  const base = { enabled: settings.enabled, policy_provider: settings.provider };
  if (settings.provider !== 'auto') {
    return { ...base, provider: settings.provider, reason: 'set in the project policy', model: settings.model ?? null, base_url: settings.base_url ?? null, tiers: [], notes: [] };
  }
  const choice = await resolveAutoProvider({ env: context.env, fetchImpl: context.fetchImpl, context, userConfig });
  return {
    ...base,
    provider: choice.provider,
    reason: choice.reason,
    model: choice.endpoint?.model ?? null,
    base_url: choice.endpoint?.base_url ?? null,
    endpoint_source: choice.endpoint?.source ?? null,
    tiers: choice.tiers ?? [],
    notes: choice.notes ?? [],
  };
}

// The rerank (retrieval.rerank): how it is set up and what it spent today.
// Counters are per UTC day (rerank-cache.mjs); a provider `ai` borrows the
// reviewer, so its resolved provider is named.
async function rerankStatus(root, policy, reviewer, context) {
  const settings = normalizeRetrievalConfig(policy.retrieval).rerank;
  const { state, corrupt } = await readRerankState(root);
  const today = countersFor(state, utcDay(context.now()));
  return {
    enabled: settings.enabled,
    provider: settings.provider,
    model: settings.model,
    reviewer_provider: settings.provider === 'ai' ? reviewer.provider : null,
    when: settings.when,
    top_n: settings.top_n,
    cache_days: settings.cache_days,
    max_calls_per_day: settings.max_calls_per_day,
    calls_today: today.calls,
    cache_hits_today: today.cache_hits,
    skipped_confident_today: today.skipped_confident,
    failed_today: today.failed,
    cache_entries: Object.keys(state.entries).length,
    cache_corrupt: corrupt,
  };
}

// Builds the status. Options: context (a machineContext).
export async function aiStatus(root, { context = machineContext() } = {}) {
  const policy = await loadPolicy(root);
  if (!policy.ok) return { ok: false, diagnostics: policy.diagnostics };
  const userConfig = await loadUserConfig(context);
  const reviewer = await reviewerStatus(root, policy.policy, context, userConfig);
  const status = {
    ok: true,
    discovery: discoveryEnabled(context.env) ? 'on' : 'off',
    user_config: { path: userConfig.path, status: userConfig.status, problems: userConfig.diagnostics.map((item) => `${item.path}: ${item.message}`) },
    reviewer,
    embeddings: await embeddingsStatus(policy.policy, context, userConfig),
    rerank: await rerankStatus(root, policy.policy, reviewer, context),
    cli: {
      claude: await discoverCli('claude', context),
      codex: await discoverCli('codex', context),
      agy: await discoverCli('agy', context),
    },
    keys: await keyPresence(context),
  };
  return { ...status, text: renderAiStatus(status) };
}

function tierLines(tiers) {
  return tiers.map((item) => `  - ${item.tier}: ${item.status} (${item.detail})`);
}

// "available." or "unavailable until <iso> (<class>): <reason>." For a provider
// that is out of quota or logged out, the project leaves it alone until then
// (auto_review.ai.cooldown_minutes sets the wait when its error names no time).
function describeAvailability(item) {
  return item.available ? 'available.' : `unavailable until ${item.until} (${item.class}): ${item.reason} (${cliName()} ai reset ${item.provider} to ask again now).`;
}

// "auto → codex-cli (claude-cli unavailable until <iso> (quota))": the provider
// `auto` picks right now, and why it is not an earlier one.
function describeAutoChoice(reviewer) {
  const down = reviewer.skipped.map((item) => `${item.provider} ${reviewer.exhausted ? 'until' : 'unavailable until'} ${item.until} (${item.class})`);
  if (down.length === 0) return `auto → ${reviewer.provider}`;
  return `auto → ${reviewer.provider} (${reviewer.exhausted ? `every provider is unavailable: ${down.join(', ')}` : down.join('; ')})`;
}

function describeRerank(rerank) {
  if (!rerank.enabled) {
    return [`Rerank: off (retrieval.rerank.enabled is false). Provider if enabled: ${rerank.provider}.`, ...describeRerankSpend(rerank)];
  }
  const via = rerank.reviewer_provider ? `, through the ${rerank.reviewer_provider} reviewer` : '';
  return [
    `Rerank: on. Provider: ${rerank.provider}${rerank.model ? ` (${rerank.model})` : ''}${via}.`,
    `When: ${rerank.when}${rerank.when === 'ambiguous' ? ' (skipped when the results are already clear)' : ''}. Top ${rerank.top_n} candidates.`,
    ...describeRerankSpend(rerank),
  ];
}

function describeRerankSpend(rerank) {
  return [
    `Today: ${rerank.calls_today} of ${rerank.max_calls_per_day} call(s), ${rerank.cache_hits_today} cache hit(s), ${rerank.skipped_confident_today} skipped as confident, ${rerank.failed_today} failed.`,
    `Cache: ${rerank.cache_entries} ranking(s), kept ${rerank.cache_days} day(s)${rerank.cache_days === 0 ? ' (cache off)' : ''}${rerank.cache_corrupt ? '; the cache file is unreadable and is rebuilt by the next call' : ''}.`,
  ];
}

export function renderAiStatus(status) {
  const { reviewer, embeddings } = status;
  const lines = [
    '# Project Memory AI',
    '',
    `Discovery: ${status.discovery}. User config: ${status.user_config.status} (${status.user_config.path}).`,
    ...status.user_config.problems.map((problem) => `- user config problem: ${problem}`),
    '',
    `## AI reviewer (${reviewer.roles.join(', ')})`,
    '',
    `Provider: ${reviewer.provider} (${reviewer.reason}).`,
    `Policy: auto_review.ai.provider ${reviewer.policy_provider}${reviewer.configured ? '' : ' (using defaults; no auto_review section)'}.`,
  ];
  if (reviewer.via === 'auto') lines.push(`Choice: ${describeAutoChoice(reviewer)}.`);
  if (reviewer.models) lines.push(`Models: ${reviewer.models.model ?? 'CLI default'} (low risk), ${reviewer.models.escalation_model ?? 'CLI default'} (high risk and confirmations).`);
  if (reviewer.endpoint) lines.push(`Endpoint: ${reviewer.endpoint.base_url} from ${reviewer.endpoint.source}.`);
  if (reviewer.key) lines.push(`Key: ${reviewer.key.set ? `${reviewer.key.name} from ${reviewer.key.from}` : `none (${reviewer.key.reason})`}.`);
  if (reviewer.bin) lines.push(`Binary: ${reviewer.bin}.`);
  lines.push(`Availability: ${describeAvailability(reviewer.availability)}`);
  for (const item of reviewer.other_unavailable) lines.push(`- note: ${item.provider} is ${describeAvailability(item)}`);
  lines.push(`Limits: at most ${reviewer.max_reviews_per_run} reviewer call(s) per run; in-session review ${reviewer.in_session_review ? `on (up to ${reviewer.in_session_limit} low-risk item(s), once per session)` : 'off'}.`);
  if (reviewer.tiers.length > 0) lines.push('Order checked:', ...tierLines(reviewer.tiers));
  lines.push(...reviewer.notes.map((note) => `- note: ${note}`));
  lines.push(
    '',
    '## Embeddings',
    '',
    `Semantic retrieval: ${embeddings.enabled ? 'on' : 'off (retrieval.adapters.embeddings.enabled is false)'}. Policy provider: ${embeddings.policy_provider}.`,
    `Provider: ${embeddings.provider}${embeddings.model ? ` (${embeddings.model}${embeddings.base_url ? ` at ${embeddings.base_url}` : ''})` : ''}: ${embeddings.reason}.`,
  );
  if (embeddings.tiers.length > 0) lines.push('Order checked:', ...tierLines(embeddings.tiers));
  lines.push(...embeddings.notes.map((note) => `- note: ${note}`));
  lines.push('', '## Rerank', '', ...describeRerank(status.rerank));
  lines.push('', '## CLIs', '');
  for (const [name, cli] of Object.entries(status.cli)) lines.push(`- ${name}: ${cli.found ? cli.path : 'not found'} (${cli.reason})`);
  lines.push('', '## Keys (values are never shown)', '');
  for (const key of status.keys) {
    const where = [key.env ? 'environment' : null, key.keychain ? 'Keychain' : null].filter(Boolean);
    lines.push(`- ${key.name}: ${where.length > 0 ? `set in ${where.join(' and ')}` : 'not set'}`);
  }
  lines.push('', `Store a key in the macOS Keychain with \`${cliName()} ai set-key <ENV_NAME>\` (reads the key from stdin).`, '');
  return lines.join('\n');
}

// `mnema ai reset [provider]`: clears the unavailable note of one provider
// (or all), so the next run asks again. Returns { ok, cleared, text }.
export async function resetAvailability(root, provider = null) {
  const policy = await loadPolicy(root);
  if (!policy.ok) return { ok: false, diagnostics: policy.diagnostics };
  if (provider !== null && !/^[a-z][a-z0-9-]{0,39}$/.test(provider)) {
    return { ok: false, diagnostics: [diagnostic('input.invalid', 'provider', 'must be a provider name like codex-cli, agy-cli, or claude-cli')] };
  }
  const cleared = await resetAiHealth(root, provider);
  if (cleared === null) return { ok: false, diagnostics: [diagnostic('cache.busy', 'ai-health', 'the AI health cache is busy; try again')] };
  return { ok: true, cleared, text: `${describeReset(cleared)}\n` };
}

// Reads a key from `readKey` (stdin) and stores it in the Keychain. Returns
// { ok, name, service, text } or { ok: false, diagnostics }.
export async function setKey(name, readKey, { context = machineContext() } = {}) {
  if (!isValidEnvName(name)) {
    return { ok: false, diagnostics: [diagnostic('input.invalid', 'name', 'must be an environment variable name like MNEMA_AI_API_KEY (A-Z, 0-9, _)')] };
  }
  if (context.platform !== 'darwin') {
    return { ok: false, diagnostics: [diagnostic('keychain.unsupported', name, `the Keychain is only available on macOS; export ${name} in the shell and scheduler environment instead`)] };
  }
  const value = await readKey();
  const stored = await writeKeychainSecret(name, value, context);
  if (!stored.ok) return { ok: false, diagnostics: [diagnostic('keychain.write', name, stored.error)] };
  return { ok: true, name, service: stored.service, text: `Stored ${name} in the login Keychain (service ${stored.service}, account ${name}). mnema reads it when ${name} is not set in the environment.\n` };
}
