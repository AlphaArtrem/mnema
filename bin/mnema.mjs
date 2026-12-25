#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { stdin } from 'node:process';
import {
  appendInboxRecords,
  appendMemoryRecords,
  initMemoryProject,
  memoryPaths,
  parseMemoryInput,
  readArchivedIds,
  readMemoryInput,
  readMemoryLedger,
} from '../lib/memory/store.mjs';
import { rebuildMemoryIndex } from '../lib/memory/indexer.mjs';
import { recoverPendingWrites } from '../lib/memory/write-layer.mjs';
import { describeRepair, repairMemory } from '../lib/memory/self-repair.mjs';
import { formatDiagnostics, validateFreshnessEvents, validateMemoryRecords } from '../lib/memory/validate.mjs';
import { DISPUTE_REPORT_LIMIT, describeDisputeEras, memoryDoctorReport, writeMemoryProjections } from '../lib/memory/projections.mjs';
import {
  appendImportCandidates,
  autoReviewPayload,
  bootMemory,
  checkDocsDrift,
  checkFreshness,
  freshnessPayload,
  freshnessStatus,
  recheckFreshness,
  checkProjectionFiles,
  closeSession,
  compactMemory,
  exportMemory,
  findMemoryTools,
  guardAction,
  importMemory,
  loadRetrievalConfig,
  loadValidatedCorpus,
  loadValidatedLedger,
  memoryReport,
  recordMemoryCandidate,
  reportPayload,
  reviewDigest,
  runAutoReview,
  runMaintenance,
  runReviewAction,
  searchMemory,
  syncDocBlocks,
  warmEmbeddings,
  writeReportHtml,
} from '../lib/memory/operations.mjs';
import { readUpkeepRecord, runBackgroundUpkeep, runUpkeep, upkeepPayload } from '../lib/memory/upkeep.mjs';
import {
  installCiWorkflow,
  installSchedule,
  pruneScheduleProjects,
  renderScheduleChanges,
  renderSchedulePrune,
  renderScheduleStatus,
  runScheduledUpkeepAll,
  scheduleContext,
  scheduleStatus,
  uninstallSchedule,
} from '../lib/memory/schedule.mjs';
import { DOCS_DRIFT_EXIT_CODE } from '../lib/memory/docs-drift.mjs';
import { loadPolicy, upgradePolicy } from '../lib/memory/policy.mjs';
import { MEMORY_TYPES } from '../lib/memory/schema.mjs';
import { GUARD_EXIT_CODES } from '../lib/memory/guard.mjs';
import { SESSION_CLOSE_STRICT_EXIT_CODE, SESSION_LIST_FIELDS } from '../lib/memory/session-close.mjs';
import { migrateMemory, renderMigration } from '../lib/memory/migrate.mjs';
import { docImportPayload, runDocImport } from '../lib/memory/doc-import.mjs';
import { reconcilePayload, runReconcile } from '../lib/memory/reconcile.mjs';
import { importGitCandidates } from '../lib/memory/importers/git.mjs';
import { importScriptCandidates } from '../lib/memory/importers/scripts.mjs';
import { importSessionCandidates } from '../lib/memory/importers/sessions.mjs';
import { importTestOutputCandidates } from '../lib/memory/importers/tests.mjs';
import { importClaudeAuto } from '../lib/memory/importers/claude-auto.mjs';
import { exportSharedLessons, proposeSharedLesson, reviewSharedLesson } from '../lib/memory/federation.mjs';
import { planAdoption, scaffoldProject } from '../lib/memory/scaffold.mjs';
import { docImportPlanPayload, planDocImport, renderDocImportPlan } from '../lib/memory/doc-import-plan.mjs';
import { applyInstructions, instructionsStatus, proposeInstructions } from '../lib/memory/instructions.mjs';
import { antigravityEmptyStdout, copilotEmptyStdout, cursorEmptyStdout, opencodeEmptyStdout, runHookCli, writeHookLog } from '../lib/memory/hooks.mjs';
import { renderHarnessDoctorText, runHarnessDoctor } from '../lib/memory/harness-doctor.mjs';
import { armBackgroundHardStop, backgroundHardStopSeconds, hardStopProcess } from '../lib/memory/background-hard-stop.mjs';
import { checkExplicitRoot, isRedirected, isStore, resolveCliRoot, rootRefusal } from '../lib/memory/memory-root.mjs';
import { bootstrapRepo, projectStatus } from '../lib/memory/auto-init.mjs';
import { recordWorktreeShadowNotice } from '../lib/memory/hook-state.mjs';
import { headlessWriteRefusal } from '../lib/memory/headless-guard.mjs';
import { resolveSince, runBackgroundAutoReview, runTriage } from '../lib/memory/auto-review.mjs';
import { runBackgroundFreshness } from '../lib/memory/freshness.mjs';
import { aiStatus, resetAvailability, setKey } from '../lib/memory/ai-status.mjs';
import { foldSupersession, readJsonlFile } from '../lib/memory/store.mjs';
import { runRetention } from '../lib/memory/retention.mjs';
import { markSsotCompactDone } from '../lib/memory/ssot-migration.mjs';
import { buildBootCard, newerHandoffLine } from '../lib/memory/boot-card.mjs';
import { cliName, resolveBrand, resolveStoreLayout } from '../lib/memory/layout.mjs';
import { applyMcp, parseMcpClientList } from '../lib/memory/mcp-install.mjs';
import { loadBootCardInputs } from '../lib/memory/boot-card-data.mjs';
import { buildResumeBrief, formatResumeList, listResumable, openThreadNote } from '../lib/memory/resume.mjs';
import { isRecordId, openRecords, renderRecord } from '../lib/memory/open-record.mjs';
import { appendThreadEvent, closeThread, createThread, forkThread, isEventId, listThreads, readThread, sweepThreads } from '../lib/memory/threads.mjs';
import { createBranchMergeCache } from '../lib/memory/evidence-verify.mjs';
import { currentHandoff, currentHandoffStatus, currentStage, writeStageOrHandoff } from '../lib/memory/stage-handoff.mjs';
import { ATTEMPT_CARD_DAYS, IDEA_MAX_CHARS, REF_MAX_CHARS, RESULT_MAX_CHARS, buildAttemptsCard, listAttempts, resolveBranchOnlyBranches, writeAttempt } from '../lib/memory/attempts.mjs';
import {
  applyCursorExtras,
  applyHooks,
  applyUserHooks,
  hookStatus,
  normalizeHookTargets,
  renderHookChanges,
  renderHookStatus,
} from '../lib/memory/hook-install.mjs';

import { CODEX_APPROVAL } from '../lib/memory/setup-apply.mjs';
import { normalizeSetupFlags, parseSetupFlag, runSetup, wantsPrompts, wantsWizard } from '../lib/memory/setup-wizard.mjs';

// `maintain` exit code when problems are found (1 stays "error").
const MAINTAIN_PROBLEM_EXIT_CODE = 2;

const USAGE_HEADER = [
  'Usage:',
  '  mnema <command> --help       that command\'s usage only (also: mnema help <command>)',
];

// The command index uses canonical spellings. Apply the active product's
// names after selecting the relevant section so standalone help stays stable.
function displayUsage(text) {
  const brand = resolveBrand();
  if (!brand.isAw) return text;
  return text
    .replaceAll('Mnema', 'AW Memory')
    .replaceAll('~/\.mnema/', `~/${brand.userConfigDir}/`)
    .replaceAll('.mnema/', `${resolveStoreLayout().dirPosix}/`)
    .replaceAll('mnema-ledger', brand.mergeDriver)
    .replace(/\bmnema(?= )/g, brand.cli);
}

function usageBody() {
  return [
    '  mnema init [--root <dir>] [--yes]',
    '                 creates project memory; at a terminal (or with --yes) it then runs the guided `mnema setup`',
    '  mnema status [--root <dir>] [--json]',
    '                 reports project memory status (auto-initializes uninitialized git repos unless excluded or headless)',
    '  mnema bootstrap-repo [--path <dir>] (--name <name> | --decline) [--root <dir>] [--json]',
    '                 turns a non-git folder into a git repo with project memory, or records --decline',
    '                 (in a git repo --decline stops memory from being created there on its own)',
    '  mnema append [--candidate] [--root <dir>] [--file <json-or-jsonl>]',
    '                 writes straight to the accepted ledger (events.jsonl); with --candidate the records go to the',
    '                 inbox instead, as unreviewed candidates (any status or review decision in them is dropped)',
    '  mnema amend <accepted-id> [--statement <text>] [--subject <text>] [--type <type>] [--scope <scope>]',
    '                  [--confidence <level>] [--tags <tag[,tag]>] [--evidence <kind:ref> [--quote <text>]]...',
    '                  [--reason <text>] [--as-of <date|none>] --reviewer agent|human [--root <dir>] [--json]',
    '                 corrects a current accepted record: appends an accepted successor that supersedes it and marks',
    '                 the old one superseded, in one step; at least one change is required; evidence is kept unless --evidence is given,',
    '                 and new evidence must verify. --as-of dates the fact, or with none says it is not about one day. --reviewer',
    '                 is required unless a person is at an interactive terminal (then human). Never hand-edit',
    '                 events.jsonl; a candidate in the inbox is changed with review edit instead',
    '  mnema validate [--root <dir>] [--file <json-or-jsonl> | --stdin]',
    '                 --file and --stdin check records without writing: one JSON object, a JSON array, or JSONL;',
    '                 supersedes and superseded_by may name records already in the project ledger',
    '  mnema list [--root <dir>] [--status <status[,status]>] [--all] [--json]',
    '  mnema show <id> [<id>...] [--root <dir>] [--json [--annotate]]  (also archive chunk ids, mem_archive_...)',
    '                 also opens archived records and inbox candidates (marked unreviewed); --annotate adds the',
    '                 freshness and dispute labels to --json',
    '  mnema boot [--root <dir>] [--task <text>] [--include-candidates] [--budget <chars>] [--no-rerank] [--explain] [--lite] [--json]',
    '                 --explain without a task reports why each briefing section chose what it did',
    '                 --lite prints the small session card (stage, handoff, a few traps and decisions)',
    '  mnema search <query> [--root <dir>] [--include-candidates] [--historical] [--no-archive] [--no-rerank] [--limit <n>] [--full] [--federated [--store <dir>]] [--json]',
    '                 prints one line per result; --full prints the long form with evidence',
    '                 --federated also searches the shared store and sharing.federated_projects (off by default)',
    '                 archive docs (doc_import.classes) are searchable as dated chunks, labelled AS OF <date> (archive);',
    '                 --no-archive leaves them out',
    '                 --no-rerank skips the optional model rerank (retrieval.rerank in policy.yaml) for this call; it applies to',
    '                 search and boot --task only',
    '  mnema tool find <query> [--root <dir>] [--include-candidates] [--limit <n>] [--json]',
    '                 boot, search, and tool find also take [--adapters <embeddings,code-graph|none>] [--explain]',
    '                 [--no-index]; --adapters overrides policy.yaml retrieval adapters for one call',
    '  mnema guard --cmd <command> [--path <path>]... [--script <name>]... [--tag <tag>]...',
    '                 [--precondition <text>]... [--root <dir>] [--json]',
    '                 exit 0 allow/warn, 2 block/needs_human, 3 needs_review, 1 error',
    '  mnema index rebuild [--root <dir>]',
    '  mnema import docs [paths...] [--include <glob>]... [--exclude <glob>]... [--ai auto|off] [--placeholder]',
    '                 [--time-budget <s>] [--dry-run] [--root <dir>] [--json]',
    '                 typed facts (decision, trap, invariant, operator_action, script, workflow, open_question,',
    '                 result, failure) citing file:lines with a verbatim quote; rules always, AI extraction through',
    '                 the reviewer provider when available (every AI quote is verified at its lines or dropped);',
    '                 with no paths it reads the project\'s tracked doc set (context.human_docs, docs already',
    '                 imported, root project docs) and never enters a nested checkout, tool, build or archive',
    '                 directory; --dry-run lists exactly which files would be imported;',
    '                 resumable: a re-run continues where a capped run stopped (.mnema/doc-coverage.json)',
    '  mnema import docs --plan [paths...] [--root <dir>] [--json]',
    '                 the cost of adopting, before anything is spent: docs and expected candidates per class,',
    '                 truncation, AI extraction and review calls, runs, provider, estimated time; writes nothing,',
    '                 calls no model',
    '  mnema import scripts [paths...] [--root <dir>]',
    '  mnema import git [--root <dir>] [--limit <n>]',
    '  mnema import sessions <paths...> [--root <dir>]',
    '  mnema import tests <paths...> [--root <dir>]',
    '  mnema import bundle <bundle-dir> [--dry-run] [--root <dir>]',
    '                 verifies checksums and validates; never overwrites existing records',
    '  mnema import claude-auto [--claude-dir <dir>] [--dry-run] [--json]',
    '                 migrates Claude Code auto-memory notes from <dir>/projects/ (default ~/.claude) into each git repo\'s store as candidates and archives migrated memory/ directories',
    '  mnema export <bundle-dir> [--root <dir>]',
    '                 events, inbox, policy, and schema lock with sha256 manifest; no cache or projections',
    '  mnema record <type> --subject <text> --statement <text> --evidence <kind:ref> [--quote <text>]',
    '                  [--evidence <kind:ref> [--quote <text>]]... [--scope <scope>] [--confidence <level>]',
    '                  [--tags <tag[,tag]>] [--supersedes <id[,id]>] [--candidate] [--created-by agent|human] [--root <dir>] [--json]',
    '  mnema review list [--root <dir>] [--json]',
    '  mnema review accept <id> [--root <dir>] --reviewer agent|human',
    '  mnema review reject <id> [--root <dir>] --reviewer agent|human',
    '  mnema review supersede <id> --supersedes <id[,id]> [--root <dir>] --reviewer agent|human',
    '  mnema review merge <id> --from <id[,id]> [--root <dir>] --reviewer agent|human',
    '                 --reviewer is required unless a person is at an interactive terminal (then human); an agent',
    '                 may not review a candidate an earlier session left for a human (--reviewer human only)',
    '  mnema review edit <id> [--statement <text>] [--subject <text>] [--type <type>] [--scope <scope>]',
    '                         [--confidence <level>] [--tags <tag[,tag]>] [--root <dir>]',
    '  mnema review auto [--dry-run] [--limit <n>] [--no-ai] [--retry-escalated] [--since <iso|24h|7d>] [--root <dir>] [--json]',
    '                 verifies evidence, merges duplicates, tiers risk, optionally asks the AI reviewer, and',
    '                 accepts, rejects, merges, or escalates each unreviewed candidate as reviewer auto',
    '                 --since: only candidates created at or after <iso|24h|7d> are reviewed; older ones stay in the inbox',
    '  mnema review triage [--before <iso> [--keep-types <type[,type]>|none]] [--dry-run] [--root <dir>] [--json]',
    '                 no AI, whole inbox: rejects candidates that cite only archive or transient docs (doc_import.classes),',
    '                 then the deterministic checks (quote gone: reject, exact duplicate: merge); prints counts per reason',
    '                 --before: baseline cut. Every unreviewed (or auto-escalated) candidate created before <iso> that the',
    '                 checks above leave open is rejected as reviewer auto ("baseline cut <iso>: superseded by the reviewed',
    '                 baseline"), except --keep-types candidates (default trap,invariant,decision,operator_action) with no',
    '                 accepted near-duplicate: they stay for review. Accepted records are never touched.',
    '  mnema review digest [--since <iso|24h|7d>] [--root <dir>] [--json]',
    '                 escalated items and what auto-review did; writes .mnema/projections/review-digest.md',
    '  mnema reconcile [--doc <path>]... [--fact <id>]... [--ai auto|off] [--dry-run] [--root <dir>] [--json]',
    '                 checks each accepted fact against what its source document says NOW: a quote the document',
    '                 no longer carries, a value one of the document\'s current facts contradicts, or a later',
    '                 dated line about the same setting. Retires or supersedes what it is sure of (reviewer',
    '                 auto, citing the old and the new evidence) and files the rest as review candidates that',
    '                 label the record PENDING CORRECTION. Runs at the end of \'import docs\' over the docs that',
    '                 run re-read, so upkeep does it nightly; with no --doc it takes every document whose',
    '                 content changed since its last reconciliation. The live-state pass then asks a model',
    '                 whether the documents still state each current VALUE memory serves (a limit, a version,',
    '                 a roster, what is staged), including in another document, and supersedes one only with a',
    '                 verbatim quote verified against the file; a claim without that quote escalates. --ai off',
    '                 (or reconcile.ai: off) leaves the deterministic checks alone',
    '  mnema freshness check [--dry-run] [--root <dir>] [--json]',
    '                 re-fingerprints the evidence of accepted records: fresh, moved (re-anchored), changed, or',
    '                 gone; baselines records reviewed without a fingerprint; appends to .mnema/freshness.jsonl',
    '  mnema freshness recheck [--dry-run] [--limit <n>] [--no-ai] [--root <dir>] [--json]',
    '                 reruns possibly stale records through auto-review: reconfirm, retire, or escalate',
    '  mnema freshness status [--root <dir>] [--json]',
    '                 recorded freshness plus what a check would find now; writes nothing',
    '  mnema stage ["<text>"] [--root <dir>] [--json]',
    '                 records the project stage (one line, up to 500 characters); with no text prints the current one;',
    '                 accepted at once, latest wins, never enters the review queue',
    '  mnema handoff ["<text>" | --file <path> | --stdin | --check] [--root <dir>] [--json]',
    '                 records what the next session needs (up to 6000 characters and 80 lines); with no input prints',
    '                 the latest handoff; --check verifies the 5 required fields without writing (exit 0 complete, 2 incomplete)',
    '  mnema attempt "<idea>" --thread <name> --verdict running|disproved|confirmed|inconclusive',
    '                  [--result "<numbers>"] [--ref "<path or note>"] [--closes <attempt-id>] [--root <dir>] [--json]',
    '                 records one idea tested in a line of work and its outcome; accepted at once, latest wins per',
    '                 thread and idea (running -> disproved supersedes); the session-start hook shows recent threads',
    '                 as a card rebuilt from these records, so what was ruled out survives context compaction.',
    '                 --closes also supersedes a current running attempt in the same thread',
    '  mnema attempt [--thread <name>] [--all] [--root <dir>] [--json]',
    '                 with no idea prints the attempts card: threads active in the last 30 days, or every thread',
    '                 with --all (no size cap)',
    '  mnema thread new --title "<title>" [--branch <b>] [--root <dir>] [--json]',
    '                 starts a cross-app thread: a per-project journal of work in progress any app or swarm worker can append to',
    '  mnema thread list [--all] [--root <dir>] [--json]',
    '                 open threads, newest first; --all includes closed ones',
    '  mnema thread show <id> [--limit <n>] [--root <dir>] [--json]',
    '                 the thread and its events (unswept worker and spooled events included)',
    '  mnema thread note <id> --text "<text>" [--worker <w>] [--root <dir>] [--json]',
    '                 appends a note; with --worker it goes to that worker\'s lock-free shard',
    '  mnema thread close <id> [--root <dir>] [--json]',
    '  mnema thread fork <id> --title "<title>" [--root <dir>] [--json]',
    '  mnema thread sweep [--root <dir>] [--json]',
    '                 folds worker shards and spooled events into the thread journals and removes threads idle over 30 days',
    '  mnema resume [<id>] [--limit <n>] [--root <dir>] [--json]',
    '                 no id lists open threads, newest activity first; with an id opens what it names: a thread\'s',
    '                 brief (thr_...), a note and its thread (evt_...), or a memory record (mem_..., as show).',
    '                 To continue in another app, send "resume <thread id>" as its first prompt',
    '  mnema close-session [--summary <file|->] [--decision <text>]... [--learned <text>]...',
    '                  [--trap <text>]... [--failed <text>]... [--invariant <text>]... [--script <text>]...',
    '                  [--artifact <text>]... [--next <text>]... [--changed <text>]... [--regenerate <text>]...',
    '                  [--command <text>]... [--no-learning <reason>] [--commits <n>] [--strict] [--dry-run] [--candidate]',
    '                  [--created-by agent|human] [--root <dir>] [--json]',
    '                  exit 0 closed, 2 strict check failed, 1 error',
    '  mnema doctor [--harness claude|codex|cursor|copilot|antigravity|opencode|all] [--root <dir>] [--json]',
    '  mnema project docs [--root <dir>] [--include-candidates] [--check]',
    '  mnema project docs --sync-blocks <doc...> [--check] [--root <dir>] [--json]',
    '                 --check writes nothing; exit 0 current, 2 out of date, 1 error',
    '  mnema docs drift [doc paths...] [--root <dir>] [--json]',
    '                 default docs: README.md, AGENTS.md, CLAUDE.md, docs/; exit 0 no drift, 2 drift, 1 error',
    '  mnema docs intent <doc paths...>',
    '                 deprecated: internal docs are no longer unlocked by edit intent; read or write them only when',
    '                 the user explicitly asks in this session (built product_docs frameworks are allowed)',
    '  mnema instructions propose|status [--root <dir>] [--json]',
    '  mnema instructions apply --yes [--root <dir>] [--json]',
    '                 propose writes .mnema/proposals/agent-instructions.{patch.md,json}: the memory',
    '                 protocol section plus a diff replacing only passages that load context from docs;',
    '                 apply needs --yes, refuses files changed since the proposal, and backs each file up',
    '  mnema report [--html] [--as-of <iso>] [--root <dir>] [--json]',
    '                 --html also writes .mnema/projections/report.html',
    '  mnema maintain [--check] [--as-of <iso>] [--root <dir>] [--json]',
    '                 validate, index, projections, docs drift, report; --check writes nothing',
    '                 exit 0 no problems, 2 problems found, 1 error or invalid memory',
    '  mnema upkeep [--all] [--dry-run] [--time-budget <seconds>] [--background] [--root <dir>] [--json]',
    '                 unattended nightly job: validate, freshness check and recheck, auto-review of the whole',
    '                 inbox, embeddings warm-up, index, projections, marker doc blocks, docs drift, compaction,',
    '                 digest, and report; writes .mnema/cache/upkeep-last.json; an overlapping run skips.',
    '                 --all runs across every non-empty project in ~/.mnema/projects.json (repairing hooks/pin)',
    '                 exit 0 for any findings, 1 only when memory is invalid',
    '  mnema embeddings warm [--root <dir>] [--json]',
    '                 embeds every current accepted record into the embedding cache',
    '  mnema ai status [--root <dir>] [--json]',
    '                 shows which AI each memory role uses on this machine and why: the reviewer (a configured',
    '                 OpenAI-compatible endpoint, else the Claude Code CLI, the Codex CLI, LM Studio, Ollama, else',
    '                 machine checks only; the Antigravity CLI only when picked) and embeddings (configured endpoint,',
    '                 LM Studio, Ollama, else the built-in offline method; Voyage only when picked); never shows keys',
    '  mnema ai reset [<provider>] [--root <dir>] [--json]',
    '                 forgets that a provider was unavailable (out of quota, signed out, failing) so the next run',
    '                 asks it again; without a provider, clears all; prints what it cleared',
    '  mnema ai set-key <ENV_NAME>',
    '                 stores an API key in the macOS login Keychain (service mnema, account <ENV_NAME>);',
    '                 the key is read from stdin, never from an argument',
    '  mnema schedule install|uninstall|status|prune [--scheduler <launchd|systemd|cron|schtasks>] [--global] [--dry-run] [--root <dir>] [--json]',
    '  mnema schedule install --ci github [--dry-run] [--root <dir>]',
    '                 installs a single global nightly upkeep job in the user scheduler (launchd on macOS, a systemd',
    '                 user timer or crontab line on Linux, schtasks on Windows), or writes a GitHub Actions workflow',
    '                 only if absent; --global skips per-project root checks; prune removes missing, broken-worktree, and temp entries',
    '  mnema policy upgrade [--root <dir>] [--dry-run] [--json]',
    '                 adds missing top-level policy sections (context, upkeep, freshness) with current defaults',
    '                 without overwriting existing sections or values; safe to repeat',
    '  mnema compact [--apply] [--purge-doc-facts] [--background] [--dry-run] [--as-of <iso>] [--root <dir>] [--json]',
    '                 summarizes old superseded, rejected, and expired records; with --apply, moves them to events.archive.jsonl',
    '  mnema migrate [--apply] [--only subjects|as_of|links[,...]] [--root <dir>] [--json]',
    '                 brings an older memory store up to date, metadata only: backfills as_of (dated doc',
    '                 sections, commit author days) and completes one-sided supersession links; the subjects step',
    '                 (strips heading prefixes into section) is opt-in because it lowered retrieval: name it with',
    '                 --only subjects[,as_of,links]; a dry run (the default) reports counts and examples and writes',
    '                 nothing; --apply makes one journaled change under the memory lock after validating the result,',
    '                 backs up events.jsonl and inbox.jsonl to .mnema/cache/migrate-backup-<timestamp>/ and',
    '                 prints the rollback command; safe to repeat. Exit 1 if the result would not validate',
    '  mnema share propose <id> [--subject <text>] [--statement <text>] [--tags <tag[,tag]>]',
    '                 [--store <dir>] [--created-by agent|human] [--root <dir>] [--json]',
    '                 needs sharing.enabled and the type in sharing.types; adds a shared candidate only',
    '  mnema share review list|accept|reject [<id>] [--reviewer agent|human] [--store <dir>] [--root <dir>] [--json]',
    '  mnema share export <draft-dir> [--store <dir>] [--root <dir>] [--json]',
    '                 writes reference drafts for accepted shared lessons; never writes .mnema-registry/',
    '  mnema scaffold adopt-existing --plan [--root <dir>] [--json]',
    '                 the same cost report for adopting this project; writes nothing (not even .mnema/)',
    '  mnema scaffold adopt-existing|create-new [--dry-run] [--with-docs] [--import <docs,scripts,git|none>]',
    '                 [--guard-mode warn-only|block-capable] [--human-only <command>]... [--root <dir>] [--json]',
    '                 [--hooks <claude,codex,antigravity,git,pre-commit|none>] [--schedule <local|none>]',
    '                 inspects the repo, initializes memory, imports candidates only, writes projections,',
    '                 proposes agent instructions, installs hooks (default claude,git) and the nightly upkeep',
    '                 schedule (default local; user-level, printed with how to remove it); never overwrites',
    '                 an existing file except to merge mnema hooks into harness hook config',
    '  mnema hooks install|uninstall [--targets <claude,codex,cursor,copilot,antigravity,opencode,git,pre-commit>] [--dry-run] [--root <dir>] [--json]',
    '  mnema hooks install|uninstall --user [--targets <claude|codex|cursor|copilot|antigravity|opencode>] [--settings <path>]   (gated hooks; default target claude)',
    '  mnema hooks status [--root <dir>] [--json]',
    '                 merges hooks into .claude/settings.json, .codex/hooks.json, .cursor/hooks.json, .github/hooks/aw-hooks.json, .agents/hooks.json, or .opencode/plugins/mnema/, keeping user hooks;',
    '                 git hooks honour core.hooksPath and chain an existing hook',
    '  mnema hook session-start|user-prompt-submit|pre-tool-use|post-tool-use|post-invocation|stop|session-end|pre-compact|subagent-start|subagent-stop|pre-commit|post-commit [--root <dir>]',
    '                 harness hook entrypoint: reads hook JSON on stdin; fails open (exit 0) on errors;',
    '                 exit 2 only when the guard blocks',
    '  mnema merge-driver <base> <ours> <theirs> [<pathname>]',
    '                 git merge driver for the ledger files (.gitattributes merge=mnema-ledger): merges by record id,',
    '                 writes the result to <ours>, silent on success, exit 1 leaves the conflict to git',
    '  mnema retention [--dry-run] [--root <dir>] [--json]',
    '                 archives long-inactive records, compacts freshness.jsonl and prunes old caches; safe to repeat',
    '  mnema setup [--yes | --interactive] [--apps <app[,app]>] [--scope project|user] [--no-hooks] [--mcp | --no-mcp] [--mcp-scope user|project] [--no-git]',
    '                 [--mcp-clients <cursor,opencode,copilot-cli,...> | --remove-mcp-clients <list>]',
    '                 [--schedule] [--ai <provider>] [--embeddings <provider>] [--status] [--dry-run] [--verbose] [--root <dir>] [--json]',
    '                 guided setup: finds your AI apps, shows what is connected, and lets you change it. At a terminal it',
    '                 asks questions; --yes accepts what it found; --apps claude-code,cursor,... names apps directly',
    '                 (claude-code, claude-desktop, codex, chatgpt-desktop, antigravity, cursor, copilot, vscode, opencode, generic).',
    '                 MCP is on by default only for apps without hooks (claude-desktop, chatgpt-desktop, vscode);',
    '                 --mcp also adds it for hook apps, and an existing MCP entry is kept. MCP is global by default',
    '                 (--mcp-scope project: this project only); --scope covers hooks. --status only reports and writes',
    '                 nothing; --dry-run shows the plan; run it again any time to change things',
    '                 --mcp-clients a,b writes exactly those MCP entries (opt-in; nothing by default) and records them in',
    '                 ~/.mnema/mcp-clients.json so the doctor can tell them from entries somebody else added;',
    '                 --remove-mcp-clients a,b removes the entry and the record; --mcp-scope picks user (default) or project',
    '  mnema setup <claude|codex|cursor|copilot|antigravity|opencode|git|pre-commit|all>... [--user] [--dry-run] [--root <dir>] [--json]',
    '                 direct setup of agent hooks (and the Cursor rule; --mcp adds Cursor MCP); "all" covers claude,codex,cursor,copilot,antigravity,opencode,git',
  ];
}

// Concise front-door help shown by `mnema` / `mnema --help`.
function coreUsage() {
  return [
    'Mnema — Git-native, evidence-verified project memory for AI coding agents',
    '',
    'Core commands:',
    '  mnema init [--root <dir>] [--yes]                     create .mnema/ project memory (then guided setup)',
    '  mnema status [--root <dir>] [--json]                  check memory status (auto-initializes git repos)',
    '  mnema bootstrap-repo --name <n> | --decline           initialize git + memory in a non-git folder',
    '  mnema setup [--yes] [--apps <list>] [--status]        connect your AI apps (guided; run again to change)',
    '  mnema setup <claude|codex|cursor|copilot|antigravity|opencode|git|all> [--user] [--dry-run]',
    '                                                        wire hooks directly (plus the Cursor rule; --mcp adds Cursor MCP)',
    '  mnema boot [--lite | --task "<text>"] [--json]        print budgeted session context card',
    '  mnema search "<query>" [--limit <n>] [--full]         search accepted project memory',
    '  mnema attempt "<idea>" --thread <t> --verdict <v> --result "<numbers>"',
    '                                                        log tested ideas (survives compaction)',
    '  mnema record <type> --subject <s> --statement <t> --evidence <kind:ref>',
    '                                                        record a verified trap, decision, or invariant (--candidate queues)',
    '  mnema stage "<where we are>"                          set or read the 1-line project stage',
    '  mnema handoff [--stdin | "<next steps>"]              set or read the next-session handoff',
    '',
    'More:',
    '  mnema <command> --help   per-command usage and flags',
    '  mnema --help --all       full reference (review, guard, reconcile, freshness, import, share, ...)',
  ].join('\n');
}

// Full help: only for bare `mnema` and `mnema help`.
function usage() {
  return displayUsage([...USAGE_HEADER, ...usageBody()].join('\n'));
}

// One entry per command form: a line starting `  mnema <cmd>` plus the
// indented lines that follow it.
function usageBlocks() {
  const blocks = [];
  for (const line of usageBody()) {
    const match = /^ {2}mnema (\S+)/.exec(line);
    if (match) blocks.push({ command: match[1], lines: [line] });
    else blocks.at(-1).lines.push(line);
  }
  return blocks;
}

// The usage of one command (narrowed to one subcommand when given and known),
// or null when the command is not one of ours.
function commandUsage(command, subcommand) {
  const blocks = usageBlocks().filter((block) => block.command === command);
  if (blocks.length === 0) return null;
  if (subcommand && !subcommand.startsWith('-')) {
    const pattern = new RegExp(`^ {2}mnema ${command} (\\S*\\|)?${subcommand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\||\\s|$)`);
    const narrowed = blocks.filter((block) => pattern.test(block.lines[0]));
    if (narrowed.length > 0) return displayUsage(['Usage:', ...narrowed.flatMap((block) => block.lines)].join('\n'));
  }
  return displayUsage(['Usage:', ...blocks.flatMap((block) => block.lines)].join('\n'));
}

// An error that reaches the top level prints one line naming the problem and
// the failing command's usage, never the full help (about 18k characters).
function usageErrorText(error, args) {
  const first = String(error.message).split('\n')[0];
  const usageText = commandUsage(args[0], args[1]);
  return usageText ? `${first}\n${usageText}` : `${first}\nRun ${cliName()} help for the command list.`;
}

// Parses `kind:ref`, splitting at the first colon so URL refs keep theirs.
function parseEvidenceArg(value) {
  const separator = (value ?? '').indexOf(':');
  if (separator <= 0 || separator === value.length - 1) {
    throw new Error('--evidence must look like <kind>:<ref>, for example file:docs/decisions.md');
  }
  return { kind: value.slice(0, separator), ref: value.slice(separator + 1) };
}

// The options each of these commands reads. Any other known option is refused
// instead of ignored, so `list --limit 5` never prints the whole ledger.
const COMMAND_FLAGS = {
  stage: [],
  handoff: ['--file', '--stdin', '--check'],
  attempt: ['--thread', '--verdict', '--result', '--ref', '--closes', '--all'],
  record: ['--subject', '--statement', '--scope', '--confidence', '--tags', '--evidence', '--quote', '--supersedes', '--candidate', '--created-by'],
  list: ['--status', '--all'],
};

function refuseUnusedFlags(command, flags) {
  if (!Object.hasOwn(COMMAND_FLAGS, command)) return;
  const known = [...COMMAND_FLAGS[command], '--root', '--json'];
  const unused = [...new Set(flags)].filter((flag) => flag !== '--help' && !known.includes(flag));
  if (unused.length > 0) throw new Error(`${command} does not support ${unused.join(', ')}; it takes ${known.join(', ')}`);
}

const READ_WORDS = new Set(['show', 'get', 'current', 'status']);
const REFUSED_WORDS = new Set(['list', 'set', 'clear']);

// `stage show` means "print it", not "record the text 'show'". Runs before the
// root is chosen, because reads and writes resolve it differently.
function normalizeStageWords(command, options) {
  if (!['stage', 'handoff'].includes(command) || options.positional.length !== 1) return;
  const word = options.positional[0].trim().toLowerCase();
  if (READ_WORDS.has(word)) options.positional = [];
  else if (REFUSED_WORDS.has(word)) {
    throw new Error(`${command} has no "${word}" subcommand: \`${cliName()} ${command}\` prints the current one, \`${cliName()} ${command} "<text>"\` records a new one`);
  }
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = { root: process.cwd(), positional: [], flags: [] };

  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg.startsWith('--')) options.flags.push(arg);

    // `setup` has its own flags; a few (--ai, --schedule, --status) mean
    // something else for other commands, so they are only read here.
    if (command === 'setup') {
      options.setup ??= {};
      // Opt-in MCP targets (cursor, opencode, copilot-cli, ...): written only when named.
      if (arg === '--mcp-clients' || arg === '--remove-mcp-clients') {
        if (rest[index + 1] === undefined) throw new Error(`${arg} requires a list, like cursor,opencode`);
        options.mcpClients = { action: arg === '--mcp-clients' ? 'install' : 'uninstall', clients: parseMcpClientList(rest[index + 1]) };
        index += 1;
        continue;
      }
      const used = parseSetupFlag(options.setup, arg, rest[index + 1]);
      if (used !== null) {
        index += used;
        continue;
      }
    }

    if (arg === '--root') {
      options.root = resolve(rest[++index]);
      options.rootGiven = true;
      continue;
    }

    if (arg === '--file') {
      options.file = resolve(rest[++index]);
      continue;
    }

    if (arg === '--stdin') {
      options.stdin = true;
      continue;
    }

    if (arg === '--status') {
      options.status = rest[++index];
      continue;
    }

    if (arg === '--all') {
      options.all = true;
      continue;
    }

    if (arg === '--json') {
      options.json = true;
      continue;
    }

    // `attempt` options; each takes one value.
    const attemptOption = { '--thread': 'thread', '--verdict': 'verdict', '--result': 'result', '--ref': 'ref', '--closes': 'closes' }[arg];
    if (attemptOption) {
      const value = rest[++index];
      if (value === undefined || (arg === '--closes' && value.startsWith('--'))) throw new Error(`${arg} requires a value`);
      options[attemptOption] = value;
      continue;
    }

    // `thread` options; each takes one value.
    const threadOption = { '--title': 'title', '--text': 'text', '--worker': 'worker', '--branch': 'branch' }[arg];
    if (threadOption) {
      const value = rest[++index];
      if (value === undefined) throw new Error(`${arg} requires a value`);
      options[threadOption] = value;
      continue;
    }

    if (arg === '--lite') {
      options.lite = true;
      continue;
    }

    if (arg === '--include-candidates') {
      options.includeCandidates = true;
      continue;
    }

    if (arg === '--historical') {
      options.historical = true;
      continue;
    }

    if (arg === '--no-index') {
      options.noIndex = true;
      continue;
    }

    if (arg === '--no-archive') {
      options.noArchive = true;
      continue;
    }

    if (arg === '--full') {
      options.full = true;
      continue;
    }

    if (arg === '--no-rerank') {
      options.noRerank = true;
      continue;
    }

    if (arg === '--adapters') {
      options.adapters = rest[++index];
      if (options.adapters === undefined) throw new Error('--adapters requires a list, like embeddings,code-graph or none');
      continue;
    }

    if (arg === '--annotate') {
      options.annotate = true;
      continue;
    }
    if (arg === '--explain') {
      options.explain = true;
      continue;
    }

    // Repeatable path globs for `import docs`, also accepting one
    // comma-separated value.
    if (arg === '--include' || arg === '--exclude') {
      const value = rest[++index];
      if (value === undefined) throw new Error(`${arg} requires a path glob, like "docs/**"`);
      const key = arg.slice(2);
      options[key] = [...(options[key] ?? []), ...value.split(',').map((item) => item.trim()).filter(Boolean)];
      continue;
    }

    // Repeatable record id for `reconcile`: check exactly these live values
    // now, instead of the run's own risk-ordered selection.
    if (arg === '--fact') {
      const value = rest[++index];
      if (value === undefined) throw new Error('--fact requires a memory record id');
      options.fact = [...(options.fact ?? []), ...value.split(',').map((item) => item.trim()).filter(Boolean)];
      continue;
    }

    // Repeatable document path for `reconcile`, also accepting one
    // comma-separated value.
    if (arg === '--doc') {
      const value = rest[++index];
      if (value === undefined) throw new Error('--doc requires a project-relative document path');
      options.doc = [...(options.doc ?? []), ...value.split(',').map((item) => item.trim()).filter(Boolean)];
      continue;
    }

    if (arg === '--federated') {
      options.federated = true;
      continue;
    }

    if (arg === '--store') {
      const value = rest[++index];
      if (value === undefined) throw new Error('--store requires a directory');
      options.store = resolve(value);
      continue;
    }

    if (arg === '--claude-dir') {
      const value = rest[++index];
      if (value === undefined) throw new Error('--claude-dir requires a directory');
      options.claudeDir = resolve(value);
      continue;
    }

    if (arg === '--task') {
      options.task = rest[++index];
      continue;
    }

    if (arg === '--limit') {
      options.limit = Number.parseInt(rest[++index], 10);
      continue;
    }

    if (arg === '--reviewer') {
      options.reviewer = rest[++index];
      continue;
    }

    if (arg === '--candidate') {
      options.candidate = true;
      continue;
    }

    if (arg === '--reason') {
      options.reason = rest[++index];
      if (options.reason === undefined) throw new Error('--reason requires text');
      continue;
    }

    if (arg === '--supersedes') {
      const value = rest[++index];
      if (value === undefined || value.startsWith('--')) throw new Error('--supersedes requires a record id');
      options.supersedes = value;
      continue;
    }

    if (arg === '--from') {
      options.from = rest[++index];
      continue;
    }

    if (['--statement', '--subject', '--type', '--scope', '--confidence', '--tags'].includes(arg)) {
      options.fields = { ...options.fields, [arg.slice(2)]: rest[++index] };
      continue;
    }

    if (arg === '--evidence') {
      options.evidence = [...(options.evidence ?? []), parseEvidenceArg(rest[++index])];
      continue;
    }

    if (arg === '--quote') {
      const last = options.evidence?.at(-1);
      if (!last) throw new Error('--quote must follow an --evidence entry');
      last.quote = rest[++index];
      continue;
    }

    if (arg === '--cmd') {
      options.cmd = rest[++index];
      continue;
    }

    const repeatable = {
      '--path': 'paths',
      '--script': 'scripts',
      '--tag': 'guardTags',
      '--precondition': 'preconditions',
      '--decision': 'decisions',
      '--learned': 'learned',
      '--trap': 'traps',
      '--failed': 'failed',
      '--invariant': 'invariants',
      '--artifact': 'artifacts',
      '--next': 'next',
      '--changed': 'changed',
      '--regenerate': 'regenerate',
      '--command': 'commands',
    }[arg];
    if (repeatable) {
      const value = rest[++index];
      if (value === undefined) throw new Error(`${arg} requires a value`);
      options[repeatable] = [...(options[repeatable] ?? []), value];
      continue;
    }

    if (arg === '--summary') {
      options.summary = rest[++index];
      if (options.summary === undefined) throw new Error('--summary requires a file path or -');
      continue;
    }

    if (arg === '--no-learning') {
      options.noLearning = rest[++index];
      if (options.noLearning === undefined) throw new Error('--no-learning requires a reason');
      continue;
    }

    if (arg === '--commits') {
      options.commits = Number(rest[++index]);
      continue;
    }

    if (arg === '--strict') {
      options.strict = true;
      continue;
    }

    if (arg === '--sync-blocks') {
      options.syncBlocks = true;
      continue;
    }

    if (arg === '--check') {
      options.check = true;
      continue;
    }

    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }

    // `migrate` writes only with --apply; --only limits it to some steps.
    if (arg === '--apply') {
      options.apply = true;
      continue;
    }

    if (arg === '--purge-doc-facts') {
      options.purgeDocFacts = true;
      continue;
    }

    if (arg === '--only') {
      options.only = rest[++index];
      if (options.only === undefined) throw new Error('--only requires a step list, like subjects,as_of,links');
      continue;
    }

    // `import docs` and `scaffold adopt-existing`: report the cost of adopting
    // (docs, candidates, AI calls, provider, time) and write nothing.
    if (arg === '--plan') {
      options.plan = true;
      continue;
    }

    if (arg === '--no-ai') {
      options.noAi = true;
      continue;
    }

    if (arg === '--retry-escalated') {
      options.retryEscalated = true;
      continue;
    }

    if (arg === '--ai') {
      options.ai = rest[++index];
      if (!['auto', 'off'].includes(options.ai)) throw new Error('--ai requires auto or off');
      continue;
    }

    if (arg === '--placeholder') {
      options.placeholder = true;
      continue;
    }

    if (arg === '--head') {
      options.head = true;
      continue;
    }

    if (arg === '--background') {
      options.background = true;
      continue;
    }

    if (arg === '--since') {
      options.since = rest[++index];
      if (options.since === undefined) throw new Error('--since requires a timestamp like 2026-09-18T00:00:00Z or a window like 7d');
      continue;
    }

    if (arg === '--before') {
      const value = rest[++index];
      const ms = typeof value === 'string' && /(Z|[+-]\d{2}:?\d{2})$/i.test(value) ? Date.parse(value) : Number.NaN;
      if (Number.isNaN(ms)) throw new Error('--before requires a timestamp with Z or an explicit offset, like 2026-11-13T02:10:15Z');
      options.before = new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
      continue;
    }

    if (arg === '--keep-types') {
      const value = rest[++index];
      if (value === undefined) throw new Error('--keep-types requires a list of memory types, like trap,decision or none');
      const types = value === 'none' ? [] : splitList(value);
      const unknown = types.filter((type) => !MEMORY_TYPES.includes(type));
      if (unknown.length > 0) throw new Error(`--keep-types: unknown type ${unknown.join(', ')}; expected one of ${MEMORY_TYPES.join(', ')} or none`);
      options.keepTypes = types;
      continue;
    }

    if (arg === '--with-docs') {
      options.withDocs = true;
      continue;
    }

    if (arg === '--html') {
      options.html = true;
      continue;
    }

    if (arg === '--as-of') {
      options.asOf = rest[++index];
      if (options.asOf === undefined) throw new Error('--as-of requires a timestamp like 2026-09-18T00:00:00Z (amend: a day, or none)');
      continue;
    }

    if (arg === '--import') {
      const value = rest[++index];
      if (value === undefined) throw new Error('--import requires a list, like docs,scripts,git or none');
      options.imports = splitList(value);
      continue;
    }

    if (arg === '--user') {
      options.user = true;
      continue;
    }

    if (arg === '--global') {
      options.global = true;
      continue;
    }

    if (arg === '--settings') {
      options.settings = rest[++index];
      if (options.settings === undefined) throw new Error('--settings requires a settings.json path');
      continue;
    }

    if (arg === '--hooks' || arg === '--targets') {
      options.hooks = rest[++index];
      if (options.hooks === undefined) throw new Error('--hooks requires a list, like claude,git or none');
      continue;
    }

    if (arg === '--harness') {
      const value = rest[++index];
      if (value === undefined || value.trim() === '') throw new Error('--harness requires a value');
      options.harness = value;
      continue;
    }

    if (arg === '--schedule') {
      options.schedule = rest[++index];
      if (options.schedule === undefined) throw new Error('--schedule requires local or none');
      continue;
    }

    if (arg === '--scheduler') {
      options.scheduler = rest[++index];
      if (options.scheduler === undefined) throw new Error('--scheduler requires launchd, systemd, cron, or schtasks');
      continue;
    }

    if (arg === '--ci') {
      options.ci = rest[++index];
      if (options.ci === undefined) throw new Error('--ci requires a provider, like github');
      continue;
    }

    if (arg === '--time-budget') {
      const value = rest[++index];
      if (value === undefined || !/^\d+$/.test(value)) throw new Error('--time-budget requires a whole number of seconds');
      options.timeBudget = Number(value);
      continue;
    }

    if (arg === '--guard-mode') {
      options.guardMode = rest[++index];
      if (options.guardMode === undefined) throw new Error('--guard-mode requires warn-only or block-capable');
      continue;
    }

    if (arg === '--human-only') {
      const value = rest[++index];
      if (value === undefined) throw new Error('--human-only requires a command pattern');
      options.humanOnly = [...(options.humanOnly ?? []), value];
      continue;
    }

    if (arg === '--created-by') {
      options.createdBy = rest[++index];
      continue;
    }

    if (arg === '--budget') {
      options.budget = Number.parseInt(rest[++index], 10);
      continue;
    }

    if (arg === '--yes') {
      options.yes = true;
      continue;
    }

    if (arg === '--name') {
      const value = rest[++index];
      if (value === undefined) throw new Error('--name requires a repository name');
      options.name = value;
      continue;
    }

    if (arg === '--decline') {
      options.decline = true;
      continue;
    }

    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }

    if (arg.startsWith('--')) {
      throw new Error(`Unknown option: ${arg}`);
    }

    options.positional.push(arg);
  }

  return { command, options };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function readRecordsFromInput(options) {
  if (options.file) return readMemoryInput(options.file);

  const contents = await readStdin();
  if (contents.trim() === '') throw new Error('No input records provided. Pass --file or pipe JSON/JSONL to stdin.');
  return parseMemoryInput(contents, { source: 'stdin' });
}

function printDiagnosticsAndExit(diagnostics) {
  process.stderr.write(`${formatDiagnostics(diagnostics)}\n`);
  process.exit(1);
}

// Runs `fn`; an input error it throws prints as one line (no usage text) and exits 1.
async function withOneLineErrors(fn) {
  try {
    return await fn();
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return process.exit(1);
  }
}

// Unwraps a shared-operation result, exiting with its diagnostics on failure.
function unwrap(result) {
  if (!result.ok) printDiagnosticsAndExit(result.diagnostics);
  return result;
}

async function readValidatedLedgerRecords(root) {
  return unwrap(await loadValidatedLedger(root)).records;
}

async function readValidatedCorpusRecords(root) {
  return unwrap(await loadValidatedCorpus(root)).records;
}

// True only when a person can answer prompts: both stdin and stdout are
// terminals (MNEMA_ASSUME_TTY=1 stands in for tests).
function atFullTerminal(env = process.env) {
  return env.MNEMA_ASSUME_TTY === '1' || (process.stdin.isTTY === true && process.stdout.isTTY === true);
}

async function commandInit(options) {
  const paths = await initMemoryProject(options.root);
  const shown = relative(process.cwd(), paths.dir);
  // Setup defaults are applied during init only when asked for with --yes;
  // prompts only when a person is at a terminal outside CI.
  const prompts = !options.yes && !options.json && !process.env.CI && atFullTerminal();
  if (options.json) {
    const setup = options.yes ? await runSetupCommand({ ...options, setup: {} }, { prompts: false }) : null;
    process.stdout.write(`${JSON.stringify({ ok: setup ? setup.ok : true, path: shown, ...(setup ? { setup } : {}) }, null, 2)}\n`);
    if (setup && !setup.ok) process.exitCode = 1;
    return;
  }
  process.stdout.write(`Initialized project memory at ${shown}.\n`);
  if (options.yes || prompts) {
    const result = await runSetupCommand({ ...options, setup: {} }, { prompts });
    if (!result.ok) process.exitCode = 1;
    return;
  }
  process.stdout.write(`Run \`${cliName()} setup\` to connect your apps.\n`);
}

async function commandStatus(options) {
  if (options.positional.length > 0) throw new Error('status takes no positional arguments');
  const result = unwrap(await projectStatus(options.root));
  if (options.json) writeStructured(result);
  else process.stdout.write(result.text);
}

async function commandBootstrapRepo(options) {
  if (options.positional.length > 0) throw new Error('bootstrap-repo takes no positional arguments; use --name or --decline');
  if ((options.paths?.length ?? 0) > 1) throw new Error('bootstrap-repo accepts at most one --path');
  const targetPath = options.paths?.[0] ? resolve(options.paths[0]) : options.root;
  const result = unwrap(await bootstrapRepo(targetPath, { name: options.name, decline: Boolean(options.decline) }));
  if (options.json) writeStructured(result);
  else process.stdout.write(`${result.text}\n`);
}

// An appended record routed to the inbox is a proposal, whatever it claims to
// be: its status, review decision, and superseded_by are dropped, and its
// `supersedes` links are kept. Anything that is not an object is passed on for
// validation to report.
function asUnreviewedCandidate(record) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return record;
  return {
    ...record,
    status: 'candidate',
    superseded_by: [],
    review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null },
  };
}

// Heuristic redactions (possible seed phrases, key bytes) the store applied to
// new records: stderr, so the caller knows its text was changed.
function printWriteWarnings(result) {
  for (const warning of result.warnings ?? []) if (typeof warning === 'string') process.stderr.write(`warning: ${warning}\n`);
}

async function commandAppend(options) {
  let records;
  try {
    records = await readRecordsFromInput(options);
  } catch (error) {
    if (error.diagnostics) printDiagnosticsAndExit(error.diagnostics);
    throw error;
  }

  if (options.candidate) {
    const result = await appendInboxRecords(options.root, records.map(asUnreviewedCandidate));
    if (result.diagnostics.length > 0) printDiagnosticsAndExit(result.diagnostics);
    printWriteWarnings(result);
    process.stdout.write(`Appended ${result.appended} candidate record(s) to ${relative(process.cwd(), memoryPaths(options.root).inbox)}.\n`);
    return;
  }

  const result = await appendMemoryRecords(options.root, records);
  if (result.diagnostics.length > 0) printDiagnosticsAndExit(result.diagnostics);
  printWriteWarnings(result);

  const paths = memoryPaths(options.root);
  process.stdout.write(`Appended ${result.appended} memory record(s) to ${relative(process.cwd(), paths.events)}.\n`);
}

// Self-repair before a check (self-repair.mjs); each repair is reported on
// stderr so stdout keeps its format.
async function runSelfRepair(root) {
  const result = await repairMemory(root);
  for (const entry of result.repairs) process.stderr.write(`self-repair: ${describeRepair(entry)}\n`);
  return result;
}

async function commandValidate(options) {
  let records;
  let existingRecords = [];
  let parseDiagnostics = [];
  const checksInput = Boolean(options.file) || options.stdin === true;
  if (!checksInput) await runSelfRepair(options.root);

  try {
    if (checksInput) {
      records = await readRecordsFromInput(options);
      // The input is a proposal: it is checked against the ledger it would
      // join, read-only. A missing or damaged ledger is reported by plain
      // `validate`, not here.
      existingRecords = foldSupersession((await readJsonlFile(memoryPaths(options.root).events)).records);
    } else {
      const ledger = await readMemoryLedger(options.root);
      records = ledger.records;
      parseDiagnostics = ledger.diagnostics;
    }
  } catch (error) {
    if (error.diagnostics) printDiagnosticsAndExit(error.diagnostics);
    throw error;
  }

  if (parseDiagnostics.length > 0) printDiagnosticsAndExit(parseDiagnostics);

  const archivedIds = await readArchivedIds(options.root);
  const diagnostics = validateMemoryRecords(records, { existingRecords, archivedIds });

  // The freshness log is validated against the ledger it annotates.
  if (!checksInput) {
    const log = await readJsonlFile(memoryPaths(options.root).freshness);
    diagnostics.push(...log.diagnostics, ...validateFreshnessEvents(log.records, records));
  }

  // The project policy is validated with the ledger; --file and --stdin check records only.
  const policy = checksInput ? null : await loadPolicy(options.root);
  if (policy && !policy.ok) diagnostics.push(...policy.diagnostics);
  if (diagnostics.length > 0) printDiagnosticsAndExit(diagnostics);

  process.stdout.write(`Project memory ledger is valid (${records.length} record(s)).\n`);
  if (policy) {
    const source = policy.source === 'file' ? 'policy.yaml' : `default policy (${policy.source === 'empty' ? 'policy file has only comments' : 'no policy file'})`;
    process.stdout.write(`Guard policy is valid: ${source}, mode ${policy.policy.mode}.\n`);
  }
}

async function readArchivedRecords(root) {
  let text;
  try {
    text = await readFile(memoryPaths(root).archive, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  // A torn line (an interrupted append) is skipped with one warning, never a crash.
  const records = [];
  let torn = 0;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      torn += 1;
    }
  }
  if (torn > 0) process.stderr.write(`warning: skipped ${torn} unreadable line(s) in events.archive.jsonl\n`);
  return records;
}

async function commandList(options) {
  const ledger = await readMemoryLedger(options.root);
  if (ledger.diagnostics.length > 0) printDiagnosticsAndExit(ledger.diagnostics);

  const statuses = options.all
    ? null
    : new Set((options.status ?? 'accepted,candidate').split(',').map((status) => status.trim()).filter(Boolean));
  // --all also lists records retention moved to the cold archive, marked archived.
  const archived = options.all ? (await readArchivedRecords(options.root)).map((record) => ({ ...record, archived: true })) : [];
  const records = [...ledger.records, ...archived]
    .filter((record) => statuses === null || statuses.has(record.status))
    .sort((left, right) => `${left.created_at}:${left.id}`.localeCompare(`${right.created_at}:${right.id}`));

  if (options.json) {
    process.stdout.write(`${JSON.stringify(records, null, 2)}\n`);
    return;
  }

  for (const record of records) {
    const status = record.archived ? `${record.status} (archived)` : record.status;
    process.stdout.write(`${record.id}\t${status}\t${record.type}\t${record.scope}\t${record.subject}\n`);
  }
}

// Opens the records or exits with the one-line reason.
async function openRecordsOrExit(options, ids) {
  // --json prints the stored record as it is, unless --annotate asks for the labels.
  const opened = await openRecords(options.root, ids, { annotated: !options.json || Boolean(options.annotate), checkoutRoot: options.checkoutRoot });
  if (!opened.ok) printDiagnosticsAndExit(opened.diagnostics);
  for (const { id, record, place } of opened.found) {
    if (!record) {
      const hint = /^(?:thr|evt)_/.test(id) ? ` (a thread or note id: run ${cliName()} resume ${id})` : '';
      process.stderr.write(`Memory record not found: ${id}${hint}\n`);
      process.exit(1);
    }
    if (place === 'archive') process.stderr.write(`${id} (archived)\n`);
    if (place === 'inbox') process.stderr.write(`${id} (candidate: unreviewed, not accepted as fact)\n`);
  }
  return opened.found;
}

async function commandShow(options) {
  const ids = options.positional;
  if (!ids[0]) throw new Error('show requires a memory record id');
  const found = await openRecordsOrExit(options, ids);
  // One id prints the record itself, several an array: either way stdout is one JSON value.
  const records = found.map(({ record }) => record);
  process.stdout.write(options.json
    ? `${JSON.stringify(ids.length === 1 ? records[0] : records, null, 2)}\n`
    : `${found.map(({ record, place }) => renderRecord(record, { place })).join('\n\n')}\n`);
}

// With --explain, --json output adds the per-adapter retrieval report to the
// payload (record arrays become { records }); without it the shape is unchanged.
function retrievalJson(options, payload, result) {
  if (!options.explain) return payload;
  return Array.isArray(payload) ? { records: payload, retrieval: result.retrieval } : { ...payload, retrieval: result.retrieval };
}

async function commandBoot(options) {
  if (options.lite) {
    const inputs = unwrap(await loadBootCardInputs(options.root, { checkoutRoot: options.checkoutRoot }));
    const name = cliName();
    const shadowNotice = options.shadowedWorktreeStore && await isStore(options.root)
      ? await recordWorktreeShadowNotice(options.root, { shadowedWorktreeStore: options.shadowedWorktreeStore })
      : null;
    const notes = shadowNotice ? [...inputs.liveStateNotes, shadowNotice] : inputs.liveStateNotes;
    if (options.json) {
      const card = buildBootCard({ stage: inputs.stage, handoff: inputs.handoff, traps: inputs.traps, decisions: inputs.decisions, counts: inputs.counts, empty: inputs.empty, cli: name, name, notes });
      process.stdout.write(`${JSON.stringify({ stage: inputs.stage, handoff: inputs.handoff, traps: inputs.traps, decisions: inputs.decisions, counts: inputs.counts, empty: inputs.empty, card_chars: card.length }, null, 2)}\n`);
    } else {
      process.stdout.write(buildBootCard({ stage: inputs.stage, handoff: inputs.handoff, traps: inputs.traps, decisions: inputs.decisions, counts: inputs.counts, empty: inputs.empty, cli: name, name, notes }));
    }
    return;
  }
  const result = unwrap(await bootMemory(options.root, {
    task: options.task ?? options.positional.join(' '),
    includeCandidates: options.includeCandidates,
    budget: options.budget,
    adapters: options.adapters,
    explain: options.explain,
    rerank: !options.noRerank,
    checkoutRoot: options.checkoutRoot,
    shadowedWorktreeStore: options.shadowedWorktreeStore,
  }));

  if (options.json) process.stdout.write(`${JSON.stringify(retrievalJson(options, result.records, result), null, 2)}\n`);
  else process.stdout.write(result.text);
}

async function commandSearch(options) {
  const query = options.positional.join(' ');
  if (!query) throw new Error('search requires a query');

  const result = unwrap(await searchMemory(options.root, query, {
    includeCandidates: options.includeCandidates,
    historical: options.historical,
    limit: options.limit,
    useIndex: !options.noIndex,
    includeArchive: !options.noArchive,
    rerank: !options.noRerank,
    adapters: options.adapters,
    explain: options.explain,
    federated: Boolean(options.federated),
    sharedStore: options.store,
    compact: !options.full,
    checkoutRoot: options.checkoutRoot,
  }));

  if (options.json) {
    // --federated wraps the records like --explain does; without it the shape is unchanged.
    let payload = retrievalJson(options, result.records, result);
    if (options.federated) payload = { ...(Array.isArray(payload) ? { records: payload } : payload), federated: result.federated };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else process.stdout.write(result.text);
}

async function commandTool(options) {
  const subcommand = options.positional[0];
  if (subcommand !== 'find') throw new Error('tool requires the find subcommand');

  const query = options.positional.slice(1).join(' ');
  if (!query) throw new Error('tool find requires a query');

  const result = unwrap(await findMemoryTools(options.root, query, {
    includeCandidates: options.includeCandidates,
    limit: options.limit,
    useIndex: !options.noIndex,
    adapters: options.adapters,
    explain: options.explain,
  }));

  if (options.json) process.stdout.write(`${JSON.stringify(retrievalJson(options, result.matches, result), null, 2)}\n`);
  else process.stdout.write(result.text);
}

// Exit status tells hooks and wrappers whether to proceed; see GUARD_EXIT_CODES.
async function commandGuard(options) {
  const result = unwrap(await guardAction(options.root, {
    command: options.cmd ?? options.positional.join(' '),
    paths: options.paths ?? [],
    scripts: options.scripts ?? [],
    tags: options.guardTags ?? [],
    preconditions: options.preconditions ?? [],
  }));

  if (options.json) writeStructured(result);
  else process.stdout.write(result.text);
  process.exitCode = GUARD_EXIT_CODES[result.outcome];
}

async function commandRecord(options) {
  const type = options.positional[0];
  if (!type) throw new Error('record requires a record type');

  const fields = options.fields ?? {};
  const result = unwrap(await recordMemoryCandidate(options.root, {
    type,
    subject: fields.subject,
    statement: fields.statement,
    scope: fields.scope,
    confidence: fields.confidence,
    tags: fields.tags === undefined ? undefined : normalizeTags(splitList(fields.tags)),
    evidence: options.evidence ?? [],
    ...(options.candidate ? { candidate: true } : {}),
    ...(options.supersedes ? { supersedes: splitList(options.supersedes) } : {}),
  }, { createdBy: options.createdBy ?? 'agent', evidenceDir: options.evidenceDir }));

  process.stdout.write(options.json ? `${JSON.stringify(result.record, null, 2)}\n` : result.text);
}

// Reads the session summary from a file or stdin (`-`). The evidence ref is
// the path relative to the project root, or `stdin`.
async function readSessionSummary(options) {
  if (options.summary === undefined) return { summary: undefined, summaryRef: undefined };
  if (options.summary === '-') return { summary: await readStdin(), summaryRef: 'stdin' };

  const path = resolve(options.summary);
  try {
    return { summary: await readFile(path, 'utf8'), summaryRef: relative(options.root, path).replace(/\\/g, '/') };
  } catch (error) {
    throw new Error(`Cannot read session summary ${options.summary}: ${error.message}`);
  }
}

async function commandCloseSession(options) {
  const { summary, summaryRef } = await readSessionSummary(options);
  const input = { summary, no_learning: options.noLearning, commits: options.commits };
  for (const field of SESSION_LIST_FIELDS) input[field] = options[field];
  if (options.strict) input.strict = true;
  if (options.dryRun) input.dry_run = true;
  for (const key of Object.keys(input)) if (input[key] === undefined) delete input[key];

  const result = unwrap(await closeSession(options.root, input, {
    createdBy: options.createdBy ?? 'agent',
    summaryRef,
    evidenceDir: options.evidenceDir,
    candidate: Boolean(options.candidate),
  }));

  if (options.json) writeStructured(result);
  else process.stdout.write(result.text);
  if (!result.strict.passed) {
    process.stderr.write(`${cliName()} close-session: strict check failed (${result.strict.reason}).\n`);
    process.exitCode = SESSION_CLOSE_STRICT_EXIT_CODE;
  }
}

async function commandIndex(options) {
  const subcommand = options.positional[0];
  if (subcommand !== 'rebuild') throw new Error('index requires the rebuild subcommand');

  const records = await readValidatedCorpusRecords(options.root);
  const result = await rebuildMemoryIndex(options.root, records);
  if (!result.ok) {
    process.stderr.write(`${result.reason}\n`);
    process.exit(1);
  }

  process.stdout.write(`Rebuilt project memory index at ${relative(process.cwd(), result.path)} (${result.records} record(s)).\n`);
  const retrieval = await loadRetrievalConfig(options.root);
  if (retrieval.ok && !retrieval.config.lexical_index) {
    process.stdout.write('retrieval.lexical_index is off: search will not use this index unless it is enabled, and upkeep removes it.\n');
  }
}

async function appendNewImportCandidates(options, records) {
  const result = unwrap(await appendImportCandidates(options.root, records));

  process.stdout.write(`Imported ${result.appended} candidate memory record(s) into ${relative(process.cwd(), memoryPaths(options.root).inbox)}.\n`);
  if (result.duplicates > 0) {
    process.stdout.write(`Skipped ${result.duplicates} duplicate candidate record(s).\n`);
  }
  for (const item of result.invalid) {
    process.stdout.write(`Skipped invalid candidate ${item.id}: ${item.codes.join(', ')}.\n`);
  }
}

async function commandImport(options) {
  const subcommand = options.positional[0];
  const paths = options.positional.slice(1);

  if (subcommand === 'docs' && options.plan) {
    const result = unwrap(await planDocImport(options.root, { paths, include: options.include ?? [], exclude: options.exclude ?? [] }));
    if (options.json) process.stdout.write(`${JSON.stringify(docImportPlanPayload(result), null, 2)}\n`);
    else process.stdout.write(renderDocImportPlan(result.plan));
    return undefined;
  }

  if (subcommand === 'docs') {
    const result = unwrap(await runDocImport(options.root, {
      // Paths are relative to the project root, like the other importers.
      paths,
      include: options.include ?? [],
      exclude: options.exclude ?? [],
      ai: options.ai,
      placeholder: Boolean(options.placeholder),
      dryRun: Boolean(options.dryRun),
      deadline: Number.isInteger(options.timeBudget) && options.timeBudget > 0 ? Date.now() + options.timeBudget * 1000 : null,
    }));
    if (options.json) process.stdout.write(`${JSON.stringify(docImportPayload(result), null, 2)}\n`);
    else process.stdout.write(result.text);
    return undefined;
  }

  if (subcommand === 'scripts') {
    // The corpus lets the importer replace pre-Phase-20 placeholder records
    // (which say nothing about what a script does) instead of skipping them
    // as duplicates.
    const existing = await readValidatedCorpusRecords(options.root);
    return appendNewImportCandidates(options, await importScriptCandidates(options.root, paths.length > 0 ? paths : ['scripts'], { existing }));
  }

  if (subcommand === 'git') {
    return appendNewImportCandidates(options, await importGitCandidates(options.root, {
      limit: Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 10,
    }));
  }

  if (subcommand === 'bundle') {
    if (paths.length !== 1) throw new Error('import bundle requires exactly one bundle directory');
    const result = unwrap(await importMemory(options.root, resolve(paths[0]), { dryRun: Boolean(options.dryRun) }));
    if (options.json) writeStructured(result);
    else process.stdout.write(result.text);
    return undefined;
  }

  if (subcommand === 'sessions' || subcommand === 'tests') {
    if (paths.length === 0) throw new Error(`import ${subcommand} requires at least one path`);
    const importer = subcommand === 'sessions' ? importSessionCandidates : importTestOutputCandidates;
    return appendNewImportCandidates(options, await importer(options.root, paths));
  }

  if (subcommand === 'claude-auto') {
    if (paths.length > 0) throw new Error('import claude-auto takes no positional arguments');
    const result = await importClaudeAuto({
      ...(options.claudeDir ? { claudeDir: options.claudeDir } : {}),
      dryRun: Boolean(options.dryRun),
    });
    if (options.json) writeStructured(result);
    else process.stdout.write(result.text);
    if (!result.ok) process.exitCode = 1;
    return undefined;
  }

  throw new Error('import requires docs, scripts, git, sessions, tests, bundle, or claude-auto');
}

// A detached `--background` run has no terminal and no parent waiting on it,
// so nothing else would ever stop it. Its own time budget is checked between
// steps; this hard stop also ends a step that never returns, and the child it
// waits on (background-hard-stop.mjs). The hook.log line is best effort and may
// take at most 2 s.
function armHardStop(root, event) {
  const seconds = backgroundHardStopSeconds();
  armBackgroundHardStop({
    seconds,
    onStop: async () => {
      const note = writeHookLog(root, event, 'error', `stopped by the ${seconds} s hard stop for background runs; a step did not finish`)
        .catch((error) => process.stderr.write(`${cliName()} ${event}: hard stop; hook.log not written: ${error.message}\n`));
      await Promise.race([note, new Promise((resolve) => setTimeout(resolve, 2000))]);
      hardStopProcess();
    },
  });
}

// `review auto --background` is what hooks start detached: no stdout, a
// one-line summary in hook.log, and never a non-zero exit.
async function commandReviewAutoBackground(options) {
  armHardStop(options.root, 'auto-review');
  try {
    const result = await runBackgroundAutoReview(options.root);
    await writeHookLog(options.root, 'auto-review', result.ok ? 'info' : 'warn', result.summary);
  } catch (error) {
    await writeHookLog(options.root, 'auto-review', 'error', error.message).catch(() => {});
  }
}

async function commandReviewAuto(options) {
  if (options.background) return commandReviewAutoBackground(options);
  if (options.limit !== undefined && Number.isNaN(options.limit)) throw new Error('--limit requires an integer');
  const since = options.since === undefined ? null : unwrap(resolveSince(options.since)).since;
  const result = unwrap(await runAutoReview(options.root, {
    since,
    dryRun: Boolean(options.dryRun),
    limit: options.limit,
    noAi: Boolean(options.noAi),
    retryEscalated: Boolean(options.retryEscalated),
  }));
  if (options.json) process.stdout.write(`${JSON.stringify(autoReviewPayload(result), null, 2)}\n`);
  else process.stdout.write(result.text);
  return undefined;
}

async function commandReviewTriage(options) {
  if (options.keepTypes !== undefined && options.before === undefined) throw new Error('--keep-types requires --before');
  const result = unwrap(await runTriage(options.root, { dryRun: Boolean(options.dryRun), before: options.before ?? null, keepTypes: options.keepTypes, env: process.env }));
  if (options.json) {
    const { text: _text, ...payload } = result;
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else process.stdout.write(result.text);
}

async function commandReviewDigest(options) {
  const result = unwrap(await reviewDigest(options.root, { since: options.since }));
  if (options.json) writeStructured(result);
  else process.stdout.write(result.text);
}

// `freshness check --background` is what the post-commit hook starts
// detached: no stdout, a one-line summary in hook.log, never a non-zero exit.
async function commandFreshnessBackground(options) {
  armHardStop(options.root, 'freshness');
  try {
    const result = await runBackgroundFreshness(options.root, { head: Boolean(options.head) });
    await writeHookLog(options.root, 'freshness', result.ok ? 'info' : 'warn', result.summary);
  } catch (error) {
    await writeHookLog(options.root, 'freshness', 'error', error.message).catch((logError) => {
      process.stderr.write(`${cliName()} freshness: ${error.message}; hook.log not written: ${logError.message}\n`);
    });
  }
}

async function commandFreshness(options) {
  const [action, ...extra] = options.positional;
  if (extra.length > 0 || !['check', 'recheck', 'status'].includes(action)) {
    throw new Error('freshness requires check, recheck, or status');
  }
  let result;
  if (action === 'check') {
    if (options.background) return commandFreshnessBackground(options);
    if (options.head) throw new Error('--head is only used with --background');
    result = unwrap(await checkFreshness(options.root, { dryRun: Boolean(options.dryRun), checkoutRoot: options.checkoutRoot }));
  } else if (action === 'recheck') {
    if (options.limit !== undefined && Number.isNaN(options.limit)) throw new Error('--limit requires an integer');
    result = unwrap(await recheckFreshness(options.root, { dryRun: Boolean(options.dryRun), limit: options.limit, noAi: Boolean(options.noAi), checkoutRoot: options.checkoutRoot }));
  } else {
    result = unwrap(await freshnessStatus(options.root));
  }
  if (options.json) process.stdout.write(`${JSON.stringify(freshnessPayload(result), null, 2)}\n`);
  else process.stdout.write(result.text);
  return undefined;
}

async function commandReconcile(options) {
  const result = unwrap(await runReconcile(options.root, {
    paths: [...(options.doc ?? []), ...options.positional],
    facts: options.fact ?? [],
    dryRun: Boolean(options.dryRun),
    ...(options.ai === undefined ? {} : { ai: options.ai }),
  }));
  if (options.json) process.stdout.write(`${JSON.stringify(reconcilePayload(result), null, 2)}\n`);
  else process.stdout.write(result.text);
}

// The review actions that record who decided. The reviewer is never assumed
// to be an agent: anything (a script, a loop, a person) can run this command.
const REVIEW_DECISIONS = Object.freeze(['accept', 'reject', 'supersede', 'merge']);

// True at an interactive terminal. MNEMA_ASSUME_TTY=1 stands in for one so
// tests can run the CLI with piped stdio; nothing else reads it.
function atInteractiveTerminal(env = process.env) {
  return env.MNEMA_ASSUME_TTY === '1' || process.stdin.isTTY === true;
}

// --reviewer when given; otherwise human at a terminal; otherwise refused, so a
// non-interactive caller states who it is and nothing is recorded as an agent
// by default.
function reviewerForDecision(options) {
  if (options.reviewer !== undefined) return options.reviewer;
  if (atInteractiveTerminal()) return 'human';
  return printDiagnosticsAndExit([{
    code: 'review.reviewer_required',
    path: '--reviewer',
    message: 'pass --reviewer agent|human; the reviewer is assumed (human) only at an interactive terminal',
  }]);
}

async function commandReview(options) {
  const action = options.positional[0];
  if (action === 'amend') throw new Error(`amend is its own command: ${cliName()} amend <accepted-id> --statement <text> --reviewer agent|human`);
  if (action === 'auto') return commandReviewAuto(options);
  if (action === 'triage') return commandReviewTriage(options);
  if (action === 'digest') return commandReviewDigest(options);
  const edits = { ...options.fields };
  if (edits.tags !== undefined) edits.tags = splitList(edits.tags);

  const result = unwrap(await runReviewAction(options.root, {
    action,
    id: options.positional[1],
    reviewer: REVIEW_DECISIONS.includes(action) ? reviewerForDecision(options) : options.reviewer,
    // An agent's view of the queue leaves out candidates left for a human.
    omitLeft: action === 'list' && options.reviewer === 'agent',
    supersedes: splitList(options.supersedes),
    from: splitList(options.from),
    edits,
    evidenceDir: options.evidenceDir,
  }));

  if (action === 'list' && options.json) {
    process.stdout.write(`${JSON.stringify(result.records, null, 2)}\n`);
    return;
  }
  process.stdout.write(result.text);
}

// Corrects a current accepted record (review.mjs amendAcceptedRecord).
async function commandAmend(options) {
  const id = options.positional[0];
  if (!id) throw new Error('amend requires an accepted record id');
  if (options.positional.length > 1) throw new Error('amend takes exactly one record id');

  const edits = { ...options.fields };
  if (edits.tags !== undefined) edits.tags = splitList(edits.tags);
  const result = unwrap(await runReviewAction(options.root, {
    action: 'amend',
    id,
    reviewer: reviewerForDecision(options),
    edits,
    evidence: options.evidence,
    reason: options.reason,
    asOf: options.asOf,
    evidenceDir: options.evidenceDir,
  }));

  if (options.json) process.stdout.write(`${JSON.stringify({ ok: true, old: result.old, new: result.new, record: result.record }, null, 2)}\n`);
  else process.stdout.write(result.text);
}

// `stage` and `handoff`: with text (or --file/--stdin for a handoff) they
// record it; bare, they print the current one.
async function commandStageOrHandoff(options, kind) {
  const name = kind === 'state' ? 'stage' : 'handoff';
  let text;
  if (options.positional.length > 0) text = options.positional.join(' ');
  else if (kind === 'handoff' && options.file) text = await readFile(options.file, 'utf8');
  else if (kind === 'handoff' && options.stdin) text = await readStdin();

  if (text === undefined) {
    const checkout = { branchMergeCache: createBranchMergeCache(options.checkoutRoot ?? options.root) };
    if (kind === 'handoff' && options.check) {
      const { handoff: current, status } = await currentHandoffStatus(options.root, checkout);
      if (options.json) {
        process.stdout.write(`${JSON.stringify({ ok: status.complete, complete: status.complete, missing: status.missing, present: status.present, handoff: current }, null, 2)}\n`);
      } else if (!current) {
        process.stdout.write(`Handoff incomplete: no handoff recorded (missing: ${status.missing.join(', ')}).\n`);
      } else if (status.complete) {
        process.stdout.write(`Handoff complete (${current.id}, ${current.created_at}).\n`);
      } else {
        process.stdout.write(`Handoff incomplete (${current.id}, ${current.created_at}); missing: ${status.missing.join(', ')}.\n`);
      }
      if (!status.complete) process.exitCode = 2;
      return;
    }
    const current = kind === 'state' ? await currentStage(options.root) : await currentHandoff(options.root, checkout);
    if (options.json) process.stdout.write(`${JSON.stringify({ ok: true, [name]: current }, null, 2)}\n`);
    else if (!current) process.stdout.write(`No ${name} recorded.\n`);
    else process.stdout.write(`${current.text}\n(${current.created_at}, ${current.id})\n${current.newer ? `${newerHandoffLine(current)}\n` : ''}`);
    return;
  }

  if (options.check) throw new Error(`${name} --check cannot be combined with text, --file, or --stdin`);

  const result = await withOneLineErrors(() => writeStageOrHandoff(options.root, kind, text, { evidenceDir: options.evidenceDir }));
  if (!result.ok) printDiagnosticsAndExit(result.diagnostics);
  // Named now, while the writer still has the context to add them.
  const missing = kind === 'handoff' ? (await currentHandoffStatus(options.root)).status.missing : [];
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ ok: true, changed: result.changed, [name]: result.record, superseded: result.superseded, ...(kind === 'handoff' ? { missing } : {}) }, null, 2)}\n`);
  } else if (result.changed) {
    process.stdout.write(`Recorded ${name} ${result.record.id}${result.superseded ? ` (supersedes ${result.superseded})` : ''}.\n`);
  } else {
    process.stdout.write(`Unchanged: the current ${name} already says this (${result.record.id}).\n`);
  }
  if (missing.length > 0 && !options.json) process.stdout.write(`Not in it yet: ${missing.join(', ')}. Write each as \`Name: value\`.\n`);
}

// Shortens an over-length attempt field at a word boundary (ending in an
// ellipsis) with a stderr warning, so a long result is stored rather than
// failing the write. The stored limits are unchanged.
function shortenField(name, value, limit) {
  if (typeof value !== 'string') return value;
  const text = value.replace(/\s+/g, ' ').trim();
  if (text.length <= limit) return value;
  const head = text.slice(0, limit - 1);
  const boundary = head.lastIndexOf(' ');
  const shortened = `${(boundary > limit / 2 ? head.slice(0, boundary) : head).trimEnd()}…`;
  process.stderr.write(`warning: attempt ${name} was ${text.length} characters; shortened to ${shortened.length} at a word boundary (limit ${limit})\n`);
  return shortened;
}

// `attempt`: with an idea it records one tested idea and its verdict; bare,
// it prints the attempts card (recent threads, or all with --all).
// `thread`: the cross-app journal (lib/memory/threads.mjs). Bad ids and worker
// ids throw a one-line error, which exits non-zero.
async function commandThread(options) {
  const [subcommand, id] = options.positional;
  const app = process.env.MNEMA_APP || 'cli';
  const print = (value, text) => process.stdout.write(options.json ? `${JSON.stringify({ ok: true, ...value }, null, 2)}\n` : `${text}\n`);
  const needId = () => {
    if (!id) throw new Error(`thread ${subcommand} needs a thread id`);
    return id;
  };
  const line = (thread) => `${thread.id}  ${thread.status}  ${thread.events} event(s)  ${thread.title}`;
  await withOneLineErrors(async () => {
    if (subcommand === 'new') {
      const { thread } = await createThread(options.root, { title: options.title, branch: options.branch, app });
      print({ thread }, `Started thread ${line(thread)}`);
    } else if (subcommand === 'list') {
      const threads = await listThreads(options.root, { status: options.all ? undefined : 'open' });
      print({ threads }, threads.length === 0 ? 'No threads.' : threads.map(line).join('\n'));
    } else if (subcommand === 'show') {
      const limit = options.limit;
      const { thread, events } = await readThread(options.root, needId(), limit === undefined ? {} : { limit });
      print({ thread, events }, [line(thread), ...events.map((event) => `  ${event.ts} ${event.kind} ${event.worker ?? event.app}${event.text ? `: ${event.text}` : ''}`)].join('\n'));
    } else if (subcommand === 'note') {
      if (!options.text) throw new Error('thread note needs --text');
      const result = await appendThreadEvent(options.root, needId(), { kind: 'note', text: options.text, app }, { worker: options.worker });
      const cut = result.cut ? `; only the first ${result.cut.kept} of ${result.cut.length} characters were kept, send the rest in another note` : '';
      print({ ...result, thread: id }, `Noted ${result.id} (${result.via})${cut}\nTo hand over, send: ${cliName()} resume ${id}`);
    } else if (subcommand === 'close') {
      const result = await closeThread(options.root, needId(), { app });
      print(result, `Closed ${result.id}`);
    } else if (subcommand === 'fork') {
      const { thread } = await forkThread(options.root, needId(), { title: options.title, app });
      print({ thread }, `Forked into ${line(thread)}`);
    } else if (subcommand === 'sweep') {
      const result = await sweepThreads(options.root);
      print(result, `Swept ${result.swept} thread(s): folded ${result.folded} event(s), removed ${result.removed}`);
    } else {
      throw new Error('thread needs a subcommand: new, list, show, note, close, fork or sweep');
    }
  });
}

// `resume`: lists resumable threads, or opens the thread, note or record an id names.
async function commandResume(options) {
  const [id] = options.positional;
  const now = new Date();
  await withOneLineErrors(async () => {
    if (options.limit !== undefined && !(options.limit > 0)) throw new Error('--limit requires a positive integer');
    if (isRecordId(id)) {
      const [{ record, place }] = await openRecordsOrExit(options, [id]);
      process.stdout.write(options.json ? `${JSON.stringify({ ok: true, record }, null, 2)}\n` : `${renderRecord(record, { place })}\n`);
      return;
    }
    if (isEventId(id)) {
      const { thread, event, text } = await openThreadNote(options.root, id, { now });
      process.stdout.write(options.json ? `${JSON.stringify({ ok: true, thread, event }, null, 2)}\n` : `${text}\n`);
      return;
    }
    if (id) {
      const brief = await buildResumeBrief(options.root, id, { now });
      process.stdout.write(options.json ? `${JSON.stringify({ ok: true, thread: brief.thread, brief: brief.text }, null, 2)}\n` : `${brief.text}\n`);
      return;
    }
    const threads = await listResumable(options.root, { now, ...(options.limit ? { limit: options.limit } : {}) });
    if (options.json) {
      process.stdout.write(`${JSON.stringify({ ok: true, threads }, null, 2)}\n`);
      return;
    }
    process.stdout.write(`${formatResumeList(threads, { now })}\n${cliName()} resume <id> prints a thread's brief.\n`);
  });
}

async function commandAttempt(options) {
  if (options.positional.length === 0) {
    if (options.closes !== undefined) throw new Error('--closes requires an attempt idea');
    const thread = options.thread === undefined ? null : String(options.thread).trim().toLowerCase();
    const listed = await listAttempts(options.root, { thread, sinceDays: options.all || thread ? null : ATTEMPT_CARD_DAYS });
    if (!listed.ok) printDiagnosticsAndExit(listed.diagnostics);
    if (options.json) process.stdout.write(`${JSON.stringify({ ok: true, attempts: listed.attempts }, null, 2)}\n`);
    else if (listed.attempts.length === 0) process.stdout.write(`No attempts recorded${thread ? ` in thread ${thread}` : ''}.\n`);
    else {
      const branchOnlyBranches = await resolveBranchOnlyBranches(options.checkoutRoot ?? options.root, listed.attempts);
      process.stdout.write(buildAttemptsCard(listed.attempts, { maxChars: Number.POSITIVE_INFINITY, header: false, branchOnlyBranches }));
    }
    return;
  }

  const result = await withOneLineErrors(() => writeAttempt(options.root, {
    idea: shortenField('idea', options.positional.join(' '), IDEA_MAX_CHARS),
    thread: options.thread,
    verdict: options.verdict,
    closes: options.closes,
    result: shortenField('result', options.result, RESULT_MAX_CHARS),
    ref: shortenField('ref', options.ref, REF_MAX_CHARS),
  }, { evidenceDir: options.evidenceDir }));
  if (!result.ok) printDiagnosticsAndExit(result.diagnostics);
  // Write-time warnings (similar attempts, new thread, existing results) go to stderr in text mode.
  if (!options.json) for (const warning of result.warnings ?? []) process.stderr.write(`warning: ${warning}\n`);
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ ok: true, changed: result.changed, attempt: result.attempt, superseded: result.superseded, ...(result.closed ? { closed: result.closed } : {}), warnings: result.warnings ?? [] }, null, 2)}\n`);
  } else if (result.changed) {
    process.stdout.write(`Recorded attempt ${result.attempt.id}${result.superseded ? ` (supersedes ${[...new Set([result.superseded, result.closed].filter(Boolean))].join(', ')})` : ''}: ${result.attempt.text}\n`);
  } else {
    process.stdout.write(`Unchanged: attempt ${result.attempt.id} already says this.\n`);
  }
}

// Tags are lowercase alphanumeric with hyphens; a near miss ("Memory Review",
// "foo_bar") is rewritten to that form with a warning instead of failing.
function normalizeTags(tags) {
  const normalized = [];
  for (const tag of tags) {
    const fixed = tag.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    if (fixed !== tag) process.stderr.write(`warning: tag "${tag}" ${fixed === '' ? 'has no letters or digits and was dropped' : `written as "${fixed}"`} (tags are lowercase letters, digits and hyphens)\n`);
    if (fixed !== '' && !normalized.includes(fixed)) normalized.push(fixed);
  }
  return normalized;
}

function splitList(value) {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function renderDoctorText(report) {
  const lines = [
    'Project memory doctor',
    `conflicts: ${report.conflicts.length}`,
    `disputed accepted records (two current records give different values): ${report.disputed.length}`,
    `accepted facts contradicted by their own source doc: ${report.contradicted_by_doc.length}`,
    `stale accepted records: ${report.stale.length}`,
    `possibly stale records (evidence changed after review): ${report.possibly_stale.length}`,
    `candidate records: ${report.candidates.length}`,
  ];

  for (const conflict of report.conflicts) {
    lines.push(
      `conflict ${conflict.type}/${conflict.scope}/${conflict.subject}: ${
        conflict.records.map((record) => record.id).join(', ')
      }`,
    );
  }

  for (const dispute of report.disputed.slice(0, DISPUTE_REPORT_LIMIT)) {
    lines.push(`disputed ${dispute.detail}${describeDisputeEras(dispute.eras)} (both accepted and current; review and supersede one)`);
  }
  if (report.disputed.length > DISPUTE_REPORT_LIMIT) {
    lines.push(`disputed: ${report.disputed.length - DISPUTE_REPORT_LIMIT} more pair(s) not shown; \`${cliName()} doctor --json\` lists them all`);
  }

  for (const item of report.contradicted_by_doc.slice(0, DISPUTE_REPORT_LIMIT)) {
    lines.push(`contradicted by its doc ${item.record_id}: ${item.detail} (review candidate ${item.candidate_id})`);
  }
  if (report.contradicted_by_doc.length > DISPUTE_REPORT_LIMIT) {
    lines.push(`contradicted by their doc: ${report.contradicted_by_doc.length - DISPUTE_REPORT_LIMIT} more not shown`);
  }

  for (const record of report.stale) {
    const why = record.pending_correction
      ? ` (pending correction: candidate ${record.pending_correction.candidates.slice(0, 3).join(', ')} ${record.pending_correction.reason}; review it)`
      : '';
    lines.push(`stale ${record.id}: ${record.type}/${record.scope}/${record.subject}${why}`);
  }

  for (const record of report.possibly_stale) {
    lines.push(`possibly stale ${record.id}: ${record.type}/${record.scope}/${record.subject} (since ${record.freshness.since}; run ${cliName()} freshness recheck)`);
  }

  for (const entry of report.self_repair.repairs) lines.push(`self-repair: ${describeRepair(entry)}`);
  const quarantined = report.self_repair.quarantine.items.length;
  if (quarantined > 0) {
    lines.push(`quarantine: ${quarantined} item(s) in ${relative(process.cwd(), report.self_repair.quarantine.dir) || report.self_repair.quarantine.dir}; inspect each .json report, restore what is needed, then delete them`);
  }

  return `${lines.join('\n')}\n`;
}

async function commandDoctor(options) {
  if (options.harness !== undefined) {
    if (options.harness === 'all' && (options.claudeDir !== undefined || options.settings !== undefined)) {
      throw new Error('--claude-dir and --settings cannot be combined with --harness all');
    }
    const report = await runHarnessDoctor({
      harness: options.harness,
      root: options.root,
      ...(options.claudeDir ? { claudeDir: options.claudeDir } : {}),
      ...(options.settings ? { settingsPath: options.settings } : {}),
    });
    if (options.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      return;
    }
    process.stdout.write(renderHarnessDoctorText(report));
    return;
  }

  const repair = await repairMemory(options.root);
  const records = await readValidatedLedgerRecords(options.root);
  // Candidates live in the inbox, not the ledger (pilot bug B5: doctor
  // reported 0 while the inbox held 141).
  const corpus = await readValidatedCorpusRecords(options.root);
  // Staleness is judged on the corpus, not the ledger: an accepted record an
  // unreviewed candidate retires is stale even though the ledger alone looks
  // clean (pilot defect D6).
  const report = {
    ...memoryDoctorReport(corpus),
    conflicts: memoryDoctorReport(records).conflicts,
    // Disputes are between accepted records, so the ledger alone answers it.
    disputed: memoryDoctorReport(records).disputed.map((dispute) => ({
      label: dispute.label,
      term: dispute.term,
      detail: dispute.detail,
      // The day each side is about ('' when nothing dates it), so an era
      // mismatch is visible without reading the statements (era.mjs).
      eras: dispute.eras ?? [],
      records: dispute.records.map((record) => ({ id: record.id, type: record.type, subject: record.subject, statement: record.statement, valid_from: record.valid_from, ...(record.as_of ? { as_of: record.as_of } : {}) })),
    })),
    // A fact its own source document contradicts, filed by `mnema
    // reconcile` and waiting for review: the corpus holds both sides.
    contradicted_by_doc: memoryDoctorReport(corpus).contradicted_by_doc.map((item) => ({
      record_id: item.record.id,
      candidate_id: item.candidate.id,
      subject: item.record.subject,
      detail: item.detail,
    })),
    possibly_stale: records.filter((record) => record.freshness?.state === 'needs_recheck'),
    self_repair: { repairs: repair.repairs, quarantine: repair.quarantine },
  };

  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }

  process.stdout.write(renderDoctorText(report));
}

function writeStructured(result) {
  const { ok: _ok, text: _text, ...structured } = result;
  process.stdout.write(`${JSON.stringify(structured, null, 2)}\n`);
}

// Doc paths on the command line are relative to the working directory; the
// shared operation confines them to the project root.
function docPathArgs(options) {
  return options.positional.slice(1).map((path) => resolve(path));
}

async function commandProject(options) {
  const subcommand = options.positional[0];
  if (subcommand !== 'docs') throw new Error('project requires the docs subcommand');

  if (options.syncBlocks) {
    const result = unwrap(await syncDocBlocks(options.root, { paths: docPathArgs(options), check: Boolean(options.check) }));
    if (options.json) writeStructured(result);
    else process.stdout.write(result.text);
    if (result.drift) process.exitCode = DOCS_DRIFT_EXIT_CODE;
    return;
  }

  if (options.positional.length > 1) throw new Error('project docs takes doc paths only with --sync-blocks');

  if (options.check) {
    const result = unwrap(await checkProjectionFiles(options.root, { includeCandidates: options.includeCandidates }));
    if (options.json) writeStructured(result);
    else process.stdout.write(result.text);
    if (result.drift) process.exitCode = DOCS_DRIFT_EXIT_CODE;
    return;
  }

  const records = await readValidatedLedgerRecords(options.root);
  const written = await writeMemoryProjections(options.root, records, {
    includeCandidates: Boolean(options.includeCandidates),
  });

  for (const path of written) {
    process.stdout.write(`Wrote ${relative(process.cwd(), path)}.\n`);
  }
}

// Exit status lets CI fail on drift; informational findings never fail it.
async function commandDocs(options) {
  const subcommand = options.positional[0];
  if (subcommand === 'intent') return commandDocsIntent(options);
  if (subcommand !== 'drift') throw new Error('docs requires the drift or intent subcommand');

  const result = unwrap(await checkDocsDrift(options.root, { paths: docPathArgs(options) }));
  if (options.json) writeStructured(result);
  else process.stdout.write(result.text);
  if (result.drift) process.exitCode = DOCS_DRIFT_EXIT_CODE;
}

// `docs intent` writes nothing itself: the pre-tool-use hook sees the command
// with the session id and records the intent (docs-access.mjs). Outside a
// hooked session it only acknowledges.
async function commandDocsIntent(options) {
  const paths = options.positional.slice(1);
  if (paths.length === 0) throw new Error('docs intent requires at least one doc path');
  process.stdout.write(`Deprecated: \`docs intent\` no longer unlocks ${paths.map((path) => `\`${path}\``).join(', ')}. Internal docs are read or written only when the user explicitly asks in this session; keep learnings in memory with record or close-session.\n`);
}

// Agent instruction patch (instructions.mjs). CLI only: apply writes
// AGENTS.md or CLAUDE.md, which the MCP server never does.
async function commandInstructions(options) {
  const [action, ...extra] = options.positional;
  if (extra.length > 0 || !['propose', 'apply', 'status'].includes(action)) throw new Error('instructions requires propose, apply, or status');
  let result;
  if (action === 'propose') result = unwrap(await proposeInstructions(options.root));
  else if (action === 'apply') result = unwrap(await applyInstructions(options.root, { confirm: Boolean(options.yes) }));
  else result = unwrap(await instructionsStatus(options.root));
  if (options.json) writeStructured(result);
  else process.stdout.write(result.text);
}

async function commandReport(options) {
  const result = unwrap(await memoryReport(options.root, { asOf: options.asOf }));
  if (options.json) process.stdout.write(`${JSON.stringify(reportPayload(result), null, 2)}\n`);
  else process.stdout.write(result.text);
  if (options.html) {
    const path = await writeReportHtml(options.root, reportPayload(result));
    process.stderr.write(`Wrote ${relative(process.cwd(), path)}.\n`);
  }
}

// Exit status lets cron or CI fail on problems; informational items never fail it.
async function commandMaintain(options) {
  const result = unwrap(await runMaintenance(options.root, { check: Boolean(options.check), asOf: options.asOf }));
  if (options.json) writeStructured(result);
  else process.stdout.write(result.text);
  if (result.problems > 0) process.exitCode = MAINTAIN_PROBLEM_EXIT_CODE;
}

// Migrates an older store: a dry run by default, --apply to write.
async function commandMigrate(options) {
  if (options.positional.length > 0) throw new Error('migrate takes no arguments');
  let result;
  try {
    result = await migrateMemory(options.root, { apply: Boolean(options.apply), only: options.only });
  } catch (error) {
    if (error.diagnostics?.length > 0) printDiagnosticsAndExit([{ code: 'migrate.unreadable', path: resolveStoreLayout().dirPosix, message: error.message }, ...error.diagnostics]);
    throw error;
  }
  if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else process.stdout.write(renderMigration(result));
  if (result.aborted) process.exitCode = 1;
}

async function commandCompact(options) {
  if (options.background && options.apply && !options.dryRun) armHardStop(options.root, 'compact');
  const result = unwrap(await compactMemory(options.root, {
    apply: Boolean(options.apply),
    purgeDocFacts: Boolean(options.purgeDocFacts),
    dryRun: Boolean(options.dryRun),
    asOf: options.asOf,
  }));
  if (options.background && options.apply) {
    if (!options.dryRun) await markSsotCompactDone(options.root);
    return;
  }
  if (options.json) writeStructured(result);
  else process.stdout.write(result.text);
}

async function commandRetention(options) {
  const result = unwrap(await runRetention(options.root, { dryRun: Boolean(options.dryRun) }));
  if (options.json) {
    writeStructured(result);
    return;
  }
  const verb = options.dryRun ? 'would archive' : 'archived';
  process.stdout.write(`Retention: ${verb} ${result.archived} record(s); freshness rows dropped ${result.freshness_dropped}; ledger bytes saved ${result.ledger_bytes_saved}; cache files removed ${result.removed.length} (${result.removed_bytes} bytes).${options.dryRun ? ' Dry run, nothing written.' : ''}\n`);
}

async function commandExport(options) {
  const out = options.positional[0];
  if (!out || options.positional.length > 1) throw new Error('export requires exactly one output directory');
  const result = unwrap(await exportMemory(options.root, resolve(out)));
  if (options.json) writeStructured(result);
  else process.stdout.write(result.text);
}

// Shared memory: propose, review, and registry export. CLI only; project
// memory is never written by these commands.
async function commandShare(options) {
  const [subcommand, ...args] = options.positional;
  const fields = options.fields ?? {};
  let result;
  if (subcommand === 'propose') {
    if (args.length !== 1) throw new Error('share propose requires exactly one memory record id');
    result = unwrap(await proposeSharedLesson(options.root, args[0], {
      subject: fields.subject,
      statement: fields.statement,
      tags: fields.tags === undefined ? undefined : splitList(fields.tags),
      store: options.store,
      createdBy: options.createdBy ?? 'agent',
    }));
  } else if (subcommand === 'review') {
    result = unwrap(await reviewSharedLesson(options.root, {
      action: args[0],
      id: args[1],
      reviewer: options.reviewer ?? 'agent',
      store: options.store,
    }));
  } else if (subcommand === 'export') {
    if (args.length !== 1) throw new Error('share export requires exactly one draft directory');
    result = unwrap(await exportSharedLessons(options.root, resolve(args[0]), { store: options.store }));
  } else {
    throw new Error('share requires propose, review, or export');
  }

  if (options.json) writeStructured(result);
  else process.stdout.write(result.text);
}

// Scaffolds project memory in an existing or new project. CLI only: it writes
// files across the project, which the MCP server never does.
async function commandScaffold(options) {
  if (options.positional.length !== 1) throw new Error('scaffold requires exactly one mode: adopt-existing or create-new');
  if (options.plan) {
    const planned = unwrap(await planAdoption(options.root, { mode: options.positional[0] }));
    if (options.json) process.stdout.write(`${JSON.stringify(docImportPlanPayload(planned), null, 2)}\n`);
    else process.stdout.write(planned.text);
    return;
  }
  const result = unwrap(await scaffoldProject(options.root, {
    mode: options.positional[0],
    dryRun: Boolean(options.dryRun),
    withDocs: Boolean(options.withDocs),
    imports: options.imports,
    guardMode: options.guardMode,
    humanOnly: options.humanOnly ?? [],
    hooks: options.hooks,
    schedule: options.schedule,
  }));
  if (options.json) writeStructured(result);
  else process.stdout.write(result.text);
}

// Installs, removes, or reports harness and git hooks for an existing project.
async function commandHooks(options) {
  const [action, ...extra] = options.positional;
  if (extra.length > 0 || !['install', 'uninstall', 'status'].includes(action)) {
    throw new Error('hooks requires install, uninstall, or status');
  }
  if (action === 'status') {
    const status = await hookStatus(options.root);
    if (options.json) writeStructured(status);
    else process.stdout.write(renderHookStatus(status));
    return;
  }
  if (options.user) {
    const targets = unwrap(normalizeHookTargets(options.hooks ?? 'claude')).targets;
    if (targets.length !== 1 || !['claude', 'codex', 'cursor', 'copilot', 'antigravity', 'opencode'].includes(targets[0])) {
      throw new Error('user-level hooks require one target: claude, codex, cursor, copilot, antigravity, or opencode');
    }
    const result = await applyUserHooks({ action, target: targets[0], settingsPath: options.settings, dryRun: Boolean(options.dryRun) });
    if (options.json) writeStructured(result);
    else process.stdout.write(renderHookChanges(result, { heading: `# User-level Memory Hooks (${action}${result.dry_run ? ', dry run' : ''})`, codexUser: targets[0] === 'codex', cursorUser: targets[0] === 'cursor', copilotUser: targets[0] === 'copilot', antigravityUser: targets[0] === 'antigravity', opencodeUser: targets[0] === 'opencode' }));
    return;
  }
  const targets = unwrap(normalizeHookTargets(options.hooks)).targets;
  const result = await applyHooks(options.root, { action, targets, dryRun: Boolean(options.dryRun) });
  // Cursor's MCP entry and rule are installed with its hooks, so they go with them.
  if (action === 'uninstall' && targets.includes('cursor')) {
    result.changes.push(...await applyCursorExtras(options.root, { action, dryRun: Boolean(options.dryRun) }));
  }
  if (options.json) writeStructured(result);
  else process.stdout.write(renderHookChanges(result, { heading: `# Project Memory Hooks (${action}${result.dry_run ? ', dry run' : ''})` }));
}

const SETUP_ALL_TARGETS = ['claude', 'codex', 'cursor', 'copilot', 'antigravity', 'opencode', 'git'];

// Runs the guided setup and returns its result. Prompts and the report go to
// stderr when stdout is not a terminal, so piped stdout stays clean.
async function runSetupCommand(options, { prompts }) {
  const shared = { yes: options.yes, dryRun: options.dryRun, json: options.json, user: options.user };
  const flags = normalizeSetupFlags(options.setup ?? {}, shared);
  return runSetup({
    root: options.root,
    flags,
    prompts,
    output: prompts && !process.stdout.isTTY ? process.stderr : process.stdout,
    env: process.env,
  });
}

// The guided setup: wizard at a terminal, `--yes` or flags otherwise.
async function commandSetupWizard(options, { tty }) {
  const shared = { yes: options.yes, dryRun: options.dryRun, json: options.json, user: options.user };
  if (options.setup?.interactive && options.json) {
    process.stderr.write(`${cliName()} setup: --interactive and --json cannot be combined, because prompts need the screen. Use --yes or --apps with --json.\n`);
    process.exitCode = 2;
    return;
  }
  const result = await runSetupCommand(options, { prompts: wantsPrompts(options.setup, shared, { tty }) });
  if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (!result.ok) process.exitCode = 1;
}

// `setup --mcp-clients a,b` writes exactly those MCP entries (and records them);
// `--remove-mcp-clients a,b` removes them. Nothing else runs.
async function commandSetupMcpClients(options) {
  const { action, clients } = options.mcpClients;
  const scope = options.setup?.mcpScope ?? 'user';
  if (!['user', 'project'].includes(scope)) throw new Error('--mcp-scope must be user or project');
  const result = await applyMcp(options.root, { action, clients, scope, dryRun: Boolean(options.dryRun), env: process.env });
  if (options.json) writeStructured({ ok: true, action, dry_run: Boolean(options.dryRun), ...result });
  else {
    for (const change of result.changes) process.stdout.write(`${change.client}: ${change.result}${change.path ? ` (${change.path})` : ''} - ${change.reason}\n`);
    for (const warning of result.warnings) process.stderr.write(`warning: ${warning}\n`);
  }
}

async function commandSetup(options) {
  if (options.mcpClients) return commandSetupMcpClients(options);
  const hasTargets = options.positional.length > 0;
  const tty = atFullTerminal();
  if (!hasTargets) {
    const shared = { yes: options.yes, dryRun: options.dryRun, json: options.json, user: options.user };
    if (wantsWizard(options.setup, shared, { tty })) return commandSetupWizard(options, { tty });
    process.stderr.write(`Tip: run \`${cliName()} setup --yes\` to connect the apps found on this computer, or \`${cliName()} setup --interactive\` to choose.\n`);
  }
  const rawTargets = options.positional.flatMap((item) => String(item).split(',')).map((s) => s.trim()).filter(Boolean);
  const expanded = rawTargets.length === 0
    ? ['claude', 'git']
    : rawTargets.flatMap((t) => (t === 'all' ? SETUP_ALL_TARGETS : [t]));
  const targets = unwrap(normalizeHookTargets([...new Set(expanded)])).targets;
  const dryRun = Boolean(options.dryRun);
  if (options.setup?.mcp && options.setup?.noMcp) throw new Error('--mcp and --no-mcp cannot be used together');
  // Cursor's MCP entry is opt-in; its hooks and rule are not.
  const wantsMcp = Boolean(options.setup?.mcp);

  if (options.user) {
    const harnessTargets = targets.filter((t) => ['claude', 'codex', 'cursor', 'copilot', 'antigravity', 'opencode'].includes(t));
    if (harnessTargets.length === 0) {
      throw new Error('setup --user requires at least one harness target: claude, codex, cursor, copilot, antigravity, or opencode');
    }
    const changes = [];
    for (const target of harnessTargets) {
      const res = await applyUserHooks({ action: 'install', target, settingsPath: options.settings, dryRun });
      changes.push(...res.changes);
      if (target === 'cursor') {
        changes.push(...await applyCursorExtras(options.root, { action: 'install', user: true, mcp: wantsMcp, dryRun }));
      }
    }
    const payload = { ok: true, action: 'install', user: true, dry_run: dryRun, targets: harnessTargets, changes };
    if (options.json) writeStructured(payload);
    else process.stdout.write(renderHookChanges({ ok: true, action: 'install', dry_run: dryRun, bin: '', changes }, { heading: `# ${resolveBrand().isAw ? 'AW Memory' : 'Mnema'} User Setup${dryRun ? ' (dry run)' : ''}` }));
    if (!options.json && !dryRun && harnessTargets.includes('codex')) process.stdout.write(`\n${CODEX_APPROVAL}\n`);
    return;
  }

  const hookResult = await applyHooks(options.root, { action: 'install', targets, dryRun });
  const extraChanges = targets.includes('cursor')
    ? await applyCursorExtras(options.root, { action: 'install', user: false, mcp: wantsMcp, dryRun })
    : [];
  const combined = { ...hookResult, targets, changes: [...hookResult.changes, ...extraChanges] };
  if (options.json) writeStructured(combined);
  else process.stdout.write(renderHookChanges(combined, { heading: `# ${resolveBrand().isAw ? 'AW Memory' : 'Mnema'} Project Setup${dryRun ? ' (dry run)' : ''}` }));
  if (!options.json && !dryRun && targets.includes('codex')) process.stdout.write(`\n${CODEX_APPROVAL}\n`);
}

// `upkeep --background` is what the scheduler and the session-start catch-up
// run: no stdout, a one-line summary in hook.log, never a non-zero exit.
async function commandUpkeepBackground(options) {
  armHardStop(options.root, 'upkeep');
  try {
    const result = await runBackgroundUpkeep(options.root);
    await writeHookLog(options.root, 'upkeep', result.ok ? 'info' : 'warn', result.summary);
  } catch (error) {
    await writeHookLog(options.root, 'upkeep', 'error', error.message).catch((logError) => {
      process.stderr.write(`${cliName()} upkeep: ${error.message}; hook.log not written: ${logError.message}\n`);
    });
  }
}

function renderScheduledUpkeepAll(result) {
  const lines = [
    `# Project Memory Upkeep (${result.dry_run ? 'dry run' : 'all registered projects'})`,
    '',
    `- registry: \`${result.registry_path}\``,
    `- projects: ${result.total} active, ${result.ran} ran, ${result.skipped} skipped (empty), ${result.failed} failed${result.pruned.length > 0 ? `, ${result.pruned.length} pruned` : ''}`,
  ];
  for (const entry of result.results) {
    const detail = entry.repair_error ?? entry.error ?? entry.reason ?? entry.upkeep?.summary ?? '';
    lines.push(`- \`${entry.root}\`: ${entry.status}${detail ? ` (${detail})` : ''}`);
  }
  lines.push('');
  return lines.join('\n');
}

async function commandUpkeepAll(options) {
  const context = scheduleContext({ bin: process.argv[1] });
  if (options.background) {
    try {
      const result = await runScheduledUpkeepAll({ dryRun: Boolean(options.dryRun), context, now: new Date() });
      if (!result.ok) {
        for (const entry of result.results.filter((item) => !item.ok)) {
          const reason = entry.repair_error ?? entry.error ?? entry.upkeep?.summary ?? 'upkeep failed';
          process.stderr.write(`${cliName()} upkeep --all: ${entry.root}: ${reason}\n`);
        }
      }
    } catch (error) {
      process.stderr.write(`${cliName()} upkeep --all: ${error.message}\n`);
    }
    return undefined;
  }
  const result = await runScheduledUpkeepAll({ dryRun: Boolean(options.dryRun), context, now: new Date() });
  if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else process.stdout.write(renderScheduledUpkeepAll(result));
  if (!result.ok) process.exitCode = 1;
  return undefined;
}

// Exit 0 for every routine finding; 1 only when memory is invalid.
async function commandUpkeep(options) {
  if (options.positional.length > 0) throw new Error('upkeep takes no arguments');
  if (options.all) return commandUpkeepAll(options);
  if (options.background) return commandUpkeepBackground(options);
  const result = await runUpkeep(options.root, { dryRun: Boolean(options.dryRun), timeBudget: options.timeBudget });
  if (!result.ok) {
    if (result.upkeep && options.json) process.stdout.write(`${JSON.stringify(upkeepPayload(result.upkeep), null, 2)}\n`);
    printDiagnosticsAndExit(result.diagnostics);
  }
  if (options.json) process.stdout.write(`${JSON.stringify(upkeepPayload(result), null, 2)}\n`);
  else process.stdout.write(result.text);
  return undefined;
}

// Reads a key from stdin: piped input as is, or typed at a terminal without
// echo. Never from argv.
async function readKeyFromStdin() {
  if (!stdin.isTTY) return readStdin();
  process.stderr.write('Paste the key and press Enter (input is hidden): ');
  return new Promise((resolvePromise) => {
    let value = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (chunk) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n' || char === '\u0004') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.removeListener('data', onData);
          process.stderr.write('\n');
          resolvePromise(value);
          return;
        }
        if (char === '\u0003') {
          stdin.setRawMode(false);
          process.stderr.write('\n');
          process.exit(130);
        }
        value = char === '\u007f' ? value.slice(0, -1) : value + char;
      }
    };
    stdin.on('data', onData);
  });
}

async function commandAi(options) {
  const [action, ...extra] = options.positional;
  if (action === 'status') {
    if (extra.length > 0) throw new Error('ai status takes no arguments');
    const result = unwrap(await aiStatus(options.root));
    if (options.json) writeStructured(result);
    else process.stdout.write(result.text);
    return;
  }
  if (action === 'reset') {
    if (extra.length > 1) throw new Error('ai reset takes at most one provider name');
    const result = unwrap(await resetAvailability(options.root, extra[0] ?? null));
    if (options.json) writeStructured(result);
    else process.stdout.write(result.text);
    return;
  }
  if (action === 'set-key') {
    if (extra.length !== 1) throw new Error('ai set-key requires exactly one ENV_NAME; the key itself is read from stdin, never from an argument');
    const result = unwrap(await setKey(extra[0], readKeyFromStdin));
    if (options.json) writeStructured(result);
    else process.stdout.write(result.text);
    return;
  }
  throw new Error('ai requires status, reset, or set-key');
}

async function commandEmbeddings(options) {
  const [action, ...extra] = options.positional;
  if (action !== 'warm' || extra.length > 0) throw new Error('embeddings requires the warm subcommand');
  const result = await warmEmbeddings(options.root);
  // A provider failure is a result worth printing in full (its status, error,
  // and hint), then a non-zero exit. Other failures are diagnostics.
  if (!result.ok && result.status === 'failed') {
    if (options.json) writeStructured(result);
    else process.stderr.write(result.text);
    process.exitCode = 1;
    return;
  }
  unwrap(result);
  if (options.json) writeStructured(result);
  else process.stdout.write(result.text);
}

// Installs, removes, or reports the nightly upkeep schedule (user-level), or
// with --ci writes a CI workflow into the project.
async function commandSchedule(options) {
  const [action, ...extra] = options.positional;
  if (extra.length > 0 || !['install', 'uninstall', 'status', 'prune'].includes(action)) {
    throw new Error('schedule requires install, uninstall, status, or prune');
  }
  if (options.ci !== undefined && action !== 'install') throw new Error('--ci is only used with schedule install');
  if (options.ci !== undefined && options.global) throw new Error('--ci cannot be combined with --global');
  if (action === 'prune') {
    const result = await pruneScheduleProjects({}, { dryRun: Boolean(options.dryRun) });
    if (options.json) writeStructured(result);
    else process.stdout.write(renderSchedulePrune(result));
    return;
  }
  if (action === 'status') {
    let targetRoot = options.global ? null : options.root;
    let lastRun = targetRoot ? await readUpkeepRecord(targetRoot) : null;
    if (targetRoot !== null && lastRun === null && !(await isStore(targetRoot))) {
      targetRoot = null;
    }
    const status = await scheduleStatus(targetRoot, { lastRun });
    if (options.json) writeStructured(status);
    else process.stdout.write(renderScheduleStatus(status));
    return;
  }
  const targetRoot = options.global ? null : options.root;
  let result;
  if (options.ci !== undefined) result = unwrap(await installCiWorkflow(options.root, { provider: options.ci, dryRun: Boolean(options.dryRun) }));
  else if (action === 'install') result = unwrap(await installSchedule(targetRoot, { dryRun: Boolean(options.dryRun), scheduler: options.scheduler ?? 'auto' }));
  else result = unwrap(await uninstallSchedule(targetRoot, { dryRun: Boolean(options.dryRun) }));
  if (options.json) writeStructured(result);
  else process.stdout.write(renderScheduleChanges(result, { heading: `# Project Memory Upkeep Schedule (${action}${result.dry_run ? ', dry run' : ''})` }));
}

async function commandPolicy(options) {
  const [action, ...extra] = options.positional;
  if (action !== 'upgrade' || extra.length > 0) {
    throw new Error('policy requires upgrade');
  }
  const result = unwrap(await upgradePolicy(options.root, { dryRun: Boolean(options.dryRun) }));
  if (options.json) {
    writeStructured({ ...result, dry_run: Boolean(options.dryRun) });
    return;
  }
  const rel = relative(process.cwd(), result.path) || result.path;
  if (result.action === 'skipped') {
    process.stdout.write(`Policy upgrade: skipped (${rel} does not exist).\n`);
  } else if (result.action === 'unchanged') {
    process.stdout.write(`Policy upgrade: ${rel} is already up to date.\n`);
  } else {
    const verb = options.dryRun ? `would be ${result.action}` : result.action;
    process.stdout.write(`Policy upgrade: ${rel} ${verb}; added ${result.added.join(', ')}.\n`);
  }
}

// The write commands a headless reviewer is refused, as the name shown in the
// diagnostic; null for reads (review list and digest, search, boot, ...).
function headlessWriteTarget(command, options) {
  if (['append', 'amend', 'record', 'close-session', 'bootstrap-repo'].includes(command)) return command;
  // stage and handoff write only when given text; bare they read.
  if (command === 'stage' && options.positional.length > 0) return command;
  if (command === 'handoff' && (options.positional.length > 0 || options.file || options.stdin)) return command;
  if (command === 'attempt' && options.positional.length > 0) return command;
  if (command === 'thread' && options.positional[0] !== undefined && !['list', 'show'].includes(options.positional[0])) return `thread ${options.positional[0]}`;
  if (command === 'migrate' && options.apply) return command;
  if (command === 'compact' && options.apply && !options.dryRun) return 'compact';
  if (command === 'retention' && !options.dryRun) return command;
  if (command === 'policy' && options.positional[0] === 'upgrade' && !options.dryRun) return 'policy upgrade';
  if (command === 'import' && options.positional[0] === 'claude-auto' && !options.dryRun) return 'import claude-auto';
  if (command === 'review' && !['list', 'digest'].includes(options.positional[0])) return `review ${options.positional[0] ?? ''}`.trim();
  return null;
}

const STARTUP_RECOVERY_SKIPPED = new Set(['init', 'setup', 'scaffold', 'schedule', 'hooks', 'ai', 'instructions', 'status', 'bootstrap-repo']);

async function main() {
  const { command, options } = parseArgs(process.argv.slice(2));

  // Per-command help for `<cmd> --help` / `help <cmd>`; core front door by
  // default on bare `mnema` / `--help` / `help`, or full reference with `--all`.
  const helpTopic = command === 'help' ? options.positional[0] : (options.help ? command : null);
  if (helpTopic && !['--help', '-h'].includes(helpTopic)) {
    const text = commandUsage(helpTopic, command === 'help' ? options.positional[1] : options.positional[0]);
    if (!text) throw new Error(`Unknown command: ${helpTopic}.`);
    process.stdout.write(`${text}\n`);
    return;
  }
  if (options.help || !command || command === 'help' || ['--help', '-h'].includes(command)) {
    process.stdout.write(`${options.all ? usage() : displayUsage(coreUsage())}\n`);
    return;
  }

  refuseUnusedFlags(command, options.flags);
  normalizeStageWords(command, options);

  const isGlobalUpkeep = command === 'upkeep' && Boolean(options.all);
  if (!isGlobalUpkeep) {
    // Without --root, find the project's memory instead of trusting cwd, so a
    // linked worktree or subfolder never starts a second, empty store.
    const resolution = await resolveCliRoot({
      cwd: options.root,
      explicitRoot: options.rootGiven ? options.root : null,
      command,
      positional: options.positional,
    });
    // Evidence commits are taken from where the user stands, not from the store's checkout.
    if (!options.rootGiven) options.evidenceDir = resolution.worktreeTop || options.root;
    options.checkoutRoot = resolution.worktreeTop || options.evidenceDir || resolution.root;
    options.shadowedWorktreeStore = resolution.trackedWorktreeStore || resolution.shadowedWorktreeStore || null;
    options.root = resolution.root;
    const rootError = rootRefusal(resolution, command, options.positional, options);
    if (rootError) {
      process.stderr.write(`${cliName()}: ${rootError}\n`);
      process.exit(1);
    }
    if (resolution.warning) process.stderr.write(`${cliName()}: ${resolution.warning}\n`);
    if (resolution.shadowedTop) process.stderr.write(`${cliName()}: using nested store ${resolution.root}; the toplevel ${resolution.shadowedTop} also has memory\n`);

    // A headless AI reviewer may read memory but never write it
    // (headless-guard.mjs); checked before anything else touches the store.
    const writes = headlessWriteTarget(command, options);
    const refusal = writes ? headlessWriteRefusal(writes) : null;
    if (refusal) printDiagnosticsAndExit(refusal);
    // These three start a store where there is none, so a wrong --root would hide what they save.
    if (writes && options.rootGiven && ['stage', 'handoff', 'attempt'].includes(command)) {
      const check = await checkExplicitRoot(options.root);
      if (check.error) {
        process.stderr.write(`${cliName()}: ${check.error}\n`);
        process.exit(1);
      }
      if (check.warning) process.stderr.write(`${cliName()}: ${check.warning}\n`);
    }
    // stderr only: JSON callers parse stdout.
    if (writes && isRedirected(resolution)) process.stderr.write(`${cliName()}: using project memory at ${resolution.root} (${resolution.reason})\n`);

    // An interrupted write or spooled hook captures are recovered before any
    // command reads memory (write-layer.mjs). Setup commands skip it.
    // A plan writes nothing at all, so it skips the recovery too.
    const isClaudeAutoImport = command === 'import' && options.positional[0] === 'claude-auto';
    const isHarnessDoctor = command === 'doctor' && options.harness !== undefined;
    if (!STARTUP_RECOVERY_SKIPPED.has(command) && !options.plan && !isClaudeAutoImport && !isHarnessDoctor) {
      for (const entry of await recoverPendingWrites(options.root)) process.stderr.write(`self-repair: ${describeRepair(entry)}\n`);
    }
  }

  if (command === 'init') return commandInit(options);
  if (command === 'status') return commandStatus(options);
  if (command === 'bootstrap-repo') return commandBootstrapRepo(options);
  if (command === 'append') return commandAppend(options);
  if (command === 'validate') return commandValidate(options);
  if (command === 'list') return commandList(options);
  if (command === 'show') return commandShow(options);
  if (command === 'boot') return commandBoot(options);
  if (command === 'search') return commandSearch(options);
  if (command === 'tool') return commandTool(options);
  if (command === 'guard') return commandGuard(options);
  if (command === 'index') return commandIndex(options);
  if (command === 'import') return commandImport(options);
  if (command === 'record') return commandRecord(options);
  if (command === 'review') return commandReview(options);
  if (command === 'amend') return commandAmend(options);
  if (command === 'stage') return commandStageOrHandoff(options, 'state');
  if (command === 'handoff') return commandStageOrHandoff(options, 'handoff');
  if (command === 'attempt') return commandAttempt(options);
  if (command === 'thread') return commandThread(options);
  if (command === 'resume') return commandResume(options);
  if (command === 'close-session') return commandCloseSession(options);
  if (command === 'freshness') return commandFreshness(options);
  if (command === 'reconcile') return commandReconcile(options);
  if (command === 'doctor') return commandDoctor(options);
  if (command === 'project') return commandProject(options);
  if (command === 'docs') return commandDocs(options);
  if (command === 'report') return commandReport(options);
  if (command === 'maintain') return commandMaintain(options);
  if (command === 'compact') return commandCompact(options);
  if (command === 'retention') return commandRetention(options);
  if (command === 'migrate') return commandMigrate(options);
  if (command === 'upkeep') return commandUpkeep(options);
  if (command === 'embeddings') return commandEmbeddings(options);
  if (command === 'ai') return commandAi(options);
  if (command === 'schedule') return commandSchedule(options);
  if (command === 'policy') return commandPolicy(options);
  if (command === 'export') return commandExport(options);
  if (command === 'share') return commandShare(options);
  if (command === 'scaffold') return commandScaffold(options);
  if (command === 'hooks') return commandHooks(options);
  if (command === 'setup') return commandSetup(options);
  if (command === 'instructions') return commandInstructions(options);

  throw new Error(`Unknown command: ${command}`);
}

// `hook` is called by harnesses and git, so it bypasses normal argument
// parsing and never exits non-zero on its own errors (fail-open).
const argv = process.argv.slice(2);
// Git runs the merge driver inside a merge: no memory root, lock, recovery or
// hooks. The module is loaded on demand so every other command stays unaffected.
async function runMergeDriverCli(args) {
  const [base, ours, theirs, pathname] = args;
  if (!base || !ours || !theirs) {
    process.stderr.write('merge-driver requires <base> <ours> <theirs>\n');
    return 1;
  }
  const { runMergeDriver } = await import('../lib/memory/ledger-merge.mjs');
  return runMergeDriver(base, ours, theirs, pathname);
}

if (argv[0] === 'merge-driver') {
  if (argv.slice(1).some((arg) => arg === '--help' || arg === '-h')) {
    process.stdout.write(`${commandUsage('merge-driver')}\n`);
  } else {
    try {
      process.exitCode = await runMergeDriverCli(argv.slice(1));
    } catch (error) {
      process.stderr.write(`${cliName()} merge-driver: ${error.message}\n`);
      process.exitCode = 1;
    }
  }
} else if (argv[0] === 'hook' && argv.slice(1).some((arg) => arg === '--help' || arg === '-h')) {
  process.stdout.write(`${commandUsage('hook')}\n`);
} else if (argv[0] === 'hook') {
  // A hook started detached (the OpenCode plugin's stop, which must outlive the
  // app's shutdown) has no parent to stop it: MNEMA_HOOK_MAX_MS bounds its run.
  const maxMs = Number.parseInt(process.env.MNEMA_HOOK_MAX_MS ?? '', 10);
  if (Number.isInteger(maxMs) && maxMs > 0) {
    setTimeout(() => {
      process.stderr.write(`${cliName()} hook: stopped after MNEMA_HOOK_MAX_MS=${maxMs}\n`);
      process.exit(0);
    }, maxMs).unref();
  }
  try {
    await runHookCli(argv.slice(1));
  } catch (error) {
    if (argv.includes('--antigravity') || argv.includes('--antigravity-user')) {
      process.stdout.write(antigravityEmptyStdout(argv[1]));
    } else if (argv.includes('--cursor') || argv.includes('--cursor-user')) {
      process.stdout.write(cursorEmptyStdout(argv[1]));
    } else if (argv.includes('--copilot') || argv.includes('--copilot-user')) {
      process.stdout.write(copilotEmptyStdout(argv[1]));
    } else if (argv.includes('--opencode') || argv.includes('--opencode-user')) {
      process.stdout.write(opencodeEmptyStdout(argv[1]));
    }
    process.stderr.write(`${cliName()} hook: ${error.message} (continuing)\n`);
    process.exitCode = 0;
  }
} else {
  try {
    await main();
  } catch (error) {
    process.stderr.write(`${usageErrorText(error, argv)}\n`);
    process.exit(1);
  }
}
