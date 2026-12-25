// Verified auto-capture for sessions that did material work (owner Decision #8).
//
// INVARIANT: a trivial read-only or Q&A turn costs nothing. The post-tool-use
// hook writes no state for read-only tools, Stop with the flag unset takes none
// of the code here, and nothing here ever calls a model. Everything below runs
// only when `material_work_unrecorded` is set in the session's hook state.
//
// Flow: postToolUse -> trackToolEvent sets/clears the flag. Stop, session-end
// and pre-compact -> captureSessionVerified derives records from same-session
// ground truth (a failure that later passed after edits, new scripts) and
// records them through recordMemoryCandidate: verified file evidence is accepted directly
// (accepted_by 'agent-direct', tag 'session-verified'); evidence that cannot be
// verified falls back to a review-queue candidate. No new enum values.
import { createHash } from 'node:crypto';
import { access } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { recordMemoryCandidate } from './operations.mjs';
import { boundAgents, updateHookSessionSafe } from './hook-state.mjs';
import { WRITE_LIMITS } from './write-layer.mjs';
import { COMMIT_REASON, GIT_MATERIAL, RECORD_TOOLS, isRecordCommand, isScratchPath, oneLine } from './transcript.mjs';

export const SESSION_VERIFIED_TAG = 'session-verified';
const AUTO_TAG = 'auto-capture';
const MAX_REASONS = 8;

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

// Every path of an edit call lies in a scratch folder outside the project.
function editsOnlyScratch(input, root) {
  const paths = [input?.file_path, input?.filePath, input?.path, input?.notebook_path, input?.target_file, input?.TargetFile]
    .filter((path) => typeof path === 'string');
  return paths.length > 0 && paths.every((path) => isScratchPath(path, root));
}

// Classifies one normalized tool event: { material: reason } | { clear: true } | null.
export function classifyToolEvent(event, root = null) {
  const name = String(event?.toolName ?? '').toLowerCase();
  if (RECORD_TOOLS.has(name)) return { clear: true };
  if (EDIT_TOOLS.has(name)) return editsOnlyScratch(event?.toolInput, root) ? null : { material: `edit:${name}` };
  const command = commandOf(event?.toolInput);
  if (command === '') return null;
  if (isRecordCommand(command)) return succeeded(event) ? { clear: true } : null;
  const git = GIT_MATERIAL.exec(command);
  return git && succeeded(event) ? { material: `git:${git[1]}` } : null;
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

// A commit after the session recorded its work, with no edit in between, is not new work.
export function isRecordedCommit(reason, entry) {
  return reason === COMMIT_REASON && entry?.material_work_unrecorded === false && typeof entry.recorded_at === 'string';
}

// Records post-tool-use signals in hook state. Read-only tools return before
// any state write (no lock churn). Returns a log note or null. A tool call made
// inside a subagent (`event.agentId`) also sets or clears that agent's own flag,
// which `subagent-stop` reads; the session flag behaves as before.
export async function trackToolEvent(root, key, event, { evidenceDir = root, now = new Date() } = {}) {
  if (!key) return null;
  const signal = classifyToolEvent(event, evidenceDir);
  if (!signal) return null;
  const agent = typeof event?.agentId === 'string' && event.agentId !== '' ? event.agentId : null;
  if (signal.clear) {
    const saved = await updateHookSessionSafe(root, key, (entry) => {
      const cleared = {
        ...(entry ?? { captured_at: now.toISOString(), event: 'post-tool-use' }),
        material_work_unrecorded: false,
        recorded_at: now.toISOString(),
      };
      if (!agent || entry?.agents?.[agent]?.material_work_unrecorded !== true) return cleared;
      return withAgentFlag(cleared, agent, { material_work_unrecorded: false });
    }, { now });
    return saved === false ? 'material-work flag not cleared: hook state busy' : null;
  }
  const saved = await updateHookSessionSafe(root, key, (entry) => {
    const current = entry ?? {};
    if (isRecordedCommit(signal.material, current)) return null;
    const reasons = Array.isArray(current.material_reasons) ? current.material_reasons : [];
    const already = current.material_work_unrecorded === true && reasons.includes(signal.material);
    const agentFlagged = !agent || current.agents?.[agent]?.material_work_unrecorded === true;
    if (already && agentFlagged) return null;
    const next = {
      ...current,
      ...(entry ? {} : { captured_at: now.toISOString(), event: 'post-tool-use' }),
      material_work_unrecorded: true,
      material_reasons: [...new Set([...reasons, signal.material])].slice(0, MAX_REASONS),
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

// Builds the deterministic record inputs for a session. Pure given its inputs
// except for the file lookups.
export async function buildCaptureInputs({ parsed, gitDir }) {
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
  return inputs;
}

// A hook cannot wait for a busy memory: the caller then queues the record instead.
async function recordUnlessBusy(root, input, options) {
  try {
    return await recordMemoryCandidate(root, input, options);
  } catch (error) {
    if (error.code !== 'ELOCKTIMEOUT') throw error;
    return { ok: false };
  }
}

// Records the deterministic captures. Returns { accepted, candidates, failed,
// notes }. Verification failure retries the same input as a candidate.
export async function captureSessionVerified(root, { parsed, state, now = new Date(), evidenceDir = root, acceptDirect = true, recover = true } = {}) {
  const gitDir = evidenceDir ?? root;
  const inputs = await buildCaptureInputs({ parsed, gitDir });
  const out = { accepted: 0, candidates: 0, failed: 0, notes: [], sig: null };
  // Repeated Stops over the same ground truth record nothing twice.
  out.sig = createHash('sha256').update(JSON.stringify(inputs)).digest('hex').slice(0, 16);
  if (inputs.length === 0 || state?.capture_sig === out.sig) return { ...out, skipped: true };
  for (const { queueOnly, ...input } of inputs) {
    const options = { createdBy: 'agent', now, evidenceDir: gitDir, recover, waitMs: WRITE_LIMITS.hookLockWaitMs };
    let result = queueOnly || !acceptDirect ? { ok: false } : await recordUnlessBusy(root, input, options);
    if (result.ok) {
      out.accepted += 1;
      continue;
    }
    result = await recordMemoryCandidate(root, input, { ...options, candidate: true, onBusy: 'spool' });
    if (result.ok) out.candidates += 1;
    // Captured at an earlier Stop of this session.
    else if (result.diagnostics?.[0]?.code === 'record.duplicate') continue;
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
  // The path is named once and never cut: the last choice, saying nothing is durable, must arrive.
  return `Material work in this session is not in project memory. Record verified decisions, traps and results with \`${cli} record ... --evidence file:<path>\` (verified evidence is accepted directly) or its \`close-session\`, or say there is nothing durable.`;
}
