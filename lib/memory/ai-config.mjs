// Machine-level AI settings: the user config file, OpenAI-compatible endpoint
// resolution, and API key lookup.
//
// Non-secret settings (base URLs, model ids, provider overrides) come from, in
// order: environment variables, the user config `~/.mnema/config.json`,
// then the project policy. API keys come only from environment variables or,
// on macOS, the login Keychain (service `mnema`, account = the variable
// name; see keychain.mjs), because scheduled launchd jobs do not inherit the
// shell environment. A key is never read from a file, logged, written, put in
// argv, or returned by any status call.
//
// Trust rule: a key is sent only to an origin the machine's owner chose.
// - MNEMA_AI_API_KEY / MNEMA_EMBEDDINGS_API_KEY go only to an endpoint
//   set in the environment or the user config, never to one that only the
//   project policy names (a cloned repository could otherwise point the
//   owner's key at any server).
// - A well-known provider key (OPENAI_API_KEY, DEEPSEEK_API_KEY, ...) goes only
//   to that provider's official origin, whoever configured the endpoint.
// - No key goes over plain http, except to a loopback host.
//
// Machine discovery (AI CLIs, the LM Studio probe, Keychain reads, and the
// user config) can be turned off with MNEMA_DISCOVERY=off, for CI and
// hermetic tests.
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { atomicWriteFile } from './atomic-file.mjs';
import { dirname, join } from 'node:path';
import { resolveBrand, resolveBrandForEnv, resolveUserHome } from './layout.mjs';
import { findRedactionIssues } from './redaction.mjs';

const MODULE_BRAND = resolveBrand(process.env);
const BRAND = MODULE_BRAND;

export const USER_CONFIG_VERSION = 1;
export const USER_CONFIG_DIR = BRAND.userConfigDir;
export const USER_CONFIG_FILENAME = 'config.json';
export const USER_PROJECTS_FILENAME = 'projects.json';
export const USER_NON_GIT_CHOICES_FILENAME = 'non-git-choices.json';
export const DISCOVERY_ENV = BRAND.discoveryEnv;
export const AI_KEY_ENV = BRAND.aiKeyEnv;
export const EMBEDDINGS_KEY_ENV = BRAND.embeddingsKeyEnv;

// Providers a user (env or config) may pin when the project policy says `auto`.
export const USER_AI_PROVIDERS = Object.freeze(['auto', 'openai', 'anthropic', 'claude-cli', 'codex-cli', 'agy-cli', 'lmstudio', 'ollama', 'none']);
export const USER_EMBEDDING_PROVIDERS = Object.freeze(['auto', 'openai', 'lmstudio', 'ollama', 'voyage', 'local']);

// Official origins and the well-known key each one accepts.
export const WELL_KNOWN_KEYS = Object.freeze({
  'https://api.openai.com': 'OPENAI_API_KEY',
  'https://api.deepseek.com': 'DEEPSEEK_API_KEY',
  'https://api.anthropic.com': 'ANTHROPIC_API_KEY',
  'https://openrouter.ai': 'OPENROUTER_API_KEY',
  'https://api.mistral.ai': 'MISTRAL_API_KEY',
  'https://api.groq.com': 'GROQ_API_KEY',
  'https://api.together.xyz': 'TOGETHER_API_KEY',
  'https://api.voyageai.com': 'VOYAGE_API_KEY',
});

const ROLE_ENV = Object.freeze({
  ai: {
    provider: ['MNEMA_AI_PROVIDER', 'AW_MEMORY_AI_PROVIDER'],
    baseUrl: ['MNEMA_AI_BASE_URL', 'AW_MEMORY_AI_BASE_URL'],
    model: ['MNEMA_AI_MODEL', 'AW_MEMORY_AI_MODEL'],
    escalationModel: ['MNEMA_AI_ESCALATION_MODEL', 'AW_MEMORY_AI_ESCALATION_MODEL'],
    key: AI_KEY_ENV,
  },
  embeddings: {
    provider: ['MNEMA_EMBEDDINGS_PROVIDER', 'AW_MEMORY_EMBEDDINGS_PROVIDER'],
    baseUrl: ['MNEMA_EMBEDDINGS_BASE_URL', 'AW_MEMORY_EMBEDDINGS_BASE_URL'],
    model: ['MNEMA_EMBEDDINGS_MODEL', 'AW_MEMORY_EMBEDDINGS_MODEL'],
    escalationModel: null,
    key: EMBEDDINGS_KEY_ENV,
  },
});

const CONFIG_FIELDS = Object.freeze(['version', 'ai', 'embeddings']);
const AI_FIELDS = Object.freeze(['provider', 'endpoint', 'model', 'codex_model', 'agy_model']);
const EMBEDDING_FIELDS = Object.freeze(['provider', 'endpoint']);
export const ENDPOINT_FIELDS = Object.freeze(['base_url', 'model', 'escalation_model']);
const CREDENTIAL_NAME = /(api[_-]?key|token|secret|passw(or)?d|credential|bearer|authori[sz]ation|cookie)/i;
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/+-]{0,199}$/;
const ENV_NAME_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;
const MAX_CONFIG_BYTES = 64 * 1024;
const CREDENTIAL_MESSAGE = `looks like a credential field; keys are never stored in configuration. Set an environment variable or run \`${BRAND.cli} ai set-key <ENV_NAME>\``;

function diagnostic(code, path, message) {
  return { code, path, message };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Machine context: every user-environment access goes through one object so
// tests can use a temporary HOME, a fake PATH, and a mocked fetch.

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function readEnvPair(env, keys) {
  if (!keys) return { name: null, value: '' };
  const [primary, fallback] = Array.isArray(keys) ? keys : [keys];
  if (nonEmpty(env?.[primary])) return { name: primary, value: env[primary].trim() };
  if (fallback && nonEmpty(env?.[fallback])) return { name: fallback, value: env[fallback].trim() };
  return { name: primary, value: '' };
}

export function machineContext(overrides = {}) {
  const env = overrides.env ?? process.env;
  return {
    env,
    platform: overrides.platform ?? process.platform,
    home: resolveUserHome(env, overrides.home),
    fetchImpl: overrides.fetchImpl ?? globalThis.fetch,
    // Directories searched after PATH for CLIs a launchd job cannot see on its
    // minimal PATH. Tests pass [] so the real machine is never searched.
    systemDirs: overrides.systemDirs ?? ['/opt/homebrew/bin', '/usr/local/bin'],
    securityBin: overrides.securityBin ?? null,
    now: overrides.now ?? (() => Date.now()),
  };
}

// True unless MNEMA_DISCOVERY (or AW_MEMORY_DISCOVERY) is off, 0, false, or no.
export function discoveryEnabled(env = process.env) {
  const raw = nonEmpty(env?.MNEMA_DISCOVERY)
    ? env.MNEMA_DISCOVERY
    : (nonEmpty(env?.AW_MEMORY_DISCOVERY) ? env.AW_MEMORY_DISCOVERY : '');
  const value = String(raw).trim().toLowerCase();
  return !['off', '0', 'false', 'no'].includes(value);
}

export function isValidEnvName(name) {
  return typeof name === 'string' && ENV_NAME_PATTERN.test(name);
}

// ---------------------------------------------------------------------------
// Base URLs and endpoints

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

// Parses an endpoint base URL: http(s), no credentials, query, or fragment.
// Returns { ok, url, origin, loopback } or { ok: false, error }.
export function parseBaseUrl(value) {
  if (typeof value !== 'string' || value.trim() === '' || value.length > 500 || /[\s\0]/.test(value)) {
    return { ok: false, error: 'must be an http(s) URL of at most 500 characters without spaces' };
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, error: 'is not a valid URL' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { ok: false, error: 'must use http or https' };
  if (url.username || url.password) return { ok: false, error: 'must not contain credentials; keys come from the environment or the Keychain' };
  if (url.search || url.hash) return { ok: false, error: 'must not contain a query or fragment' };
  const path = url.pathname.replace(/\/+$/, '');
  return {
    ok: true,
    url: `${url.origin}${path}`,
    origin: url.origin,
    loopback: LOOPBACK_HOSTS.has(url.hostname),
  };
}

function checkModel(diagnostics, value, path, code = 'config') {
  if (value === undefined || value === null) return;
  if (typeof value !== 'string' || !MODEL_PATTERN.test(value)) {
    diagnostics.push(diagnostic(`${code}.type`, path, 'must be a model id of letters, digits, and . _ : @ / + -'));
  }
}

// Refuses any field whose name looks like it holds a credential, anywhere in
// the object, and any value that looks like a secret.
export function credentialDiagnostics(value, path, code = 'config.credential') {
  const diagnostics = [];
  const visit = (current, currentPath) => {
    if (!isPlainObject(current)) return;
    for (const [key, child] of Object.entries(current)) {
      if (CREDENTIAL_NAME.test(key)) {
        diagnostics.push(diagnostic(code, `${currentPath}.${key}`, CREDENTIAL_MESSAGE));
      } else {
        visit(child, `${currentPath}.${key}`);
      }
    }
  };
  visit(value, path);
  for (const issue of findRedactionIssues(value, path, { heuristics: false })) diagnostics.push(issue);
  return diagnostics;
}

// Validates an `endpoint` object: base_url and model required together,
// escalation_model optional (only where `escalation` is true).
export function validateEndpoint(value, path, { escalation = true, code = 'config' } = {}) {
  if (value === undefined || value === null) return [];
  if (!isPlainObject(value)) return [diagnostic(`${code}.type`, path, `must be an object with ${ENDPOINT_FIELDS.join(', ')}`)];
  const diagnostics = [];
  const allowed = escalation ? ENDPOINT_FIELDS : ENDPOINT_FIELDS.filter((field) => field !== 'escalation_model');
  for (const key of Object.keys(value)) {
    if (CREDENTIAL_NAME.test(key)) {
      diagnostics.push(diagnostic(`${code}.credential`, `${path}.${key}`, CREDENTIAL_MESSAGE));
    } else if (!allowed.includes(key)) {
      diagnostics.push(diagnostic(`${code}.unknown_field`, `${path}.${key}`, `is not an endpoint field; allowed fields: ${allowed.join(', ')}`));
    }
  }
  const base = parseBaseUrl(value.base_url);
  if (!base.ok) diagnostics.push(diagnostic(`${code}.base_url`, `${path}.base_url`, base.error));
  if (value.model === undefined || value.model === null) diagnostics.push(diagnostic(`${code}.required`, `${path}.model`, 'is required with base_url'));
  checkModel(diagnostics, value.model, `${path}.model`, code);
  if (escalation) checkModel(diagnostics, value.escalation_model, `${path}.escalation_model`, code);
  return diagnostics;
}

function normalizeEndpoint(value) {
  if (!value) return null;
  const base = parseBaseUrl(value.base_url);
  return { base_url: base.url, model: value.model, escalation_model: value.escalation_model ?? null };
}

// ---------------------------------------------------------------------------
// User config: ~/.mnema/config.json
//
// {
//   "version": 1,
//   "ai": {
//     "provider": "auto",
//     "endpoint": { "base_url": "https://api.deepseek.com/v1", "model": "deepseek-chat", "escalation_model": "deepseek-reasoner" },
//     "codex_model": "gpt-5-codex"
//   },
//   "embeddings": {
//     "provider": "auto",
//     "endpoint": { "base_url": "http://127.0.0.1:1234/v1", "model": "text-embedding-qwen3-embedding-0.6b" }
//   }
// }

export function userConfigPath(context) {
  return join(context.home, resolveBrandForEnv(context?.env, MODULE_BRAND).userConfigDir, USER_CONFIG_FILENAME);
}

export function projectsRegistryPath(context) {
  return join(context.home, resolveBrandForEnv(context?.env, MODULE_BRAND).userConfigDir, USER_PROJECTS_FILENAME);
}

export function nonGitChoicesPath(context = machineContext()) {
  return join(context.home, resolveBrandForEnv(context?.env, MODULE_BRAND).userConfigDir, USER_NON_GIT_CHOICES_FILENAME);
}

export function validateUserConfig(raw, path = 'config.json:$') {
  if (!isPlainObject(raw)) return [diagnostic('config.type', path, 'must be a JSON object like {"version": 1, "ai": {...}}')];
  const diagnostics = credentialDiagnostics(raw, path);
  for (const key of Object.keys(raw)) {
    if (!CONFIG_FIELDS.includes(key) && !CREDENTIAL_NAME.test(key)) {
      diagnostics.push(diagnostic('config.unknown_field', `${path}.${key}`, `is not a config field; allowed fields: ${CONFIG_FIELDS.join(', ')}`));
    }
  }
  if (raw.version !== USER_CONFIG_VERSION) diagnostics.push(diagnostic('config.version', `${path}.version`, `must be ${USER_CONFIG_VERSION}`));
  const sections = [['ai', AI_FIELDS, USER_AI_PROVIDERS, true], ['embeddings', EMBEDDING_FIELDS, USER_EMBEDDING_PROVIDERS, false]];
  for (const [name, fields, providers, escalation] of sections) {
    const section = raw[name];
    const sectionPath = `${path}.${name}`;
    if (section === undefined) continue;
    if (!isPlainObject(section)) {
      diagnostics.push(diagnostic('config.type', sectionPath, `must be an object with any of: ${fields.join(', ')}`));
      continue;
    }
    for (const key of Object.keys(section)) {
      if (!fields.includes(key) && !CREDENTIAL_NAME.test(key)) {
        diagnostics.push(diagnostic('config.unknown_field', `${sectionPath}.${key}`, `is not a ${name} field; allowed fields: ${fields.join(', ')}`));
      }
    }
    if (section.provider !== undefined && !providers.includes(section.provider)) {
      diagnostics.push(diagnostic('config.enum', `${sectionPath}.provider`, `must be one of: ${providers.join(', ')} (got ${JSON.stringify(section.provider)})`));
    }
    diagnostics.push(...validateEndpoint(section.endpoint, `${sectionPath}.endpoint`, { escalation }));
    if (name === 'ai') {
      checkModel(diagnostics, section.model, `${sectionPath}.model`);
      checkModel(diagnostics, section.codex_model, `${sectionPath}.codex_model`);
      checkModel(diagnostics, section.agy_model, `${sectionPath}.agy_model`);
    }
  }
  // A credential field inside an endpoint is found by both checks; keep one.
  const seen = new Set();
  return diagnostics.filter((item) => {
    const key = `${item.code.endsWith('.credential') ? 'credential' : item.code}|${item.path}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function normalizeUserConfig(raw) {
  return {
    ai: {
      provider: raw.ai?.provider ?? null,
      endpoint: normalizeEndpoint(raw.ai?.endpoint),
      model: raw.ai?.model ?? null,
      codex_model: raw.ai?.codex_model ?? null,
      agy_model: raw.ai?.agy_model ?? null,
    },
    embeddings: {
      provider: raw.embeddings?.provider ?? null,
      endpoint: normalizeEndpoint(raw.embeddings?.endpoint),
    },
  };
}

const EMPTY_USER_CONFIG = Object.freeze({
  ai: Object.freeze({ provider: null, endpoint: null, model: null, codex_model: null, agy_model: null }),
  embeddings: Object.freeze({ provider: null, endpoint: null }),
});

// Loads the user config. Status: `loaded`, `missing`, `disabled` (discovery
// off), or `invalid` (diagnostics; the config is then ignored, never partly
// applied). Never throws for a missing or bad file.
export async function loadUserConfig(context) {
  const path = userConfigPath(context);
  if (!discoveryEnabled(context.env)) return { status: 'disabled', path, config: EMPTY_USER_CONFIG, diagnostics: [] };
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return { status: 'missing', path, config: EMPTY_USER_CONFIG, diagnostics: [] };
    return { status: 'invalid', path, config: EMPTY_USER_CONFIG, diagnostics: [diagnostic('config.read', path, `could not be read (${error.code ?? 'error'})`)] };
  }
  if (Buffer.byteLength(text) > MAX_CONFIG_BYTES) {
    return { status: 'invalid', path, config: EMPTY_USER_CONFIG, diagnostics: [diagnostic('config.size', path, `is larger than ${MAX_CONFIG_BYTES} bytes`)] };
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return { status: 'invalid', path, config: EMPTY_USER_CONFIG, diagnostics: [diagnostic('config.parse', path, 'is not valid JSON')] };
  }
  const diagnostics = validateUserConfig(raw, `${path}:$`);
  if (diagnostics.length > 0) return { status: 'invalid', path, config: EMPTY_USER_CONFIG, diagnostics };
  return { status: 'loaded', path, config: normalizeUserConfig(raw), diagnostics: [] };
}

// ---------------------------------------------------------------------------
// Writing the user config (used by `mnema setup`)

const PATCHABLE = Object.freeze({ ai: ['provider', 'model', 'agy_model', 'codex_model'], embeddings: ['provider', 'model', 'endpoint'] });

// Applies `patch` ({ ai?: { provider?, agy_model?, codex_model? }, embeddings?:
// { provider?, model? } }) to the user config file. A value of null removes
// that key; undefined leaves it. Every other key in the file is kept. The
// result is validated before anything is written, the first change to an
// existing file keeps a `.mnema-backup` copy, and the write is atomic.
// An unreadable or invalid existing file is reported (thrown), never
// overwritten; so is one holding a key this version does not know (the
// config is strict: such a file is left for the owner to fix). `embeddings.model`
// changes the model of the existing `embeddings.endpoint` (an error when
// there is none); clear an endpoint with `embeddings.endpoint: null`. Returns { path, changed, config } (config is the file's JSON).
export async function updateUserConfig(patch, context = machineContext()) {
  const path = userConfigPath(context);
  let existing = null;
  try {
    existing = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw new Error(`${path} could not be read (${error.code ?? 'error'}); not changed`);
  }
  let config = { version: USER_CONFIG_VERSION };
  if (existing !== null) {
    try {
      config = JSON.parse(existing);
    } catch {
      throw new Error(`${path} is not valid JSON; fix or remove it, nothing was changed`);
    }
    if (!isPlainObject(config)) throw new Error(`${path} must be a JSON object; nothing was changed`);
  }
  const next = structuredClone(config);
  for (const [section, fields] of Object.entries(PATCHABLE)) {
    const values = patch?.[section];
    if (values === undefined) continue;
    const target = isPlainObject(next[section]) ? next[section] : {};
    for (const [key, value] of Object.entries(values)) {
      if (!fields.includes(key)) throw new Error(`${section}.${key} cannot be set here; allowed: ${fields.join(', ')}`);
      if (value === undefined) continue;
      if (value === null && section === 'embeddings' && key === 'model') throw new Error('embeddings.model cannot be cleared on its own; clear embeddings.endpoint instead');
      if (value === null) delete target[key];
      else if (section === 'embeddings' && key === 'model') {
        if (!isPlainObject(target.endpoint)) throw new Error('embeddings.model needs an embeddings endpoint (base_url and model); set the endpoint first');
        target.endpoint = { ...target.endpoint, model: value };
      } else target[key] = value;
    }
    if (Object.keys(target).length > 0 || next[section] !== undefined) next[section] = target;
  }
  const problems = validateUserConfig(next, path);
  if (problems.length > 0) throw new Error(`${problems[0].path} ${problems[0].message}`);
  if (JSON.stringify(next) === JSON.stringify(config) && existing !== null) return { path, changed: false, config: next };
  await mkdir(dirname(path), { recursive: true });
  if (existing !== null) {
    const brand = resolveBrandForEnv(context?.env, MODULE_BRAND);
    try {
      await copyFile(path, `${path}${brand.backupSuffix}`, 1); // COPYFILE_EXCL: keep the first backup
    } catch (error) {
      if (error.code !== 'EEXIST') throw new Error(`could not back up ${path} (${error.code ?? 'error'}); nothing was changed`);
    }
  }
  await atomicWriteFile(path, `${JSON.stringify(next, null, 2)}\n`);
  return { path, changed: true, config: next };
}

// ---------------------------------------------------------------------------
// Resolution helpers

// A provider pinned by the machine's owner for `role` ('ai' or 'embeddings'):
// the environment variable, then the user config. Invalid env values are
// reported in `notes` and ignored.
export function userProviderOverride(role, userConfig, env, notes = []) {
  const names = ROLE_ENV[role];
  const allowed = role === 'ai' ? USER_AI_PROVIDERS : USER_EMBEDDING_PROVIDERS;
  const fromEnv = readEnvPair(env, names.provider);
  if (fromEnv.value !== '') {
    if (allowed.includes(fromEnv.value)) return { provider: fromEnv.value, source: `env ${fromEnv.name}` };
    notes.push(`${fromEnv.name} is not one of ${allowed.join(', ')}; ignored`);
  }
  const fromConfig = userConfig.config[role].provider;
  if (fromConfig) return { provider: fromConfig, source: 'user config' };
  return null;
}

// The OpenAI-compatible endpoint for `role`: environment variables, then the
// user config, then the project policy (`policyEndpoint`, already validated).
// Returns { base_url, model, escalation_model, origin, loopback, source } or
// null. `source` is 'env', 'user-config', or 'policy'.
export function resolveEndpoint(role, { userConfig, policyEndpoint = null, env = process.env, notes = [] }) {
  const names = ROLE_ENV[role];
  const envUrl = readEnvPair(env, names.baseUrl);
  if (envUrl.value !== '') {
    const base = parseBaseUrl(envUrl.value);
    const model = readEnvPair(env, names.model);
    const escalation = readEnvPair(env, names.escalationModel);
    if (!base.ok) notes.push(`${envUrl.name} ${base.error}; ignored`);
    else if (!MODEL_PATTERN.test(model.value)) notes.push(`${envUrl.name} is set but ${model.name} is missing or invalid; ignored`);
    else if (escalation.value !== '' && !MODEL_PATTERN.test(escalation.value)) notes.push(`${escalation.name} is invalid; ignored`);
    else return { base_url: base.url, model: model.value, escalation_model: escalation.value || null, origin: base.origin, loopback: base.loopback, source: 'env' };
  }
  const fromConfig = userConfig.config[role].endpoint;
  if (fromConfig) {
    const base = parseBaseUrl(fromConfig.base_url);
    return { ...fromConfig, origin: base.origin, loopback: base.loopback, source: 'user-config' };
  }
  if (policyEndpoint) {
    const base = parseBaseUrl(policyEndpoint.base_url);
    if (base.ok) {
      return {
        base_url: base.url,
        model: policyEndpoint.model,
        escalation_model: policyEndpoint.escalation_model ?? null,
        origin: base.origin,
        loopback: base.loopback,
        source: 'policy',
      };
    }
  }
  return null;
}

// The key variable names that may be sent to `endpoint`, in lookup order,
// with why each is or is not allowed. `extraOwnKeys` adds more owner-level
// names (the embeddings role also accepts the AI key for the same origin).
export function keyPlan(role, endpoint, { aiEndpoint = null, env } = {}) {
  const brand = resolveBrandForEnv(env, MODULE_BRAND);
  const roleKey = role === 'ai' ? brand.aiKeyEnv : brand.embeddingsKeyEnv;
  const plan = [];
  const secure = endpoint.origin.startsWith('https://') || endpoint.loopback;
  const ownerChosen = endpoint.source === 'env' || endpoint.source === 'user-config';
  const ownReason = !secure
    ? 'withheld: plain http to a non-loopback host'
    : ownerChosen ? null : `withheld: this endpoint is named only by the project policy; set it in ~/${brand.userConfigDir}/config.json or the environment to send your key`;
  plan.push({ name: roleKey, allowed: ownReason === null, reason: ownReason ?? `endpoint set by ${endpoint.source}` });
  if (role === 'embeddings' && aiEndpoint && aiEndpoint.origin === endpoint.origin) {
    plan.push({ name: brand.aiKeyEnv, allowed: ownReason === null, reason: ownReason ?? 'same origin as the AI endpoint' });
  }
  const wellKnown = WELL_KNOWN_KEYS[endpoint.origin];
  if (wellKnown) plan.push({ name: wellKnown, allowed: true, reason: `official ${endpoint.origin} key` });
  return plan;
}

// Reads a key for `endpoint` at call time: the first allowed name in the plan
// that is set in the environment, then (macOS, discovery on) the Keychain.
// Returns { value, name, from } or { value: null, reason }. The value must go
// only into a request header.
export async function resolveEndpointKey(role, endpoint, { env, readSecret, aiEndpoint = null }) {
  const plan = keyPlan(role, endpoint, { aiEndpoint, env });
  for (const entry of plan.filter((item) => item.allowed)) {
    const value = env[entry.name];
    if (typeof value === 'string' && value.trim() !== '') return { value: value.trim(), name: entry.name, from: 'env' };
  }
  if (readSecret) {
    for (const entry of plan.filter((item) => item.allowed)) {
      const value = await readSecret(entry.name);
      if (value) return { value, name: entry.name, from: 'keychain' };
    }
  }
  const withheld = plan.find((item) => !item.allowed);
  return { value: null, name: null, from: null, reason: withheld ? `${withheld.name} ${withheld.reason}` : 'no key set' };
}

// Where a key would come from, without its value: for `ai status`.
export async function describeEndpointKey(role, endpoint, options) {
  const key = await resolveEndpointKey(role, endpoint, options);
  return key.value ? { set: true, name: key.name, from: key.from } : { set: false, reason: key.reason };
}
