// Verified auto-capture for sessions that did material work (owner Decision #8).
//
// INVARIANT: a trivial read-only or Q&A turn costs nothing. The post-tool-use
// hook writes no state for read-only tools, Stop with the flag unset takes none
// of the code here, and nothing here ever calls a model. Everything below runs
// only when `material_work_unrecorded` is set in the session's hook state.
//
// Flow: postToolUse -> trackToolEvent sets/clears the flag. Stop, session-end
// and pre-compact -> captureSessionVerified derives records from same-session
// ground truth (a failure that later passed after edits, commits made since the
// session's base HEAD, new scripts) and records them through
// recordMemoryCandidate: verified file/commit evidence is accepted directly
// (accepted_by 'agent-direct', tag 'session-verified'); evidence that cannot be
// verified falls back to a review-queue candidate. No new enum values.
import { createHash } from 'node:crypto';
import { execFile as execFileCallback } from 'node:child_process';
import { access } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { recordMemoryCandidate } from './operations.mjs';
import { boundAgents, readHookStateSafe, updateHookSessionSafe } from './hook-state.mjs';
import { GIT_MATERIAL, RECORD_COMMAND, RECORD_TOOLS, oneLine } from './transcript.mjs';
import { SAFE_GIT_FLAGS, safeGitEnv } from './git-provenance.mjs';

const execFile = promisify(execFileCallback);

export const SESSION_VERIFIED_TAG = 'session-verified';
const AUTO_TAG = 'auto-capture';
const MAX_REASONS = 8;
const MAX_COMMITS = 10;

const EDIT_TOOLS = new Set([
  'write', 'edit', 'multiedit', 'notebookedit', 'apply_patch', 'applypatch', 'edit_file', 'write_file',
  'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'strreplace', 'delete',
]);

export function nudgeEnabled(env = process.env) {
  return env.MNEMA_CAPTURE_NUDGE !== '0';
}

function commandOf(toolInput) {
  const value = toolInput?.command ?? toolInput?.cmd;
  if (Array.isArray(value)) return value.join(' ');
  return typeof value === 'string' ? value : '';
}

function succeeded(event) {
  const response = event.toolResponse;
  if (event.exitCode !== null && event.exitCode !== 0) return false;
  if (response && typeof response === 'object' && (response.is_error === true || response.isError === true || response.error)) return false;
  return true;
}

// Classifies one normalized tool event: { material: reason } | { clear: true } | null.
export function classifyToolEvent(event) {
  const name = String(event?.toolName ?? '').toLowerCase();
  if (RECORD_TOOLS.has(name)) return { clear: true };
  if (EDIT_TOOLS.has(name)) return { material: `edit:${name}` };
  const command = commandOf(event?.toolInput);
  if (command === '') return null;
  if (RECORD_COMMAND.test(command)) return succeeded(event) ? { clear: true } : null;
  const git = GIT_MATERIAL.exec(command);
  return git && succeeded(event) ? { material: `git:${git[1]}` } : null;
}

async function gitOut(cwd, args) {
  const { stdout } = await execFile('git', [...SAFE_GIT_FLAGS, '-c', 'core.quotePath=false', ...args], { env: safeGitEnv(), cwd, maxBuffer: 8 * 1024 * 1024 });
  return stdout.trim();
}

// Where the session's commit range starts. An edit tool fires before any
// commit, so HEAD is the base. A commit, cherry-pick or revert made one new
// commit, so its parent is the base. pull, merge and rebase bring in commits
// this session did not write: git leaves the pre-operation head in ORIG_HEAD,
// which is the base; without it no base is recorded and commit capture is
// skipped rather than claiming someone else's commits. Null when git cannot
// say (no repo, root commit, no ORIG_HEAD).
const ORIG_HEAD_OPS = new Set(['git:pull', 'git:merge', 'git:rebase']);
async function baseHeadFor(gitDir, reason) {
  const ref = !reason.startsWith('git:') ? 'HEAD' : ORIG_HEAD_OPS.has(reason) ? 'ORIG_HEAD' : 'HEAD~1';
  try {
    return await gitOut(gitDir, ['rev-parse', '--verify', '--quiet', ref]);
  } catch {
    // No git, a root commit or no ORIG_HEAD: commit capture is skipped without a base.
    return null;
  }
}

// Returns the entry with `agents[agent]` patched (most recent last, bounded), or
// null when the patch changes nothing. The caller owns the entry's other fields.
function withAgentFlag(entry, agent, patch) {
  const agents = { ...(entry?.agents ?? {}) };
  const before = agents[agent] ?? null;
  if (before && Object.keys(patch).every((name) => before[name] === patch[name])) return null;
  delete agents[agent];
  agents[agent] = { ...(before ?? {}), ...patch };
  return { ...(entry ?? {}), agents: boundAgents(agents, agent) };
}

// Records post-tool-use signals in hook state. Read-only tools return before
// any state write (no lock churn). Returns a log note or null. A tool call made
// inside a subagent (`event.agentId`) also sets or clears that agent's own flag,
// which `subagent-stop` reads; the session flag behaves as before.
export async function trackToolEvent(root, key, event, { evidenceDir = root, now = new Date(), resolveBase = true } = {}) {
  if (!key) return null;
  const signal = classifyToolEvent(event);
  if (!signal) return null;
  const agent = typeof event?.agentId === 'string' && event.agentId !== '' ? event.agentId : null;
  if (signal.clear) {
    const saved = await updateHookSessionSafe(root, key, (entry) => {
      const cleared = entry?.material_work_unrecorded
        ? { ...entry, material_work_unrecorded: false, recorded_at: now.toISOString() }
        : null;
      if (!agent || entry?.agents?.[agent]?.material_work_unrecorded !== true) return cleared;
      return withAgentFlag(cleared ?? entry, agent, { material_work_unrecorded: false });
    }, { now });
    return saved === false ? 'material-work flag not cleared: hook state busy' : null;
  }
  // The base is resolved once per session: later material events skip the git call.
  const existing = (await readHookStateSafe(root)).sessions?.[key];
  // Untrusted callers (resolveBase false) run no git: no base, so no commit capture.
  const base = !resolveBase || typeof existing?.session_base_head === 'string' ? null : await baseHeadFor(evidenceDir, signal.material);
  const saved = await updateHookSessionSafe(root, key, (entry) => {
    const current = entry ?? {};
    const reasons = Array.isArray(current.material_reasons) ? current.material_reasons : [];
    const already = current.material_work_unrecorded === true && reasons.includes(signal.material);
    const hasBase = typeof current.session_base_head === 'string';
    const agentFlagged = !agent || current.agents?.[agent]?.material_work_unrecorded === true;
    if (already && agentFlagged && (hasBase || !base)) return null;
    const next = {
      ...current,
      ...(entry ? {} : { captured_at: now.toISOString(), event: 'post-tool-use' }),
      material_work_unrecorded: true,
      material_reasons: [...new Set([...reasons, signal.material])].slice(0, MAX_REASONS),
      ...(!hasBase && base ? { session_base_head: base } : {}),
    };
    return agent ? withAgentFlag(next, agent, { material_work_unrecorded: true }) ?? next : next;
  }, { now });
  return saved === false ? 'material-work flag not set: hook state busy' : null;
}

// The subagent-stop nudge: true once when this agent did material work that is
// not recorded. It clears the flag first, so it can never fire twice (a busy
// hook state means no nudge). No transcript read, no git, no AI.
export async function takeAgentNudge(root, key, agent, { now = new Date() } = {}) {
  if (!key || !agent) return false;
  let taken = false;
  const saved = await updateHookSessionSafe(root, key, (entry) => {
    if (entry?.agents?.[agent]?.material_work_unrecorded !== true) return null;
    taken = true;
    return withAgentFlag(entry, agent, { material_work_unrecorded: false });
  }, { now });
  return saved !== false && taken;
}

// Transcript-detected unrecorded work in a subagent: marks the agent as
// nudged and returns true only when this call set the mark. A state that
// cannot be saved returns false, so nothing is sent and nothing can loop.
export async function takeAgentTranscriptNudge(root, key, agent, { now = new Date() } = {}) {
  if (!key || !agent) return false;
  let taken = false;
  const saved = await updateHookSessionSafe(root, key, (entry) => {
    const next = withAgentFlag(entry, agent, { transcript_nudged: true });
    taken = next !== null;
    return next;
  }, { now });
  return saved !== false && taken;
}

async function fileExists(gitDir, path) {
  try {
    await access(isAbsolute(path) ? path : join(gitDir, path));
    return true;
  } catch {
    // Missing or unreadable: not verifiable evidence.
    return false;
  }
}

async function sessionCommits(gitDir, base) {
  if (!base) return null;
  try {
    const raw = await gitOut(gitDir, ['log', `--max-count=${MAX_COMMITS}`, '--name-only', '--format=%x01%H%x09%h%x09%s', `${base}..HEAD`]);
    const commits = raw.split('\x01').filter(Boolean).map((chunk) => {
      const [head, ...files] = chunk.split('\n').filter((line) => line !== '');
      const [sha, short, ...subject] = head.split('\t');
      return { sha, short, subject: subject.join('\t'), files };
    });
    // Memory-only commits (auto-recorded state) are not session work.
    const real = commits.filter((commit) => commit.files.some((file) => !/^\.(?:mnema|aw)\//.test(file)));
    const branch = await gitOut(gitDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
    return { commits: real, branch };
  } catch (error) {
    return { commits: [], branch: '', error: error.message };
  }
}

// Builds the deterministic record inputs for a session. Pure given its inputs
// except for the git and file lookups; `existing` is injectable for tests.
export async function buildCaptureInputs({ parsed, state, gitDir }) {
  const inputs = [];
  const clip = (text, limit) => oneLine(text, limit);

  for (const fix of parsed?.resolved ?? []) {
    const present = [];
    for (const file of fix.files) if (await fileExists(gitDir, file)) present.push(file);
    const files = fix.files.map((file) => relative(gitDir, isAbsolute(file) ? file : join(gitDir, file)) || file);
    const evidence = [
      ...present.map((file) => ({ kind: 'file', ref: file })),
      { kind: 'command', ref: clip(fix.command, 300) },
    ];
    // A fix whose files are all gone has nothing verifiable: it still goes in
    // as a candidate (the command evidence is session-sourced).
    inputs.push({
      type: 'result',
      subject: `fix: ${clip(fix.command, 80)}`,
      statement: `${clip(fix.command, 200)} failed (${clip(fix.error || 'non-zero exit', 160)}) and passed after changes to ${files.join(', ')}.`,
      evidence,
      tags: [SESSION_VERIFIED_TAG, AUTO_TAG],
      // Command evidence alone never gates acceptance, so a fix with no
      // surviving file is queued for review instead of accepted.
      queueOnly: present.length === 0,
    });
  }

  const log = await sessionCommits(gitDir, state?.session_base_head);
  if (log && log.commits.length > 0) {
    const lines = log.commits.map((commit) => `${commit.short} ${commit.subject}`);
    inputs.push({
      type: 'result',
      subject: clip(`session commits: ${log.branch} @${log.commits[0].short}`, 200),
      statement: clip(lines.join('; '), 600),
      evidence: log.commits.map((commit) => ({ kind: 'commit', ref: commit.sha })),
      tags: [SESSION_VERIFIED_TAG, AUTO_TAG],
    });
  }

  for (const script of parsed?.scripts ?? []) {
    if (!(await fileExists(gitDir, script))) continue;
    inputs.push({
      type: 'script',
      subject: `new script: ${script}`,
      statement: `New script added during an agent session: ${script}`,
      evidence: [{ kind: 'file', ref: script }],
      tags: [SESSION_VERIFIED_TAG, AUTO_TAG],
    });
  }
  return { inputs, note: log?.error ? `commit range unreadable: ${log.error}` : null };
}

// Records the deterministic captures. Returns { accepted, candidates, failed,
// notes }. Verification failure retries the same input as a candidate.
export async function captureSessionVerified(root, { parsed, state, now = new Date(), evidenceDir = root, acceptDirect = true } = {}) {
  const gitDir = evidenceDir ?? root;
  const { inputs, note } = await buildCaptureInputs({ parsed, state, gitDir });
  const out = { accepted: 0, candidates: 0, failed: 0, notes: note ? [note] : [], sig: null };
  // Repeated Stops over the same ground truth record nothing twice.
  out.sig = createHash('sha256').update(JSON.stringify(inputs)).digest('hex').slice(0, 16);
  if (inputs.length === 0 || state?.capture_sig === out.sig) return { ...out, skipped: true };
  for (const { queueOnly, ...input } of inputs) {
    let result = queueOnly || !acceptDirect ? { ok: false } : await recordMemoryCandidate(root, input, { createdBy: 'agent', now, evidenceDir: gitDir });
    if (result.ok) {
      out.accepted += 1;
      continue;
    }
    result = await recordMemoryCandidate(root, input, { createdBy: 'agent', now, evidenceDir: gitDir, candidate: true });
    if (result.ok) out.candidates += 1;
    else {
      out.failed += 1;
      out.notes.push(`record failed: ${result.diagnostics?.[0]?.code ?? 'unknown'}`);
    }
  }
  return out;
}

// A subagent's last message is what its parent receives, so the turn this reminder adds must end with the report again.
export function subagentNudgeReason(cli) {
  return `${nudgeReason(cli)} Then end with your full final report again: only your last message reaches the agent that started you.`;
}

export function nudgeReason(cli) {
  return `Material work in this session is not in project memory. Record verified decisions, traps and results with \`${cli} record ... --evidence file:<path>\` (verified evidence is accepted directly) or \`${cli} close-session\`, or say there is nothing durable.`.slice(0, 300);
}
