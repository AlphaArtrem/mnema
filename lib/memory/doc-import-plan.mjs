// `mnema import docs --plan` and `mnema scaffold adopt-existing --plan`:
// what adopting a running project would cost, before anything is spent.
//
// A pilot started an import with no idea it would produce 6,610 candidates and
// need thousands of AI calls, and ran out of quota half way. The plan answers
// the questions that import could not: how many docs of each class, how many
// candidates the rule pass yields, how many AI calls extraction and review
// would make, which provider would make them, and roughly how long that takes.
//
// It reads and computes only. It writes nothing (no coverage, archive index,
// cache, or log), makes no model call, and uses no network: the deterministic
// rule pass is the same code a real import runs (extractDocFacts), and the AI
// numbers are counted from the same chunking and batching a real run uses
// (buildChunks through extractDocFacts' plan mode, splitIntoBatches) and the
// same verbatim check auto-review uses to skip the reviewer. What it
// cannot know is what AI extraction would add: those candidates are not
// counted, and the report says so.
import { stat } from 'node:fs/promises';
import { loadPolicy } from './policy.mjs';
import { normalizeAutoReviewConfig } from './auto-review-config.mjs';
import { riskTier } from './auto-review.mjs';
import { citedDocPaths, isRuleExtractedDocFact, isVerbatimStatement } from './verbatim-facts.mjs';
import { normalizeContextConfig } from './context-config.mjs';
import { normalizeDocImportConfig } from './doc-import-config.mjs';
import { normalizeReconcileConfig } from './reconcile-config.mjs';
import { normalizeUpkeepConfig } from './upkeep-config.mjs';
import { machineContext } from './ai-config.mjs';
import { resolveAiReviewer } from './ai-resolve.mjs';
import { providerAvailability, readAiHealth } from './ai-health.mjs';
import { readDocCoverage } from './doc-coverage.mjs';
import { docFiles } from './doc-import.mjs';
import { buildArchiveChunks, ARCHIVE_LIMITS } from './archive-index.mjs';
import { splitIntoBatches } from './batch-review.mjs';
import { fileLines, normalizeText, parseFileRef, readRootFile } from './evidence-verify.mjs';
import { appendImportCandidates, partitionValidCandidates } from './operations.mjs';
import { currentAcceptedRecords } from './search.mjs';
import { memoryPaths, readMemoryCorpus } from './store.mjs';
import { extractDocFacts, importDocPlaceholders } from './importers/docs.mjs';
import { readProjectFile } from './importers/common.mjs';
import { cliName } from './layout.mjs';

// A typical call: a headless CLI answer to a few hundred lines of context took
// about this long in the pilot. The configured timeouts give the upper bound.
export const TYPICAL_CALL_SECONDS = 20;
const CLI_PROVIDERS = new Set(['claude-cli', 'codex-cli']);
// Truncated docs and unavailable-tier lines shown in the text report.
const TEXT_LIST_LIMIT = 5;

function failure(diagnostics) {
  return { ok: false, diagnostics };
}

// Whether memory has a ledger yet: a plan on a project that has none (the
// scaffold's) has nothing to deduplicate against, and must not create one.
async function memoryExists(root) {
  try {
    return (await stat(memoryPaths(root).events)).isFile();
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

const sum = (items, pick) => items.reduce((total, item) => total + pick(item), 0);
const ceilDiv = (count, size) => (count > 0 ? Math.ceil(count / size) : 0);

// The accepted records exact duplicates are judged against, as the review's
// duplicate stage keys them (type, scope, normalized statement). Empty before
// memory exists.
async function acceptedKeys(root, initialized) {
  if (!initialized) return { ok: true, keys: new Set() };
  const corpus = await readMemoryCorpus(root);
  if (corpus.diagnostics.length > 0) return failure(corpus.diagnostics);
  const keys = new Set(currentAcceptedRecords(corpus.records).map((record) => `${record.type}\0${record.scope}\0${normalizeText(record.statement).toLowerCase()}`));
  return { ok: true, keys };
}

// The candidates a real import would add, without writing them. With memory
// initialised this is appendImportCandidates' own dry run (ids already in the
// ledger or inbox are dropped); before that there is nothing to deduplicate.
async function wouldAppend(root, records, initialized) {
  if (!initialized) {
    const { valid, invalid } = partitionValidCandidates(records);
    return { ok: true, records: valid, invalid, duplicates: 0 };
  }
  const added = await appendImportCandidates(root, records, { dryRun: true, reanchor: false });
  if (!added.ok) return added;
  return { ok: true, records: added.records, invalid: added.invalid, duplicates: added.duplicates };
}

// Reviewer calls for the candidates that need the AI path, packed like
// auto-review does: per doc, in line order, one call per batch of up to
// `batchSize` candidates whose shared text fits `maxChars`; a candidate left
// alone (a batch of one, a range that does not fit, an unreadable doc) one
// call of its own.
async function countReviewCalls(root, pending, { batchSize, maxChars }) {
  const groups = new Map();
  let calls = 0;
  for (const record of pending) {
    const ref = parseFileRef(record.evidence?.[0]?.ref);
    if (!ref || ref.start === null) {
      calls += 1;
      continue;
    }
    const group = groups.get(ref.path) ?? { path: ref.path, members: [] };
    group.members.push({ start: ref.start, end: ref.end, section: record.section ?? null });
    groups.set(ref.path, group);
  }
  for (const group of groups.values()) {
    const read = await readRootFile(root, group.path);
    if (read.problem) {
      calls += group.members.length;
      continue;
    }
    const { batches, singles } = splitIntoBatches(fileLines(read.text), group.members, { batchSize, maxChars });
    calls += batches.length + singles.length;
  }
  return calls;
}

// The rule-read facts auto-review accepts on a verbatim check, with no
// reviewer call (auto_review.verbatim_without_ai): low risk, and the statement
// is the cited text. Evidence is taken as verified: the rule pass only drafts
// quotes it found in the lines it cites.
async function verbatimFacts(root, records, { review, policy }) {
  if (!review.verbatim_without_ai) return [];
  const docs = new Map();
  const found = [];
  for (const record of records) {
    if (!isRuleExtractedDocFact(record) || riskTier(record, policy, review).tier !== 'low') continue;
    for (const path of citedDocPaths(record)) {
      if (!docs.has(path)) {
        const read = await readRootFile(root, path);
        docs.set(path, read.problem ? null : fileLines(read.text));
      }
    }
    if (isVerbatimStatement(record, (path) => docs.get(path) ?? null)) found.push(record);
  }
  return found;
}

// Indexed archive chunks of the archive-class docs, counted the way the index
// builds them (archive-index.mjs); a doc over the size cap is not indexed.
async function archiveChunkCount(root, archiveDocs) {
  let chunks = 0;
  for (const doc of archiveDocs) {
    const text = await readProjectFile(root, doc);
    if (Buffer.byteLength(text) > ARCHIVE_LIMITS.docBytes) continue;
    chunks += buildArchiveChunks(doc, text.split(/\r?\n/), { docSha: '' }).length;
  }
  return chunks;
}

// The provider `auto_review.ai` resolves to now and whether it may be asked,
// read-only (ai-resolve.mjs, ai-health.mjs). A cooldown the project recorded
// shows as unavailable with its `until`.
async function providerPlan(root, ai, { env, context }) {
  const machine = context ?? machineContext({ env });
  const resolved = await resolveAiReviewer(ai, { context: machine, root });
  const status = providerAvailability(await readAiHealth(root), resolved.provider, machine.now());
  const available = resolved.provider !== 'none' && status.available;
  return {
    provider: resolved.provider,
    via: resolved.via,
    available,
    until: status.available ? null : status.until,
    unavailable_class: status.available ? null : status.class,
    skipped: resolved.skipped.map(({ provider, class: failureClass, until }) => ({ provider, class: failureClass, until })),
    exhausted: Boolean(resolved.exhausted),
  };
}

// Plans the adoption import for `root`. Options: paths, include, exclude (as
// for `import docs`), skip (paths never imported), policy (a policy object to
// plan against instead of the project's policy.yaml; the scaffold passes the
// one it would write), env, context (a machineContext, tests), now. Returns
// { ok, plan } or { ok: false, diagnostics }. Nothing is written.
export async function planDocImport(root, { paths = [], include = [], exclude = [], skip = [], policy = null, env = process.env, context, now = new Date() } = {}) {
  let rawPolicy = policy;
  if (!rawPolicy) {
    const loaded = await loadPolicy(root);
    if (!loaded.ok) return loaded;
    rawPolicy = loaded.policy;
  }
  const config = normalizeDocImportConfig(rawPolicy.doc_import);
  const review = normalizeAutoReviewConfig(rawPolicy.auto_review);
  const reconcile = normalizeReconcileConfig(rawPolicy.reconcile);
  const upkeep = rawPolicy.upkeep === undefined ? null : normalizeUpkeepConfig(rawPolicy.upkeep);
  const coverage = await readDocCoverage(root);
  // max_new_docs is a safety stop for a real run; a plan reports it as a
  // warning instead, because "how big is this" is what it is for.
  const chosen = await docFiles(root, paths, coverage, {
    resumeOnly: false,
    skip,
    include,
    exclude,
    globs: normalizeContextConfig(rawPolicy.context).human_docs,
    classes: config.classes,
    maxNewDocs: null,
  });
  if (!chosen.ok) return chosen;

  const placeholder = config.mode === 'placeholder';
  const providerInfo = await providerPlan(root, review.ai, { env, context });
  // The policy decides whether AI is used at all (`auto_review.ai.provider:
  // none` and `doc_import.ai: off` are opt-outs); whether a provider is
  // reachable on this machine is reported next to the numbers.
  const aiPolicyOn = review.ai.provider !== 'none';
  const extractionOn = aiPolicyOn && config.ai !== 'off' && !placeholder;
  const reviewOn = aiPolicyOn;

  // A stand-in reviewer: plan mode only reads its provider name.
  const stub = { provider: providerInfo.provider, calls: 0, failures: {}, providersUsed: [] };
  const extracted = await extractDocFacts(root, chosen.files, {
    config: { ...config, max_docs_per_run: Number.POSITIVE_INFINITY },
    reviewer: extractionOn ? stub : null,
    aiOff: !extractionOn,
    coverage,
    plan: true,
    classes: chosen.classes,
    now,
  });

  const initialized = await memoryExists(root);
  const accepted = await acceptedKeys(root, initialized);
  if (!accepted.ok) return accepted;
  const records = placeholder
    ? await importDocPlaceholders(root, chosen.files.filter((file) => chosen.classes[file] === 'default'), { now })
    : extracted.records;
  const added = await wouldAppend(root, records, initialized);
  if (!added.ok) return added;

  // Which of those candidates the review settles without a model call.
  const trusted = added.records.filter((record) => record.trusted);
  const duplicates = added.records.filter((record) => !record.trusted && accepted.keys.has(`${record.type}\0${record.scope}\0${normalizeText(record.statement).toLowerCase()}`));
  const verbatim = reviewOn ? await verbatimFacts(root, added.records.filter((record) => !record.trusted && !duplicates.includes(record)), { review, policy: rawPolicy }) : [];
  const settled = new Set([...trusted, ...duplicates, ...verbatim]);
  const needAi = added.records.filter((record) => !settled.has(record));
  const reviewCalls = reviewOn ? await countReviewCalls(root, needAi, { batchSize: review.ai.batch_size, maxChars: review.ai.batch_max_chars }) : 0;

  const extractedDocs = extracted.docs.filter((doc) => doc.state === 'extracted');
  const extractionCalls = extractionOn ? extracted.totals.ai_planned_calls : 0;
  const extractionRuns = extractionCalls > 0
    ? Math.max(ceilDiv(extractionCalls, config.max_ai_calls_per_run), ceilDiv(extractedDocs.length, config.max_docs_per_run))
    : 0;
  const reviewRuns = ceilDiv(reviewCalls, review.ai.max_reviews_per_run);
  const reviewRounds = ceilDiv(reviewCalls, review.ai.concurrency);
  const totalCalls = extractionCalls + reviewCalls;

  const reviewTimeoutMs = CLI_PROVIDERS.has(providerInfo.provider) ? review.ai.cli_timeout_ms : review.ai.timeout_ms;
  const byClass = (name) => chosen.files.filter((file) => chosen.classes[file] === name);
  const archiveChunks = await archiveChunkCount(root, extracted.archive_docs);
  const trustedDocs = new Set(trusted.map((record) => record.trusted.doc));
  const warnings = [];
  if (chosen.selection.new_docs > config.max_new_docs) {
    warnings.push(`${chosen.selection.new_docs} doc(s) are new to memory, over doc_import.max_new_docs (${config.max_new_docs}): a real import stops until you name the docs, narrow them with --include, or raise the cap.`);
  }
  for (const item of added.invalid) warnings.push(`candidate ${item.id} is invalid (${item.codes.join(', ')}) and would be skipped.`);

  return {
    ok: true,
    plan: {
      docs: {
        default: { docs: byClass('default').length, candidates: added.records.length },
        archive: { docs: byClass('archive').length, chunks: archiveChunks },
        transient: { docs: byClass('transient').length },
        trusted: { docs: trustedDocs.size, facts: trusted.length },
      },
      candidates: added.records.length,
      archive_chunks: archiveChunks,
      truncated: extractedDocs.filter((doc) => doc.truncated).map((doc) => ({ doc: doc.path, at_line: doc.truncated.at_line, cap: doc.truncated.cap })),
      ai: {
        extraction_calls: extractionCalls,
        review_calls: reviewCalls,
        total_calls: totalCalls,
        runs_needed: extractionRuns + reviewRuns,
        extraction_runs: extractionRuns,
        review_runs: reviewRuns,
        review_candidates: reviewOn ? needAi.length : 0,
        deterministic: { trusted: trusted.length, duplicates: duplicates.length, verbatim: verbatim.length },
        batch_size: review.ai.batch_size,
        batch_max_chars: review.ai.batch_max_chars,
        max_ai_calls_per_run: config.max_ai_calls_per_run,
        max_reviews_per_run: review.ai.max_reviews_per_run,
        concurrency: review.ai.concurrency,
        // The live-state pass that closes every AI import run (reconcile.mjs):
        // up to this many more calls per run, not part of the totals above
        // because how many it makes depends on what memory holds by then.
        reconcile_calls_max: extractionOn && reconcile.ai === 'auto' ? reconcile.max_checks_per_run + reconcile.max_gap_extractions : 0,
        enabled: aiPolicyOn,
        upkeep: upkeep && upkeep.enabled ? { nightly: true, time: upkeep.time } : null,
        ...providerInfo,
      },
      // Review calls run `concurrency` at a time (auto-review.mjs), so they
      // take that many times less; extraction calls run one after another.
      estimate: {
        typical_seconds: (extractionCalls + reviewRounds) * TYPICAL_CALL_SECONDS,
        max_seconds: Math.round((extractionCalls * config.ai_timeout_ms + reviewRounds * reviewTimeoutMs) / 1000),
      },
      selection: {
        docs: chosen.files.length,
        new_docs: chosen.selection.new_docs,
        unchanged: extracted.totals.unchanged,
      },
      invalid: added.invalid.length,
      duplicates: added.duplicates,
      warnings,
    },
  };
}

function describeDuration(seconds) {
  if (seconds < 90) return `${seconds} s`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} min`;
  return `${(seconds / 3600).toFixed(1)} h`;
}

function describeProvider(ai) {
  if (!ai.enabled) return 'none (auto_review.ai.provider is none: no AI step runs; machine checks only)';
  if (ai.provider === 'none') return `none usable on this machine (\`${cliName()} ai status\` says why): the AI steps would not run until one is set up`;
  const skipped = ai.skipped.filter((item) => item.provider !== ai.provider).map((item) => `${item.provider} unavailable until ${item.until} (${item.class})`);
  const base = `${ai.provider}${ai.via === 'auto' ? ' (auto)' : ''}${skipped.length > 0 ? `, after ${skipped.join('; ')}` : ''}`;
  return ai.available ? `${base}, available` : `${base}, UNAVAILABLE until ${ai.until} (${ai.unavailable_class}); \`${cliName()} ai reset ${ai.provider}\` asks again now`;
}

// The text report: short, ending in the one action. `proceed` is that action's
// wording (it differs between the importer and the scaffold).
export function renderDocImportPlan(plan, { proceed = `Run \`${cliName()} import docs\` to proceed.`, note = null } = {}) {
  const { docs, ai, estimate } = plan;
  const lines = [
    '# Adoption Plan (estimates: nothing written, no AI call made)',
    '',
    `${plan.selection.docs} doc(s) selected, ${plan.selection.new_docs} new to memory, ${plan.selection.unchanged} unchanged.`,
    `- default: ${docs.default.docs} doc(s), ${docs.default.candidates} expected candidate(s) from the rules${docs.trusted.facts > 0 ? `, ${docs.trusted.facts} of them trusted-section facts (${docs.trusted.docs} doc(s))` : ''}`,
    `- archive: ${docs.archive.docs} doc(s), ${docs.archive.chunks} dated chunk(s) indexed, no candidates`,
    `- transient: ${docs.transient.docs} doc(s) skipped`,
  ];
  for (const item of plan.truncated.slice(0, TEXT_LIST_LIMIT)) lines.push(`- truncated: \`${item.doc}\` at line ${item.at_line} (cap ${item.cap}); facts after it are not read`);
  if (plan.truncated.length > TEXT_LIST_LIMIT) lines.push(`- ...and ${plan.truncated.length - TEXT_LIST_LIMIT} more truncated doc(s)`);
  for (const warning of plan.warnings.slice(0, TEXT_LIST_LIMIT)) lines.push(`- warning: ${warning}`);
  lines.push(
    '',
    `AI extraction: ${ai.extraction_calls} chunk(s) = ${ai.extraction_calls} call(s) (${ai.max_ai_calls_per_run} per run). Candidates it would add are not counted.`,
    `AI review: ${ai.review_candidates} candidate(s) need it (${ai.deterministic.trusted} trusted, ${ai.deterministic.verbatim} verbatim rule fact(s) and ${ai.deterministic.duplicates} duplicate(s) are decided without AI) = ${ai.review_calls} call(s) at batch_size ${ai.batch_size} (${ai.max_reviews_per_run} per run), up to ${ai.concurrency} at a time.`,
    `Total: ${ai.total_calls} AI call(s) = ${ai.runs_needed} run(s)${ai.upkeep ? `; with nightly upkeep that is about ${ai.runs_needed} night(s) unattended` : ''}.`,
    `Provider: ${describeProvider(ai)}.`,
    `Time (rough): about ${describeDuration(estimate.typical_seconds)} at a typical ${TYPICAL_CALL_SECONDS} s per call; at most ${describeDuration(estimate.max_seconds)} at the configured timeouts.`,
  );
  if (ai.reconcile_calls_max > 0) lines.push(`Each AI import run also ends with a live-state pass of up to ${ai.reconcile_calls_max} more call(s) (reconcile.max_checks_per_run + max_gap_extractions); not in the total.`);
  if (note) lines.push(note);
  lines.push('', proceed, '');
  return lines.join('\n');
}

export function docImportPlanPayload(result) {
  return result.plan;
}
