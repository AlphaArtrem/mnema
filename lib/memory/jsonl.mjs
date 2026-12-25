// JSONL parsing and reading shared by the store and the write layer. Kept free
// of write-path imports so the write layer (write-layer.mjs) can use it without
// an import cycle through store.mjs.
import { readFile, stat } from 'node:fs/promises';
import { cliName } from './layout.mjs';
import { relative } from 'node:path';

export async function pathExists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export function parseJsonl(contents, { source = 'events.jsonl' } = {}) {
  const records = [];
  const diagnostics = [];
  const lines = contents.split(/\r?\n/);

  lines.forEach((line, index) => {
    if (line.trim() === '') return;

    try {
      records.push(JSON.parse(line));
    } catch (error) {
      diagnostics.push({
        code: 'ledger.malformed_jsonl',
        path: `${source}:${index + 1}`,
        message: error.message,
      });
    }
  });

  return { records, diagnostics };
}

// Parses record input given by the user (a --file or stdin): one JSON object,
// one JSON array, or JSONL. Text that is exactly one JSON value is read as
// such; anything else is read line by line, so a bad line is reported by line
// number. Throws an error carrying `diagnostics` when a line does not parse.
export function parseMemoryInput(contents, { source = 'input' } = {}) {
  const trimmed = contents.trim();
  if (trimmed === '') return [];

  try {
    const value = JSON.parse(trimmed);
    return Array.isArray(value) ? value : [value];
  } catch {
    // Not one JSON value: read it as JSONL below, which names the bad line.
  }

  const parsed = parseJsonl(contents, { source });
  if (parsed.diagnostics.length > 0) {
    const error = new Error(parsed.diagnostics.map(({ code, path, message }) => `${code} ${path}: ${message}`).join('\n'));
    error.diagnostics = parsed.diagnostics;
    throw error;
  }
  return parsed.records;
}

// A live file may end with an unterminated line that does not parse: an
// append in progress in another process, or one a crash cut short. Readers
// outside the memory lock skip it; the next lock holder (and validate, doctor,
// and upkeep) repairs it, quarantining the bytes if they never complete
// (write-layer.mjs). A complete line that only lacks its newline is kept.
export function withoutPartialTail(contents) {
  if (contents === '' || contents.endsWith('\n')) return contents;
  const newline = contents.lastIndexOf('\n');
  const tail = contents.slice(newline + 1);
  try {
    JSON.parse(tail);
    return contents;
  } catch {
    return contents.slice(0, newline + 1);
  }
}

// Reads one JSONL file of memory records. A missing file is empty, unless
// `required`, which reports `ledger.missing` (the project ledger must exist;
// a shared store's files appear on first write).
export async function readJsonlFile(filePath, { required = false } = {}) {
  const source = relative(process.cwd(), filePath) || filePath;
  let contents;
  try {
    contents = await readFile(filePath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (!required) return { records: [], diagnostics: [] };
    return {
      records: [],
      diagnostics: [{
        code: 'ledger.missing',
        path: source,
        message: `memory ledger does not exist; run ${cliName()} init first`,
      }],
    };
  }
  return parseJsonl(withoutPartialTail(contents), { source });
}

// Serializes records as JSONL text ('' for none).
export function renderJsonl(records) {
  return records.length > 0 ? `${records.map((record) => JSON.stringify(record)).join('\n')}\n` : '';
}

// The text that appends `records` to a file whose current text is `existing`
// (a newline first when the file does not end with one).
export function appendText(existing, records) {
  if (records.length === 0) return '';
  const prefix = existing === null || existing === '' || existing.endsWith('\n') ? '' : '\n';
  return `${prefix}${renderJsonl(records)}`;
}

// Replaces whole lines for the given record ids and appends new records.
// Lines for every other record are kept byte-for-byte. Throws when a
// replacement id is not in the text.
export function replaceJsonlLines(contents, replacements, appended = []) {
  const pending = new Map(replacements);
  const lines = contents.split(/\r?\n/).filter((line) => line.trim() !== '').map((line) => {
    const id = JSON.parse(line).id;
    if (!pending.has(id)) return line;
    const replacement = pending.get(id);
    pending.delete(id);
    return JSON.stringify(replacement);
  });
  if (pending.size > 0) {
    throw new Error(`cannot replace missing ledger record(s): ${[...pending.keys()].join(', ')}`);
  }
  const output = [...lines, ...appended.map((record) => JSON.stringify(record))];
  return output.length > 0 ? `${output.join('\n')}\n` : '';
}
