// Attempt ledger: one record per idea tested in a line of work (a "thread",
// such as `speed`), with its verdict. Long trial-and-error sessions lose what
// they already ruled out when the harness compacts the conversation, because
// a summary of a summary keeps code changes and drops negative results. These
// records keep it outside the conversation: the session-start hook renders
// them as a card rebuilt from the ledger after every compaction or clear, so
// the list is the same after the sixth compaction as after the first.
//
// Records are `experiment` type, accepted at once like stage and handoff
// (an observation the agent just made, not a policy to review), and
// latest-wins per thread and idea: re-recording an idea (running ->
// disproved) supersedes its previous record. Evidence is the CLI call only,
// so freshness and reconcile never retire an attempt because an external
// results folder moved; the reference the caller gives is kept in the text.
//
// Attempts are agent-recorded and unreviewed, so they carry `medium`
// confidence and the card says so. A verdict that rules something out needs
// the number behind it (--result), a re-record keeps the earlier result and
// ref, and a changed verdict leaves its earlier verdict in the statement.
import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { MEMORY_SCHEMA_VERSION } from './schema.mjs';
import { redactSecrets } from './redaction.mjs';
import { stableMemoryId } from './importers/common.mjs';
import { memoryPaths } from './store.mjs';
import { loadValidatedLedger } from './operations.mjs';
import { gitShortSha, isCurrent, isLatestWinsRecord, isoSecond, writeLatestWins } from './latest-wins.mjs';
import { readGitProvenance } from './git-provenance.mjs';
import { createBranchMergeCache } from './evidence-verify.mjs';
import { cliName } from './layout.mjs';
import { localDay, truncateText } from './boot-card.mjs';

export const ATTEMPT_VERDICTS = Object.freeze(['running', 'disproved', 'confirmed', 'inconclusive']);
// Verdicts that claim a finding; without a number behind them they are rumour.
const EVIDENCE_VERDICTS = new Set(['disproved', 'confirmed', 'inconclusive']);

export const THREAD_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const IDEA_MAX_CHARS = 200;
export const RESULT_MAX_CHARS = 500;
export const REF_MAX_CHARS = 300;
// The card is injected at every session start next to the boot card
// (BOOT_CARD_CHARS, 1800); both plus headers stay under the harness's
// 10,000-character hook limit (a test pins the sum).
export const ATTEMPT_CARD_CHARS = 6500;
// Threads with no attempt in this many days leave the card (still searchable).
export const ATTEMPT_CARD_DAYS = 30;
// A `running` attempt with no update for this long is probably abandoned.
export const RUNNING_STALE_HOURS = 12;
export const SUBAGENT_CARD_CHARS = 700;
// Widths a card line may be clipped to, widest first. The card uses the widest
// one at which every active attempt fits, and only drops attempts when even the
// narrowest cannot hold them all: a clipped line still shows the idea and its
// first numbers, a dropped one shows nothing.
export const LINE_WIDTHS = Object.freeze([400, 240, 170, 130]);
const FRESH_RUNNING_MAX = 5;
const SUMMARY_LINES_MAX = 5;
const HISTORY_ENTRIES = 3;
const HISTORY_RESULT_CHARS = 120;
const SIMILARITY = 0.6;
const WARNING_MAX = 3;
const THREAD_LIST_MAX = 8;
// Doc-imported records an attempt may repeat. An idea of fewer words matches too much.
const KNOWN_TYPES = new Set(['result', 'experiment', 'failure']);
const KNOWN_MIN_WORDS = 3;
// Fewer words than this share too much with any idea to call two of them similar.
const SIMILAR_MIN_WORDS = 3;

const SUBJECT_PATTERN = /^attempt ([a-z0-9][a-z0-9-]*): ([\s\S]+)$/;
const IDENTITY_TAG = /^idea-[0-9a-f]{12}$/;
// The earlier-verdict entries at the end of a statement, and each entry.
const EARLIER_TAIL = /((?: \(earlier: [^()]*\))*)( \(\+(\d+) older\))?$/;
const EARLIER_ENTRY = / \(earlier: ([^()]*)\)/g;

function oneLine(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function clipLine(text, limit) {
  return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;
}

function checkLength(name, value, limit) {
  if (value.length > limit) throw new Error(`attempt ${name} is ${value.length} characters; the limit is ${limit}`);
  return value;
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

// The identity of an idea within a thread: case, spacing and trailing
// punctuation do not make a new idea.
export function ideaKey(idea) {
  return oneLine(idea).toLowerCase().replace(/[.!?;:,]+$/, '');
}

// The identity tag: a hash of the idea as it is stored (redacted), never of
// the raw text, so a hash in a git-tracked ledger cannot be used to guess a
// secret. Two wallet addresses stay two ideas because their fingerprints differ.
export function ideaTag(displayIdea) {
  return `idea-${sha256(ideaKey(displayIdea)).slice(0, 12)}`;
}

// A segment that redactSecrets' opaque-token rule masks in segmented mode: 24+
// letters or digits that mix both (addresses, keys, signatures). Identifiers
// joined by `- _ . /` (model names, result file names) are judged per segment.
const OPAQUE_RUN = /[A-Za-z0-9]{24,}/g;
const isOpaqueRun = (run) => /[A-Za-z]/.test(run) && /\d/.test(run);
// A git SHA in --ref: 7-40 lowercase hex characters.
const isGitSha = (run) => /^[0-9a-f]{7,40}$/.test(run);

function redactToken(token, options) {
  if (redactSecrets(token, options) === token) return token;
  const opaque = (run) => isOpaqueRun(run) && !(options.keepHex && isGitSha(run));
  // If a pattern (password=, api_key=, URL credentials, ...) still fires once
  // the opaque runs are set aside, the token may hold a guessable secret: no
  // fingerprint, because a hash of it could be dictionary-recovered from a
  // git-tracked ledger.
  const rest = token.replace(OPAQUE_RUN, (run) => (opaque(run) ? 'X' : run));
  if (redactSecrets(rest, options) !== rest) return '[redacted]';
  // A 24+ character opaque run has too much entropy to guess, so its short
  // fingerprint only tells two such values apart.
  return token.replace(OPAQUE_RUN, (run) => (opaque(run) ? `[redacted:${sha256(run).slice(0, 6)}]` : run));
}

// Redacted text that keeps distinct opaque tokens (two wallet addresses)
// distinguishable as `[redacted:<6 hex>]`; every other secret, including one
// that spans tokens (`password: value`), becomes plain `[redacted]`.
// `ref` keeps git SHAs readable.
export function redactForDisplay(text, { ref = false } = {}) {
  const options = { segmented: true, keepHex: ref };
  const marked = text
    .split(/(\s+)/)
    .map((part) => (part === '' || /^\s+$/.test(part) ? part : redactToken(part, options)))
    .join('');
  return redactSecrets(marked, options);
}

// The statement's own separators must not appear inside the text they delimit,
// or parseStatement could not read the statement back.
function neutralize(text) {
  return text.replace(/\[ref:/g, '[ref;').replace(/\(earlier:/g, '(earlier;').replace(/\(\+(\d+) older\)/g, '(+$1 older;)');
}

// Validates and normalises the CLI input. Throws an Error naming the problem.
// `identity` is the idea's tag (of the redacted idea).
export function checkAttemptInput({ thread, idea, verdict, result, ref, closes } = {}) {
  const cleanThread = oneLine(thread).toLowerCase();
  if (cleanThread === '') throw new Error('attempt requires --thread <name>, the line of work it belongs to (for example speed)');
  if (!THREAD_PATTERN.test(cleanThread)) throw new Error(`attempt thread "${cleanThread}" must be lowercase letters, digits and hyphens, up to 40 characters`);
  const cleanIdea = checkLength('idea', oneLine(idea), IDEA_MAX_CHARS);
  if (cleanIdea === '') throw new Error('attempt requires the idea tested, as the first argument');
  const cleanVerdict = oneLine(verdict).toLowerCase();
  if (!ATTEMPT_VERDICTS.includes(cleanVerdict)) throw new Error(`attempt requires --verdict ${ATTEMPT_VERDICTS.join('|')}`);
  const display = (text, options) => neutralize(redactForDisplay(text, options));
  const storedIdea = display(cleanIdea);
  return {
    thread: cleanThread,
    identity: ideaTag(storedIdea),
    ...(closes === undefined ? {} : { closes }),
    idea: storedIdea,
    verdict: cleanVerdict,
    result: display(checkLength('result', oneLine(result), RESULT_MAX_CHARS)),
    ref: display(checkLength('ref', oneLine(ref), REF_MAX_CHARS), { ref: true }),
  };
}

// `VERDICT: idea — result [ref: ref] (earlier: ...) (earlier: ...) (+N older)`.
export function statementOf({ idea, verdict, result = '', ref = '', earlier = [], older = 0 }) {
  let text = `${verdict.toUpperCase()}: ${idea}`;
  if (result) text += ` — ${neutralize(result)}`;
  if (ref) text += ` [ref: ${neutralize(ref)}]`;
  for (const entry of earlier) text += ` (earlier: ${entry})`;
  if (older > 0) text += ` (+${older} older)`;
  return text;
}

// The inverse of statementOf, given the idea (the subject holds it, and an
// idea may itself contain " — "): { result, ref, earlier, older }. Anything it cannot
// read comes back empty, so a hand-edited statement loses its extras, not the record.
export function parseStatement(statement, idea) {
  let body = String(statement ?? '');
  const tail = EARLIER_TAIL.exec(body);
  const earlier = [...tail[1].matchAll(EARLIER_ENTRY)].map((match) => match[1]);
  const older = Number(tail[3] ?? 0);
  body = body.slice(0, tail.index).replace(/^[A-Z]+: /, '');
  if (!body.startsWith(idea)) return { result: '', ref: '', earlier, older };
  body = body.slice(idea.length);
  let ref = '';
  const refAt = body.lastIndexOf(' [ref: ');
  if (refAt >= 0 && body.endsWith(']')) {
    ref = body.slice(refAt + ' [ref: '.length, -1);
    body = body.slice(0, refAt);
  }
  return { result: body.startsWith(' — ') ? body.slice(3) : '', ref, earlier, older };
}

// { thread, idea } of an attempt record, or null for any other record.
function parseSubject(record) {
  if (record.type !== 'experiment' || !(record.tags ?? []).includes('attempt')) return null;
  const match = SUBJECT_PATTERN.exec(String(record.subject ?? ''));
  return match ? { thread: match[1], idea: match[2] } : null;
}

function verdictOf(record) {
  return ATTEMPT_VERDICTS.find((verdict) => (record.tags ?? []).includes(verdict)) ?? 'inconclusive';
}

function summarize(record) {
  const parsed = parseSubject(record);
  return {
    id: record.id,
    thread: parsed.thread,
    idea: parsed.idea,
    verdict: verdictOf(record),
    text: record.statement,
    created_at: record.created_at,
    ...(record.origin_branch ? { origin_branch: record.origin_branch } : {}),
  };
}

// What a previous record contributes to its replacement.
function previousFields(record) {
  const { idea } = parseSubject(record);
  return { idea, verdict: verdictOf(record), date: String(record.created_at).slice(0, 10), ...parseStatement(record.statement, idea) };
}

function earlierEntry(previous) {
  const result = previous.result ? ` — ${clipLine(previous.result.replace(/\(/g, '[').replace(/\)/g, ']'), HISTORY_RESULT_CHARS)}` : '';
  return `${previous.verdict.toUpperCase()} ${previous.date}${result}`;
}

// The fields of the next statement. With the same verdict an omitted result
// or ref keeps the previous one. A changed verdict never inherits the
// previous result (it is the evidence for the old verdict; ref may carry), so
// a finding always has its own. Whenever the verdict or the result changes,
// the previous one is pushed into the history (newest first, three kept, the
// rest counted). Throws when a finding would have no result.
function nextFields(input, previous, idea) {
  const before = previous ? previousFields(previous) : null;
  const verdictChanged = before !== null && before.verdict !== input.verdict;
  const result = input.result || (verdictChanged ? '' : before?.result ?? '');
  const ref = input.ref || before?.ref || '';
  if (EVIDENCE_VERDICTS.has(input.verdict) && result === '') {
    throw new Error(`attempt ${input.verdict} requires --result <what was measured or observed>; without it the verdict is not evidence${verdictChanged ? ' (the previous result belongs to the previous verdict)' : ''}`);
  }
  let earlier = before?.earlier ?? [];
  let older = before?.older ?? 0;
  if (before && (verdictChanged || result !== before.result)) {
    const pushed = [earlierEntry(before), ...earlier];
    older += Math.max(0, pushed.length - HISTORY_ENTRIES);
    earlier = pushed.slice(0, HISTORY_ENTRIES);
  }
  return { idea, verdict: input.verdict, result, ref, earlier, older };
}

function buildRecord(input, fields, { now, sha, previous, provenance = {} }) {
  const at = isoSecond(now);
  const closes = input.closes && input.closes !== previous?.id ? [input.closes] : [];
  return {
    ...(provenance.origin_branch ? { origin_branch: provenance.origin_branch } : {}),
    ...(provenance.origin_worktree ? { origin_worktree: provenance.origin_worktree } : {}),
    schema_version: MEMORY_SCHEMA_VERSION,
    id: stableMemoryId('attempt', [input.thread, input.identity, input.verdict, at, previous?.id ?? '', ...closes]),
    type: 'experiment',
    scope: 'project',
    subject: `attempt ${input.thread}: ${input.idea}`,
    statement: statementOf(fields),
    status: 'accepted',
    valid_from: at,
    valid_until: null,
    supersedes: [...(previous ? [previous.id] : []), ...closes],
    superseded_by: [],
    evidence: [{ kind: 'conversation', ref: `cli: ${cliName()} attempt${sha ? ` @ ${sha}` : ''}`, observed_at: at }],
    // Written by an agent and never reviewed: medium, and the tag says so.
    confidence: 'medium',
    review: { state: 'reviewed', reviewed_by: 'auto', reviewed_at: at },
    tags: ['attempt', input.verdict, 'agent-recorded', input.identity],
    created_by: 'agent',
    created_at: at,
  };
}

// Records without an identity tag (written before it existed) match by the old key.
function sameIdea(record, thread, identity, legacyKey) {
  const parsed = parseSubject(record);
  if (parsed === null || !isCurrent(record) || parsed.thread !== thread) return false;
  const tag = (record.tags ?? []).find((item) => IDENTITY_TAG.test(item));
  return tag ? tag === identity : ideaKey(parsed.idea) === legacyKey;
}

function words(text) {
  return new Set(String(text).toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length >= 2));
}

function overlap(a, b) {
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  return shared;
}

function jaccard(a, b) {
  const shared = overlap(a, b);
  return shared === 0 ? 0 : shared / (a.size + b.size - shared);
}

// One pass over the ledger: the current record of this idea, and the write-time
// warnings. Warnings never block; they point at what an agent may have missed.
function scanLedger(records, input, legacyKey) {
  const ideaWords = words(input.idea);
  let current = null;
  const threads = new Set();
  const similar = [];
  const known = [];
  for (const record of records) {
    if (!isCurrent(record)) continue;
    const parsed = parseSubject(record);
    if (parsed) {
      threads.add(parsed.thread);
      // After a merge two records of one idea can both be current; the newest
      // by created_at (not line order) is the previous record.
      if (sameIdea(record, input.thread, input.identity, legacyKey)) {
        if (!current || String(record.created_at ?? '') >= String(current.created_at ?? '')) current = record;
      }
      // The explicit target will be superseded by this write.
      else if (record.id !== input.closes && ideaWords.size >= SIMILAR_MIN_WORDS) {
        const other = words(parsed.idea);
        if (other.size >= SIMILAR_MIN_WORDS && jaccard(ideaWords, other) >= SIMILARITY) similar.push(record);
      }
    } else if (KNOWN_TYPES.has(record.type) && !(record.tags ?? []).includes('attempt') && ideaWords.size >= KNOWN_MIN_WORDS) {
      // Subject only, both ways (Jaccard): a long statement shares a few words
      // with almost any idea, and a warning on every write is one agents ignore.
      if (jaccard(ideaWords, words(record.subject ?? '')) >= SIMILARITY) known.push(record);
    }
  }
  const warnings = [];
  for (const record of similar.slice(-WARNING_MAX).reverse()) {
    const { thread, idea } = parseSubject(record);
    const verdict = verdictOf(record);
    const hint = verdict === 'running' && thread === input.thread ? ` (use --closes ${record.id} to supersede it)` : '';
    warnings.push(`similar attempt ${record.id} (${thread}, ${verdict.toUpperCase()}): ${idea}${hint}`);
  }
  if (!threads.has(input.thread) && threads.size > 0) {
    warnings.push(`new thread ${input.thread}; existing threads: ${[...threads].sort().slice(0, THREAD_LIST_MAX).join(', ')}`);
  }
  for (const record of known.slice(-WARNING_MAX).reverse()) warnings.push(`memory already has ${record.id}: ${record.subject}`);
  return { current, warnings };
}

const CLOSES_ERROR = '--closes requires the id of a current running attempt in the same thread';

// Records one attempt. Returns { ok, changed, attempt, superseded, warnings }
// or { ok: false, diagnostics }. Re-recording the same text is a no-op.
// `evidenceDir` is where the work happened (a linked worktree): the commit
// cited in the evidence is that checkout's HEAD, not the memory root's.
export async function writeAttempt(root, rawInput, { now = new Date(), evidenceDir = null } = {}) {
  const input = checkAttemptInput(rawInput);
  if (input.closes !== undefined && !await ledgerExists(root)) throw new Error(CLOSES_ERROR);
  const legacyKey = ideaKey(input.idea);
  const gitDir = evidenceDir ?? root;
  const [sha, provenance] = await Promise.all([
    gitShortSha(gitDir),
    readGitProvenance(gitDir, root),
  ]);
  let warnings = [];
  let fields = null;
  const result = await writeLatestWins(root, {
    purpose: 'attempt write',
    journal: 'attempt',
    initialize: input.closes === undefined,
    findCurrent: (records) => {
      if (input.closes !== undefined) {
        // Check under the write lock because another write may have closed the target.
        const target = records.find((record) => record.id === input.closes);
        if (!target || !isCurrent(target) || !isLatestWinsRecord(target)
          || parseSubject(target)?.thread !== input.thread || verdictOf(target) !== 'running') {
          throw new Error(CLOSES_ERROR);
        }
      }
      const scan = scanLedger(records, input, legacyKey);
      warnings = scan.warnings;
      return scan.current;
    },
    // Only a new verdict, result or ref is a change; respelling the idea is not.
    isUnchanged: (current) => input.closes === undefined && statementOf(nextFields(input, current, parseSubject(current).idea)) === current.statement,
    build: (previous) => {
      fields = nextFields(input, previous, input.idea);
      return buildRecord(input, fields, { now, sha, previous, provenance });
    },
  });
  if (!result.ok) return result;
  if (!result.changed) return { ok: true, changed: false, attempt: summarize(result.current), superseded: null, warnings: [] };
  return { ok: true, changed: true, attempt: summarize(result.record), superseded: result.superseded ?? input.closes ?? null, ...(input.closes === undefined ? {} : { closed: input.closes }), warnings };
}

// Current attempts from parsed ledger records, newest first. `thread` limits
// to one thread; `sinceDays` keeps only threads whose latest attempt is that
// recent (relative to `now`).
export function selectAttempts(records, { thread = null, sinceDays = null, now = new Date() } = {}) {
  // Reversed first: records written in the same second then sort later-first.
  const current = records.filter((record) => isCurrent(record) && parseSubject(record) !== null).map(summarize).reverse();
  const latestByThread = new Map();
  for (const attempt of current) {
    const seen = latestByThread.get(attempt.thread);
    if (!seen || String(attempt.created_at) > seen) latestByThread.set(attempt.thread, String(attempt.created_at));
  }
  const cutoff = sinceDays === null ? null : isoSecond(new Date(now.getTime() - sinceDays * 86400000));
  return current
    .filter((attempt) => (thread === null || attempt.thread === thread) && (cutoff === null || latestByThread.get(attempt.thread) >= cutoff))
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
}

async function ledgerExists(root) {
  try {
    await stat(memoryPaths(root).events);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

// Reads through the validating loader: an invalid ledger (a bad merge) comes
// back as { ok: false, diagnostics }, never as a partial or empty list. No
// ledger yet is simply no attempts.
export async function listAttempts(root, options = {}) {
  if (!await ledgerExists(root)) return { ok: true, attempts: [] };
  const loaded = await loadValidatedLedger(root);
  if (!loaded.ok) return { ok: false, diagnostics: loaded.diagnostics };
  return { ok: true, attempts: selectAttempts(loaded.records, options) };
}

// ---------------------------------------------------------------------------
// Card

const KIND_ORDER = Object.freeze(['running', 'disproved', 'stale', 'confirmed', 'inconclusive']);
const KIND_HEADINGS = Object.freeze({
  running: 'Running:',
  disproved: 'Ruled out — re-test only if you can say what changed:',
  stale: 'Running, no recent update (may be abandoned):',
  confirmed: 'Confirmed:',
  inconclusive: 'Inconclusive:',
});

const dayOf = (attempt) => String(attempt.created_at).slice(0, 10);

// The idea keeps at most this share of a clipped line (and never under
// IDEA_MIN_CHARS), so the result's first numbers survive the clip.
const IDEA_SHARE = 0.45;
const IDEA_MIN_CHARS = 40;

function isAttemptBranchOnly(attempt, branchOnlyBranches) {
  if (!attempt?.origin_branch) return false;
  return Boolean(attempt.branchOnly || branchOnlyBranches?.has(attempt.origin_branch));
}

function attemptBranchTag(attempt, branchOnlyBranches) {
  return isAttemptBranchOnly(attempt, branchOnlyBranches) ? ` [branch: ${attempt.origin_branch}] (branch only)` : '';
}

export async function resolveBranchOnlyBranches(checkoutRoot, attempts) {
  if (!checkoutRoot || !Array.isArray(attempts) || attempts.length === 0) return new Set();
  const branches = new Set();
  for (const attempt of attempts) if (attempt.origin_branch) branches.add(attempt.origin_branch);
  if (branches.size === 0) return new Set();
  const branchMergeCache = createBranchMergeCache(checkoutRoot);
  const result = new Set();
  for (const branch of branches) {
    if ((await branchMergeCache(branch)).branchOnly) result.add(branch);
  }
  return result;
}

function attemptLine(attempt, kind, width, branchOnlyBranches = null) {
  const head = `- ${dayOf(attempt)} `;
  const tag = attemptBranchTag(attempt, branchOnlyBranches);
  if (kind === 'stale') {
    return `${clipLine(`${head}${attempt.idea} — running? no update since ${String(attempt.created_at).slice(0, 16)}Z`, width)}${tag}`;
  }
  // The verdict is the group heading, so the line drops the statement's prefix.
  const body = attempt.text.replace(/^[A-Z]+: /, '');
  const whole = `${head}${body}`;
  const split = `${attempt.idea} — `;
  if (whole.length <= width || !body.startsWith(split)) return `${clipLine(whole, width)}${tag}`;
  const idea = clipLine(attempt.idea, Math.max(IDEA_MIN_CHARS, Math.floor(width * IDEA_SHARE)));
  const lead = `${head}${idea} — `;
  return `${clipLine(`${lead}${body.slice(split.length)}`, width)}${tag}`;
}

// Display kind of each attempt (running splits into fresh and stale) and the
// trim priority: fresh running (first five) > ruled out > stale running >
// confirmed > inconclusive > the fresh running beyond five. Newest first inside a rank.
function classify(attempts, now) {
  const staleBefore = isoSecond(new Date(now.getTime() - RUNNING_STALE_HOURS * 3600000));
  const sorted = [...attempts].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  const kinds = new Map();
  const rank = new Map();
  let fresh = 0;
  for (const attempt of sorted) {
    const kind = attempt.verdict === 'running' && String(attempt.created_at) < staleBefore ? 'stale' : attempt.verdict;
    kinds.set(attempt, kind);
    if (kind === 'running') {
      fresh += 1;
      rank.set(attempt, fresh <= FRESH_RUNNING_MAX ? 0 : KIND_ORDER.length);
    } else {
      rank.set(attempt, KIND_ORDER.indexOf(kind));
    }
  }
  return { kinds, priority: sorted.sort((a, b) => rank.get(a) - rank.get(b)) };
}

function threadBlock(thread, attempts, shown, kinds, cli, width, branchOnlyBranches = null) {
  const lines = [`Thread \`${thread}\` (${attempts.length} attempt${attempts.length === 1 ? '' : 's'}):`];
  for (const kind of KIND_ORDER) {
    const visible = attempts.filter((attempt) => kinds.get(attempt) === kind && shown.has(attempt));
    if (visible.length > 0) lines.push(KIND_HEADINGS[kind], ...visible.map((attempt) => attemptLine(attempt, kind, width, branchOnlyBranches)));
  }
  const hidden = attempts.filter((attempt) => !shown.has(attempt)).length;
  if (hidden > 0) lines.push(`+${hidden} older not shown — run \`${cli} attempt --thread ${thread}\` before re-testing any idea`);
  return lines;
}

// Per thread: its newest attempt time and its ruled-out and confirmed counts.
function threadStats(attempts) {
  const stats = new Map();
  for (const attempt of attempts) {
    const entry = stats.get(attempt.thread) ?? { last: '', ruledOut: 0, confirmed: 0 };
    if (String(attempt.created_at) > entry.last) entry.last = String(attempt.created_at);
    if (attempt.verdict === 'disproved') entry.ruledOut += 1;
    if (attempt.verdict === 'confirmed') entry.confirmed += 1;
    stats.set(attempt.thread, entry);
  }
  return stats;
}

// One line for a thread the card does not list in full: idle past the window,
// or too many threads for the card's size.
function summaryLine(thread, entry, cli, idle) {
  return `${idle ? 'Idle thread' : 'Thread'} ${thread} (last ${entry.last.slice(0, 10)}): ${entry.ruledOut} ruled out, ${entry.confirmed} confirmed — ${cli} attempt --thread ${thread}`;
}

// The attempts card: recent threads grouped by verdict, rebuilt from the
// records. Pure and deterministic, and never over `maxChars`, however many
// threads there are. Over the size it first narrows each line (LINE_WIDTHS),
// then drops attempts from the bottom of the
// priority order (see classify); a thread left with no attempt shown becomes
// a one-line summary, least recent last. At most SUMMARY_LINES_MAX summary
// lines show; the rest are counted. With `idleDays`, threads whose newest
// attempt is older are summaries too. Returns '' when there are no attempts.
export function buildAttemptsCard(attempts, { cli = cliName(), maxChars = ATTEMPT_CARD_CHARS, header = true, now = new Date(), idleDays = null, branchOnlyBranches = null } = {}) {
  if (attempts.length === 0) return '';
  const stats = threadStats(attempts);
  const cutoff = idleDays === null ? null : isoSecond(new Date(now.getTime() - idleDays * 86400000));
  const newestFirst = (a, b) => stats.get(b).last.localeCompare(stats.get(a).last);
  const idleThreads = [...stats.keys()].filter((thread) => cutoff !== null && stats.get(thread).last < cutoff).sort(newestFirst);
  const idleSet = new Set(idleThreads);
  const activeThreads = [...stats.keys()].filter((thread) => !idleSet.has(thread)).sort(newestFirst);
  const active = attempts.filter((attempt) => !idleSet.has(attempt.thread));
  const { kinds, priority } = classify(active, now);
  const byThread = new Map(activeThreads.map((thread) => [thread, active.filter((attempt) => attempt.thread === thread)]));
  const render = (count, width) => {
    const shown = new Set(priority.slice(0, count));
    const out = [];
    if (header) out.push('Attempts recorded by agents (unreviewed; rebuilt from memory records after every compaction, not from a summary):');
    const summaries = [];
    for (const thread of activeThreads) {
      const own = byThread.get(thread);
      if (own.some((attempt) => shown.has(attempt))) out.push(...threadBlock(thread, own, shown, kinds, cli, width, branchOnlyBranches));
      else summaries.push(summaryLine(thread, stats.get(thread), cli, false));
    }
    for (const thread of idleThreads) summaries.push(summaryLine(thread, stats.get(thread), cli, true));
    out.push(...summaries.slice(0, SUMMARY_LINES_MAX));
    if (summaries.length > SUMMARY_LINES_MAX) out.push(`+${summaries.length - SUMMARY_LINES_MAX} more threads: ${cli} attempt --all`);
    out.push(`Record each test the same turn: \`${cli} attempt "<idea>" --thread <name> --verdict ${ATTEMPT_VERDICTS.join('|')} --result "<numbers>"\`. ${BEFORE_MANUAL_COMPACT}`);
    return `${out.join('\n')}\n`;
  };
  // Shrink the lines before dropping any attempt: the widest width at which all fit.
  for (const width of LINE_WIDTHS) {
    const card = render(priority.length, width);
    if (card.length <= maxChars) return card;
  }
  // Even the narrowest lines overflow: keep that width and drop from the
  // bottom of the priority order. The largest count that fits (size grows with the count).
  const narrowest = LINE_WIDTHS[LINE_WIDTHS.length - 1];
  let low = 0;
  let high = priority.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (render(middle, narrowest).length <= maxChars) low = middle;
    else high = middle - 1;
  }
  return render(low, narrowest);
}

// One line that teaches the command when no thread is active, so agents
// start recording before the first attempt exists. It sits outside the
// session card's cap, so it never displaces a trap or decision there.
export function attemptsHint(cli = cliName()) {
  return `${recordLine(cli)}\n`;
}

// The shared instruction: record a test result the turn it happens.
function recordLine(cli) {
  return `Record each test result the same turn: \`${cli} attempt "<idea>" --thread <name> --verdict ${ATTEMPT_VERDICTS.join('|')} --result "<numbers>"\`. ${BEFORE_MANUAL_COMPACT}`;
}

// The pre-compact hook saves what the transcript shows, but a manual /compact
// is the agent's own choice, so it can save first and let the summary's
// "Not yet in memory" list honestly say none.
const BEFORE_MANUAL_COMPACT = 'Before a manual /compact, record anything not yet saved.';
export const SESSION_ATTEMPTS_FOOTER = 'Record each test result before moving on or compacting.';

// `records` are the parsed ledger records of a caller that already loaded the
// validated ledger (the hooks load it once); otherwise it is loaded here.
async function readAttemptsOrThrow(root, options, records = null) {
  if (records) return selectAttempts(records, options);
  const listed = await listAttempts(root, options);
  if (!listed.ok) throw new Error(`attempts unreadable: ${listed.diagnostics.map((item) => item.code).join(', ')}`);
  return listed.attempts;
}

// ---------------------------------------------------------------------------
// Compact cards (session start and subagents)
//
// A fixed budget instead of "everything that fits": threads that match the
// caller's `focus` (the prompt, task or branch) list their items; every other
// thread is one count line. Running items come first, each line keeps its
// verdict and the result's leading numbers (the idea text is shortened before
// the result), and every cut is at a word boundary.

export const SESSION_ATTEMPT_BUDGET = 1500;
export const SUBAGENT_ATTEMPT_BUDGET = 600;
// Item lines are tried at these (idea, result) widths, widest first.
const ITEM_WIDTHS = Object.freeze([[50, 140], [40, 100], [32, 70], [26, 50]]);
// An expanded thread lists at most this many items; the rest are counted.
const ITEMS_PER_THREAD = 2;
const OTHER_THREADS_MAX = 6;
const SUBAGENT_OTHER_THREADS_MAX = 3;
const FOCUS_STOPWORDS = new Set(['the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', 'work', 'working', 'task', 'branch', 'claude', 'main', 'fix', 'feat']);
// Result text that says the idea was never actually run.
const UNTESTED_RESULT = /\b(?:not (?:yet )?(?:run|started|tested|tried)|untested|never (?:run|tested|tried)|no data)\b/i;

function focusWords(focus) {
  return [...new Set(String(focus ?? '').toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length >= 4 && !FOCUS_STOPWORDS.has(word)))];
}

// Does the focus string point at this thread: its name appears in the focus,
// or a focus word is a word of the thread name or of one of its ideas.
function threadMatchesFocus(thread, items, focus, words) {
  const text = String(focus ?? '').toLowerCase();
  if (text.includes(thread)) return true;
  if (words.length === 0) return false;
  const vocabulary = new Set(thread.split('-'));
  for (const item of items) for (const word of item.idea.toLowerCase().split(/[^a-z0-9]+/)) vocabulary.add(word);
  return words.some((word) => vocabulary.has(word));
}

function runningIsStale(attempt, now) {
  const staleBefore = isoSecond(new Date(now.getTime() - RUNNING_STALE_HOURS * 3600000));
  return String(attempt.created_at) < staleBefore;
}

// The label an item shows. Running and untested ideas never read "ruled out".
function itemLabel(attempt, now) {
  if (attempt.verdict === 'running') return runningIsStale(attempt, now) ? 'running? stale' : 'running';
  const result = parseStatement(attempt.text, attempt.idea).result;
  if (attempt.verdict !== 'confirmed' && UNTESTED_RESULT.test(result)) return 'untested';
  return attempt.verdict === 'disproved' ? 'ruled out' : attempt.verdict;
}

const ITEM_RANK = Object.freeze({ running: 0, 'running? stale': 2, 'ruled out': 1, untested: 4, confirmed: 3, inconclusive: 5 });

function itemLine(attempt, label, [ideaChars, resultChars], branchOnlyBranches = null) {
  const idea = truncateText(attempt.idea.replace(/^\d{4}-\d{2}-\d{2}\s+/, ''), ideaChars);
  const result = truncateText(parseStatement(attempt.text, attempt.idea).result, resultChars, { keepTail: false });
  return `- [${label}] ${localDay(attempt.created_at)} ${idea}${result ? ` — ${result}` : ''}${attemptBranchTag(attempt, branchOnlyBranches)}`;
}

function countLine(thread, items, now) {
  const counts = new Map();
  for (const item of items) {
    const kind = item.verdict === 'running' && runningIsStale(item, now) ? 'stale' : item.verdict;
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const parts = [['confirmed', 'confirmed'], ['disproved', 'ruled out'], ['running', 'running'], ['stale', 'stale'], ['inconclusive', 'inconclusive']]
    .map(([verdict, name]) => [counts.get(verdict) ?? 0, name])
    .filter(([count]) => count > 0)
    .map(([count, name]) => `${count} ${name}`);
  return `${thread} (${items.length}: ${parts.join(', ')})`;
}

// Items worth a full line, best first: fresh running (any thread), then the
// items of the focused threads by label rank, newest first inside a rank.
function listedItems(attempts, focused, now, itemVerdicts) {
  const labelled = attempts.filter((attempt) => itemVerdicts.has(attempt.verdict)).map((attempt) => ({ attempt, label: itemLabel(attempt, now) }));
  const eligible = labelled.filter(({ attempt, label }) => label === 'running' || focused.has(attempt.thread));
  const newestFirst = (a, b) => String(b.attempt.created_at).localeCompare(String(a.attempt.created_at));
  eligible.sort((a, b) => ITEM_RANK[a.label] - ITEM_RANK[b.label] || newestFirst(a, b));
  const perThread = new Map();
  return eligible.filter(({ attempt }) => {
    const taken = perThread.get(attempt.thread) ?? 0;
    perThread.set(attempt.thread, taken + 1);
    return taken < ITEMS_PER_THREAD;
  });
}

function renderCompactCard({ byThread, order, shown, widths, header, footer, cli, otherMax, now, branchOnlyBranches = null }) {
  const out = header ? [header] : [];
  const summaries = [];
  for (const thread of order) {
    const items = byThread.get(thread);
    const mine = shown.filter(({ attempt }) => attempt.thread === thread);
    if (mine.length === 0) {
      summaries.push(countLine(thread, items, now));
      continue;
    }
    out.push(`${countLine(thread, items, now)}:`, ...mine.map(({ attempt, label }) => itemLine(attempt, label, widths, branchOnlyBranches)));
    const hidden = items.length - mine.length;
    if (hidden > 0) out.push(`+${hidden} more: \`${cli} attempt --thread ${thread}\``);
  }
  out.push(...summaries.slice(0, otherMax));
  if (summaries.length > otherMax) out.push(`+${summaries.length - otherMax} more threads: \`${cli} attempt --all\``);
  out.push(footer);
  return `${out.join('\n')}\n`;
}

// The attempts card from parsed ledger records (or already selected attempts
// with `selected`). Pure and deterministic, never over `budget`. Returns ''
// when no attempt is listable. `focus` is free text (prompt, task, branch);
// with no match the newest active thread is the focused one.
export function compactAttemptsCard(attempts, { cli = cliName(), focus = '', budget = SESSION_ATTEMPT_BUDGET, now = new Date(), idleDays = ATTEMPT_CARD_DAYS, header = true, footer = null, itemVerdicts = ATTEMPT_VERDICTS, otherMax = OTHER_THREADS_MAX, branchOnlyBranches = null } = {}) {
  if (attempts.length === 0) return '';
  const byThread = new Map();
  for (const attempt of attempts) byThread.set(attempt.thread, [...(byThread.get(attempt.thread) ?? []), attempt]);
  const stats = threadStats(attempts);
  const cutoff = isoSecond(new Date(now.getTime() - idleDays * 86400000));
  const order = [...byThread.keys()].sort((a, b) => stats.get(b).last.localeCompare(stats.get(a).last));
  const words = focusWords(focus);
  const focused = new Set(order.filter((thread) => threadMatchesFocus(thread, byThread.get(thread), focus, words)));
  const newestActive = order.find((thread) => stats.get(thread).last >= cutoff);
  if (focused.size === 0 && newestActive) focused.add(newestActive);
  const listed = listedItems(attempts, focused, now, new Set(itemVerdicts));
  if (listed.length === 0 && attempts.every((attempt) => !itemVerdicts.includes(attempt.verdict))) return '';
  const shownHeader = header ? 'Attempts (agent-recorded, unreviewed; rebuilt from memory records, not from a summary):' : null;
  const tail = footer ?? `Record each test the same turn: \`${cli} attempt "<idea>" --thread <name> --verdict ${ATTEMPT_VERDICTS.join('|')} --result "<numbers>"\`. ${BEFORE_MANUAL_COMPACT}`;
  const build = (count, widths) => renderCompactCard({ byThread, order, shown: listed.slice(0, count), widths, header: shownHeader, footer: tail, cli, otherMax, now, branchOnlyBranches });
  // Narrow the lines before dropping any; then drop from the bottom.
  for (const widths of ITEM_WIDTHS) {
    const card = build(listed.length, widths);
    if (card.length <= budget) return card;
  }
  const narrowest = ITEM_WIDTHS.at(-1);
  let low = 0;
  let high = listed.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (build(middle, narrowest).length <= budget) low = middle;
    else high = middle - 1;
  }
  const card = build(low, narrowest);
  // Counts alone can still overflow a tiny budget: keep whole lines from the top.
  if (card.length <= budget) return card;
  const lines = card.trimEnd().split('\n');
  while (lines.length > 1 && `${lines.join('\n')}\n`.length > budget) lines.splice(lines.length - 2, 1);
  return `${lines.join('\n')}\n`;
}

// `attemptsCard(records, { focus, budget })`: the compact card from the
// parsed ledger records of a caller that already loaded them.
export function attemptsCard(records, { focus = '', budget = SESSION_ATTEMPT_BUDGET, cli = cliName(), now = new Date() } = {}) {
  return compactAttemptsCard(selectAttempts(records, { now }), { focus, budget, cli, now });
}

// The text for the session-start hook: the compact card (see
// compactAttemptsCard), or the one-line hint when there are no attempts.
// `focus` is the prompt, task or branch text; `budget` caps the card, and
// `maxChars` (the caller's remaining hook room) caps it further. Throws when
// the ledger is invalid.
export async function sessionAttemptsCard(root, { cli = cliName(), now = new Date(), records = null, focus = '', budget = SESSION_ATTEMPT_BUDGET, maxChars = ATTEMPT_CARD_CHARS, checkoutRoot = null, branchOnlyBranches = null } = {}) {
  const attempts = await readAttemptsOrThrow(root, { now }, records);
  if (attempts.length === 0) return attemptsHint(cli);
  const resolvedBranchOnly = branchOnlyBranches ?? await resolveBranchOnlyBranches(checkoutRoot ?? root, attempts);
  return compactAttemptsCard(attempts, { cli, focus, now, budget: Math.min(budget, maxChars), branchOnlyBranches: resolvedBranchOnly, footer: SESSION_ATTEMPTS_FOOTER });
}

// A short card for subagents, which never see the session card: running and
// ruled-out items of the focused thread, a count line per other thread, and
// the command. '' when nothing is running or ruled out; at most `budget`
// characters otherwise.
export async function subagentAttemptsCard(root, { cli = cliName(), now = new Date(), records = null, focus = '', budget = SUBAGENT_ATTEMPT_BUDGET, checkoutRoot = null, branchOnlyBranches = null } = {}) {
  const attempts = await readAttemptsOrThrow(root, { sinceDays: ATTEMPT_CARD_DAYS, now }, records);
  const resolvedBranchOnly = branchOnlyBranches ?? await resolveBranchOnlyBranches(checkoutRoot ?? root, attempts);
  return compactAttemptsCard(attempts, {
    cli, focus, now, budget, header: false, itemVerdicts: ['running', 'disproved'], otherMax: SUBAGENT_OTHER_THREADS_MAX, branchOnlyBranches: resolvedBranchOnly,
    footer: `Agent-recorded, unreviewed. All attempts: \`${cli} attempt\`.`,
  });
}
