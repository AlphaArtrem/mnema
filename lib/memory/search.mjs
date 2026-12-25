// Record eligibility filters and search entry points. Synchronous in-memory
// search (searchMemoryRecords, findToolRecords) serves projections and other
// pure callers. The async entry points go through retrieval fusion
// (retrieval-adapters/index.mjs), which applies these same filters before any
// adapter ranks a record; with only the default lexical adapter, fusion
// returns exactly the in-memory ranking.
import { prepareCorpus, rankLexical, sortMemoryRecords } from './lexical.mjs';
import { isLegacyScriptPlaceholder } from './auto-review-config.mjs';
import { isRetiredTool } from './schema.mjs';
import { createRetrievalSession } from './retrieval-adapters/index.mjs';
import { defaultRetrievalConfig } from './retrieval-adapters/config.mjs';

export { sortMemoryRecords };

export function hasNoSupersession(record) {
  return !Array.isArray(record.superseded_by) || record.superseded_by.length === 0;
}

export function isStillValid(record) {
  return record.valid_until === null || record.valid_until === undefined;
}

// Cached per record list (checked by length, like `prepared` below): auto-review
// asks once per candidate over the same ledger list, and sorting thousands of
// records each time was a large share of a review run. Callers must not
// mutate the returned array.
const acceptedLists = new WeakMap();

export function currentAcceptedRecords(records) {
  const cached = acceptedLists.get(records);
  if (cached && cached.length === records.length) return cached.result;
  const result = computeCurrentAccepted(records);
  acceptedLists.set(records, { length: records.length, result });
  return result;
}

function computeCurrentAccepted(records) {
  return sortMemoryRecords(records)
    .filter((record) => record.status === 'accepted')
    .filter(hasNoSupersession)
    .filter(isStillValid);
}

export function projectionEligibleRecords(records, { includeCandidates = false, includeRetired = false } = {}) {
  const statuses = new Set(['accepted']);
  if (includeCandidates) statuses.add('candidate');
  if (includeRetired) statuses.add('retired');

  return sortMemoryRecords(records)
    .filter((record) => statuses.has(record.status))
    .filter(hasNoSupersession)
    .filter(isStillValid);
}

// Search eligibility: accepted and retired records, plus candidates on request.
// Superseded and expired records only with `includeHistorical`. Rejected
// records never. Archive chunks (archive-index.mjs) are human-doc results, not
// claims, and join the pool whenever the caller passes them in
// (`includeArchive`).
export function searchFilter({ includeCandidates = false, includeHistorical = false, includeArchive = false } = {}) {
  const statuses = new Set(['accepted', 'retired']);
  if (includeCandidates) statuses.add('candidate');
  if (includeHistorical) statuses.add('superseded');
  if (includeArchive) statuses.add('archive');
  return (record) => statuses.has(record.status)
    && (includeHistorical || (hasNoSupersession(record) && isStillValid(record)));
}

// A retired tool's record can itself be accepted; for lookup it is retired either way.
export function toolStatus(record) {
  return record.status === 'accepted' && record.type === 'script' && isRetiredTool(record) ? 'retired' : record.status;
}

// Tool lookup eligibility for one group: current script records in `statuses`.
export function toolFilter(statuses) {
  return (record) => record.type === 'script'
    && statuses.has(toolStatus(record))
    && hasNoSupersession(record)
    && isStillValid(record);
}

// Tool lookup preference. Relevance alone put a test harness first for
// "qualify a source wallet" and a placeholder inventory record first for
// "retire a wallet" (pilot defect D4), because a test file names the feature
// as often as the tool does and a placeholder statement carries no purpose to
// rank against. Preference is applied after ranking, so relevance still
// decides the order inside each class:
//
//   0  a real entry point that says what it does
//   1  a record whose statement is still the importer's placeholder
//   2  a test, spec, or fixture file
//
// A test never outranks a tool, and a placeholder never outranks a described
// one, whatever the lexical score.
const TEST_PATH = /(?:^|\/)(?:tests?|__tests__|__mocks__|spec|specs|fixtures?|testdata)\//i;
const TEST_FILE = /\.(?:test|spec)\.[^./]+$|(?:^|[/_-])(?:test|spec)_[^/]*$|_(?:test|spec)\.[^./]+$/i;

export function isTestScriptRecord(record) {
  const refs = (record.evidence ?? []).map((entry) => String(entry.ref ?? '').replace(/(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)$/, ''));
  const subject = String(record.subject ?? '');
  return [...refs, subject].some((value) => TEST_PATH.test(value) || TEST_FILE.test(value));
}

export function toolPreferenceClass(record) {
  if (isTestScriptRecord(record)) return 2;
  if (isLegacyScriptPlaceholder(record)) return 1;
  return 0;
}

// Stable re-order by preference class. `ranked` is already in relevance order.
export function preferRealTools(ranked) {
  return ranked
    .map((record, index) => ({ record, index, rank: toolPreferenceClass(record) }))
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map((item) => item.record);
}

// Tool lookup ranks this many times the requested limit before applying the
// preference order, so a described entry point below the cut can still reach
// the result.
export const TOOL_RANK_FACTOR = 4;
export const TOOL_RANK_MAX = 50;

export function toolRankLimit(limit) {
  return Math.min(TOOL_RANK_MAX, Math.max(limit, limit * TOOL_RANK_FACTOR));
}

export const TOOL_GROUPS = Object.freeze({
  current: new Set(['accepted']),
  candidates: new Set(['candidate']),
  retiredWarnings: new Set(['retired']),
});

// The filtered records and their prepared corpus, per record list and filter.
// Auto-review asks for related records once per candidate over the same
// ledger list (it builds a new list only when it accepts one), and preparing
// the corpus each time made a large review run for many minutes. The cached
// entry is checked against the list's length, so a list grown in place is
// prepared again; a list no longer referenced is collected with its entry.
const preparedLists = new WeakMap();

function prepared(records, filterKey, filter) {
  let byFilter = preparedLists.get(records);
  if (!byFilter) {
    byFilter = new Map();
    preparedLists.set(records, byFilter);
  }
  const cached = byFilter.get(filterKey);
  if (cached && cached.length === records.length) return cached;
  const filtered = records.filter(filter);
  const entry = { length: records.length, filtered, corpus: prepareCorpus(filtered) };
  byFilter.set(filterKey, entry);
  return entry;
}

function lexicalTop(records, query, filter, limit, filterKey, maxTerms = 0) {
  const { filtered, corpus } = prepared(records, filterKey, filter);
  return rankLexical(filtered, query, corpus, { maxTerms, limit }).slice(0, limit).map((match) => match.record);
}

// `maxTerms` (see rankLexical) is for a query that is a whole statement.
export function searchMemoryRecords(records, query, {
  includeCandidates = false,
  includeHistorical = false,
  limit = 10,
  maxTerms = 0,
} = {}) {
  return lexicalTop(records, query, searchFilter({ includeCandidates, includeHistorical }), limit, `search:${includeCandidates}:${includeHistorical}`, maxTerms);
}

function toolTop(records, query, statuses, limit) {
  return preferRealTools(lexicalTop(records, query, toolFilter(statuses), toolRankLimit(limit), `tool:${[...statuses].sort().join(',')}`)).slice(0, limit);
}

export function findToolRecords(records, query, {
  includeCandidates = false,
  limit = 5,
} = {}) {
  return {
    current: toolTop(records, query, TOOL_GROUPS.current, limit),
    candidates: includeCandidates ? toolTop(records, query, TOOL_GROUPS.candidates, limit) : [],
    retiredWarnings: toolTop(records, query, TOOL_GROUPS.retiredWarnings, limit),
  };
}

// Fused search. Returns { records, explain }. `records` may carry archive
// chunks (status `archive`) beside the corpus; with `includeArchive` they are
// eligible and ranked below records of similar relevance (currency-rank.mjs).
// The answer is ordered by currency on a pool before the limit; `refine` is
// the caller's last reordering of that pool (preferCurrentAnswers).
export async function searchRecordsFused(session, records, query, {
  includeCandidates = false,
  includeHistorical = false,
  includeArchive = false,
  limit = 10,
  refine = null,
  rerank = false,
} = {}) {
  return session.rank(query, records, {
    filter: searchFilter({ includeCandidates, includeHistorical, includeArchive }),
    limit,
    currency: true,
    keepSuperseded: includeHistorical,
    refine,
    rerank,
  });
}

// Fused tool lookup. Returns { matches: { current, candidates, retiredWarnings }, explain }
// with one explain object per ranked group.
export async function findToolRecordsFused(session, records, query, {
  includeCandidates = false,
  limit = 5,
} = {}) {
  const matches = { current: [], candidates: [], retiredWarnings: [] };
  const explain = {};
  for (const [group, statuses] of Object.entries(TOOL_GROUPS)) {
    if (group === 'candidates' && !includeCandidates) continue;
    const ranked = await session.rank(query, records, { filter: toolFilter(statuses), limit: toolRankLimit(limit) });
    matches[group] = preferRealTools(ranked.records).slice(0, limit);
    explain[group] = ranked.explain;
  }
  return { matches, explain };
}

// Wrappers that turn `retrieval.lexical_index` on (lexical adapter with the FTS5 cross-check).
// Lexical only: embeddings (on by default) stay out so the ranking is comparable.
const indexedConfig = () => {
  const config = defaultRetrievalConfig();
  return { ...config, lexical_index: true, adapters: { ...config.adapters, embeddings: { ...config.adapters.embeddings, enabled: false } } };
};

export async function searchMemoryRecordsWithIndex(root, records, query, options = {}) {
  const session = createRetrievalSession({ root, corpus: records, config: indexedConfig() });
  return (await searchRecordsFused(session, records, query, options)).records;
}

export async function findToolRecordsWithIndex(root, records, query, options = {}) {
  const session = createRetrievalSession({ root, corpus: records, config: indexedConfig() });
  return (await findToolRecordsFused(session, records, query, options)).matches;
}
