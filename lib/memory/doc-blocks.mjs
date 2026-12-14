// Marker-delimited generated blocks inside hand-written docs:
//
//   <!-- mnema:begin traps -->
//   (generated; replaced on every sync)
//   <!-- mnema:end traps -->
//
// Parsing and syncing are pure string functions. A sync replaces only the text
// between a begin line and its end line; every byte outside the blocks,
// including the marker lines and line endings, is kept. A doc with no markers
// is never changed, and a doc with a malformed marker is refused as a whole.
// Markers must be alone on their line and are ignored inside fenced code, so
// docs can show them in examples.
import { DOC_SECTIONS, DOC_SECTION_NAMES, renderDocSectionLines } from './projections.mjs';
import { cliName } from './layout.mjs';

export function blockNotice(cli = cliName()) {
  return `_Generated from accepted project memory by \`${cli} project docs --sync-blocks\`. Edits inside this block are overwritten; change memory through review, then re-sync._`;
}

export const BLOCK_NOTICE = blockNotice();

const BEGIN_MARKER = /^[ \t]*<!--[ \t]*(mnema|aw-memory):begin[ \t]+(\S+)[ \t]*-->[ \t]*$/;
const END_MARKER = /^[ \t]*<!--[ \t]*(mnema|aw-memory):end[ \t]+(\S+)[ \t]*-->[ \t]*$/;
const FENCE = /^[ \t]{0,3}(`{3,}|~{3,})/;

function diagnostic(code, line, message) {
  return { code, line, message };
}

// Splits text into lines with their offsets and line endings, so a sync can
// splice the original string instead of re-joining it.
export function splitLines(contents) {
  const lines = [];
  const pattern = /\r?\n/g;
  let start = 0;
  let match;
  while ((match = pattern.exec(contents)) !== null) {
    lines.push({ text: contents.slice(start, match.index), start, end: match.index + match[0].length, eol: match[0] });
    start = match.index + match[0].length;
  }
  if (start < contents.length) lines.push({ text: contents.slice(start), start, end: contents.length, eol: '' });
  return lines;
}

// Tracks fenced code: a fence closes on the same character repeated at least
// as many times as the opening fence.
function fenceStep(open, text) {
  const match = FENCE.exec(text);
  if (!match) return open;
  if (open === null) return match[1];
  return match[1][0] === open[0] && match[1].length >= open.length ? null : open;
}

// Returns the well-formed blocks and a diagnostic for each malformed marker.
// Block lines are 1-based; innerStart/innerEnd are string offsets of the
// generated text between the marker lines.
export function parseDocBlocks(contents) {
  const lines = splitLines(contents);
  const blocks = [];
  const diagnostics = [];
  let fence = null;
  let open = null;

  lines.forEach((line, index) => {
    const lineNumber = index + 1;
    if (open === null) {
      fence = fenceStep(fence, line.text);
      if (fence !== null || FENCE.test(line.text)) return;
    }

    const begin = BEGIN_MARKER.exec(line.text);
    const end = END_MARKER.exec(line.text);
    if (begin) {
      if (open !== null) {
        diagnostics.push(diagnostic('docs.block_nested', lineNumber, `begin marker for "${begin[2]}" inside the open "${open.name}" block from line ${open.line}`));
        return;
      }
      if (!Object.hasOwn(DOC_SECTIONS, begin[2])) {
        diagnostics.push(diagnostic('docs.block_unknown', lineNumber, `unknown block "${begin[2]}"; known blocks: ${DOC_SECTION_NAMES.join(', ')}`));
      }
      open = { marker: begin[1], name: begin[2], line: lineNumber, innerStart: line.end, eol: line.eol || '\n' };
      return;
    }
    if (end) {
      if (open === null) {
        diagnostics.push(diagnostic('docs.block_unmatched', lineNumber, `end marker for "${end[2]}" has no begin marker`));
        return;
      }
      if (end[1] !== open.marker) {
        diagnostics.push(diagnostic('docs.block_mismatch', lineNumber, `end marker "${end[1]}:end ${end[2]}" does not match begin marker "${open.marker}:begin ${open.name}" from line ${open.line}`));
      } else if (end[2] !== open.name) {
        diagnostics.push(diagnostic('docs.block_mismatch', lineNumber, `end marker for "${end[2]}" closes the "${open.name}" block from line ${open.line}`));
      } else if (Object.hasOwn(DOC_SECTIONS, open.name)) {
        blocks.push({ name: open.name, marker: open.marker, line: open.line, endLine: lineNumber, innerStart: open.innerStart, innerEnd: line.start, eol: open.eol });
      }
      open = null;
    }
  });

  if (open !== null) {
    diagnostics.push(diagnostic('docs.block_unclosed', open.line, `"${open.name}" block has no end marker`));
  }
  return { blocks, diagnostics };
}

// The exact text a block should hold between its marker lines.
export function renderBlockInner(name, records, eol = '\n') {
  const lines = [blockNotice(), '', ...renderDocSectionLines(name, records)];
  return `${lines.join(eol)}${eol}`;
}

// Syncs every block in one doc. Returns the new contents, whether anything
// changed, each block's state (`current` or `stale` before the sync), and
// diagnostics. With diagnostics the contents are returned unchanged.
export function syncDocBlockContents(contents, records) {
  const parsed = parseDocBlocks(contents);
  if (parsed.diagnostics.length > 0) {
    return { contents, changed: false, blocks: [], diagnostics: parsed.diagnostics };
  }

  let output = contents;
  const blocks = parsed.blocks.map((block) => {
    const expected = renderBlockInner(block.name, records, block.eol);
    const current = contents.slice(block.innerStart, block.innerEnd);
    return { ...block, expected, current, state: current === expected ? 'current' : 'stale' };
  });

  // Splice from the last block backwards so earlier offsets stay valid.
  for (const block of [...blocks].reverse()) {
    if (block.state === 'stale') {
      output = `${output.slice(0, block.innerStart)}${block.expected}${output.slice(block.innerEnd)}`;
    }
  }

  return {
    contents: output,
    changed: output !== contents,
    blocks: blocks.map(({ name, line, state, current, expected }) => ({ name, line, state, current, expected })),
    diagnostics: [],
  };
}
