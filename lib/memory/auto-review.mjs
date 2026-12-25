// Automatic review of inbox candidates (`mnema review auto`) and the
// escalation digest (`mnema review digest`).
//
// Each unreviewed candidate goes through five stages, in order, stopping at
// the first one that decides:
//
//   schema      schema and redaction checks            fail -> escalate
//   reanchor    move cited line numbers to where the   never decides
//               quote is now (reanchor.mjs)
//   evidence    machine verification of every entry    any contradicted -> reject;
//                                                      none verified -> escalate
//   duplicates  against current accepted memory        exact duplicate -> merge;
//                                                      conflict -> escalate;
//               then, when semantic judgement is on    near-duplicate -> merge
//               (semantic.mjs)                         (AI-confirmed, or high
//                                                      lexical+semantic agreement);
//                                                      unconfirmed near-duplicate or
//                                                      similar subject with a
//                                                      different claim -> escalate
//   trusted     only for a record from a trusted       still current -> accept, no
//               live-state section (trusted-sections)  reviewer call, any risk tier;
//                                                      otherwise the mark is dropped
//                                                      and the stages below decide
//   risk        tier from the policy                   low or high
//   ai          optional reviewer (untrusted)          see below
//
// Decision rule after the machine stages pass:
// - low risk: accept when no AI reviewer is configured, or when it answers
//   "supports"; anything else escalates. Imported inventory (script
//   inventory, commit artifacts) with all evidence verified is accepted
//   without a reviewer call when auto_review.inventory_without_ai is on.
// - high risk: accept only when the AI reviewer (escalation model) answers
//   "supports" with confidence >= the acceptance threshold; with no AI
//   reviewer, or any other answer or failure, escalate. The threshold is
//   auto_review.verified_evidence_min_confidence when every evidence entry was
//   machine-verified and auto_review.high_risk_min_confidence otherwise.
//
// Every decision is written through review.mjs as a normal review outcome with
// reviewer `auto`, the stage results, the model id, and the evidence
// verification (fingerprints included). Accept, reject, and merge land in
// events.jsonl and stay reversible with supersede and reject. Escalation keeps
// the candidate in the inbox with review state needs-human, which is what the
// digest lists. A re-run skips escalated candidates whose inputs have not
// changed, so repeated runs are idempotent.
//
// Order: candidates that need no reviewer call at all are decided first and
// counted apart, because they are free and cannot starve anything: trusted
// facts and imported inventory (mayAcceptWithoutAi), and any candidate whose
// quote is gone, that exactly duplicates accepted memory, or that is a
// low-risk rule fact stating its cited text verbatim (verbatim-facts.mjs; all
// found by a deterministic scan, deterministicOnly in decideCandidate). That path has its
// own cap, auto_review.free_limit, not `limit`. The rest are reviewed by value
// (auto_review.priority: corrections, trusted and live-state facts, type tier,
// source, then the newest source doc first), never oldest-first, so imported
// inventory never starves the traps and invariants behind it. A reviewer call that the run's time box would cut short is not made, and
// one the time box did cut short defers the candidate to the next run instead
// of escalating it. Each decision records
// its own time (`reviewed_at` is the run start plus the elapsed time) and its
// duration (`elapsed_ms`, and `ai_ms` for the reviewer call).
//
// Batched review (Phase 35.6, batch-review.mjs): candidates that cite lines of
// the same doc (auto_review.ai.batch_size, default 25; 1 turns it off) do not
// call the reviewer as they are reached. Their machine stages run in queue
// order as usual and each is parked at the reviewer stage ('needs_ai'); after
// the loop each doc's parked candidates are packed in line order into batches
// of up to batch_size whose shared text stays within ai.batch_max_chars, one
// call per batch, and each candidate is finished with its own verdict, its own
// tier's threshold, and the same apply-time check as any decision. A candidate
// the batch gave no valid verdict for is reviewed alone (one call each, from
// the same budget); an unavailable provider defers the whole batch and every
// batch after it. A candidate alone in its batch keeps the per-candidate path.
//
// Parallel calls (Phase 36.8): those calls, and the one-by-one fallbacks a
// batch triggers, run with at most auto_review.ai.concurrency (default 3) in
// flight, so a long adoption is not a queue of 60 to 115 second calls. Only the
// provider calls overlap. Each call reserves its place in the run's budget
// before it starts, and checks the time box and the provider's state then; a
// provider found unavailable stops every call that has not started. Results
// are applied in queue order, one at a time, under the same apply-time check as
// any decision, so the decisions are those of a one-at-a-time run
// (ordered-pool.mjs). concurrency 1 is that run.
//
// After a result or decision is accepted, open questions it may answer are
// found by similarity and closed only when the AI reviewer (escalation model)
// confirms with confidence >= semantic.close_min_confidence: a retired
// `supersession` tombstone with reviewer `auto` and decision `close`.
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { atomicWriteFile } from './atomic-file.mjs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { memoryPaths, readMemoryInbox, readMemoryLedger } from './store.mjs';
import { acquireRunLock, runLockIsHeld } from './lock.mjs';
import { validateMemoryRecord, validateMemoryRecords } from './validate.mjs';
import { loadPolicy } from './policy.mjs';
import { ALWAYS_HIGH_RISK_TYPES, compareReviewPriority, isImportedCommitArtifact, isImportedScriptInventory, isLegacyScriptPlaceholder, normalizeAutoReviewConfig } from './auto-review-config.mjs';
import {
  BRANCH_COMPARE_MS,
  createBranchMergeCache,
  createGitRunner,
  fileLines,
  normalizeText,
  parseFileRef,
  readRootFile,
  readsOutsideRoot,
  storedVerification,
  verificationCounts,
  verifyRecordEvidence,
} from './evidence-verify.mjs';
import { buildReviewRequest, createAiReviewer } from './ai-reviewer.mjs';
import { reviewBatch, splitIntoBatches } from './batch-review.mjs';
import { createLimiter, runOrdered } from './ordered-pool.mjs';
import { citedDocPaths, isRuleExtractedDocFact, isVerbatimStatement } from './verbatim-facts.mjs';
import { describeProviderSwitch, summarizeProviders, summarizeUnavailable } from './ai-health.mjs';
import { createReanchorContext, describeMoves, reanchorEvidence } from './reanchor.mjs';
import { normalizeDocImportConfig } from './doc-import-config.mjs';
import { recheckTrusted, trustedEntriesFor } from './trusted-sections.mjs';
import { recordGuardOutcome } from './guard.mjs';
import { loadCandidateRecency } from './review-recency.mjs';
import { correctingCandidateIds, findMemoryConflicts, MEMORY_DATA_NOTICE } from './projections.mjs';
import { currentAcceptedRecords, searchMemoryRecords, sortMemoryRecords } from './search.mjs';
import { EXISTS_ONLY_REASONS } from './schema.mjs';
import { readHookState } from './hook-state.mjs';
import { currentFingerprint, downProvider, quietDecision, writeQuietState } from './auto-review-quiet.mjs';
import { docClass } from './doc-scan.mjs';
import { foldFreshness, loadFreshnessEvents, reviewerCallFailed } from './freshness-state.mjs';
import {
  applyAutoReview,
  candidateContentHash,
  demoteTrustedCandidate,
  escalateCandidate,
  mergeCandidateIntoRecord,
  projectReviewQueue,
  reanchorCandidateEvidence,
  retireAcceptedRecord,
} from './review.mjs';
import { buildQuestionClosure, findClosableQuestions, lexicalAgreement, openSemantic, prefetchCandidateVectors, semanticDuplicateCheck, valuesDiffer, warmSemanticCache } from './semantic.mjs';
import { normalizeSemanticConfig } from './semantic-config.mjs';
import { cliName, storeDirPosix } from './layout.mjs';

export const REVIEW_DIGEST_FILENAME = 'review-digest.md';
export const AUTO_REVIEW_LOCK_FILENAME = 'auto-review.lock';
export const DEFAULT_DIGEST_DAYS = 7;

const RELATED_LIMIT = 5;
// The rarest terms of a candidate's subject and statement that find its
// related records: they decide the ranking, and the full statement as a
// query matched most of a large ledger (seconds per candidate).
const RELATED_QUERY_TERMS = 12;
const DETAIL_CHARS = 300;
const DIGEST_REJECTED_LIMIT = 10;
const CLI_PATH = fileURLToPath(new URL('../../bin/mnema.mjs', import.meta.url));
// Least time left in the run's time box worth starting a reviewer call with:
// a headless CLI starts a whole agent session; an HTTP call is quicker.
export const MIN_AI_CALL_MS = Object.freeze({ cli: 15000, http: 3000 });
// A failed call that ends this close to the deadline was cut short by it.
const DEADLINE_SLACK_MS = 250;

function diagnostic(code, path, message) {
  return { code, path, message };
}

function failure(diagnostics) {
  return { ok: false, diagnostics };
}

function isoSeconds(date) {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// One line of at most `limit` characters, as validate.mjs requires for
// review text. Shared with the freshness recheck.
export function oneLine(text, limit = DETAIL_CHARS) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim() || 'no detail';
  return value.length > limit ? `${value.slice(0, limit - 3)}...` : value;
}

export function stage(name, status, detail) {
  return { stage: name, status, detail: oneLine(detail) };
}

// ---------------------------------------------------------------------------
// Inputs

async function loadInputs(root) {
  const ledger = await readMemoryLedger(root);
  if (ledger.diagnostics.length > 0) return failure(ledger.diagnostics);
  const ledgerIssues = validateMemoryRecords(ledger.records);
  if (ledgerIssues.length > 0) return failure(ledgerIssues);
  const inbox = await readMemoryInbox(root);
  if (inbox.diagnostics.length > 0) return failure(inbox.diagnostics);
  const policy = await loadPolicy(root);
  if (!policy.ok) return policy;
  return { ok: true, ledger: ledger.records, inbox: inbox.records, policy: policy.policy };
}

// What a decision depends on besides the ledger: the candidate itself and the
// reviewer settings. An escalated candidate is re-reviewed only when this
// changes (an edit, a new provider or model, a new tier table).
// `semantic` (the embeddings provider key and thresholds, or null) is part of
// the context only when semantic judgement is on.
export function reviewInputHash(candidate, config, provider, semantic = null) {
  const { review: _review, ...content } = candidate;
  const context = {
    provider,
    model: config.ai.model,
    escalation_model: config.ai.escalation_model,
    low_risk_types: config.low_risk_types,
    low_risk_commit_artifacts: config.low_risk_commit_artifacts,
    min_confidence: config.min_confidence,
    high_risk_min_confidence: config.high_risk_min_confidence,
    verified_evidence_min_confidence: config.verified_evidence_min_confidence,
    ...(semantic ? { semantic } : {}),
  };
  return `sha256:${createHash('sha256').update(JSON.stringify({ content, context }), 'utf8').digest('hex')}`;
}

function needsReview(candidate, hash) {
  if (candidate.status !== 'candidate') return false;
  const review = candidate.review ?? {};
  if (review.state === 'unreviewed') return true;
  return review.reviewed_by === 'auto' && review.state === 'needs-human' && review.auto_review?.input_hash !== hash;
}

// An escalation an older run wrote because the reviewer call failed ("AI
// reviewer failed: ..."), before a failing provider deferred instead. It says
// nothing about the candidate, so the next run with a working provider reviews
// it once more without `--retry-escalated`, and then leaves it to a human. The
// retry counter is the one --retry-escalated uses.
export function isFailedReviewEscalation(candidate) {
  const autoReview = candidate.review?.auto_review;
  if (candidate.status !== 'candidate' || candidate.review?.state !== 'needs-human' || candidate.review?.reviewed_by !== 'auto') return false;
  if (autoReview?.decision !== 'escalate' || (autoReview.retry ?? 0) >= MAX_ESCALATION_RETRIES) return false;
  return reviewerCallFailed(autoReview.stages);
}

function isUnchangedEscalation(candidate, hash) {
  const review = candidate.review ?? {};
  return candidate.status === 'candidate' && review.reviewed_by === 'auto' && review.state === 'needs-human' && review.auto_review?.input_hash === hash;
}

// Escalations `review auto --retry-escalated` re-runs. Only the two stages a
// re-anchor or a threshold change can turn around: the evidence stage (the
// quote was not found where the record pointed) and the AI stage (the reviewer
// read the wrong excerpt, or agreed just below the old floor). A duplicate,
// conflict, or schema escalation is a genuine question for a human and is
// never retried, so the retry can never quietly clear the real queue.
export const RETRYABLE_ESCALATION_STAGES = Object.freeze(['evidence', 'ai']);

// One retry per candidate per input hash. Without this the flag was a loop:
// on the pilot, five consecutive `--retry-escalated` runs returned the same
// 25 ids and byte-identical results (defect D5). A retry re-runs the same
// stages over the same record with the same configuration, so it writes the
// same escalation with the same input hash, which made the candidate
// retryable again -- and, being first in priority order, it filled the whole
// run allowance again, so the 194 escalations behind it were counted as
// "retried" and never reached. A retry that changed nothing is now marked,
// and the next run moves on to the ones behind it. Anything that really does
// change -- a re-anchored quote, an edited record, a new threshold, a
// different reviewer -- changes the input hash, and the candidate comes back
// through the ordinary unreviewed path with its retry count cleared.
export const MAX_ESCALATION_RETRIES = 1;

export function isRetryableEscalation(candidate) {
  const autoReview = candidate.review?.auto_review;
  if (candidate.status !== 'candidate' || candidate.review?.state !== 'needs-human') return false;
  if (autoReview?.decision !== 'escalate') return false;
  if ((autoReview.retry ?? 0) >= MAX_ESCALATION_RETRIES) return false;
  const last = autoReview.stages?.at(-1);
  return Boolean(last && RETRYABLE_ESCALATION_STAGES.includes(last.stage) && last.status === 'escalate');
}

// Why a candidate was escalated, for the run summary and the digest (bug B19:
// the cause of a 233-item queue was invisible without reading each record).
export function escalationCauseFromStages(stages) {
  const last = stages?.at(-1);
  if (!last) return 'unknown';
  if (last.stage !== 'ai') return last.stage;
  const detail = String(last.detail ?? '');
  if (/below [\d.]+ for high risk/.test(detail)) return 'ai_below_threshold';
  if (/says insufficient/.test(detail)) return 'ai_insufficient';
  if (/says contradicts/.test(detail)) return 'ai_contradicts';
  if (/reviewer failed/.test(detail)) return 'ai_failed';
  if (/no AI reviewer is configured/.test(detail)) return 'ai_unavailable';
  return 'ai_other';
}

export function escalationCause(candidate) {
  return escalationCauseFromStages(candidate.review?.auto_review?.stages);
}

// `items` are anything carrying a `stages` array: run items, or records passed
// through escalationCause.
export function countEscalationCauses(items) {
  const counts = {};
  for (const item of items) {
    const cause = escalationCauseFromStages(item.stages);
    counts[cause] = (counts[cause] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0])));
}

// ---------------------------------------------------------------------------
// Stages

function schemaStage(candidate) {
  const issues = validateMemoryRecord(candidate, { path: candidate.id ?? 'candidate' });
  if (issues.length === 0) return stage('schema', 'pass', 'schema and redaction checks pass');
  return stage('schema', 'fail', `fails ${[...new Set(issues.map((issue) => issue.code))].join(', ')}`);
}

function evidenceStage(verification) {
  const counts = verificationCounts(verification);
  if (counts.contradicted > 0) {
    const details = verification.evidence
      .filter((entry) => entry.status === 'contradicted')
      .map((entry) => `evidence ${entry.index} (${entry.kind}): ${entry.reason}`)
      .join('; ');
    return stage('evidence', 'fail', `${counts.contradicted} contradicted: ${details}`);
  }
  if (counts.verified === 0) {
    return stage('evidence', 'escalate', `no evidence entry could be machine-verified (${counts.unverifiable} unverifiable)`);
  }
  return stage('evidence', 'pass', `${counts.verified} verified, ${counts.unverifiable} unverifiable`);
}

function asAccepted(candidate) {
  return {
    ...candidate,
    status: 'accepted',
    superseded_by: [],
    valid_until: null,
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: candidate.created_at },
  };
}

// Duplicates and conflicts against current accepted memory, using the same
// conflict rule as `doctor` (type, scope, and subject with a different
// statement) and lexical search for the related records the AI reviewer sees.
function duplicateStage(candidate, ledger) {
  const current = currentAcceptedRecords(ledger);
  const statement = normalizeText(candidate.statement).toLowerCase();
  const duplicate = current.find((record) => record.type === candidate.type
    && record.scope === candidate.scope
    && normalizeText(record.statement).toLowerCase() === statement);
  const related = searchMemoryRecords(ledger, `${candidate.subject} ${candidate.statement}`, { limit: RELATED_LIMIT, maxTerms: RELATED_QUERY_TERMS })
    .filter((record) => record.id !== candidate.id);
  if (duplicate) return { result: stage('duplicates', 'pass', `exact duplicate of ${duplicate.id}`), duplicateOf: duplicate.id, related };

  const targets = candidate.supersedes ?? [];
  const byId = new Map(ledger.map((record) => [record.id, record]));
  const missing = targets.filter((id) => !byId.has(id));
  if (missing.length > 0) {
    return { result: stage('duplicates', 'escalate', `supersedes ${missing.length} record(s) not in the ledger`), related };
  }
  const acceptedTargets = targets.map((id) => byId.get(id)).filter((record) => record.status === 'accepted');
  // Its target was replaced since it was written: accepting it would leave two current records.
  const replaced = targets.filter((id) => (byId.get(id).superseded_by ?? []).length > 0);
  if (replaced.length > 0) {
    return { result: stage('duplicates', 'escalate', `supersedes ${replaced.join(', ')}, which something else already replaced`), related, supersedesAccepted: acceptedTargets.length > 0 };
  }
  const supersedesAccepted = acceptedTargets.length > 0;
  // Replacing a pre-Phase-20 script placeholder is not a risky supersession:
  // the record being replaced states nothing about the project ("Review
  // imported script command ..."), and the replacement is the described entry
  // point read from the same file. Counting it as one is what put the fix for
  // `tool find` behind a reviewer call it could never reach (pilot bug B25-6).
  const supersedesOnlyPlaceholders = supersedesAccepted && acceptedTargets.every(isLegacyScriptPlaceholder);

  const conflicting = findMemoryConflicts([...current, asAccepted(candidate)])
    .filter((conflict) => conflict.records.some((record) => record.id === candidate.id))
    .flatMap((conflict) => conflict.records.map((record) => record.id))
    .filter((id) => id !== candidate.id && !targets.includes(id));
  if (conflicting.length > 0) {
    return { result: stage('duplicates', 'escalate', `conflicts with accepted ${[...new Set(conflicting)].sort().join(', ')} (same type, scope, and subject)`), related, supersedesAccepted, supersedesOnlyPlaceholders, conflicting: [...new Set(conflicting)] };
  }
  return { result: stage('duplicates', 'pass', 'no duplicate or conflicting accepted record'), related, supersedesAccepted, supersedesOnlyPlaceholders };
}

// True when every evidence entry was machine-verified.
function allEvidenceVerified(verification) {
  return Boolean(verification) && verification.evidence.length > 0 && verification.evidence.every((entry) => entry.status === 'verified');
}

// Low risk only for types in auto_review.low_risk_types that could not block
// or gate an action once accepted and do not supersede accepted memory. The
// one narrow addition: a git-importer commit artifact whose commit evidence is
// all machine-verified, when auto_review.low_risk_commit_artifacts is on.
export function riskTier(candidate, policy, config, { supersedesAccepted = false, supersedesOnlyPlaceholders = false, verification = null } = {}) {
  const reasons = [];
  const commitArtifact = config.low_risk_commit_artifacts
    && isImportedCommitArtifact(candidate)
    && allEvidenceVerified(verification);
  if (ALWAYS_HIGH_RISK_TYPES.includes(candidate.type)) reasons.push(`type ${candidate.type} is always high risk`);
  else if (!config.low_risk_types.includes(candidate.type) && !commitArtifact) reasons.push(`type ${candidate.type} is not in auto_review.low_risk_types`);
  const guard = recordGuardOutcome(asAccepted(candidate), { ...policy, mode: 'block-capable', auto_review: undefined });
  if (guard && ['block', 'needs_human'].includes(guard.configured)) reasons.push(`as accepted memory it would guard with ${guard.configured}`);
  if (supersedesAccepted && !supersedesOnlyPlaceholders) reasons.push('it supersedes accepted memory');
  return reasons.length > 0
    ? { tier: 'high', result: stage('risk', 'pass', `high risk: ${reasons.join('; ')}`) }
    : { tier: 'low', result: stage('risk', 'pass', commitArtifact && !config.low_risk_types.includes(candidate.type)
      ? 'low risk: imported commit artifact with machine-verified commit evidence'
      : `low risk: type ${candidate.type} with verified evidence`) };
}

// A per-run reviewer call budget (auto_review.ai.max_reviews_per_run), shared
// by every candidate and, in upkeep, by the recheck too.
export function createAiBudget(config) {
  return { remaining: config.ai.max_reviews_per_run };
}

export function minAiCallMs(provider) {
  return provider === 'claude-cli' || provider === 'codex-cli' ? MIN_AI_CALL_MS.cli : MIN_AI_CALL_MS.http;
}

// Imported inventory that needs no reviewer call: low risk, every evidence
// entry machine-verified, and auto_review.inventory_without_ai on.
function acceptsWithoutAi(candidate, tier, verification, config) {
  return config.inventory_without_ai
    && tier === 'low'
    && allEvidenceVerified(verification)
    && (isImportedScriptInventory(candidate) || isImportedCommitArtifact(candidate));
}

// Whether a candidate could take that free path at all, judged from the record
// alone: everything acceptsWithoutAi checks before it has seen the evidence
// verification or the guard. Used to schedule a run, never to decide one - a
// candidate that gets this far and then fails verification or turns out to be
// guard-capable still goes through the reviewer like any other.
//
// This is what fixes pilot bug B25-6: the free candidates sat in priority tier
// 3, behind about 1,400 `result` candidates that each cost a reviewer call, so
// a capped run never reached them and `tool find` kept returning the importer's
// placeholders for weeks. They cost nothing, so they go first.
export function mayAcceptWithoutAi(candidate, config) {
  // A record from a trusted live-state section (Phase 35.4) is accepted on its
  // stamp and its verified quote, whatever auto_review.inventory_without_ai says.
  if (candidate.trusted) return true;
  if (!config.inventory_without_ai) return false;
  if (isImportedScriptInventory(candidate)) return config.low_risk_types.includes('script');
  if (!isImportedCommitArtifact(candidate)) return false;
  return config.low_risk_commit_artifacts || config.low_risk_types.includes('artifact');
}

// The confidence a supporting verdict needs before a high-risk candidate is
// accepted. Evidence a machine already verified word for word is the strongest
// corroboration short of a human, so it earns the lower floor. A file or line
// that merely exists was compared with nothing.
export function acceptanceThreshold(config, verification) {
  const compared = allEvidenceVerified(verification) && !verification.evidence.some(({ reason }) => Object.values(EXISTS_ONLY_REASONS).includes(reason));
  return compared ? config.verified_evidence_min_confidence : config.high_risk_min_confidence;
}

// What to say, and what to carry, when the provider cannot be called: the
// candidate is deferred, never decided.
function unavailableStage(unavailable, extra = {}) {
  return {
    defer: true,
    accept: false,
    unavailable,
    result: stage('ai', 'skip', `AI reviewer unavailable until ${unavailable.until} (${unavailable.class}); deferred to the next run`),
    model: null,
    ai: null,
    ...extra,
  };
}

// Why no reviewer call can be made now, as an aiStage result, or null when one
// can. Shared by the per-candidate and the batched path.
function aiGate(reviewer, { tier, config, deadline, budget, aiState }) {
  const highRisk = tier === 'high';
  if (reviewer.provider === 'none') {
    return highRisk
      ? { accept: false, result: stage('ai', 'escalate', 'high risk and no AI reviewer is configured'), model: null, ai: null }
      : { accept: true, result: stage('ai', 'skip', 'no AI reviewer configured; low risk accepts on machine verification'), model: null, ai: null };
  }
  // Out of reviewer calls for this run: leave the candidate for the next run
  // instead of deciding it without the reviewer that is configured.
  if (budget.remaining <= 0) return { defer: true, accept: false, result: stage('ai', 'skip', `auto_review.ai.max_reviews_per_run (${config.ai.max_reviews_per_run}) used up for this run`), model: null, ai: null };
  // Too little time left for a reviewer call: defer rather than start a call
  // the time box would cut short.
  if (deadline !== null && deadline - Date.now() < minAiCallMs(reviewer.provider)) {
    return { defer: true, accept: false, result: stage('ai', 'skip', 'too little of the run time box left for a reviewer call; deferred to the next run'), model: null, ai: null };
  }
  // The provider already said it is unavailable in this run: no further call.
  if (aiState.unavailable) return unavailableStage(aiState.unavailable);
  return null;
}

// True when the run's time box cut a failed call short (not the reviewer's answer).
export function cutShortByDeadline(deadline) {
  return deadline !== null && Date.now() >= deadline - DEADLINE_SLACK_MS;
}

// Turns one reviewer answer ({ ok, verdict, model } or a failure) into an
// aiStage result. `batch` is the batch size when the verdict came from a
// batched call: only the label differs.
// `cutShort` says whether the time box cut the call short; it is judged when
// the answer arrives unless the caller already did (a batched answer is applied
// after other calls, later than it arrived).
function judgeAnswer(answer, { highRisk, threshold, deadline, aiMs, batch = null, cutShort = cutShortByDeadline(deadline) }) {
  if (answer.unavailable) return unavailableStage(answer.unavailable, { model: answer.model, aiMs });
  if (!answer.ok && cutShort) {
    // The run's time box cut the call short: not the reviewer's answer.
    return { defer: true, accept: false, result: stage('ai', 'skip', `the run time box cut the reviewer call short (${answer.error}); deferred to the next run`), model: answer.model, ai: null, aiMs };
  }
  if (!answer.ok) return { accept: false, result: stage('ai', 'escalate', `AI reviewer failed: ${answer.error}`), model: answer.model, ai: null, aiMs };
  const { verdict, confidence } = answer.verdict;
  const label = `AI reviewer (${answer.model}) says ${verdict} with confidence ${confidence}${batch ? ` (batch of ${batch})` : ''}`;
  if (verdict !== 'supports') return { accept: false, result: stage('ai', 'escalate', label), model: answer.model, ai: answer.verdict, aiMs };
  if (highRisk && confidence < threshold) {
    return { accept: false, result: stage('ai', 'escalate', `${label}, below ${threshold} for high risk`), model: answer.model, ai: answer.verdict, aiMs };
  }
  return { accept: true, result: stage('ai', 'pass', label), model: answer.model, ai: answer.verdict, aiMs };
}

async function aiStage(reviewer, request, { tier, config, deadline, budget, threshold, aiState, onCall = null }) {
  const gated = aiGate(reviewer, { tier, config, deadline, budget, aiState });
  if (gated) return gated;
  // Reserved before the call starts, with nothing awaited in between, so calls
  // in flight can never spend more than the run's budget.
  budget.remaining -= 1;
  const started = Date.now();
  const answer = await reviewer.review(request, { highRisk: tier === 'high', deadline, onCall });
  return judgeAnswer(answer, { highRisk: tier === 'high', threshold, deadline, aiMs: Date.now() - started });
}

// The trusted-section check for a candidate that carries `trusted`: is the
// section still current in the doc as it is on disk now? The mark was set at
// import, and the doc may have moved since (a newer applied change, or a new
// stamp whose retirement has not run). Reads the doc once per run. Returns
// { current, reason, asOf }; `asOf` is the stamp's day, for a candidate that
// falls back to ordinary review.
async function trustedStage(root, candidate, { trustedSections, docTexts }) {
  const { trusted } = candidate;
  const day = trusted.row_day ?? trusted.verified_at.slice(0, 10);
  const ref = parseFileRef(trusted.doc);
  if (!ref || ref.path !== trusted.doc || ref.start !== null) return { current: false, reason: `${oneLine(trusted.doc, 80)} is not a project-relative doc path`, asOf: day };
  if (!docTexts.has(trusted.doc)) docTexts.set(trusted.doc, await readRootFile(root, trusted.doc));
  const read = docTexts.get(trusted.doc);
  if (read.problem) return { current: false, reason: `${trusted.doc}: ${read.problem}`, asOf: day };
  const entries = trustedEntriesFor(trusted.doc, trustedSections);
  if (entries.length === 0) return { current: false, reason: `${trusted.doc} is no longer listed in doc_import.trusted_sections`, asOf: day };
  return { ...recheckTrusted(read.text, entries, trusted, candidate), asOf: day };
}

// The verbatim check for a low-risk fact the doc importer's rules read
// (auto_review.verbatim_without_ai): is its statement the cited doc text, as
// the docs are on disk now? Reads each cited doc once per run (docTexts).
// Returns true or false; a doc that cannot be read is not verbatim.
async function verbatimStage(root, candidate, { docTexts }) {
  const linesByPath = new Map();
  for (const path of citedDocPaths(candidate)) {
    if (!docTexts.has(path)) docTexts.set(path, await readRootFile(root, path));
    const read = docTexts.get(path);
    linesByPath.set(path, read.problem ? null : fileLines(read.text));
  }
  return isVerbatimStatement(candidate, (path) => linesByPath.get(path) ?? null);
}

// Semantic near-duplicate and conflict check. A failure (provider down with no
// fallback) never blocks review: it is reported and the machine stages decide.
async function semanticStage(semantic, candidate, ledger, { config, deadline }) {
  try {
    return await semanticDuplicateCheck(semantic, candidate, ledger, { minConfidence: config.min_confidence, deadline, exclude: candidate.supersedes ?? [] });
  } catch (error) {
    return { decision: 'pass', detail: `semantic check unavailable (${oneLine(error.message, 160)})`, model: null, ai: null };
  }
}

// The semantic check could not ask the provider, or has no checks left: the candidate is
// deferred (its machine stages are not enough to decide a possible duplicate).
function semanticDeferral(decision, semantic, stages, aiState, verification) {
  if (semantic.unavailable) aiState.unavailable ??= semantic.unavailable;
  stages.push(stage('ai', 'skip', semantic.detail));
  return decision('defer', semantic.detail, { verification, unavailable: semantic.unavailable });
}

// Runs the stages for one candidate and returns the decision. Never writes.
// With `context.deterministicOnly` it stops at the first stage that needs a
// judgement (an escalation, semantic merge, risk tier, or reviewer) and returns
// 'undecided'; the other decisions (reject, exact merge, trusted accept) are
// the ones it exists to find without spending a reviewer call.
// `record` on the result is the candidate the decision was made about: the
// same object, or a copy with re-anchored evidence refs.
async function decideCandidate(root, original, context) {
  const { ledger, policy, config, reviewer, git, hookState, now, deadline, hash, retry = 0, aiState, deterministicOnly = false } = context;
  let candidate = original;
  const stages = [];
  let moves = [];
  // The stamp's day, once a trusted mark is found not to hold (below).
  let demoteTrusted = null;
  const decision = (value, reason, extra = {}) => ({
    decision: value,
    reason: oneLine(reason),
    stages,
    record: candidate,
    moves,
    tier: extra.tier ?? null,
    model: extra.model ?? null,
    ai: extra.ai ?? null,
    verification: extra.verification ?? null,
    mergedInto: extra.mergedInto,
    aiMs: extra.aiMs ?? null,
    unavailable: extra.unavailable ?? null,
    demoteTrusted,
    hash,
    retry,
  });

  const schema = schemaStage(candidate);
  stages.push(schema);
  if (schema.status === 'fail') return deterministicOnly ? decision('undecided', 'schema check failed') : decision('escalate', `schema check: ${schema.detail}`);

  // Before anything reads the cited lines: put them back on the quote. A doc
  // edited after import leaves every candidate citing offsets that have since
  // shifted, and the reviewer is then handed unrelated text (pilot defect D2).
  // The lines on disk are not the ones a record from another checkout cites.
  const { branchMergeCache, worktreeCache } = context;
  const elsewhere = await readsOutsideRoot(root, candidate, { branchMergeCache, worktreeCache });
  const reanchored = elsewhere ? { moves: [] } : await reanchorEvidence(candidate, context.reanchor);
  if (reanchored.moves.length > 0) {
    moves = reanchored.moves;
    candidate = { ...candidate, evidence: reanchored.evidence };
    stages.push(stage('reanchor', 'pass', `${moves.length} evidence ref(s) re-anchored to the current text: ${describeMoves(moves)}`));
  }

  const verification = await verifyRecordEvidence(root, candidate, { now, git, hookState, branchMergeCache, worktreeCache });
  const evidence = evidenceStage(verification);
  stages.push(evidence);
  if (evidence.status === 'fail') return decision('reject', `evidence contradicted: ${evidence.detail}`, { verification });
  if (evidence.status === 'escalate') return deterministicOnly ? decision('undecided', evidence.detail) : decision('escalate', evidence.detail, { verification });

  const duplicates = duplicateStage(candidate, ledger);
  stages.push(duplicates.result);
  if (duplicates.duplicateOf) {
    return decision('merge', `duplicate of accepted ${duplicates.duplicateOf}; merged with its evidence kept on the merged record`, { verification, mergedInto: duplicates.duplicateOf });
  }
  // A same-subject "conflict" may only be a rewording: when semantic judgement
  // confirms a near-duplicate it merges; anything else still escalates.
  if (duplicates.result.status === 'escalate' && context.semantic && duplicates.conflicting && !deterministicOnly) {
    const semantic = await semanticStage(context.semantic, candidate, ledger, { config, deadline });
    if (semantic.decision === 'defer') return semanticDeferral(decision, semantic, stages, aiState, verification);
    if (semantic.decision === 'merge' && duplicates.conflicting.includes(semantic.mergedInto)) {
      stages[stages.length - 1] = stage('duplicates', 'pass', `${duplicates.result.detail}; ${semantic.detail}`);
      return decision('merge', `${semantic.detail}; merged with its evidence kept on the merged record`, { verification, model: semantic.model, ai: semantic.ai, mergedInto: semantic.mergedInto });
    }
    stages[stages.length - 1] = stage('duplicates', 'escalate', `${duplicates.result.detail}; ${semantic.detail}`);
    return decision('escalate', `${duplicates.result.detail}; ${semantic.detail}`, { verification, model: semantic.model, ai: semantic.ai });
  }
  if (duplicates.result.status === 'escalate') return deterministicOnly ? decision('undecided', duplicates.result.detail) : decision('escalate', duplicates.result.detail, { verification });

  // A record from a trusted live-state section whose section is still current
  // needs no reviewer: the stamp says a person or a system verified it against
  // the live state, and the quote is verified word for word. Any risk tier. If
  // the section is no longer current the mark is dropped and the record is
  // reviewed like any other, dated by the stamp.
  if (candidate.trusted) {
    const trusted = await trustedStage(root, candidate, context);
    if (trusted.current) {
      const pass = stage('trusted', 'pass', trusted.reason);
      stages.push(pass);
      return decision('accept', `trusted_section: ${pass.detail}`, { verification });
    }
    stages.push(stage('trusted', 'skip', `${trusted.reason}; reviewed as an ordinary fact`));
    demoteTrusted = trusted.asOf;
  }

  // A low-risk fact the doc importer's rules read, whose statement is the cited
  // text and whose evidence a machine verified, needs no reviewer either: a
  // quote check says all a model could. Never a high-risk type, a fact that
  // would gate an action or supersede accepted memory, or an AI-extracted fact.
  // Judged before the semantic stage, which is itself a model call.
  if (config.verbatim_without_ai && reviewer.provider !== 'none' && isRuleExtractedDocFact(candidate) && allEvidenceVerified(verification)) {
    const risk = riskTier(candidate, policy, config, {
      supersedesAccepted: duplicates.supersedesAccepted,
      supersedesOnlyPlaceholders: duplicates.supersedesOnlyPlaceholders,
      verification,
    });
    if (risk.tier === 'low' && await verbatimStage(root, candidate, context)) {
      stages.push(risk.result);
      const skip = stage('ai', 'skip', 'verbatim_rule_fact: the statement is the cited doc text with machine-verified evidence; no reviewer call (auto_review.verbatim_without_ai)');
      stages.push(skip);
      return decision('accept', `verbatim_rule_fact: low risk, ${skip.detail}`, { verification, tier: risk.tier });
    }
  }

  if (deterministicOnly) return decision('undecided', 'needs a judgement');

  if (context.semantic) {
    const semantic = await semanticStage(context.semantic, candidate, ledger, { config, deadline });
    if (semantic.decision === 'defer') return semanticDeferral(decision, semantic, stages, aiState, verification);
    stages[stages.length - 1] = stage('duplicates', semantic.decision === 'escalate' ? 'escalate' : 'pass', `${duplicates.result.detail}; ${semantic.detail}`);
    const extra = { verification, model: semantic.model, ai: semantic.ai };
    if (semantic.decision === 'merge') {
      return decision('merge', `${semantic.detail}; merged with its evidence kept on the merged record`, { ...extra, mergedInto: semantic.mergedInto });
    }
    if (semantic.decision === 'escalate') return decision('escalate', semantic.detail, extra);
  }

  const risk = riskTier(candidate, policy, config, {
    supersedesAccepted: duplicates.supersedesAccepted,
    supersedesOnlyPlaceholders: duplicates.supersedesOnlyPlaceholders,
    verification,
  });
  stages.push(risk.result);

  if (reviewer.provider !== 'none' && acceptsWithoutAi(candidate, risk.tier, verification, config)) {
    const skip = stage('ai', 'skip', 'imported inventory with machine-verified evidence; no reviewer call (auto_review.inventory_without_ai)');
    stages.push(skip);
    return decision('accept', `low risk, machine-verified evidence; ${skip.detail}`, { verification, tier: risk.tier });
  }
  const threshold = acceptanceThreshold(config, verification);
  // Everything after the reviewer's answer. `ledger` is given for a candidate
  // whose reviewer call waited for a batch (see runAutoReviewLocked): a record
  // accepted meanwhile in this run may now duplicate or conflict with it, which
  // the sequential path sees because it decides one candidate at a time.
  const settle = (ai, { ledger: current = null } = {}) => {
    stages.push(ai.result);
    if (ai.defer) return decision('defer', ai.result.detail, { verification, tier: risk.tier, aiMs: ai.aiMs, unavailable: ai.unavailable });
    const extra = { verification, tier: risk.tier, model: ai.model, ai: ai.ai, aiMs: ai.aiMs };
    if (!ai.accept) return decision('escalate', ai.result.detail, extra);
    if (current) {
      const again = duplicateStage(candidate, current);
      if (again.duplicateOf) {
        stages.push(stage('duplicates', 'pass', `exact duplicate of ${again.duplicateOf}, accepted earlier in this run`));
        return decision('merge', `duplicate of accepted ${again.duplicateOf}; merged with its evidence kept on the merged record`, { ...extra, mergedInto: again.duplicateOf });
      }
      if (again.result.status === 'escalate') {
        stages.push(again.result);
        return decision('escalate', again.result.detail, extra);
      }
    }
    return decision('accept', `${risk.tier} risk, machine-verified evidence; ${ai.result.detail}`, extra);
  };
  const buildRequest = () => buildReviewRequest(candidate, verification, duplicates.related, { maxEvidenceChars: config.ai.max_evidence_chars });
  // Parked: the reviewer call is made later, with the other candidates of the
  // same doc section in one batch (batch-review.mjs).
  if (context.parkAi && reviewer.provider !== 'none') {
    return { ...decision('needs_ai', 'waiting for a batched reviewer call'), pending: { candidate, verification, tier: risk.tier, threshold, elsewhere, related: duplicates.related, buildRequest, settle } };
  }
  const ai = await aiStage(reviewer, buildRequest(), { tier: risk.tier, config, deadline, budget: context.aiBudget, threshold, aiState });
  return settle(ai);
}

function reviewDetails(result) {
  const autoReview = {
    decision: result.decision,
    tier: result.tier,
    reason: result.reason,
    stages: result.stages,
    model: result.model,
    ai: result.ai,
    input_hash: result.hash,
    elapsed_ms: result.elapsedMs ?? null,
    ai_ms: result.aiMs ?? null,
  };
  // How many times --retry-escalated has re-run this candidate at this input
  // hash, so the flag cannot re-queue the same head of the list forever
  // (MAX_ESCALATION_RETRIES).
  if (result.retry > 0) autoReview.retry = result.retry;
  if (result.mergedInto) autoReview.merged_into = result.mergedInto;
  return result.verification
    ? { verification: storedVerification(result.verification), auto_review: autoReview }
    : { auto_review: autoReview };
}

// Writes one decision through review.mjs. Returns { ok } or { ok: false, diagnostics }.
// `expect` ({ contentHash }) is checked by review.mjs under memory.lock: the
// decision is applied only to the candidate this run decided on.
async function commitDecision(root, candidate, result, now, expect) {
  const queue = projectReviewQueue(root);
  const details = reviewDetails(result);
  if (result.decision === 'merge') return mergeCandidateIntoRecord(queue, candidate.id, result.mergedInto, { now, details, expect });
  if (result.decision === 'escalate') return escalateCandidate(queue, candidate.id, { now, details, expect });
  const action = result.decision === 'reject' ? 'reject' : (candidate.supersedes?.length > 0 ? 'supersede' : 'accept');
  return applyAutoReview(queue, candidate.id, { action, supersedes: candidate.supersedes ?? [], now, details, expect });
}

// A write refused because a person (or another run) got to the candidate
// first: it left the inbox, was reviewed by a human or agent, or was edited
// after this run read it. Not a failure; the next run sees the new state.
const CHANGED_CODES = new Set(['review.missing_candidate', 'review.not_in_inbox', 'review.candidate_changed']);

function candidateChanged(diagnostics) {
  return diagnostics.some((entry) => CHANGED_CODES.has(entry.code));
}

// ---------------------------------------------------------------------------
// Run lock: one auto-review run per project at a time. The freshness recheck
// (freshness.mjs) takes the same lock, because both decide against the same
// ledger. It only serialises runs (lock.mjs run lock: heartbeat, owner-checked
// release, dead-pid takeover); every write to events.jsonl and inbox.jsonl is
// protected by memory.lock inside review.mjs, never by this file.

function lockPath(root) {
  return join(memoryPaths(root).cache, AUTO_REVIEW_LOCK_FILENAME);
}

// True when a live run holds the lock (the check before starting a background run).
export function lockIsHeld(root) {
  return runLockIsHeld(lockPath(root));
}

// Takes the run lock without waiting. Returns the held lock, or null when a
// live run holds it.
export function acquireLock(root) {
  return acquireRunLock(lockPath(root), 'auto-review run');
}

// Releases a lock from acquireLock. Returns false (and removes nothing) when
// the lock was broken as stale and another run now owns the file.
export function releaseLock(lock) {
  return lock.release();
}

// ---------------------------------------------------------------------------
// Batched review (batch-review.mjs)

// The first file evidence entry of a candidate that cites lines: { path, start,
// end, quote }. With `verification`, only an entry the machine verified counts
// (its quote is at the cited lines, so the batch's section text holds it).
function citedFile(candidate, verification = null) {
  for (const [index, entry] of (candidate.evidence ?? []).entries()) {
    if (entry.kind !== 'file') continue;
    if (verification && verification.evidence[index]?.status !== 'verified') continue;
    const ref = parseFileRef(entry.ref);
    if (!ref || ref.start === null) continue;
    return { path: ref.path, start: ref.start, end: ref.end, quote: entry.quote ?? null };
  }
  return null;
}

// The queued entries whose reviewer call may wait for a batch: those that cite
// lines of a doc that another queued entry also cites.
// Judged from the record alone, before any stage has run, so a candidate that
// ends up decided without the reviewer simply leaves a smaller group. Empty
// when batching is off (batch_size 1) or there is no reviewer.
function batchableEntries(queued, config, provider) {
  const parkable = new Set();
  if (provider === 'none' || config.ai.batch_size < 2) return parkable;
  const byKey = new Map();
  for (const entry of queued) {
    const cited = citedFile(entry.candidate);
    if (!cited) continue;
    byKey.set(cited.path, [...(byKey.get(cited.path) ?? []), entry]);
  }
  for (const entries of byKey.values()) {
    if (entries.length >= 2) for (const entry of entries) parkable.add(entry);
  }
  return parkable;
}

// ---------------------------------------------------------------------------
// Run

const COUNT_KEYS = Object.freeze({ accept: 'accepted', reject: 'rejected', merge: 'merged', escalate: 'escalated' });

function emptyCounts() {
  return { accepted: 0, rejected: 0, merged: 0, escalated: 0, unchanged: 0, deferred: 0, failed: 0, skipped_changed: 0 };
}

function renderAutoReview(result) {
  const lines = [
    `# Project Memory Auto-Review${result.dry_run ? ' (dry run)' : ''}`,
    '',
    MEMORY_DATA_NOTICE,
    '',
    ...(result.provider ? [`AI reviewer: ${result.provider === 'none' ? 'none (machine checks only; high-risk items escalate)' : result.provider}.`] : []),
  ];
  if (result.skipped) {
    lines.push('', result.skipped, '');
    return lines.join('\n');
  }
  const { counts } = result;
  lines.push(
    `Result: ${counts.accepted} accepted, ${counts.merged} merged, ${counts.rejected} rejected, ${counts.escalated} escalated to a human, ${counts.unchanged} already escalated and unchanged, ${counts.deferred} deferred, ${counts.failed} failed, ${counts.skipped_changed} skipped because they changed or were reviewed meanwhile.`,
  );
  if (result.decided) {
    lines.push(`Decided: ${result.decided.deterministic} deterministically (machine checks only), ${result.decided.ai} with the AI reviewer; ${result.decided.deferred} deferred to a later run.`);
  }
  if (result.timing) {
    const { ai_calls: calls, ai_ms: ms, elapsed_ms: elapsed } = result.timing;
    lines.push(`Time: ${elapsed} ms; ${calls} reviewer call(s)${calls > 0 ? `, ${ms} ms in total, ${Math.round(ms / calls)} ms on average` : ''}.`);
  }
  if (result.batched?.calls > 0) {
    lines.push(`Batched review: ${result.batched.candidates} candidates reviewed in ${result.batched.calls} batch call(s), up to ${result.ai_concurrency} at a time.`);
  }
  if (result.ai_switch) lines.push(`${describeProviderSwitch(result.ai_switch)}.`);
  if (result.ai_unavailable) {
    const { provider, class: failureClass, until } = result.ai_unavailable;
    lines.push(`AI reviewer unavailable: ${provider} until ${until} (${failureClass}); ${counts.deferred} candidate(s) deferred to a later run, ${result.ai_calls} provider call(s) made. See \`${cliName()} ai status\`.`);
  } else if (Object.keys(result.ai_failures ?? {}).length > 0) {
    lines.push(`Provider calls: ${result.ai_calls}; failed: ${Object.entries(result.ai_failures).map(([failureClass, count]) => `${failureClass} ${count}`).join(', ')}.`);
  }
  if (result.reanchored > 0) lines.push(`Re-anchored ${result.reanchored} evidence ref(s) to the current text before verification.`);
  if (result.retried > 0) {
    const waiting = result.retry_pending > 0 ? ` ${result.retry_pending} more wait for the next run.` : '';
    lines.push(`Re-ran ${result.retried} previously escalated candidate(s) (--retry-escalated).${waiting}`);
  }
  if (result.retried_after_failure > 0) {
    lines.push(`Re-ran ${result.retried_after_failure} candidate(s) an earlier failed reviewer call had escalated.`);
  }
  if (result.free_path && result.free_path.queued > 0) {
    lines.push(`Decided ${result.free_path.queued} candidate(s) first on the deterministic path (quote gone, exact duplicate, trusted section, imported inventory, verbatim rule fact), before any reviewer call; ${result.free_path.pending} still waiting.`);
  }
  const causes = Object.entries(result.escalation_causes ?? {});
  if (causes.length > 0) {
    lines.push(`Escalated by cause: ${causes.map(([cause, count]) => `${cause} ${count}`).join(', ')}.`);
  }
  lines.push('');
  for (const item of result.items) {
    const note = item.error ? ` (not written: ${item.error})` : item.skipped_changed ? ' (skipped: the candidate changed or was reviewed before this decision could be applied)' : '';
    lines.push(`- ${item.decision} \`${item.id}\` [${item.type}${item.tier ? `, ${item.tier} risk` : ''}] ${oneLine(item.subject, 120)}: ${item.reason}${note}`);
  }
  if (result.items.length === 0) lines.push('No candidates needed review.');
  for (const item of result.closed ?? []) {
    if (item.error) lines.push(`- close check for \`${item.answer_id}\` failed: ${item.error}`);
    else lines.push(`- close open question \`${item.question_id}\`: answered by \`${item.answer_id}\` (cosine ${item.score}, AI-confirmed)${item.written ? `; closed by \`${item.closed_by}\`` : ''}${item.error ? ` (not written: ${item.error})` : ''}`);
  }
  lines.push('', result.dry_run ? 'Dry run: nothing was written.' : `Escalated items are listed by \`${cliName()} review digest\`.`, '');
  return lines.join('\n');
}

// How many of a run's decisions machine checks alone made, how many a
// reviewer went into, and how many candidates were deferred to a later run.
function decidedByPath(items, deferred) {
  const decided = items.filter((item) => !item.error && !item.skipped_changed);
  return {
    deterministic: decided.filter((item) => item.by === 'deterministic').length,
    ai: decided.filter((item) => item.by === 'ai').length,
    deferred,
  };
}

// The candidates, in review order, that a deterministic pass decides without a
// reviewer (decideCandidate with deterministicOnly): quote gone, exact
// duplicate, trusted section. Stops at `cap` finds or the run deadline, so a
// large inbox bounds the scan by free_limit and the time box. The decision is
// taken again, in order and against the growing ledger, when the run reaches
// the candidate; this only chooses who goes on the deterministic path.
async function findDeterministic(root, entries, context, { cap, deadline }) {
  const found = new Set();
  for (const entry of entries) {
    if (found.size >= cap || (deadline !== null && Date.now() >= deadline)) break;
    const result = await decideCandidate(root, entry.candidate, { ...context, hash: entry.hash, retry: entry.retry, deterministicOnly: true });
    if (result.decision !== 'undecided') found.add(entry);
  }
  return found;
}

// Runs auto-review over the inbox. Options: dryRun (write nothing), limit,
// noAi (skip the AI stage; high-risk items escalate), retryEscalated (also
// re-review escalations the evidence or AI stage caused, which a re-anchor or
// a threshold change can now decide), since (an ISO string: only candidates
// created at or after it enter the queue; the rest stay in the inbox untouched), deadline (epoch ms after
// which no new candidate starts and AI calls are cut short), aiBudget (a
// createAiBudget object shared across runs; default one per run), now, env,
// freeOnly (decide only what needs no reviewer call), fetchImpl and sleep (AI provider injection for tests), and context (a
// machineContext, for tests).
export async function runAutoReview(root, {
  dryRun = false,
  limit,
  noAi = false,
  retryEscalated = false,
  since = null,
  freeOnly = false,
  deadline = null,
  now = new Date(),
  env = process.env,
  fetchImpl,
  sleep,
  context,
  aiBudget,
} = {}) {
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 500)) {
    return failure([diagnostic('input.invalid', 'limit', 'must be an integer from 1 to 500')]);
  }
  // A real run holds the run lock before it reads anything, so what it decides
  // on is read after any earlier run has finished writing.
  const lock = dryRun ? null : await acquireLock(root);
  if (!dryRun && !lock) {
    const result = { ok: true, dry_run: dryRun, provider: null, items: [], counts: emptyCounts(), skipped: 'Another auto-review run is in progress; nothing was done.' };
    return { ...result, text: renderAutoReview(result) };
  }
  try {
    return await runAutoReviewLocked(root, { dryRun, limit, noAi, retryEscalated, since, freeOnly, deadline, now, env, fetchImpl, sleep, context, aiBudget });
  } finally {
    if (lock) await releaseLock(lock);
  }
}

// Embeds one candidate at a time, so the run holds new vectors and appends them
// in a few writes (openSemantic `batch`); they are flushed even when the run
// throws, since computed vectors are real work.
async function runAutoReviewLocked(root, options) {
  const closers = [];
  try {
    return await reviewRun(root, options, closers);
  } finally {
    for (const close of closers) await close();
  }
}

async function reviewRun(root, {
  dryRun,
  limit,
  noAi,
  retryEscalated,
  since,
  freeOnly,
  deadline,
  now,
  env,
  fetchImpl,
  sleep,
  context,
  aiBudget,
}, closers) {
  const inputs = await loadInputs(root);
  if (!inputs.ok) return inputs;

  const config = normalizeAutoReviewConfig(inputs.policy.auto_review);
  const ai = noAi ? { ...config.ai, provider: 'none' } : config.ai;
  const reviewer = await createAiReviewer(ai, { root, env, ...(fetchImpl ? { fetchImpl } : {}), ...(sleep ? { sleep } : {}), ...(context ? { context } : {}) });
  const provider = reviewer.provider;
  const budget = aiBudget ?? createAiBudget(config);
  const base = { ok: true, dry_run: dryRun, provider, since: since ?? null, items: [], counts: emptyCounts() };
  const opened = await openSemantic(root, inputs.policy, { env, ...(fetchImpl ? { fetchImpl } : {}), reviewer, persist: !dryRun, batch: true });
  if (!opened.off) closers.push(() => opened.flush());
  const semantic = opened.off ? null : opened;
  const semanticHashContext = semantic ? { provider: semantic.provider.key, config: semantic.config } : null;
  base.semantic = semantic ? semantic.provider.description : `off (${opened.off})`;

  const counts = emptyCounts();
  const items = [];
  const pending = [];
  let retried = 0;
  let retryPending = 0;
  for (const candidate of sortMemoryRecords(inputs.inbox)) {
    // --since: older candidates, and ones with no parseable date, are not in this run at all.
    if (since && !(Date.parse(candidate.created_at ?? '') >= Date.parse(since))) continue;
    const hash = reviewInputHash(candidate, config, provider, semanticHashContext);
    if (needsReview(candidate, hash)) pending.push({ candidate, hash, retry: 0 });
    else if (provider !== 'none' && isFailedReviewEscalation(candidate) && isUnchangedEscalation(candidate, hash)) {
      // An old "AI reviewer failed" escalation: one more review, now that the
      // provider can be asked, without --retry-escalated.
      pending.push({ candidate, hash, retry: (candidate.review.auto_review.retry ?? 0) + 1, afterFailure: true });
    } else if (retryEscalated && isUnchangedEscalation(candidate, hash) && isRetryableEscalation(candidate)) {
      pending.push({ candidate, hash, retry: (candidate.review.auto_review.retry ?? 0) + 1 });
      retryPending += 1;
    } else if (isUnchangedEscalation(candidate, hash)) counts.unchanged += 1;
  }
  // Most valuable first (auto_review.priority), so a capped run never
  // spends itself on inventory while traps and invariants wait: corrections,
  // then trusted and live-state facts, then the type tiers, each with the
  // newest source doc first. A candidate that cites no file ranks by created_at.
  const git = createGitRunner(root);
  const docTimes = await loadCandidateRecency(root, pending.map((entry) => entry.candidate), git);
  const byPriority = compareReviewPriority(config.priority, correctingCandidateIds([...inputs.ledger, ...inputs.inbox]), (candidate) => docTimes.get(candidate.id) ?? null);
  pending.sort((left, right) => byPriority(left.candidate, right.candidate));
  const runStarted = Date.now();
  const timing = { ai_calls: 0, ai_ms: 0 };
  // Set by the first AI-stage item that finds the provider unavailable: every
  // later item that reaches the AI stage is deferred without a call, while
  // items decided by machine checks alone carry on.
  const aiState = { unavailable: null };
  // freeOnly: the deterministic path alone, no reviewer call (provider down).
  const max = freeOnly ? 0 : (limit ?? config.limit);

  // At most this many provider calls at once (parked batch and fallback calls,
  // and the question-closing check a write may make).
  const concurrency = config.ai.concurrency;
  const limiter = createLimiter(concurrency);

  let ledger = inputs.ledger;
  const decisionContext = {
    policy: inputs.policy,
    config,
    reviewer,
    git,
    // One reader and one rename map for the whole run, so a doc cited by
    // hundreds of candidates is read once.
    reanchor: createReanchorContext(root, { git }),
    branchMergeCache: createBranchMergeCache(root, { contentBudgetMs: BRANCH_COMPARE_MS }),
    worktreeCache: new Map(),
    hookState: await readHookState(root),
    now,
    deadline,
    semantic,
    aiBudget: budget,
    aiState,
    trustedSections: normalizeDocImportConfig(inputs.policy.doc_import).trusted_sections,
    // Doc texts read for the trusted check, once per path for the whole run.
    docTexts: new Map(),
  };

  // The deterministic path first, then the reviewed one. The deterministic
  // path holds every candidate that costs no reviewer call: trusted facts and
  // imported inventory (mayAcceptWithoutAi), and any candidate a scan finds
  // whose quote is gone (reject) or that exactly duplicates accepted memory
  // (merge). It has its own allowance, `free_limit`, so a run with `--limit 25`
  // still clears all of them; it must never queue behind a candidate that costs
  // a call (pilot bug B25-6), nor spend the reviewed path's allowance of `max`.
  // With no reviewer at all (`--no-ai`, or provider "none") the inventory is not
  // split off and `--limit` means exactly itself for everything but the scan's
  // finds, which cost nothing either way.
  const splitPaths = provider !== 'none';
  const free = splitPaths ? pending.filter((entry) => mayAcceptWithoutAi(entry.candidate, config)) : [];
  const reviewed = splitPaths ? pending.filter((entry) => !mayAcceptWithoutAi(entry.candidate, config)) : pending;
  const found = await findDeterministic(root, reviewed, { ...decisionContext, ledger },{ cap: config.free_limit - free.length, deadline });
  const freeSet = new Set([...free, ...found]);
  const freeAll = pending.filter((entry) => freeSet.has(entry));
  const freeQueued = freeAll.slice(0, config.free_limit);
  const queued = [...freeQueued, ...reviewed.filter((entry) => !found.has(entry)).slice(0, max)];
  counts.deferred = pending.length - queued.length;
  // The reviewed path's candidates reach the semantic check; their vectors are
  // embedded together up front instead of one request per candidate.
  if (semantic) await prefetchCandidateVectors(semantic, queued.filter((entry) => !freeSet.has(entry)).map((entry) => entry.candidate), { deadline });

  const closed = [];
  // `retried` counts the escalations this run actually re-ran, not the ones
  // it queued: the run allowance still applies, and a summary that counted
  // queued items reported 194 retries where the run reached 25 (defect D5).
  retried = queued.filter((entry) => entry.retry > 0 && !entry.afterFailure).length;

  // Records one decision: the summary item, the write, and the counts.
  const settleDecision = async (candidate, result) => {
    if (result.decision === 'defer') {
      counts.deferred += 1;
      if (result.unavailable) aiState.unavailable ??= result.unavailable;
      return;
    }
    const item = {
      id: candidate.id,
      type: candidate.type,
      subject: candidate.subject,
      decision: result.decision,
      tier: result.tier,
      reason: result.reason,
      stages: result.stages,
      model: result.model,
      elapsed_ms: result.elapsedMs,
      ai_ms: result.aiMs,
      reanchored: result.moves.length,
      // 'ai' when a reviewer call (or a semantic judgement) went into this
      // decision, 'deterministic' when machine checks alone made it.
      by: result.aiMs !== null || result.ai !== null ? 'ai' : 'deterministic',
      written: false,
    };
    if (result.decision === 'merge') item.merged_into = result.mergedInto;

    // A candidate that fails the schema stage cannot be written in any form.
    const writable = result.stages.find((entry) => entry.stage === 'schema')?.status === 'pass';
    // What the inbox must still hold for this decision to apply: the candidate
    // as this run read it, or as the re-anchor below leaves it.
    let expect = { contentHash: candidateContentHash(candidate) };
    // The corrected refs are saved before the decision, so an accepted
    // record carries them and an escalated one is not re-diagnosed from the
    // stale offsets on the next run.
    if (!dryRun && writable && result.moves.length > 0) {
      const moved = await reanchorCandidateEvidence(projectReviewQueue(root), candidate.id, { evidence: result.record.evidence, expect });
      if (moved.ok) expect = { contentHash: candidateContentHash(moved.record) };
      else if (candidateChanged(moved.diagnostics)) item.skipped_changed = true;
      else item.reanchor_error = oneLine(moved.diagnostics.map((entry) => entry.code).join(', '), 200);
    }
    // A trusted mark that no longer holds comes off before the decision, so an
    // ordinary acceptance never carries a claim that the section is current.
    if (!dryRun && writable && !item.skipped_changed && result.demoteTrusted) {
      const demoted = await demoteTrustedCandidate(projectReviewQueue(root), candidate.id, { asOf: result.demoteTrusted, expect });
      if (demoted.ok) expect = { contentHash: candidateContentHash(demoted.record) };
      else if (candidateChanged(demoted.diagnostics)) item.skipped_changed = true;
      else item.error = oneLine(demoted.diagnostics.map((entry) => entry.code).join(', '), 200);
    }
    if (!dryRun && writable && !item.skipped_changed && !item.error) {
      // The decision's own time, so per-call latency is visible in the ledger.
      const decidedAt = new Date(now.getTime() + (Date.now() - runStarted));
      const written = await commitDecision(root, result.record, result, decidedAt, expect);
      if (written.ok) {
        item.written = true;
        const reloaded = await readMemoryLedger(root);
        if (reloaded.diagnostics.length === 0) ledger = reloaded.records;
      } else if (candidateChanged(written.diagnostics)) {
        item.skipped_changed = true;
      } else {
        item.error = oneLine(written.diagnostics.map((entry) => entry.code).join(', '), 200);
      }
    } else if (dryRun && result.decision === 'accept') {
      // Later candidates in a dry run see this one as accepted.
      ledger = [...ledger, asAccepted(result.record)];
    }
    if (semantic && result.decision === 'accept' && (item.written || dryRun)) {
      const closure = await limiter.run(() => closeAnsweredQuestions(root, semantic, result.record, ledger, { dryRun, now, deadline }));
      closed.push(...closure.closed);
      if (closure.ledger) ledger = closure.ledger;
    }
    if (item.error) counts.failed += 1;
    else if (item.skipped_changed) counts.skipped_changed += 1;
    else counts[COUNT_KEYS[result.decision]] += 1;
    items.push(item);
  };

  // Candidates of one doc section that reach the reviewer are parked and
  // reviewed together after the loop (batch-review.mjs); everything else is
  // decided as it is reached. batch_size 1 parks nothing.
  const parkable = batchableEntries(queued, config, provider);
  const parked = [];
  const batched = { calls: 0, candidates: 0 };
  for (const [position, entry] of queued.entries()) {
    const { candidate, hash, retry } = entry;
    if (deadline !== null && Date.now() >= deadline) {
      counts.deferred += queued.length - position;
      break;
    }
    const decisionStarted = Date.now();
    const callsBefore = reviewer.calls;
    const result = await decideCandidate(root, candidate, { ...decisionContext, ledger, hash, retry, parkAi: parkable.has(entry) });
    result.elapsedMs = Date.now() - decisionStarted;
    if (result.decision === 'needs_ai') {
      parked.push({ candidate, result });
      continue;
    }
    // A call the gate refused (an unavailable provider) is not a reviewer call.
    if (result.aiMs !== null && reviewer.calls > callsBefore) {
      timing.ai_calls += 1;
      timing.ai_ms += result.aiMs;
    }
    await settleDecision(candidate, result);
  }

  // The reviewer calls of the parked candidates. A call here only asks: it
  // reserves its place in the budget, checks the time box and the provider's
  // state, calls, and counts, then returns what the provider answered; nothing
  // is decided or written until the answers are applied below, in queue order.
  // Each call holds one of the `concurrency` slots while it runs, and the
  // checks run once the slot is held, so a call that waited for a slot sees
  // what the calls before it found out.
  const countCall = (aiMs) => {
    timing.ai_calls += 1;
    timing.ai_ms += aiMs;
  };

  // One parked candidate on its own: the ordinary path. Returns the aiStage outcome.
  const callAlone = ({ result: waiting }) => limiter.run(async () => {
    let called = false;
    const ai = await aiStage(reviewer, waiting.pending.buildRequest(), { tier: waiting.pending.tier, config, deadline, budget, threshold: waiting.pending.threshold, aiState, onCall: () => { called = true; } });
    if (called && ai.aiMs !== null && ai.aiMs !== undefined) countCall(ai.aiMs);
    if (ai.unavailable) aiState.unavailable ??= ai.unavailable;
    return ai;
  });

  // One batched call for `members` (all cite `doc`). Returns { gated } when no
  // call could be made, else { answer, aiMs, cutShort }.
  const callBatch = (doc, lines, members) => limiter.run(async () => {
    const gated = aiGate(reviewer, { tier: 'low', config, deadline, budget, aiState });
    if (gated) return { gated };
    budget.remaining -= 1;
    const started = Date.now();
    let called = false;
    const answer = await reviewBatch(reviewer, {
      doc,
      lines,
      candidates: members.map(({ parked: { candidate, result: waiting }, start, end, quote }) => ({
        id: candidate.id, type: waiting.pending.candidate.type, subject: waiting.pending.candidate.subject, statement: waiting.pending.candidate.statement, quote, start, end, section: waiting.pending.candidate.section ?? null, related: waiting.pending.related,
      })),
    }, { maxChars: config.ai.batch_max_chars, deadline, highRisk: members.some((member) => member.parked.result.pending.tier === 'high'), onCall: () => { called = true; } });
    const aiMs = Date.now() - started;
    if (called) {
      countCall(aiMs);
      batched.calls += 1;
    }
    // Known at once, so no call that has not started is made on a provider
    // that has said it is out.
    if (answer.unavailable) aiState.unavailable ??= answer.unavailable;
    return { answer, aiMs, cutShort: cutShortByDeadline(deadline) };
  });

  // All the provider calls of one job, in order: [{ parked, ai }] in the order
  // the candidates are to be decided. A job is one parked candidate, or one
  // batch followed by the one-by-one calls for the members it gave no usable
  // verdict.
  const runJob = async (job) => {
    if (job.alone) return [{ parked: job.alone, ai: await callAlone(job.alone) }];
    const { doc, lines, members } = job;
    const size = members.length;
    const called = await callBatch(doc, lines, members);
    if (called.gated) return members.map((member) => ({ parked: member.parked, ai: called.gated }));
    const { answer, aiMs, cutShort } = called;
    const share = Math.round(aiMs / size);
    // The call itself failed, was cut short by the time box, or the provider
    // is unavailable: the unavailable and time-box cases defer every member
    // (judgeAnswer); a malformed or failed answer sends them to the one-by-one path.
    const unusable = !answer.ok && !answer.unavailable && !cutShort;
    const outcomes = [];
    const alone = [];
    for (const member of members) {
      const { candidate, result: waiting } = member.parked;
      const verdict = answer.ok ? answer.verdicts.get(candidate.id) : undefined;
      if (unusable || (answer.ok && !verdict)) {
        alone.push(member.parked);
        continue;
      }
      if (verdict) batched.candidates += 1;
      outcomes.push({ parked: member.parked, ai: judgeAnswer(answer.ok ? { ok: true, verdict, model: answer.model } : answer, { highRisk: waiting.pending.tier === 'high', threshold: waiting.pending.threshold, deadline, aiMs: share, batch: size, cutShort }) });
    }
    for (const parkedAlone of alone) outcomes.push({ parked: parkedAlone, ai: await callAlone(parkedAlone) });
    return outcomes;
  };

  // Finishes a parked candidate's decision from its reviewer outcome.
  const finishParked = async ({ candidate, result: waiting }, ai) => {
    const result = waiting.pending.settle(ai, { ledger });
    result.elapsedMs = waiting.elapsedMs + (ai.aiMs ?? 0);
    await settleDecision(candidate, result);
  };

  // The jobs, in the order a one-at-a-time run would make the calls and decide:
  // groups of parked candidates by doc, in queue order (splitIntoBatches packs
  // each group in line order), a doc's batches before its leftovers. A
  // candidate whose evidence does not name a verified cited range of a
  // readable doc is reviewed alone.
  const units = [];
  const groups = new Map();
  for (const entry of parked) {
    // A batch shows the doc as it is in this checkout.
    const cited = entry.result.pending.elsewhere ? null : citedFile(entry.result.pending.candidate, entry.result.pending.verification);
    if (!cited) {
      units.push({ alone: entry });
      continue;
    }
    let group = groups.get(cited.path);
    if (!group) {
      group = { doc: cited.path, members: [] };
      groups.set(cited.path, group);
      units.push({ group });
    }
    group.members.push({ parked: entry, start: cited.start, end: cited.end, quote: cited.quote, section: entry.result.pending.candidate.section ?? null });
  }
  const jobs = [];
  for (const unit of units) {
    if (unit.alone) {
      jobs.push({ alone: unit.alone });
      continue;
    }
    const { group } = unit;
    if (!decisionContext.docTexts.has(group.doc)) decisionContext.docTexts.set(group.doc, await readRootFile(root, group.doc));
    const read = decisionContext.docTexts.get(group.doc);
    const lines = read.problem ? null : fileLines(read.text);
    const { batches, singles } = lines
      ? splitIntoBatches(lines, group.members, { batchSize: config.ai.batch_size, maxChars: config.ai.batch_max_chars })
      : { batches: [], singles: group.members };
    for (const members of batches) jobs.push({ doc: group.doc, lines, members });
    for (const member of singles) jobs.push({ alone: member.parked });
  }
  await runOrdered(jobs, {
    concurrency,
    run: runJob,
    apply: async (_job, outcomes) => {
      for (const { parked: entry, ai } of outcomes) await finishParked(entry, ai);
    },
  });

  const reanchored = items.reduce((sum, entry) => sum + (entry.reanchored ?? 0), 0);
  const result = {
    ...base,
    items,
    counts,
    closed,
    reanchored,
    retried,
    retried_after_failure: queued.filter((entry) => entry.afterFailure).length,
    retry_pending: Math.max(0, retryPending - retried),
    free_path: { queued: freeQueued.length, pending: freeAll.length - freeQueued.length },
    decided: decidedByPath(items, counts.deferred),
    escalation_causes: countEscalationCauses(items.filter((entry) => entry.decision === 'escalate')),
    timing: { ...timing, elapsed_ms: Date.now() - runStarted },
    // What the provider cost this run, and why it stopped if it did.
    ai_calls: reviewer.calls,
    // The most reviewer calls that may be in flight at once (auto_review.ai.concurrency).
    ai_concurrency: concurrency,
    // Calls that reviewed several candidates of one doc at once, and
    // how many candidates got their verdict from one.
    batched,
    ai_failures: reviewer.failures,
    ...summarizeProviders(reviewer),
    // After a fallback, the provider that finished the run.
    provider: reviewer.provider,
    ...(aiState.unavailable ? { ai_unavailable: summarizeUnavailable(aiState.unavailable) } : {}),
  };
  return { ...result, text: renderAutoReview(result) };
}

// Closes the open questions the AI reviewer confirms `answer` answers. Writes
// nothing in a dry run. Returns { closed: [{ question_id, answer_id, closed_by,
// score, written }], ledger } (the reloaded ledger after writes).
async function closeAnsweredQuestions(root, semantic, answer, ledger, { dryRun, now, deadline }) {
  let closable;
  try {
    closable = await findClosableQuestions(semantic, answer, ledger, { deadline });
  } catch (error) {
    return { closed: [{ answer_id: answer.id, error: oneLine(error.message, 160) }], ledger: null };
  }
  const closed = [];
  let wrote = false;
  for (const item of closable) {
    const tombstone = buildQuestionClosure(item.question, answer, { score: item.score, verdict: item.answer }, now);
    const entry = { question_id: item.question.id, answer_id: answer.id, closed_by: tombstone.id, score: item.score, written: false };
    if (!dryRun) {
      const written = await retireAcceptedRecord(projectReviewQueue(root), item.question.id, tombstone, { now });
      if (written.ok) {
        entry.written = true;
        wrote = true;
      } else {
        entry.error = oneLine(written.diagnostics.map((diagnosticItem) => diagnosticItem.code).join(', '), 200);
      }
    }
    closed.push(entry);
  }
  if (!wrote) return { closed, ledger: null };
  const reloaded = await readMemoryLedger(root);
  return { closed, ledger: reloaded.diagnostics.length === 0 ? reloaded.records : null };
}

// Structured result without the operation envelope (for --json and MCP).
export function autoReviewPayload(result) {
  const { ok: _ok, text: _text, ...payload } = result;
  return payload;
}

// ---------------------------------------------------------------------------
// Digest

const ISO_SECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

// `since` is a UTC timestamp or a relative window like `24h` or `7d`; the
// default is the last DEFAULT_DIGEST_DAYS days.
export function resolveSince(since, now = new Date()) {
  if (since === undefined || since === null) {
    return { ok: true, since: isoSeconds(new Date(now.getTime() - DEFAULT_DIGEST_DAYS * 86400000)) };
  }
  if (typeof since === 'string' && ISO_SECONDS.test(since) && !Number.isNaN(Date.parse(since))) return { ok: true, since };
  const relative = typeof since === 'string' ? since.match(/^(\d{1,4})([hd])$/) : null;
  if (relative) {
    const hours = Number(relative[1]) * (relative[2] === 'd' ? 24 : 1);
    return { ok: true, since: isoSeconds(new Date(now.getTime() - hours * 3600000)) };
  }
  return failure([diagnostic('input.invalid', 'since', 'must be a UTC timestamp like 2026-09-18T00:00:00Z or a window like 24h or 7d')]);
}

function isAutoReviewed(record) {
  return record.review?.reviewed_by === 'auto' && record.review?.auto_review;
}

function digestEntry(record) {
  return {
    id: record.id,
    type: record.type,
    subject: record.subject,
    reason: record.review.auto_review.reason,
    tier: record.review.auto_review.tier,
    reviewed_at: record.review.reviewed_at,
  };
}

function byReviewedAtDesc(left, right) {
  return right.reviewed_at.localeCompare(left.reviewed_at) || left.id.localeCompare(right.id);
}

// Current accepted records the freshness recheck escalated (still possibly
// stale and waiting for a human), newest first.
function staleEscalations(ledger, states) {
  return currentAcceptedRecords(ledger)
    .filter((record) => states.get(record.id)?.last_event === 'escalate')
    .map((record) => {
      const state = states.get(record.id);
      return { id: record.id, type: record.type, subject: record.subject, reason: state.reason, since: state.last_at };
    })
    .sort((left, right) => right.since.localeCompare(left.since) || left.id.localeCompare(right.id));
}

// Pure digest data from the ledger and inbox (and freshness states, when
// given). Deterministic for the same inputs.
export function buildReviewDigest(ledger, inbox, { since, freshness = new Map() }) {
  const inWindow = (record) => record.review.reviewed_at >= since;
  const decided = ledger.filter((record) => isAutoReviewed(record) && inWindow(record));
  const decisions = (value) => decided.filter((record) => record.review.auto_review.decision === value);
  const escalated = inbox.filter((record) => record.status === 'candidate' && isAutoReviewed(record) && record.review.state === 'needs-human');
  return {
    since,
    counts: {
      accepted: decisions('accept').length,
      merged: decisions('merge').length,
      rejected: decisions('reject').length,
      escalated: escalated.filter(inWindow).length,
    },
    escalated: escalated.map(digestEntry).sort(byReviewedAtDesc),
    // What is actually producing the queue (bug B19). A digest dominated by
    // ai_below_threshold or ai_insufficient is a tuning problem, not 200
    // separate judgement calls.
    escalation_causes: countEscalationCauses(escalated.map((record) => ({ stages: record.review.auto_review.stages }))),
    retryable: escalated.filter(isRetryableEscalation).length,
    rejected: decisions('reject').map(digestEntry).sort(byReviewedAtDesc),
    stale: staleEscalations(ledger, freshness),
    retired: decisions('retire').map(digestEntry).sort(byReviewedAtDesc),
    closed: decisions('close').map(digestEntry).sort(byReviewedAtDesc),
    unreviewed: inbox.filter((record) => record.status === 'candidate' && record.review?.state === 'unreviewed').length,
  };
}

// Record text is data: one line, no backticks, so it cannot restructure the page.
function digestText(value, limit) {
  return oneLine(value, limit).replace(/`/g, "'");
}

export function renderReviewDigest(digest) {
  const { counts } = digest;
  const lines = [
    '# Project Memory Review Digest',
    '',
    MEMORY_DATA_NOTICE,
    '',
    `Since ${digest.since}, auto-review accepted ${counts.accepted}, merged ${counts.merged} duplicate(s), rejected ${counts.rejected}, and escalated ${counts.escalated} record(s) to a human.`,
    '',
    `## Needs A Human (${digest.escalated.length})`,
    '',
  ];
  if (digest.escalated.length === 0) lines.push('Nothing needs a human right now.');
  for (const item of digest.escalated) {
    lines.push(`- \`${item.id}\` ${item.type}: ${digestText(item.subject, 120)}. Why: ${digestText(item.reason, 300)}`);
  }
  if (digest.escalated.length > 0) {
    const causes = Object.entries(digest.escalation_causes ?? {});
    if (causes.length > 0) lines.push('', `By cause: ${causes.map(([cause, count]) => `${cause} ${count}`).join(', ')}.`);
    if (digest.retryable > 0) {
      lines.push(`${digest.retryable} of these escalated on the evidence or reviewer stage; \`${cliName()} review auto --retry-escalated\` re-runs those with the citations re-anchored to the current text.`);
    }
    lines.push('', `Decide each with \`${cliName()} review accept <id> --reviewer human\`, \`review reject <id> --reviewer human\`, or \`review edit <id>\` followed by \`review auto\`.`);
  }
  lines.push('', `## Rejected Automatically (${digest.rejected.length})`, '');
  if (digest.rejected.length === 0) lines.push('None in this window.');
  for (const item of digest.rejected.slice(0, DIGEST_REJECTED_LIMIT)) {
    lines.push(`- \`${item.id}\` ${item.type}: ${digestText(item.subject, 120)}. Why: ${digestText(item.reason, 300)}`);
  }
  if (digest.rejected.length > DIGEST_REJECTED_LIMIT) lines.push(`- and ${digest.rejected.length - DIGEST_REJECTED_LIMIT} more (\`mnema list --status rejected\`).`);
  if (digest.rejected.length > 0) lines.push('', 'A wrong rejection is undone by recording the fact again with better evidence.');
  lines.push('', `## Possibly Stale Memory (${digest.stale.length})`, '');
  if (digest.stale.length === 0) lines.push('No accepted record is waiting for a human after a freshness recheck.');
  for (const item of digest.stale) {
    lines.push(`- \`${item.id}\` ${item.type}: ${digestText(item.subject, 120)}. Why: ${digestText(item.reason, 300)}`);
  }
  if (digest.stale.length > 0) {
    lines.push('', 'Their cited evidence changed after review. Re-record the fact with current evidence and supersede the old record, or supersede it with a record saying why it no longer holds.');
  }
  lines.push('', `## Retired By Recheck (${digest.retired.length})`, '');
  if (digest.retired.length === 0) lines.push('None in this window.');
  for (const item of digest.retired.slice(0, DIGEST_REJECTED_LIMIT)) {
    lines.push(`- \`${item.id}\` ${item.type}: ${digestText(item.subject, 120)}. Why: ${digestText(item.reason, 300)}`);
  }
  if (digest.retired.length > DIGEST_REJECTED_LIMIT) lines.push(`- and ${digest.retired.length - DIGEST_REJECTED_LIMIT} more (\`mnema list --status retired\`).`);

  if (digest.closed.length > 0) {
    lines.push('', `## Open Questions Closed Automatically (${digest.closed.length})`, '');
    for (const item of digest.closed.slice(0, DIGEST_REJECTED_LIMIT)) {
      lines.push(`- \`${item.id}\` ${item.type}: ${digestText(item.subject, 120)}. Why: ${digestText(item.reason, 300)}`);
    }
    lines.push('', 'Each was confirmed answered by the AI reviewer. Record the question again if it is still open.');
  }

  lines.push('', '## Not Yet Reviewed', '');
  lines.push(digest.unreviewed === 0
    ? 'Every candidate has been through auto-review.'
    : `${digest.unreviewed} candidate(s) have not been through auto-review yet; run \`${cliName()} review auto\`.`);
  lines.push('');
  return lines.join('\n');
}

async function writeDigestFile(root, contents) {
  const dir = memoryPaths(root).projections;
  await mkdir(dir, { recursive: true });
  const path = join(dir, REVIEW_DIGEST_FILENAME);
  await atomicWriteFile(path, contents, { fsync: false });
  return `${storeDirPosix()}/projections/${REVIEW_DIGEST_FILENAME}`;
}

// Builds the digest and, unless `write` is false, writes
// projections/review-digest.md. Read-only apart from that file.
export async function reviewDigest(root, { since, now = new Date(), write = true } = {}) {
  const window = resolveSince(since, now);
  if (!window.ok) return window;
  const ledger = await readMemoryLedger(root);
  if (ledger.diagnostics.length > 0) return failure(ledger.diagnostics);
  const inbox = await readMemoryInbox(root);
  if (inbox.diagnostics.length > 0) return failure(inbox.diagnostics);

  const log = await loadFreshnessEvents(root, ledger.records);
  if (!log.ok) return log;

  const digest = buildReviewDigest(ledger.records, inbox.records, { since: window.since, freshness: foldFreshness(ledger.records, log.events) });
  const text = renderReviewDigest(digest);
  const written = write ? await writeDigestFile(root, text) : null;
  return { ok: true, ...digest, written, text };
}

// ---------------------------------------------------------------------------
// Hook trigger

export const TRIGGER_BY_EVENT = Object.freeze({
  stop: 'session-end',
  'session-end': 'session-end',
  // Pre-compact captures the same transcript as session-end, so it shares that policy trigger.
  'pre-compact': 'session-end',
  'post-commit': 'post-commit',
});

// Starts `mnema review auto --background` detached when the policy
// enables the trigger for this hook event and some candidate is unreviewed.
// Returns at once; the child is time-boxed by auto_review.timeout_ms and logs
// to hook.log. The environment is inherited (keys stay out of the command
// line; the child reads them from the environment or the Keychain).
export async function triggerAutoReview(root, event, { spawnImpl = spawn, env = process.env } = {}) {
  const trigger = TRIGGER_BY_EVENT[event];
  if (!trigger) return { triggered: false, reason: 'event has no auto-review trigger' };
  const policy = await loadPolicy(root);
  if (!policy.ok) return { triggered: false, reason: 'policy is invalid' };
  const config = normalizeAutoReviewConfig(policy.policy.auto_review);
  if (!config.trigger.includes(trigger)) return { triggered: false, reason: `auto_review.trigger does not include ${trigger}` };

  let inboxText = '';
  try {
    inboxText = await readFile(memoryPaths(root).inbox, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (!/"state"\s*:\s*"unreviewed"/.test(inboxText)) return { triggered: false, reason: 'no unreviewed candidates' };
  if (await lockIsHeld(root)) return { triggered: false, reason: 'an auto-review run is in progress' };
  // Nothing new, provider down, or a run too recent (auto-review-quiet.mjs).
  const quiet = await quietDecision(root, config, { env });
  if (quiet.skip) return { triggered: false, reason: quiet.skip, quiet: true };

  const child = spawnImpl(process.execPath, [CLI_PATH, 'review', 'auto', '--root', root, '--background'], {
    cwd: root,
    detached: true,
    stdio: 'ignore',
    env,
  });
  child.on?.('error', () => {});
  child.unref?.();
  return { triggered: true, reason: `started background auto-review (${trigger})` };
}

// The background run behind the trigger: time-boxed, then refreshes the
// digest. Returns a one-line summary for hook.log. While the configured AI
// provider is down it decides only what needs no reviewer call. It records a
// fingerprint afterwards so the trigger can tell when nothing new has come in
// (auto-review-quiet.mjs), and re-warms embeddings only when it changed records.
export async function runBackgroundAutoReview(root, { now = new Date(), env = process.env } = {}) {
  const policy = await loadPolicy(root);
  if (!policy.ok) return { ok: false, summary: `policy invalid: ${policy.diagnostics.map((item) => item.code).join(', ')}` };
  const config = normalizeAutoReviewConfig(policy.policy.auto_review);
  const startedAt = now.toISOString();
  const down = await downProvider(root, config, { now, env });
  const result = await runAutoReview(root, { deadline: Date.now() + config.timeout_ms, now, env, freeOnly: down !== null });
  if (!result.ok) return { ok: false, summary: `auto-review failed: ${result.diagnostics.map((item) => item.code).join(', ')}` };
  if (result.skipped) return { ok: true, summary: 'auto-review skipped: another run is in progress' };
  const digest = await reviewDigest(root, { now });
  const { counts } = result;
  const closedCount = (result.closed ?? []).filter((item) => item.written).length;
  const changed = counts.accepted + counts.merged + counts.rejected + counts.escalated + closedCount > 0;
  // Embed accepted records now, so the pre-tool-use hook's semantic guard
  // finds cached vectors and stays inside its time budget. A run that changed
  // no record has nothing new to embed.
  let warm = { status: 'skipped' };
  if (changed) {
    const ledger = await readMemoryLedger(root);
    if (ledger.diagnostics.length === 0) warm = await warmSemanticCache(root, policy.policy, { env, ledger: ledger.records });
  }
  await writeQuietState(root, { version: 1, started_at: startedAt, finished_at: new Date().toISOString(), fingerprint: await currentFingerprint(root, config) });
  const tail = `${closedCount > 0 ? `, ${closedCount} question(s) closed` : ''}${digest.ok ? '; digest refreshed' : '; digest not written'}${down ? `; AI provider ${down.provider} unavailable until ${down.until ?? 'further notice'}, deterministic checks only` : ''}${warm.status === 'used' ? '; embeddings warm' : warm.status === 'failed' ? '; embeddings warm failed' : ''}`;
  return {
    ok: true,
    summary: `auto-review (${result.provider}): ${counts.accepted} accepted, ${counts.merged} merged, ${counts.rejected} rejected, ${counts.escalated} escalated, ${counts.deferred} deferred, ${counts.failed} failed, ${counts.skipped_changed} skipped (changed)${tail}`,
  };
}

// ---------------------------------------------------------------------------
// Triage (`mnema review triage`): the deterministic checks over the whole
// inbox, no reviewer, no limit. A candidate whose every evidence entry is a
// file in an `archive` or `transient` doc (doc_import.classes) can never be
// accepted: archive docs are searchable chunks and transient docs are not
// imported, so it is rejected. Then the usual machine decisions (quote gone,
// exact duplicate) run for every remaining candidate. Same journaled writes as
// auto-review, in batches, one candidate at a time under the review lock.

const TRIAGE_BATCH = 100;
const NEVER_REVIEWED_CLASSES = new Set(['archive', 'transient']);
// Types a baseline cut leaves for review unless an accepted near-duplicate exists.
export const BASELINE_KEEP_TYPES = Object.freeze(['trap', 'invariant', 'decision', 'operator_action']);

// The class (archive or transient) that keeps a candidate from ever being
// reviewed as a fact, or null: every evidence entry must be a file in such a
// doc. One non-file entry (commit, transcript) leaves the candidate alone.
function neverReviewedClass(candidate, classes) {
  const evidence = candidate.evidence ?? [];
  if (evidence.length === 0) return null;
  const found = [];
  for (const entry of evidence) {
    if (entry.kind !== 'file') return null;
    const ref = parseFileRef(entry.ref);
    if (!ref) return null;
    const name = docClass(ref.path, classes);
    if (!NEVER_REVIEWED_CLASSES.has(name)) return null;
    found.push(name);
  }
  return found[0];
}

function triageReject(hash, reason, detail = reason) {
  return { decision: 'reject', reason, stages: [stage('evidence', 'fail', detail)], tier: null, model: null, ai: null, aiMs: null, verification: null, hash, retry: 0 };
}

const classReject = (hash, name) => triageReject(hash, `doc class ${name}: never reviewed as a fact`);

// Baseline cut: candidates created before the cut. No created_at never cuts.
function createdBefore(candidate, cutMs) {
  const created = Date.parse(candidate.created_at ?? '');
  return Number.isFinite(created) && created < cutMs;
}

// Is there a current accepted near-duplicate of the candidate? Same semantic
// path as auto-review with no reviewer (zero model calls); lexical fallback
// when embeddings are off. Returns the accepted record id or null.
async function acceptedNearDuplicate(candidate, { semantic, ledger, config, policy }) {
  if (semantic) {
    try {
      const check = await semanticDuplicateCheck(semantic, candidate, ledger, { minConfidence: config.min_confidence, exclude: candidate.supersedes ?? [] });
      return check.decision === 'merge' ? check.mergedInto : null;
    } catch (error) {
      process.stderr.write(`triage: semantic check failed for ${candidate.id} (${oneLine(error.message, 160)}); kept for review\n`);
      return null;
    }
  }
  const threshold = normalizeSemanticConfig(policy.semantic).lexical_agreement;
  const currentIds = new Set(currentAcceptedRecords(ledger).map((record) => record.id));
  const match = duplicateStage(candidate, ledger).related.find((record) => currentIds.has(record.id)
    && record.type === candidate.type && record.scope === candidate.scope
    && lexicalAgreement(candidate.statement, record.statement) >= threshold && !valuesDiffer(candidate.statement, record.statement));
  return match?.id ?? null;
}

function renderBaseline(baseline) {
  const lines = [`Baseline cut ${baseline.before}: ${baseline.rejected} rejected (${baseline.near_duplicate_rejected} of them near-duplicates of accepted memory)`];
  lines.push(`  kept types: ${baseline.keep_types.length > 0 ? baseline.keep_types.join(', ') : 'none'}; near-duplicates found by ${baseline.dedupe}`);
  const kept = Object.entries(baseline.kept_by_type).sort(([a], [b]) => a.localeCompare(b));
  lines.push(`  kept for review: ${kept.length > 0 ? kept.map(([type, count]) => `${type} ${count}`).join(', ') : 'none'}`);
  for (const [path, count] of Object.entries(baseline.kept_by_doc)) lines.push(`    ${path}: ${count}`);
  return lines;
}

function renderTriage(result) {
  const lines = [`Triage${result.dry_run ? ' (dry run, nothing written)' : ''}: ${result.before} unreviewed candidate(s) in the inbox`];
  for (const [reason, count] of Object.entries(result.reasons)) lines.push(`  ${reason}: ${count}`);
  if (Object.keys(result.reasons).length === 0) lines.push('  nothing to decide deterministically');
  if (result.failed > 0) lines.push(`  failed writes: ${result.failed}`);
  if (result.skipped_changed > 0) lines.push(`  skipped (changed meanwhile): ${result.skipped_changed}`);
  if (result.baseline) lines.push(...renderBaseline(result.baseline));
  lines.push(`Remaining unreviewed: ${result.after}`);
  return `${lines.join('\n')}\n`;
}

// Options: dryRun, now, env, before (ISO baseline cut: reject the candidates
// created before it that the checks leave open, except keepTypes without an
// accepted near-duplicate), keepTypes. Returns { ok, dry_run, before, after, reasons
// (count per reason), failed, skipped_changed, text } or a failure.
export async function runTriage(root, { dryRun = false, now = new Date(), before = null, keepTypes = BASELINE_KEEP_TYPES, env = process.env } = {}) {
  const lock = dryRun ? null : await acquireLock(root);
  if (!dryRun && !lock) {
    const result = { ok: true, dry_run: dryRun, before: 0, after: 0, reasons: {}, failed: 0, skipped_changed: 0, skipped: 'Another auto-review run is in progress; nothing was done.' };
    return { ...result, text: `${result.skipped}\n` };
  }
  try {
    return await triageLocked(root, { dryRun, now, before, keepTypes, env });
  } finally {
    if (lock) await releaseLock(lock);
  }
}

async function triageLocked(root, { dryRun, now, before, keepTypes, env }) {
  const inputs = await loadInputs(root);
  if (!inputs.ok) return inputs;
  const config = normalizeAutoReviewConfig(inputs.policy.auto_review);
  const docConfig = normalizeDocImportConfig(inputs.policy.doc_import);
  const cutMs = before ? Date.parse(before) : null;
  const pending = inputs.inbox.filter((candidate) => candidate.status === 'candidate'
    && (candidate.review?.state === 'unreviewed'
      // A baseline cut also takes what auto-review escalated (never what a person or agent did).
      || (before && candidate.review?.state === 'needs-human' && candidate.review.reviewed_by === 'auto' && createdBefore(candidate, cutMs))));
  const git = createGitRunner(root);
  const context = {
    policy: inputs.policy,
    config,
    reviewer: { provider: 'none' },
    git,
    reanchor: createReanchorContext(root, { git }),
    branchMergeCache: createBranchMergeCache(root, { contentBudgetMs: BRANCH_COMPARE_MS }),
    worktreeCache: new Map(),
    hookState: await readHookState(root),
    now,
    deadline: null,
    semantic: null,
    aiState: {},
    trustedSections: docConfig.trusted_sections,
    docTexts: new Map(),
    ledger: inputs.ledger,
  };
  const reasons = {};
  const tally = (key) => { reasons[key] = (reasons[key] ?? 0) + 1; };
  let failed = 0;
  let skippedChanged = 0;
  let decided = 0;

  const baseline = before ? { before, keep_types: [...keepTypes], rejected: 0, near_duplicate_rejected: 0, kept_by_type: {}, kept_by_doc: {}, dedupe: 'lexical' } : null;
  const keptByDoc = new Map();
  let semantic = null;
  let closeSemantic = null;
  if (before) {
    const opened = await openSemantic(root, inputs.policy, { env, reviewer: null, persist: !dryRun, batch: true });
    if (opened.off) baseline.dedupe = `lexical (${opened.off})`;
    else {
      semantic = opened;
      closeSemantic = () => opened.flush();
      baseline.dedupe = opened.provider.description;
    }
  }
  const BASELINE_REASON = `baseline cut ${before}: superseded by the reviewed baseline`;

  const decide = async (candidate) => {
    const hash = reviewInputHash(candidate, config, 'none');
    const name = neverReviewedClass(candidate, docConfig.classes);
    if (name) return { result: classReject(hash, name), key: `rejected, doc class ${name}` };
    const result = await decideCandidate(root, candidate, { ...context, hash, retry: 0, deterministicOnly: true });
    if (result.decision === 'reject') return { result, key: 'rejected, evidence contradicted (quote gone)' };
    if (result.decision === 'merge') return { result, key: 'merged, exact duplicate of accepted memory' };
    if (!before || !createdBefore(candidate, cutMs)) return null;
    if (!keepTypes.includes(candidate.type)) return { result: triageReject(hash, BASELINE_REASON), key: 'rejected, baseline cut', cut: true };
    const near = await acceptedNearDuplicate(candidate, { semantic, ledger: inputs.ledger, config, policy: inputs.policy });
    if (near) return { result: triageReject(hash, BASELINE_REASON, `${BASELINE_REASON}; near-duplicate of accepted ${near}`), key: 'rejected, baseline cut (near-duplicate of accepted memory)', cut: true, near: true };
    baseline.kept_by_type[candidate.type] = (baseline.kept_by_type[candidate.type] ?? 0) + 1;
    const doc = citedDocPaths(candidate)[0] ?? '(no document)';
    keptByDoc.set(doc, (keptByDoc.get(doc) ?? 0) + 1);
    return null;
  };

  try {
    if (semantic) {
      const keepers = pending.filter((candidate) => keepTypes.includes(candidate.type) && createdBefore(candidate, cutMs));
      await prefetchCandidateVectors(semantic, keepers);
    }
    for (let start = 0; start < pending.length; start += TRIAGE_BATCH) {
      for (const candidate of pending.slice(start, start + TRIAGE_BATCH)) {
        const outcome = await decide(candidate);
        if (!outcome) continue;
        if (!dryRun) {
          const written = await commitDecision(root, candidate, outcome.result, now, { contentHash: candidateContentHash(candidate) });
          if (!written.ok) {
            if (candidateChanged(written.diagnostics)) skippedChanged += 1;
            else failed += 1;
            continue;
          }
        }
        decided += 1;
        tally(outcome.key);
        if (outcome.cut) {
          baseline.rejected += 1;
          if (outcome.near) baseline.near_duplicate_rejected += 1;
        }
      }
    }
  } finally {
    if (closeSemantic) await closeSemantic();
  }
  if (baseline) baseline.kept_by_doc = Object.fromEntries([...keptByDoc].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 20));
  const countOf = (prefix) => Object.entries(reasons).filter(([key]) => key.startsWith(prefix)).reduce((sum, [, count]) => sum + count, 0);
  const result = { ok: true, dry_run: dryRun, before: pending.length, after: pending.length - decided, rejected: countOf('rejected'), merged: countOf('merged'), reasons, failed, skipped_changed: skippedChanged, ...(baseline ? { baseline } : {}) };
  return { ...result, text: renderTriage(result) };
}
