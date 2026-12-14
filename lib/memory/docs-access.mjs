// Docs access: agents take project context from memory; project docs are for
// humans. The prompt and pre-tool-use hooks (hooks.mjs) enforce that with the
// policy's `context.docs_access` (context-config.mjs):
//
// - UserPromptSubmit records, per session, whether the user explicitly asked
//   for the docs (detectDocsRequest): the prompt names an existing human doc
//   by path or file name, or uses a docs phrase such as "use the docs",
//   "read docs/...", "according to the documentation", or "check the
//   documentation". Negated phrases ("don't read the docs") do not count.
//   Once asked, doc reads are allowed for the rest of the session.
// - PreToolUse classifies a call (classifyToolCall): reads of human docs
//   (Read, Grep and Glob on a doc or docs directory, and shell reads with
//   cat, head, tail, less, more, bat, nl, grep, rg, or `sed -n`) and edits of
//   them (Edit, Write, MultiEdit, NotebookEdit, apply_patch, `sed -i`), plus
//   `mnema docs intent <path>...`, which declares that the session will
//   update those docs.
// - The edit-intent rule (decideDocsAccess): a read is allowed silently when
//   the user asked for docs this session, or when the session has an intent
//   for that doc: it edited it already, ran `mnema docs intent` for it,
//   or the Stop hook asked it to update it (doc-update.mjs). A harness that
//   requires a read before an edit therefore needs one declaration in block
//   mode and nothing in warn mode, whose note says that reading to update is
//   fine. Otherwise `warn` adds a short note once per doc per session and
//   `block` denies the read with the same note.
//
// Memory's own evidence verification reads files in-process, never through
// agent tools, so none of this can interfere with it.
import { basename } from 'node:path';
import { commandSegments } from './guard.mjs';
import { patchPaths } from './transcript.mjs';
import { isHumanDoc, isHumanDocDir, projectRelative } from './human-docs.mjs';
import { cliName } from './layout.mjs';

export const DOCS_STATE_LIMITS = Object.freeze({ paths: 200, promptChars: 20000 });

const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'read_file']);
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'write_file', 'edit_file']);
const SHELL_TOOLS = new Set(['Bash', 'Shell', 'exec_command', 'shell', 'local_shell', 'run_command']);
const READ_COMMANDS = new Set(['cat', 'head', 'tail', 'less', 'more', 'bat', 'nl', 'grep', 'egrep', 'fgrep', 'rg', 'sed']);
// Commands whose first positional argument is a pattern or script, unless
// one is given with an option.
const PATTERN_FIRST = new Set(['grep', 'egrep', 'fgrep', 'rg', 'sed']);
const PATTERN_OPTIONS = new Set(['-e', '-f', '--regexp', '--file', '--expression']);
function isMemoryCli(token) {
  const configured = cliName().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^(?:mnema|aw-memory|${configured})(?:\\.mjs)?$`).test(token);
}

// ---------------------------------------------------------------------------
// Explicit request detection (UserPromptSubmit)

const DOC_NOUN = String.raw`(?:docs|documentation)\b`;
const DETERMINERS = String.raw`(?:(?:the|our|your|this|these|project|project's|relevant|repo|repository|human)\s+)*`;
const REQUEST_PATTERNS = Object.freeze([
  // "use the docs", "read the documentation", "check the docs", "update the docs"
  new RegExp(String.raw`\b(?:use|read|re-?read|check|consult|open|follow|review|skim|search|scan|update|edit|rewrite|improve|look\s+(?:at|in|into|through)|refer\s+to|go\s+(?:through|over))\s+${DETERMINERS}${DOC_NOUN}`, 'i'),
  // "according to the docs", "based on the documentation", "per the docs"
  new RegExp(String.raw`\b(?:according\s+to|based\s+on|as\s+described\s+in|as\s+per|per)\s+${DETERMINERS}${DOC_NOUN}`, 'i'),
  // "in the docs", "from our documentation" (a determiner is required, so
  // "in docs generation" does not count)
  new RegExp(String.raw`\b(?:in|from)\s+(?:the|our|your|project)\s+${DETERMINERS}${DOC_NOUN}`, 'i'),
  // "the docs say", "what the documentation describes"
  new RegExp(String.raw`\b${DOC_NOUN}\s+(?:say|says|said|state|states|describe|describes|mention|mentions)\b`, 'i'),
  // "read docs/runbook.md", "open docs/"
  /\b(?:read|re-?read|open|check|consult|see|review|update|edit)\s+`?(?:\.\/)?docs\//i,
]);
// A request is negated by these words shortly before it.
const NEGATION = /\b(?:don'?t|do\s+not|never|without|no\s+need\s+to|not|avoid|skip|ignore|instead\s+of|rather\s+than)\s+(?:\S+\s+){0,3}$/i;

function negated(prompt, index) {
  return NEGATION.test(prompt.slice(Math.max(0, index - 40), index));
}

// Path-like words in a prompt: backticked or bare tokens with a slash or a
// doc extension.
function promptPathWords(prompt) {
  return [...new Set(String(prompt).split(/[\s`'"(),;<>[\]{}]+/)
    .map((word) => word.replace(/[.:!?]+$/, ''))
    .filter((word) => word !== '' && (word.includes('/') || /\.[A-Za-z]{1,8}$/.test(word))))];
}

// Returns { asked, reason } for one prompt. `docs` are the project's existing
// human docs (project-relative paths); `root` makes absolute paths relative.
export function detectDocsRequest(prompt, { docs = [], root = null } = {}) {
  const text = String(prompt ?? '').slice(0, DOCS_STATE_LIMITS.promptChars);
  if (text.trim() === '') return { asked: false, reason: 'empty prompt' };
  const byPath = new Set(docs);
  const byName = new Map();
  for (const path of docs) byName.set(basename(path).toLowerCase(), path);
  for (const word of promptPathWords(text)) {
    const index = text.indexOf(word);
    if (negated(text, index)) continue;
    const relativePath = projectRelative(word, root);
    if (relativePath && byPath.has(relativePath)) return { asked: true, reason: `the prompt names ${relativePath}` };
    if (!word.includes('/') && byName.has(word.toLowerCase())) return { asked: true, reason: `the prompt names ${byName.get(word.toLowerCase())}` };
  }
  for (const pattern of REQUEST_PATTERNS) {
    const global = new RegExp(pattern.source, 'gi');
    for (const match of text.matchAll(global)) {
      if (negated(text, match.index)) continue;
      return { asked: true, reason: `the prompt says "${match[0].trim().replace(/\s+/g, ' ')}"` };
    }
  }
  return { asked: false, reason: 'no docs request' };
}

// ---------------------------------------------------------------------------
// Tool call classification (PreToolUse)

// The shell text of a tool call: a string command, or argv where a
// `bash -lc '<script>'` form yields the script.
export function shellCommandText(toolInput) {
  let command = toolInput?.command ?? toolInput?.cmd;
  if (Array.isArray(command)) {
    const argv = command.map(String);
    if (argv.length === 3 && /(?:^|\/)(?:ba|z|da|k)?sh$/.test(argv[0]) && /^-l?c$/.test(argv[1])) return argv[2];
    command = argv.join(' ');
  }
  return typeof command === 'string' ? command : '';
}

function positionals(words) {
  return words.filter((word) => !word.startsWith('-'));
}

// Paths a simple command reads or edits: { reads, edits } (raw words).
function commandTargets(words) {
  const name = basename(words[0] ?? '');
  const args = words.slice(1);
  if (isMemoryCli(name) || (name === 'node' && isMemoryCli(basename(args[0] ?? '')))) {
    const rest = name === 'node' ? args.slice(1) : args;
    return rest[0] === 'docs' && rest[1] === 'intent' ? { reads: [], edits: positionals(rest.slice(2)), intent: true } : { reads: [], edits: [] };
  }
  if (!READ_COMMANDS.has(name)) return { reads: [], edits: [] };
  if (name === 'sed') {
    const inPlace = args.some((word) => /^-[a-zA-Z]*i/.test(word) || word.startsWith('--in-place'));
    const quiet = args.some((word) => /^-[a-zA-Z]*n[a-zA-Z]*$/.test(word) || word === '--quiet' || word === '--silent');
    const files = args.some((word) => PATTERN_OPTIONS.has(word)) ? positionals(args) : positionals(args).slice(1);
    if (inPlace) return { reads: [], edits: files };
    return quiet ? { reads: files, edits: [] } : { reads: [], edits: [] };
  }
  const files = PATTERN_FIRST.has(name) && !args.some((word) => PATTERN_OPTIONS.has(word)) ? positionals(args).slice(1) : positionals(args);
  return { reads: files, edits: [] };
}

// Splits a shell command into the doc paths it reads and edits.
function shellTargets(command) {
  const reads = [];
  const edits = [];
  let intent = false;
  for (const segment of commandSegments(command)) {
    const found = commandTargets(segment.split(' '));
    reads.push(...found.reads);
    edits.push(...found.edits);
    intent ||= Boolean(found.intent);
  }
  return { reads, edits, intent };
}

// Raw target paths of one tool call: { reads: [{ path, dir }], edits: [path], intent }.
function rawTargets(input) {
  const tool = input?.tool_name;
  const toolInput = input?.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  if (tool === 'Read' || tool === 'read_file') return { reads: [{ path: toolInput.file_path ?? toolInput.Path, dir: false }], edits: [] };
  if (tool === 'Grep') {
    const target = toolInput.path ?? toolInput.file_path;
    return { reads: target ? [{ path: target, dir: true }] : [], edits: [] };
  }
  if (tool === 'Glob') {
    const base = toolInput.path ?? toolInput.file_path ?? String(toolInput.pattern ?? '').split('/').filter((part) => !/[*?[{]/.test(part)).join('/');
    return { reads: base ? [{ path: base, dir: true }] : [], edits: [] };
  }
  if (EDIT_TOOLS.has(tool)) return { reads: [], edits: [toolInput.file_path ?? toolInput.notebook_path ?? toolInput.Path] };
  if (tool === 'apply_patch') return { reads: [], edits: patchPaths(toolInput.command ?? toolInput.input ?? toolInput.patch).map((entry) => entry.path) };
  if (SHELL_TOOLS.has(tool)) {
    const { reads, edits, intent } = shellTargets(shellCommandText(toolInput));
    return { reads: reads.map((path) => ({ path, dir: true })), edits, intent };
  }
  return { reads: [], edits: [] };
}

// Which human docs a tool call reads and edits. `docs` is { globs, covered }
// for isHumanDoc; `pathRoot` is the checkout tool paths are relative to.
// Returns { reads: [{ path, kind: 'file'|'dir', covered }], edits: [path], intent }.
export function classifyToolCall(input, { docs, pathRoot }) {
  if (!READ_TOOLS.has(input?.tool_name) && !EDIT_TOOLS.has(input?.tool_name) && !SHELL_TOOLS.has(input?.tool_name) && input?.tool_name !== 'apply_patch') {
    return { reads: [], edits: [], intent: false };
  }
  const raw = rawTargets(input);
  const reads = [];
  for (const target of raw.reads) {
    const path = projectRelative(target.path, pathRoot);
    if (!path) continue;
    if (isHumanDoc(path, docs)) reads.push({ path, kind: 'file', covered: docs.covered.has(path) });
    else if (target.dir && isHumanDocDir(path, docs)) reads.push({ path, kind: 'dir', covered: false });
  }
  const edits = raw.edits.map((path) => projectRelative(path, pathRoot)).filter((path) => path && isHumanDoc(path, docs));
  return { reads: dedupeBy(reads, (item) => item.path), edits: [...new Set(edits)], intent: Boolean(raw.intent) };
}

function dedupeBy(items, key) {
  const seen = new Set();
  return items.filter((item) => (seen.has(key(item)) ? false : seen.add(key(item))));
}

// ---------------------------------------------------------------------------
// Decision

// The docs part of a session entry, normalized.
export function sessionDocs(entry) {
  const docs = entry?.docs ?? {};
  const list = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === 'string') : []);
  return { asked_at: typeof docs.asked_at === 'string' ? docs.asked_at : null, asked_reason: docs.asked_reason ?? null, intents: list(docs.intents), warned: list(docs.warned) };
}

// A session entry with `field` extended by `paths` (bounded).
export function withSessionDocs(entry, changes) {
  const docs = sessionDocs(entry);
  const merge = (field) => [...new Set([...docs[field], ...(changes[field] ?? [])])].slice(-DOCS_STATE_LIMITS.paths);
  return {
    ...(entry ?? {}),
    docs: {
      asked_at: changes.asked_at ?? docs.asked_at,
      asked_reason: changes.asked_reason ?? docs.asked_reason,
      intents: merge('intents'),
      warned: merge('warned'),
    },
  };
}

// The edit-intent rule (see the header). `reads` from classifyToolCall;
// `session` from sessionDocs. Returns { action: 'allow'|'warn'|'block', why,
// paths, uncovered }.
export function decideDocsAccess({ mode, reads, session }) {
  if (mode === 'off' || reads.length === 0) return { action: 'allow', why: mode === 'off' ? 'docs_access is off' : 'no human doc', paths: [] };
  if (session.asked_at) return { action: 'allow', why: 'the user asked for docs this session', paths: [] };
  const remaining = reads.filter((item) => !(item.kind === 'file' && session.intents.includes(item.path)));
  if (remaining.length === 0) return { action: 'allow', why: 'the session is updating this doc', paths: [] };
  const uncovered = remaining.filter((item) => item.kind === 'file' && !item.covered).map((item) => item.path);
  if (mode === 'block') return { action: 'block', why: 'not asked for', paths: remaining.map((item) => item.path), uncovered };
  const fresh = remaining.filter((item) => !session.warned.includes(item.path));
  if (fresh.length === 0) return { action: 'allow', why: 'already noted this session', paths: [] };
  return { action: 'warn', why: 'not asked for', paths: fresh.map((item) => item.path), uncovered: uncovered.filter((path) => fresh.some((item) => item.path === path)) };
}

function pathList(paths) {
  return paths.map((path) => `\`${path}\``).join(', ');
}

// The note for warn and the reason for block. `cli` is how to run mnema.
export function docsAccessMessage(decision, { cli, tool }) {
  const name = cliName();
  const subject = decision.paths.length === 1 ? `${pathList(decision.paths)} is a human doc` : `${pathList(decision.paths)} are human docs`;
  const lines = [
    decision.action === 'block'
      ? `${name} stopped this ${tool} call: ${subject}, and the user has not asked for docs in this session.`
      : `${name}: ${subject}.`,
    `Project context comes from memory: run \`${cli} search "<topic>"\` (or \`${cli} boot --task "<task>"\`). Docs are human reference; read them only if the user asked.`,
    decision.action === 'block'
      ? `To update a doc for humans, run \`${cli} docs intent <path>\` first, then read and edit it.`
      : 'Reading a doc to update it for humans is fine.',
  ];
  if (decision.uncovered?.length > 0) {
    lines.push(`${pathList(decision.uncovered)} ${decision.uncovered.length === 1 ? 'is' : 'are'} not imported into memory yet; if memory has nothing on the topic, tell the user instead of guessing.`);
  }
  return lines.join(' ');
}
