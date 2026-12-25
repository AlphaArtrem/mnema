// Shared memory operations behind both the mnema CLI and the MCP server.
// Each function returns `{ ok: true, ... }` or `{ ok: false, diagnostics }` and
// never writes to stdout, so the CLI and MCP only differ in how they present
// results. Keep new logic here rather than in either entry point.
import { readLedger } from './latest-wins.mjs';
import { writeStageOrHandoff } from './stage-handoff.mjs';
import { mkdir, readFile, stat, unlink } from 'node:fs/promises';
import { atomicWriteFile } from './atomic-file.mjs';
import { join, relative } from 'node:path';
import {
  appendInboxRecords,
  foldSupersession,
  isActiveStatementRecord,
  memoryPaths,
  readArchivedIds,
  readColdArchiveRecords,
  readMemoryCorpus,
  readMemoryInbox,
  readMemoryLedger,
  scrubNewRecords,
  statementSignature,
} from './store.mjs';
import { appendText, parseJsonl, replaceJsonlLines } from './jsonl.mjs';
import { commitJournaled } from './journal.mjs';
import { withMemoryLock } from './write-layer.mjs';
import { validateMemoryRecord, validateMemoryRecords } from './validate.mjs';
import { heuristicRedactionNote, scrubHeuristicSecrets } from './redaction.mjs';
import { withoutReadTimeLabels } from './schema.mjs';
import { openSnapshot } from './validated-snapshot.mjs';
import { withRecordsSnapshot } from './records-snapshot.mjs';
import { isAsOfDate } from './era.mjs';
import { checkCitedEvidence, createGitRunner, storedVerification } from './evidence-verify.mjs';
import { createReanchorContext, reanchorEvidence } from './reanchor.mjs';
import {
  bootEligibleRecords,
  BOOT_TASK_LIMIT,
  MEMORY_DATA_NOTICE,
  annotateDisputes,
  disputedRecords,
  annotatePendingCorrections,
  buildBootContext,
  explainBootSelection,
  findStaleProjections,
  pendingCorrections,
  preferCurrentAnswers,
  recordLine,
  renderBootExplain,
  writeMemoryProjections,
  renderReviewList,
  renderSearchMatches,
  renderSearchMatchesCompact,
  renderToolFindMatches,
  withBranchOnlyRecords,
} from './projections.mjs';
import {
  findToolRecordsFused,
  searchFilter,
  searchRecordsFused,
} from './search.mjs';
import {
  applyAdapterSelection,
  normalizeRetrievalConfig,
  parseAdapterSelection,
} from './retrieval-adapters/config.mjs';
import { describeToolMatches } from './script-purpose.mjs';
import { archiveSearchRecord, readArchiveIndex } from './archive-index.mjs';
import { createRetrievalSession, renderRetrievalExplain } from './retrieval-adapters/index.mjs';
import {
  amendAcceptedRecord,
  currentHead,
  editCandidate,
  listReviewCandidates,
  mergeCandidates,
  reviewCandidate,
} from './review.mjs';
import { candidateRecord, isoNow, stableMemoryId } from './importers/common.mjs';
import { loadPolicy } from './policy.mjs';
import { readHookState, recordWorktreeShadowNotice } from './hook-state.mjs';
import { readGitProvenance } from './git-provenance.mjs';
import { cliName, storeDirPosix, withStoreEnv } from './layout.mjs';
import { isStore } from './memory-root.mjs';
import { createBranchMergeCache, unmergedBranches } from './evidence-verify.mjs';
import { normalizeReconcileConfig } from './reconcile-config.mjs';
import { COMMAND_PARSE_LIMIT, evaluateGuard, isDocImported, outcomeSeverity, renderGuardResult } from './guard.mjs';
import { loadGuardRecords } from './guard-index.mjs';
import { createAiReviewer } from './ai-reviewer.mjs';
import { normalizeAutoReviewConfig } from './auto-review-config.mjs';
import { openSemantic, semanticGuardFindings, suggestAnsweredQuestions, suggestParaphrasedClaims, warmSemanticCache } from './semantic.mjs';
import {
  SESSION_CLOSE_LIMITS,
  SESSION_LIST_FIELDS,
  countActive,
  evaluateStrict,
  findAnsweredOpenQuestions,
  planSessionClose,
  readSessionGitState,
  renderSessionClose,
} from './session-close.mjs';
import { loadProjectDocs } from './doc-files.mjs';
import { syncDocBlockContents } from './doc-blocks.mjs';
import { analyzeDocsDrift, prosePassages, renderDocsDrift } from './docs-drift.mjs';
import { normalizeMaintenanceConfig } from './maintenance-config.mjs';
import {
  REPORT_HTML_FILENAME,
  buildMemoryReport,
  evidenceFilePath,
  renderReportHtml,
  renderReportMarkdown,
  reportStatus,
} from './report.mjs';
import {
  COMPACTION_FILENAMES,
  planCompaction,
  renderCompactionJsonl,
  renderCompactionMarkdown,
} from './compaction.mjs';
import { importMemoryBundle, writeMemoryBundle } from './bundle.mjs';
import { rebuildMemoryIndex } from './indexer.mjs';
import { searchFederatedSources } from './federation.mjs';
import { annotateWithFreshness, foldFreshness, loadFreshnessEvents, summarizeFreshness } from './freshness-state.mjs';
import { normalizeFreshnessConfig } from './freshness-config.mjs';
import { checkFreshness } from './freshness.mjs';
import { normalizeContextConfig } from './context-config.mjs';
import { readDocCoverage } from './doc-coverage.mjs';
import { coverageNote, summarizeMemoryCoverage } from './human-docs.mjs';
import { normalizeDocImportConfig } from './doc-import-config.mjs';
import { compactApply } from './retention.mjs';
import { memoryGapNote } from './reconcile-state.mjs';

// Automatic review and the escalation digest live in auto-review.mjs and
// follow the same { ok, ..., text } contract; they are re-exported here so the
// CLI and MCP reach them through one module.
export { autoReviewPayload, reviewDigest, runAutoReview, runTriage } from './auto-review.mjs';
// Evidence freshness (freshness.mjs) follows the same contract.
export { checkFreshness, freshnessPayload, freshnessStatus, recheckFreshness } from './freshness.mjs';

export const DEFAULT_BOOT_BUDGET = 4000;
export const DEFAULT_SEARCH_LIMIT = 10;
export const DEFAULT_TOOL_LIMIT = 5;
export const REVIEW_ACTIONS = Object.freeze(['list', 'accept', 'reject', 'supersede', 'merge', 'edit', 'amend']);

// Bounds for agent-authored candidates. The schema validator still checks
// enums, tags, quote length, and redaction after these.
// `command` is parsed in full up to 1 MiB (the hook input cap), so a
// dangerous step deep inside a long agent-written script is still seen. A
// longer command is still accepted: the guard checks policy over its raw
// text and asks for a human (guard.mjs commandAnalysis), never allows it
// unchecked. The MCP tool schema keeps this as its explicit maximum.
export const GUARD_LIMITS = Object.freeze({
  command: COMMAND_PARSE_LIMIT,
  item: 500,
  paths: 100,
  scripts: 50,
  tags: 20,
  preconditions: 10,
});

export const RECORD_LIMITS = Object.freeze({
  subject: 200,
  statement: 2000,
  evidence: 20,
  tags: 20,
  supersedes: 20,
});

function diagnostic(code, path, message) {
  return { code, path, message };
}

function failure(diagnostics) {
  return { ok: false, diagnostics };
}

function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

// Records come back with the read-time freshness label: a current accepted
// record whose cited evidence changed after review carries `freshness`
// (freshness-state.mjs), which recordLine and the guard read. The label is
// never written back; code that writes the ledger reads it raw (store.mjs,
// review.mjs). An invalid freshness log is an error like an invalid ledger.
//
// A validated snapshot (validated-snapshot.mjs) lets an unchanged store skip
// validation, the redaction scan, and the dispute search; a failure removes it.
// A records snapshot (records-snapshot.mjs) returns the final annotated records
// of an unchanged store without reading the JSONL at all.
export function loadValidatedLedger(root, { env = process.env } = {}) {
  return withStoreEnv(env, () => withRecordsSnapshot(root, 'ledger', () => loadLedgerFresh(root, env)));
}

async function loadLedgerFresh(root, env = process.env) {
  const snapshot = await openSnapshot(root);
  const ledger = await readMemoryLedger(root, { env });
  if (ledger.diagnostics.length > 0) return failedLoad(snapshot, failure(ledger.diagnostics));

  if (!await snapshot.trusts('ledger_valid')) {
    const archivedIds = await readArchivedIds(root, { env });
    const diagnostics = validateMemoryRecords(ledger.records, { archivedIds });
    if (diagnostics.length > 0) return failedLoad(snapshot, failure(diagnostics));
    snapshot.remember('ledger_valid', true);
  }

  const fresh = await annotateWithFreshness(root, ledger.records, { trust: { snapshot, section: 'freshness_ledger' } });
  if (!fresh.ok) return failedLoad(snapshot, fresh);
  // The inbox is read for one thing only: an accepted record an unreviewed
  // candidate retires or contradicts carries a read-time `pending_correction`
  // label wherever it is shown (projections.mjs).
  const inbox = await readMemoryInbox(root, { env });
  if (inbox.diagnostics.length > 0) return fresh;
  const corrections = pendingCorrections([...fresh.records, ...inbox.records]);
  const annotated = annotatePendingCorrections(fresh.records, corrections);
  // Two accepted records that give the same quantity different values carry a
  // read-time `disputed` label, so an agent never silently trusts one of them
  // (projections.mjs, defect D3).
  return { ok: true, records: await annotateWithCachedDisputes(snapshot, 'disputes_ledger', annotated) };
}

// The corpus is ledger plus inbox. Inbox candidates may reference ledger records
// before review, so supersession backlinks are not required here.
export function loadValidatedCorpus(root, { recover = true, env = process.env } = {}) {
  // The records fingerprint omits the journal. Non-recovering callers must
  // check the journal alongside the ledger and inbox on every read.
  if (!recover) return withStoreEnv(env, () => loadCorpusFresh(root, false, env));
  return withStoreEnv(env, () => withRecordsSnapshot(root, 'corpus', () => loadCorpusFresh(root, recover, env)));
}

async function loadCorpusFresh(root, recover, env = process.env) {
  const snapshot = await openSnapshot(root);
  const corpus = await readMemoryCorpus(root, { recover, env });
  if (corpus.diagnostics.length > 0) return failedLoad(snapshot, failure(corpus.diagnostics));

  if (!await snapshot.trusts('corpus_valid')) {
    const archivedIds = await readArchivedIds(root, { env });
    const diagnostics = validateMemoryRecords(corpus.records, {
      requireSupersessionBacklinks: false,
      requireSupersededStatus: false,
      archivedIds,
    });
    if (diagnostics.length > 0) return failedLoad(snapshot, failure(diagnostics));
    snapshot.remember('corpus_valid', true);
  }

  const fresh = await annotateWithFreshness(root, corpus.records, { trust: { snapshot, section: 'freshness_corpus' } });
  if (!fresh.ok) return failedLoad(snapshot, fresh);
  return { ok: true, records: await annotateWithCachedDisputes(snapshot, 'disputes_corpus', annotatePendingCorrections(fresh.records)) };
}

// A load that failed removes the snapshot, so every process keeps reporting it.
async function failedLoad(snapshot, result) {
  await snapshot.discard();
  return result;
}

// Read-time `disputed` labels, from the snapshot when it vouches for the files
// (the cached form is the id -> { with, reason } map, as plain entries), else
// computed. Either way the load is clean here, so the snapshot is written.
async function annotateWithCachedDisputes(snapshot, section, records) {
  let disputes;
  if (await snapshot.trusts(section)) {
    disputes = new Map(snapshot.section(section));
  } else {
    disputes = disputedRecords(records);
    snapshot.remember(section, [...disputes.entries()]);
  }
  await snapshot.flush();
  return annotateDisputes(records, disputes);
}

// Current accepted records labeled possibly stale.
export function countPossiblyStale(records) {
  return records.filter((record) => record.freshness?.state === 'needs_recheck').length;
}

// ---------------------------------------------------------------------------
// Retrieval: boot, search, and tool lookup

// Effective retrieval config: the policy's `retrieval` section (defaults when
// absent), with an optional per-call adapter selection applied. An invalid
// policy is an error here as it is for guard; a missing one means defaults.
export async function loadRetrievalConfig(root, { adapters } = {}) {
  let names;
  if (adapters !== undefined && adapters !== null) {
    const selection = parseAdapterSelection(adapters);
    if (selection.diagnostics) return failure(selection.diagnostics);
    names = selection.names;
  }

  const policy = await loadPolicy(root);
  if (!policy.ok) return policy;
  // `aiPolicy` (auto_review.ai) is what the rerank's `ai` provider runs on.
  return { ok: true, config: applyAdapterSelection(normalizeRetrievalConfig(policy.policy.retrieval), names), aiPolicy: normalizeAutoReviewConfig(policy.policy.auto_review).ai };
}

// The change-log vocabularies a project uses (`reconcile.applied_words`,
// `reconcile.pending_words`; change-log.mjs). A policy that cannot be read
// falls back to the defaults: how a result is ordered must not depend on a
// policy problem the caller has already been told about elsewhere.
async function changeLogConfig(root) {
  const policy = await loadPolicy(root);
  return normalizeReconcileConfig(policy.ok ? policy.policy.reconcile : undefined);
}

// Archive chunks as search candidates, read once per operation. A damaged
// line is skipped and counted, never thrown (archive-index.mjs).
async function archiveCandidates(root) {
  const { chunks, diagnostics } = await readArchiveIndex(root);
  return { records: chunks.map(archiveSearchRecord), skipped: diagnostics.length };
}

function archiveSkipNote(skipped) {
  return skipped > 0 ? `${skipped} unreadable line(s) in the archive index were skipped; \`${cliName()} import docs\` rebuilds it.` : '';
}

// The explain text is appended only on request; `retrieval` is always returned
// so callers can decide what to show.
function withExplain(text, sections, explain) {
  return explain ? `${text}\n${renderRetrievalExplain(sections)}` : text;
}

// The last reordering of a ranked pool: pairs about one setting where the
// older era still leads change places. A question about a past time asked for
// the older fact, so it keeps the pool's order.
function currentFirst(changeLog) {
  return (pool, intent) => (intent === 'past' ? pool : preferCurrentAnswers(pool, changeLog));
}

// `rank_reasons` on each result when --explain asks for it: the query intent,
// each currency multiplier that moved the record, and why an era applied when
// it is not a stored date (`commit-era <day>`, `since-superseded by <id>
// (<date>)`), and the rerank position when the rerank ran. Never added otherwise, so the default result shape is unchanged.
function withRankReasons(records, explain) {
  const byId = new Map(explain.results.map((result) => [result.id, result]));
  const demoted = new Map((explain.diversity ?? []).map((item) => [item.id, item.reason]));
  return records.map((record) => {
    const result = byId.get(record.id);
    const applied = (result?.applied ?? []).map((name) => `${name} x${result.multiplier}`);
    return { ...record, rank_reasons: [`intent ${explain.intent}`, ...(result?.rerank ? [`rerank #${result.rerank.position}`] : []), ...(applied.length > 0 ? [`currency x${result.multiplier} (${result.applied.join(', ')})`, ...(result.reasons ?? [])] : []), ...(demoted.has(record.id) ? [`demoted by diversity: ${demoted.get(record.id)}`] : [])] };
  });
}

export async function bootMemory(root, {
  task = '',
  includeCandidates = false,
  budget,
  adapters,
  explain = false,
  rerank = true,
  rerankRuntime = {},
  includeCoverage = true,
  checkoutRoot = null,
  branchMergeCache = null,
  shadowedWorktreeStore = null,
  sessionId = null,
  env = process.env,
  now = new Date(),
} = {}) {
  return withStoreEnv(env, async () => {
    const ledger = await loadValidatedLedger(root, { env });
  if (!ledger.ok) return ledger;

  let matches = null;
  let retrieval = null;
  if (task) {
    const retrievalConfig = await loadRetrievalConfig(root, { adapters });
    if (!retrievalConfig.ok) return retrievalConfig;
    // Boot reads the ledger only, so it does not rebuild the corpus index.
    // A task is a question, so archive chunks (dated report text, never
    // reviewed) may answer it; a briefing without a task never lists them.
    const session = createRetrievalSession({ root, corpus: ledger.records, config: retrievalConfig.config, useIndex: false, rerankRuntime: { aiPolicy: retrievalConfig.aiPolicy, ...rerankRuntime } });
    const archive = await archiveCandidates(root);
    // A task is a question, so the same ordering search uses applies, on a
    // pool before the limit: trusted live state before dated history, the
    // applied change before the pending line, today's fact before the fact
    // about a dated day (currency-rank.mjs, projections.mjs
    // preferCurrentAnswers).
    const changeLog = await changeLogConfig(root);
    // What boot never shows leaves the pool first, so it takes no result's place.
    const eligible = bootEligibleRecords([...ledger.records, ...archive.records], { dropDisputed: false });
    const ranked = await session.rank(task, eligible, {
      filter: searchFilter({ includeCandidates: Boolean(includeCandidates), includeArchive: true }),
      limit: BOOT_TASK_LIMIT,
      currency: true,
      refine: currentFirst(changeLog),
      // Only a task is a question; `rerank: false` (--no-rerank) turns it off.
      rerank: rerank !== false,
    });
    matches = ranked.records;
    retrieval = ranked.explain;
  }

  const branchCache = branchMergeCache ?? createBranchMergeCache(checkoutRoot ?? root);
  const branchOnlyBranches = await unmergedBranches([...ledger.records, ...(matches ?? [])], branchCache);

  const boot = buildBootContext(ledger.records, {
    task,
    includeCandidates: Boolean(includeCandidates),
    budget: positiveInteger(budget, DEFAULT_BOOT_BUDGET),
    matches,
    branchOnlyBranches,
    now,
  });
  const coverage = includeCoverage ? await memoryCoverage(root) : null;
  const note = coverage ? coverageNote(coverage) : null;
  // A topic that matches a part of a document no accepted fact comes from:
  // memory says so rather than answering from an older record
  // (reconcile-state.mjs, recorded by `mnema reconcile`).
  const gap = await memoryGapNote(root, task);
  const shadowNotice = shadowedWorktreeStore && await isStore(root, env)
    ? await recordWorktreeShadowNotice(root, { shadowedWorktreeStore, sessionId, env, now })
    : null;
  const notes = [note, gap, shadowNotice, retrieval?.rerank?.warning].filter(Boolean).join('\n');
  const withNote = notes === '' ? boot.text : `${boot.text}\n${notes}\n`;
  // Without a task the briefing is chosen by the section rules, not by
  // retrieval, so --explain reports the section rules (projections.mjs,
  // explainBootSelection) rather than adapter ranks.
  const selection = explain && !task
    ? explainBootSelection(ledger.records, { budget: positiveInteger(budget, DEFAULT_BOOT_BUDGET), includeCandidates: Boolean(includeCandidates), now })
    : null;
  let text = retrieval ? withExplain(withNote, { 'Boot task': retrieval }, explain) : withNote;
  if (selection) text = `${text}\n${renderBootExplain(selection)}`;
  return {
    ok: true,
    task,
    notice: MEMORY_DATA_NOTICE,
    records: boot.records,
    possibly_stale: countPossiblyStale(ledger.records),
    coverage,
    retrieval,
    selection,
    checkout_root: checkoutRoot ?? root,
    ...(shadowNotice ? { shadow_notice: shadowNotice } : {}),
    text,
  };
  });
}

// How much of the project's human docs memory covers (human-docs.mjs), for
// the boot note that tells an agent when memory may be incomplete. An invalid
// policy falls back to the default doc globs.
export async function memoryCoverage(root) {
  const policy = await loadPolicy(root);
  const { human_docs: globs } = normalizeContextConfig(policy.ok ? policy.policy.context : undefined);
  const { classes, upkeep } = normalizeDocImportConfig(policy.ok ? policy.policy.doc_import : undefined);
  const inbox = await readMemoryInbox(root);
  const pendingDocFacts = inbox.records.filter((record) => record.status === 'candidate' && (record.tags ?? []).includes('doc-fact')).length;
  return summarizeMemoryCoverage(root, { globs, coverage: await readDocCoverage(root), pendingDocFacts, classes, upkeep });
}

// With `federated`, results from the shared store and the projects listed in
// `sharing.federated_projects` follow the project results as separately
// labeled sources (federation.mjs). Without it nothing outside this project is
// read, and the result has no `federated` field. `sharedStore` (CLI --store)
// overrides `sharing.store`; MCP never passes a path.
export async function searchMemory(root, query, {
  includeCandidates = false,
  historical = false,
  limit,
  useIndex = true,
  adapters,
  explain = false,
  federated = false,
  sharedStore,
  compact = false,
  includeArchive = true,
  rerank = true,
  rerankRuntime = {},
  checkoutRoot = root,
} = {}) {
  if (typeof query !== 'string' || query.trim() === '') {
    return failure([diagnostic('input.required', 'query', 'search requires a non-empty query')]);
  }

  const corpus = await loadValidatedCorpus(root);
  if (!corpus.ok) return corpus;

  const retrievalConfig = await loadRetrievalConfig(root, { adapters });
  if (!retrievalConfig.ok) return retrievalConfig;

  // The archive index is read once here, not by each adapter. The session's
  // corpus (what the FTS5 index is built from) stays the ledger and inbox.
  const archive = includeArchive ? await archiveCandidates(root) : { records: [], skipped: 0 };
  const corpusIds = new Set(corpus.records.map((record) => record.id));
  const coldRecords = historical
    ? (await readColdArchiveRecords(root)).filter((record) => record.status !== 'rejected' && !corpusIds.has(record.id))
    : [];
  const session = createRetrievalSession({ root, corpus: corpus.records, config: retrievalConfig.config, useIndex, rerankRuntime: { aiPolicy: retrievalConfig.aiPolicy, ...rerankRuntime } });
  // Where two records about one setting both make the pool, the one that is
  // about now is read first: the applied change before the pending line, the
  // current fact before the fact about a dated day, and the newer of two
  // disputed records. This runs on the pool, before the limit, so relevance
  // alone cannot decide which of two values an agent sees (defect D3, and
  // Phase 33's era and precedence rules). A question about a past time keeps
  // the pool's order: it asked for the older fact.
  const changeLog = await changeLogConfig(root);
  const ranked = await searchRecordsFused(session, [...corpus.records, ...archive.records, ...coldRecords], query, {
    includeCandidates: Boolean(includeCandidates),
    includeHistorical: Boolean(historical),
    includeArchive: archive.records.length > 0,
    limit: positiveInteger(limit, DEFAULT_SEARCH_LIMIT),
    refine: currentFirst(changeLog),
    // `retrieval.rerank` decides whether it runs; `rerank: false` (--no-rerank)
    // turns it off for this call.
    rerank: rerank !== false,
  });
  const found = explain ? withRankReasons(ranked.records, ranked.explain) : ranked.records;
  const records = withBranchOnlyRecords(found, await unmergedBranches(found, createBranchMergeCache(checkoutRoot)));
  const gap = await memoryGapNote(root, query, { compact });
  const matched = compact ? '' : renderSearchMatches(query, records);
  // An adapter that degraded (embeddings fell back to the local provider) says
  // so in the answer itself, not only under --explain.
  const warnings = ranked.explain.adapters.flatMap((adapter) => adapter.warnings ?? []);
  const notes = [gap, archiveSkipNote(archive.skipped), ...warnings, ranked.explain.rerank?.warning].filter(Boolean).join('\n');
  const body = compact ? renderSearchMatchesCompact(records, notes ? notes.split('\n') : []) : (notes ? `${matched}\n${notes}\n` : matched);
  const text = withExplain(body, { Search: ranked.explain }, explain);
  const result = { ok: true, query, notice: MEMORY_DATA_NOTICE, records, retrieval: ranked.explain, coverage_gap: gap, text };
  if (!federated) return result;

  const sources = await searchFederatedSources(root, query, { limit: positiveInteger(limit, DEFAULT_SEARCH_LIMIT), store: sharedStore });
  if (!sources.ok) return sources;
  return { ...result, federated: sources.sources, text: `${text}\n${sources.text}` };
}

const TOOL_GROUP_HEADINGS = Object.freeze({
  current: 'Current scripts',
  candidates: 'Candidate scripts',
  retiredWarnings: 'Retired scripts',
});

export async function findMemoryTools(root, query, {
  includeCandidates = false,
  limit,
  useIndex = true,
  adapters,
  explain = false,
} = {}) {
  if (typeof query !== 'string' || query.trim() === '') {
    return failure([diagnostic('input.required', 'query', 'tool lookup requires a non-empty query')]);
  }

  const corpus = await loadValidatedCorpus(root);
  if (!corpus.ok) return corpus;

  const retrievalConfig = await loadRetrievalConfig(root, { adapters });
  if (!retrievalConfig.ok) return retrievalConfig;

  const options = {
    includeCandidates: Boolean(includeCandidates),
    limit: positiveInteger(limit, DEFAULT_TOOL_LIMIT),
  };
  const session = createRetrievalSession({ root, corpus: corpus.records, config: retrievalConfig.config, useIndex });
  const ranked = await findToolRecordsFused(session, corpus.records, query, options);
  const groups = ranked.explain;
  // A record still carrying the importer's placeholder text is shown with the
  // purpose read from the script itself, so a lookup answers what the tool is
  // for even where the inventory has not been reviewed (script-purpose.mjs).
  const matches = await describeToolMatches(root, ranked.matches);
  const sections = Object.fromEntries(Object.entries(groups).map(([group, value]) => [TOOL_GROUP_HEADINGS[group], value]));

  return {
    ok: true,
    query,
    notice: MEMORY_DATA_NOTICE,
    matches,
    retrieval: groups,
    text: withExplain(renderToolFindMatches(query, matches, options), sections, explain),
  };
}

// Ids the in-session review offered to a session that left them for a human
// (in-session-review.mjs): agents may not review them.
async function leftForHuman(root) {
  const { in_session_offers: offers } = await readHookState(root);
  return new Set(Object.entries(offers).filter(([, offer]) => offer?.state === 'left').map(([id]) => id));
}

// `omitLeft` is the agent's view of the queue: candidates left for a human
// are not listed, and the result says how many were left out.
export async function listReviewQueue(root, { omitLeft = false } = {}) {
  const queue = await listReviewCandidates(root);
  if (queue.diagnostics.length > 0) return failure(queue.diagnostics);
  if (!omitLeft) return { ok: true, records: queue.records, text: renderReviewList(queue.records) };
  const left = await leftForHuman(root);
  const records = queue.records.filter((record) => !left.has(record.id));
  const omitted = queue.records.length - records.length;
  const note = omitted > 0 ? `${omitted} candidate(s) left for a human are not listed; a person reviews them with --reviewer human.\n` : '';
  return { ok: true, records, omitted_left: omitted, text: `${renderReviewList(records)}${note ? `\n${note}` : ''}` };
}

function describeReviewOutcome(action, id, result) {
  if (action === 'amend') return `Amended ${id} → ${result.new}`;
  if (action === 'edit') return `Edited candidate ${id} (${result.changed.join(', ')}); evidence preserved.`;
  if (action === 'merge') {
    return `Merged ${result.merged.join(', ')} into ${id} and accepted it; ${result.remaining} candidate record(s) remain in inbox.`;
  }
  return `Reviewed ${result.record.id} as ${result.record.status}; ${result.remaining} candidate record(s) remain in inbox.`;
}

// Printed after the outcome so they are seen but do not block it: problems the
// ledger already had that this review did not touch, and `review.` notes about
// this decision itself (review.mjs).
function reviewWarningLines(result) {
  return (result.warnings ?? []).map((entry) => `warning: ${entry.code} ${entry.path}: ${entry.message}${entry.code.startsWith('review.') ? '' : ` (already in the ledger; run ${cliName()} validate)`}\n`).join('');
}

// Dispatches one review action to review.mjs, the only module that writes
// review outcomes. Callers decide who the reviewer is.
// An agent may not decide a candidate that an earlier session left for a human
// (review.left_for_human), and may not accept a candidate that auto-review
// escalated as high risk: those need a human (the in-session review and MCP
// tool are agent paths).
async function agentRefusals(root, ids, { action }) {
  const inbox = await readMemoryInbox(root);
  if (inbox.diagnostics.length > 0) return [];
  const wanted = new Set(ids);
  const left = await leftForHuman(root);
  const candidates = inbox.records.filter((record) => wanted.has(record.id));
  return [
    ...candidates
      .filter((record) => left.has(record.id))
      .map((record) => diagnostic('review.left_for_human', record.id, 'left for a human by an earlier session; review it with --reviewer human')),
    ...candidates
      .filter((record) => action !== 'reject' && record.review?.reviewed_by === 'auto' && record.review?.auto_review?.tier === 'high')
      .map((record) => diagnostic('review.human_required', record.id, 'auto-review escalated this candidate as high risk; only a human reviewer (--reviewer human) may accept it')),
  ];
}

export async function runReviewAction(root, {
  action,
  id,
  reviewer = 'agent',
  supersedes = [],
  from = [],
  edits = {},
  evidence,
  reason,
  asOf,
  omitLeft = false,
  evidenceDir = null,
  now,
} = {}) {
  if (action === 'list') return listReviewQueue(root, { omitLeft });
  if (!REVIEW_ACTIONS.includes(action)) {
    return failure([diagnostic('review.action', String(action), `action must be one of: ${REVIEW_ACTIONS.join(', ')}`)]);
  }
  if (typeof id !== 'string' || id === '') {
    return failure([diagnostic('input.required', 'id', `review ${action} requires a candidate id`)]);
  }

  if (action === 'amend') return amendRecord(root, id, { edits, evidence, reason, asOf, reviewer, evidenceDir, now });

  if (reviewer === 'agent' && ['accept', 'reject', 'supersede', 'merge'].includes(action)) {
    const refused = await agentRefusals(root, [id, ...(action === 'merge' ? from : [])], { action });
    if (refused.length > 0) return failure(refused);
  }

  let result;
  if (action === 'edit') result = await editCandidate(root, id, edits);
  else if (action === 'merge') result = await mergeCandidates(root, id, { from, reviewer, evidenceDir, now });
  else result = await reviewCandidate(root, id, { action, reviewer, supersedes, evidenceDir, now });

  if (!result.ok) return result;
  await refreshExistingDigest(root);
  return { ...result, action, text: `${describeReviewOutcome(action, id, result)}\n${reviewWarningLines(result)}` };
}

// A manual decision can settle something the digest lists under "Needs A
// Human". Rewrites the digest only when the file already exists (the person
// uses it), and never fails the decision: a problem goes to hook.log.
// Imported lazily because auto-review.mjs and hooks.mjs sit above this module.
async function refreshExistingDigest(root) {
  try {
    const { reviewDigest, REVIEW_DIGEST_FILENAME } = await import('./auto-review.mjs');
    const exists = await stat(join(memoryPaths(root).projections, REVIEW_DIGEST_FILENAME)).then(() => true, (error) => (error.code === 'ENOENT' ? false : Promise.reject(error)));
    if (!exists) return;
    const digest = await reviewDigest(root);
    if (!digest.ok) throw new Error(digest.diagnostics?.[0]?.message ?? 'digest could not be built');
  } catch (error) {
    try {
      const { writeHookLog } = await import('./hooks.mjs');
      await writeHookLog(root, 'review', 'warn', `review digest refresh failed: ${error.message}`);
    } catch {
      // The log itself is unwritable; the review decision already succeeded, so there is nowhere left to report.
    }
  }
}

// Corrects a current accepted record (review.mjs amendAcceptedRecord). The
// input is checked here, at the boundary, with the same bounds as `record`.
// The reviewer is whoever made the correction; the CLI requires it explicitly.
async function amendRecord(root, id, { edits, evidence, reason, asOf, reviewer, evidenceDir, now }) {
  if (reviewer !== 'agent' && reviewer !== 'human') {
    return failure([diagnostic('review.reviewer', String(reviewer), 'reviewer must be agent or human')]);
  }
  const issues = [];
  for (const field of ['subject', 'statement']) {
    if (typeof edits[field] === 'string' && edits[field].length > RECORD_LIMITS[field]) {
      issues.push(diagnostic('input.too_long', field, `must be at most ${RECORD_LIMITS[field]} characters`));
    }
  }
  if (evidence !== undefined && (!Array.isArray(evidence) || evidence.length === 0 || evidence.length > RECORD_LIMITS.evidence)) {
    issues.push(diagnostic('input.evidence', 'evidence', `must be 1 to ${RECORD_LIMITS.evidence} evidence entries`));
  }
  if (reason !== undefined && typeof reason !== 'string') issues.push(diagnostic('schema.type', 'reason', 'must be a string'));
  if (asOf !== undefined && asOf !== 'none' && !isAsOfDate(asOf)) issues.push(diagnostic('schema.as_of', 'as_of', 'must be a day like 2026-09-19, or none'));
  if (issues.length > 0) return failure(issues);

  const result = await amendAcceptedRecord(root, id, {
    changes: edits,
    evidence: evidence === undefined ? undefined : buildEvidence(evidence, now ?? new Date()),
    reason: reason === undefined ? undefined : reason.trim(),
    asOf,
    reviewer,
    evidenceDir,
    now,
  });
  if (!result.ok) return result;
  return { ...result, action: 'amend', text: `${describeReviewOutcome('amend', id, result)}\n${reviewWarningLines(result)}` };
}

// Evidence entries from agent or human input; `observed_at` defaults to now.
function buildEvidence(entries, now) {
  return entries.map((entry) => {
    const item = { kind: entry?.kind, ref: entry?.ref };
    if (entry?.quote !== undefined) item.quote = entry.quote;
    item.observed_at = entry?.observed_at ?? isoNow(now);
    return item;
  });
}

function checkRecordInput(input) {
  const diagnostics = [];
  for (const field of ['subject', 'statement']) {
    const value = input[field];
    if (typeof value === 'string' && value.length > RECORD_LIMITS[field]) {
      diagnostics.push(diagnostic('input.too_long', field, `must be at most ${RECORD_LIMITS[field]} characters`));
    }
  }
  if (!Array.isArray(input.evidence) || input.evidence.length === 0) {
    diagnostics.push(diagnostic('schema.evidence', 'evidence', 'record requires at least one evidence entry'));
  } else if (input.evidence.length > RECORD_LIMITS.evidence) {
    diagnostics.push(diagnostic('input.too_many', 'evidence', `must include at most ${RECORD_LIMITS.evidence} entries`));
  }
  if (input.tags !== undefined && (!Array.isArray(input.tags) || input.tags.length > RECORD_LIMITS.tags)) {
    diagnostics.push(diagnostic('input.tags', 'tags', `must be an array of at most ${RECORD_LIMITS.tags} tags`));
  }
  if (input.candidate !== undefined && typeof input.candidate !== 'boolean') {
    diagnostics.push(diagnostic('input.invalid', 'candidate', 'must be a boolean'));
  }
  if (input.supersedes !== undefined) {
    if (!Array.isArray(input.supersedes)) {
      diagnostics.push(diagnostic('schema.type', 'supersedes', 'must be an array'));
    } else if (input.supersedes.length > RECORD_LIMITS.supersedes) {
      diagnostics.push(diagnostic('input.too_many', 'supersedes', `must include at most ${RECORD_LIMITS.supersedes} ids`));
    } else {
      input.supersedes.forEach((id, index) => {
        if (typeof id !== 'string') {
          diagnostics.push(diagnostic('schema.type', `supersedes[${index}]`, 'must be a string'));
        } else if (id.trim() === '') {
          diagnostics.push(diagnostic('schema.empty', `supersedes[${index}]`, 'must not be empty'));
        } else if (!/^mem_[a-z0-9_]+$/.test(id)) {
          diagnostics.push(diagnostic('schema.id', `supersedes[${index}]`, 'must be a memory id like mem_example_0001'));
        }
      });
    }
  }
  return diagnostics;
}

// Builds a candidate from agent or human input. Only known fields are copied,
// so status, review state, ids, and non-explicit fields cannot be supplied.
export function buildCandidateFromInput(input, { createdBy = 'agent', now = new Date(), provenance = null, supersedes = [] } = {}) {
  const scope = input.scope ?? 'project';
  const evidence = buildEvidence(input.evidence, now);
  const combinedSupersedes = [...new Set([...(supersedes ?? []), ...(Array.isArray(input.supersedes) ? input.supersedes : [])])];

  return candidateRecord({
    id: stableMemoryId('record', [input.type, scope, input.subject, input.statement]),
    type: input.type,
    scope,
    subject: input.subject,
    statement: input.statement,
    evidence,
    tags: input.tags ?? [],
    confidence: input.confidence ?? 'medium',
    createdBy,
    supersedes: combinedSupersedes,
    origin_branch: provenance?.origin_branch ?? input.origin_branch,
    origin_worktree: provenance?.origin_worktree ?? input.origin_worktree,
    now,
  });
}

async function readTextOrEmpty(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

function expiryTimestamp(record, now) {
  const timestamp = isoNow(now);
  if (typeof record.valid_from === 'string' && Date.parse(record.valid_from) > Date.parse(timestamp)) {
    return record.valid_from;
  }
  return timestamp;
}

function splitLedgerErrors(errors, ledger, touchedIds) {
  const byId = new Map(ledger.map((record) => [record.id, record]));
  const strictIds = new Set(touchedIds);
  for (const id of touchedIds) {
    const record = byId.get(id);
    for (const partner of [...(record?.supersedes ?? []), ...(record?.superseded_by ?? [])]) strictIds.add(partner);
  }
  const blocking = [];
  const warnings = [];
  for (const error of errors) {
    const index = /^\$\[(\d+)\]/.exec(error.path)?.[1];
    const recordId = index === undefined ? undefined : ledger[Number(index)]?.id;
    (recordId !== undefined && !strictIds.has(recordId) ? warnings : blocking).push(error);
  }
  return { blocking, warnings };
}

async function verifyDirectEvidence(root, record, { now, evidenceDir = null } = {}) {
  const { verification, unverified } = await checkCitedEvidence(root, record, { now, evidenceDir });
  if (unverified.length > 0) {
    return {
      ok: false,
      diagnostics: unverified.map((entry) => {
        const ref = record.evidence[entry.index]?.ref ?? `evidence[${entry.index}]`;
        return diagnostic(
          'evidence.unverified',
          `evidence[${entry.index}]`,
          `${entry.kind}:${ref} could not be verified (${entry.status}: ${entry.reason}); pass --candidate or candidate: true to queue it for review`,
        );
      }),
    };
  }
  return { ok: true, verification };
}

function toAcceptedDirectRecord(record, verification, now) {
  const timestamp = isoNow(now);
  return {
    ...record,
    status: 'accepted',
    accepted_by: 'agent-direct',
    valid_from: timestamp,
    valid_until: null,
    review: {
      state: 'reviewed',
      reviewed_by: 'agent',
      reviewed_at: timestamp,
      verification: storedVerification(verification),
    },
  };
}

function addActiveSignature(map, record) {
  if (!isActiveStatementRecord(record)) return;
  const sig = statementSignature(record);
  if (!map.has(sig)) map.set(sig, new Set());
  map.get(sig).add(record.id);
}

// Atomically commits directly accepted records to events.jsonl with same-subject
// supersession and exact-statement deduplication.
async function commitDirectAccepted(root, records, {
  now = new Date(),
  purpose = 'direct-record',
  explicitSupersedes = [],
  skipExisting = false,
  waitMs,
} = {}) {
  // Asked before the lock. An unmerged branch may be abandoned, so its fact does
  // not retire the one main has: both stay current until someone names the other
  // in --supersedes.
  const unmerged = await unmergedBranches(records, createBranchMergeCache(root));
  const fromElsewhere = (item, existing) => unmerged.has(item.origin_branch) && existing.origin_branch !== item.origin_branch;
  const paths = memoryPaths(root);
  return withMemoryLock(root, async () => {
    const [ledgerText, inboxText, archivedIds] = await Promise.all([
      readTextOrEmpty(paths.events),
      readTextOrEmpty(paths.inbox),
      readArchivedIds(root),
    ]);
    const parsedLedger = parseJsonl(ledgerText, { source: relative(process.cwd(), paths.events) || paths.events });
    const parsedInbox = parseJsonl(inboxText, { source: relative(process.cwd(), paths.inbox) || paths.inbox });
    if (parsedLedger.diagnostics.length > 0) return failure(parsedLedger.diagnostics);
    if (parsedInbox.diagnostics.length > 0) return failure(parsedInbox.diagnostics);

    const ledger = foldSupersession(parsedLedger.records);
    const knownIds = new Set([...ledger.map((r) => r.id), ...parsedInbox.records.map((r) => r.id), ...archivedIds]);
    const activeBySig = new Map();
    for (const existing of ledger) addActiveSignature(activeBySig, existing);

    // Review asked for a human on these; writing the statement directly would go around that.
    const waitingForHuman = new Map(parsedInbox.records
      .filter((r) => r.status === 'candidate' && r.review?.state === 'needs-human').map((r) => [statementSignature(r), r.id]));

    const incoming = [];
    const skippedIds = [];
    for (const record of records) {
      if (knownIds.has(record.id)) {
        if (skipExisting) {
          skippedIds.push(record.id);
          continue;
        }
        return failure([diagnostic('record.duplicate', record.id, 'an identical memory record already exists')]);
      }
      const sig = statementSignature(record);
      const waiting = waitingForHuman.get(sig);
      if (waiting) {
        if (skipExisting) {
          skippedIds.push(waiting);
          continue;
        }
        return failure([diagnostic('record.needs_human', record.id, `the same statement waits for a human as ${waiting}; it is decided there (${cliName()} review accept ${waiting} --reviewer human)`)]);
      }
      const matchingActiveIds = activeBySig.get(sig);
      if (matchingActiveIds && matchingActiveIds.size > 0) {
        const explicitTargets = new Set([...explicitSupersedes, ...(record.supersedes ?? [])]);
        const targetsMatch = [...matchingActiveIds].some((id) => explicitTargets.has(id));
        if (!targetsMatch) {
          if (skipExisting) {
            skippedIds.push(record.id);
            continue;
          }
          return failure([diagnostic('record.duplicate', record.id, 'an identical memory record already exists')]);
        }
      }
      knownIds.add(record.id);
      addActiveSignature(activeBySig, record);
      incoming.push(record);
    }
    if (incoming.length === 0) {
      return { ok: true, promoted: [], skippedIds, superseded: [], kept: [], warnings: [] };
    }

    const ledgerById = new Map(ledger.map((record) => [record.id, record]));
    for (const targetId of explicitSupersedes) {
      const target = ledgerById.get(targetId);
      if (!target) {
        return failure([diagnostic('review.missing_target', targetId, 'supersession target was not found in the ledger')]);
      }
      if (target.status !== 'accepted' || (target.superseded_by ?? []).length > 0) {
        return failure([diagnostic('review.not_current', targetId, `supersession target is ${target.status}, not a current accepted record`)]);
      }
    }

    const workingLedger = [...ledger];
    const replacements = new Map();
    const appended = [];
    const appendedIndexById = new Map();
    const allSuperseded = new Set();
    const kept = new Set();

    for (const item of incoming) {
      const targetIds = new Set(explicitSupersedes);
      for (const existing of workingLedger) {
        if (
          existing.id !== item.id
          && existing.status === 'accepted'
          && (existing.superseded_by ?? []).length === 0
          && existing.type === item.type
          && existing.scope === item.scope
          && existing.subject === item.subject
          && !targetIds.has(existing.id)
        ) {
          if (fromElsewhere(item, existing)) kept.add(existing.id);
          else targetIds.add(existing.id);
        }
      }

      const finalRecord = { ...item, supersedes: [...targetIds] };
      for (const targetId of targetIds) {
        const ledgerIndex = workingLedger.findIndex((entry) => entry.id === targetId);
        const target = workingLedger[ledgerIndex];
        const supersededTarget = {
          ...target,
          status: 'superseded',
          valid_until: target.valid_until ?? expiryTimestamp(target, now),
          superseded_by: [...new Set([...(target.superseded_by ?? []), finalRecord.id])],
        };
        workingLedger[ledgerIndex] = supersededTarget;
        if (ledgerById.has(targetId)) {
          replacements.set(targetId, supersededTarget);
        } else if (appendedIndexById.has(targetId)) {
          appended[appendedIndexById.get(targetId)] = supersededTarget;
        }
        allSuperseded.add(targetId);
      }

      appendedIndexById.set(finalRecord.id, appended.length);
      appended.push(finalRecord);
      workingLedger.push(finalRecord);
    }

    const { records: scrubbedAppended, notes } = scrubNewRecords(appended);
    const nextLedger = [
      ...ledger.map((record) => replacements.get(record.id) ?? record),
      ...scrubbedAppended,
    ];
    const touchedIds = [...scrubbedAppended.map((record) => record.id), ...replacements.keys()];
    const { blocking, warnings } = splitLedgerErrors(validateMemoryRecords(nextLedger, { archivedIds }), nextLedger, touchedIds);
    if (blocking.length > 0) return failure(blocking);

    const steps = [replacements.size > 0
      ? { path: paths.events, contents: replaceJsonlLines(ledgerText, replacements, scrubbedAppended) }
      : { path: paths.events, append: appendText(ledgerText, scrubbedAppended) }];
    await commitJournaled(paths.cache, purpose, steps);
    return {
      ok: true,
      promoted: scrubbedAppended,
      skippedIds,
      superseded: [...allSuperseded],
      kept: [...kept],
      warnings,
      redactions: notes,
    };
  }, { purpose, waitMs });
}

// The project's stage and handoff have one current record each, whichever command wrote it.
function latestWinsKind(record) {
  if (record.scope !== 'project') return null;
  if (record.type === 'handoff') return 'handoff';
  return record.type === 'state' && record.subject.trim().toLowerCase() === 'project stage' ? 'state' : null;
}

// Goes through the stage/handoff writer, so the previous one is closed. That writer has a fixed
// subject; any other subject is kept as the first line of the text.
async function recordStageOrHandoff(root, kind, record, { now, evidenceDir, redactions, verification }) {
  const standard = ['project stage', 'session handoff'].includes(record.subject.trim().toLowerCase());
  const text = standard ? record.statement : `${record.subject}\n${record.statement}`;
  let written;
  try {
    written = await writeStageOrHandoff(root, kind, text, {
      now,
      evidenceDir: evidenceDir ?? undefined,
      details: { evidence: record.evidence, tags: record.tags, confidence: record.confidence, verification: storedVerification(verification) },
    });
  } catch (error) {
    return failure([diagnostic('input.invalid', 'statement', error.message)]);
  }
  if (!written.ok) return written;
  const { records } = await readLedger(memoryPaths(root).events);
  const saved = records.find((item) => item.id === written.record.id);
  const superseded = [written.superseded ?? []].flat();
  return {
    ok: true,
    record: saved,
    events: memoryPaths(root).events,
    superseded,
    redactions,
    text: [
      ...(redactions.length > 0 ? [`warning: ${redactions[0]}.`] : []),
      `Recorded ${kind === 'state' ? 'stage' : 'handoff'} ${saved.id}${superseded.length > 0 ? ` (superseded ${superseded.join(', ')})` : ''}.`,
      '',
    ].join('\n'),
  };
}

// When a fact is true again after it was replaced, its old record still has the
// id: the way back is to correct the record that stands there now.
function replacedNote(records, record) {
  if (!record || (record.superseded_by ?? []).length === 0) return '';
  const head = currentHead(records, record);
  return head.status === 'accepted' && (head.superseded_by ?? []).length === 0
    ? `, but ${head.id} replaced it. If the fact is true again, amend that one: ${cliName()} amend ${head.id} --statement "..."`
    : '';
}

function keptLine(kept, { origin_branch: branch }) {
  return kept.length === 0 ? [] : [`Kept ${kept.join(', ')} current too: same subject, recorded outside branch ${branch}, which is not merged. To replace it, record with --supersedes ${kept[0]}.`];
}

// Records a cited memory item. By default (`candidate: false`), verifies machine
// evidence (`file`, `commit`, `test`) and accepts directly into events.jsonl
// with `accepted_by: 'agent-direct'`, failing closed on unverified evidence.
// When `candidate` or `input.candidate` is true, appends a candidate to
// inbox.jsonl instead. The project must already be initialized; recording
// never creates .mnema.
export async function recordMemoryCandidate(root, input, {
  createdBy = 'agent',
  now = new Date(),
  evidenceDir = null,
  candidate = false,
  supersedes = [],
  // For hooks: recover false changes nothing in the project but the inbox, waitMs limits the wait
  // for a busy memory, and onBusy 'spool' keeps a candidate for the next writer (store.mjs).
  recover = true,
  waitMs,
  onBusy = 'wait',
} = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return failure([diagnostic('schema.type', '$', 'record input must be an object')]);
  }

  const inputIssues = checkRecordInput(input);
  if (inputIssues.length > 0) return failure(inputIssues);

  const isCandidate = Boolean(candidate || input.candidate);
  const explicitSupersedes = [...new Set([...(supersedes ?? []), ...(input.supersedes ?? [])])];

  // New text: guessed secrets (seed phrases, key bytes) are redacted before
  // the record id is derived, never rejected (redaction.mjs).
  const { value: safeInput, paths: redactedPaths } = scrubHeuristicSecrets(input);
  const provenance = await readGitProvenance(evidenceDir ?? root, root);
  const baseRecord = buildCandidateFromInput(safeInput, { createdBy, now, provenance, supersedes: explicitSupersedes });
  const validation = validateMemoryRecord(baseRecord, { path: 'record' });
  if (validation.length > 0) return failure(validation);

  const corpus = await loadValidatedCorpus(root, { recover });
  if (!corpus.ok) return corpus;

  const archivedIds = await readArchivedIds(root);
  const sameId = corpus.records.find((existing) => existing.id === baseRecord.id);
  if (sameId || archivedIds.has(baseRecord.id)) {
    return failure([diagnostic('record.duplicate', baseRecord.id, `an identical memory record already exists${replacedNote(corpus.records, sameId)}`)]);
  }
  const explicitTargetSet = new Set(explicitSupersedes);
  const sig = statementSignature(baseRecord);
  const duplicateByStatement = corpus.records.find(
    (existing) => (isCandidate ? isActiveStatementRecord(existing) : (existing.status === 'accepted' && isActiveStatementRecord(existing)))
      && statementSignature(existing) === sig
      && !explicitTargetSet.has(existing.id),
  );
  if (duplicateByStatement) {
    return failure([diagnostic('record.duplicate', baseRecord.id, `an identical memory record already exists (${duplicateByStatement.id})`)]);
  }

  const redactions = redactedPaths.length > 0 ? [heuristicRedactionNote(redactedPaths)] : [];

  if (isCandidate) {
    const result = await appendInboxRecords(root, [baseRecord], { dedupStatement: true, recover, waitMs, onBusy });
    if (result.diagnostics.length > 0) return failure(result.diagnostics);
    if (result.skipped > 0 && result.appended === 0) {
      return failure([diagnostic('record.duplicate', baseRecord.id, 'an identical memory record already exists')]);
    }

    return {
      ok: true,
      record: baseRecord,
      inbox: memoryPaths(root).inbox,
      redactions,
      text: [
        ...(redactions.length > 0 ? [`warning: ${redactions[0]}.`] : []),
        `Recorded candidate ${baseRecord.id} in the review queue. It stays out of boot context and default search until reviewed.`,
        recordLine(baseRecord),
        '',
      ].join('\n'),
    };
  }

  const verified = await verifyDirectEvidence(root, baseRecord, { now, evidenceDir });
  if (!verified.ok) return failure(verified.diagnostics);

  const kind = explicitSupersedes.length === 0 ? latestWinsKind(baseRecord) : null;
  if (kind) return recordStageOrHandoff(root, kind, baseRecord, { now, evidenceDir, redactions, verification: verified.verification });

  const acceptedBase = toAcceptedDirectRecord(baseRecord, verified.verification, now);
  const committed = await commitDirectAccepted(root, [acceptedBase], {
    now,
    purpose: 'direct-record',
    explicitSupersedes,
    skipExisting: false,
    waitMs,
  });
  if (!committed.ok) return committed;

  const [finalRecord] = committed.promoted;
  return {
    ok: true,
    record: finalRecord,
    events: memoryPaths(root).events,
    superseded: committed.superseded,
    kept: committed.kept,
    redactions,
    text: [
      ...(redactions.length > 0 ? [`warning: ${redactions[0]}.`] : []),
      `Accepted ${finalRecord.id} directly into events.jsonl${committed.superseded.length > 0 ? ` (superseded ${committed.superseded.join(', ')})` : ''}.`,
      ...keptLine(committed.kept, finalRecord),
      recordLine(finalRecord),
      '',
    ].join('\n'),
  };
}

// ---------------------------------------------------------------------------
// Importer output

// Splits importer candidates into valid ones and ones that fail schema or
// redaction checks, so one secret-looking line cannot block a whole import.
// Invalid ones are reported by id and diagnostic code only, never by value.
export function partitionValidCandidates(records) {
  const valid = [];
  const invalid = [];
  for (const record of records) {
    const diagnostics = validateMemoryRecord(record, { path: record.id });
    if (diagnostics.length === 0) valid.push(record);
    else invalid.push({ id: record.id, codes: [...new Set(diagnostics.map((item) => item.code))] });
  }
  return { valid, invalid };
}

async function reanchorImported(root, records) {
  if (records.length === 0) return records;
  const context = createReanchorContext(root, { git: createGitRunner(root) });
  const moved = [];
  for (const record of records) {
    const result = await reanchorEvidence(record, context);
    moved.push(result.moves.length > 0 ? { ...record, evidence: result.evidence } : record);
  }
  return moved;
}

// Appends importer candidates to inbox.jsonl, skipping ids already in the
// ledger or inbox (re-imports are no-ops) and invalid candidates. With
// `dryRun` nothing is written and `appended` is what would be added.
// Used by `mnema import` and `mnema scaffold`.
// `onBusy: 'spool'` (the git hook) spools the candidates when the memory lock
// is busy instead of waiting (write-layer.mjs); `spooled` counts them.
// `reanchor: false` skips the re-anchor pass (tests, and callers whose
// records cite nothing in this project).
export async function appendImportCandidates(root, records, { dryRun = false, onBusy = 'wait', reanchor = true } = {}) {
  const corpus = await readMemoryCorpus(root);
  if (corpus.diagnostics.length > 0) return failure(corpus.diagnostics);

  const existingIds = new Set(corpus.records.map((record) => record.id));
  const unique = records.filter((record) => !existingIds.has(record.id));
  // Candidates enter the inbox pointing at the text they quote. A bundle or a
  // spooled capture can be days old by the time it is appended, and a stale
  // ref is what sent the pilot's reviewer to unrelated lines (defect D2).
  const anchored = reanchor ? await reanchorImported(root, unique) : unique;
  const { valid, invalid } = partitionValidCandidates(anchored);
  const duplicates = records.length - unique.length;
  if (dryRun) return { ok: true, appended: valid.length, duplicates, invalid, records: valid };

  // The ids are checked again inside the lock: a concurrent import of the same
  // item is skipped, not an error.
  const result = await appendInboxRecords(root, valid, { skipExisting: true, onBusy });
  if (result.diagnostics.length > 0) return failure(result.diagnostics);
  return { ok: true, appended: result.appended, spooled: result.spooled, duplicates: duplicates + result.skipped, invalid, records: valid };
}

const TAG_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

function checkGuardList(diagnostics, value, field, limit) {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > limit) {
    diagnostics.push(diagnostic('input.invalid', field, `must be an array of at most ${limit} strings`));
    return;
  }
  value.forEach((item, index) => {
    if (typeof item !== 'string' || item.trim() === '' || item.length > GUARD_LIMITS.item) {
      diagnostics.push(diagnostic('input.invalid', `${field}[${index}]`, `must be a non-empty string of at most ${GUARD_LIMITS.item} characters`));
    } else if (field === 'tags' && !TAG_PATTERN.test(item)) {
      diagnostics.push(diagnostic('input.invalid', `${field}[${index}]`, 'must be a lowercase tag with optional hyphens'));
    }
  });
}

function checkGuardInput(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return [diagnostic('schema.type', '$', 'guard input must be an object')];
  }
  const diagnostics = [];
  if (input.command !== undefined && typeof input.command !== 'string') {
    diagnostics.push(diagnostic('input.invalid', 'command', 'must be a string'));
  }
  checkGuardList(diagnostics, input.paths, 'paths', GUARD_LIMITS.paths);
  checkGuardList(diagnostics, input.scripts, 'scripts', GUARD_LIMITS.scripts);
  checkGuardList(diagnostics, input.tags, 'tags', GUARD_LIMITS.tags);
  checkGuardList(diagnostics, input.preconditions, 'preconditions', GUARD_LIMITS.preconditions);
  if (diagnostics.length > 0) return diagnostics;

  const described = (input.command ?? '').trim() !== ''
    || ['paths', 'scripts', 'tags'].some((field) => (input[field] ?? []).length > 0);
  if (!described) {
    diagnostics.push(diagnostic('input.required', 'command', 'guard requires a command, or at least one path, script, or tag'));
  }
  return diagnostics;
}

// The AI reviewer for semantic judge calls, from the auto_review section
// (provider none when the section is absent).
async function semanticReviewer(root, policy, { env, fetchImpl } = {}) {
  return createAiReviewer(normalizeAutoReviewConfig(policy.auto_review).ai, { root, env, ...(fetchImpl ? { fetchImpl } : {}) });
}

// Adds semantic warn findings when no record matched by path or pattern
// (semantic.mjs). They never raise the outcome above warn.
async function withSemanticGuard(root, result, records, policy, input, { semantic, env, fetchImpl }) {
  const pathMatched = result.findings.some((finding) => finding.record_ids.length > 0)
    || result.notes.some((note) => note.record_ids.length > 0);
  if (semantic === 'off' || pathMatched) return { ...result, semantic: { status: 'off', detail: pathMatched ? 'a record matched by path or pattern' : 'not requested' } };

  const reviewer = semantic === 'full' ? await semanticReviewer(root, policy, { env, fetchImpl }) : null;
  let found;
  try {
    found = await semanticGuardFindings(root, policy, records, input, { mode: semantic, env, fetchImpl, reviewer });
  } catch (error) {
    // The semantic step is advisory; a failure never fails the guard.
    return { ...result, semantic: { status: 'skipped', detail: `semantic guard failed (${String(error.message).split('\n')[0].slice(0, 160)})` } };
  }
  // elapsed_ms stays out of the result so guard output is deterministic.
  const { findings: added, elapsed_ms: _elapsed, ...status } = found;
  if (added.length === 0) return { ...result, semantic: status };

  const findings = [...result.findings, ...added];
  const outcome = findings.reduce((worst, finding) => (outcomeSeverity(finding.outcome) > outcomeSeverity(worst) ? finding.outcome : worst), 'allow');
  const cited = new Set(findings.flatMap((finding) => finding.record_ids).concat(result.notes.flatMap((note) => note.record_ids)));
  const notes = [...result.notes, {
    kind: 'semantic',
    record_ids: [],
    message: 'Semantic matches are suggestions from meaning, not from a path or pattern: they warn at most and never block. Read the cited records and decide whether they apply.',
  }];
  return { ...result, outcome, findings, notes, records: records.filter((record) => cited.has(record.id)), semantic: status };
}

// Checks one proposed action against accepted memory and the project policy.
// Read-only: it never writes the ledger, inbox, policy, or index. Candidates in
// the inbox are read only so they can be reported as notes.
//
// `semantic`: 'full' (CLI and MCP), 'cache-only' (the pre-tool-use hook, inside
// semantic.guard_budget_ms), or 'off'. When no record matches by path or
// pattern, accepted traps, failures, and operator actions close in meaning to
// the action are added as warn findings (semantic.mjs).
export async function guardAction(root, input, { semantic = 'full', env = process.env, fetchImpl, recover = true } = {}) {
  const inputIssues = checkGuardInput(input);
  if (inputIssues.length > 0) return failure(inputIssues);

  const policy = await loadPolicy(root);
  if (!policy.ok) return policy;

  // Only the slice of memory the guard can act on, cached and rebuilt on a
  // store change without the full corpus validation (guard-index.mjs).
  // recover: false refuses a pending journal instead of recovering it.
  const guardRecords = await loadGuardRecords(root, { recover });
  if (!guardRecords.ok) return guardRecords;

  const result = evaluateGuard(guardRecords.records, policy.policy, {
    command: input.command ?? '',
    paths: input.paths ?? [],
    scripts: input.scripts ?? [],
    tags: input.tags ?? [],
    preconditions: input.preconditions ?? [],
  }, { root, policySource: policy.source });

  // Doc-imported facts match only by exact path, never by meaning (guard.mjs).
  const semanticRecords = guardRecords.records.filter((record) => !isDocImported(record));
  const combined = await withSemanticGuard(root, result, semanticRecords, policy.policy, {
    // The advisory semantic step sees at most the parse limit.
    command: (input.command ?? '').slice(0, COMMAND_PARSE_LIMIT),
    paths: input.paths ?? [],
    scripts: input.scripts ?? [],
    tags: input.tags ?? [],
  }, { semantic, env, fetchImpl });
  return { ok: true, notice: MEMORY_DATA_NOTICE, ...combined, text: renderGuardResult(combined) };
}

const SESSION_FLAG_FIELDS = Object.freeze(['strict', 'dry_run', 'candidate']);
const SESSION_INPUT_FIELDS = new Set([...SESSION_LIST_FIELDS, ...SESSION_FLAG_FIELDS, 'summary', 'no_learning', 'commits']);

function checkSessionCloseInput(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return [diagnostic('schema.type', '$', 'session close input must be an object')];
  }
  const diagnostics = [];
  for (const key of Object.keys(input)) {
    if (!SESSION_INPUT_FIELDS.has(key)) diagnostics.push(diagnostic('input.unknown_field', key, 'is not a session close field'));
  }
  for (const field of SESSION_LIST_FIELDS) {
    const value = input[field];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.length > SESSION_CLOSE_LIMITS.items) {
      diagnostics.push(diagnostic('input.invalid', field, `must be an array of at most ${SESSION_CLOSE_LIMITS.items} strings`));
      continue;
    }
    value.forEach((item, index) => {
      if (typeof item !== 'string' || item.trim() === '' || item.length > SESSION_CLOSE_LIMITS.item) {
        diagnostics.push(diagnostic('input.invalid', `${field}[${index}]`, `must be a non-empty string of at most ${SESSION_CLOSE_LIMITS.item} characters`));
      }
    });
  }
  if (input.summary !== undefined && (typeof input.summary !== 'string' || input.summary.length > SESSION_CLOSE_LIMITS.summary)) {
    diagnostics.push(diagnostic('input.invalid', 'summary', `must be a string of at most ${SESSION_CLOSE_LIMITS.summary} characters`));
  }
  if (input.no_learning !== undefined
    && (typeof input.no_learning !== 'string' || input.no_learning.trim() === '' || input.no_learning.length > SESSION_CLOSE_LIMITS.noLearning)) {
    diagnostics.push(diagnostic('input.invalid', 'no_learning', `must be a non-empty reason of at most ${SESSION_CLOSE_LIMITS.noLearning} characters`));
  }
  if (input.commits !== undefined
    && (!Number.isInteger(input.commits) || input.commits < 0 || input.commits > SESSION_CLOSE_LIMITS.commits)) {
    diagnostics.push(diagnostic('input.invalid', 'commits', `must be an integer from 0 to ${SESSION_CLOSE_LIMITS.commits}`));
  }
  for (const field of SESSION_FLAG_FIELDS) {
    if (input[field] !== undefined && typeof input[field] !== 'boolean') {
      diagnostics.push(diagnostic('input.invalid', field, 'must be a boolean'));
    }
  }
  return diagnostics;
}

// Closes a session: plans typed candidates from the structured input and the
// optional summary text, then appends them to inbox.jsonl unless `dry_run`.
// It never writes events.jsonl, projections, or human docs, and needs an
// initialized .mnema. `summaryRef` names the summary in evidence (a file
// path from the CLI, `session-close:summary` from MCP). A failed strict check
// is a result (`strict.passed: false`), not an error.
// Semantic suggestions (`semantic`: true by default; the hooks pass false)
// add open questions the session's results or decisions may answer, scored.
export async function closeSession(root, input, {
  createdBy = 'agent',
  now = new Date(),
  summaryRef = 'session-close:summary',
  tags = [],
  extraItems = [],
  semantic = true,
  collectGitState = true,
  recover = true,
  evidenceDir = null,
  env = process.env,
  fetchImpl,
  onBusy = 'wait',
  candidate = false,
  candidateOnly = false,
} = {}) {
  const inputIssues = checkSessionCloseInput(input);
  if (inputIssues.length > 0) return failure(inputIssues);

  const corpus = await loadValidatedCorpus(root, { recover });
  if (!corpus.ok) return corpus;

  const isCandidate = Boolean(candidateOnly || candidate || input.candidate);
  const gitDir = evidenceDir ?? root;
  const git = collectGitState
    ? await readSessionGitState(gitDir, { commits: input.commits ?? 0 })
    : { available: false, head: null, commits: [], changed_files: [], code_changes: [], deleted_files: [] };
  const provenance = await readGitProvenance(gitDir, root);
  const report = planSessionClose(corpus.records, input, { git, summaryRef, createdBy, now, tags, extraItems, provenance });
  if (semantic) {
    const sessionRecords = [...report.candidates, ...corpus.records.filter((record) => report.already_recorded.includes(record.id))];
    const added = await semanticQuestionSuggestions(root, corpus.records, sessionRecords, { env, fetchImpl });
    report.stale_questions = mergeQuestionSuggestions(report.stale_questions, added.suggestions);
    report.semantic = added.status;
  }

  if (isCandidate) {
    if (!report.dry_run && report.candidates.length > 0) {
      // skipExisting: a concurrent capture of the same session may have added
      // some of them already. onBusy 'spool' (hooks) never waits long.
      const result = await appendInboxRecords(root, report.candidates, { skipExisting: true, dedupStatement: true, onBusy, recover });
      if (result.diagnostics.length > 0) return failure(result.diagnostics);
      if (result.spooled > 0) report.spooled = result.spooled;
    }
  } else {
    const acceptedItems = [];
    for (const item of report.candidates) {
      const verified = await verifyDirectEvidence(root, item, { now, evidenceDir: gitDir });
      if (!verified.ok) return failure(verified.diagnostics);
      acceptedItems.push(toAcceptedDirectRecord(item, verified.verification, now));
    }

    let promoted = acceptedItems;
    let skippedIds = [];
    let keptIds = [];
    if (!report.dry_run && acceptedItems.length > 0) {
      const committed = await commitDirectAccepted(root, acceptedItems, {
        now,
        purpose: 'direct-close-session',
        skipExisting: true,
      });
      if (!committed.ok) return committed;
      promoted = committed.promoted;
      skippedIds = committed.skippedIds;
      keptIds = committed.kept;
      report.superseded = committed.superseded;
    }

    report.direct = true;
    report.accepted = promoted;
    report.kept_current = keptIds;
    report.events = `${storeDirPosix()}/events.jsonl`;
    report.candidates = [];
    if (skippedIds.length > 0) {
      report.already_recorded = [...report.already_recorded, ...skippedIds];
    }
    report.strict = evaluateStrict({
      enabled: Boolean(input.strict),
      captured: countActive((await loadValidatedCorpus(root, { recover: false })).records ?? [], report.already_recorded),
      accepted: promoted.length,
      noLearning: typeof input.no_learning === 'string' && input.no_learning.trim() !== '',
      git,
    });
  }

  return { ok: true, ...report, text: renderSessionClose(report) };
}

// Semantic answered-question suggestions. Returns { suggestions, status };
// never fails the caller.
async function semanticQuestionSuggestions(root, records, sessionRecords, { env, fetchImpl, persist = true }) {
  const policy = await loadPolicy(root);
  if (!policy.ok) return { suggestions: [], status: 'off (policy is invalid)' };
  const reviewer = await semanticReviewer(root, policy.policy, { env, fetchImpl });
  const context = await openSemantic(root, policy.policy, { env, fetchImpl, reviewer, persist });
  if (context.off) return { suggestions: [], status: `off (${context.off})` };
  try {
    return { suggestions: await suggestAnsweredQuestions(context, records, sessionRecords), status: context.provider.description };
  } catch (error) {
    return { suggestions: [], status: `failed (${String(error.message).split('\n')[0].slice(0, 160)})` };
  }
}

// Adds semantic pairs to the lexical ones: a pair found by both gets the
// score as one more reason; a new pair is listed with the score alone.
export function mergeQuestionSuggestions(lexical, semantic) {
  const merged = lexical.map((item) => ({ ...item, reasons: [...item.reasons] }));
  for (const item of semantic) {
    const reason = `semantic:${item.score}${item.ai ? `; ai:${item.ai.verdict} ${item.ai.confidence}` : ''}`;
    const existing = merged.find((entry) => entry.question_id === item.question_id && entry.answer_id === item.answer_id);
    if (existing) existing.reasons.push(reason);
    else merged.push({ question_id: item.question_id, question_subject: item.question_subject, answer_id: item.answer_id, answer_type: item.answer_type, basis: item.basis, reasons: [reason], score: item.score });
  }
  return merged.sort((left, right) => `${left.question_id}\n${left.answer_id}`.localeCompare(`${right.question_id}\n${right.answer_id}`));
}

// ---------------------------------------------------------------------------
// Generated docs and drift

// Checks hand-written docs against accepted memory. Read-only: it reads the
// ledger and the docs (confined to the root by loadProjectDocs) and writes
// nothing. Drift is a result (`drift: true`), not an error. With no paths it
// checks README.md, AGENTS.md, CLAUDE.md, and docs/ when they exist.
//
// With semantic judgement on, prose that restates a superseded claim in other
// words is listed as scored suggestions; they never set `drift`. `persist:
// false` keeps the semantic step from writing the embedding cache (dry runs).
export async function checkDocsDrift(root, { paths = [], semantic = true, persist = true, env = process.env, fetchImpl } = {}) {
  const ledger = await loadValidatedLedger(root);
  if (!ledger.ok) return ledger;

  const docs = await loadProjectDocs(root, paths);
  if (!docs.ok) return docs;

  const report = analyzeDocsDrift(ledger.records, docs.docs);
  if (semantic) Object.assign(report, await paraphraseSuggestions(root, ledger.records, docs.docs, { env, fetchImpl, persist }));
  return { ok: true, ...report, text: renderDocsDrift(report) };
}

// { suggestions, semantic } for docs drift; never fails the caller.
async function paraphraseSuggestions(root, records, docs, { env, fetchImpl, persist = true }) {
  const policy = await loadPolicy(root);
  if (!policy.ok) return { suggestions: [], semantic: 'off (policy is invalid)' };
  const reviewer = await semanticReviewer(root, policy.policy, { env, fetchImpl });
  const context = await openSemantic(root, policy.policy, { env, fetchImpl, reviewer, persist });
  if (context.off) return { suggestions: [], semantic: `off (${context.off})` };
  try {
    const passages = docs.flatMap(prosePassages);
    const found = await suggestParaphrasedClaims(context, records, passages);
    return { suggestions: found.suggestions, semantic: `${context.provider.description}${found.truncated ? '; passages truncated' : ''}` };
  } catch (error) {
    return { suggestions: [], semantic: `failed (${String(error.message).split('\n')[0].slice(0, 160)})` };
  }
}

// Replaces a file through a temp file and rename, keeping its permissions.
async function replaceFileContents(path, contents) {
  const { mode } = await stat(path);
  await atomicWriteFile(path, contents, { mode });
}

function describeSyncFile(file, check) {
  if (file.state === 'no_markers') return `${file.path}: no mnema blocks; left unchanged.`;
  const blocks = file.blocks.map((block) => `${block.name} (line ${block.line}) ${block.state}`).join(', ');
  const verb = { updated: 'updated', current: 'up to date', stale: 'out of date' }[file.state];
  const hint = check && file.state === 'stale' ? ' Run without --check to refresh.' : '';
  return `${file.path}: ${verb}; ${blocks}.${hint}`;
}

// Refreshes mnema marker blocks in the given docs from accepted memory.
// Only text between markers changes; a doc without markers is never written,
// and if any doc has a malformed marker nothing is written at all. With
// `check`, nothing is written and stale blocks are reported (`drift: true`).
// CLI only: MCP does not write hand-written docs.
export async function syncDocBlocks(root, { paths = [], check = false } = {}) {
  if (!Array.isArray(paths) || paths.length === 0) {
    return failure([diagnostic('input.required', 'paths', 'sync-blocks requires at least one doc path')]);
  }

  const ledger = await loadValidatedLedger(root);
  if (!ledger.ok) return ledger;

  const docs = await loadProjectDocs(root, paths, { useDefaults: false });
  if (!docs.ok) return docs;

  const planned = docs.docs.map((doc) => ({ doc, sync: syncDocBlockContents(doc.contents, ledger.records) }));
  const invalid = planned.flatMap(({ doc, sync }) => sync.diagnostics.map((item) => (
    diagnostic(item.code, `${doc.path}:${item.line}`, item.message)
  )));
  if (invalid.length > 0) return failure(invalid);

  const files = [];
  for (const { doc, sync } of planned) {
    let state = 'no_markers';
    if (sync.blocks.length > 0) state = sync.changed ? (check ? 'stale' : 'updated') : 'current';
    if (state === 'updated') await replaceFileContents(doc.absolute, sync.contents);
    files.push({ path: doc.path, state, blocks: sync.blocks.map(({ name, line, state: blockState }) => ({ name, line, state: blockState })) });
  }

  const drift = files.some((file) => file.state === 'stale');
  const text = [
    `# Project Memory Doc Blocks${check ? ' Check' : ''}`,
    '',
    ...files.map((file) => `- ${describeSyncFile(file, check)}`),
    '',
    `Result: ${check ? (drift ? 'blocks out of date' : 'blocks up to date') : `${files.filter((file) => file.state === 'updated').length} file(s) updated`}.`,
    '',
  ].join('\n');
  return { ok: true, check, drift, files, text };
}

// Reports projection files that differ from what `project docs` would write.
export async function checkProjectionFiles(root, { includeCandidates = false } = {}) {
  const ledger = await loadValidatedLedger(root);
  if (!ledger.ok) return ledger;

  const stale = await findStaleProjections(root, ledger.records, { includeCandidates: Boolean(includeCandidates) });
  const text = stale.length === 0
    ? 'Project memory projections are up to date.\n'
    : `${stale.map((item) => `${item.filename}: ${item.state}`).join('\n')}\nRun ${cliName()} project docs to regenerate.\n`;
  return { ok: true, drift: stale.length > 0, stale, text };
}

// ---------------------------------------------------------------------------
// Health report, maintenance, compaction, and transfer bundles

const ISO_SECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

// The reference time for age-based checks. `asOf` makes a report reproducible
// (tests, or "as of the release date"); without it the current time is used.
export function resolveAsOf(asOf, now = new Date()) {
  if (asOf === undefined || asOf === null) return { ok: true, now };
  if (typeof asOf !== 'string' || !ISO_SECONDS.test(asOf) || Number.isNaN(Date.parse(asOf))) {
    return failure([diagnostic('input.invalid', 'as_of', 'must be a UTC timestamp like 2026-09-18T00:00:00Z')]);
  }
  return { ok: true, now: new Date(asOf) };
}

// Ledger, inbox, and policy, each validated; the inbox is validated together
// with the ledger as the corpus is elsewhere. Exported for upkeep.mjs.
export async function loadValidatedMemory(root) {
  const ledger = await loadValidatedLedger(root);
  if (!ledger.ok) return ledger;

  const inbox = await readMemoryInbox(root);
  if (inbox.diagnostics.length > 0) return failure(inbox.diagnostics);
  const archivedIds = await readArchivedIds(root);
  // The ledger carries read-time freshness labels; validate the stored shape.
  const corpusIssues = validateMemoryRecords([...ledger.records.map(withoutReadTimeLabels), ...inbox.records], {
    requireSupersessionBacklinks: false,
    requireSupersededStatus: false,
    archivedIds,
  });
  if (corpusIssues.length > 0) return failure(corpusIssues);

  const policy = await loadPolicy(root);
  if (!policy.ok) return policy;

  return {
    ok: true,
    ledger: ledger.records,
    inbox: inbox.records,
    policy: policy.policy,
    policySource: policy.source,
    config: normalizeMaintenanceConfig(policy.policy.maintenance),
    freshnessConfig: normalizeFreshnessConfig(policy.policy.freshness),
  };
}

// Recorded freshness of current accepted memory (read-only: the log, not the
// files; `mnema freshness check` looks at the files).
async function recordedFreshness(root, ledger, config, now) {
  const log = await loadFreshnessEvents(root, ledger);
  if (!log.ok) return log;
  return { ok: true, summary: summarizeFreshness(ledger, foldFreshness(ledger, log.events), { now, maxAgeDays: config.max_age_days }) };
}

const EVIDENCE_FILE_CHECK_LIMIT = 2000;

// File evidence refs of current accepted records that do not exist under the
// root. Only project-relative paths are checked (see evidenceFilePath), and at
// most EVIDENCE_FILE_CHECK_LIMIT distinct paths.
async function findMissingEvidenceFiles(root, records) {
  const paths = [...new Set(records
    .filter((record) => record.status === 'accepted')
    .flatMap((record) => record.evidence)
    .filter((item) => item.kind === 'file')
    .map((item) => evidenceFilePath(item.ref))
    .filter((path) => path !== null))].sort().slice(0, EVIDENCE_FILE_CHECK_LIMIT);

  const missing = new Set();
  for (const path of paths) {
    try {
      await stat(join(root, path));
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') missing.add(path);
      else throw error;
    }
  }
  return { missing, checked: paths.length };
}

// Builds the health report from validated memory. Read-only: it reads the
// ledger, inbox, policy, and the configured docs, and stats evidence files.
// The semantic answered-question step may warm the embedding cache unless
// `persist` is false.
export async function memoryReport(root, { asOf, now: clock, persist = true } = {}) {
  const time = resolveAsOf(asOf, clock);
  if (!time.ok) return time;

  const memory = await loadValidatedMemory(root);
  if (!memory.ok) return memory;

  const docs = await loadProjectDocs(root, memory.config.docs ?? []);
  if (!docs.ok) return docs;
  const drift = analyzeDocsDrift(memory.ledger, docs.docs);
  const evidenceFiles = await findMissingEvidenceFiles(root, memory.ledger);
  const freshness = await recordedFreshness(root, memory.ledger, memory.freshnessConfig, time.now);
  if (!freshness.ok) return freshness;

  const answered = await semanticQuestionSuggestions(root, memory.ledger, [], { persist });
  const report = buildMemoryReport({
    answeredQuestions: mergeQuestionSuggestions(findAnsweredOpenQuestions(memory.ledger), answered.suggestions),
    ledger: memory.ledger,
    inbox: memory.inbox,
    policy: memory.policy,
    policySource: memory.policySource,
    config: memory.config,
    drift,
    missingFiles: evidenceFiles.missing,
    checkedFiles: evidenceFiles.checked,
    freshness: freshness.summary,
    now: time.now,
  });
  return { ok: true, ...report, text: renderReportMarkdown(report) };
}

// Structured report without the operation envelope (what --json and MCP return).
export function reportPayload(result) {
  const { ok: _ok, text: _text, ...report } = result;
  return report;
}

async function writeProjectionFile(root, filename, contents) {
  const paths = memoryPaths(root);
  await mkdir(paths.projections, { recursive: true });
  const path = join(paths.projections, filename);
  await atomicWriteFile(path, contents, { fsync: false });
  return path;
}

// Writes the report as static HTML to projections/report.html. CLI only.
export async function writeReportHtml(root, report) {
  return writeProjectionFile(root, REPORT_HTML_FILENAME, renderReportHtml(report));
}

export function maintenanceStep(name, status, detail) {
  return { name, status, detail };
}

function renderMaintenance(result) {
  const lines = [
    `# Project Memory Maintenance${result.check ? ' Check' : ''}`,
    '',
    MEMORY_DATA_NOTICE,
    '',
    `As of ${result.report.generated_at}. Status: ${result.status}.`,
    '',
    '## Steps',
    '',
    ...result.steps.map((step) => `- ${step.name}: ${step.status}${step.detail ? ` (${step.detail})` : ''}`),
    '',
    '## Action Items',
    '',
  ];
  if (result.action_items.length === 0) lines.push('No action items.');
  for (const item of result.action_items) lines.push(`- ${item.severity}: ${item.count} ${item.message} (\`${item.code}\`).`);
  lines.push('', `Result: ${result.problems} problem(s), ${result.action_items.length - result.problems} informational item(s). Run ${cliName()} report for details.`, '');
  return lines.join('\n');
}

// Maintenance steps shared by `maintain` and `upkeep` (upkeep.mjs). Each
// returns { step, items } where `items` are extra action items; a failure the
// caller must stop on is { ok: false, diagnostics }.

// A full freshness check. `check` classifies without writing; otherwise the
// results are appended. `written` tells the caller to reload memory.
export async function freshnessCheckStep(root, memory, { check = false, now, deadline = null } = {}) {
  if (!memory.freshnessConfig.enabled) {
    return { ok: true, step: maintenanceStep('freshness', 'skipped', 'freshness.enabled is false'), items: [], written: false, result: null };
  }
  const freshness = await checkFreshness(root, { dryRun: check, now, deadline });
  if (!freshness.ok) return freshness;
  const { counts } = freshness;
  const items = check && counts.written > 0
    ? [{ severity: 'info', code: 'freshness_unrecorded', count: counts.written, message: `records have freshness results not yet recorded; run ${cliName()} freshness check` }]
    : [];
  return {
    ok: true,
    step: maintenanceStep('freshness', check ? 'checked' : 'checked and recorded', `${freshness.checked} record(s): ${counts.moved} moved, ${counts.changed} changed, ${counts.gone} gone, ${counts.baselined} baselined; ${freshness.possibly_stale.length} possibly stale`),
    items,
    written: !check && counts.written > 0,
    result: freshness,
  };
}

export const lexicalIndexEnabled = (policy) => normalizeRetrievalConfig(policy?.retrieval).lexical_index === true;

// Rebuilds the SQLite index when `retrieval.lexical_index` is on. When it is
// off the file is unused, so an existing one is deleted once (with its
// -wal/-shm/-journal siblings). A missing or failing sqlite3 is informational.
export async function indexStep(root, records, { enabled = true } = {}) {
  if (!enabled) return removeUnusedIndex(root);
  try {
    const index = await rebuildMemoryIndex(root, records);
    if (index.ok) return { step: maintenanceStep('index', 'rebuilt', `${index.records} record(s)`), items: [] };
    return {
      step: maintenanceStep('index', 'skipped', index.reason),
      items: [{ severity: 'info', code: 'index_unavailable', count: 1, message: `SQLite index was not rebuilt (${index.reason}); search falls back to in-memory ranking` }],
    };
  } catch (error) {
    return {
      step: maintenanceStep('index', 'failed', error.message.split('\n')[0]),
      items: [{ severity: 'info', code: 'index_unavailable', count: 1, message: 'SQLite index rebuild failed; search falls back to in-memory ranking' }],
    };
  }
}

const UNUSED_INDEX_REPORT = 'removed the unused lexical index (retrieval.lexical_index is off)';

async function removeUnusedIndex(root) {
  const indexPath = memoryPaths(root).index;
  let existed = false;
  try {
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      try {
        await unlink(`${indexPath}${suffix}`);
        if (suffix === '') existed = true;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  } catch (error) {
    return {
      step: maintenanceStep('index', 'failed', `could not remove the unused lexical index: ${error.message.split('\n')[0]}`),
      items: [],
    };
  }
  if (existed) return { step: maintenanceStep('index', 'removed', UNUSED_INDEX_REPORT), items: [] };
  return { step: maintenanceStep('index', 'skipped', 'retrieval.lexical_index is off'), items: [] };
}

// Embeds accepted records when semantic judgement is on, so the pre-tool-use
// hook's cache-only semantic guard can run. `step` is null when it is off.
export async function embeddingsStep(root, policy, ledger, { env = process.env, fetchImpl, deadline = null } = {}) {
  const warm = await warmSemanticCache(root, policy, { env, fetchImpl, ledger, deadline });
  if (warm.status === 'off') return { step: null, items: [], warm };
  return { step: maintenanceStep('embeddings', warm.status === 'used' ? 'warm' : 'failed', warm.detail), items: [], warm };
}

// Writes the projections, or with `check` compares them with the ledger.
export async function projectionsStep(root, ledger, { check = false } = {}) {
  if (!check) {
    const written = await writeMemoryProjections(root, ledger);
    return { step: maintenanceStep('projections', 'written', `${written.length} file(s)`), items: [] };
  }
  const stale = await findStaleProjections(root, ledger);
  return {
    step: maintenanceStep('projections', stale.length === 0 ? 'current' : 'out of date', stale.map((item) => `${item.filename} ${item.state}`).join(', ')),
    items: stale.length > 0
      ? [{ severity: 'problem', code: 'projections_stale', count: stale.length, message: `projection files differ from the ledger; run ${cliName()} project docs` }]
      : [],
  };
}

// One maintenance pass: validate, rebuild the index and projections, check
// docs drift, and build the health report. With `check`, nothing is written:
// the index is skipped and projections are compared instead of rewritten.
// Invalid memory is an error (ok: false). Problems found are a result:
// `problems` counts problem-severity action items. `mnema upkeep`
// (upkeep.mjs) runs the same steps plus recheck, auto-review, doc blocks,
// compaction, and the digest.
export async function runMaintenance(root, { check = false, asOf, now: clock } = {}) {
  const time = resolveAsOf(asOf, clock);
  if (!time.ok) return time;

  let memory = await loadValidatedMemory(root);
  if (!memory.ok) return memory;

  const steps = [maintenanceStep('validate', 'ok', `${memory.ledger.length} ledger record(s), ${memory.inbox.length} inbox candidate(s), policy ${memory.policySource}`)];
  const extraItems = [];
  const add = (result) => {
    if (result.step) steps.push(result.step);
    extraItems.push(...result.items);
  };

  // Freshness first, so projections below carry the current labels.
  const freshness = await freshnessCheckStep(root, memory, { check, now: time.now });
  if (!freshness.ok) return freshness;
  add(freshness);
  if (freshness.written) {
    memory = await loadValidatedMemory(root);
    if (!memory.ok) return memory;
  }

  if (check) steps.push(maintenanceStep('index', 'skipped', 'check mode writes nothing'));
  else add(await indexStep(root, [...memory.ledger, ...memory.inbox], { enabled: lexicalIndexEnabled(memory.policy) }));

  // Listed only when semantic judgement is on.
  if (!check) add(await embeddingsStep(root, memory.policy, memory.ledger));

  add(await projectionsStep(root, memory.ledger, { check }));

  const report = await memoryReport(root, { asOf, now: time.now });
  if (!report.ok) return report;
  const payload = reportPayload(report);
  steps.push(maintenanceStep('docs drift', payload.docs_drift.drift ? 'drift' : 'no drift', `${payload.docs_drift.docs.length} doc file(s)`));
  if (check) steps.push(maintenanceStep('report', 'built', 'not written in check mode'));
  else {
    await writeReportHtml(root, payload);
    steps.push(maintenanceStep('report', 'written', `${storeDirPosix()}/projections/${REPORT_HTML_FILENAME}`));
  }

  const actionItems = [...extraItems.filter((item) => item.severity === 'problem'), ...payload.action_items, ...extraItems.filter((item) => item.severity !== 'problem')];
  const result = {
    check,
    status: reportStatus(actionItems),
    problems: actionItems.filter((item) => item.severity === 'problem').length,
    steps,
    action_items: actionItems,
    report: payload,
  };
  return { ok: true, ...result, text: renderMaintenance(result) };
}

// Embeds every current accepted record into the embedding cache, so the
// pre-tool-use hook's cache-only semantic guard finds their vectors
// (`mnema embeddings warm`, and the upkeep embeddings step). Invalid memory
// is an error; semantic judgement being off is a result (`status: 'off'`). A
// provider failure is `ok: false` with `status: 'failed'`, the provider's
// error and a hint (a warm never falls back to the local provider; see
// warmSemanticCache), and a `diagnostics` entry so the CLI exits non-zero.
export async function warmEmbeddings(root, { env = process.env, fetchImpl, deadline = null } = {}) {
  const ledger = await loadValidatedLedger(root);
  if (!ledger.ok) return ledger;
  const policy = await loadPolicy(root);
  if (!policy.ok) return policy;
  const warm = await warmSemanticCache(root, policy.policy, { env, fetchImpl, ledger: ledger.records.map(withoutReadTimeLabels), deadline });
  const { ok, ...result } = warm;
  const text = {
    off: `Embeddings not warmed: semantic judgement is off (${warm.detail}).\n`,
    used: `Embeddings warm (${warm.detail}; cache ${storeDirPosix()}/cache/embeddings/).\n`,
    failed: `Embeddings not warmed: the provider failed (${warm.detail}).\n`,
  }[warm.status];
  if (!ok) return { ok: false, ...result, diagnostics: [diagnostic('embeddings.warm_failed', 'retrieval.adapters.embeddings', warm.detail)], text };
  return { ok: true, ...result, text };
}

// Plans compaction of old superseded, rejected, and expired records and, unless
// `dryRun`, writes the summaries to projections/compacted-history.{jsonl,md}.
// With `apply: true`, archives eligible records out of events.jsonl and rebuilds
// freshness, projections, and SQLite index.
export async function compactMemory(root, { apply = false, purgeDocFacts = false, dryRun = false, asOf, now: clock, env = process.env } = {}) {
  if (apply) {
    return compactApply(root, {
      purgeDocFacts: Boolean(purgeDocFacts),
      dryRun: Boolean(dryRun),
      asOf,
      now: clock ?? new Date(),
      env,
    });
  }

  const time = resolveAsOf(asOf, clock);
  if (!time.ok) return time;

  const memory = await loadValidatedMemory(root);
  if (!memory.ok) return memory;

  const plan = planCompaction(memory.ledger, { now: time.now, afterDays: memory.config.compact_after_days });
  const written = [];
  if (!dryRun) {
    written.push(await writeProjectionFile(root, COMPACTION_FILENAMES.jsonl, renderCompactionJsonl(plan)));
    written.push(await writeProjectionFile(root, COMPACTION_FILENAMES.markdown, renderCompactionMarkdown(plan)));
  }
  const files = Object.values(COMPACTION_FILENAMES).map((name) => `${storeDirPosix()}/projections/${name}`);
  const text = [
    renderCompactionMarkdown(plan).trimEnd(),
    '',
    dryRun ? `Dry run: nothing written. Without --dry-run this writes ${files.join(' and ')}.` : `Wrote ${files.join(' and ')}. events.jsonl was not changed.`,
    '',
  ].join('\n');
  return { ok: true, dry_run: dryRun, ...plan, written: written.length > 0 ? files : [], text };
}

// Exports validated memory as a bundle directory. CLI only.
export async function exportMemory(root, outDir, { now = new Date() } = {}) {
  if (typeof outDir !== 'string' || outDir.trim() === '') {
    return failure([diagnostic('input.required', 'out', 'export requires an output directory')]);
  }
  const memory = await loadValidatedMemory(root);
  if (!memory.ok) return memory;

  const result = await writeMemoryBundle(root, outDir, { now });
  if (!result.ok) return result;
  const lines = [
    `Exported project memory bundle to ${outDir}.`,
    ...result.manifest.files.map((file) => `- ${file.path}: ${file.bytes} byte(s)${file.records === undefined ? '' : `, ${file.records} record(s)`}, sha256 ${file.sha256}`),
    'Excluded: cache/ and projections/ (regenerate with mnema maintain).',
    '',
  ];
  return { ok: true, path: result.path, manifest: result.manifest, text: lines.join('\n') };
}

// Imports a bundle directory into the project. CLI only.
export async function importMemory(root, bundleDir, { dryRun = false } = {}) {
  if (typeof bundleDir !== 'string' || bundleDir.trim() === '') {
    return failure([diagnostic('input.required', 'bundle', 'import bundle requires a bundle directory')]);
  }
  const result = await importMemoryBundle(root, bundleDir, { dryRun });
  if (!result.ok) return result;
  const lines = [
    `${dryRun ? 'Checked' : 'Imported'} bundle ${bundleDir}: checksums verified, ${result.records.events} ledger record(s) and ${result.records.inbox} inbox candidate(s) valid.`,
    ...(result.records.archive + result.records.archive_skipped > 0
      ? [`Archived records: ${result.records.archive}${result.records.archive_skipped > 0 ? `, and ${result.records.archive_skipped} unreadable line(s) left out` : ''}.`]
      : []),
    ...Object.entries(result.files).map(([file, state]) => `- ${file}: ${dryRun && state !== 'unchanged' && state !== 'kept_existing' ? `would be ${state}` : state.replace('_', ' ')}`),
    dryRun ? 'Dry run: nothing written.' : 'Run mnema maintain to rebuild the index and projections.',
    '',
  ];
  return { ok: true, ...result, text: lines.join('\n') };
}
