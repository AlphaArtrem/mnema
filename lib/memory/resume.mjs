import { cliName } from './layout.mjs';
import { findThreadEvent, listThreads, readThread } from './threads.mjs';

// Same literal as FAILED_PREFIX in lib/memory/hooks.mjs: a command string that
// starts with it marks a failed command. Copied, not imported, to keep this
// module free of the hook machinery.
const FAILED_PREFIX = 'failed: ';

const APP_NAMES = {
  claude: 'Claude Code',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
  copilot: 'Copilot',
  antigravity: 'Antigravity',
  opencode: 'OpenCode',
};
const BRIEF_EVENTS = 6;
const FILES_SHOWN = 4;
const NOTE_CHARS = 900;
const MIN_NOTE_CHARS = 60;

export function appDisplayName(app) {
  const raw = String(app ?? 'unknown');
  return APP_NAMES[raw.toLowerCase()] ?? raw;
}

// '5 min ago', '3 h ago', '2 d ago'; future or unparsable stamps read as 'just now'.
export function ageLabel(ts, now = new Date()) {
  const ms = now.getTime() - new Date(ts).getTime();
  if (!Number.isFinite(ms) || ms < 60_000) return 'just now';
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

function lastTs(thread, events) {
  return events.length > 0 ? events[events.length - 1].ts : thread.created_at;
}

// Open threads, newest activity first. Closed threads (empty or not) are not resumable.
export async function listResumable(root, { limit = 15, now = new Date() } = {}) {
  const rows = [];
  for (const summary of await listThreads(root)) {
    if (summary.status !== 'open') continue;
    const { thread, events } = await readThread(root, summary.id, { limit: 50 });
    const last = events[events.length - 1];
    rows.push({
      id: thread.id,
      title: thread.title,
      branch: thread.branch ?? null,
      app: last?.app ?? thread.app ?? 'unknown',
      last_ts: lastTs(thread, events),
      last_text: [...events].reverse().find((event) => event.text)?.text ?? '',
      events: summary.events ?? events.length,
      status: thread.status,
    });
  }
  rows.sort((a, b) => String(b.last_ts).localeCompare(String(a.last_ts)));
  return rows.slice(0, limit);
}

function failedCommands(event) {
  return (event.commands ?? []).filter((command) => command.startsWith(FAILED_PREFIX)).map((command) => command.slice(FAILED_PREFIX.length));
}

function truncate(text, limit) {
  if (limit <= 0) return '';
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function eventLine(event, now, noteChars = NOTE_CHARS) {
  const failed = failedCommands(event);
  const ran = (event.commands ?? []).filter((c) => !c.startsWith(FAILED_PREFIX));
  const files = event.files ?? [];
  let line = `- ${appDisplayName(event.worker ?? event.app)}, ${ageLabel(event.ts, now)}:`;
  if (event.kind === 'note') return `${line} note ${event.id}: "${truncate(event.text, noteChars)}"`;
  if (event.text) line += ` "${truncate(event.text, 300)}"`;
  if (files.length > 0) {
    const extra = files.length > FILES_SHOWN ? ` (+${files.length - FILES_SHOWN})` : '';
    line += ` Changed: ${files.slice(0, FILES_SHOWN).join(', ')}${extra}.`;
  }
  if (ran.length > 0) line += ` Ran: ${ran.join('; ')}.`;
  if (failed.length > 0) line += ` Recorded failures: ${failed.join('; ')}.`;
  return line;
}

// Compact plain-text brief for continuing a thread in another app.
export async function buildResumeBrief(root, id, { now = new Date(), maxChars = 1800 } = {}) {
  let result;
  try {
    // Every event: the first note states the goal, however long the thread is.
    result = await readThread(root, id, { limit: Number.MAX_SAFE_INTEGER });
  } catch (error) {
    // Bad and unknown ids both surface as the same one-line error.
    if (/not found|invalid/i.test(error.message)) throw new Error(`thread not found: ${id}`);
    throw error;
  }
  const { thread, events } = result;
  const checkpoints = events.filter((event) => event.kind === 'checkpoint');
  const lastPrompt = [...events].reverse().find((event) => event.text && event.kind === 'checkpoint');
  const failing = [...new Set([...checkpoints].reverse().flatMap((event) => failedCommands(event).reverse()))];
  const head = `Thread ${thread.id}: ${thread.title}\nBranch: ${thread.branch ?? 'none'}  Status: ${thread.status}`;
  const prompt = lastPrompt ? `Last prompt: "${truncate(lastPrompt.text, Math.min(300, Math.floor(maxChars / 3)))}"` : '';
  const command = `resume ${thread.id}`;
  const instruction = `To continue in another app, open it in this folder and send as the first prompt: ${command}`;
  const tail = instruction.length < maxChars / 2 ? instruction : command;
  // Notes are how agents hand work over, so they are listed with the checkpoints.
  const entries = events.filter((event) => event.kind === 'checkpoint' || (event.kind === 'note' && event.text));
  const recent = entries.slice(-BRIEF_EVENTS).reverse();
  // The first note states the goal, so it stays when newer work fills the brief.
  const goal = entries.find((event) => event.kind === 'note');
  if (goal && !recent.includes(goal)) recent.splice(-1, 1, goal);

  // Recompute the summary as checkpoints are dropped so a failure still has
  // a place even when the line that originally reported it no longer fits.
  let noteChars = NOTE_CHARS;
  const renderWork = () => {
    const shown = new Set(recent.flatMap(failedCommands));
    const omitted = failing.filter((failure) => !shown.has(failure)).slice(0, 3);
    const failures = omitted.length > 0 ? `Recorded failures: ${omitted.join('; ')}` : '';
    return { work: recent.length ? ['Recent work:', ...recent.map((event) => eventLine(event, now, noteChars)),
      ...(entries.length > recent.length ? [`${entries.length - recent.length} older not shown: ${cliName()} thread show ${thread.id}`] : []),
      ...(recent.some((event) => event.kind === 'note' && event.text.length > noteChars) ? [`Full notes: ${cliName()} thread show ${thread.id}`] : [])].join('\n') : '', failures };
  };
  const join = (...parts) => parts.filter(Boolean).join('\n');
  let { work, failures } = renderWork();
  let text = join(head, prompt, work, failures, tail);
  while (text.length > maxChars && recent.length > 1) {
    // Older checkpoints go first, then the ends of the notes, then the last checkpoint, then the oldest note but the first.
    const checkpointsLeft = recent.filter((event) => event.kind === 'checkpoint');
    const dropCheckpoint = () => recent.splice(recent.indexOf(checkpointsLeft.at(-1)), 1);
    if (checkpointsLeft.length > 1) dropCheckpoint();
    else if (noteChars > MIN_NOTE_CHARS) noteChars = Math.floor(noteChars / 2);
    else {
      if (checkpointsLeft.length === 1) dropCheckpoint();
      else recent.splice(recent.at(-1) === goal ? -2 : -1, 1);
      noteChars = NOTE_CHARS;
    }
    ({ work, failures } = renderWork());
    text = join(head, prompt, work, failures, tail);
  }
  if (text.length > maxChars) {
    // The command and latest failure have priority over historical prose.
    const room = maxChars - tail.length - 1;
    const recorded = failing.length ? `Recorded failures: ${failing[0]}` : '';
    const failure = truncate(recorded, room);
    const workRoom = room - (failure ? failure.length + 1 : 0);
    const compactWork = recent.length ? `Recent work:\n${eventLine(recent[0], now).split(' Recorded failures:')[0]}` : '';
    const detail = truncate(compactWork, workRoom);
    text = join(truncate(head, workRoom - detail.length - (detail ? 1 : 0)), detail, failure, tail.slice(0, Math.max(0, maxChars)));
  }
  return { thread, text };
}

// One note (or checkpoint) by its event id, whole, with the thread it belongs to.
export async function openThreadNote(root, eventId, { now = new Date() } = {}) {
  const found = await findThreadEvent(root, eventId);
  if (!found) throw new Error(`note not found: ${eventId}`);
  const { thread, event } = found;
  const source = `${appDisplayName(event.worker ?? event.app)}, ${ageLabel(event.ts, now)}`;
  const body = event.kind === 'note' ? event.text : eventLine(event, now);
  return { thread, event, text: [
    `${event.kind === 'note' ? 'Note' : 'Event'} ${event.id} (${source}) on thread ${thread.id}: ${thread.title}`,
    ...(body ? [body] : []),
    `Whole thread: ${cliName()} resume ${thread.id}`,
  ].join('\n') };
}

const DESCRIPTION_CHARS = 100;

// The pick list shown by `mnema resume`, the bare `resume` prompt and the
// mnema_resume MCP tool: newest work first, each thread with its id, name
// (the thread title), app, age and a one-line description (its latest note or
// prompt). Titles and notes come from past prompts, so callers label the list
// as cited data.
export function formatResumeList(rows, { now = new Date() } = {}) {
  if (rows.length === 0) return 'No open threads to resume.';
  const oneLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
  const lines = ['Threads you can resume, newest work first:'];
  rows.forEach((row, index) => {
    lines.push(`${index + 1}. ${row.id}  "${oneLine(row.title)}"  (${appDisplayName(row.app)}, ${ageLabel(row.last_ts, now)})`);
    const last = oneLine(row.last_text);
    const detail = last && last !== oneLine(row.title) ? `${last.slice(0, DESCRIPTION_CHARS)}${last.length > DESCRIPTION_CHARS ? '…' : ''}` : '';
    if (detail) lines.push(`   last: ${detail}`);
  });
  lines.push('To continue one, send this as the first prompt in the app to continue in: resume <id>');
  return lines.join('\n');
}
