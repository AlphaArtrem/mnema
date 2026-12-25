// Optional semantic retrieval adapter. Off unless `retrieval.adapters.embeddings`
// enables it (or a caller names it for one call). The scaffold enables it with
// provider `auto`.
//
// Providers:
// - `local` (default): a deterministic hashed bag of stemmed words and
//   character trigrams, L2-normalized, compared by cosine similarity. No model,
//   no dependency, no network. It catches morphology and near-spelling that the
//   substring scorer misses ("migrating" vs "migration"); it does not know
//   synonyms.
// - `command`: a project-configured argv. It reads {"model", "texts"} as JSON
//   on stdin and writes {"vectors": [[number, ...], ...]} with one vector per
//   text, all the same length. Whether it calls a local model or a service is
//   the project's choice.
// - `openai`, `lmstudio`, `ollama`, `voyage`, `auto`: see
//   embedding-providers.mjs. When the chosen provider fails during a search,
//   `auto` falls back to `local` for the rest of the session and says so in
//   the output. A warm-up (`embeddings warm`) never falls back: it stops with
//   the error, so the cache is never filled with vectors of a model nobody
//   chose.
//
// Record vectors are cached under .mnema/cache/embeddings/ in a binary
// store per provider (<provider>.vec and <provider>.idx.json, see
// embeddings-store.mjs; a <provider>.json from before is converted once).
// The store is stamped with the provider key (provider and model, plus the argv
// for `command`), and each entry is keyed by a hash of that key and the
// embedded text, so a model change invalidates the whole file and an unchanged
// record is embedded once. The cache is disposable: a missing, corrupt, or
// unwritable cache only costs recomputation. Query texts are never cached.
//
// Archive chunks (archive-index.mjs) are embedded like records but only by a
// warm-up (`embeddings warm`), never at query time: a chunk without a cached
// vector is simply absent from the semantic list. The file also keeps an
// `archive` map from chunk id to the entry key of its vector, so a chunk that
// left the index (or an edited one) can be found and its vector pruned; the
// cache is otherwise keyed by text alone and could not tell.
// The `openai` and `lmstudio` keys include the model and the server origin
// (`lmstudio:<model>@http://127.0.0.1:1234`), so switching model or server
// invalidates the file too.
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { memoryPaths } from '../store.mjs';
import { atomicWriteFile } from '../atomic-file.mjs';
import { withCacheLock } from '../write-layer.mjs';
import { runJsonCommand } from './command.mjs';
import { binaryStoreExists, convertBinaryStore, floatToHalf, halfToFloat, readBinaryStore, updateBinaryStore } from './embeddings-store.mjs';
import { convertLegacyJson, legacyJsonExists, readLegacyJson, updateLegacyJson } from './embeddings-legacy-json.mjs';
import {
  checkVectors,
  createOllamaProvider,
  createOpenAiEmbeddingsProvider,
  createVoyageProvider,
  DEFAULT_LMSTUDIO_URL,
  lmStudioEndpoint,
  probeLmStudio,
  resolveAutoProvider,
} from './embedding-providers.mjs';
import { loadUserConfig, machineContext, parseBaseUrl, resolveEndpoint } from '../ai-config.mjs';
// One stopword list and one stemmer for the whole memory system, so the
// lexical scorer, the local embedder, and semantic agreement all fold the same
// word forms together.
import { STOPWORDS, stemWord } from '../lexical.mjs';
import { cliName } from '../layout.mjs';

export { stemWord };

export const LOCAL_DIMENSIONS = 512;
// v2: the stopword list gained the question auxiliaries (lexical.mjs), which
// changes the local vectors of texts that contain them.
const LOCAL_PROVIDER_VERSION = 'local-v2';
const AUTO_SCHEMA = 'project-memory.embeddings-auto.v1';
export const AUTO_RESOLUTION_FILENAME = 'auto-provider.json';
// Search vectors (records and archive chunks) plus the claim and subject
// vectors the semantic checks use: a store of 3,300 records and 1,900 chunks
// needs about 11,700. At 1,024 dimensions 20,000 rows are 80 MB of Float32.
const MAX_CACHE_ENTRIES = 20000;
// The command provider's timeout when `timeout_ms` is not set.
const COMMAND_TIMEOUT_MS = 10000;

function localTerms(text) {
  return String(text ?? '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 2 && !STOPWORDS.has(word) && !/^\d+$/.test(word))
    .map(stemWord);
}

// 32-bit FNV-1a. Deterministic across platforms and Node versions.
function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

function addFeature(vector, feature, weight) {
  const hash = fnv1a(feature);
  const sign = (hash >>> 31) === 1 ? -1 : 1;
  vector[hash % LOCAL_DIMENSIONS] += sign * weight;
}

// Each term adds its stem with weight 1 and its boundary-padded trigrams with
// a combined weight of 0.5.
export function localEmbedding(text) {
  const vector = new Array(LOCAL_DIMENSIONS).fill(0);
  for (const term of localTerms(text)) {
    addFeature(vector, `w:${term}`, 1);
    const padded = `^${term}$`;
    const trigramCount = padded.length - 2;
    for (let index = 0; index < trigramCount; index += 1) {
      addFeature(vector, `t:${padded.slice(index, index + 3)}`, 0.5 / trigramCount);
    }
  }
  const norm = Math.hypot(...vector);
  return norm === 0 ? vector : vector.map((value) => Number((value / norm).toFixed(6)));
}

const isVector = (value) => Array.isArray(value) || ArrayBuffer.isView(value);

export function cosineSimilarity(left, right) {
  if (!isVector(left) || !isVector(right) || left.length !== right.length || left.length === 0) return 0;
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    dot += left[index] * right[index];
    leftNorm += left[index] * left[index];
    rightNorm += right[index] * right[index];
  }
  if (leftNorm === 0 || rightNorm === 0) return 0;
  return dot / Math.sqrt(leftNorm * rightNorm);
}

// The text embedded for a record: what the record claims plus its evidence
// excerpts. Ids, status, and evidence refs are not embedded.
export function recordEmbeddingText(record) {
  return [
    record.subject,
    record.statement,
    (record.tags ?? []).join(' '),
    ...(record.evidence ?? []).map((evidence) => evidence.quote).filter(Boolean),
  ].join('\n');
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}


export function createLocalProvider() {
  return {
    name: 'local',
    key: `${LOCAL_PROVIDER_VERSION}-${LOCAL_DIMENSIONS}`,
    model: LOCAL_PROVIDER_VERSION,
    remote: false,
    inputTypes: false,
    description: 'local hashed-token provider',
    async embed(texts) {
      return texts.map(localEmbedding);
    },
  };
}

function createCommandProvider(settings, { root }) {
  const key = `command-${sha256(JSON.stringify({ command: settings.command, model: settings.model })).slice(0, 16)}`;
  return {
    name: 'command',
    key,
    model: settings.model ?? null,
    remote: true,
    inputTypes: false,
    description: `command provider (${settings.command[0]})`,
    async embed(texts, { deadline = null } = {}) {
      const configured = settings.timeout_ms ?? COMMAND_TIMEOUT_MS;
      const timeoutMs = deadline === null ? configured : Math.min(configured, deadline - Date.now());
      if (timeoutMs <= 0) throw new Error('embedding command: time budget reached');
      const output = await runJsonCommand(settings.command, { model: settings.model, texts }, { cwd: root, timeoutMs });
      return checkVectors(output.vectors, texts.length, 'embedding command');
    },
  };
}

// The OpenAI-compatible endpoint for an explicit `openai` provider: the
// policy's base_url and model when set, else the owner's (environment or user
// config). Throws when there is none.
async function explicitOpenAiEndpoint(settings, context) {
  const userConfig = await loadUserConfig(context);
  const policyEndpoint = settings.base_url ? { base_url: settings.base_url, model: settings.model } : null;
  const endpoint = resolveEndpoint('embeddings', { userConfig, policyEndpoint, env: context.env });
  if (!endpoint) throw new Error('openai embeddings: no base URL configured (policy retrieval.adapters.embeddings.base_url, the user config, or MNEMA_EMBEDDINGS_BASE_URL)');
  return { endpoint, aiEndpoint: resolveEndpoint('ai', { userConfig, env: context.env }) };
}

// An explicit `lmstudio` provider: the configured base URL (default the local
// server) and model, or the model LM Studio lists first by preference.
async function explicitLmStudioEndpoint(settings, fetchImpl) {
  const base = parseBaseUrl(settings.base_url ?? DEFAULT_LMSTUDIO_URL);
  if (settings.model) return lmStudioEndpoint(base.url, settings.model);
  const probe = await probeLmStudio({ fetchImpl, baseUrl: base.url, timeoutMs: Math.min(settings.timeout_ms ?? 10000, 2000) });
  if (!probe.ok) throw new Error(`lmstudio: ${probe.reason}`);
  return lmStudioEndpoint(base.url, probe.model);
}

// The provider for one explicit name (not `auto`). `endpoint` (openai and
// lmstudio) skips the lookup when `auto` already resolved one.
async function createNamedProvider(name, settings, { root, env, fetchImpl, endpoint = null, aiEndpoint = null }) {
  const context = machineContext({ env, ...(fetchImpl ? { fetchImpl } : {}) });
  const options = { env, ...(fetchImpl ? { fetchImpl } : {}), context };
  if (name === 'command') return createCommandProvider(settings, { root });
  if (name === 'ollama') return createOllamaProvider(settings, options);
  if (name === 'voyage') return createVoyageProvider(settings, options);
  if (name === 'openai') {
    const resolved = endpoint ? { endpoint, aiEndpoint } : await explicitOpenAiEndpoint(settings, context);
    return createOpenAiEmbeddingsProvider(settings, resolved.endpoint, { ...options, name: 'openai', aiEndpoint: resolved.aiEndpoint });
  }
  if (name === 'lmstudio') {
    const resolved = endpoint ?? await explicitLmStudioEndpoint(settings, context.fetchImpl);
    return createOpenAiEmbeddingsProvider(settings, resolved, { ...options, name: 'lmstudio' });
  }
  return createLocalProvider();
}

function autoPath(root) {
  return join(memoryPaths(root).cache, 'embeddings', AUTO_RESOLUTION_FILENAME);
}

// What `auto` last resolved to in this project, or null. The pre-tool-use
// hook reads this instead of probing, to stay inside its time budget.
export async function readAutoResolution(root) {
  let text;
  try {
    text = await readFile(autoPath(root), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed?.schema !== AUTO_SCHEMA || !['local', 'ollama', 'voyage', 'openai', 'lmstudio'].includes(parsed.provider)) return null;
    // An HTTP endpoint provider must carry a valid base URL and model.
    if (['openai', 'lmstudio'].includes(parsed.provider)
      && (!parseBaseUrl(parsed.base_url).ok || typeof parsed.model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:@/+-]{0,199}$/.test(parsed.model))) return null;
    return parsed;
  } catch {
    // A corrupt record only means the hook skips its semantic step once.
    return null;
  }
}

// Records the resolution when it changed. A failed write only costs the hook
// its semantic step, so it is reported as a note, never thrown.
async function writeAutoResolution(root, provider, notes) {
  try {
    await mkdir(join(autoPath(root), '..'), { recursive: true });
    // Under the embeddings cache lock, so two resolutions never interleave.
    const written = await withCacheLock(root, 'embeddings', async () => {
      const previous = await readAutoResolution(root);
      if (previous?.provider === provider.name && previous?.key === provider.key) return true;
      // Base URL and model only (no key), so the hook can rebuild the provider.
      const endpoint = provider.base_url ? { base_url: provider.base_url, model: provider.model } : {};
      await atomicWriteFile(autoPath(root), `${JSON.stringify({ schema: AUTO_SCHEMA, provider: provider.name, key: provider.key, ...endpoint, resolved_at: new Date().toISOString() })}\n`, { fsync: false });
      return true;
    }, { onBusy: () => false });
    if (!written) notes.push('auto provider resolution not recorded (the embeddings cache is busy)');
  } catch (error) {
    notes.push(`auto provider resolution not recorded (${error.code ?? error.message})`);
  }
}

// Resolves the configured provider. Options: env, fetchImpl (tests), mode
// ('full', or 'cache-only' for the pre-tool-use hook: `auto` uses the recorded
// resolution and never probes, and returns null when there is none),
// probeTimeoutMs, notes (receives notes), persist (false: do not record the
// `auto` resolution; dry runs). `auto` adds `fallback` (the local provider,
// when something else was chosen) and `resolution`.
export async function resolveEmbeddingProvider(settings, { root, env = process.env, fetchImpl, mode = 'full', probeTimeoutMs, notes = [], persist = true } = {}) {
  if (settings.provider !== 'auto') return createNamedProvider(settings.provider, settings, { root, env, fetchImpl });

  let choice;
  if (mode === 'cache-only') {
    const recorded = await readAutoResolution(root);
    if (!recorded) return null;
    choice = { provider: recorded.provider, reason: 'recorded auto resolution' };
    if (recorded.base_url) {
      // The record is a cache file inside the project, so it is not trusted to
      // choose where texts go: LM Studio must be loopback, and an openai
      // endpoint must still be the owner's current one.
      const base = parseBaseUrl(recorded.base_url);
      if (recorded.provider === 'lmstudio') {
        if (!base.loopback) return null;
        choice.endpoint = lmStudioEndpoint(base.url, recorded.model);
      } else {
        const context = machineContext({ env, ...(fetchImpl ? { fetchImpl } : {}) });
        const userConfig = await loadUserConfig(context);
        const owner = resolveEndpoint('embeddings', { userConfig, env });
        if (!owner || owner.base_url !== base.url || owner.model !== recorded.model) return null;
        choice.endpoint = owner;
        choice.aiEndpoint = resolveEndpoint('ai', { userConfig, env });
      }
    }
  } else {
    choice = await resolveAutoProvider({ env, ...(fetchImpl ? { fetchImpl } : {}), ...(probeTimeoutMs ? { probeTimeoutMs } : {}) });
    for (const note of choice.notes ?? []) notes.push(note);
  }
  // `model` is not configurable with auto; each provider uses its default
  // (openai and lmstudio use the endpoint's model).
  const provider = await createNamedProvider(choice.provider, { ...settings, model: null }, { root, env, fetchImpl, endpoint: choice.endpoint ?? null, aiEndpoint: choice.aiEndpoint ?? null });
  if (mode !== 'cache-only' && persist) await writeAutoResolution(root, provider, notes);
  return {
    ...provider,
    description: `auto: ${provider.description} (${choice.reason})`,
    resolution: choice,
    fallback: provider.name === 'local' ? null : createLocalProvider(),
  };
}

// The base path of a provider's cache files (embeddings-store.mjs adds the
// extensions).
function cacheBase(root, provider) {
  return join(memoryPaths(root).cache, 'embeddings', provider.name);
}

// Entry key: the provider key plus the text, so entries never cross models.
// Provider keys never contain a newline, so the join is unambiguous.
export function cacheEntryKey(provider, text) {
  return sha256(`${provider.key}\n${text}`);
}

// The cache as { vectors, archive }: entry key -> Float32Array, and chunk id ->
// entry key. A missing, foreign, or corrupt store is empty (and noted). The
// result is shared by memoized reads: never mutate it. A JSON cache from before
// the binary store is converted first; when that fails the JSON is read as is.
async function readCacheFile(root, base, providerKey, notes) {
  const binary = await readBinaryStore(base, providerKey, notes);
  if (binary.state !== 'missing' || !(await legacyJsonExists(base))) return binary.store;
  const migrated = await withCacheLock(root, 'embeddings', () => convertLegacyJson(base, notes), { onBusy: () => 'busy' });
  if (migrated === 'migrated' || migrated === 'none') return (await readBinaryStore(base, providerKey, notes)).store;
  return readLegacyJson(base, providerKey, notes);
}

const readCache = async (root, base, providerKey, notes) => (await readCacheFile(root, base, providerKey, notes)).vectors;

const conversionNote = (count) => `embedding cache converted to half precision (${count} vectors)`;

// Converts a Float32 cache to half precision (`embeddings warm`); a no-op for
// any other store. Failures are notes: the old file stays valid.
export async function upgradeEmbeddingCache(provider, { root, notes = [] } = {}) {
  const base = cacheBase(root, provider);
  try {
    const count = await withCacheLock(root, 'embeddings', () => convertBinaryStore(base, provider.key), { onBusy: () => 0 });
    if (count > 0) notes.push(conversionNote(count));
  } catch (error) {
    notes.push(`embedding cache not converted (${error.code ?? error.message})`);
  }
}

// Merges `entries` (Map key -> vector) into the cache under the embeddings
// cache lock. Vectors another process cached since this one read are kept (the
// store is re-read under the lock, same provider key only), so concurrent
// warm-ups never drop each other's work. New vectors are appended; the vector
// file is not rewritten (embeddings-store.mjs). A busy or failed write is a note.
//
// `archive` (a Map of chunk id -> entry key) replaces the archive map; left
// out, the store's own map is kept. Vectors the old map held that the new one
// does not are dropped (`pruned` counts them, the return value reports it).
// Past MAX_CACHE_ENTRIES only `keep` and the archive vectors survive.
async function writeCache(root, base, providerKey, entries, notes, { keep = null, archive = null } = {}) {
  let pruned = 0;
  try {
    await mkdir(join(base, '..'), { recursive: true });
    const written = await withCacheLock(root, 'embeddings', async () => {
      const options = { keep, archive, maxEntries: MAX_CACHE_ENTRIES };
      const binaryExists = (await binaryStoreExists(base)) || !(await legacyJsonExists(base)) || (await convertLegacyJson(base, notes)) !== 'failed';
      if (binaryExists) {
        const result = await updateBinaryStore(base, providerKey, entries, options);
        pruned = result.pruned;
        if (result.converted > 0) notes.push(conversionNote(result.converted));
        if (result.dropped > 0) notes.push(`${result.dropped} vector(s) of a different dimension were not cached`);
      } else {
        pruned = await updateLegacyJson(base, providerKey, entries, options);
      }
      return true;
    }, { onBusy: () => false });
    if (!written) notes.push('embedding cache not written (another process holds the cache lock)');
  } catch (error) {
    notes.push(`embedding cache not written (${error.code ?? error.message})`);
  }
  return pruned;
}

// Vectors are held as Float32 rounded to half precision (the stored format)
// whether freshly computed or read back, so a run scores the same numbers
// before and after they are cached.
const toFloat32 = (vector) => Float32Array.from(vector, (value) => halfToFloat(floatToHalf(value)));

// How many new vectors a batched run holds before it appends them.
export const FLUSH_EVERY_VECTORS = 100;

// New vectors a run holds in memory and appends in a few batches instead of one
// write per call (auto-review embeds candidates one at a time). Reads through
// `embedWithCache` see the buffered vectors. `flush()` writes what is held; the
// run's owner must call it when done.
export function createVectorBuffer({ root, notes = [], flushEvery = FLUSH_EVERY_VECTORS }) {
  const pending = new Map();
  let held = 0;
  const buffer = {
    get: (provider, key) => pending.get(provider.name)?.entries.get(key),
    async add(provider, entries, used) {
      const slot = pending.get(provider.name) ?? { provider, entries: new Map(), used: new Set() };
      pending.set(provider.name, slot);
      for (const [key, vector] of entries) {
        if (!slot.entries.has(key)) held += 1;
        slot.entries.set(key, vector);
      }
      for (const key of used) slot.used.add(key);
      if (held >= flushEvery) await buffer.flush();
    },
    async flush() {
      const slots = [...pending.values()];
      pending.clear();
      held = 0;
      // A run only adds: pruning to a `keep` set belongs to `embeddings warm`,
      // which knows every vector search needs. Pruning here to the keys one
      // review run used dropped the whole search cache once a batched write
      // pushed the total past MAX_CACHE_ENTRIES.
      for (const { provider, entries } of slots) {
        await writeCache(root, cacheBase(root, provider), provider.key, entries, notes);
      }
    },
  };
  return buffer;
}

// One vector per document text (cache hits plus one provider call for the
// rest) and, unless `query` is null, a query vector, which is never cached.
// Providers without input types get the missing texts and the query in one
// call.
//
// `cacheOnly`: embed no documents. When any text has no cached vector the
// result has `missing` > 0, null in its place, and no query vector.
// `persist: false` computes missing vectors without writing the cache (dry runs).
// `lookupTexts` are looked up in the same read and never computed: `lookup` has
// the cached vector for each, or null (archive chunks at query time).
// `queryVector`: a promise (or value) of the query's vector, started earlier
// by the adapter's `prefetch` for this same provider; the query is then not
// embedded again. For a provider without `inputTypes` that also means the
// query is no longer batched with the missing document texts: those are
// embedded in their own call (none at all with a warm cache, the usual case).
// `cacheRead`: { promise, notes }, the cache read started by `prefetch`, used
// instead of reading the cache again; its notes are added to `notes`.
// `pruneToUsed`: when the cache is past MAX_CACHE_ENTRIES, keep only the
// vectors this call used (and archive vectors). Only a caller that passes
// every text the project needs (`embeddings warm`) may ask for it; any other
// call only adds, or one search would evict every vector it did not touch.
export async function embedWithCache(provider, texts, query, { root, notes = [], cacheOnly = false, deadline = null, persist = true, lookupTexts = [], buffer = null, pruneToUsed = false, queryVector: prefetchedQuery = undefined, cacheRead = null } = {}) {
  const base = cacheBase(root, provider);
  let cache;
  if (cacheRead) {
    cache = (await cacheRead.promise).vectors;
    notes.push(...cacheRead.notes);
  } else {
    cache = await readCache(root, base, provider.key, notes);
  }
  // Vectors computed in this call, then those a batched run holds, then the store.
  const fresh = new Map();
  const find = (key) => fresh.get(key) ?? buffer?.get(provider, key) ?? cache.get(key);
  const keys = texts.map((text) => cacheEntryKey(provider, text));
  const missing = [...new Set(keys.filter((key) => find(key) === undefined))];
  const textByKey = new Map(keys.map((key, index) => [key, texts[index]]));
  const lookupKeys = lookupTexts.map((text) => cacheEntryKey(provider, text));
  const lookedUp = () => lookupKeys.map((key) => find(key) ?? null);

  if (cacheOnly && missing.length > 0) {
    return { vectors: keys.map((key) => find(key) ?? null), lookup: lookedUp(), queryVector: null, computed: 0, missing: missing.length };
  }

  const missingTexts = missing.map((key) => textByKey.get(key));
  const used = new Set([...keys, ...lookupKeys]);
  // A batched run hands the vectors to its buffer; otherwise they are appended now.
  const save = async () => {
    if (buffer) await buffer.add(provider, fresh, used);
    else await writeCache(root, base, provider.key, fresh, notes, pruneToUsed ? { keep: used } : {});
  };
  let computed = [];
  let queryVector = null;
  let documentsDone = false;
  try {
    if (provider.inputTypes) {
      if (missingTexts.length > 0) computed = await provider.embed(missingTexts, { inputType: 'document', deadline });
      documentsDone = true;
      if (query !== null) queryVector = prefetchedQuery === undefined ? (await provider.embed([query], { inputType: 'query', deadline }))[0] : await prefetchedQuery;
    } else if (prefetchedQuery !== undefined && query !== null) {
      if (missingTexts.length > 0) computed = await provider.embed(missingTexts, { deadline });
      documentsDone = true;
      queryVector = await prefetchedQuery;
    } else if (missingTexts.length > 0 || query !== null) {
      computed = await provider.embed(query === null ? missingTexts : [...missingTexts, query], { deadline });
      if (query !== null) queryVector = computed.pop();
    }
  } catch (error) {
    // A provider that fails part way reports the vectors of the batches that
    // completed (embedInBatches). They are real work, so cache them and say how
    // many; the failure itself still propagates.
    // (Documents finished before the query call failed are all kept.)
    const completed = documentsDone ? computed : error?.partialVectors;
    const partial = Array.isArray(completed) ? completed.slice(0, missing.length) : [];
    if (partial.length > 0 && persist) {
      partial.forEach((vector, index) => fresh.set(missing[index], toFloat32(vector)));
      await save();
    }
    if (error && typeof error === 'object') error.keptVectors = persist ? partial.length : 0;
    throw error;
  }
  missing.forEach((key, index) => fresh.set(key, toFloat32(computed[index])));

  if (missing.length > 0 && persist) await save();
  return { vectors: keys.map((key) => find(key)), lookup: lookedUp(), queryVector, computed: missing.length, missing: 0 };
}

// The text embedded for an archive chunk: the same shape as a record's.
export const archiveEmbeddingText = recordEmbeddingText;

// Brings the archive part of the cache in line with the index: remembers which
// entry belongs to each chunk id and drops the vectors of chunks that left the
// index or whose text changed. `chunks` are the current chunks to keep (empty
// when archive embedding is off). Returns the number of vectors pruned. Does
// nothing, and writes nothing, when there is nothing to remember or forget.
export async function syncArchiveCache(provider, chunks, { root, notes = [] } = {}) {
  const base = cacheBase(root, provider);
  const current = await readCacheFile(root, base, provider.key, []);
  const archive = new Map(chunks.map((chunk) => [chunk.id, cacheEntryKey(provider, archiveEmbeddingText(chunk))]));
  const unchanged = archive.size === current.archive.size && [...archive].every(([id, key]) => current.archive.get(id) === key);
  if (unchanged) return 0;
  return writeCache(root, base, provider.key, new Map(), notes, { archive });
}

// A cache of a provider other than the current one is dead weight once nobody
// has used it for this long.
export const STALE_PROVIDER_CACHE_MS = 14 * 24 * 60 * 60 * 1000;
const CACHE_FILE_SUFFIXES = ['.idx.json', '.vec', '.json'];

// Deletes the cache files (binary and JSON) of providers other than `provider`
// that were last modified more than STALE_PROVIDER_CACHE_MS ago. Returns the
// removed provider names. The caller passes the provider only when it is known
// and usable: with no current provider nothing is deleted. A failure is a note,
// never thrown (the files are disposable).
export async function removeStaleProviderCaches(root, provider, { notes = [], now = Date.now() } = {}) {
  const dir = join(memoryPaths(root).cache, 'embeddings');
  const removed = [];
  try {
    await withCacheLock(root, 'embeddings', async () => {
      const groups = new Map();
      for (const file of await readdir(dir)) {
        const suffix = CACHE_FILE_SUFFIXES.find((candidate) => file.endsWith(candidate));
        if (!suffix || file === AUTO_RESOLUTION_FILENAME) continue;
        const name = file.slice(0, -suffix.length);
        if (name === provider.name) continue;
        const { mtimeMs } = await stat(join(dir, file));
        const group = groups.get(name) ?? { files: [], newest: 0 };
        group.files.push(file);
        group.newest = Math.max(group.newest, mtimeMs);
        groups.set(name, group);
      }
      for (const [name, group] of groups) {
        if (now - group.newest <= STALE_PROVIDER_CACHE_MS) continue;
        for (const file of group.files) await rm(join(dir, file), { force: true });
        removed.push(name);
      }
    }, { onBusy: () => undefined });
  } catch (error) {
    if (error.code !== 'ENOENT') notes.push(`stale embedding caches not removed (${error.code ?? error.message})`);
  }
  return removed;
}

// Embeds texts that are not worth caching (doc passages, guard actions).
export async function embedUncached(provider, texts, { inputType = 'query', deadline = null } = {}) {
  if (texts.length === 0) return [];
  return provider.inputTypes ? provider.embed(texts, { inputType, deadline }) : provider.embed(texts, { deadline });
}

// Runs `task(provider)`; when it throws and the provider has a fallback
// (`auto`), runs it again with the local provider and notes why.
//
// The result's `fellBack` is the one-line account of a fallback
// ("<provider> failed (<reason>); used <fallback>"), absent when the provider
// answered, so a caller can show it. Warm-ups do not use this: a warm that
// swapped providers would fill the cache with vectors the user did not choose.
export async function withFallback(provider, notes, task) {
  try {
    return { provider, value: await task(provider) };
  } catch (error) {
    if (!provider.fallback) throw error;
    const reason = String(error.message).split('\n')[0].slice(0, 160);
    notes.push(`${provider.name} failed (${reason}); fell back to the local provider`);
    return { provider: provider.fallback, value: await task(provider.fallback), fellBack: `${provider.name} failed (${reason}); used ${provider.fallback.name}` };
  }
}

export function createEmbeddingsAdapter(settings) {
  let provider = null;
  // What `prefetch` started for one query and one provider; `search` takes it
  // once. Null when nothing is pending.
  let prefetched = null;
  return {
    name: 'embeddings',
    kind: 'semantic',
    weight: settings.weight,
    // Reads record text only, so the session passes records without a copy.
    readOnly: true,
    // The retrieval session sends archive chunks here only when this is true.
    archive: settings.archive !== false,
    async available(context) {
      provider = await resolveEmbeddingProvider(settings, { root: context.root });
      return { ok: true, detail: provider.description };
    },
    // Starts the slow work for `query` (the query embedding request and the
    // vector store read) and resolves once both are started, not finished: the
    // session then yields one event-loop turn so the request is written before
    // the CPU-bound lexical ranking blocks the loop. Rejections are kept for
    // `search` to meet (and handle through withFallback) exactly as if it had
    // started the work itself; the no-op catch only stops them from being
    // reported as unhandled while they wait.
    async prefetch(query, context) {
      const active = provider;
      if (!active) return;
      const vector = (async () => {
        if (active.inputTypes) return (await active.embed([query], { inputType: 'query', deadline: null }))[0];
        return (await active.embed([query], { deadline: null }))[0];
      })();
      const cacheNotes = [];
      const cache = readCacheFile(context.root, cacheBase(context.root, active), active.key, cacheNotes);
      // `search` awaits these same promises and handles a rejection through
      // `withFallback` (the query) or the cache read path; this handler only
      // stops Node from reporting the rejection as unhandled while it waits.
      const leaveForSearch = (error) => error;
      vector.catch(leaveForSearch);
      cache.catch(leaveForSearch);
      prefetched = { query, provider: active, vector, cacheRead: { promise: cache, notes: cacheNotes } };
    },
    async search(query, candidates, { context }) {
      const notes = [];
      // Consumed once, and only by the provider it was started for: the
      // fallback provider embeds for itself.
      const early = prefetched?.query === query && prefetched.provider === provider ? prefetched : null;
      prefetched = null;
      const chunks = candidates.filter((record) => record.kind === 'archive');
      const records = chunks.length > 0 ? candidates.filter((record) => record.kind !== 'archive') : candidates;
      const texts = records.map(recordEmbeddingText);
      // `auto` keeps working offline: after a failure the local provider
      // answers for the rest of this session.
      const warnings = [];
      const run = await withFallback(provider, notes, (active) => embedWithCache(active, texts, query, {
        root: context.root,
        notes,
        ...(early && active === early.provider ? { queryVector: early.vector, cacheRead: early.cacheRead } : {}),
        lookupTexts: chunks.map(archiveEmbeddingText),
      }));
      provider = run.provider;
      // Shown in the search output, not only in --explain.
      if (run.fellBack) warnings.push(`embeddings: ${run.fellBack}`);
      const { vectors, lookup, queryVector, computed } = run.value;
      if (computed > 0) notes.push(`embedded ${computed} record text(s); cache updated`);

      const hits = [];
      const score = (record, vector) => {
        if (vector?.length !== queryVector.length) {
          notes.push(`cached vector for ${record.id} has a different dimension; ignored`);
          return;
        }
        const similarity = cosineSimilarity(queryVector, vector);
        if (similarity >= settings.min_score && similarity > 0) {
          hits.push({ id: record.id, score: Number(similarity.toFixed(6)), reason: `cosine ${similarity.toFixed(3)}` });
        }
      };
      records.forEach((record, index) => score(record, vectors[index]));
      // A chunk with no cached vector is absent, not an error: only a warm-up
      // embeds chunks.
      const unwarmed = chunks.filter((chunk, index) => lookup[index] === null).length;
      chunks.forEach((chunk, index) => {
        if (lookup[index] !== null) score(chunk, lookup[index]);
      });
      if (unwarmed > 0) notes.push(`${unwarmed} archive chunk(s) have no cached vector and are ranked lexically only; run ${cliName()} embeddings warm`);
      return { hits, notes, warnings };
    },
  };
}
