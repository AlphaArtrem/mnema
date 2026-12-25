// Session close: turns what a session changed, learned, failed, created, and
// left open into typed candidate records for the review queue.
//
// Deterministic and offline: input comes from structured fields and an optional
// session summary (parsed by the sessions importer), git state comes from the
// local `git` command, and there is no model or network call. Planning is pure
// (planSessionClose); the only write is the caller appending the planned
// candidates to inbox.jsonl. Nothing here writes events.jsonl, projections, or
// human docs. See project-memory-model.md, Session Close.
import { execFile as execFileCallback } from 'node:child_process';
import { extname } from 'node:path';
import { promisify } from 'node:util';
import { validateMemoryRecord } from './validate.mjs';
import { findRedactionIssues, scrubHeuristicSecrets } from './redaction.mjs';
import { currentAcceptedRecords } from './search.mjs';
import { MEMORY_DATA_NOTICE, PROJECTION_FILENAMES, recordLine } from './projections.mjs';
import { extractPathTokens } from './guard.mjs';
import { cliName, resolveStoreLayout, storeDirPosix } from './layout.mjs';
import { isActiveStatementRecord } from './store.mjs';
import { SESSION_SECTION_TYPES, parseSessionText } from './importers/sessions.mjs';
import { SAFE_GIT_FLAGS, safeGitEnv } from './git-provenance.mjs';
import {
  boundedStatement,
  candidateRecord,
  isoNow,
  shortQuote,
  stableMemoryId,
  subjectFromText,
} from './importers/common.mjs';

const execFile = promisify(execFileCallback);

// Input fields that become candidates, in output order, with their record type.
export const SESSION_CANDIDATE_FIELDS = Object.freeze([
  ['decisions', 'decision'],
  ['learned', 'result'],
  ['traps', 'trap'],
  ['failed', 'failure'],
  ['invariants', 'invariant'],
  ['scripts', 'script'],
  ['artifacts', 'artifact'],
  ['next', 'open_question'],
]);

// Input fields that are reported but never become candidates.
export const SESSION_CONTEXT_FIELDS = Object.freeze(['changed', 'regenerate', 'commands']);

export const SESSION_LIST_FIELDS = Object.freeze([
  ...SESSION_CANDIDATE_FIELDS.map(([field]) => field),
  ...SESSION_CONTEXT_FIELDS,
]);

// CLI exit code when a strict close fails (1 stays "error"). 2 is also the
// blocking code for Claude Code hooks.
export const SESSION_CLOSE_STRICT_EXIT_CODE = 2;

export const SESSION_CLOSE_LIMITS = Object.freeze({
  items: 50,
  item: 2000,
  summary: 100000,
  noLearning: 500,
  commits: 50,
});

// Evidence bounds per candidate, so one busy session cannot flood a record.
const MAX_FILE_EVIDENCE = 5;
const MAX_COMMAND_EVIDENCE = 3;
const MAX_COMMIT_EVIDENCE = 5;

// Summary headings. Session-specific headings come first; the sessions
// importer's headings follow; "changed" is last so "Scripts changed" is still a
// script section.
export const SESSION_CLOSE_SECTION_TYPES = Object.freeze([
  [/\bregenerat|\bprojections?\b/i, 'regenerate'],
  [/\bnext\b/i, 'open_question'],
  ...SESSION_SECTION_TYPES,
  [/\bchang(?:ed|es)\b|\bmodified\b/i, 'changed'],
]);

// A changed path is a code change unless it is project memory itself or a
// prose document. This is the strict-mode definition; see the model reference.
const DOC_EXTENSIONS = new Set(['.md', '.mdx', '.markdown', '.txt', '.rst', '.adoc']);

export function isCodeChange(path, storeDir = '.mnema') {
  if ([storeDir, '.mnema'].some((dir) => path === dir || path.startsWith(`${dir}/`))) return false;
  return !DOC_EXTENSIONS.has(extname(path).toLowerCase());
}

// ---------------------------------------------------------------------------
// Input collection

const SCOPE_BY_TYPE = Object.freeze({ script: 'command' });

function sourceItem(type, text, source) {
  return { type, scope: SCOPE_BY_TYPE[type] ?? 'project', text: text.trim(), source };
}

// Collects candidate items and context lists from structured fields first (in
// SESSION_CANDIDATE_FIELDS order), then from the summary in file order.
export function collectSessionItems(input) {
  const items = [];
  const context = { changed: [], regenerate: [], commands: [] };

  for (const [field, type] of SESSION_CANDIDATE_FIELDS) {
    (input[field] ?? []).forEach((text, index) => {
      items.push(sourceItem(type, text, { kind: 'input', field, index }));
    });
  }
  for (const field of SESSION_CONTEXT_FIELDS) {
    context[field].push(...(input[field] ?? []).map((text) => text.trim()));
  }

  if (typeof input.summary === 'string' && input.summary.trim() !== '') {
    for (const entry of parseSessionText(input.summary, { sectionTypes: SESSION_CLOSE_SECTION_TYPES })) {
      if (entry.kind === 'command') context.commands.push(entry.text);
      else if (entry.type === 'changed' || entry.type === 'regenerate') context[entry.type].push(entry.text);
      else items.push(sourceItem(entry.type, entry.text, { kind: 'summary', line: entry.line }));
    }
  }

  return { items: items.filter((item) => item.text !== ''), context };
}

// Where an item was stated. A `transcript` source (hook-built items such as a
// recurring command failure) cites the session itself, with no line.
function sourceLabel(source, summaryRef) {
  if (source.kind === 'transcript') return summaryRef;
  return source.kind === 'summary' ? `${summaryRef}:${source.line}` : `session-close:${source.field}[${source.index}]`;
}

// Values that look like secrets are never echoed or used as evidence.
function partitionSecrets(values) {
  const kept = [];
  let withheld = 0;
  for (const value of values) {
    if (findRedactionIssues(value).length > 0) withheld += 1;
    else kept.push(value);
  }
  return { kept: [...new Set(kept)], withheld };
}

// ---------------------------------------------------------------------------
// Git state (local, read-only)

async function runGit(root, args) {
  const { stdout } = await execFile('git', [...SAFE_GIT_FLAGS, '-c', 'core.quotePath=false', ...args], { env: safeGitEnv(), cwd: root, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

// A missing git binary (ENOENT) or a non-zero exit (not a repository, no
// commits) means "not available"; anything else is a real error.
function isGitUnavailable(error) {
  return error.code === 'ENOENT' || typeof error.code === 'number';
}

function stripPrefix(path, prefix) {
  return prefix !== '' && path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

// Porcelain v1 with -z: `XY path\0`, and renames/copies add `orig\0`.
function parseStatusPaths(stdout) {
  const entries = stdout.split('\0');
  const paths = [];
  const deleted = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry.length < 4) continue;
    paths.push(entry.slice(3));
    if (entry.slice(0, 2).includes('D')) deleted.push(entry.slice(3));
    if (entry[0] === 'R' || entry[0] === 'C') index += 1;
  }
  return { paths, deleted };
}

// `files` is [{ path, status }]: git's one-letter status, the new path of a rename.
function parseLogBlocks(stdout) {
  return stdout.split('\x1e').filter((block) => block.trim() !== '').map((block) => {
    const [header, ...files] = block.split('\n');
    const [sha, subject = ''] = header.split('\x1f');
    return { sha: sha.trim(), subject: subject.trim(), files: files.filter((file) => file.trim() !== '').map((file) => ({ status: file[0], path: file.split('\t').at(-1).trim() })) };
  });
}

// Reads the uncommitted working tree (tracked and untracked) and, when
// `commits` > 0, the files touched by the last `commits` commits under the
// root. Paths are relative to the root. Returns `available: false` when the
// root is not a git work tree or git is not installed.
export async function readSessionGitState(root, { commits = 0 } = {}) {
  const unavailable = { available: false, head: null, commits: [], changed_files: [], code_changes: [], deleted_files: [] };

  let prefix;
  try {
    prefix = (await runGit(root, ['rev-parse', '--show-prefix'])).trim();
  } catch (error) {
    if (isGitUnavailable(error)) return unavailable;
    throw error;
  }

  let head = null;
  try {
    head = (await runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD'])).trim() || null;
  } catch (error) {
    if (!isGitUnavailable(error)) throw error;
  }

  const working = parseStatusPaths(await runGit(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.']));
  const files = [...working.paths];
  const deleted = new Set(working.deleted);
  let windowCommits = [];
  if (commits > 0 && head) {
    windowCommits = parseLogBlocks(await runGit(root, [
      'log', `--max-count=${commits}`, '--name-status', '--pretty=format:%x1e%H%x1f%s', '--', '.',
    ]));
    // Newest first: only the latest word on a path says whether it is gone.
    const seen = new Set(files);
    for (const { path, status } of windowCommits.flatMap((commit) => commit.files)) {
      if (!seen.has(path) && status === 'D') deleted.add(path);
      seen.add(path);
      files.push(path);
    }
  }

  const changedFiles = [...new Set(files.map((path) => stripPrefix(path, prefix)))].sort();
  return {
    available: true,
    head,
    commits: windowCommits.map(({ sha, subject, files: touched }) => ({ sha, subject, files: touched.map(({ path }) => stripPrefix(path, prefix)) })),
    changed_files: changedFiles,
    code_changes: changedFiles.filter((path) => isCodeChange(path, resolveStoreLayout(root).dirPosix)),
    // Gone from the working tree, so nothing can cite them.
    deleted_files: [...deleted].map((path) => stripPrefix(path, prefix)),
  };
}

// ---------------------------------------------------------------------------
// Candidate building

function mentions(text, value) {
  if (text.includes(value)) return true;
  const textPaths = new Set(extractPathTokens(text));
  return extractPathTokens(value).some((path) => textPaths.has(path));
}

// True when the text has the commit's SHA, in full or shortened to 7+ characters.
function namesCommit(text, sha) {
  return (text.match(/\b[0-9a-f]{7,40}\b/gi) ?? []).some((word) => sha.startsWith(word.toLowerCase()));
}

function commitEvidence(commit, observedAt) {
  const entry = { kind: 'commit', ref: commit.sha };
  if (commit.subject !== '' && findRedactionIssues(commit.subject).length === 0) entry.quote = shortQuote(scrubHeuristicSecrets(commit.subject).value);
  entry.observed_at = observedAt;
  return entry;
}

// Evidence: where the item was stated, the command itself for scripts, changed
// files and session commands the item names, and the commits in the window that
// it names or that changed a file it names.
function itemEvidence(item, { summaryRef, git, commands, observedAt }) {
  const evidence = [{
    kind: 'conversation',
    ref: sourceLabel(item.source, summaryRef),
    quote: shortQuote(item.text),
    observed_at: observedAt,
  }];
  const commandRefs = new Set();

  if (item.type === 'script') {
    const ref = boundedStatement(item.text, 200);
    commandRefs.add(ref);
    evidence.push({ kind: 'command', ref, observed_at: observedAt });
  }

  const namedPaths = new Set(extractPathTokens(item.text));
  git.changed_files
    .filter((path) => namedPaths.has(path) && !git.deleted_files.includes(path))
    .slice(0, MAX_FILE_EVIDENCE)
    .forEach((path) => evidence.push({ kind: 'file', ref: path, observed_at: observedAt }));

  commands
    .filter((command) => mentions(item.text, command))
    .map((command) => boundedStatement(command, 200))
    .filter((ref) => !commandRefs.has(ref))
    .slice(0, MAX_COMMAND_EVIDENCE)
    .forEach((ref) => evidence.push({ kind: 'command', ref, observed_at: observedAt }));

  // A commit supports an item that names it or one of the files it changed.
  git.commits
    .filter((commit) => namesCommit(item.text, commit.sha) || commit.files.some((path) => namedPaths.has(path)))
    .slice(0, MAX_COMMIT_EVIDENCE)
    .forEach((commit) => evidence.push(commitEvidence(commit, observedAt)));
  return evidence;
}

// Two facts can start with the same words. When the short subject of `item` is
// taken by a current record that says something else (`takenBy`), the subject is
// lengthened, so that recording one never retires the other. Returns
// { record, sameStart } with the record that has the short subject, or null.
function distinctCandidate(item, options, takenBy) {
  const first = sessionCandidate(item, options);
  const sameStart = item.subject || item.idParts ? null : takenBy(first);
  if (!sameStart) return { record: first, sameStart: null };
  let record = first;
  for (const words of [12, 16, 24, 40]) {
    record = sessionCandidate({ ...item, subject: boundedStatement(subjectFromText(item.text, words), 200) }, options);
    if (!takenBy(record)) return { record, sameStart };
  }
  // The texts differ only further on: the id keeps the subjects apart.
  return { record: sessionCandidate({ ...item, subject: `${boundedStatement(first.subject, 180)} (${first.id.slice(-8)})` }, options), sameStart };
}

function sessionCandidate(rawItem, options) {
  // Redact heuristic secrets (seed phrases, key bytes) in the FULL text before
  // the subject, statement and quote are cut from it: a cut can leave 11 of 12
  // seed words, which no longer look like a phrase but still leak it.
  const scrub = (text) => (typeof text === 'string' ? scrubHeuristicSecrets(text).value : text);
  const item = { ...rawItem, text: scrub(rawItem.text), subject: scrub(rawItem.subject) };
  const statement = boundedStatement(item.text, SESSION_CLOSE_LIMITS.item);
  const subject = item.subject ?? subjectFromText(item.text);
  return candidateRecord({
    // Hook-built items name their own id parts so the id stays stable while
    // the statement changes (a recurring failure's counts grow).
    id: stableMemoryId('session', item.idParts ?? [item.type, item.scope, subject, statement]),
    type: item.type,
    scope: item.scope,
    subject,
    statement,
    evidence: itemEvidence(item, options),
    tags: ['session-close', ...options.tags],
    confidence: 'medium',
    createdBy: options.createdBy,
    origin_branch: options.provenance?.origin_branch,
    origin_worktree: options.provenance?.origin_worktree,
    now: options.now,
  });
}

// ---------------------------------------------------------------------------
// Possibly answered open questions

const GENERIC_TAGS = new Set(['session-close', 'imported', 'session', 'open-question', 'result', 'decision']);
const STOPWORDS = new Set([
  'about', 'after', 'before', 'confirm', 'decide', 'does', 'from', 'have', 'into', 'open', 'question',
  'should', 'still', 'that', 'this', 'what', 'when', 'where', 'whether', 'which', 'with',
]);
const ANSWER_TYPES = new Set(['result', 'decision']);

function subjectTerms(record) {
  return new Set(String(record.subject).toLowerCase().split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 4 && !STOPWORDS.has(word)));
}

function intersect(left, right) {
  return [...left].filter((value) => right.has(value)).sort();
}

// Deterministic reasons an answer record may resolve a question: an explicit
// reference to the question id, the same subject, a shared path named in both
// statements, or shared subject terms (two, or one plus a shared specific tag).
export function answerReasons(question, answer) {
  const reasons = [];
  const referenced = (answer.supersedes ?? []).includes(question.id)
    || String(answer.statement).includes(question.id)
    || (answer.evidence ?? []).some((entry) => String(entry.ref).includes(question.id));
  if (referenced) reasons.push('reference');

  if (String(question.subject).trim().toLowerCase() === String(answer.subject).trim().toLowerCase()) reasons.push('subject');

  for (const path of intersect(new Set(extractPathTokens(question.statement)), new Set(extractPathTokens(answer.statement)))) {
    reasons.push(`path:${path}`);
  }

  const terms = intersect(subjectTerms(question), subjectTerms(answer));
  const tags = intersect(
    new Set((question.tags ?? []).filter((tag) => !GENERIC_TAGS.has(tag))),
    new Set(answer.tags ?? []),
  );
  if (terms.length >= 2 || (terms.length >= 1 && tags.length >= 1)) {
    reasons.push(`terms:${terms.join(',')}`);
    tags.forEach((tag) => reasons.push(`tag:${tag}`));
  }
  return reasons;
}

// Accepted, current open questions that a newer accepted result or decision,
// or a result or decision candidate from this session, may answer. Suggestions
// only: nothing is closed or superseded here.
export function findAnsweredOpenQuestions(records, sessionCandidates = []) {
  const current = currentAcceptedRecords(records);
  const questions = current.filter((record) => record.type === 'open_question');
  const answers = [
    ...current.filter((record) => ANSWER_TYPES.has(record.type)).map((record) => ({ record, basis: 'accepted' })),
    ...sessionCandidates.filter((record) => ANSWER_TYPES.has(record.type)).map((record) => ({ record, basis: 'session-candidate' })),
  ];

  const suggestions = [];
  for (const question of questions) {
    for (const { record: answer, basis } of answers) {
      if (basis === 'accepted' && String(answer.created_at) < String(question.created_at)) continue;
      const reasons = answerReasons(question, answer);
      if (reasons.length === 0) continue;
      suggestions.push({
        question_id: question.id,
        question_subject: question.subject,
        answer_id: answer.id,
        answer_type: answer.type,
        basis,
        reasons,
      });
    }
  }
  return suggestions.sort((left, right) => `${left.question_id}\u0000${left.answer_id}`.localeCompare(`${right.question_id}\u0000${right.answer_id}`));
}

// ---------------------------------------------------------------------------
// Strict mode and regeneration hints

// How many of `ids` are still current or waiting for review. A retired record is
// not what this session learned.
export function countActive(records, ids) {
  const active = new Set(records.filter(isActiveStatementRecord).map((record) => record.id));
  return ids.filter((id) => active.has(id)).length;
}

// Strict close fails only when git shows code changes (or cannot be read) and
// the session produced no records/candidates and no no-learning acknowledgement.
export function evaluateStrict({ enabled, captured = 0, accepted = 0, noLearning, git }) {
  if (!enabled) return { enabled: false, passed: true, reason: 'not_requested' };
  if (captured > 0 || accepted > 0) return { enabled: true, passed: true, reason: 'candidates_captured' };
  if (noLearning) return { enabled: true, passed: true, reason: 'no_learning_acknowledged' };
  if (!git.available) return { enabled: true, passed: false, reason: 'git_unavailable' };
  if (git.code_changes.length > 0) return { enabled: true, passed: false, reason: 'code_changes_without_learning' };
  return { enabled: true, passed: true, reason: 'no_code_changes' };
}

const PROJECTIONS_BY_TYPE = Object.freeze({
  script: [PROJECTION_FILENAMES.scripts],
  open_question: [PROJECTION_FILENAMES.openQuestions, PROJECTION_FILENAMES.sessionChecklist],
  invariant: [PROJECTION_FILENAMES.sessionChecklist, PROJECTION_FILENAMES.currentState],
  decision: [PROJECTION_FILENAMES.currentState],
  supersession: [PROJECTION_FILENAMES.currentState, PROJECTION_FILENAMES.retiredSuperseded],
  result: [PROJECTION_FILENAMES.currentState],
  trap: [PROJECTION_FILENAMES.traps],
  failure: [PROJECTION_FILENAMES.traps],
});

// Projections that change once this session's candidates or suggestions are
// reviewed. close-session never writes them; `mnema project docs` does.
// Any accepted record can change boot context and the handoff's recent list.
export function projectionsToRegenerate(candidates, staleQuestions) {
  if (candidates.length === 0 && staleQuestions.length === 0) return [];
  const names = new Set([PROJECTION_FILENAMES.boot, PROJECTION_FILENAMES.handoff]);
  for (const record of candidates) (PROJECTIONS_BY_TYPE[record.type] ?? []).forEach((name) => names.add(name));
  if (staleQuestions.length > 0) {
    names.add(PROJECTION_FILENAMES.openQuestions);
    names.add(PROJECTION_FILENAMES.sessionChecklist);
    names.add(PROJECTION_FILENAMES.retiredSuperseded);
  }
  return Object.values(PROJECTION_FILENAMES).filter((name) => names.has(name));
}

// ---------------------------------------------------------------------------
// Planning

// Pure: from the current corpus, validated input, and git state, decides which
// candidates to append and what to report. Candidates that fail schema or
// redaction checks are skipped and reported by id, source, and code only.
// `tags` are added after `session-close` (the hooks pass `auto-capture`); they
// do not change candidate ids, which derive from content only. `extraItems`
// are items the caller built itself (the session-capture hook's recurring
// command failures: { type, scope, text, subject, idParts, source }); they are
// planned after the input's own items.
export function planSessionClose(records, input, {
  extraItems = [],
  git,
  summaryRef = 'session-close:summary',
  createdBy = 'agent',
  now = new Date(),
  tags = [],
  provenance = {},
} = {}) {
  const { items: inputItems, context } = collectSessionItems(input);
  const items = [...inputItems, ...extraItems];
  const commands = partitionSecrets(context.commands);
  const changed = partitionSecrets(context.changed);
  const regenerate = partitionSecrets(context.regenerate);
  const options = { summaryRef, git, commands: commands.kept, createdBy, now, observedAt: isoNow(now), tags, provenance };

  const existingIds = new Set(records.map((record) => record.id));
  const current = records.filter((record) => record.status === 'accepted' && (record.superseded_by ?? []).length === 0);
  // The current record, or the one from this session, with the same subject and another statement.
  const takenBy = (record) => (existingIds.has(record.id) ? null : [...current, ...candidates].find((other) => other.type === record.type
    && other.scope === record.scope && other.subject === record.subject && other.statement !== record.statement) ?? null);
  const sameStarts = [];
  const seen = new Set();
  const candidates = [];
  const alreadyRecorded = [];
  const sessionRecords = [];
  const skipped = [];

  for (const item of items) {
    const { record, sameStart } = distinctCandidate(item, options, takenBy);
    if (seen.has(record.id)) continue;
    seen.add(record.id);

    const diagnostics = validateMemoryRecord(record, { path: record.id });
    if (diagnostics.length > 0) {
      skipped.push({ id: record.id, source: sourceLabel(item.source, summaryRef), codes: [...new Set(diagnostics.map((entry) => entry.code))] });
    } else if (existingIds.has(record.id)) {
      alreadyRecorded.push(record.id);
      sessionRecords.push(record);
    } else {
      candidates.push(record);
      sessionRecords.push(record);
      if (sameStart) sameStarts.push({ id: record.id, existing: sameStart.id });
    }
  }

  const noLearningText = typeof input.no_learning === 'string' ? input.no_learning.trim() : '';
  const noLearningWithheld = noLearningText !== '' && findRedactionIssues(noLearningText).length > 0;
  const staleQuestions = findAnsweredOpenQuestions(records, sessionRecords);

  return {
    notice: MEMORY_DATA_NOTICE,
    dry_run: Boolean(input.dry_run),
    inbox: `${storeDirPosix()}/inbox.jsonl`,
    candidates,
    already_recorded: alreadyRecorded,
    same_start: sameStarts,
    skipped,
    changed: changed.kept,
    commands: commands.kept,
    withheld: commands.withheld + changed.withheld + regenerate.withheld + (noLearningWithheld ? 1 : 0),
    git,
    stale_questions: staleQuestions,
    regenerate: {
      requested: regenerate.kept,
      projections: projectionsToRegenerate(candidates, staleQuestions),
    },
    no_learning: noLearningText === '' ? null : (noLearningWithheld ? '[withheld]' : noLearningText),
    strict: evaluateStrict({
      enabled: Boolean(input.strict),
      captured: candidates.length + countActive(records, alreadyRecorded),
      noLearning: noLearningText !== '',
      git,
    }),
  };
}

// ---------------------------------------------------------------------------
// Rendering

const STRICT_MESSAGES = Object.freeze({
  not_requested: 'not requested',
  candidates_captured: 'passed: the session produced memory candidates',
  no_learning_acknowledged: 'passed: no-learning acknowledged',
  no_code_changes: 'passed: git shows no code changes',
  git_unavailable: 'FAILED: git state is unavailable, and the session produced no candidates or no-learning acknowledgement',
  code_changes_without_learning: 'FAILED: git shows code changes, but the session produced no candidates or no-learning acknowledgement',
});

function listSection(title, values, emptyText) {
  return [`## ${title}`, '', values.length > 0 ? values.map((value) => `- ${value}`).join('\n') : emptyText, ''];
}

export function renderSessionClose(report) {
  const direct = Boolean(report.direct || (Array.isArray(report.accepted) && !report.dry_run));
  const items = direct ? (report.accepted ?? []) : report.candidates;
  const written = items.length;
  const targetEvents = report.events ?? `${storeDirPosix()}/events.jsonl`;
  const summaryLine = direct
    ? (report.dry_run
      ? `Dry run: ${written} record(s) would be accepted directly into ${targetEvents}. Nothing was written.`
      : `Accepted ${written} record(s) directly into ${targetEvents}. Docs were not changed.`)
    : (report.dry_run
      ? `Dry run: ${written} candidate record(s) would be added to ${report.inbox}. Nothing was written.`
      : `Added ${written} candidate record(s) to ${report.inbox} for review. Accepted memory and docs were not changed.`);
  const lines = [
    '# Project Memory Session Close',
    '',
    report.notice,
    '',
    summaryLine,
    '',
    direct ? '## Accepted' : '## Candidates',
    '',
    written > 0
      ? items.map(recordLine).join('\n')
      : (direct ? 'No new accepted records.' : 'No new candidates.'),
    '',
  ];
  if (report.kept_current?.length > 0) {
    lines.push(`Kept current too: ${report.kept_current.join(', ')} (same subject, recorded outside this branch, which is not merged).`, '');
  }
  if (report.superseded?.length > 0) lines.push(`Replaced: ${report.superseded.join(', ')} (same subject).`, '');
  for (const { id, existing } of report.same_start) {
    lines.push(`${id} starts like ${existing}, which stays current. If it replaces that one, amend ${existing} instead.`, '');
  }
  if (report.already_recorded.length > 0) lines.push(`Already recorded: ${report.already_recorded.join(', ')}.`, '');
  for (const item of report.skipped) {
    lines.push(`Skipped ${item.id} (${item.source}): ${item.codes.join(', ')}.`);
  }
  if (report.skipped.length > 0) lines.push('');

  lines.push(...listSection('What Changed', report.changed, 'No changes listed.'));
  if (report.git.available) {
    lines.push(
      `Git: ${report.git.changed_files.length} changed file(s), ${report.git.code_changes.length} code change(s)`
        + `${report.git.commits.length > 0 ? ` across ${report.git.commits.length} commit(s) and the working tree` : ' in the working tree'}.`,
      '',
    );
  } else {
    lines.push('Git: not available for this root.', '');
  }

  lines.push('## Possibly Answered Open Questions', '');
  if (report.stale_questions.length === 0) {
    lines.push('No accepted open question matched a newer result or decision.', '');
  } else {
    lines.push('Suggestions only. Review each pair; supersede or reject the question through review if it is answered.', '');
    for (const item of report.stale_questions) {
      lines.push(`- \`${item.question_id}\` (${item.question_subject}) may be answered by \`${item.answer_id}\` [${item.answer_type}, ${item.basis}]: ${item.reasons.join('; ')}`);
    }
    lines.push('');
  }

  lines.push(...listSection('Regenerate', report.regenerate.requested.map((item) => `requested (update by hand or through review): ${item}`), 'No docs or projections requested.'));
  if (report.regenerate.projections.length > 0) {
    lines.push(`${direct ? 'Run' : 'After review, run'} \`${cliName()} project docs\` to refresh: ${report.regenerate.projections.join(', ')}.`, '');
  }

  if (report.no_learning) lines.push(`No-learning acknowledgement: ${report.no_learning}`, '');
  if (report.withheld > 0) lines.push(`Withheld ${report.withheld} secret-looking value(s) from this report and from evidence.`, '');
  lines.push(`Strict check: ${STRICT_MESSAGES[report.strict.reason]}.`, '');
  return lines.join('\n');
}
