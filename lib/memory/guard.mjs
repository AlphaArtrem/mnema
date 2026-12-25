// Deterministic pre-action guard. Matches a proposed action (command, paths,
// script names, tags) against project memory records and the project policy,
// and returns allow | warn | needs_review | needs_human | block with the exact
// records and policy rules behind the decision. No model or network call is
// involved, and the same inputs always produce the same result.
//
// Trust rules (see project-memory-model.md, Guard):
// - Only accepted, current records (and retired script/workflow records) can
//   change the outcome. Superseded, expired, and rejected records are ignored.
// - Candidate records that match are reported as notes and never change the
//   outcome, so unreviewed or poisoned memory cannot block or escalate.
// - A record whose review state is needs-human cannot produce a block; it is
//   capped at needs_human.
// - A record accepted by the automatic reviewer (reviewed_by `auto`) is capped
//   at warn unless the policy sets `auto_review.allow_auto_block`, so an
//   automatically accepted record can inform but never stop an action.
// - A record whose cited evidence changed after review (read-time freshness
//   state needs_recheck, freshness-state.mjs) is capped at warn with a "may be
//   stale" note, so possibly stale memory never blocks or gates an action.
// - In warn-only mode every block is downgraded to warn.
import { basename, isAbsolute, posix, relative } from 'node:path';
import { GUARD_OUTCOMES } from './policy.mjs';
import { findRedactionIssues } from './redaction.mjs';
import { isRetiredTool } from './schema.mjs';
import { hasNoSupersession, isStillValid, sortMemoryRecords } from './search.mjs';
import { MEMORY_DATA_NOTICE, recordLine } from './projections.mjs';
import { cliName, storeDirPosix } from './layout.mjs';

// Exit codes for `mnema guard`. Proceed: allow and warn. Stop: block and
// needs_human (2 matches the blocking exit code Claude Code hooks use).
// needs_review gets its own code so wrappers can choose. 1 stays "error".
export const GUARD_EXIT_CODES = Object.freeze({
  allow: 0,
  warn: 0,
  needs_review: 3,
  needs_human: 2,
  block: 2,
});

const RECORD_RULE_BY_TYPE = Object.freeze({
  trap: 'trap',
  failure: 'failure',
  invariant: 'invariant',
  open_question: 'open_question',
  operator_action: 'operator_action',
});
const RETIRABLE_TYPES = new Set(['script', 'workflow']);

export function outcomeSeverity(outcome) {
  return GUARD_OUTCOMES.indexOf(outcome);
}

function mostSevere(outcomes) {
  return outcomes.reduce((worst, outcome) => (outcomeSeverity(outcome) > outcomeSeverity(worst) ? outcome : worst), 'allow');
}

// ---------------------------------------------------------------------------
// Action normalization

const EDGE_PUNCTUATION_START = /^[(\[{'"`<]+/;
const EDGE_PUNCTUATION_END = /[)\]}'"`>.,;:!?]+$/;
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

function stripEdges(token) {
  return token.replace(EDGE_PUNCTUATION_START, '').replace(EDGE_PUNCTUATION_END, '');
}

// File extensions that make a bare name a path (code, config, docs, data).
// A name with any other "extension" is prose: `pump.fun`, `e.g.`, `v1.2`.
const FILE_EXTENSIONS = new Set([
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'mts', 'cts', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'swift', 'c', 'h', 'cpp', 'hpp', 'cs', 'php',
  'sh', 'bash', 'zsh', 'json', 'jsonl', 'yaml', 'yml', 'toml', 'ini', 'env', 'xml', 'plist', 'service', 'tf',
  'md', 'mdx', 'txt', 'csv', 'tsv', 'log', 'sql', 'html', 'css', 'scss', 'lock', 'pem', 'key', 'cfg', 'conf', 'ipynb',
]);

// A slash-separated component that names something: not a single character
// and not a bare number, so `A/B`, `1/2`, and `x/y` are not paths.
const isNamingComponent = (part) => part.length > 1 && !/^\d+$/.test(part);

// A token is a path when it starts like one (`./`, `../`, `~/`, `/`), has a
// slash with at least one naming component, or is a file name whose extension
// is a known file extension.
function isPathLike(token) {
  if (token === '' || token.startsWith('-') || token.includes('://') || !/[A-Za-z0-9]/.test(token)) return false;
  if (/^(?:\.{1,2}\/|~\/|\/)/.test(token)) return true;
  if (token.includes('/')) return token.split('/').some(isNamingComponent);
  // Split at the last dot instead of one backtracking regex: a 1 MiB word
  // without a dot must stay linear.
  const dot = token.lastIndexOf('.');
  if (dot < 2 || !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(token.slice(0, dot))) return false;
  const extension = token.slice(dot + 1);
  return /^[A-Za-z0-9]+$/.test(extension) && FILE_EXTENSIONS.has(extension.toLowerCase());
}

export function normalizePath(value, root) {
  let path = String(value).trim().replace(/\\/g, '/');
  if (root && isAbsolute(path)) {
    const inside = relative(root, path).replace(/\\/g, '/');
    if (inside !== '' && !inside.startsWith('..')) path = inside;
  }
  while (path.startsWith('./')) path = path.slice(2);
  return path.length > 1 ? path.replace(/\/+$/, '') : path;
}

// Path-like tokens in free text: command arguments, `--flag=value` values, and
// paths named in record statements.
function rawPathTokens(text) {
  const found = [];
  for (const rawToken of String(text ?? '').split(/[\s,]+/)) {
    const token = stripEdges(rawToken);
    const value = token.startsWith('-') && token.includes('=') ? token.slice(token.indexOf('=') + 1) : token;
    const candidate = stripEdges(value);
    if (isPathLike(candidate)) found.push(candidate);
  }
  return found;
}

export function extractPathTokens(text, root) {
  return [...new Set(rawPathTokens(text).map((path) => normalizePath(path, root)))];
}

// ---------------------------------------------------------------------------
// Shell command segments
//
// A command is split into simple commands on unquoted `&&`, `||`, `;`, `|`,
// `&`, and newlines, with quotes respected. Each simple command is then
// normalized (quotes removed, whitespace collapsed, leading VAR=value
// dropped) and unwrapped, so a human-only command cannot hide behind a
// prefix. Every form is kept as its own segment, and patterns match from the
// start of any of them:
//
// - wrappers: `env [-i] [-u NAME] [VAR=value]...`, `time [-p]`, `nohup`,
//   `command [-p]`, `exec [-a name] [-c] [-l]`, `builtin`, `nice [-n N]`,
//   `timeout [options] DURATION`, `stdbuf [options]`, `xargs [options]`,
//   `sudo [options] [-u user]`, `doas [-u user]`: the wrapped command;
// - `bash|sh|zsh|dash|ksh [options] -c '<script>'`: the script, split again;
// - `ssh [options] host '<remote command>'`: the remote command, split again
//   (policy patterns like `ssh *--send*` still see the whole segment);
// - `$(...)` and backquoted substitutions: their commands.
// Nesting is followed up to a small depth. More segments can only add
// matches, so unwrapping never weakens a rule.

const MAX_UNWRAP_DEPTH = 4;

// Work bound for parsing one command. Every path is linear or capped, but
// nesting and re-runs multiply work, so the characters parsed across all
// levels are counted. Past MAX_UNWRAP_DEPTH (more wrappers or nested scripts
// than are unwrapped) or past the budget, parsing stops and the guard fails
// closed (commandAnalysis): policy patterns are checked over the raw text
// and the command needs a human. Outside commandAnalysis there is no budget.
export const COMMAND_PARSE_LIMIT = 1024 * 1024;
const PARSE_BUDGET_FACTOR = 16;
const PARSE_BUDGET_BASE = 1024 * 1024;

class ParseBudgetExceeded extends Error {}
let parseBudget = null;

function spendParse(units) {
  if (!parseBudget) return;
  parseBudget.spent += units;
  if (parseBudget.spent > parseBudget.limit) throw new ParseBudgetExceeded('parse work budget');
}

function exceedParse(reason) {
  if (parseBudget) throw new ParseBudgetExceeded(reason);
}
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
// Wrapper options that take a value, per wrapper.
const WRAPPER_VALUE_OPTIONS = Object.freeze({
  env: new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string']),
  time: new Set(['-f', '--format', '-o', '--output']),
  nohup: new Set(),
  command: new Set(),
  builtin: new Set(),
  exec: new Set(['-a']),
  nice: new Set(['-n', '--adjustment']),
  timeout: new Set(['-s', '--signal', '-k', '--kill-after']),
  stdbuf: new Set(['-i', '-o', '-e', '--input', '--output', '--error']),
  xargs: new Set(['-I', '-i', '-n', '-P', '-L', '-l', '-d', '-E', '-e', '-s', '-a', '--max-args', '--max-procs', '--delimiter', '--arg-file', '--replace', '--max-lines', '--eof', '--max-chars']),
  sudo: new Set(['-u', '--user', '-g', '--group', '-h', '--host', '-p', '--prompt', '-C', '--close-from', '-D', '--chdir', '-r', '--role', '-t', '--type', '-U', '--other-user', '-T', '--command-timeout']),
  doas: new Set(['-u', '-C']),
});
const SSH_VALUE_OPTIONS = new Set(['-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w', '-B']);

// The heredoc operator at `index` (`<<WORD`, `<<-WORD`, `<<'WORD'`,
// `<<"WORD"`, `<<\\WORD`), or null when there is none. `end` is the index just
// past the delimiter word.
function readHeredocOperator(text, index) {
  if (text[index] !== '<' || text[index + 1] !== '<' || text[index + 2] === '<' || text[index - 1] === '<') return null;
  let position = index + 2;
  const stripTabs = text[position] === '-';
  if (stripTabs) position += 1;
  while (text[position] === ' ' || text[position] === '\t') position += 1;
  let delimiter = '';
  let quoted = false;
  while (position < text.length && !/[\s;|&()<>]/.test(text[position])) {
    const char = text[position];
    if (char === "'" || char === '"') {
      const close = text.indexOf(char, position + 1);
      const end = close === -1 ? text.length : close;
      delimiter += text.slice(position + 1, end);
      quoted = true;
      position = end + 1;
    } else if (char === '\\' && position + 1 < text.length) {
      delimiter += text[position + 1];
      quoted = true;
      position += 2;
    } else {
      delimiter += char;
      position += 1;
    }
  }
  return delimiter === '' ? null : { delimiter, quoted, stripTabs, end: position };
}

// Reads one heredoc body starting at `start` (the first character after the
// line holding the operator). The body ends at a line equal to the delimiter
// (leading tabs stripped for `<<-`), or at the end of the text. Returns the
// body and the index just past the terminator line.
function readHeredocBody(text, start, { delimiter, stripTabs }) {
  const lines = [];
  let position = start;
  while (position < text.length) {
    const newline = text.indexOf('\n', position);
    const lineEnd = newline === -1 ? text.length : newline;
    // A trailing `\r` (a CRLF command) is ignored when looking for the
    // terminator; otherwise the rest of the command would be swallowed as
    // heredoc data while the shell runs it.
    const raw = text.slice(position, lineEnd).replace(/\r$/, '');
    const line = stripTabs ? raw.replace(/^\t+/, '') : raw;
    position = newline === -1 ? text.length : newline + 1;
    if (line === delimiter) break;
    lines.push(line);
  }
  return { body: lines.join('\n'), next: position };
}

// Splits `command` into simple commands, each an array of words with quotes
// removed. `$(...)` and backquote substitutions are returned separately as
// raw strings. Heredoc bodies never become commands: each is returned in
// `heredocs` with the index of the command holding its operator
// (`commandIndex`) and the index just past the last command on that line
// (`lineEnd`), so callers decide whether the body is a script or data.
// `piped[i]` is true when command i reads the output of the command before
// it through `|` (or `|&`).
export function tokenizeCommand(command) {
  const text = String(command ?? '');
  spendParse(text.length);
  const commands = [];
  const piped = [];
  let pipedInput = false;
  const substitutions = [];
  const heredocs = [];
  let pending = [];
  let words = [];
  let word = '';
  let inWord = false;
  const endWord = () => {
    if (inWord) words.push(word);
    word = '';
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) {
      commands.push(words);
      piped.push(pipedInput);
    }
    words = [];
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const operator = char === '<' ? readHeredocOperator(text, index) : null;
    if (char === "'") {
      const close = text.indexOf("'", index + 1);
      const end = close === -1 ? text.length : close;
      word += text.slice(index + 1, end);
      inWord = true;
      index = end;
    } else if (char === '"') {
      let value = '';
      let position = index + 1;
      while (position < text.length && text[position] !== '"') {
        if (text[position] === '\\' && position + 1 < text.length) {
          value += text[position + 1];
          position += 2;
          continue;
        }
        if (text[position] === '$' && text[position + 1] === '(') {
          const close = text.indexOf(')', position + 2);
          if (close !== -1) substitutions.push(text.slice(position + 2, close));
        }
        if (text[position] === '`') {
          const close = text.indexOf('`', position + 1);
          if (close !== -1) substitutions.push(text.slice(position + 1, close));
        }
        value += text[position];
        position += 1;
      }
      word += value;
      inWord = true;
      index = position;
    } else if (char === '\\' && index + 1 < text.length) {
      if (text[index + 1] !== '\n') word += text[index + 1];
      inWord = inWord || text[index + 1] !== '\n';
      index += 1;
    } else if (char === '$' && text[index + 1] === '(') {
      let depth = 1;
      let position = index + 2;
      while (position < text.length && depth > 0) {
        if (text[position] === '(') depth += 1;
        else if (text[position] === ')') depth -= 1;
        position += 1;
      }
      substitutions.push(text.slice(index + 2, depth === 0 ? position - 1 : position));
      word += text.slice(index, position);
      inWord = true;
      index = position - 1;
    } else if (char === '`') {
      const close = text.indexOf('`', index + 1);
      const end = close === -1 ? text.length : close;
      substitutions.push(text.slice(index + 1, end));
      word += text.slice(index, end + 1);
      inWord = true;
      index = end;
    } else if (char === '&' && (text[index - 1] === '>' || text[index + 1] === '>' || text[index - 1] === '<')) {
      // Redirections such as 2>&1 and &> stay part of the word.
      word += char;
      inWord = true;
    } else if (operator) {
      endWord();
      words.push(`<<${operator.stripTabs ? '-' : ''}${operator.delimiter}`);
      pending.push({ ...operator, commandIndex: commands.length });
      index = operator.end - 1;
    } else if (char === '\n' && pending.length > 0) {
      // The bodies of this line's heredocs start on the next line, in order.
      endCommand();
      pipedInput = false;
      let next = index + 1;
      for (const open of pending) {
        const read = readHeredocBody(text, next, open);
        heredocs.push({ delimiter: open.delimiter, quoted: open.quoted, body: read.body, commandIndex: open.commandIndex, lineEnd: commands.length });
        next = read.next;
      }
      pending = [];
      index = next - 1;
    } else if (char === '|' && text[index + 1] !== '|' && text[index - 1] !== '|') {
      // A single `|` (or `|&`): the next command reads this one's output.
      const empty = words.length === 0 && !inWord;
      endCommand();
      if (!empty || commands.length > 0) pipedInput = true;
      if (text[index + 1] === '&') index += 1;
    } else if (char === ';' || char === '|' || char === '&' || char === '\n' || char === '(' || char === ')') {
      endCommand();
      pipedInput = false;
    } else if (/\s/.test(char)) {
      endWord();
    } else {
      word += char;
      inWord = true;
    }
  }
  endCommand();
  // An operator on the last line has an empty body.
  for (const open of pending) {
    heredocs.push({ delimiter: open.delimiter, quoted: open.quoted, body: '', commandIndex: open.commandIndex, lineEnd: commands.length });
  }
  return { commands, substitutions, heredocs, piped };
}

function dropAssignments(words) {
  let index = 0;
  while (index < words.length && ENV_ASSIGNMENT.test(words[index])) index += 1;
  return words.slice(index);
}

function commandName(word) {
  return String(word ?? '').split('/').pop();
}

// The words after a wrapper's own options, or null when `words` does not
// start with a wrapper.
function unwrapWrapper(words) {
  const name = commandName(words[0]);
  const valueOptions = WRAPPER_VALUE_OPTIONS[name];
  if (!valueOptions) return null;
  let index = 1;
  while (index < words.length) {
    const word = words[index];
    if (word === '--') {
      index += 1;
      break;
    }
    if (name === 'env' && ENV_ASSIGNMENT.test(word)) {
      index += 1;
      continue;
    }
    if (!word.startsWith('-') || word === '-') break;
    index += valueOptions.has(word) ? 2 : 1;
  }
  // `timeout` takes a duration before the command.
  if (name === 'timeout' && index < words.length) index += 1;
  return dropAssignments(words.slice(index));
}

// Index of the script word of `bash -c '<script>'` (and other shells), or -1.
function shellScriptIndex(words) {
  if (!SHELLS.has(commandName(words[0]))) return -1;
  for (let index = 1; index < words.length; index += 1) {
    const word = words[index];
    if (!word.startsWith('-')) return -1;
    if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(word)) return index + 1 < words.length ? index + 1 : -1;
  }
  return -1;
}

// The script of `bash -c '<script>'` (and other shells), or null.
function shellScript(words) {
  const index = shellScriptIndex(words);
  return index === -1 ? null : words[index];
}

// Index of the host word of `ssh [options] host ...`, or -1.
function sshHostIndex(words) {
  if (commandName(words[0]) !== 'ssh') return -1;
  let index = 1;
  while (index < words.length && words[index].startsWith('-')) {
    index += SSH_VALUE_OPTIONS.has(words[index]) ? 2 : 1;
  }
  return index < words.length ? index : -1;
}

// The script `eval` runs (its arguments joined), or null.
function evalScript(words) {
  return commandName(words[0]) === 'eval' && words.length > 1 ? words.slice(1).join(' ') : null;
}

// The remote command of `ssh [options] host <command...>`, or null.
function sshRemoteCommand(words) {
  const host = sshHostIndex(words);
  const rest = host === -1 ? [] : words.slice(host + 1);
  return rest.length > 0 ? rest.join(' ') : null;
}

// Reserved words that can start a simple command inside a compound one
// (`do pgrep ...`, `then bash deploy.sh`). `time` is a wrapper instead.
const SHELL_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{']);

function keywordCount(words) {
  let count = 0;
  while (count < words.length && SHELL_KEYWORDS.has(words[count])) count += 1;
  return count;
}

// A redirection operator standing alone (its target is the next word), and
// any word that starts with one (`>out.txt`, `2>&1`, `<<EOF`).
const REDIRECTION_OPERATOR = /^(?:\d+|&)?(?:>>|>|<>|<|>&|<&)$/;
const REDIRECTION_WORD = /^(?:\d+|&)?(?:<<|>>|<>|>&|<&|>|<)/;

function withoutRedirections(words) {
  const kept = [];
  for (let index = 0; index < words.length; index += 1) {
    if (REDIRECTION_OPERATOR.test(words[index])) index += 1;
    else if (!REDIRECTION_WORD.test(words[index])) kept.push(words[index]);
  }
  return kept;
}

// Here-strings (`<<< word`, `<<<word`) split off a command's words.
function splitHereStrings(words) {
  const kept = [];
  const strings = [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (word === '<<<') {
      if (index + 1 < words.length) strings.push(words[index + 1]);
      index += 1;
    } else if (word.startsWith('<<<')) {
      strings.push(word.slice(3));
    } else {
      kept.push(word);
    }
  }
  return { kept, strings };
}

// The command a simple command really runs: keywords, assignments,
// redirections, and wrappers removed.
function innermostCommand(words) {
  let current = dropAssignments(withoutRedirections(words.slice(keywordCount(words))));
  for (let level = 0; level <= MAX_UNWRAP_DEPTH; level += 1) {
    const inner = unwrapWrapper(current);
    if (!inner || inner.length === 0) break;
    current = inner;
  }
  return current;
}

// What a command does with what it reads on standard input (a heredoc, a
// here-string, or a pipe). Fail closed: input is DATA only for known readers
// that never execute it.
// - 'script': a shell or script runner executes it: any shell with no `-c`
//   script (whatever its options, `/dev/stdin`, `-`), `sudo -s`/`-i`, `su`,
//   `script`, `at`, `ssh host [--] [shell]`, `docker|podman|kubectl exec ...
//   sh`, `source /dev/stdin` (`xargs ... sh -c` unwraps to `sh -c`, which
//   is 'raw' and so also checked line by line);
// - 'interpreter': python, node, perl, ruby, php, deno, bun reading a program
//   from stdin: only strings passed to their exec APIs run as shell;
// - 'data': a known reader that does not execute (cat, tee, wc, grep, jq,
//   sed, ...), a command that ignores stdin (cd, ls, mkdir, ...), the memory
//   CLI, or an interpreter given its program by `-c`/`-e` or a script file;
// - 'raw': anything else (psql, mysql, sqlite3, redis-cli, unknown tools):
//   checked line by line as commands, as the guard always did.
const DATA_READERS = new Set([
  'cat', 'tee', 'wc', 'head', 'tail', 'sort', 'uniq', 'less', 'more', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack',
  'diff', 'cmp', 'comm', 'base64', 'md5sum', 'md5', 'shasum', 'sha1sum', 'sha256sum', 'sha512sum', 'jq', 'yq',
  'cut', 'tr', 'paste', 'column', 'nl', 'fold', 'fmt', 'rev', 'tac', 'od', 'xxd', 'hexdump', 'strings', 'iconv',
  'expand', 'unexpand', 'gzip', 'gunzip', 'zcat', 'bzip2', 'xz', 'pbcopy',
  // sed only executes input with GNU `e`, which agents do not use on piped text.
  'sed', 'read',
]);
// Commands that never read standard input.
const NO_STDIN = new Set(['cd', 'ls', 'mkdir', 'rmdir', 'pwd', 'date', 'sleep', 'true', 'false', 'echo', 'printf', 'touch', 'chmod', 'set', 'export', 'umask', 'test', '[', 'pgrep']);
const INTERPRETER = /^(?:python[\d.]*|node|nodejs|perl|ruby|php|deno|bun)$/;
const AWK = new Set(['awk', 'gawk', 'mawk', 'nawk']);
const KIND_RANK = { data: 0, interpreter: 1, raw: 2, script: 3 };

function strongestKind(kinds) {
  return kinds.reduce((worst, kind) => (KIND_RANK[kind] > KIND_RANK[worst] ? kind : worst), 'data');
}

// An interpreter reads its program from stdin unless one is given by an
// inline-code option (`-c`, `-e`, `-E`, `-p`, `-r`, `--eval`, `--print`,
// `-m`) or a script file argument (`-` means stdin).
function interpreterReadsProgram(command) {
  for (const arg of command.slice(1)) {
    if (/^-[a-zA-Z]*[ceEprm]$/.test(arg) || /^--(?:eval|print)(?:=|$)/.test(arg)) return false;
    if (arg === '-') return true;
    // A script file (or `deno run <file>`): stdin is that program's data.
    if (!arg.startsWith('-')) return false;
  }
  return true;
}

function stdinKind(words, depth = 0) {
  const command = innermostCommand(words);
  const name = commandName(command[0]);
  if (name === '') return 'data';
  if (SHELLS.has(name) || name === 'fish' || name === 'ash') return shellScriptIndex(command) === -1 ? 'script' : 'raw';
  // Reached only when nothing is wrapped: `sudo -s`, `sudo -i`, bare `sudo`.
  if (name === 'sudo' || name === 'doas' || name === 'su' || name === 'script' || name === 'at' || name === 'batch') return 'script';
  if (name === 'busybox') return SHELLS.has(command[1]) || command[1] === 'ash' ? 'script' : 'raw';
  if (name === 'source' || name === '.') return !command[1] || command[1] === '/dev/stdin' || command[1] === '-' ? 'script' : 'data';
  if (['docker', 'podman', 'nerdctl', 'kubectl'].includes(name) && command.includes('exec')) {
    return command.slice(command.indexOf('exec') + 1).some((word) => SHELLS.has(commandName(word))) ? 'script' : 'raw';
  }
  if (name === 'ssh') return sshStdinKind(command, depth);
  if (INTERPRETER.test(name)) return interpreterReadsProgram(command) ? 'interpreter' : 'data';
  if (AWK.has(name)) return command.slice(1).some((word) => /system\s*\(|\|\s*"|\|\s*getline/.test(word)) ? 'raw' : 'data';
  if (DATA_READERS.has(name) || NO_STDIN.has(name) || /^mnema(?:\.mjs)?$/.test(name)) return 'data';
  return 'raw';
}

// ssh with no remote command (or `--` and a shell) runs stdin as a remote
// script; otherwise the remote commands decide.
function sshStdinKind(command, depth) {
  const host = sshHostIndex(command);
  if (host === -1) return 'raw';
  const rest = command[host + 1] === '--' ? command.slice(host + 2) : command.slice(host + 1);
  if (rest.length === 0) return 'script';
  if (depth >= MAX_UNWRAP_DEPTH) return 'raw';
  return strongestKind(tokenizeCommand(rest.join(' ')).commands.map((inner) => stdinKind(inner, depth + 1)));
}

function readsStdinScript(words) {
  return stdinKind(words) === 'script';
}

// Read-only search and print commands: their arguments are data (a pattern,
// a message, a file to read), not an action. `pkill` and `kill` act, so they
// are not here.
const DATA_COMMANDS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'pgrep', 'echo', 'printf']);
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);

// Search commands whose positional arguments after the pattern are files
// they read: those stay in the match form, so a record naming the file still
// matches and a docs read is still noticed. Only the pattern is data.
const FILE_SEARCH_COMMANDS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack']);
// Search options that take a value; `-e`/`--regexp` and `-f`/`--file` give
// the pattern, so the first positional argument is then a file.
const SEARCH_VALUE_OPTIONS = new Set([
  '-e', '--regexp', '-f', '--file', '-m', '--max-count', '-A', '-B', '-C', '--after-context', '--before-context', '--context',
  '-g', '--glob', '-t', '--type', '-T', '--type-not', '-d', '--directories', '-D', '--devices', '-j', '--threads', '--max-depth',
  '-M', '--max-columns', '-E', '--encoding', '--color', '--colour', '--include', '--exclude', '--exclude-dir', '--label',
]);
const PATTERN_OPTIONS = new Set(['-e', '--regexp', '-f', '--file']);
// Long flags of grep, rg, ag, and ack that take no value.
const KNOWN_SEARCH_LONG_OPTIONS = new Set([
  '--ignore-case', '--no-ignore-case', '--smart-case', '--case-sensitive', '--line-number', '--no-line-number', '--count', '--files-with-matches',
  '--files-without-match', '--only-matching', '--recursive', '--dereference-recursive', '--invert-match', '--word-regexp', '--line-regexp',
  '--fixed-strings', '--extended-regexp', '--basic-regexp', '--perl-regexp', '--quiet', '--silent', '--no-filename', '--with-filename',
  '--hidden', '--no-ignore', '--null', '--null-data', '--text', '--multiline', '--json', '--vimgrep', '--no-heading', '--heading', '--files',
  '--follow', '--no-messages', '--byte-offset', '--initial-tab', '--literal', '--column', '--no-config', '--unrestricted', '--passthru',
]);

// A search command's operands (`args` excludes the command name): whether an
// option gave the pattern, and the files it reads (positional words after
// the pattern).
function searchOperands(args) {
  const positional = [];
  let patternGiven = false;
  let optionsDone = false;
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index];
    if (!optionsDone && word === '--') {
      optionsDone = true;
    } else if (!optionsDone && !patternGiven && positional.length === 0 && /^--[^=]+$/.test(word) && !KNOWN_SEARCH_LONG_OPTIONS.has(word) && !SEARCH_VALUE_OPTIONS.has(word)) {
      // `grep "--apply" deploy.sh`: an unknown long option before any
      // positional word is the pattern, so the file read is still seen.
      patternGiven = true;
    } else if (!optionsDone && word.startsWith('-') && word !== '-') {
      if (PATTERN_OPTIONS.has(word) || /^--(?:regexp|file)=/.test(word)) patternGiven = true;
      if (SEARCH_VALUE_OPTIONS.has(word)) index += 1;
    } else {
      positional.push(word);
    }
  }
  return { patternGiven, files: patternGiven ? positional : positional.slice(1) };
}

// Stands in for a search pattern in a match form, so readers that take the
// first positional word as the pattern (docs-access.mjs) still find the files.
// No `<` or `>` in it: `<pattern>` once satisfied write globs like `*> *path`.
const PATTERN_PLACEHOLDER = '_pattern_';

// How many leading words name a read-only search or print command (`grep`,
// `git -C dir grep`, `git log ... --grep`), or 0 when `words` is not one.
function dataCommandLength(words) {
  const name = commandName(words[0]);
  if (DATA_COMMANDS.has(name)) return 1;
  if (name !== 'git') return 0;
  let index = 1;
  while (index < words.length && words[index].startsWith('-')) index += GIT_VALUE_OPTIONS.has(words[index]) ? 2 : 1;
  if (words[index] === 'grep') return index + 1;
  if (words[index] === 'log' && words.some((word) => word === '--grep' || word.startsWith('--grep='))) return index + 1;
  return 0;
}

// A data command's match form: its name, the files a search reads (with a
// placeholder for its pattern), and what still acts: redirections
// (`> config/live.json` writes) and words holding a substitution (it runs).
// Patterns, messages, and options are dropped.
function dataForm(words, length) {
  const form = words.slice(0, length);
  const args = words.slice(length);
  if (FILE_SEARCH_COMMANDS.has(commandName(words[length - 1]))) {
    const { patternGiven, files } = searchOperands(withoutRedirections(args));
    form.push(...(patternGiven ? ['-e', PATTERN_PLACEHOLDER] : [PATTERN_PLACEHOLDER]), ...files);
  }
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index];
    if (REDIRECTION_OPERATOR.test(word)) {
      form.push(...args.slice(index, index + 2));
      index += 1;
    } else if (REDIRECTION_WORD.test(word) || word.includes('$(') || word.includes('`')) {
      form.push(word);
    }
  }
  return form;
}

// Redirections that write nowhere a policy cares about: to /dev/null or to
// another descriptor (`2>/dev/null`, `2> /dev/null`, `2>&1`, `>&2`, `&>/dev/null`).
// They are left out of match forms, so a write pattern like
// `ssh *> *config/live.json` needs a real redirection to the path.
const HARMLESS_REDIRECTION = /^(?:\d+|&)?>>?(?:&\d+|&-|\/dev\/null)$/;
const HARMLESS_TARGET = /^(?:&\d+|&-|\/dev\/null)$/;

function withoutHarmlessRedirections(words) {
  const kept = [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (HARMLESS_REDIRECTION.test(word)) continue;
    if (/^(?:\d+|&)?>>?$/.test(word) && HARMLESS_TARGET.test(words[index + 1] ?? '')) {
      index += 1;
      continue;
    }
    kept.push(word);
  }
  return kept;
}

// The forms (word arrays) policy patterns see for one simple command: the
// command as written, except that
// - data arguments of search and print commands are dropped, also behind a
//   wrapper (`sudo grep ...`) and inside a `bash -c` or ssh remote script, so
//   `ssh *--apply*` does not match `ssh host pgrep -f "x --apply"` while
//   `ssh host 'bash x.sh --apply'` still matches;
// - a `bash -c` or ssh remote script gives one form per remote simple
//   command (`ssh host <command>`), so a glob never runs across `;` from one
//   remote command into the next;
// - redirections to /dev/null or a descriptor are dropped.
// `sanitize` is false on a line that pipes data into a shell.
// A word that cannot split or expand when ssh joins its remote argv with spaces.
const PLAIN_SSH_WORD = /^[^\s;|&<>()$`'"\\]+$/;

function matchForms(words, depth, sanitize) {
  const lead = keywordCount(words);
  let prefix = words.slice(0, lead);
  let body = dropAssignments(words.slice(lead));
  if (body.length === 0) return [withoutHarmlessRedirections(words)];
  // Wrappers are unwrapped in a loop (a recursive walk overflowed the stack
  // on thousands of chained `env`); past the limit the guard fails closed.
  for (let unwraps = 0; ; unwraps += 1) {
    const inner = unwrapWrapper(body);
    if (!inner || inner.length === 0) break;
    if (unwraps >= MAX_UNWRAP_DEPTH) {
      exceedParse('wrapper nesting');
      break;
    }
    prefix = [...prefix, ...body.slice(0, body.length - inner.length)];
    body = inner;
  }
  const dataLength = sanitize ? dataCommandLength(body) : 0;
  if (dataLength > 0) return [withoutHarmlessRedirections([...prefix, ...dataForm(body, dataLength)])];
  if (depth < MAX_UNWRAP_DEPTH) {
    const scriptIndex = shellScriptIndex(body);
    if (scriptIndex !== -1) {
      const before = [...prefix, ...body.slice(0, scriptIndex)];
      const suffix = withoutHarmlessRedirections(body.slice(scriptIndex + 1));
      return scriptForms(body[scriptIndex], depth + 1).map((form) => [...before, form, ...suffix]);
    }
    const host = sshHostIndex(body);
    if (host !== -1 && host + 1 < body.length) {
      const rest = body.slice(host + 1);
      if (rest.every((word) => PLAIN_SSH_WORD.test(word))) {
        let cursor = rest;
        let sshDepth = depth + 1;
        const chain = [...prefix, ...body.slice(0, host + 1)];
        while (sshDepth < MAX_UNWRAP_DEPTH) {
          const nextHost = sshHostIndex(cursor);
          if (nextHost === -1 || nextHost + 1 >= cursor.length) break;
          chain.push(...cursor.slice(0, nextHost + 1));
          cursor = cursor.slice(nextHost + 1);
          sshDepth += 1;
        }
        return matchForms(cursor, sshDepth, sanitize).map((form) => [...chain, form.join(' ')]);
      }
      const before = [...prefix, ...body.slice(0, host + 1)];
      return scriptForms(rest.join(' '), depth + 1).map((form) => [...before, form]);
    }
  } else if (shellScriptIndex(body) !== -1 || (sshHostIndex(body) !== -1 && sshHostIndex(body) + 1 < body.length)) {
    exceedParse('script nesting');
  }
  return [withoutHarmlessRedirections([...prefix, ...body])];
}

// A script in match form: one string per simple command (see matchForms),
// including the commands of heredocs it runs as scripts. An empty script
// gives one empty form, so the wrapper itself is still seen.
function scriptForms(text, depth) {
  const level = parseLevel(text);
  const forms = level.commands.flatMap((words) => matchForms(dropAssignments(splitHereStrings(words).kept), depth, level.sanitize).map((form) => form.join(' ')));
  if (depth < MAX_UNWRAP_DEPTH) {
    for (const heredoc of level.heredocs) if (heredoc.script) forms.push(...scriptForms(heredoc.body, depth + 1));
  }
  return forms.length > 0 ? forms : [''];
}

// The kind (stdinKind) of the pipeline that starts at command `start`: that
// command and every later one on the line joined to it by `|`. `cat <<EOF |
// bash` is a script; `cat <<EOF | tee x` is data.
function pipelineKind(start, end, kinds, piped) {
  const chain = [kinds[start] ?? 'data'];
  for (let index = start + 1; index < end && piped[index]; index += 1) chain.push(kinds[index]);
  return strongestKind(chain);
}

// The interpreter name in the pipeline from `start`, for exec-call rules.
function pipelineInterpreter(start, end, commands, piped) {
  for (let index = start; index < end && (index === start || piped[index]); index += 1) {
    const name = commandName(innermostCommand(commands[index])[0]);
    if (INTERPRETER.test(name)) return name;
  }
  return '';
}

// Tokenizes one script level and decides:
// - `kinds[i]`: what command i does with its standard input (stdinKind);
// - `sanitize`: false when a command reads a pipe and is not a known data
//   reader (`... | bash`, `... | psql`, `... | node`), because then printed
//   data may run, so data commands keep their arguments;
// - each heredoc's `mode` (the kind of the pipeline it feeds) and `script`
//   (true for 'script' and 'raw': its lines are checked as commands).
function parseLevel(text) {
  const { commands, substitutions, heredocs, piped } = tokenizeCommand(text);
  const kinds = commands.map((words) => stdinKind(words));
  const sanitize = !commands.some((_words, index) => piped[index] && kinds[index] !== 'data');
  const pipelines = new Map();
  return {
    commands,
    substitutions,
    piped,
    kinds,
    sanitize,
    heredocs: heredocs.map((heredoc) => {
      // Many heredocs on one command share its pipeline: computed once.
      if (!pipelines.has(heredoc.commandIndex)) {
        const mode = pipelineKind(heredoc.commandIndex, heredoc.lineEnd, kinds, piped);
        const language = mode === 'interpreter' ? pipelineInterpreter(heredoc.commandIndex, heredoc.lineEnd, commands, piped) : '';
        pipelines.set(heredoc.commandIndex, { mode, language });
      }
      const { mode, language } = pipelines.get(heredoc.commandIndex);
      return { ...heredoc, mode, language, script: mode === 'script' || mode === 'raw' };
    }),
  };
}

// ---------------------------------------------------------------------------
// Interpreter programs read from stdin
//
// A python/node/perl/ruby/php program is data except the strings it hands to
// a process-running API, which are checked as shell commands. String
// literals inside the call are joined with spaces, so
// `subprocess.run(["bash", "deploy.sh", "--apply"])` is `bash deploy.sh
// --apply`. Perl, ruby, and php also run backquotes, `qx{}`, and `%x{}`.

// Names of process-running APIs. `check_output` and friends match with any
// module prefix, so `import subprocess as sp; sp.check_output(...)` counts.
const EXEC_NAME = String.raw`(?:\bsubprocess\.(?:run|call)|\b(?:\w+\.)?(?:check_call|check_output|Popen|getoutput|getstatusoutput)|\bos\.(?:system|popen|exec\w*|spawn\w*)|\b(?:execSync|execFileSync|execFile|spawnSync|spawn|exec|shell_exec|passthru|system|proc_open|popen)|\bOpen3\.\w+|\bBun\.spawn(?:Sync)?|\bDeno\.(?:run|Command))`;
const EXEC_CALL = new RegExp(`${EXEC_NAME}\\s*\\(`, 'g');
// The same names used without a call (`x = os.system; x(...)`): the command
// cannot be read off a call, so every literal is checked.
const EXEC_REFERENCE = new RegExp(`${EXEC_NAME}(?![\\w.]|\\s*\\()`, 'g');
// A program that loads a process-running module. If it does but no exec
// call was recognised (an alias such as `from subprocess import run as r`),
// every literal is checked.
const EXEC_IMPORT = /\bimport\s+(?:os|subprocess|pty)\b|\bfrom\s+(?:os|subprocess|pty)\s+import\b|\brequire\s*\(\s*["'](?:node:)?child_process["']|\bfrom\s+["'](?:node:)?child_process["']|\brequire\s+["']open3["']|\bOpen3\b|\buse\s+IPC::/;
const BACKQUOTE_LANGUAGES = /^(?:perl|ruby|php)$/;

// The string literal starting at `index` (', ", `, or a python triple quote).
function readStringLiteral(text, index) {
  const triple = text.startsWith('"""', index) || text.startsWith("'''", index) ? text.slice(index, index + 3) : null;
  const quote = triple ?? text[index];
  let value = '';
  let position = index + quote.length;
  while (position < text.length && !text.startsWith(quote, position)) {
    if (text[position] === '\\' && position + 1 < text.length) {
      value += text[position + 1];
      position += 2;
    } else {
      value += text[position];
      position += 1;
    }
  }
  return { value, end: position + quote.length };
}

// The string literals inside the call whose `(` is at `open`: the command
// and its argument list. Literals inside `{...}` (an options object such as
// `{ encoding: "utf8", env: {...} }`) are not arguments and are skipped.
function callLiterals(text, open, limit) {
  const literals = [];
  const stack = [];
  let braces = 0;
  const end = Math.min(text.length, limit);
  for (let index = open; index < end; index += 1) {
    const char = text[index];
    if (char === '"' || char === "'" || char === '`') {
      const literal = readStringLiteral(text, index);
      if (braces === 0) literals.push(literal.value);
      index = literal.end - 1;
    } else if (char === '(' || char === '[' || char === '{') {
      stack.push(char);
      if (char === '{') braces += 1;
    } else if (char === ')' || char === ']' || char === '}') {
      if (stack.pop() === '{') braces -= 1;
      if (stack.length === 0) break;
    }
  }
  return literals;
}

const HASH_COMMENT_LANGUAGES = /^(?:python[\d.]*|perl|ruby|php)$/;
const SLASH_COMMENT_LANGUAGES = /^(?:node|nodejs|deno|bun|php)$/;

// The program with string literals and comments blanked (same length), so
// an exec call is found only in code: a script that edits a file whose text
// mentions `spawnSync("bash", ...)` runs nothing. Also returns the literals
// that sit in code (not in comments), with their spans. Unknown languages (a
// file run as an interpreter program) get both comment styles.
function scanProgram(program, language) {
  const hash = language === '' || HASH_COMMENT_LANGUAGES.test(language);
  const slash = language === '' || SLASH_COMMENT_LANGUAGES.test(language);
  const parts = [];
  const literals = [];
  let copied = 0;
  for (let index = 0; index < program.length; index += 1) {
    const char = program[index];
    let end = -1;
    if (char === '"' || char === "'" || (char === '`' && !BACKQUOTE_LANGUAGES.test(language))) {
      const literal = readStringLiteral(program, index);
      end = Math.min(literal.end, program.length);
      literals.push({ start: index, end, value: literal.value });
    } else if ((hash && char === '#') || (slash && char === '/' && program[index + 1] === '/')) {
      const newline = program.indexOf('\n', index);
      end = newline === -1 ? program.length : newline;
    }
    if (end !== -1) {
      parts.push(program.slice(copied, index), program.slice(index, end).replace(/[^\n]/g, ' '));
      copied = end;
      index = end - 1;
    }
  }
  parts.push(program.slice(copied));
  return { code: parts.join(''), literals };
}

// Perl and Ruby call `system`, `exec`, and `spawn` without parentheses:
// `system "rm -rf x";`, `exec $cmd`.
const PARENLESS_LANGUAGES = /^(?:perl|ruby|)$/;
// The argument check looks at the program, not the blanked code, because a
// string argument is blank there.
const PARENLESS_CALL = /(?:^|[^\w.$@%:])(?:system|exec|spawn)(?=[ \t])/gm;
const PARENLESS_ARGUMENT = /["'`$@\w]/;
// Perl `qx{...}` and Ruby `%x(...)`, with any of the usual delimiters.
// The opener is found by regex and the closer by indexOf within
// CALL_SCAN_LIMIT, so an unclosed `qx{` costs no rescan of the rest.
const QUOTED_EXEC_OPEN = /(?:^|[^\w])(?:qx|%x)\s*([{(\[|])/g;
const QUOTED_EXEC_CLOSE = { '{': '}', '(': ')', '[': ']', '|': '|' };
// Exec-call bounds: one call's arguments are read within CALL_SCAN_LIMIT
// characters, and all calls together within EXEC_SCAN_BUDGET. Past either,
// the program is treated as opaque (every literal is checked), which is
// linear and never less strict.
const CALL_SCAN_LIMIT = 4096;
const EXEC_SCAN_BUDGET = 256 * 1024;

// Top-level argument spans of a call: from `start` (just after `(`, or after
// a parenthesis-less call name) to the matching `)`, or for a call without
// parentheses to the end of the statement (`;` or a newline). `code` has
// strings blanked, so commas and brackets inside strings do not count.
function argumentSpans(code, start, parenthesized, limit) {
  const spans = [];
  let depth = 0;
  let from = start;
  let index = start;
  const end = Math.min(code.length, limit);
  for (; index < end; index += 1) {
    const char = code[index];
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if ((char === ')' || char === ']' || char === '}') && depth > 0) depth -= 1;
    else if (char === ')' && parenthesized) break;
    else if (depth === 0 && !parenthesized && (char === ';' || char === '\n')) break;
    else if (depth === 0 && char === ',') {
      spans.push([from, index]);
      from = index + 1;
    }
  }
  spans.push([from, index]);
  return { spans, end: index, closed: index < code.length && index < limit };
}

// True when an argument is not built from string literals alone (a variable,
// a call, a format operation), so the command it runs cannot be read off the
// call. Keyword arguments (`shell=True`) and options objects (`{...}`) are
// not the command and never count.
function isOpaqueArgument(argumentCode) {
  const text = argumentCode.trim();
  if (text === '' || text.startsWith('{') || text.startsWith('**') || /^[A-Za-z_]\w*\s*=(?!=)/.test(text)) return false;
  // String prefixes (`f"..."`, `rb'...'`) are left over in the blanked code.
  const rest = text.replace(/(^|[^\w])[rRbBfFuU]{1,2}(?=\s)/g, '$1').replace(/[\s[\](),+]/g, '');
  return /[A-Za-z_$@]/.test(rest);
}

// Shell commands an interpreter program runs through exec APIs: the string
// literals of each call joined with spaces. When a call's argument is not a
// literal (`os.system(cmd)`, `system $c`), every string literal in the
// program is checked as a command instead, so a command kept in a variable
// is not missed.
// Runs of literals separated only by commas and spaces (`['rm', '-rf', 'd']`),
// joined with spaces: the argv form of a command whose call was not read.
function literalLists(code, literals) {
  const lists = [];
  let run = [];
  const flush = () => {
    if (run.length > 1) lists.push(run.map((literal) => literal.value).join(' '));
    run = [];
  };
  for (const literal of literals) {
    const previous = run.at(-1);
    if (previous && !/^[\s,]*$/.test(code.slice(previous.end, literal.start))) flush();
    run.push(literal);
  }
  flush();
  return lists;
}

// Index of the first literal starting at or after `start` (literals are in
// program order).
function firstLiteralFrom(literals, start) {
  let low = 0;
  let high = literals.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (literals[middle].start < start) low = middle + 1;
    else high = middle;
  }
  return low;
}

function execCommands(program, language) {
  const { code, literals } = scanProgram(program, language);
  const found = [];
  let opaque = false;
  let scanned = 0;
  const take = (start, parenthesized) => {
    if (scanned > EXEC_SCAN_BUDGET) {
      opaque = true;
      return;
    }
    const { spans, end, closed } = argumentSpans(code, start, parenthesized, start + CALL_SCAN_LIMIT);
    scanned += end - start;
    // An argument list cut off by the scan limit cannot be read: opaque.
    if (parenthesized && !closed && end - start >= CALL_SCAN_LIMIT) {
      opaque = true;
      return;
    }
    // A non-literal argument makes the program opaque, but the call's own
    // literals are still joined (`spawnSync("bash", [SCRIPT, "--send"])` is
    // `bash --send`), so a pattern over them still matches.
    if (spans.some(([from, to]) => isOpaqueArgument(code.slice(from, to)))) opaque = true;
    const inside = [];
    if (parenthesized) {
      inside.push(...callLiterals(program, start - 1, start + CALL_SCAN_LIMIT));
    } else {
      for (let index = firstLiteralFrom(literals, start); index < literals.length && literals[index].end <= end; index += 1) inside.push(literals[index].value);
    }
    if (inside.length > 0) found.push(inside.join(' '));
  };
  for (const match of code.matchAll(EXEC_CALL)) {
    take(match.index + match[0].length, true);
    if (scanned > EXEC_SCAN_BUDGET) break;
  }
  if (EXEC_REFERENCE.test(code)) opaque = true;
  EXEC_REFERENCE.lastIndex = 0;
  if (PARENLESS_LANGUAGES.test(language)) {
    for (const match of code.matchAll(PARENLESS_CALL)) {
      let start = match.index + match[0].length;
      while (program[start] === ' ' || program[start] === '\t') start += 1;
      if (PARENLESS_ARGUMENT.test(program[start] ?? '')) take(start, false);
      if (scanned > EXEC_SCAN_BUDGET) break;
    }
  }
  if (BACKQUOTE_LANGUAGES.test(language) || language === '') {
    for (const match of code.matchAll(QUOTED_EXEC_OPEN)) {
      const open = match.index + match[0].length;
      const close = code.slice(open, open + CALL_SCAN_LIMIT).indexOf(QUOTED_EXEC_CLOSE[match[1]]);
      if (close === -1) {
        opaque = true;
        break;
      }
      found.push(code.slice(open, open + close));
    }
    if (language !== '') for (const match of code.matchAll(/`([^`]*)`/g)) found.push(match[1]);
  }
  if (found.length === 0 && EXEC_IMPORT.test(program)) opaque = true;
  if (opaque) found.push(...literals.map((literal) => literal.value), ...literalLists(code, literals));
  return found.filter((command) => command.trim() !== '');
}

// `$(...)` and backquoted substitutions in an unquoted heredoc body: the
// shell runs them locally before the consumer sees the body.
function bodySubstitutions(body) {
  const found = [];
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (char === '\\') {
      index += 1;
    } else if (char === '$' && body[index + 1] === '(') {
      let depth = 1;
      let position = index + 2;
      while (position < body.length && depth > 0) {
        if (body[position] === '(') depth += 1;
        else if (body[position] === ')') depth -= 1;
        position += 1;
      }
      found.push(body.slice(index + 2, depth === 0 ? position - 1 : position));
      index = position - 1;
    } else if (char === '`') {
      const close = body.indexOf('`', index + 1);
      if (close === -1) break;
      found.push(body.slice(index + 1, close));
      index = close;
    }
  }
  return found;
}

function consumerName(words) {
  return commandName(innermostCommand(words ?? [])[0] ?? '');
}

// The heredocs of a command, in order: `{ delimiter, quoted, consumer,
// mode, script, body }`. `consumer` is the command that reads the body
// (wrappers removed); `mode` is how the body is checked ('script', 'raw',
// 'interpreter', 'data'; see stdinKind); `script` says its lines are checked
// as shell commands.
export function heredocBodies(command) {
  const level = parseLevel(String(command ?? ''));
  return level.heredocs.map((heredoc) => ({
    delimiter: heredoc.delimiter,
    quoted: heredoc.quoted,
    consumer: consumerName(level.commands[heredoc.commandIndex]),
    mode: heredoc.mode,
    script: heredoc.script,
    body: heredoc.body,
  }));
}

// ---------------------------------------------------------------------------
// Files written and then run in the same command
//
// `cat > run.sh <<'EOF' ... EOF` followed by `bash run.sh` runs the body, so a
// heredoc (or echo/printf text) redirected or tee'd to a file that the same
// command line later executes is checked as a script.

const stripDotSlash = (path) => path.replace(/^(?:\.\/)+/, '');

// One spelling per file: `./a.sh`, `sub/../a.sh`, `"$PWD/a.sh"`, and
// `$(pwd)/a.sh` are `a.sh`; `/private/tmp/x` is `/tmp/x` (macOS).
function normalizeScriptPath(path) {
  const relativePath = String(path).replace(/^(?:\$PWD|\$\{PWD\}|\$\(pwd\))\//, '');
  const normalized = posix.normalize(relativePath).replace(/^\/private\/tmp(?=\/|$)/, '/tmp');
  return stripDotSlash(normalized);
}

// Files a simple command writes: `> F`, `>> F`, `>F`, `>>F`, and tee's files.
function writtenFiles(words) {
  const files = [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    const operator = /^\d*(>>?)$/.exec(word);
    if (operator && index + 1 < words.length) files.push(words[index + 1]);
    else if (/^\d*>>?[^>&]/.test(word)) files.push(word.replace(/^\d*>>?/, ''));
  }
  const command = innermostCommand(words);
  if (commandName(command[0]) === 'tee') files.push(...command.slice(1).filter((word) => !word.startsWith('-')));
  return files.filter((file) => file !== '' && !file.startsWith('/dev/')).map(normalizeScriptPath);
}

// The file a stdin redirection (`< F`, `<F`) reads, or null.
function inputFile(words) {
  const operator = words.indexOf('<');
  if (operator !== -1 && words[operator + 1]) return words[operator + 1];
  const attached = words.find((word) => /^<[^<&(]/.test(word));
  return attached ? attached.slice(1) : null;
}

// How a simple command runs files, as `{ file, as }` with `as` 'shell' or
// 'interpreter': `bash F`, `sh -x F`, `source F`, `. F`, `./F` or `F` as the
// command, `python3 F`, `xargs -a F ... sh -c`, and `<reader> < F` for a
// command that runs what it reads.
function fileRuns(words) {
  const runs = [];
  const command = innermostCommand(words);
  const name = command[0] ?? '';
  const base = commandName(name);
  const kind = stdinKind(words);
  if (SHELLS.has(base) && shellScriptIndex(command) === -1) {
    const file = command.slice(1).find((word) => !word.startsWith('-'));
    if (file) runs.push({ file, as: 'shell' });
  }
  if ((base === 'source' || base === '.') && command[1]) runs.push({ file: command[1], as: 'shell' });
  if (INTERPRETER.test(base)) {
    const file = command.slice(1).find((word) => !word.startsWith('-'));
    if (file) runs.push({ file, as: 'interpreter' });
  }
  // `xargs -a F ... sh -c {}`: xargs is a wrapper, so look at the words
  // before unwrapping; F's lines become the shell's script.
  const xargs = words.findIndex((word) => commandName(word) === 'xargs');
  const argFile = xargs === -1 ? -1 : words.findIndex((word, index) => index > xargs && (word === '-a' || word === '--arg-file'));
  if (argFile !== -1 && words[argFile + 1] && SHELLS.has(base)) runs.push({ file: words[argFile + 1], as: 'shell' });
  const input = inputFile(words);
  if (input && kind !== 'data') runs.push({ file: input, as: kind === 'interpreter' ? 'interpreter' : 'shell' });
  if (name !== '') runs.push({ file: name, as: 'shell' });
  return runs.map((run) => ({ ...run, file: normalizeScriptPath(run.file) }));
}

// Bodies written to files at this level: file -> [body]. Heredocs already
// checked as commands are left out; echo/printf contribute their arguments,
// one per line. `cp A B` and `mv A B` carry A's bodies to B.
function writtenBodies(level) {
  const bodies = new Map();
  const note = (file, body) => {
    if (!bodies.has(file)) bodies.set(file, []);
    bodies.get(file).push(body);
  };
  // The files a heredoc's pipeline writes (the command holding it and the
  // commands it pipes into: `cat <<E > f`, `cat <<E | tee f`), computed once
  // per command however many heredocs it holds.
  const written = new Map();
  const pipelineFiles = (start, end) => {
    if (!written.has(start)) {
      const files = [];
      for (let index = start; index < end && (index === start || level.piped[index]); index += 1) files.push(...writtenFiles(level.commands[index]));
      written.set(start, files);
    }
    return written.get(start);
  };
  for (const heredoc of level.heredocs) {
    if (heredoc.script) continue;
    for (const file of pipelineFiles(heredoc.commandIndex, heredoc.lineEnd)) note(file, heredoc.body);
  }
  for (const words of level.commands) {
    const command = innermostCommand(words);
    const name = commandName(command[0]);
    if (name === 'echo' || name === 'printf') {
      const text = withoutRedirections(command.slice(1)).filter((word) => !/^-[neE]+$/.test(word)).join('\n');
      for (const file of writtenFiles(words)) note(file, text);
    } else if ((name === 'cp' || name === 'mv') && bodies.size > 0) {
      const operands = command.slice(1).filter((word) => !word.startsWith('-')).map(normalizeScriptPath);
      const target = operands.pop();
      for (const source of operands) for (const body of bodies.get(source) ?? []) note(target, body);
    }
  }
  return bodies;
}

// Files written and then run at this level: `{ body, as }` to check, as
// shell commands or as an interpreter program. `cat F | bash` runs F too.
function writtenThenRun(level) {
  const bodies = writtenBodies(level);
  if (bodies.size === 0) return [];
  const found = [];
  // A file run many times is checked once per way it runs.
  const taken = new Set();
  const take = (file, as) => {
    for (const body of bodies.get(file) ?? []) {
      const key = `${as}\u0000${body}`;
      if (taken.has(key)) continue;
      taken.add(key);
      found.push({ body, as });
    }
  };
  level.commands.forEach((words, index) => {
    for (const run of fileRuns(words)) take(run.file, run.as);
    const command = innermostCommand(words);
    const next = level.kinds[index + 1];
    if (commandName(command[0]) === 'cat' && level.piped[index + 1] && next !== 'data') {
      for (const file of command.slice(1).filter((word) => !word.startsWith('-'))) take(normalizeScriptPath(file), next === 'interpreter' ? 'interpreter' : 'shell');
    }
  });
  return found;
}

// Splits a shell command into simple-command segments, normalized and
// unwrapped as described above. Heredoc bodies and here-strings are scripts
// only when a shell (or ssh) reads them; otherwise they are data and only
// the substitutions of an unquoted heredoc body are visited.
export function commandSegments(command) {
  return commandAnalysis(command).segments;
}

// commandSegments plus `unparsed`: null when the command was parsed in full,
// otherwise why parsing stopped (too long, nested too deep, over the work
// budget). Segments found before the stop are kept; the caller must then
// fail closed (evaluateGuard checks policy over the raw text).
export function commandAnalysis(command) {
  const text = String(command ?? '');
  // A Set keeps de-duplication linear for very long commands (up to 1 MiB).
  const segments = new Set();
  if (text.length > COMMAND_PARSE_LIMIT) return { segments: [], unparsed: `longer than ${COMMAND_PARSE_LIMIT} characters` };
  parseBudget = { spent: 0, limit: PARSE_BUDGET_FACTOR * text.length + PARSE_BUDGET_BASE };
  try {
    collectSegments(text, segments);
    return { segments: [...segments], unparsed: null };
  } catch (error) {
    if (error instanceof ParseBudgetExceeded) return { segments: [...segments], unparsed: error.message };
    // A stack overflow is a parse bound too: fail closed, never allow.
    if (error instanceof RangeError) return { segments: [...segments], unparsed: 'nesting too deep to parse' };
    throw error;
  } finally {
    parseBudget = null;
  }
}

function collectSegments(command, segments) {
  const add = (words) => {
    const value = words.join(' ').replace(/\s+/g, ' ').trim();
    if (value !== '') segments.add(value);
  };
  // Input a command reads (heredoc, here-string, file run): checked as
  // commands for 'script' and 'raw', through exec calls for 'interpreter',
  // and not at all for 'data'.
  const visitInput = (text, kind, language, depth) => {
    if (kind === 'script' || kind === 'raw') visit(text, depth);
    else if (kind === 'interpreter') for (const run of execCommands(text, language)) visit(run, depth);
  };
  const visit = (text, depth) => {
    const level = parseLevel(text);
    for (const rawWords of level.commands) {
      const { kept, strings } = splitHereStrings(rawWords);
      const full = dropAssignments(kept);
      if (full.length === 0) continue;
      for (const form of matchForms(full, depth, level.sanitize)) add(form);
      let words = dropAssignments(full.slice(keywordCount(full)));
      for (let unwrap = 0; words.length > 0 && unwrap <= MAX_UNWRAP_DEPTH; unwrap += 1) {
        if (unwrap > 0 || words.length !== full.length) {
          for (const form of matchForms(words, depth, level.sanitize)) add(form);
        }
        const script = shellScript(words) ?? sshRemoteCommand(words) ?? evalScript(words);
        if (script && depth >= MAX_UNWRAP_DEPTH) exceedParse('script nesting');
        if (depth < MAX_UNWRAP_DEPTH) {
          if (script) {
            visit(script, depth + 1);
            // `bash -c "$(cat <<'EOF' ... EOF)"`: the substitution's heredoc
            // becomes the script.
            for (const substitution of bodySubstitutions(script)) {
              for (const heredoc of parseLevel(substitution).heredocs) visit(heredoc.body, depth + 1);
            }
          }
        }
        const inner = unwrapWrapper(words);
        if (!inner) break;
        words = inner;
      }
      if (depth >= MAX_UNWRAP_DEPTH && strings.length > 0 && stdinKind(full) !== 'data') exceedParse('script nesting');
      if (depth < MAX_UNWRAP_DEPTH && strings.length > 0) {
        const kind = stdinKind(full);
        const language = commandName(innermostCommand(full)[0]);
        for (const string of strings) visitInput(string, kind, language, depth + 1);
      }
      // `echo 'bash x.sh --apply' | bash`: what is printed into a shell runs.
      const printed = innermostCommand(full);
      const dataLength = dataCommandLength(printed);
      if (!level.sanitize && dataLength > 0 && depth >= MAX_UNWRAP_DEPTH) exceedParse('script nesting');
      if (!level.sanitize && dataLength > 0 && depth < MAX_UNWRAP_DEPTH) {
        visit(withoutRedirections(printed.slice(dataLength)).join(' '), depth + 1);
      }
    }
    if (depth >= MAX_UNWRAP_DEPTH) {
      // Anything left to run at the depth limit cannot be checked: fail closed.
      const pending = level.substitutions.length > 0
        || level.heredocs.some((heredoc) => heredoc.mode !== 'data' || (!heredoc.quoted && bodySubstitutions(heredoc.body).length > 0))
        || writtenThenRun(level).length > 0;
      if (pending) exceedParse('script nesting');
      return;
    }
    for (const heredoc of level.heredocs) {
      visitInput(heredoc.body, heredoc.mode, heredoc.language, depth + 1);
      if (heredoc.mode === 'script') {
        // `ssh host <<EOF`: patterns like `ssh *--apply*` see the remote script.
        const consumer = innermostCommand(level.commands[heredoc.commandIndex] ?? []);
        if (sshHostIndex(consumer) !== -1) for (const form of scriptForms(heredoc.body, depth + 1)) add([...consumer, form]);
      }
      if (!heredoc.script && !heredoc.quoted) {
        for (const substitution of bodySubstitutions(heredoc.body)) visit(substitution, depth + 1);
      }
    }
    for (const run of writtenThenRun(level)) visitInput(run.body, run.as === 'shell' ? 'script' : 'interpreter', '', depth + 1);
    for (const substitution of level.substitutions) visit(substitution, depth + 1);
  };
  visit(command, 0);
}

// The commands a shell command really runs, as word arrays in order: each
// simple command with `env`/`sudo`/`timeout`-style wrappers and `bash -c`
// scripts unwrapped to the innermost command (what commandSegments keeps
// beside the wrapped forms), then the commands of heredocs run as scripts.
// `command -v` stays whole: it is a probe, and unwrapping it would hide that.
// Used to classify what a command was.
export function commandLeaves(command) {
  const leaves = [];
  const visit = (text, depth) => {
    const level = parseLevel(text);
    for (const rawWords of level.commands) {
      let words = dropAssignments(rawWords);
      for (let unwrap = 0; words.length > 0 && unwrap <= MAX_UNWRAP_DEPTH; unwrap += 1) {
        if (commandName(words[0]) === 'command' && /^-[vV]$/.test(words[1] ?? '')) break;
        const script = depth < MAX_UNWRAP_DEPTH ? shellScript(words) : null;
        if (script) {
          visit(script, depth + 1);
          words = [];
          break;
        }
        const inner = unwrapWrapper(words);
        if (!inner) break;
        words = inner;
      }
      if (words.length > 0) leaves.push(words);
    }
    if (depth < MAX_UNWRAP_DEPTH) {
      for (const heredoc of level.heredocs) if (heredoc.script) visit(heredoc.body, depth + 1);
    }
  };
  visit(command, 0);
  return leaves;
}

export function normalizeAction({ command = '', paths = [], scripts = [], tags = [], preconditions = [] } = {}, { root } = {}) {
  const explicitPaths = paths.map((path) => normalizePath(path, root)).filter(Boolean);
  const { segments, unparsed } = commandAnalysis(command);
  const pathSet = new Set(segments.flatMap((segment) => extractPathTokens(segment, root)));
  let rawText = null;
  if (unparsed) {
    // Fail closed: quotes and backslashes dropped and whitespace collapsed,
    // so `bash -c 'rm -rf x'` still reads `rm -rf x`; paths in the raw text
    // (up to RAW_PATH_LIMIT) count as command paths.
    rawText = String(command ?? '').replace(/['"`\\]/g, '').replace(/\s+/g, ' ');
    for (const path of extractPathTokens(rawText, root)) {
      if (pathSet.size >= RAW_PATH_LIMIT) break;
      pathSet.add(path);
    }
  }
  const commandPaths = [...pathSet];
  return {
    command: String(command ?? '').trim(),
    segments,
    unparsed,
    rawText,
    paths: [...new Set(explicitPaths)],
    commandPaths: commandPaths.filter((path) => !explicitPaths.includes(path)),
    scripts: [...new Set(scripts.map((script) => String(script).trim()).filter(Boolean))],
    tags: [...new Set(tags)],
    preconditions: preconditions.map((item) => String(item).trim()).filter(Boolean),
  };
}

// ---------------------------------------------------------------------------
// Pattern matching

function escapeRegex(text) {
  return text.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

// Command patterns are prefixes on a word boundary; `*` matches any text.
// `git push --force` matches `git push --force origin main`.
export function commandPatternMatches(pattern, segment) {
  const body = escapeRegex(pattern.trim().split(/\s+/).join(' ')).replace(/\?/g, '\\?').replace(/\*/g, '.*');
  return new RegExp(`^${body}(?:\\s|$)`).test(segment);
}

// Path globs: `**` any characters, `*` and `?` stay within one segment. A
// pattern also matches everything under it, so `data/live` covers
// `data/live/export.csv`.
export function pathPatternMatches(pattern, path) {
  const trimmed = normalizePath(pattern);
  let body = '';
  for (let index = 0; index < trimmed.length; index += 1) {
    const char = trimmed[index];
    if (char === '*' && trimmed[index + 1] === '*') {
      body += '.*';
      index += 1;
    } else if (char === '*') {
      body += '[^/]*';
    } else if (char === '?') {
      body += '[^/]';
    } else {
      body += escapeRegex(char);
    }
  }
  return new RegExp(`^${body}(?:/.*)?$`).test(path);
}

function withoutExtension(name) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

// ---------------------------------------------------------------------------
// Specific matching (Phase 37)
//
// A record matches an action only through a path both name specifically.
// Generic tokens never count, on either side: they match unrelated records and
// were most of the pilot's guard noise.
// - A redirection operator is ignored (`2>/dev/null`, `>&2`, `2>&1`). What it
//   points at counts only when it is specific itself, so `> data/live/x.csv`
//   still matches a record naming that file.
// - Nothing under /dev, a bare top-level directory name (`scripts`, `outputs`,
//   `src`, `.`, `..`, `~`), a glob with no name in it (`*`, `**/*`, `*.md`),
//   or a bare extension (`.json`).
// - `basename` and `contains` matches also need a specific shared path: two or
//   more segments (`scripts/deploy.sh`), or a file name with an extension that
//   is not a name every project has (GENERIC_FILE_NAMES).
// Policy patterns (blocked and human-only commands, domains) are unaffected.

const REDIRECT_PREFIX = /^(?:\d+|&)?[<>]+&?/;
const COMMON_EXTENSIONS = new Set(['md', 'json', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'sh', 'yaml', 'yml', 'txt', 'csv', 'log', 'html', 'css', 'toml', 'xml']);
// File names that exist in almost every project, so sharing one says nothing.
const GENERIC_FILE_NAMES = new Set([
  'index.js', 'index.mjs', 'index.ts', 'index.tsx', 'index.jsx', 'index.html', 'index.css',
  'main.js', 'main.ts', 'main.py', 'app.js', 'readme.md', 'package.json', 'package-lock.json',
  'tsconfig.json', 'config.json', 'config.js', 'config.yaml', 'config.yml', 'settings.json',
  '__init__.py', 'setup.py', 'requirements.txt', 'test.js', 'utils.js',
]);

function stripRedirect(token) {
  return token.replace(REDIRECT_PREFIX, '');
}

function isGlobOnlySegment(segment) {
  return /^[*?]+(?:\.[A-Za-z0-9]+)?$/.test(segment);
}

// True when a path says nothing specific (see above); `path` is normalized.
function isGenericPath(path) {
  if (path === '' || path === '/' || path === '/dev' || path.startsWith('/dev/')) return true;
  const segments = path.split('/').filter(Boolean);
  if (segments.length === 0 || segments.every(isGlobOnlySegment)) return true;
  if (segments.length > 1) return false;
  const name = segments[0];
  if (name === '.' || name === '..' || name === '~') return true;
  const dot = name.lastIndexOf('.');
  return dot === -1 ? true : dot === 0 && COMMON_EXTENSIONS.has(name.slice(1).toLowerCase());
}

// True when a shared path (a basename, or the directory an action contains) is
// specific enough to tie an action to a record.
function isSpecificShared(shared) {
  const segments = shared.split('/').filter(Boolean);
  if (segments.length >= 2) return true;
  const name = segments[0] ?? '';
  return name.lastIndexOf('.') > 0 && !GENERIC_FILE_NAMES.has(name.toLowerCase());
}

// The specific, normalized forms of path tokens, redirection operators removed.
function specificPaths(tokens, root) {
  return [...new Set(tokens.map((token) => normalizePath(stripRedirect(token), root)).filter((path) => !isGenericPath(path)))];
}

// How an action path relates to a path named by a record, or null.
// `contains` (the action names a directory holding the target) only counts for
// explicit --path values, so `ls scripts` does not match every script record.
// `basename` and `contains` need a specific shared path (see above).
function pathRelation(actionPath, target, { allowContains = false } = {}) {
  if (actionPath === target) return 'exact';
  if (actionPath.startsWith(`${target}/`)) return 'under';
  if (allowContains && target.startsWith(`${actionPath}/`) && isSpecificShared(actionPath)) return 'contains';
  if (!target.includes('/') && basename(actionPath) === target && isSpecificShared(target)) return 'basename';
  if (!actionPath.includes('/') && basename(target) === actionPath && isSpecificShared(actionPath)) return 'basename';
  return null;
}

function scriptMatchesTarget(script, target) {
  if (script.includes('/')) return pathRelation(normalizePath(script), target);
  const name = basename(target);
  return (name === script || withoutExtension(name) === script) && isSpecificShared(target) ? 'script' : null;
}

// A fact the doc importer lifted from a project document (importers/docs.mjs
// gives every such record a `mem_import_doc_` id, kept through review). On a
// real project these were 92% of guard warnings and were rarely opened, so
// they match only an action that names exactly the path they name: no
// basename, directory, script-name, or semantic match. Traps, failed
// approaches, invariants, and operator actions written by agents and humans
// keep the full matching.
export function isDocImported(record) {
  return typeof record?.id === 'string' && record.id.startsWith('mem_import_doc_');
}

// Tool state folders that prose and commands name all the time.
const STATE_DIRS = new Set(['.aw', '.claude', '.git', '.mnema']);

// Whether a path reads as a directory: its last part has no extension. A dot file (`.env`) is a file.
function looksLikeDirectory(path) {
  return !basename(path).includes('.');
}

// Programs that change nothing, however they are called.
const READERS = new Set(['cat', 'cd', 'du', 'echo', 'file', 'grep', 'head', 'ls', 'pwd', 'rg', 'stat', 'tail', 'test', 'tree', 'wc', '[']);
const GIT_READERS = new Set(['blame', 'diff', 'grep', 'log', 'ls-files', 'show', 'status']);

// Search options that start another program. Segments leave out the arguments of
// a search, so these are looked for in the command as written.
const SEARCH_LAUNCHES = /\s-(?:[a-zA-Z]*O|-pre\b|-open-files-in-pager|-hostname-bin)/;

// Whether the whole command only reads. Every segment counts, not only the one
// that names the path: `cd data && rm -rf *` and `ls data | xargs rm` change it
// too. A redirect writes, and so does an output option (`tree -o`, `git diff --output`).
function onlyReads({ command, segments }) {
  return !SEARCH_LAUNCHES.test(command) && segments.length > 0 && segments.every((segment) => {
    const [program, subcommand] = segment.trim().split(/\s+/);
    if (segment.includes('>')) return false;
    if (program === 'find') return !/\s-(?:delete|exec|execdir|ok|okdir|fprint\w*|fls)\b/.test(segment);
    const reads = READERS.has(program) || (program === 'git' && GIT_READERS.has(subcommand));
    return reads && !/\s-(?:o|-output)\b/.test(segment);
  });
}

// `src/a.mjs:40`, `src/a.mjs:40-52` and `src/a.mjs#L40-L52` cite lines of a file; an action names the file.
const withoutLines = (path) => path.replace(/(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)$/, '');

// Every way the action touches a path named in the record's statement.
function matchRecordTargets(record, action, root, { advisory = false } = {}) {
  const tokens = rawPathTokens(record.statement).map(withoutLines);
  const targets = specificPaths(tokens, root);
  const exactOnly = isDocImported(record);
  // Prose can mention a directory without making it the scope of a warning.
  const scoped = advisory && !exactOnly ? new Set([
    ...tokens.filter((token) => /[/\\]$/.test(token)),
    ...(record.evidence ?? []).filter(({ kind }) => kind === 'file').map(({ ref }) => withoutLines(ref)),
  ].map((path) => normalizePath(path, root))) : new Set();
  const matches = [];
  for (const target of targets) {
    if (advisory && STATE_DIRS.has(target)) continue;
    for (const [via, values] of [['path', specificPaths(action.paths, root)], ['command', specificPaths(action.commandPaths, root)]]) {
      for (const value of values) {
        const relation = advisory && !exactOnly && /[*?]/.test(target) && pathPatternMatches(target, value)
          ? 'glob'
          : pathRelation(value, target, { allowContains: via === 'path' });
        if (advisory && relation === 'under' && !scoped.has(target) && !scoped.has(value)) continue; // the cited file itself is always in scope
        // A command that only looks at a directory (`ls scripts/lib`) does nothing a warning is about.
        if (advisory && relation === 'exact' && via === 'command' && looksLikeDirectory(target) && !scoped.has(target) && onlyReads(action)) continue;
        if (relation && (!exactOnly || relation === 'exact')) matches.push({ via, value, target, relation });
      }
    }
    if (exactOnly) continue;
    for (const script of action.scripts) {
      const relation = scriptMatchesTarget(script, target);
      if (relation && (!advisory || relation !== 'under' || scoped.has(target))) matches.push({ via: 'script', value: script, target, relation });
    }
  }
  return matches;
}

// ---------------------------------------------------------------------------
// Record and policy evaluation

// The rule a trusted record triggers, or null when the record cannot guard.
function trustedRecordRule(record) {
  if (!hasNoSupersession(record) || !isStillValid(record)) return null;
  if (record.status === 'retired') return RETIRABLE_TYPES.has(record.type) ? 'retired_script' : null;
  if (record.status !== 'accepted') return null;
  // Accepting the record of a retired script confirms that it is retired.
  if (RETIRABLE_TYPES.has(record.type) && isRetiredTool(record)) return 'retired_script';
  return RECORD_RULE_BY_TYPE[record.type] ?? null;
}

// The rule an unreviewed candidate would trigger once accepted.
function candidateRecordRule(record) {
  if (record.status !== 'candidate') return null;
  if (RETIRABLE_TYPES.has(record.type) && isRetiredTool(record)) return 'retired_script';
  return RECORD_RULE_BY_TYPE[record.type] ?? null;
}

// Applies the auto-review cap, the needs-human cap, and the warn-only
// downgrade to a configured outcome, recording why it changed.
function adjustOutcome(configured, { mode, needsHumanReview = false, autoReviewCap = false, staleCap = false }) {
  if (staleCap && outcomeSeverity(configured) > outcomeSeverity('warn')) {
    return { outcome: 'warn', configured, adjusted: 'freshness.needs_recheck' };
  }
  if (autoReviewCap && outcomeSeverity(configured) > outcomeSeverity('warn')) {
    return { outcome: 'warn', configured, adjusted: 'review.auto' };
  }
  if (configured !== 'block') return { outcome: configured };
  if (needsHumanReview) return { outcome: 'needs_human', configured, adjusted: 'review.needs_human' };
  if (mode === 'warn-only') return { outcome: 'warn', configured, adjusted: 'mode.warn_only' };
  return { outcome: 'block' };
}

// Adjustment inputs for one trusted record under the policy.
function recordAdjustment(record, policy) {
  return {
    mode: policy.mode,
    needsHumanReview: record.review?.state === 'needs-human',
    autoReviewCap: record.review?.reviewed_by === 'auto' && policy.auto_review?.allow_auto_block !== true,
    staleCap: record.freshness?.state === 'needs_recheck',
  };
}

// The outcome a trusted record produces whenever it matches an action, with
// the same caps and warn-only downgrade as a guard call, or null when the
// record cannot guard. Used by the health report.
export function recordGuardOutcome(record, policy) {
  const rule = trustedRecordRule(record);
  if (!rule) return null;
  const configured = policy.record_outcomes[rule];
  const adjustment = adjustOutcome(configured, recordAdjustment(record, policy));
  return { rule, configured, outcome: adjustment.outcome, adjusted: adjustment.adjusted ?? null };
}

// The effective outcome of a policy rule (command list or domain) under the
// policy mode.
export function policyRuleOutcome(configured, policy) {
  return adjustOutcome(configured, { mode: policy.mode }).outcome;
}

export const RULE_LABELS = Object.freeze({
  retired_script: 'retired script or workflow',
  trap: 'known trap',
  failure: 'known failed approach',
  invariant: 'invariant',
  open_question: 'unresolved open question',
  operator_action: 'operator-only action',
});

function describeMatches(matches) {
  return matches.map((match) => `${match.value} (${match.via}) ~ ${match.target}`).join('; ');
}

function evaluateRecords(records, policy, action, root) {
  const findings = [];
  const notes = [];

  for (const record of sortMemoryRecords(records)) {
    const trustedRule = trustedRecordRule(record);
    const candidateRule = trustedRule ? null : candidateRecordRule(record);
    if (!trustedRule && !candidateRule) continue;

    const configured = trustedRule ? policy.record_outcomes[trustedRule] : null;
    const adjustment = trustedRule ? adjustOutcome(configured, recordAdjustment(record, policy)) : null;
    const matches = matchRecordTargets(record, action, root, { advisory: adjustment?.outcome === 'warn' });
    if (matches.length === 0) continue;

    if (candidateRule) {
      notes.push({
        kind: 'candidate',
        record_ids: [record.id],
        matched: matches,
        message: `Unreviewed candidate \`${record.id}\` (${RULE_LABELS[candidateRule]}) matches ${describeMatches(matches)}. It cannot affect the outcome until accepted.`,
      });
      continue;
    }

    if (trustedRule === 'failure' && action.preconditions.length > 0) {
      notes.push({
        kind: 'precondition',
        record_ids: [record.id],
        matched: matches,
        preconditions: action.preconditions.map(safeEcho),
        message: `Known failed approach \`${record.id}\` matches ${describeMatches(matches)}, but a changed precondition was supplied, so it does not warn.`,
      });
      continue;
    }

    findings.push({
      ...adjustment,
      rule: `record.${trustedRule}`,
      record_ids: [record.id],
      matched: matches,
      message: `${RULE_LABELS[trustedRule]} \`${record.id}\` matches ${describeMatches(matches)}.`,
    });
  }

  return { findings, notes };
}

// Command patterns matched against the parsed segments and, for a command
// the guard could not parse in full, against its raw text (rawPatternMatches).
function matchingSegments(patterns, action) {
  const matches = [];
  for (const pattern of patterns) {
    let found = false;
    for (const segment of action.segments) {
      if (commandPatternMatches(pattern, segment)) {
        matches.push({ via: 'command', value: segment, target: pattern });
        found = true;
      }
    }
    if (!found && action.rawText !== null && rawPatternMatches(pattern, action.rawText)) {
      matches.push({ via: 'command', value: `${action.rawText.slice(0, 200)} (unparsed raw text)`, target: pattern });
    }
  }
  return matches;
}

// Raw-text fallback for a command that was not parsed in full. A pattern
// matches when its first literal chunk starts a word anywhere in the text and
// its later chunks follow in order within RAW_MATCH_WINDOW characters. This
// over-matches (quotes, data, and comments count), which is the closed
// direction. Linear: at most RAW_MATCH_TRIES windows per pattern; past that
// the pattern is taken as matching.
const RAW_MATCH_WINDOW = 4096;
const RAW_MATCH_TRIES = 1000;
const RAW_PATH_LIMIT = 1000;

function rawPatternMatches(pattern, raw) {
  const chunks = pattern.trim().split(/\s+/).join(' ').split('*');
  const first = chunks.findIndex((chunk) => chunk !== '');
  if (first === -1) return true;
  const rest = chunks.slice(first + 1).filter((chunk) => chunk !== '');
  let from = 0;
  for (let tries = 0; tries < RAW_MATCH_TRIES; tries += 1) {
    const at = raw.indexOf(chunks[first], from);
    if (at === -1) return false;
    const wordStart = first > 0 || at === 0 || /[\s;|&()]/.test(raw[at - 1]);
    if (wordStart) {
      const window = raw.slice(at + chunks[first].length, at + RAW_MATCH_WINDOW);
      let position = 0;
      let ok = true;
      for (const chunk of rest) {
        const next = window.indexOf(chunk, position);
        if (next === -1) {
          ok = false;
          break;
        }
        position = next + chunk.length;
      }
      if (ok) return true;
    }
    from = at + 1;
  }
  return true;
}

function evaluateCommandLists(policy, action) {
  const findings = [];
  for (const [field, configured, label] of [
    ['blocked_commands', 'block', 'blocked command'],
    ['human_only_commands', 'needs_human', 'human-only command'],
  ]) {
    for (const match of matchingSegments(policy[field], action)) {
      findings.push({
        ...adjustOutcome(configured, { mode: policy.mode }),
        rule: `policy.${field}`,
        record_ids: [],
        pattern: match.target,
        matched: [match],
        message: `Policy ${label} pattern \`${match.target}\` matches \`${match.value}\`.`,
      });
    }
  }
  return findings;
}

function evaluateDomains(policy, action) {
  const findings = [];
  const allPaths = [...action.paths, ...action.commandPaths];
  for (const domain of policy.domains) {
    const matches = [
      ...matchingSegments(domain.commands, action),
      ...domain.paths.flatMap((pattern) => allPaths
        .filter((path) => pathPatternMatches(pattern, path))
        .map((path) => ({ via: action.paths.includes(path) ? 'path' : 'command', value: path, target: pattern }))),
      ...domain.tags.filter((tag) => action.tags.includes(tag)).map((tag) => ({ via: 'tag', value: tag, target: tag })),
    ];
    if (matches.length === 0) continue;
    findings.push({
      ...adjustOutcome(domain.outcome, { mode: policy.mode }),
      rule: 'policy.domain',
      domain: domain.name,
      reason: domain.reason,
      record_ids: [],
      matched: matches,
      message: `Policy domain \`${domain.name}\` matches ${describeMatches(matches)}: ${domain.reason}`,
    });
  }
  return findings;
}

function findingOrder(left, right) {
  const severity = outcomeSeverity(right.outcome) - outcomeSeverity(left.outcome);
  if (severity !== 0) return severity;
  const leftKey = `${left.rule}\u0000${left.record_ids.join(',')}\u0000${left.domain ?? left.pattern ?? ''}`;
  const rightKey = `${right.rule}\u0000${right.record_ids.join(',')}\u0000${right.domain ?? right.pattern ?? ''}`;
  return leftKey.localeCompare(rightKey);
}

// Echoed input is withheld when it looks like it carries a secret; matching
// still uses the real value. Only the first ECHO_LIMIT characters are echoed
// (cut at whitespace, so no token is split and half-shown); the secret scan
// is not linear in a long token, and nobody reads a 1 MiB echo anyway.
const ECHO_LIMIT = 4000;

function echoPreview(value) {
  if (value.length <= ECHO_LIMIT) return value;
  const space = value.slice(0, ECHO_LIMIT).search(/\s\S*$/);
  const preview = space > 0 ? value.slice(0, space) : '';
  return `${preview} … (${value.length - preview.length} more characters not shown)`;
}

function safeEcho(value) {
  const shown = echoPreview(String(value));
  const issues = findRedactionIssues(shown);
  return issues.length === 0 ? shown : `[withheld: ${[...new Set(issues.map((issue) => issue.code))].join(', ')}]`;
}

// A command the guard could not parse in full is never allowed unchecked:
// policy patterns were matched over its raw text, and a human decides.
function parseBudgetFindings(action) {
  if (!action.unparsed) return [];
  return [{
    outcome: 'needs_human',
    rule: 'guard.parse_budget',
    record_ids: [],
    matched: [],
    message: `The command could not be parsed in full (${action.unparsed}), so policy patterns were checked over its raw text. Check it by hand.`,
  }];
}

// Evaluates one action. `records` is the validated ledger plus inbox; `policy`
// is a normalized policy from policy.mjs.
export function evaluateGuard(records, policy, input, { root, policySource = 'default' } = {}) {
  const action = normalizeAction(input, { root });
  const recordResult = evaluateRecords(records, policy, action, root);
  const findings = [
    ...recordResult.findings,
    ...evaluateCommandLists(policy, action),
    ...evaluateDomains(policy, action),
    ...parseBudgetFindings(action),
  ].sort(findingOrder);

  const notes = recordResult.notes;
  if (findings.some((finding) => finding.adjusted === 'review.auto')) {
    notes.push({
      kind: 'auto_review',
      record_ids: [],
      message: `A matching record was accepted by the automatic reviewer, so its outcome was capped at warn. A human review (${cliName()} review) or "auto_review.allow_auto_block": true in the policy lifts the cap.`,
    });
  }
  const staleIds = [...new Set(findings.flatMap((finding) => finding.record_ids)
    .filter((id) => records.find((record) => record.id === id)?.freshness?.state === 'needs_recheck'))].sort();
  if (staleIds.length > 0) {
    notes.push({
      kind: 'freshness',
      record_ids: [],
      message: `Matching record(s) ${staleIds.map((id) => `\`${id}\``).join(', ')} may be stale: their cited evidence changed after review, so they warn at most until \`${cliName()} freshness recheck\` confirms or retires them.`,
    });
  }
  if (findings.some((finding) => finding.adjusted === 'mode.warn_only')) {
    notes.push({
      kind: 'mode',
      record_ids: [],
      message: 'Policy mode is warn-only, so block outcomes were reported as warn. Set "mode": "block-capable" in the policy to enforce blocks.',
    });
  }

  const citedIds = new Set([...findings, ...notes].flatMap((item) => item.record_ids));
  return {
    outcome: mostSevere(findings.map((finding) => finding.outcome)),
    mode: policy.mode,
    policy_source: policySource,
    action: {
      command: safeEcho(action.command),
      paths: action.paths,
      command_paths: action.commandPaths,
      scripts: action.scripts,
      tags: action.tags,
      preconditions: action.preconditions.map(safeEcho),
    },
    findings,
    notes,
    records: sortMemoryRecords(records.filter((record) => citedIds.has(record.id))),
  };
}

const POLICY_SOURCE_LABELS = Object.freeze({
  get file() { return `${storeDirPosix()}/policy.yaml`; },
  empty: 'defaults (policy file has only comments)',
  default: 'defaults (no policy file)',
});

export function renderGuardResult(result) {
  const byId = new Map(result.records.map((record) => [record.id, record]));
  const lines = [
    '# Project Memory Guard',
    '',
    `Outcome: ${result.outcome}`,
    `Policy: ${POLICY_SOURCE_LABELS[result.policy_source] ?? result.policy_source} (${result.mode})`,
  ];
  if (result.action.command) lines.push(`Command: ${result.action.command}`);
  if (result.action.paths.length > 0) lines.push(`Paths: ${result.action.paths.join(', ')}`);
  if (result.action.scripts.length > 0) lines.push(`Scripts: ${result.action.scripts.join(', ')}`);
  if (result.action.tags.length > 0) lines.push(`Tags: ${result.action.tags.join(', ')}`);
  lines.push('', MEMORY_DATA_NOTICE, '', '## Findings', '');

  if (result.findings.length === 0) lines.push('No matching memory risk or policy rule.');
  for (const finding of result.findings) {
    const adjusted = finding.adjusted ? ` (configured ${finding.configured}; ${finding.adjusted})` : '';
    lines.push(`- ${finding.outcome}${adjusted}: ${finding.message}`);
    for (const id of finding.record_ids) lines.push(`  ${recordLine(byId.get(id))}`);
  }

  if (result.notes.length > 0) {
    lines.push('', '## Notes', '');
    for (const note of result.notes) {
      lines.push(`- ${note.kind}: ${note.message}`);
      if (note.preconditions) lines.push(`  Preconditions: ${note.preconditions.join('; ')}`);
      for (const id of note.record_ids) lines.push(`  ${recordLine(byId.get(id))}`);
    }
  }

  return `${lines.join('\n')}\n`;
}
