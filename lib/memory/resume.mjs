import { listThreads, readThread } from './threads.mjs';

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

function eventLine(event, now) {
  const failed = (event.commands ?? []).filter((c) => c.startsWith(FAILED_PREFIX)).map((c) => c.slice(FAILED_PREFIX.length));
  const ran = (event.commands ?? []).filter((c) => !c.startsWith(FAILED_PREFIX));
  const files = event.files ?? [];
  let line = `- ${appDisplayName(event.app)}, ${ageLabel(event.ts, now)}:`;
  if (event.text) line += ` "${event.text}"`;
  if (files.length > 0) {
    const extra = files.length > FILES_SHOWN ? ` (+${files.length - FILES_SHOWN})` : '';
    line += ` Changed: ${files.slice(0, FILES_SHOWN).join(', ')}${extra}.`;
  }
  if (ran.length > 0) line += ` Ran: ${ran.join('; ')}.`;
  if (failed.length > 0) line += ` Still failing: ${failed.join('; ')}.`;
  return line;
}

// Compact plain-text brief for continuing a thread in another app.
export async function buildResumeBrief(root, id, { now = new Date(), maxChars = 1800 } = {}) {
  let result;
  try {
    result = await readThread(root, id);
  } catch (error) {
    // Bad and unknown ids both surface as the same one-line error.
    if (/not found|invalid/i.test(error.message)) throw new Error(`thread not found: ${id}`);
    throw error;
  }
  const { thread, events } = result;
  const checkpoints = events.filter((event) => event.kind === 'checkpoint');
  const lastPrompt = [...events].reverse().find((event) => event.text && event.kind !== 'close');
  const failing = [];
  for (const event of [...checkpoints].reverse()) {
    for (const command of [...(event.commands ?? [])].reverse()) {
      if (command.startsWith(FAILED_PREFIX) && !failing.includes(command.slice(FAILED_PREFIX.length))) failing.push(command.slice(FAILED_PREFIX.length));
    }
  }

  const head = [`Thread ${thread.id}: ${thread.title}`, `Branch: ${thread.branch ?? 'none'}  Status: ${thread.status}`];
  if (lastPrompt) head.push(`Last prompt: "${lastPrompt.text}"`);
  const recent = checkpoints.slice(-BRIEF_EVENTS).reverse().map((event) => eventLine(event, now));
  const tail = [];
  if (failing.length > 0) tail.push(`Still failing: ${failing.slice(0, 3).join('; ')}`);
  tail.push(`To continue in another app, open it in this folder and send as the first prompt: resume ${thread.id}`);

  // Cap by dropping the oldest checkpoint lines first, then truncating whole.
  let body = recent;
  const join = () => [...head, ...(body.length > 0 ? ['Recent work:', ...body] : []), ...tail].join('\n');
  let text = join();
  while (text.length > maxChars && body.length > 0) {
    body = body.slice(0, -1);
    text = join();
  }
  if (text.length > maxChars) {
    const keep = tail[tail.length - 1];
    const room = Math.max(0, maxChars - keep.length - 2);
    text = `${text.slice(0, room)}…\n${keep}`.slice(-maxChars);
  }
  return { thread, text };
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
