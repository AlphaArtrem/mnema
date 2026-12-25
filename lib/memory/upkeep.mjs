// Scheduled upkeep: `mnema upkeep [--dry-run] [--time-budget <s>]`.
//
// One unattended job that keeps memory current with nobody watching. It wraps
// the `maintain` steps (operations.mjs freshnessCheckStep, indexStep,
// embeddingsStep, projectionsStep) and adds the automatic work that otherwise
// only runs from hooks. Steps, in order:
//
//   validate      self-repair (self-repair.mjs), then ledger, inbox,
//                 freshness log, and policy (always runs)
//   freshness     full freshness check, then a recheck of what it flags
//   doc-import    continues doc fact extraction for docs already imported
//                 (doc-import.mjs): changed docs and unfinished AI sections
//   auto-review   the whole inbox, in passes of 500 until done or out of time
//   embeddings    warms the embedding cache for every current accepted record
//                 (always runs: the end of the time budget is reserved for it,
//                 so records accepted this run are embedded this run)
//   index         rebuilds the SQLite index
//   projections   rewrites every projection
//   doc-blocks    refreshes mnema marker blocks in docs that already have
//                 markers (a doc without markers is never written)
//   docs-drift    checks the configured docs against memory
//   compaction    writes the compaction summary
//   retention     at most once a day: archives long-inactive rejected and
//                 superseded records, compacts the freshness log, and prunes
//                 old backups and unused embedding caches (retention.mjs)
//   digest        writes projections/review-digest.md
//   report        builds the health report and writes projections/report.html
//
// Routine findings (drift, escalations, possibly stale records, a provider
// that is down) never fail the run: `ok` stays true and the CLI exits 0. Only
// broken memory (an invalid ledger, inbox, freshness log, or policy) is
// `ok: false`, exit 1. A step that throws is recorded as `failed` with its
// error, and the later steps still run.
//
// Each real run holds `.mnema/cache/upkeep.lock` (an overlapping run skips;
// the lock only serialises runs, memory.lock protects the data) and writes `.mnema/cache/upkeep-last.json`: times, per-step durations and
// counts, errors, and how many items need a human. The session-start hook reads
// that record for its review note and to start a catch-up run when the last
// run is older than `upkeep.catch_up_hours`. A dry run takes no lock, writes
// nothing (not even the embedding cache or the run record), and reports what
// a real run would do.
import { spawn } from 'node:child_process';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { atomicWriteFile } from './atomic-file.mjs';
import { describeRepair, repairMemory } from './self-repair.mjs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { memoryPaths } from './store.mjs';
import { sweepThreads } from './threads.mjs';
import { acquireRunLock, runLockIsHeld } from './lock.mjs';
import { loadPolicy } from './policy.mjs';
import { normalizeUpkeepConfig, UPKEEP_STEPS } from './upkeep-config.mjs';
import { normalizeMaintenanceConfig } from './maintenance-config.mjs';
import { loadProjectDocs } from './doc-files.mjs';
import { parseDocBlocks } from './doc-blocks.mjs';
import { REPORT_HTML_FILENAME } from './report.mjs';
import { createAiBudget, isFailedReviewEscalation, mayAcceptWithoutAi, REVIEW_DIGEST_FILENAME } from './auto-review.mjs';
import { normalizeAutoReviewConfig } from './auto-review-config.mjs';
import { normalizeDocImportConfig } from './doc-import-config.mjs';
import { runDocImport } from './doc-import.mjs';
import { retentionIsDue, runRetention } from './retention.mjs';
import { describeProviderSwitch } from './ai-health.mjs';
import {
  checkDocsDrift,
  compactMemory,
  embeddingsStep,
  freshnessCheckStep,
  indexStep,
  lexicalIndexEnabled,
  loadValidatedMemory,
  maintenanceStep,
  memoryReport,
  projectionsStep,
  recheckFreshness,
  reportPayload,
  reviewDigest,
  runAutoReview,
  runTriage,
  syncDocBlocks,
  writeReportHtml,
} from './operations.mjs';
import { cliName, storeDirPosix } from './layout.mjs';

const CLI_PATH = fileURLToPath(new URL('../../bin/mnema.mjs', import.meta.url));

export const UPKEEP_RECORD_FILENAME = 'upkeep-last.json';
export const UPKEEP_LOCK_FILENAME = 'upkeep.lock';
export const UPKEEP_RECORD_SCHEMA = 'mnema.upkeep-run.v1';
// Written when a real run starts and marked finished when it ends, so a run
// that was killed (the background hard stop) or crashed is still seen.
export const UPKEEP_ATTEMPT_FILENAME = 'upkeep-attempt.json';
// How long catch-up waits after a run that did not finish.
export const UPKEEP_FAILED_BACKOFF_HOURS = 24;
// Read at call time: one nightly run visits stores in different directories.
const digestPath = () => `${storeDirPosix()}/projections/${REVIEW_DIGEST_FILENAME}`;

// Steps bounded by the time budget: once it is spent they are skipped. They
// stop at the budget minus a reserve, which is kept for embeddings (pilot bug
// B7: a budget spent on review left new records unembedded until the next
// run). The rest are local and fast, so they always run and the outputs stay
// coherent.
const BUDGETED_STEPS = new Set(['freshness', 'doc-import', 'auto-review']);
const RESERVE = Object.freeze({ share: 0.1, minMs: 5000, maxMs: 60000 });

// Milliseconds at the end of the budget kept for embeddings.
export function embeddingsReserveMs(budgetS) {
  return Math.min(RESERVE.maxMs, Math.max(RESERVE.minMs, Math.round(budgetS * 1000 * RESERVE.share)));
}
// Auto-review runs in passes of this many candidates (its per-call maximum).
const AUTO_REVIEW_PASS = 500;
const AUTO_REVIEW_MAX_PASSES = 20;
const ERROR_CHARS = 300;

function diagnostic(code, path, message) {
  return { code, path, message };
}

function oneLine(text, limit = ERROR_CHARS) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > limit ? `${value.slice(0, limit - 3)}...` : value;
}

function isoSeconds(date) {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function codes(result) {
  return (result.diagnostics ?? []).map((item) => item.code).join(', ');
}

// ---------------------------------------------------------------------------
// Lock and run record

function lockPath(root) {
  return join(memoryPaths(root).cache, UPKEEP_LOCK_FILENAME);
}

function recordPath(root) {
  return join(memoryPaths(root).cache, UPKEEP_RECORD_FILENAME);
}

// True when a live upkeep run holds the lock (the check before starting a
// catch-up run). A run that died leaves a lock that is not live.
export function upkeepLockIsHeld(root) {
  return runLockIsHeld(lockPath(root));
}

// Takes the run lock without waiting. Returns the held lock, or null when a
// live run holds it. The lock heartbeats while the run lives (up to the 3600 s
// budget) and a dead run's lock is taken over, so there is no age limit to
// guess. It only serialises upkeep runs: data is protected by memory.lock.
function acquireUpkeepLock(root) {
  return acquireRunLock(lockPath(root), 'upkeep run');
}

// The last run record, or null when there is none or it cannot be read (a
// corrupt record only means the next session starts a catch-up run).
export async function readUpkeepRecord(root) {
  let text;
  try {
    text = await readFile(recordPath(root), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
  try {
    const parsed = JSON.parse(text);
    return parsed?.schema === UPKEEP_RECORD_SCHEMA && typeof parsed.finished_at === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

function attemptPath(root) {
  return join(memoryPaths(root).cache, UPKEEP_ATTEMPT_FILENAME);
}

// The last run attempt ({ started_at, pid, finished? }), or null when there is
// none or it cannot be read.
export async function readUpkeepAttempt(root) {
  let text;
  try {
    text = await readFile(attemptPath(root), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
  try {
    const parsed = JSON.parse(text);
    return typeof parsed?.started_at === 'string' ? parsed : null;
  } catch {
    // A torn marker only means the back-off is not applied once.
    return null;
  }
}

async function writeUpkeepAttempt(root, attempt) {
  await mkdir(memoryPaths(root).cache, { recursive: true });
  await atomicWriteFile(attemptPath(root), `${JSON.stringify(attempt)}\n`);
}

async function writeUpkeepRecord(root, record) {
  await mkdir(memoryPaths(root).cache, { recursive: true });
  await atomicWriteFile(recordPath(root), `${JSON.stringify(record, null, 2)}\n`);
}

// ---------------------------------------------------------------------------
// Options

export function resolveTimeBudget(value, config) {
  if (value === undefined || value === null) return { ok: true, seconds: config.time_budget_s };
  if (!Number.isInteger(value) || value < 1 || value > 3600) {
    return { ok: false, diagnostics: [diagnostic('input.invalid', 'time_budget', 'must be an integer number of seconds from 1 to 3600')] };
  }
  return { ok: true, seconds: value };
}

// ---------------------------------------------------------------------------
// Steps. Each takes the run context and returns { status, detail, counts }.
// `ctx.memory` is reloaded by the runner after steps that write memory.

// What the recheck may spend of the run's reviewer calls and time. It runs
// before the inbox review and shares both with it, so while candidates wait for
// a reviewer it gets half, and the inbox gets whatever is left.
function recheckShare({ aiBudget, reviewDeadline, memory, steps }) {
  const config = normalizeAutoReviewConfig(memory.policy.auto_review);
  const waits = (candidate) => (candidate.status === 'candidate' && candidate.review?.state === 'unreviewed' && !mayAcceptWithoutAi(candidate, config))
    || isFailedReviewEscalation(candidate);
  if (!steps.includes('auto-review') || !memory.inbox.some(waits)) return { aiBudget, deadline: reviewDeadline };
  const now = Date.now();
  return { aiBudget: { remaining: Math.ceil(aiBudget.remaining / 2) }, deadline: now + Math.max(0, reviewDeadline - now) / 2 };
}

async function freshnessUpkeep(ctx) {
  const check = await freshnessCheckStep(ctx.root, ctx.memory, { check: ctx.dryRun, now: ctx.now, deadline: ctx.reviewDeadline });
  if (!check.ok) throw new Error(`freshness check failed: ${codes(check)}`);
  if (!check.result) return { status: 'skipped', detail: check.step.detail, counts: {} };
  const possiblyStale = check.result.possibly_stale.length;
  const counts = {
    checked: check.result.checked,
    moved: check.result.counts.moved,
    changed: check.result.counts.changed,
    gone: check.result.counts.gone,
    possibly_stale: possiblyStale,
  };
  let detail = check.step.detail;
  // A dry-run check records nothing, so the recheck sees only what is
  // already recorded as possibly stale.
  const share = recheckShare(ctx);
  const allowed = share.aiBudget.remaining;
  const recheck = await recheckFreshness(ctx.root, {
    dryRun: ctx.dryRun,
    limit: AUTO_REVIEW_PASS,
    deadline: share.deadline,
    waitForLock: true,
    now: ctx.now,
    env: ctx.env,
    aiBudget: share.aiBudget,
    ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}),
  });
  if (share.aiBudget !== ctx.aiBudget) ctx.aiBudget.remaining -= allowed - share.aiBudget.remaining;
  if (!recheck.ok) throw new Error(`freshness recheck failed: ${codes(recheck)}`);
  if (recheck.skipped) detail += `; recheck skipped (${oneLine(recheck.skipped, 120)})`;
  else {
    Object.assign(counts, {
      reconfirmed: recheck.counts.reconfirmed,
      retired: recheck.counts.retired,
      escalated: recheck.counts.escalated,
    });
    detail += `; recheck: ${recheck.counts.reconfirmed} reconfirmed, ${recheck.counts.retired} retired, ${recheck.counts.escalated} escalated, ${recheck.counts.deferred} deferred${recheck.ai_switch ? `; ${describeProviderSwitch(recheck.ai_switch)}` : ''}${recheck.ai_unavailable ? `; AI unavailable until ${recheck.ai_unavailable.until} (${recheck.ai_unavailable.class})` : ''}`;
  }
  return { status: ctx.dryRun ? 'checked' : 'checked and recorded', detail, counts, wrote: !ctx.dryRun };
}

async function autoReviewUpkeep(ctx) {
  const total = { accepted: 0, merged: 0, rejected: 0, escalated: 0, unchanged: 0, deferred: 0, failed: 0, skipped_changed: 0 };
  let passes = 0;
  let skipped = null;
  let provider = null;
  let unavailable = null;
  let switched = null;
  // Triage first: the deterministic checks over the whole inbox, no reviewer
  // call, so the passes below start from what only a reviewer can decide.
  const triage = await runTriage(ctx.root, { dryRun: ctx.dryRun, now: ctx.now });
  if (!triage.ok) throw new Error(`triage failed: ${codes(triage)}`);
  total.rejected += triage.rejected ?? 0;
  total.merged += triage.merged ?? 0;
  const triaged = triage.skipped ? '' : `triage: ${triage.rejected} rejected, ${triage.merged} merged; `;
  for (;;) {
    const result = await runAutoReview(ctx.root, {
      dryRun: ctx.dryRun,
      limit: AUTO_REVIEW_PASS,
      deadline: ctx.reviewDeadline,
      now: ctx.now,
      env: ctx.env,
      aiBudget: ctx.aiBudget,
      ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}),
    });
    if (!result.ok) throw new Error(`auto-review failed: ${codes(result)}`);
    provider = result.provider;
    passes += 1;
    if (result.skipped) {
      skipped = result.skipped;
      break;
    }
    for (const key of ['accepted', 'merged', 'rejected', 'escalated', 'failed', 'skipped_changed']) total[key] += result.counts[key];
    total.unchanged = result.counts.unchanged;
    total.deferred = result.counts.deferred;
    unavailable = result.ai_unavailable ?? unavailable;
    switched = result.ai_switch ?? switched;
    const progressed = result.items.length > 0;
    // A dry run writes nothing, so a second pass would repeat the first.
    if (ctx.dryRun || total.deferred === 0 || !progressed || passes >= AUTO_REVIEW_MAX_PASSES) break;
    if (ctx.reviewDeadline !== null && Date.now() >= ctx.reviewDeadline) break;
  }
  if (skipped) return { status: 'skipped', detail: oneLine(skipped, 160), counts: {} };
  return {
    status: ctx.dryRun ? 'previewed' : 'reviewed',
    detail: `${triaged}${provider === 'none' ? 'machine checks only' : provider}: ${total.accepted} accepted, ${total.merged} merged, ${total.rejected} rejected, ${total.escalated} escalated, ${total.deferred} deferred, ${total.failed} failed${total.skipped_changed > 0 ? `, ${total.skipped_changed} skipped (changed)` : ''}${switched ? `; ${describeProviderSwitch(switched)}` : ''}${unavailable ? `; AI unavailable until ${unavailable.until} (${unavailable.class})` : ''}`,
    counts: total,
    wrote: !ctx.dryRun,
  };
}

async function docImportUpkeep(ctx) {
  const { upkeep } = normalizeDocImportConfig(ctx.memory.policy.doc_import);
  if (upkeep === false) {
    return { status: 'skipped', detail: 'doc_import.upkeep is false (memory is SSOT)', counts: {} };
  }
  const result = await runDocImport(ctx.root, {
    resumeOnly: true,
    dryRun: ctx.dryRun,
    deadline: ctx.reviewDeadline,
    now: ctx.now,
    env: ctx.env,
    ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}),
  });
  if (!result.ok) throw new Error(`doc import failed: ${codes(result)}`);
  const totals = result.totals;
  if (totals.docs === 0) return { status: 'none', detail: `no imported docs to continue (${cliName()} import docs starts coverage)`, counts: {} };
  return {
    status: ctx.dryRun ? 'previewed' : 'imported',
    detail: `${totals.extracted} doc(s) extracted, ${totals.unchanged} unchanged; ${result.appended} new candidate(s); ${totals.ai_calls} AI call(s), ${totals.ai_facts} verified, ${totals.ai_dropped} dropped; ${totals.pending + totals.ai_incomplete} doc(s) still to continue${result.ai_unavailable ? `; AI extraction stopped: ${result.ai_unavailable.provider} unavailable until ${result.ai_unavailable.until} (${result.ai_unavailable.class})` : ''}`,
    counts: { docs: totals.extracted, facts: result.appended, ai_calls: totals.ai_calls, ai_dropped: totals.ai_dropped },
    wrote: !ctx.dryRun && result.appended > 0,
  };
}

async function embeddingsUpkeep(ctx) {
  if (ctx.dryRun) return { status: 'skipped', detail: 'dry run writes nothing', counts: {} };
  // The reserve at the end of the budget is this step's own time.
  const deadline = Math.max(ctx.deadline, Date.now() + ctx.reserveMs);
  const result = await embeddingsStep(ctx.root, ctx.memory.policy, ctx.memory.ledger, { env: ctx.env, fetchImpl: ctx.fetchImpl, deadline });
  if (result.warm.status === 'off') return { status: 'off', detail: result.warm.detail, counts: {} };
  const counts = { records: result.warm.records, embedded: result.warm.embedded };
  if (result.warm.status === 'failed') return { status: 'failed', detail: result.warm.detail, counts, error: result.warm.detail };
  return { status: 'warm', detail: result.warm.detail, counts };
}

async function indexUpkeep(ctx) {
  if (ctx.dryRun) return { status: 'skipped', detail: 'dry run writes nothing', counts: {} };
  const result = await indexStep(ctx.root, [...ctx.memory.ledger, ...ctx.memory.inbox], { enabled: lexicalIndexEnabled(ctx.memory.policy) });
  return { status: result.step.status, detail: result.step.detail, counts: {} };
}

async function projectionsUpkeep(ctx) {
  const result = await projectionsStep(ctx.root, ctx.memory.ledger, { check: ctx.dryRun });
  const status = ctx.dryRun && result.step.status === 'out of date' ? 'would be rewritten' : result.step.status;
  return { status, detail: result.step.detail, counts: {} };
}

// Only docs that already contain mnema markers are synced; the doc set is
// maintenance.docs, else README.md, AGENTS.md, CLAUDE.md, and docs/. A doc
// with a malformed marker is left unchanged and reported as an error; the
// well-formed docs are still synced.
async function docBlocksUpkeep(ctx) {
  const docs = await loadProjectDocs(ctx.root, ctx.maintenance.docs ?? []);
  if (!docs.ok) throw new Error(`docs could not be read: ${codes(docs)}`);
  const parsed = docs.docs.map((doc) => ({ doc, parsed: parseDocBlocks(doc.contents) }));
  const malformed = parsed.filter((item) => item.parsed.diagnostics.length > 0).map((item) => item.doc.path);
  const marked = parsed.filter((item) => item.parsed.blocks.length > 0 && item.parsed.diagnostics.length === 0).map((item) => item.doc);
  const error = malformed.length > 0 ? `malformed mnema markers left unchanged in ${malformed.join(', ')}; run ${cliName()} docs drift for the lines` : undefined;
  if (marked.length === 0) {
    return malformed.length > 0
      ? { status: 'failed', detail: error, counts: { docs: 0, updated: 0 }, error }
      : { status: 'none', detail: 'no doc has mnema markers', counts: { docs: 0, updated: 0 } };
  }
  const result = await syncDocBlocks(ctx.root, { paths: marked.map((doc) => doc.absolute), check: ctx.dryRun });
  if (!result.ok) throw new Error(`doc blocks not synced (nothing written): ${oneLine(result.diagnostics.map((item) => `${item.code} ${item.path}`).join(', '), 200)}`);
  const changed = result.files.filter((file) => file.state === (ctx.dryRun ? 'stale' : 'updated')).map((file) => file.path);
  return {
    status: ctx.dryRun ? (changed.length > 0 ? 'would be updated' : 'current') : (changed.length > 0 ? 'updated' : 'current'),
    detail: `${marked.length} doc(s) with markers${changed.length > 0 ? `; ${ctx.dryRun ? 'out of date' : 'updated'}: ${changed.join(', ')}` : ''}${malformed.length > 0 ? `; ${malformed.length} with malformed markers skipped` : ''}`,
    counts: { docs: marked.length, updated: changed.length },
    ...(error ? { error } : {}),
  };
}

async function docsDriftUpkeep(ctx) {
  const semantic = ctx.deadline === null || Date.now() < ctx.deadline;
  const result = await checkDocsDrift(ctx.root, {
    paths: ctx.maintenance.docs ?? [],
    semantic,
    persist: !ctx.dryRun,
    env: ctx.env,
    ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}),
  });
  if (!result.ok) throw new Error(`docs drift failed: ${codes(result)}`);
  const findings = result.findings.filter((item) => item.severity === 'drift').length;
  return {
    status: result.drift ? 'drift' : 'no drift',
    detail: `${result.docs.length} doc file(s), ${findings} drift finding(s), ${(result.suggestions ?? []).length} suggestion(s)`,
    counts: { docs: result.docs.length, drift: findings, suggestions: (result.suggestions ?? []).length },
  };
}

async function compactionUpkeep(ctx) {
  const result = await compactMemory(ctx.root, { dryRun: ctx.dryRun, now: ctx.now });
  if (!result.ok) throw new Error(`compaction failed: ${codes(result)}`);
  return {
    status: ctx.dryRun ? 'planned' : 'written',
    detail: `${result.summaries.length} summary(ies) of ${result.eligible_records} eligible record(s)`,
    counts: { summaries: result.summaries.length, eligible: result.eligible_records },
  };
}

// Not a budgeted step: it is local, and skipping it whenever a slow step used
// up the budget (most runs on a busy store) would mean it never runs.
async function retentionUpkeep(ctx) {
  if (!await retentionIsDue(ctx.root, ctx.now)) {
    return { status: 'skipped', detail: 'ran within the last 24 hours', counts: {} };
  }
  const result = await runRetention(ctx.root, { now: ctx.now, dryRun: ctx.dryRun });
  if (!result.ok) throw new Error(`retention failed: ${codes(result)}`);
  const counts = { archived: result.archived, freshness_dropped: result.freshness_dropped, removed_bytes: result.removed_bytes };
  return {
    status: ctx.dryRun ? 'planned' : 'done',
    detail: `${result.archived} record(s) archived, ${result.freshness_dropped} freshness row(s) dropped, ${Math.round(result.removed_bytes / 1_048_576)} MB of old caches removed`,
    counts,
    wrote: !ctx.dryRun && (result.archived > 0 || result.freshness_dropped > 0),
  };
}

async function digestUpkeep(ctx) {
  const result = await reviewDigest(ctx.root, { now: ctx.now, write: !ctx.dryRun });
  if (!result.ok) throw new Error(`digest failed: ${codes(result)}`);
  ctx.needsReview = result.escalated.length + result.stale.length;
  return {
    status: ctx.dryRun ? 'built' : 'written',
    detail: `${result.escalated.length} escalated candidate(s), ${result.stale.length} possibly stale record(s) need a human; ${result.unreviewed} unreviewed`,
    counts: { escalated: result.escalated.length, possibly_stale: result.stale.length, unreviewed: result.unreviewed },
  };
}

async function reportUpkeep(ctx) {
  const report = await memoryReport(ctx.root, { now: ctx.now, persist: !ctx.dryRun });
  if (!report.ok) throw new Error(`report failed: ${codes(report)}`);
  const payload = reportPayload(report);
  if (!ctx.dryRun) await writeReportHtml(ctx.root, payload);
  ctx.reportStatus = payload.status;
  const problems = payload.action_items.filter((item) => item.severity === 'problem').length;
  return {
    status: ctx.dryRun ? 'built' : 'written',
    detail: `status ${payload.status}, ${problems} problem item(s)${ctx.dryRun ? '' : `; ${storeDirPosix()}/projections/${REPORT_HTML_FILENAME}`}`,
    counts: { problems, action_items: payload.action_items.length },
  };
}

const STEP_RUNNERS = Object.freeze({
  freshness: freshnessUpkeep,
  'doc-import': docImportUpkeep,
  'auto-review': autoReviewUpkeep,
  embeddings: embeddingsUpkeep,
  index: indexUpkeep,
  projections: projectionsUpkeep,
  'doc-blocks': docBlocksUpkeep,
  'docs-drift': docsDriftUpkeep,
  compaction: compactionUpkeep,
  retention: retentionUpkeep,
  digest: digestUpkeep,
  report: reportUpkeep,
});

// ---------------------------------------------------------------------------
// Run

function renderUpkeep(result) {
  const lines = [`# Project Memory Upkeep${result.dry_run ? ' (dry run)' : ''}`, ''];
  if (result.skipped) {
    lines.push(result.skipped, '');
    return lines.join('\n');
  }
  lines.push(`Started ${result.started_at}; ${result.duration_ms} ms of a ${result.time_budget_s} s budget. Status: ${result.status}.`, '', '## Steps', '');
  for (const step of result.steps) {
    lines.push(`- ${step.name}: ${step.status}${step.detail ? ` (${step.detail})` : ''}${step.duration_ms === undefined ? '' : ` [${step.duration_ms} ms]`}`);
  }
  lines.push('');
  if (result.errors.length > 0) {
    lines.push('## Errors', '', ...result.errors.map((item) => `- ${item.step}: ${item.message}`), '');
  }
  lines.push(result.needs_review > 0
    ? `${result.needs_review} item(s) need your review: see ${digestPath()}.`
    : 'Nothing needs a human right now.');
  lines.push(result.dry_run ? 'Dry run: nothing was written.' : `Run record: ${storeDirPosix()}/cache/${UPKEEP_RECORD_FILENAME}.`, '');
  return lines.join('\n');
}

// Runs every enabled step in order. Options: dryRun, timeBudget (seconds,
// overrides upkeep.time_budget_s), now, env and fetchImpl (providers, tests).
// Returns { ok: false, diagnostics } only for broken memory (after recording
// the run), otherwise { ok: true, status, steps, errors, needs_review, ... }.
// Folds thread shards and applies thread retention. Fail-open: a failure is
// logged to hook.log and never fails upkeep.
async function sweepThreadsFailOpen(root, now) {
  try {
    const swept = await sweepThreads(root, { now });
    if (swept.removed > 0) await logUpkeepLine(root, now, `threads: folded ${swept.folded} event(s), removed ${swept.removed} old thread(s)`);
  } catch (error) {
    await logUpkeepLine(root, now, `threads: sweep failed: ${error.message}`);
  }
}

async function logUpkeepLine(root, now, message) {
  try {
    const { cache } = memoryPaths(root);
    await mkdir(cache, { recursive: true });
    await appendFile(join(cache, 'hook.log'), `${now.toISOString()} upkeep info ${String(message).replace(/\s+/g, ' ')}\n`, 'utf8');
  } catch {
    // Logging is best effort; upkeep must not fail because of it.
  }
}

export async function runUpkeep(root, { dryRun = false, timeBudget, now = new Date(), env = process.env, fetchImpl } = {}) {
  const policy = await loadPolicy(root);
  const config = normalizeUpkeepConfig(policy.ok ? policy.policy.upkeep : undefined);
  const budget = resolveTimeBudget(timeBudget, config);
  if (!budget.ok) return budget;
  const base = { ok: true, dry_run: dryRun, time_budget_s: budget.seconds };

  if (policy.ok && !config.enabled) {
    const result = { ...base, status: 'disabled', skipped: 'Upkeep is disabled (upkeep.enabled is false in the policy); nothing was done.' };
    return { ...result, text: renderUpkeep(result) };
  }

  const lock = dryRun ? null : await acquireUpkeepLock(root);
  if (!dryRun && !lock) {
    const result = { ...base, status: 'skipped', skipped: 'Another upkeep run is in progress; nothing was done.' };
    return { ...result, text: renderUpkeep(result) };
  }

  try {
    // Recorded before any step, so a run the hard stop kills is still seen
    // (upkeepIsDue backs off instead of re-firing every session).
    const attempt = { started_at: isoSeconds(now), pid: process.pid };
    if (!dryRun) await writeUpkeepAttempt(root, attempt);
    const result = await runSteps(root, { dryRun, config, policy, budget: budget.seconds, now, env, fetchImpl, base });
    if (!dryRun) await sweepThreadsFailOpen(root, now);
    if (!dryRun) await writeUpkeepAttempt(root, { ...attempt, finished: true });
    return result;
  } finally {
    if (lock) await lock.release();
  }
}

async function runSteps(root, { dryRun, config, policy, budget, now, env, fetchImpl, base }) {
  const startedMs = Date.now();
  const ctx = {
    root,
    dryRun,
    now,
    env,
    fetchImpl,
    deadline: startedMs + budget * 1000,
    // Budgeted steps stop here; the rest of the budget is kept for embeddings.
    reviewDeadline: startedMs + budget * 1000 - embeddingsReserveMs(budget),
    reserveMs: embeddingsReserveMs(budget),
    // One reviewer call budget for the whole run (recheck and auto-review), so
    // a large inbox cannot spend more than auto_review.ai.max_reviews_per_run
    // CLI or API reviews in one night; the rest wait for the next run.
    aiBudget: createAiBudget(normalizeAutoReviewConfig(policy.ok ? policy.policy.auto_review : undefined)),
    steps: config.steps,
    memory: null,
    maintenance: null,
    needsReview: 0,
    reportStatus: null,
  };
  const steps = [];
  const errors = [];

  // validate: self-repair first (self-repair.mjs; not in a dry run), then
  // broken memory ends the run (recorded, then ok: false).
  const validateStarted = Date.now();
  const repair = dryRun ? { repairs: [] } : await repairMemory(root);
  const repaired = repair.repairs.length > 0 ? `; self-repair: ${repair.repairs.map(describeRepair).join('; ')}` : '';
  ctx.memory = policy.ok ? await loadValidatedMemory(root) : policy;
  if (!ctx.memory.ok) {
    const diagnostics = ctx.memory.diagnostics;
    steps.push({ ...maintenanceStep('validate', 'failed', `memory is invalid: ${oneLine(diagnostics.map((item) => item.code).join(', '), 200)}${repaired}`), duration_ms: Date.now() - validateStarted });
    errors.push({ step: 'validate', message: oneLine(diagnostics.map((item) => `${item.code} ${item.path}`).join('; ')) });
    const result = finish({ ...base, status: 'broken' }, { steps, errors, startedMs, now, ctx });
    if (!dryRun) await writeUpkeepRecord(root, recordOf(result));
    return { ok: false, diagnostics, upkeep: result };
  }
  ctx.maintenance = normalizeMaintenanceConfig(ctx.memory.policy.maintenance);
  steps.push({ ...maintenanceStep('validate', 'ok', `${ctx.memory.ledger.length} ledger record(s), ${ctx.memory.inbox.length} inbox candidate(s), policy ${ctx.memory.policySource}${repaired}`), duration_ms: Date.now() - validateStarted });

  for (const name of UPKEEP_STEPS) {
    if (!config.steps.includes(name)) {
      steps.push({ name, status: 'disabled', detail: 'not in upkeep.steps' });
      continue;
    }
    if (BUDGETED_STEPS.has(name) && Date.now() >= ctx.reviewDeadline) {
      steps.push({ name, status: 'skipped', detail: 'time budget used up' });
      continue;
    }
    const started = Date.now();
    let outcome;
    try {
      outcome = await STEP_RUNNERS[name](ctx);
    } catch (error) {
      outcome = { status: 'failed', detail: oneLine(error.message, 200), counts: {}, error: error.message };
    }
    steps.push({ name, status: outcome.status, detail: outcome.detail, duration_ms: Date.now() - started, counts: outcome.counts });
    if (outcome.error !== undefined) errors.push({ step: name, message: oneLine(outcome.error) });
    // Later steps must see what this one wrote.
    if (outcome.wrote) {
      const reloaded = await loadValidatedMemory(root);
      if (!reloaded.ok) {
        errors.push({ step: name, message: `memory is invalid after this step: ${oneLine(reloaded.diagnostics.map((item) => item.code).join(', '))}` });
        const result = finish({ ...base, status: 'broken' }, { steps, errors, startedMs, now, ctx });
        if (!dryRun) await writeUpkeepRecord(root, recordOf(result));
        return { ok: false, diagnostics: reloaded.diagnostics, upkeep: result };
      }
      ctx.memory = reloaded;
    }
  }

  const result = finish({ ...base, status: errors.length > 0 ? 'degraded' : 'ok' }, { steps, errors, startedMs, now, ctx });
  if (!dryRun) await writeUpkeepRecord(root, recordOf(result));
  return { ...result, text: renderUpkeep(result) };
}

// Headline counts across steps, for the run record and status output.
function aggregateCounts(steps) {
  const of = (name) => steps.find((step) => step.name === name)?.counts ?? {};
  const pick = (name, key) => (Number.isInteger(of(name)[key]) ? of(name)[key] : 0);
  return {
    records_checked: pick('freshness', 'checked'),
    possibly_stale: pick('freshness', 'possibly_stale'),
    reconfirmed: pick('freshness', 'reconfirmed'),
    retired: pick('freshness', 'retired'),
    accepted: pick('auto-review', 'accepted'),
    merged: pick('auto-review', 'merged'),
    rejected: pick('auto-review', 'rejected'),
    escalated: pick('auto-review', 'escalated') + pick('freshness', 'escalated'),
    embedded: pick('embeddings', 'embedded'),
    docs_updated: pick('doc-blocks', 'updated'),
    drift_findings: pick('docs-drift', 'drift'),
    compaction_summaries: pick('compaction', 'summaries'),
    failed_steps: steps.filter((step) => step.status === 'failed').length,
  };
}

function finish(base, { steps, errors, startedMs, now, ctx }) {
  const durationMs = Date.now() - startedMs;
  return {
    ...base,
    counts: aggregateCounts(steps),
    started_at: isoSeconds(now),
    finished_at: isoSeconds(new Date(now.getTime() + durationMs)),
    duration_ms: durationMs,
    report_status: ctx.reportStatus,
    needs_review: ctx.needsReview,
    steps,
    errors,
  };
}

// The persisted run record: the result without the envelope.
function recordOf(result) {
  const { ok: _ok, text: _text, dry_run: _dryRun, ...rest } = result;
  return { schema: UPKEEP_RECORD_SCHEMA, ...rest };
}

// Structured result without the operation envelope (for --json).
export function upkeepPayload(result) {
  const { ok: _ok, text: _text, ...payload } = result;
  return payload;
}

// ---------------------------------------------------------------------------
// Background runs (scheduler and session-start catch-up)

// What the scheduler and the catch-up trigger run: no stdout, a one-line
// summary for hook.log. Never throws for memory problems.
export async function runBackgroundUpkeep(root, { now = new Date(), env = process.env } = {}) {
  const result = await runUpkeep(root, { now, env });
  if (!result.ok) {
    if (result.upkeep) return { ok: false, summary: `upkeep found invalid memory: ${oneLine(codes(result), 200)}` };
    return { ok: false, summary: `upkeep failed: ${oneLine(codes(result), 200)}` };
  }
  if (result.skipped) return { ok: true, summary: `upkeep ${result.status}: ${result.skipped}` };
  const failed = result.steps.filter((step) => step.status === 'failed').map((step) => step.name);
  return {
    ok: true,
    summary: `upkeep ${result.status} in ${result.duration_ms} ms: ${result.steps.filter((step) => !['disabled', 'skipped'].includes(step.status)).length} step(s) ran${failed.length > 0 ? `, failed: ${failed.join(', ')}` : ''}; ${result.needs_review} item(s) need review`,
  };
}

// A note when the last run started after the last recorded finish, never
// finished, holds no live lock (it was killed or crashed), and started less
// than UPKEEP_FAILED_BACKOFF_HOURS ago; otherwise null.
async function unfinishedAttempt(root, record, now) {
  const attempt = await readUpkeepAttempt(root);
  if (!attempt || attempt.finished === true) return null;
  const started = Date.parse(attempt.started_at);
  if (!Number.isFinite(started)) return null;
  if (record && Date.parse(record.finished_at) >= started) return null;
  if (now.getTime() - started >= UPKEEP_FAILED_BACKOFF_HOURS * 3_600_000) return null;
  if (await upkeepLockIsHeld(root)) return null;
  return `the upkeep run started ${attempt.started_at} did not finish (stopped or crashed); catch-up waits ${UPKEEP_FAILED_BACKOFF_HOURS} hours after it`;
}

// Whether the last run is older than upkeep.catch_up_hours (or missing), and
// no unfinished run started within the back-off.
export async function upkeepIsDue(root, config, now = new Date()) {
  const record = await readUpkeepRecord(root);
  const failed = await unfinishedAttempt(root, record, now);
  if (failed) return { due: false, reason: failed };
  if (!record) return { due: true, reason: 'no upkeep run recorded' };
  const age = now.getTime() - Date.parse(record.finished_at);
  if (Number.isNaN(age) || age >= config.catch_up_hours * 3600000) {
    return { due: true, reason: `last upkeep finished ${record.finished_at}, more than ${config.catch_up_hours} hour(s) ago` };
  }
  return { due: false, reason: `last upkeep finished ${record.finished_at}` };
}

// Starts `mnema upkeep --background` detached when catch-up is on, the
// last run is older than upkeep.catch_up_hours, and no run holds the lock.
// Returns at once. The environment is inherited, never put on the command line.
export async function triggerUpkeepCatchUp(root, { spawnImpl = spawn, env = process.env, now = new Date() } = {}) {
  const policy = await loadPolicy(root);
  if (!policy.ok) return { triggered: false, reason: 'policy is invalid' };
  const config = normalizeUpkeepConfig(policy.policy.upkeep);
  if (!config.enabled) return { triggered: false, reason: 'upkeep.enabled is false' };
  if (config.catch_up_hours === 0) return { triggered: false, reason: 'upkeep.catch_up_hours is 0 (catch-up off)' };
  const due = await upkeepIsDue(root, config, now);
  if (!due.due) return { triggered: false, reason: due.reason };
  if (await upkeepLockIsHeld(root)) return { triggered: false, reason: 'an upkeep run is in progress' };

  const child = spawnImpl(process.execPath, [CLI_PATH, 'upkeep', '--root', root, '--background'], {
    cwd: root,
    detached: true,
    stdio: 'ignore',
    env,
  });
  child.on?.('error', () => {});
  child.unref?.();
  return { triggered: true, reason: `started background upkeep catch-up (${due.reason})` };
}
