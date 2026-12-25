// Retrieval adapters and fusion.
//
// Order of operations for every search, boot, and tool lookup:
//   1. exact filters (status, type, currency, validity) chosen by the caller
//   2. lexical ranking (sqlite-fts adapter, always on)
//   3. optional semantic ranking (embeddings adapter)
//   4. optional code-reference ranking (code-graph adapter)
//   5. weighted reciprocal rank fusion
//   6. for answers about the project (search, boot task): a bounded pool of
//      limit x 5 is reordered by currency (currency-rank.mjs), then the limit
//   6a. optionally, before the currency step, a model's relevance judgement on
//      the top N of the pool (rerank.mjs), only when the caller asks for it
//      (`rerank: true`) and `retrieval.rerank.enabled` is set, and then only
//      when the results are unclear, not already answered by the cache, and
//      within the daily cap (rerank-guarded.mjs)
//
// The filter runs here, before any adapter sees a record, and adapters only
// receive the filtered candidates. A hit whose id is not a candidate (a
// superseded, rejected, out-of-scope, or unknown id) is dropped and counted,
// so an adapter can reorder the eligible set but can never add to it. Adapters
// return scores; ranks are computed here from those scores with record order
// as the tie-break, so an adapter's own ordering cannot break determinism.
//
// Adapter interface:
//   {
//     name: string,                  // unique, e.g. 'embeddings'
//     kind: 'lexical' | 'semantic' | 'graph',
//     weight: number,                // RRF weight; lexical is 1, optional adapters (0, 1]
//     archive?: boolean,             // true: also receives archive chunks (lexical always does)
//     readOnly?: boolean,            // true: built-in, proven not to change records (no copy)
//     available(context) -> Promise<{ ok: boolean, detail?: string, reason?: string }>,
//     prefetch?(query, context) -> Promise<void>,
//       optional: start slow remote or file work for this query and resolve
//       once it has been started, not finished (Phase 42.8). Called only for
//       an available adapter, before any adapter's `search` starts; a failure
//       is ignored there, because `search` meets the same problem and reports it.
//     search(query, candidates, { context, limit })
//       -> Promise<{ hits: [{ id, score, reason }], notes?: string[], warnings?: string[] }>
//   `notes` appear in --explain; `warnings` (an adapter that had to degrade,
//   such as embeddings falling back to the local provider) also appear in the
//   search output.
//   }
// `context` is { root, corpus }. `available` runs once per session; an adapter
// that is unavailable, throws, or times out is skipped for that session or
// call and reported, and the other adapters still answer.
import { compareRecords, sortMemoryRecords } from '../lexical.mjs';
import { LEXICAL_ADAPTER, OPTIONAL_ADAPTERS, defaultRetrievalConfig } from './config.mjs';
import { createCodeGraphAdapter } from './code-graph.mjs';
import { createEmbeddingsAdapter } from './embeddings.mjs';
import { createSqliteFtsAdapter } from './sqlite-fts.mjs';
import { guardedRerank } from './rerank-guarded.mjs';
import { rerankPositions } from './rerank.mjs';
import { diversifyWithReasons } from '../diversify.mjs';
import { applyCurrency, chainHeadsFirst, poolSize, poolWithHeads } from '../currency-rank.mjs';
import { queryIntent } from '../query-intent.mjs';

// Registry of optional adapter factories, keyed by the name used in config and
// on the command line.
export const OPTIONAL_ADAPTER_FACTORIES = Object.freeze({
  embeddings: createEmbeddingsAdapter,
  'code-graph': createCodeGraphAdapter,
});

export function assertAdapter(adapter) {
  const valid = adapter
    && typeof adapter.name === 'string' && adapter.name !== ''
    && typeof adapter.search === 'function'
    && typeof adapter.available === 'function'
    && typeof adapter.weight === 'number' && adapter.weight > 0 && adapter.weight <= 1;
  if (!valid) throw new TypeError(`invalid retrieval adapter: ${adapter?.name ?? '(unnamed)'}`);
  return adapter;
}

// The lexical adapter first, then enabled optional adapters in registry order.
export function createConfiguredAdapters(config = defaultRetrievalConfig()) {
  const adapters = [createSqliteFtsAdapter()];
  for (const name of OPTIONAL_ADAPTERS) {
    const settings = config.adapters[name];
    if (settings.enabled) adapters.push(OPTIONAL_ADAPTER_FACTORIES[name](settings));
  }
  return adapters;
}

function errorText(error) {
  return String(error?.message ?? error).split('\n')[0];
}

// Keeps hits for candidate ids with finite positive scores, first occurrence
// only, ordered by score and then record order.
export function sanitizeHits(hits, candidateIndex) {
  const seen = new Set();
  const kept = [];
  let ignored = 0;
  for (const hit of Array.isArray(hits) ? hits : []) {
    const valid = hit && typeof hit.id === 'string' && candidateIndex.has(hit.id)
      && Number.isFinite(hit.score) && hit.score > 0 && !seen.has(hit.id);
    if (!valid) {
      ignored += 1;
      continue;
    }
    seen.add(hit.id);
    kept.push({ id: hit.id, score: hit.score, reason: typeof hit.reason === 'string' ? hit.reason.slice(0, 200) : '' });
  }
  kept.sort((left, right) => (right.score - left.score) || (candidateIndex.get(left.id) - candidateIndex.get(right.id)));
  return { hits: kept.map((hit, index) => ({ ...hit, rank: index + 1 })), ignored };
}

function round(value) {
  return Number(value.toFixed(6));
}

// Weighted reciprocal rank fusion over sanitized adapter results.
export function fuseRankings(runs, candidates, { rrfK }) {
  const byId = new Map(candidates.map((record) => [record.id, { record, fused: 0, contributions: [] }]));
  for (const run of runs) {
    for (const hit of run.hits) {
      const entry = byId.get(hit.id);
      entry.fused += run.weight / (rrfK + hit.rank);
      entry.contributions.push({ adapter: run.name, rank: hit.rank, score: hit.score, reason: hit.reason });
    }
  }
  return [...byId.values()]
    .filter((entry) => entry.contributions.length > 0)
    .sort((left, right) => (right.fused - left.fused) || compareRecords(left.record, right.record));
}

// A retrieval session holds adapters for one operation, so availability checks
// (the document store, git ls-files) run once even when tool lookup ranks three
// groups. `adapters` overrides the configured set (used by tests and embedders).
export function createRetrievalSession({
  root,
  corpus = [],
  config = defaultRetrievalConfig(),
  adapters = null,
  rerankRuntime = {},
} = {}) {
  const active = (adapters ?? createConfiguredAdapters(config)).map(assertAdapter);
  const names = active.map((adapter) => adapter.name);
  if (new Set(names).size !== names.length) throw new TypeError(`duplicate retrieval adapter names: ${names.join(', ')}`);

  const context = { root, corpus };
  const availability = new Map();
  const disabled = adapters ? [] : OPTIONAL_ADAPTERS.filter((name) => !config.adapters[name].enabled);

  async function ensureAvailable(adapter) {
    if (!availability.has(adapter.name)) {
      availability.set(adapter.name, (async () => {
        try {
          const result = await adapter.available(context);
          return result?.ok ? { ok: true, detail: result.detail ?? '' } : { ok: false, reason: result?.reason ?? 'unavailable' };
        } catch (error) {
          return { ok: false, reason: errorText(error) };
        }
      })());
    }
    return availability.get(adapter.name);
  }

  async function runAdapter(adapter, query, candidates, candidateIndex, limit) {
    const state = await ensureAvailable(adapter);
    const report = { name: adapter.name, kind: adapter.kind ?? 'custom', weight: adapter.weight, hits: 0, ignored: 0, notes: [] };
    if (!state.ok) return { report: { ...report, status: 'unavailable', detail: state.reason }, hits: [] };
    try {
      // Each adapter gets its own copy, so it cannot change a record's status
      // or links for the fusion step or for other adapters. A built-in adapter
      // marked `readOnly` (lexical, embeddings) reads the records as they are:
      // copying every candidate for it cost 30-60 ms a search on the pilot, and
      // memory-phase42-search-speed.test.mjs runs each one on frozen records to
      // prove it changes nothing (Phase 42.6). Archive chunks go
      // to the lexical adapter and to an adapter that declares `archive: true`
      // (embeddings, from cached vectors only): without a semantic vote a
      // chunk that is lexical #1 loses under rank fusion to any record that
      // appears in both lists. Graph-matching every chunk of every report
      // would cost far more than the ranking is worth.
      const eligible = adapter.kind === 'lexical' || adapter.archive === true ? candidates : candidates.filter((record) => record.kind !== 'archive');
      const output = await adapter.search(query, adapter.readOnly === true ? eligible : structuredClone(eligible), { context, limit });
      const { hits, ignored } = sanitizeHits(output?.hits, candidateIndex);
      const notes = (Array.isArray(output?.notes) ? output.notes : []).filter((note) => typeof note === 'string').map((note) => note.slice(0, 300));
      const warnings = (Array.isArray(output?.warnings) ? output.warnings : []).filter((warning) => typeof warning === 'string').map((warning) => warning.slice(0, 300));
      return { report: { ...report, status: 'used', detail: state.detail, hits: hits.length, ignored, notes, ...(warnings.length > 0 ? { warnings } : {}) }, hits };
    } catch (error) {
      return { report: { ...report, status: 'failed', detail: errorText(error) }, hits: [] };
    }
  }

  // The rerank step (rerank-guarded.mjs) on the pool's chain heads: when the
  // results are unclear and the cache and the daily cap allow it, one model call
  // on the top `top_n`, then `fused + weight / (rrf_k + position)` for those
  // entries. Returns the pool in its new order and the explain report. Any
  // failure returns the pool as it came, with a `warning` for the caller.
  async function rerankPool(query, pool, settings, runs, { keepSuperseded }) {
    const base = { provider: settings.provider, top_n: settings.top_n, weight: settings.weight, when: settings.when };
    const top = chainHeadsFirst(pool, { keepSuperseded }).slice(0, settings.top_n);
    if (top.length < 2) return { pool, report: { ...base, status: 'skipped', detail: 'fewer than 2 candidates' } };
    const result = await guardedRerank(settings, query, top, runs, { root, ...rerankRuntime });
    const extra = { ...(result.why ? { why: result.why } : {}), ...(result.note ? { note: result.note } : {}), ...(result.notes?.length > 0 ? { notes: result.notes } : {}) };
    if (!result.ok) {
      if (result.status === 'off') return { pool, report: { ...base, status: 'off', detail: result.detail, ...extra } };
      const verb = result.status;
      return {
        pool,
        report: {
          ...base,
          status: verb,
          model: result.model ?? settings.model,
          ...(result.latency_ms === undefined ? {} : { latency_ms: result.latency_ms }),
          detail: result.detail,
          ...extra,
          ...(result.warning ? { warning: result.warning } : {}),
          ...(result.warning || result.note ? {} : { warning: `rerank: ${settings.provider} ${verb} (${result.detail}); results not reranked` }),
        },
      };
    }
    const positions = rerankPositions(result.order, top.length);
    const boosted = new Map(top.map((entry, index) => {
      const boost = settings.weight / (config.rrf_k + positions[index]);
      return [entry.record.id, { ...entry, fused: entry.fused + boost, rerank: { position: positions[index], boost: round(boost) } }];
    }));
    const reordered = pool
      .map((entry, index) => ({ entry: boosted.get(entry.record.id) ?? entry, index }))
      .sort((left, right) => (right.entry.fused - left.entry.fused) || (left.index - right.index))
      .map((item) => item.entry);
    return {
      pool: reordered,
      report: { ...base, status: 'used', model: result.model, ...(result.cached ? { cached: true } : { latency_ms: result.latency_ms }), candidates: top.length, ...extra },
    };
  }

  // Filters, ranks, and fuses. `filter` is the exact eligibility predicate;
  // it is applied before any adapter runs.
  //
  // With `currency`, the answer is ordered by what is true now before the
  // limit: fuse, keep a pool of limit x 5, apply the query intent's score
  // multipliers and chain order, let `refine` (a pure reorder of records, such
  // as preferCurrentAnswers) have the last word, then cut. `keepSuperseded`
  // is for --historical: both versions stay, the head first.
  //
  // `rerank: true` lets the configured rerank (retrieval.rerank) run on the
  // pool before the currency step. It is false unless a caller (search, boot
  // with a task) asks, so no other path can reach a model.
  async function rank(query, records, { filter = () => true, limit = 10, currency = false, keepSuperseded = false, refine = null, rerank = false } = {}) {
    const candidates = sortMemoryRecords(records.filter(filter));
    const candidateIndex = new Map(candidates.map((record, index) => [record.id, index]));

    // Adapters run concurrently, the optional ones started first: lexical
    // scoring is synchronous CPU work, so starting it last lets an adapter that
    // waits on a model or a file (embeddings) overlap with it. Reports and runs
    // keep the configured order, so fusion is the same as running them in turn
    // (Phase 42.6).
    //
    // Before the searches start, adapters with a `prefetch` start their slow
    // work (the query embedding request, the vector file read). Prefetch
    // resolves on "started", and one setImmediate turn then lets the event loop
    // write the request: without it a `fetch` made just before a synchronous
    // block is not sent until the block ends (measured: 295 ms against 251 ms
    // for a 250 ms block).
    // The wait is bounded (PREFETCH_WAIT_MS): a slow provider check (an
    // unreachable local server) must not hold back lexical scoring. An adapter
    // whose prefetch is still pending starts its own search only once that
    // prefetch settles; the others start at once.
    // A prefetch failure does not stop the ranking: the adapter's `search`
    // meets the same problem and reports it as it does without a prefetch.
    // The failure itself is kept as a note on that adapter's report.
    const prefetchFailures = new Map();
    const prefetching = new Map(active.filter((adapter) => typeof adapter.prefetch === 'function').map((adapter) => [adapter, (async () => {
      try {
        if ((await ensureAvailable(adapter)).ok) await adapter.prefetch(query, context);
      } catch (error) {
        prefetchFailures.set(adapter, `prefetch failed: ${errorText(error)}`.slice(0, 300));
      }
    })()]));
    if (prefetching.size > 0) {
      let timer;
      await Promise.race([Promise.all(prefetching.values()), new Promise((resolveWait) => { timer = setTimeout(resolveWait, PREFETCH_WAIT_MS); })]);
      clearTimeout(timer);
      await new Promise((resolveTurn) => setImmediate(resolveTurn));
    }
    const started = new Map();
    const startOrder = active.length > 1 ? [...active.slice(1), active[0]] : active;
    for (const adapter of startOrder) {
      const pending = prefetching.get(adapter);
      started.set(adapter, pending ? pending.then(() => runAdapter(adapter, query, candidates, candidateIndex, limit)) : runAdapter(adapter, query, candidates, candidateIndex, limit));
    }
    const runs = [];
    const reports = [];
    for (const adapter of active) {
      const { report, hits } = await started.get(adapter);
      if (prefetchFailures.has(adapter)) report.notes = [...(report.notes ?? []), prefetchFailures.get(adapter)];
      reports.push(report);
      if (hits.length > 0) runs.push({ name: adapter.name, weight: adapter.weight, hits });
    }

    const fusedAll = fuseRankings(runs, candidates, { rrfK: config.rrf_k });
    let intent = null;
    let ordered;
    let rerankReport = null;
    let diversityDemoted = [];
    if (currency) {
      intent = queryIntent(query);
      const byId = new Map(fusedAll.map((entry) => [entry.record.id, entry]));
      const rerankSettings = { ...defaultRetrievalConfig().rerank, ...config.rerank };
      const targetPool = rerankSettings.enabled && rerank ? Math.min(200, Math.max(poolSize(limit), rerankSettings.top_n)) : poolSize(limit);
      let pool = poolWithHeads(fusedAll.slice(0, targetPool), byId);
      if (rerankSettings.enabled && !rerank) {
        rerankReport = { status: 'off', provider: rerankSettings.provider, detail: 'turned off for this call' };
      } else if (rerankSettings.enabled) {
        ({ pool, report: rerankReport } = await rerankPool(query, pool, rerankSettings, runs, { keepSuperseded }));
      }
      ordered = chainHeadsFirst(applyCurrency(pool, intent, { ...defaultRetrievalConfig().currency, ...config.currency }, { query }), { keepSuperseded });
      if (refine) {
        const entries = new Map(ordered.map((entry) => [entry.record.id, entry]));
        ordered = refine(ordered.map((entry) => entry.record), intent).map((record) => entries.get(record.id));
      }
      // Last step before the limit: a second statement of one cited passage,
      // or a third chunk of one doc, steps below the cut (diversify.mjs).
      const settings = { ...defaultRetrievalConfig().diversity, ...config.diversity };
      ({ order: ordered, demoted: diversityDemoted } = diversifyWithReasons(ordered, { limit, perSource: settings.per_source, sameLines: settings.same_lines, recordOf: (entry) => entry.record }));
    } else {
      ordered = fusedAll;
    }
    const fused = ordered.slice(0, limit);
    return {
      records: fused.map((entry) => entry.record),
      explain: {
        rrf_k: config.rrf_k,
        candidates: candidates.length,
        ...(currency ? { intent, pool: ordered.length } : {}),
        ...(rerankReport ? { rerank: rerankReport } : {}),
        ...(diversityDemoted.length > 0 ? { diversity: diversityDemoted.map((item) => ({ id: item.entry.record.id, reason: item.reason })) } : {}),
        adapters: [...reports, ...disabled.map((name) => ({ name, status: 'disabled' }))],
        results: fused.map((entry) => ({
          id: entry.record.id,
          fused: round(entry.fused),
          ...(entry.rerank ? { rerank: entry.rerank } : {}),
          ...(entry.currency ? { base: round(entry.base), multiplier: entry.currency.multiplier, applied: entry.currency.applied.map((item) => item.name), reasons: entry.currency.reasons } : {}),
          contributions: entry.contributions,
        })),
      },
    };
  }

  return { rank, adapters: names };
}

// Longest rank() waits for adapter prefetches before lexical scoring starts:
// long enough for a normal provider check (~28 ms) so the query request is
// already in flight before the synchronous lexical block, short enough that a
// slow probe no longer gates it.
const PREFETCH_WAIT_MS = 50;
const DIVERSITY_LINES = 20;

function describeAdapter(report) {
  if (report.status === 'disabled') return `- ${report.name}: disabled`;
  const counts = report.status === 'used' ? `, ${report.hits} hit(s)${report.ignored > 0 ? `, ${report.ignored} ignored` : ''}` : '';
  const lines = [`- ${report.name} (${report.kind}, weight ${report.weight}): ${report.status}${report.detail ? `, ${report.detail}` : ''}${counts}`];
  for (const note of report.notes ?? []) lines.push(`  - note: ${note}`);
  for (const warning of report.warnings ?? []) lines.push(`  - warning: ${warning}`);
  return lines.join('\n');
}

function describeRerank(report) {
  const label = `${report.provider}${report.model ? ` (${report.model})` : ''}`;
  let line;
  if (report.status === 'used') {
    const timing = report.cached ? report.note : `${report.latency_ms} ms`;
    line = `Rerank: ${label}, ${timing}, ${report.candidates} candidate(s) of top ${report.top_n}, weight ${report.weight}.`;
  } else if (report.status === 'off') {
    line = `Rerank: ${report.provider} is enabled in policy but ${report.detail}.`;
  } else if (report.note) {
    line = `Rerank: ${label}: ${report.note}.`;
  } else {
    line = `Rerank: ${label} ${report.status}${report.detail ? `, ${report.detail}` : ''}${report.latency_ms === undefined ? '' : ` after ${report.latency_ms} ms`}.`;
  }
  const extra = [...(report.why && !(report.note ?? '').includes(report.why) ? [`Why: ${report.why}.`] : []), ...(report.notes ?? []).map((note) => `Note: ${note}.`)];
  return [line, ...extra].join(' ');
}

function describeResult(result) {
  const parts = result.contributions.map((item) => `${item.adapter} #${item.rank} (${item.reason || item.score})`);
  const currency = result.multiplier === undefined || result.multiplier === 1
    ? ''
    : `; x${result.multiplier} for ${result.applied.join(' and ')}${(result.reasons ?? []).length > 0 ? ` [${result.reasons.join('; ')}]` : ''} (from ${result.base})`;
  const rerank = result.rerank ? `; rerank #${result.rerank.position} (+${result.rerank.boost})` : '';
  return `- ${result.id}: fused ${result.fused}${currency}${rerank}; ${parts.join(', ')}`;
}

// Text for --explain / explain: which adapters ran and why each result ranks
// where it does. `sections` maps a heading to one rank() explain object.
export function renderRetrievalExplain(sections) {
  const lines = ['## Retrieval', ''];
  for (const [heading, explain] of Object.entries(sections)) {
    if (!explain) continue;
    lines.push(`### ${heading}`, '', `Eligible records after filters: ${explain.candidates}. Fusion: reciprocal rank, k=${explain.rrf_k}.`, '');
    if (explain.intent) lines.push(`Query intent: ${explain.intent}. Currency multipliers apply ${{ present: 'in full', neutral: 'at half strength', past: 'not at all' }[explain.intent]} to a pool of ${explain.pool}.`, '');
    if (explain.rerank) lines.push(describeRerank(explain.rerank), '');
    lines.push(...explain.adapters.map(describeAdapter), '');
    if (explain.diversity) lines.push(...explain.diversity.slice(0, DIVERSITY_LINES).map((item) => `- ${item.id}: demoted by diversity: ${item.reason}`), ...(explain.diversity.length > DIVERSITY_LINES ? [`- ... and ${explain.diversity.length - DIVERSITY_LINES} more demoted by diversity`] : []), '');
    if (explain.results.length > 0) lines.push(...explain.results.map(describeResult), '');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

export { LEXICAL_ADAPTER, OPTIONAL_ADAPTERS };
