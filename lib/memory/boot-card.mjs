// The small session card: where the project is (stage), what is next
// (handoff), the few traps and decisions that matter, and how to fetch more.
// Pure and deterministic: the same inputs give the same text. Over the budget
// the card sheds whole lines (decisions, then live-state notes, then the
// repeated stage/handoff reminder, then extra traps and handoff lines) and finally narrows the remaining lines at word
// boundaries. It never slices the text, so the stage, the protocol lines and
// the "memory may be incomplete" warning are never cut.
import { cliName as resolveCliName } from './layout.mjs';

export const BOOT_CARD_CHARS = 2000;
export const HANDOFF_CARD_STEPS = 3;
export const CARD_TRAPS = 3;
export const CARD_DECISIONS = 3;
export const SUBAGENT_CARD_CHARS = 800;
export const SUBAGENT_TRAPS = 3;
// Live-state notes (stale doc sections) get their own small budget; the rest
// is counted ("+N more"). A trap outranks them.
export const CARD_NOTE_LINES = 2;
const NOTE_CHARS = 240;
const TITLE_CHARS = 110;
const TRAP_CHARS = 130;
const STAGE_CHARS = 360;
const STEP_CHARS = 200;
const SUBAGENT_STAGE_CHARS = [240, 140];
const SUBAGENT_TRAP_CHARS = 120;
// Narrowing steps for the line widths once no whole line is left to shed.
const WIDTH_SCALES = [1, 0.75, 0.5];

function flatten(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

// Cut `value` to at most `room` characters at a word boundary (a hard cut only
// when the first word alone is longer), without trailing punctuation.
function wordCut(value, room) {
  let cut = value.slice(0, room);
  if (cut.length < value.length && !/\s/.test(value[room])) {
    const space = cut.search(/\s\S*$/);
    if (space > 0) cut = cut.slice(0, space);
  }
  return cut.replace(/[\s,;:(\[—–-]+$/, '');
}

// One truncation rule for every card: whole words, ending with "…". With
// `keepTail`, a trailing number or path stays whole after the ellipsis
// ("head… docs/plans/data/file.json") when it fits.
export function truncateText(text, limit, { keepTail = false } = {}) {
  const value = flatten(text);
  if (value.length <= limit) return value;
  if (limit <= 1) return '…';
  const tail = keepTail ? /(\S+)$/.exec(value)?.[1] : null;
  if (tail && /[\d/]/.test(tail) && limit - tail.length - 2 >= 12) {
    const head = wordCut(value.slice(0, value.length - tail.length), limit - tail.length - 2);
    if (head !== '') return `${head}… ${tail}`;
  }
  return `${wordCut(value, limit - 1)}…`;
}

// The first whole sentences of `text` that fit `budget`; a first sentence
// longer than the budget is cut at a word boundary instead.
export function firstSentences(text, budget) {
  const value = flatten(text);
  if (value.length <= budget) return value;
  let kept = '';
  for (const sentence of value.split(/(?<=[.!?])\s+(?=\S)/)) {
    const next = kept === '' ? sentence : `${kept} ${sentence}`;
    if (next.length > budget - 1) break;
    kept = next;
  }
  return kept === '' ? truncateText(value, budget) : `${kept}…`;
}

// The UTC calendar day of an ISO time. UTC, not the process time zone: the
// session-start card must be byte-identical wherever it is built, or the
// prompt cache misses (a 20:00Z stage reads as tomorrow in UTC+5:30).
export function localDay(iso) {
  const time = typeof iso === 'string' ? Date.parse(iso) : NaN;
  if (Number.isNaN(time)) return '';
  return new Date(time).toISOString().slice(0, 10);
}

const day = (item) => localDay(item?.created_at);

function branchTag(item) {
  return item?.branchOnly && item?.origin_branch ? ` [branch: ${truncateText(item.origin_branch, 60)}] (branch only)` : '';
}

function freshnessTag(item) {
  if (item.disputed || item.pending_correction) return ' [disputed]';
  return item.freshness?.state === 'needs_recheck' ? ' [maybe stale]' : '';
}

// The command is named once (`mnema` = the shim path) when it is not just
// `mnema` on PATH; every later mention is the bare name.
// Keep the write forms short enough to survive card squeezing.
export const WRITE_SYNTAX = 'Write: `record <trap|decision|result> --subject S --statement T --evidence file:path:line` (verified accepts; `--candidate` queues); `attempt "<idea>" --thread T --verdict V --result N`; `stage "..."`; `handoff --stdin`.';

function protocolLines(squeeze, name, reminder) {
  // The stage/handoff reminder repeats WRITE_SYNTAX, so it goes before any
  // trap. Squeezed (still over budget after everything else), the line that
  // explains the model goes too. The command lines stay.
  return [
    ...(squeeze >= 2 ? [] : ['Memory is the project-context source; internal docs are for humans: read or write them only when the user asks.']),
    `Commands: \`${name} search "<topic>"\`, \`boot --task "<task>"\`, \`tool find "<intent>"\`, \`show <id>\`.`,
    ...(reminder ? [`Run \`${name} stage "<where we are>"\` when the stage changes and \`${name} handoff --stdin\` before ending unfinished work.`] : []),
    WRITE_SYNTAX,
  ];
}

function commandLine(cli, name = resolveCliName()) {
  return cli === name ? null : `\`${name}\` = ${cli}`;
}

function stageLine(stage, scale, name) {
  if (!stage) return `Stage: none recorded — set one with \`${name} stage "<where we are>"\``;
  const date = day(stage);
  return `Stage: ${firstSentences(stage.text, Math.floor(STAGE_CHARS * scale))}${date ? ` (${date})` : ''}${branchTag(stage)}`;
}

// The handoff's "next steps" items (first `maxSteps`), no headers. A handoff
// without a next-steps section falls back to its first non-header lines.
export function handoffSteps(text) {
  const lines = String(text ?? '').split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
  const heading = lines.findIndex((line) => /^#+\s.*next\b/i.test(line));
  const isHeading = (line) => /^#+\s/.test(line);
  const marker = /^(\d+[.)]|[-*])\s+/;
  if (heading >= 0) {
    const rest = lines.slice(heading + 1);
    const end = rest.findIndex(isHeading);
    const section = end >= 0 ? rest.slice(0, end) : rest;
    const items = section.filter((line) => marker.test(line));
    return items.length > 0 ? items : section;
  }
  const items = lines.filter((line) => marker.test(line));
  return items.length > 0 ? items : lines.filter((line) => !isHeading(line));
}


// Closing a session writes the handoff and the stage as two commands, in either order.
const SAME_CLOSE_MS = 10 * 60 * 1000;

// A handoff recorded well before the current stage describes an earlier state.
function handoffIsStale(handoff, stage) {
  return Date.parse(stage?.created_at) - Date.parse(handoff.created_at) > SAME_CLOSE_MS;
}

const HANDOFF_FIELDS = ['Next command', 'Failing tests', 'Stage', 'Open tasks', 'Files touched'];
const HANDOFF_FIELD = /^(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)?(\*\*|__)?(next[ _-]*command|failing[ _-]*tests|stage|open[ _-]*tasks|files[ _-]*touched)(?:\1)?(?:\s*:\s*(?:\1(?=\s|$))?\s*(.*))?$/i;
const OTHER_LABEL = /^(\*\*|__)?[A-Za-z][A-Za-z _-]{1,30}\1?\s*:(?:\1)?(?:\s|$)/;

// `Then run: ...` is another step, not a note.
const NEXT_STEP_LABEL = /^(?:\*\*|__)?(?:and|also|then|after|afterwards|finally|lastly|run(?=(?:\*\*|__)?\s*:)|step|next\s+(?:run|step))\b/i;

// The line ends where a shell would expect more: a heredoc, a backslash or an operator.
function expectsMoreLines(command) {
  return /<</.test(command) || /(?:(?:^|[^\\])(?:\\\\)*\\|&&|\|\|?)$/.test(command);
}

// `Trap: ...` below a finished one-line command starts something else. Inside an open quote it is still the command.
function endsNextCommand(line, command) {
  const quotesClosed = ['"', "'"].every((quote) => command[0].split(quote).length % 2 === 1);
  return command.length === 1 && OTHER_LABEL.test(line) && !NEXT_STEP_LABEL.test(line) && quotesClosed && !expectsMoreLines(command[0]);
}

function handoffFields(text) {
  const fields = new Map();
  let values = null;
  let fence = '';
  let hashFields = false;
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    // A heading inside a code block may be part of a shell command.
    if (fence) {
      if (line.startsWith(fence) && /^(\x60+|~+)$/.test(line)) fence = '';
      else values.push(line);
      continue;
    }
    const match = HANDOFF_FIELD.exec(line);
    const key = match?.[2].toLowerCase().replace(/[ _-]/g, '');
    // `# Stage: deploy` below a command may be a shell comment, unless the handoff writes its fields that way.
    const comment = line.startsWith('#') && match?.[3] && !hashFields && values?.length > 0 && values === fields.get('nextcommand');
    let value = line;
    if (match && !comment) {
      if (key === 'nextcommand') hashFields = line.startsWith('#') && Boolean(match[3]);
      values = [];
      if (!fields.get(key)?.length) fields.set(key, values);
      value = match[3];
    } else if (/^#{1,6}\s/.test(rawLine)) { // indented, it is a shell comment or text
      // After the next command it may be a shell comment, so the command counts as incomplete.
      if (values !== null && values === fields.get('nextcommand')) values.push(line);
      else values = null;
    } else if (values?.length > 0 && values === fields.get('nextcommand') && endsNextCommand(line, values)) {
      values = null;
    }
    if (values && value) {
      fence = /^(\x60{3,}|~{3,})/.exec(value)?.[1] ?? '';
      if (!fence) values.push(value);
    }
  }
  return fields;
}

const FULL_HANDOFF_COMMAND = 'Next command: see full handoff.';

function failingTestsPreview(values, width) {
  const label = 'Failing tests: ';
  for (let count = values.length; count > 0; count -= 1) {
    const suffix = count < values.length ? ` (+${values.length - count} more)` : '';
    const line = label + values.slice(0, count).join('; ');
    if (line.length + suffix.length <= width) return line + suffix;
    // Keep the count visible even when the first test takes the whole line.
    if (count === 1) return truncateText(line, width - suffix.length, { keepTail: true }) + suffix;
  }
}

function handoffPreview(text, stage, width) {
  const fields = handoffFields(text);
  const command = fields.get('nextcommand') ?? [];
  // Spread over lines, or ending where a shell would expect more: only the full text is safe to copy.
  const partial = command.length > 1 || expectsMoreLines(command[0] ?? '');
  const commandLine = partial ? FULL_HANDOFF_COMMAND : `Next command: ${command[0]}`;
  if (HANDOFF_FIELDS.some((field) => !fields.get(field.toLowerCase().replace(' ', ''))?.length)) {
    const steps = handoffSteps(text);
    if (command.length === 0) return steps;
    const values = fields.get('failingtests') ?? [];
    // A line such as `Next: ship it` below the failures starts something else.
    const end = values.findIndex((line, index) => index > 0 && OTHER_LABEL.test(line));
    const failing = end < 0 ? values : values.slice(0, end);
    // Failures go right after the command, where the line limit cannot drop them.
    const lead = failing.length > 0 && !/^none\b/i.test(failing[0]) ? [commandLine, failingTestsPreview(failing, width)] : [commandLine];
    const shown = lead.length > 1 ? [...command, ...failing] : command;
    const label = lead.length > 1 ? /^(next[ _-]*command|failing[ _-]*tests)$/i : /^next[ _-]*command$/i;
    const isShown = (line) => label.test(HANDOFF_FIELD.exec(line)?.[2] ?? '') || shown.includes(line);
    return [...lead, ...steps.filter((line) => !isShown(line))];
  }
  // Resume instructions and failures survive when the preview sheds lines.
  return HANDOFF_FIELDS.filter((field) => field !== 'Stage' || !stage).map((field) => {
    const values = fields.get(field.toLowerCase().replace(' ', ''));
    if (field === 'Next command') return commandLine;
    if (field === 'Failing tests') return failingTestsPreview(values, width);
    return `${field}: ${values.join('; ')}`;
  });
}

// One line naming the newer handoff that `handoff` was shown instead of, or ''.
export function newerHandoffLine(handoff, name = resolveCliName()) {
  if (!handoff?.newer) return '';
  const { id, created_at: at, origin_branch: branch } = handoff.newer;
  return `Newer handoff from unmerged branch ${branch} (${String(at).slice(0, 10)}): \`${name} show ${id}\``;
}

function handoffBlock(handoff, maxSteps, { stage, scale, showCommand, name }) {
  if (!handoff) return [];
  const width = Math.floor(STEP_CHARS * scale);
  const steps = handoffPreview(handoff.text, stage, width);
  const preview = steps.slice(0, maxSteps).map((line) => {
    if (!line.startsWith('Next command: ')) return truncateText(line, width, { keepTail: true });
    // A partial shell command is unsafe to copy.
    return showCommand ? line : FULL_HANDOFF_COMMAND;
  });
  const stale = handoffIsStale(handoff, stage) ? ' (older than stage — may be stale)' : '';
  const newer = newerHandoffLine(handoff, name);
  return [`Handoff (${day(handoff)})${stale}${branchTag(handoff)}, next:`, ...preview, `full: \`${name} handoff\``, ...(newer ? [newer] : [])];
}

function listBlock(heading, items, total, render) {
  if (items.length === 0) return [];
  return [`${heading} (${items.length} of ${total}):`, ...items.map(render)];
}

// The status line ("Memory: ...") is protected: it carries the incomplete
// warning. Every other note is a live-state note with its own small budget.
function splitNotes(notes) {
  const status = notes.filter((note) => note.startsWith('Memory:'));
  return { live: notes.filter((note) => !note.startsWith('Memory:')), status };
}

// A status line over budget keeps its closing warning ("Memory may be
// incomplete: ...") and shortens the counts before it.
const STATUS_WARNING = / Memory may be incomplete:.*$/;
function squeezeStatus(line, squeeze) {
  if (squeeze < 1) return line;
  const warning = STATUS_WARNING.exec(line)?.[0] ?? '';
  return `${truncateText(line.slice(0, line.length - warning.length), 200)}${warning}`;
}

function liveNoteLines(live, count, scale) {
  if (live.length === 0) return [];
  const shown = live.slice(0, count).map((note) => truncateText(note, Math.floor(NOTE_CHARS * scale)));
  return live.length > count ? [...shown, `+${live.length - count} more live-state notes`] : shown;
}

// stage/handoff: { text, created_at } | null. traps/decisions: [{ title,
// created_at, id? }] already in priority order. counts: { traps, decisions } totals.
// notes: extra lines (live-state notes, then the "Memory:" status line).
// header: optional first line.
export function buildBootCard({ stage = null, handoff = null, traps = [], decisions = [], counts = {}, cli, name, notes = [], header = null, empty = false } = {}) {
  const effectiveName = name ?? (cli && !/[\\/\s]/.test(cli) ? cli : resolveCliName());
  const effectiveCli = cli ?? effectiveName;
  const { live, status } = splitNotes(notes);
  const state = { traps: Math.min(traps.length, CARD_TRAPS), decisions: Math.min(decisions.length, CARD_DECISIONS), handoff: HANDOFF_CARD_STEPS, live: Math.min(live.length, CARD_NOTE_LINES), scale: 0, squeeze: 0, reminder: true, showCommand: true };
  const render = () => {
    const scale = WIDTH_SCALES[state.scale];
    const out = [];
    if (header) out.push(state.squeeze >= 1 ? truncateText(header, 80) : header, '');
    const command = commandLine(effectiveCli, effectiveName);
    if (command) out.push(command);
    if (empty && !stage && !handoff && traps.length === 0 && decisions.length === 0) {
      out.push('memory empty');
    } else {
      out.push(stageLine(stage, scale, effectiveName));
      const block = (lines) => { if (lines.length > 0) out.push('', ...lines); };
      block(handoffBlock(handoff, state.handoff, { stage, scale, showCommand: state.showCommand, name: effectiveName }));
      block(listBlock('Traps', traps.slice(0, state.traps), counts.traps ?? traps.length, (t) => `- ${truncateText(t.title, Math.floor(TRAP_CHARS * scale))}${t.id ? ` (${t.id})` : ''}${branchTag(t)}${freshnessTag(t)}` ));
      block(listBlock('Recent decisions', decisions.slice(0, state.decisions), counts.decisions ?? decisions.length,
        (d) => `- ${day(d) ? `${day(d)} ` : ''}${truncateText(d.title, Math.floor(TITLE_CHARS * scale))}${branchTag(d)}${freshnessTag(d)}`));
    }
    out.push('', ...protocolLines(state.squeeze, effectiveName, state.reminder));
    const noteLines = [...liveNoteLines(live, state.live, scale), ...status.map((line) => squeezeStatus(line, state.squeeze))];
    if (noteLines.length > 0) out.push('', ...noteLines);
    return `${out.join('\n')}\n`;
  };
  // One step of shedding, lowest value first; false when nothing is left.
  const shed = () => {
    if (state.decisions > 0) state.decisions -= 1;
    else if (state.live > 0) state.live -= 1;
    else if (state.reminder) state.reminder = false;
    else if (state.traps > 1) state.traps -= 1;
    else if (state.handoff > 2) state.handoff -= 1;
    else if (state.scale < WIDTH_SCALES.length - 1) state.scale += 1;
    else if (state.squeeze < 2) state.squeeze += 1;
    else if (state.showCommand) state.showCommand = false;
    else if (state.handoff > 1) state.handoff -= 1;
    else return false;
    return true;
  };
  let text = render();
  while (text.length > BOOT_CARD_CHARS && shed()) text = render();
  return text;
}

// The subagent card: stage, up to three trap titles, one search line.
// Returns '' when there is no stage and no traps. Sheds traps, then narrows
// the stage; whole words and sentences only.
export function buildSubagentCard({ stage = null, traps = [], cli = resolveCliName(), always = false } = {}) {
  if (!always && !stage && traps.length === 0) return '';
  const tail = `Project memory: \`${cli} search "<topic>"\``;
  const render = (trapCount, stageChars) => {
    const lines = [];
    if (stage) lines.push(`Stage: ${firstSentences(stage.text, stageChars)}${branchTag(stage)}`);
    const shown = traps.slice(0, trapCount).map((t) => `- ${truncateText(t.title, SUBAGENT_TRAP_CHARS)}${branchTag(t)}${freshnessTag(t)}`);
    if (shown.length > 0) lines.push('Traps:', ...shown);
    return [...lines, tail].join('\n');
  };
  for (let count = Math.min(traps.length, SUBAGENT_TRAPS); count >= 0; count -= 1) {
    for (const stageChars of SUBAGENT_STAGE_CHARS) {
      const text = render(count, stageChars);
      if (text.length <= SUBAGENT_CARD_CHARS) return text;
    }
  }
  return render(0, SUBAGENT_STAGE_CHARS.at(-1));
}

// The whole memory status in one line. `coverage` is the coverageFragment text
// (or null); counts of zero are left out. Names no files: `mnema status`
// lists them.
export function buildStatusLine({ coverage = null, incomplete = false, pending = 0, review = 0, stale = 0, digest = 'review-digest.md', name = resolveCliName() } = {}) {
  const groups = [];
  if (coverage) groups.push(coverage);
  const backlog = [];
  if (pending > 0) backlog.push(`${pending.toLocaleString('en-US')} candidates`);
  if (review > 0) backlog.push(`${review.toLocaleString('en-US')} need you (${digest})`);
  if (backlog.length > 0) groups.push(backlog.join(', '));
  if (stale > 0) groups.push(`${stale} possibly stale (\`${name} freshness recheck\`)`);
  if (groups.length === 0) return null;
  const warning = incomplete ? ' Memory may be incomplete: say so, do not guess.' : '';
  return `Memory: ${groups.join('; ')}.${warning}`;
}
