// Docs access: agents take project context from memory; internal project
// docs are for humans. The prompt and pre-tool-use hooks (hooks.mjs) enforce
// that with the policy's `context.docs_access` (context-config.mjs, default
// `block`):
//
// - UserPromptSubmit records, per session, whether the user explicitly asked
//   for the docs (detectDocsRequest): the prompt names an existing human doc
//   by path or file name, or uses a docs phrase such as "use the docs",
//   "read docs/...", "according to the documentation", or "check the
//   documentation". Negated phrases ("don't read the docs") do not count.
//   Once asked, doc reads and edits are allowed for the rest of the session.
// - PreToolUse classifies a call (classifyToolCall): reads of human docs
//   (Read, Grep, Glob, view_file, grep_search, find_by_name, and shell reads
//   with cat, head, tail, less, more, bat, nl, grep, rg, or `sed -n`) and edits
//   of them (Edit, Write, MultiEdit, NotebookEdit, write_to_file,
//   replace_file_content, multi_replace_file_content, apply_patch, shell
//   redirections, tee, cp, mv, rm, sed -i, truncate, dd of=).
// - Built/product doc surfaces (doc-surfaces.mjs + context.product_docs) take
//   precedence over human_docs and are always exempted from docs_access.
// - Without an explicit user request in the session, `block` denies both reads
//   and edits of internal human docs, and `warn` adds a short note once per
//   doc per session. There is no edit-intent self-authorization.
//
// Memory's own evidence verification reads files in-process, never through
// agent tools, so none of this can interfere with it.
import { basename, extname, posix, resolve } from 'node:path';
import { commandSegments } from './guard.mjs';
import { patchPaths } from './transcript.mjs';
import { isHumanDoc, isHumanDocDir, projectRelative } from './human-docs.mjs';
import { isProductDoc, isProductDocDir } from './doc-surfaces.mjs';
import { cliName } from './layout.mjs';

export const DOCS_STATE_LIMITS = Object.freeze({ paths: 200, promptChars: 20000 });

const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'read_file', 'view_file', 'grep_search', 'find_by_name']);
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'StrReplace', 'EditNotebook', 'write_file', 'edit_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content']);
const SHELL_TOOLS = new Set(['Bash', 'Shell', 'exec_command', 'shell', 'local_shell', 'run_command']);
const READ_COMMANDS = new Set(['cat', 'head', 'tail', 'less', 'more', 'bat', 'nl', 'grep', 'egrep', 'fgrep', 'rg', 'sed']);
// Commands whose first positional argument is a pattern or script, unless
// one is given with an option.
const PATTERN_FIRST = new Set(['grep', 'egrep', 'fgrep', 'rg', 'sed']);
const PATTERN_OPTIONS = new Set(['-e', '-f', '--regexp', '--file', '--expression']);
const WRITE_REDIR_OP = /^(?:[12&])?>>?$|^<>$/;
const WRITE_REDIR_ATTACHED = /^(?:[12&])?>>?([^>&].*)$|^<>([^>&].*)$/;
const ANY_REDIR_OP = /^(?:\d+|&)?(?:>>|>|<>|<|>&|<&)$/;
const ANY_REDIR_WORD = /^(?:\d+|&)?(?:<<|>>|<>|>&|<&|>|<)/;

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

function extractRedirections(words) {
  const clean = [];
  const edits = [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (WRITE_REDIR_OP.test(word)) {
      const target = words[index + 1];
      if (target && !target.startsWith('&') && !target.startsWith('/dev/')) edits.push(target);
      index += 1;
      continue;
    }
    const attached = WRITE_REDIR_ATTACHED.exec(word);
    if (attached) {
      const target = attached[1] ?? attached[2];
      if (target && !target.startsWith('&') && !target.startsWith('/dev/')) edits.push(target);
      continue;
    }
    if (ANY_REDIR_OP.test(word)) {
      index += 1;
      continue;
    }
    if (ANY_REDIR_WORD.test(word)) {
      continue;
    }
    clean.push(word);
  }
  return { clean, edits };
}

function copyMoveTargets(args, { includeSources = false } = {}) {
  const targets = [];
  let targetDir = null;
  const pos = [];
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index];
    if (word === '-t' || word === '--target-directory') {
      targetDir = args[index + 1] ?? null;
      index += 1;
    } else if (word.startsWith('--target-directory=')) {
      targetDir = word.slice('--target-directory='.length);
    } else if (word === '-S' || word === '--suffix') {
      index += 1;
    } else if (!word.startsWith('-')) {
      pos.push(word);
    }
  }
  if (includeSources) targets.push(...pos);
  if (targetDir) {
    for (const src of pos) targets.push(posix.join(targetDir, basename(src)));
    targets.push(targetDir);
  } else if (!includeSources && pos.length > 0) {
    targets.push(pos.at(-1));
  }
  return targets;
}

// Paths a simple command reads or edits: { reads, edits } (raw words).
function commandTargets(words) {
  const { clean, edits: redirEdits } = extractRedirections(words);
  const name = basename(clean[0] ?? '');
  const args = clean.slice(1);
  if (name === 'tee' || name === 'rm') {
    return { reads: [], edits: [...redirEdits, ...positionals(args)] };
  }
  if (name === 'cp') {
    return { reads: [], edits: [...redirEdits, ...copyMoveTargets(args, { includeSources: false })] };
  }
  if (name === 'mv') {
    return { reads: [], edits: [...redirEdits, ...copyMoveTargets(args, { includeSources: true })] };
  }
  if (name === 'truncate') {
    const files = [];
    for (let index = 0; index < args.length; index += 1) {
      const word = args[index];
      if (word === '-s' || word === '--size' || word === '-r' || word === '--reference') {
        index += 1;
      } else if (!word.startsWith('-')) {
        files.push(word);
      }
    }
    return { reads: [], edits: [...redirEdits, ...files] };
  }
  if (name === 'dd') {
    const targets = args.filter((word) => word.startsWith('of=')).map((word) => word.slice(3)).filter(Boolean);
    return { reads: [], edits: [...redirEdits, ...targets] };
  }
  if (!READ_COMMANDS.has(name)) return { reads: [], edits: redirEdits };
  if (name === 'sed') {
    const inPlace = args.some((word) => /^-[a-zA-Z]*i/.test(word) || word.startsWith('--in-place'));
    const files = args.some((word) => PATTERN_OPTIONS.has(word)) ? positionals(args) : positionals(args).slice(1);
    if (inPlace) return { reads: [], edits: [...redirEdits, ...files] };
    return { reads: files, edits: redirEdits };
  }
  const files = PATTERN_FIRST.has(name) && !args.some((word) => PATTERN_OPTIONS.has(word)) ? positionals(args).slice(1) : positionals(args);
  return { reads: files, edits: redirEdits };
}

// Splits a shell command into the doc paths it reads and edits.
function shellTargets(command) {
  const reads = [];
  const edits = [];
  for (const segment of commandSegments(command)) {
    const found = commandTargets(segment.split(' '));
    reads.push(...found.reads);
    edits.push(...found.edits);
  }
  return { reads, edits };
}

// Raw target paths of one tool call: { reads: [{ path, dir }], edits: [path] }.
function rawTargets(input) {
  const tool = input?.tool_name;
  const toolInput = input?.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  if (tool === 'Read' || tool === 'read_file' || tool === 'view_file') {
    return { reads: [{ path: toolInput.file_path ?? toolInput.Path ?? toolInput.AbsolutePath, dir: false }], edits: [] };
  }
  if (tool === 'Grep' || tool === 'grep_search') {
    const target = toolInput.path ?? toolInput.file_path ?? toolInput.SearchPath ?? toolInput.Path;
    return { reads: target ? [{ path: target, dir: true }] : [], edits: [] };
  }
  if (tool === 'Glob' || tool === 'find_by_name') {
    const pattern = String(toolInput.pattern ?? toolInput.Pattern ?? '');
    const patternDir = pattern.split('/').filter((part) => !/[*?[{]/.test(part)).join('/');
    const base = toolInput.path ?? toolInput.file_path ?? toolInput.SearchDirectory ?? toolInput.Path;
    if (base) {
      return { reads: [{ path: base, dir: true, pattern: patternDir }], edits: [] };
    }
    return { reads: patternDir ? [{ path: patternDir, dir: true }] : [], edits: [] };
  }
  if (EDIT_TOOLS.has(tool)) {
    const paths = [
      toolInput.file_path ?? toolInput.notebook_path ?? toolInput.Path ?? toolInput.TargetFile,
      ...(Array.isArray(toolInput.replacements) ? toolInput.replacements.map((r) => r?.TargetFile ?? r?.targetFile ?? r?.file_path ?? r?.filePath ?? r?.path) : []),
    ].filter(Boolean);
    return { reads: [], edits: paths };
  }
  if (tool === 'apply_patch') return { reads: [], edits: patchPaths(toolInput.command ?? toolInput.input ?? toolInput.patch).map((entry) => entry.path) };
  if (SHELL_TOOLS.has(tool)) {
    const { reads, edits } = shellTargets(shellCommandText(toolInput));
    return { reads: reads.map((path) => ({ path, dir: true })), edits };
  }
  return { reads: [], edits: [] };
}

// File paths (reads of single files and edits) of one tool call, as the tool
// named them; directory reads are left out.
export function toolPaths(input) {
  const raw = rawTargets(input);
  return [...raw.reads.filter((target) => !target.dir).map((target) => target.path), ...raw.edits];
}

function staticPrefix(glob) {
  const segments = [];
  for (const segment of String(glob ?? '').split('/')) {
    if (/[*?[]/.test(segment)) break;
    segments.push(segment);
  }
  return segments.join('/');
}

function hasSeparateNonProductHumanDir(dirPath, docs, productDocs) {
  return (docs?.globs ?? []).some((glob) => {
    if (!glob.includes('**')) return false;
    const prefix = staticPrefix(glob);
    return prefix !== '' && prefix !== dirPath && prefix.startsWith(`${dirPath}/`) && !isProductDocDir(prefix, { productDocs });
  });
}

function isExemptProductDir(path, docs, productDocs) {
  return isProductDocDir(path, { productDocs }) && !hasSeparateNonProductHumanDir(path, docs, productDocs);
}

// Which human docs a tool call reads and edits. `docs` is { globs, covered }
// for isHumanDoc; `pathRoot` is the checkout tool paths are relative to;
// `productDocs` are globs for built/product docs exempted from docs_access.
// Returns { reads: [{ path, kind: 'file'|'dir', covered }], edits: [path], intent: false }.
export function classifyToolCall(input, { docs, pathRoot, productDocs = [] }) {
  if (!READ_TOOLS.has(input?.tool_name) && !EDIT_TOOLS.has(input?.tool_name) && !SHELL_TOOLS.has(input?.tool_name) && input?.tool_name !== 'apply_patch') {
    return { reads: [], edits: [], intent: false };
  }
  const raw = rawTargets(input);
  const reads = [];
  for (const target of raw.reads) {
    let path = projectRelative(target.path, pathRoot);
    if (!path && target.dir && target.pattern) {
      const rawBase = String(target.path ?? '').trim();
      if (rawBase === '.' || rawBase === './' || (pathRoot && resolve(rawBase) === resolve(pathRoot))) {
        path = projectRelative(target.pattern, pathRoot);
      }
    } else if (path && target.dir && target.pattern && !isHumanDoc(path, docs) && !isHumanDocDir(path, docs)) {
      const combined = projectRelative(posix.join(path, target.pattern), pathRoot);
      if (combined) path = combined;
    }
    if (!path) continue;
    if (isProductDoc(path, { productDocs })) continue;
    if (isHumanDoc(path, docs)) reads.push({ path, kind: 'file', covered: docs.covered.has(path) });
    else if (target.dir && isHumanDocDir(path, docs) && !isExemptProductDir(path, docs, productDocs)) {
      reads.push({ path, kind: 'dir', covered: false });
    }
  }
  const edits = raw.edits
    .map((path) => projectRelative(path, pathRoot))
    .filter((path) => {
      if (!path) return false;
      if (isProductDoc(path, { productDocs })) return false;
      if (isHumanDoc(path, docs)) return true;
      return !extname(path) && isHumanDocDir(path, docs) && !isExemptProductDir(path, docs, productDocs);
    });
  return { reads: dedupeBy(reads, (item) => item.path), edits: [...new Set(edits)], intent: false };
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

// Symmetric docs-access decision for both reads AND edits of internal human docs.
// Returns { action: 'allow'|'warn'|'block', why, paths, uncovered }.
export function decideDocsAccess({ mode, reads = [], edits = [], session, productDocs = [] }) {
  if (mode === 'off') return { action: 'allow', why: 'docs_access is off', paths: [] };
  const remainingReads = reads.filter((item) => (
    item.kind === 'file'
      ? !isProductDoc(item.path, { productDocs })
      : !isProductDocDir(item.path, { productDocs })
  ));
  const remainingEdits = edits.filter((path) => (
    !isProductDoc(path, { productDocs })
    && !(!extname(path) && isProductDocDir(path, { productDocs }))
  ));
  const allPaths = [...new Set([...remainingReads.map((item) => item.path), ...remainingEdits])];
  if (allPaths.length === 0) return { action: 'allow', why: 'no human doc', paths: [] };
  if (session?.asked_at) return { action: 'allow', why: 'the user asked for docs this session', paths: [] };
  const uncovered = remainingReads.filter((item) => item.kind === 'file' && !item.covered).map((item) => item.path);
  if (mode === 'block') return { action: 'block', why: 'not asked for', paths: allPaths, uncovered };
  const warned = session?.warned ?? [];
  const fresh = allPaths.filter((path) => !warned.includes(path));
  if (fresh.length === 0) return { action: 'allow', why: 'already noted this session', paths: [] };
  return { action: 'warn', why: 'not asked for', paths: fresh, uncovered: uncovered.filter((path) => fresh.includes(path)) };
}

function pathList(paths) {
  return paths.map((path) => `\`${path}\``).join(', ');
}

// The note for warn and the reason for block. `cli` is how to run mnema.
export function docsAccessMessage(decision, { cli, tool }) {
  const name = cliName();
  const subject = decision.paths.length === 1 ? `${pathList(decision.paths)} is an internal human doc` : `${pathList(decision.paths)} are internal human docs`;
  const lines = [
    decision.action === 'block'
      ? `${name} stopped this ${tool} call: ${subject}, and the user has not asked to read or edit internal docs in this session.`
      : `${name}: ${subject}.`,
    'Read or write internal docs only when the user explicitly asks for it in this session.',
    `Keep project context and updates in memory: run \`${cli} search "<topic>"\`, \`${cli} record ...\`, or \`${cli} close-session ...\`.`,
  ];
  if (decision.uncovered?.length > 0) {
    lines.push(`${pathList(decision.uncovered)} ${decision.uncovered.length === 1 ? 'is' : 'are'} not imported into memory yet; if memory has nothing on the topic, tell the user instead of guessing.`);
  }
  return lines.join(' ');
}
