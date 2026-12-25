import { BIP39_ENGLISH } from './bip39-english.mjs';

// A seed phrase is a run of words that are all in the BIP39 English wordlist.
// Wallets show it in many layouts (numbered, comma or newline separated,
// hyphen/dot/underscore joined, a JSON array, Title Case), and a looser rule
// matched ordinary text, so the layouts differ in how much they must prove:
// - plain lowercase words separated by single spaces: 12 or more. Ordinary
//   prose never has 12 such words in a row (function words are not in the
//   list), while a leaked phrase with one extra neighbouring BIP39 word
//   ("backup abandon ...") is plausible, so no upper limit.
// - every other layout (separated lists, Title Case, upper case): exactly 12,
//   15, 18, 21 or 24 words, the real phrase lengths. Comma lists and headings
//   of common words that happen to be BIP39 words ("time, price, amount, ...")
//   are far more frequent than phrases, and any other length is not a phrase.
// - 12 or more words right after a seed label, in any layout.
const PHRASE_PLAIN_MIN_WORDS = 12;
const PHRASE_LENGTHS = new Set([12, 15, 18, 21, 24]);
const SEED_LABEL_WORDS = [['seed', 'phrase'], ['seed'], ['mnemonic', 'phrase'], ['mnemonic'], ['recovery', 'phrase'], ['secret', 'phrase']];
const LABEL_BEFORE = /(?:seed(?: phrase)?|mnemonic(?: phrase)?|recovery phrase|secret phrase)["']?\s*[:=]?\s*$/i;
// One item is a 3-8 letter word, optionally quoted (JSON arrays) and numbered
// ("1." "2)"). Items are separated by whitespace, a comma or semicolon, or a
// hyphen, dot or underscore with nothing around it.
const ITEM = '["\']?(?:\\d{1,2}[ \\t]*[.):][ \\t]*)?[A-Za-z]{3,8}["\']?';
const WORD_RUN = new RegExp(`(?<![A-Za-z0-9_])${ITEM}(?:(?:[ \\t\\r\\n]*[,;][ \\t\\r\\n]*|[ \\t\\r\\n]+|[-._])${ITEM})*(?![A-Za-z0-9_])`, 'g');

// Is this run of BIP39 words (with the text between them) long enough, for
// the layout it is written in, to read as a phrase?
function isPhraseRun(text, words) {
  const plain = words.every((word, index) => text.slice(word.start, word.end) === word.word
    && (index === 0 || text.slice(words[index - 1].end, word.start) === ' '));
  return plain ? words.length >= PHRASE_PLAIN_MIN_WORDS : PHRASE_LENGTHS.has(words.length);
}

// Spans of `text` that read as a seed phrase, leaving a seed label in front
// of the words in place.
function findMnemonicSpans(text) {
  const spans = [];
  for (const run of text.matchAll(WORD_RUN)) {
    const pieces = [[]];
    for (const found of run[0].matchAll(/[A-Za-z]{3,8}/g)) {
      const word = found[0].toLowerCase();
      const start = run.index + found.index;
      if (BIP39_ENGLISH.has(word)) pieces.at(-1).push({ word, start, end: start + word.length });
      else pieces.push([]);
    }
    for (const words of pieces) {
      if (words.length < PHRASE_PLAIN_MIN_WORDS) continue;
      // A label directly before the words, or inside the run, makes 12+ enough.
      let from = -1;
      if (LABEL_BEFORE.test(text.slice(0, words[0].start))) from = 0;
      for (const label of from === 0 ? [] : SEED_LABEL_WORDS) {
        if (label.every((part, k) => words[k]?.word === part) && words.length - label.length >= PHRASE_PLAIN_MIN_WORDS) {
          from = label.length;
          break;
        }
      }
      if (from < 0 && isPhraseRun(text, words)) from = 0;
      if (from >= 0) spans.push({ start: words[from].start, end: words.at(-1).end });
    }
  }
  return spans;
}

// A key byte array: exactly 32 or 64 integers 0-255 (a secret key or a full
// keypair), separated by commas or spaces, inside brackets or right after a
// key-like label (`secretKey: 0,7,14,...`). Other integer lists (latency
// samples, colours, counts) are not keys.
const BYTE = '(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)';
const BYTE_RUN = new RegExp(`(?<![\\w.])(\\[\\s*)?${BYTE}(?:(?:\\s*,\\s*|\\s+)${BYTE})+(?![\\w.])(\\s*,?\\s*\\])?`, 'g');
const KEY_LABEL_BEFORE = /\b(?:secret|private|keypair|seed|sk)[A-Za-z_]*["']?\s*[:=]\s*$/i;

// Longest text looked at for that label, so many lists in one text stay cheap.
const KEY_LABEL_CHARS = 200;

function findKeyByteSpans(text) {
  const spans = [];
  for (const run of text.matchAll(BYTE_RUN)) {
    const count = run[0].match(/\d+/g).length;
    if (count !== 32 && count !== 64) continue;
    const bracketed = Boolean(run[1]) && Boolean(run[2]);
    if (bracketed || KEY_LABEL_BEFORE.test(text.slice(Math.max(0, run.index - KEY_LABEL_CHARS), run.index))) spans.push({ start: run.index, end: run.index + run[0].length });
  }
  return spans;
}

// Text that was masked before: a value that is only a marker is not a secret.
// Punctuation or a quote may close it, but text joined to the marker is part of a value.
const MASKED = '\\[redacted(?::[0-9a-f]{6})?\\](?=[,;.)}\\]]*(?:$|\\s|\\\\?["\'](?=$|[\\s\\\\,;.)}\\]])|&[\\w-]+=))';

// The plain form. A new record that holds one is refused, not masked, so
// findLabelledSpans leaves it to this pattern.
const PLAIN_ASSIGNMENT = new RegExp(`\\b(?:api[_-]?key|password|passwd|secret|token)\\s*[:=]\\s*(?!['"]?${MASKED})['"]?[^'"\\s]{8,}`, 'i');

// `label = value` where the label ends in a secret word but has a prefix
// (DB_PASSWORD, client_secret, clientSecret) or is a quoted JSON key. The
// lookbehind starts a label only at a word boundary, so a long word is scanned once.
const LABELLED = /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]{0,64}?(password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key))((?:\\?["'])?)\s*[:=]\s*(?:\\?"([^"\\\n]{8,})|\\?'([^'\\\n]{8,})|([^\s"'\\,;]{8,}))/gi;
// Code that reads or builds a value, not the value: a call, a variable, an
// environment lookup or a template.
const CODE_VALUE = /^(?:[A-Za-z_$][\w$.]*\(|\$\{?[A-Za-z_]|[<{[]|(?:process\.env|os\.environ|import\.meta|secrets|env)[.[])/;
const MASKED_VALUE = new RegExp(`^${MASKED}`, 'i');

function findLabelledSpans(text) {
  const spans = [];
  for (const found of text.matchAll(LABELLED)) {
    if (PLAIN_ASSIGNMENT.test(found[0])) continue;
    const value = found[4] ?? found[5] ?? found[6];
    if (MASKED_VALUE.test(value) || CODE_VALUE.test(value)) continue;
    // A letters-only value of a token or key label is a name or a type
    // (`nextToken: undefined`). Passwords and secrets are masked whatever they hold.
    if (!/^(?:password|passwd|secret)$/i.test(found[2]) && !/\d/.test(value)) continue;
    const end = found.index + found[0].length;
    spans.push({ start: end - value.length, end });
  }
  return spans;
}

function findSpans(pattern) {
  return (text) => [...text.matchAll(pattern)].map((found) => ({ start: found.index, end: found.index + found[0].length }));
}

const SECRET_PATTERNS = Object.freeze([
  {
    code: 'redaction.private_key',
    description: 'private key material',
    pattern: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/,
  },
  {
    code: 'redaction.aws_access_key',
    description: 'AWS access key id',
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  },
  {
    code: 'redaction.openai_key',
    description: 'OpenAI API key',
    pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/,
  },
  {
    code: 'redaction.github_token',
    description: 'GitHub token',
    pattern: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/,
  },
  {
    code: 'redaction.slack_token',
    description: 'Slack token',
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/,
  },
  {
    code: 'redaction.assignment_secret',
    description: 'credential-like assignment',
    pattern: PLAIN_ASSIGNMENT,
  },
  {
    code: 'redaction.url_userinfo',
    description: 'URL with embedded credentials',
    // The lookbehind lets a scheme start only at a token boundary; without
    // it a long word was rescanned from every character (quadratic: a 1 MiB
    // command took minutes in the guard).
    pattern: /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i,
  },
  {
    code: 'redaction.url_secret_query',
    description: 'URL query credential',
    pattern: /[?&](?:api[_-]?key|apikey|password|passwd|secret|token)=([^&#\s]{8,})/i,
  },
  // Added after ledgers existed, so all are heuristic: they mask new text, and
  // never fail a stored ledger that already holds a match.
  {
    code: 'redaction.labelled_secret',
    description: 'labelled secret value',
    heuristic: true,
    find: findLabelledSpans,
  },
  {
    code: 'redaction.github_fine_grained_token',
    description: 'GitHub fine-grained token',
    heuristic: true,
    find: findSpans(/\bgithub_pat_[A-Za-z0-9_]{20,}/g),
  },
  {
    code: 'redaction.jwt',
    description: 'JSON web token',
    heuristic: true,
    // The lookbehind starts a token only at its beginning (see url_userinfo).
    find: findSpans(/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?/g),
  },
  {
    code: 'redaction.google_api_key',
    description: 'Google API key',
    heuristic: true,
    find: findSpans(/\bAIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g),
  },
  {
    code: 'redaction.bearer_token',
    description: 'bearer token',
    heuristic: true,
    // A digit is required, so prose such as "bearer authentication" stays.
    find: findSpans(/(?<=\bbearer\s{1,8})(?=[A-Za-z._~+/=-]*\d)[A-Za-z0-9._~+/=-]{16,}/gi),
  },
  {
    code: 'redaction.keypair_bytes',
    description: 'keypair byte array',
    heuristic: true,
    find: findKeyByteSpans,
  },
  {
    code: 'redaction.mnemonic_phrase',
    description: 'seed (mnemonic) phrase',
    heuristic: true,
    find: findMnemonicSpans,
  },
]);

const REDACTED = '[redacted]';
// The shape stableMemoryId writes: `mem_<kind words>_<12 hex>`.
const MEMORY_ID = /^mem_(?:[a-z]{1,16}_){1,3}[0-9a-f]{12}$/;
const SHORT_SHA_CHARS = 7;

// `text` with only the guessed patterns applied.
export function redactHeuristics(text) {
  let result = String(text ?? '');
  for (const { find, heuristic } of SECRET_PATTERNS) {
    if (!heuristic) continue;
    for (const { start, end } of find(result).reverse()) result = `${result.slice(0, start)}${REDACTED}${result.slice(end)}`;
  }
  return result;
}

// A copy of `value` (object, array or string) with the guessed patterns
// redacted in every string, for NEW text entering the ledger or inbox. They
// are guesses, so a write is never rejected for them: the span is redacted and
// the caller reports it. `paths` lists where something was redacted, the
// original is returned untouched when nothing was.
export function scrubHeuristicSecrets(value, basePath = '$') {
  const paths = [];
  const visit = (current, path) => {
    if (typeof current === 'string') {
      const cleaned = redactHeuristics(current);
      if (cleaned !== current) paths.push(path);
      return cleaned;
    }
    if (Array.isArray(current)) return current.map((item, index) => visit(item, childPath(path, index)));
    if (isObject(current)) return Object.fromEntries(Object.entries(current).map(([key, item]) => [key, visit(item, childPath(path, key))]));
    return current;
  };
  const scrubbed = visit(value, basePath);
  return paths.length === 0 ? { value, paths } : { value: scrubbed, paths };
}

export function heuristicRedactionNote(paths) {
  return `possible secret redacted at ${paths.join(', ')}`;
}

// `text` with every span the patterns above match replaced, plus any long
// opaque token (a key-shaped run of 24 or more letters, digits, `_` or `-`
// that mixes letters and digits). For text that must be shown or stored even
// though it came from a provider's error output.
// `segmented` applies the opaque-token rule per alphanumeric segment (split on
// `- _ . /`) so identifiers such as `claude-opus-4-5-20251101` or a result
// file name survive; `keepHex` also keeps a 7-40 character lowercase hex
// segment (a git SHA). `keepIds` is for text that hands work over: memory ids
// (`mem_handoff_<12 hex>`) stay whole, and a bare 40-character commit SHA is
// cut to its first seven characters, as GitHub shows it, so it stays usable
// while an unlabelled secret of that shape is never stored in full. All default
// off: the strict whole-run rule.
export function redactSecrets(text, { segmented = false, keepHex = false, keepIds = false } = {}) {
  let result = String(text ?? '');
  for (const { pattern, find } of SECRET_PATTERNS) {
    if (find) {
      // Replace from the end so earlier offsets stay valid.
      for (const { start, end } of find(result).reverse()) result = `${result.slice(0, start)}${REDACTED}${result.slice(end)}`;
      continue;
    }
    result = result.replace(new RegExp(pattern.source, `${pattern.flags.replace('g', '')}g`), REDACTED);
  }
  result = result.replace(AWS_SECRET, (run, offset, whole) => (isPathLike(run, whole.slice(offset + run.length)) ? run : REDACTED));
  const runs = segmented ? /[A-Za-z0-9]{24,}/g : /[A-Za-z0-9_-]{24,}/g;
  return result.replace(runs, (token, offset, whole) => {
    if (keepHex && /^[0-9a-f]{7,40}$/.test(token)) return token;
    if (keepIds && MEMORY_ID.test(token)) return token;
    if (keepIds && /^[0-9a-f]{40}$/.test(token)) return token.slice(0, SHORT_SHA_CHARS);
    if (!/[A-Za-z]/.test(token) || !/\d/.test(token)) return token;
    // Part of a path or filename: preceded by `/` or followed by `.ext`.
    const inPath = whole[offset - 1] === '/' || /^\.[A-Za-z0-9]{1,8}(?![A-Za-z0-9])/.test(whole.slice(offset + token.length));
    return isWordSeparatedName(token, { inPath }) ? token : REDACTED;
  });
}

// A run joined by `-` or `_` is a file or model name (`deshred-baseline-20261203`)
// only when every segment is plainly a name part: lowercase letters (up to 12),
// digits, a short all-caps label (up to 6), or a lowercase label with a number
// (`v3`, `2026q4`); at least one segment is a real-looking word of 4+ letters;
// and no letter part looks random. A mixed-case or mixed-digit segment
// (`AbCd1234`) is key-shaped, a run of hex groups is a key, and four or more
// plain words with a short number (`correct-horse-battery-staple-42`) is a
// passphrase. In all those cases the whole run stays redacted. A run with no
// separator is never a name.
const NAME_SEGMENT = [/^[a-z]{1,12}$/, /^\d+$/, /^[A-Z]{1,6}$/, /^[a-z]{1,12}\d{1,8}$/, /^\d{1,8}[a-z]{1,12}$/];

// Letters that read like a word: some vowels (y counts) and no 5-consonant run.
function looksRandom(letters) {
  if (letters.length < 5) return false;
  const vowels = (letters.match(/[aeiouy]/g) ?? []).length;
  return vowels / letters.length < 0.2 || /[^aeiouy]{5}/.test(letters);
}

function isWordSeparatedName(run, { inPath = false } = {}) {
  if (!/[-_]/.test(run)) return false;
  const segments = run.split(/[-_]+/).filter((segment) => segment !== '');
  if (!segments.every((segment) => NAME_SEGMENT.some((shape) => shape.test(segment)))) return false;
  if (/^[0-9a-f-_]+$/.test(run)) return false;
  if (segments.some((segment) => looksRandom(segment.replace(/\d/g, '')))) return false;
  if (!segments.some((segment) => /^[a-z]{4,}$/.test(segment))) return false;
  const words = segments.filter((segment) => /^[a-z]{4,9}$/.test(segment)).length;
  // Inside a path or filename, plain words with a number are a name, not a passphrase.
  return inPath || !(words >= 4 && segments.some((segment) => /^\d{1,4}$/.test(segment)));
}

// An AWS-style secret access key: 40-44 base64 characters with a `/` or `+`,
// mixed case and a digit. Each run between separators is under 24 characters,
// so the long-run rule above never sees it.
// A path is not a secret: followed by `.ext`, or `/`-separated segments that
// are plain name parts (`Components`, `Chart2`). Random-looking segments or a
// `+` keep the run redacted.
const PATH_PART = /^[A-Za-z][a-z]{1,}\d{0,3}$/;
function isPathLike(run, after) {
  if (run.includes('+')) return false;
  if (/^\.[A-Za-z0-9]{1,8}(?![A-Za-z0-9])/.test(after) && run.includes('/')) return true;
  const parts = run.split('/').filter((part) => part !== '');
  return run.includes('/') && parts.every((part) => PATH_PART.test(part) && !looksRandom(part.replace(/\d/g, '').toLowerCase()));
}

const AWS_SECRET = /(?<![A-Za-z0-9/+])(?=[A-Za-z0-9/+]*[/+])(?=[A-Za-z0-9/+]*[a-z])(?=[A-Za-z0-9/+]*[A-Z])(?=[A-Za-z0-9/+]*\d)[A-Za-z0-9/+]{40,44}(?![A-Za-z0-9/+])/g;

function isObject(value) {
  return value !== null && typeof value === 'object';
}

function childPath(parent, child) {
  if (typeof child === 'number') return `${parent}[${child}]`;
  return parent === '$' ? `$.${child}` : `${parent}.${child}`;
}

// The keypair and seed-phrase patterns are guesses. They are ON by default,
// which is right for masking text before it leaves the machine and for new
// records. Validating records ALREADY STORED passes `{ heuristics: false }`: a
// false positive there would invalidate the whole ledger and block every
// session and write, so a guess may never fail a ledger that exists.
export function findRedactionIssues(value, basePath = '$', { heuristics = true } = {}) {
  const issues = [];

  function visit(current, path) {
    if (typeof current === 'string') {
      for (const { code, description, pattern, find, heuristic } of SECRET_PATTERNS) {
        if (heuristic && !heuristics) continue;
        if (find ? find(current).length > 0 : pattern.test(current)) {
          issues.push({
            code,
            path,
            message: `contains ${description}; redact it before storing project memory`,
          });
        }
      }
      return;
    }

    if (Array.isArray(current)) {
      current.forEach((item, index) => visit(item, childPath(path, index)));
      return;
    }

    if (isObject(current)) {
      for (const [key, item] of Object.entries(current)) {
        visit(item, childPath(path, key));
      }
    }
  }

  visit(value, basePath);
  return issues;
}

