// Structure-aware Markdown parsing for the doc fact importer.
//
// Splits a document into sections (one per heading) and each section into
// blocks with 1-based line ranges, so every extracted fact can cite the exact
// lines it came from:
//
//   list       one list item with its continuation lines
//   paragraph  consecutive prose lines (block quotes included, markers kept)
//   code       a fenced block with its info-string language
//   table      a pipe table: header cells (and the header line) and one row
//              per data line; `end` is the last row's line
//
// Front matter, HTML comments, and the generated `mnema:begin/end` blocks
// are skipped: generated blocks come from memory, so importing them would feed
// memory back into itself. No regex here backtracks on long input: every
// pattern is anchored and linear.

import { SECTION_MAX_CHARS } from '../schema.mjs';

const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)/;
const ATX_HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const SETEXT_UNDERLINE = /^\s{0,3}(=+|-+)\s*$/;
const LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const GENERATED_BEGIN = /<!--\s*(?:mnema|aw-memory):begin\b/;
const GENERATED_END = /<!--\s*(?:mnema|aw-memory):end\b/;

function isBlank(line) {
  return line.trim() === '';
}

// Cells of one pipe-table line, without the outer pipes.
export function tableCells(line) {
  let value = line.trim();
  if (value.startsWith('|')) value = value.slice(1);
  if (value.endsWith('|') && !value.endsWith('\\|')) value = value.slice(0, -1);
  return value.split(/(?<!\\)\|/).map((cell) => cell.trim());
}

function looksLikeTableStart(lines, index) {
  return lines[index].includes('|') && index + 1 < lines.length && TABLE_SEPARATOR.test(lines[index + 1]) && lines[index + 1].includes('-');
}

// Returns { sections: [{ title, level, path, start, end, blocks }] }. The
// first section (before any heading) has title '' and level 0.
export function parseMarkdownDoc(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  if (lines.length > 0 && lines.at(-1) === '') lines.pop();
  const sections = [];
  const stack = [];
  let current = { title: '', level: 0, path: [], start: 1, end: 0, blocks: [] };
  sections.push(current);

  const openSection = (title, level, lineNumber) => {
    current.end = lineNumber - 1;
    while (stack.length > 0 && stack.at(-1).level >= level) stack.pop();
    stack.push({ title, level });
    current = { title, level, path: stack.map((item) => item.title), start: lineNumber, end: lineNumber, blocks: [] };
    sections.push(current);
  };

  let index = 0;
  // Front matter: a leading --- ... --- block.
  if (lines[0]?.trim() === '---') {
    const close = lines.findIndex((line, position) => position > 0 && line.trim() === '---');
    if (close > 0) index = close + 1;
  }

  let inComment = false;
  let inGenerated = false;
  while (index < lines.length) {
    const line = lines[index];
    const lineNumber = index + 1;

    if (inGenerated) {
      if (GENERATED_END.test(line)) inGenerated = false;
      index += 1;
      continue;
    }
    if (GENERATED_BEGIN.test(line)) {
      inGenerated = !GENERATED_END.test(line.slice(line.search(GENERATED_BEGIN) + 4));
      index += 1;
      continue;
    }
    if (inComment) {
      if (line.includes('-->')) inComment = false;
      index += 1;
      continue;
    }
    if (/^\s*<!--/.test(line)) {
      inComment = !line.includes('-->');
      index += 1;
      continue;
    }
    // Blank lines, and MDX admonition fences (`:::caution[Title]`, `:::`),
    // which only frame the text inside them.
    if (isBlank(line) || /^\s{0,3}:::/.test(line)) {
      index += 1;
      continue;
    }

    const fence = line.match(FENCE);
    if (fence) {
      const marker = fence[1];
      const body = [];
      let end = index + 1;
      while (end < lines.length && !(lines[end].trim().startsWith(marker[0].repeat(marker.length)) && lines[end].trim().replace(/[`~]/g, '') === '')) {
        body.push(lines[end]);
        end += 1;
      }
      current.blocks.push({ kind: 'code', lang: fence[2].toLowerCase(), start: lineNumber, end: Math.min(end + 1, lines.length), bodyStart: lineNumber + 1, lines: body });
      index = end + 1;
      continue;
    }

    const heading = line.match(ATX_HEADING);
    if (heading) {
      openSection(heading[2].replace(/\s+/g, ' ').trim(), heading[1].length, lineNumber);
      index += 1;
      continue;
    }

    if (looksLikeTableStart(lines, index)) {
      const header = tableCells(line);
      const rows = [];
      let end = index + 2;
      while (end < lines.length && lines[end].includes('|') && !isBlank(lines[end])) {
        rows.push({ cells: tableCells(lines[end]), line: end + 1, raw: lines[end] });
        end += 1;
      }
      current.blocks.push({ kind: 'table', header, headerRaw: line, rows, start: lineNumber, end });
      index = end;
      continue;
    }

    const item = line.match(LIST_ITEM);
    if (item) {
      const indent = item[1].length;
      const contentLines = [{ line: lineNumber, text: item[3] }];
      let end = index + 1;
      while (end < lines.length && !isBlank(lines[end]) && !LIST_ITEM.test(lines[end]) && !FENCE.test(lines[end]) && !ATX_HEADING.test(lines[end])) {
        const continuation = lines[end];
        if ((continuation.length - continuation.trimStart().length) <= indent && !/^\s/.test(continuation)) break;
        contentLines.push({ line: end + 1, text: continuation.trim() });
        end += 1;
      }
      current.blocks.push({ kind: 'list', ordered: /\d/.test(item[2]), indent, start: lineNumber, end, lines: contentLines });
      index = end;
      continue;
    }

    // Paragraph (or a setext heading when a single line is underlined).
    const contentLines = [];
    let end = index;
    while (end < lines.length && !isBlank(lines[end]) && !FENCE.test(lines[end]) && !ATX_HEADING.test(lines[end]) && !LIST_ITEM.test(lines[end]) && !looksLikeTableStart(lines, end) && !/^\s*<!--/.test(lines[end]) && !/^\s{0,3}:::/.test(lines[end])) {
      if (contentLines.length > 0 && SETEXT_UNDERLINE.test(lines[end])) break;
      contentLines.push({ line: end + 1, text: lines[end].trim() });
      end += 1;
    }
    if (contentLines.length === 1 && end < lines.length && SETEXT_UNDERLINE.test(lines[end]) && lines[end].trim().length >= 2) {
      openSection(contentLines[0].text, lines[end].trim().startsWith('=') ? 1 : 2, lineNumber);
      index = end + 1;
      continue;
    }
    if (contentLines.length === 0) {
      // A lone setext underline or similar: skip the line.
      index += 1;
      continue;
    }
    current.blocks.push({ kind: 'paragraph', start: lineNumber, end, lines: contentLines });
    index = end;
  }
  current.end = lines.length;
  return { lines, sections: sections.filter((section) => section.level > 0 || section.blocks.length > 0) };
}

// ---------------------------------------------------------------------------
// Section paths

const SECTION_SEPARATOR = ' > ';
const SECTION_ELLIPSIS = '...';

// A heading path as the `section` field stores it: the headings joined with
// " > ", on one line, at most SECTION_MAX_CHARS long. When the path is too
// long the left-most (outermost) headings go first, because the nearest
// heading says the most; a dropped prefix is marked with "...". '' when the
// path is empty (text before the first heading).
export function sectionLabel(path) {
  const parts = (path ?? []).map((part) => String(part).replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (parts.length === 0) return '';
  let dropped = false;
  const render = () => `${dropped ? `${SECTION_ELLIPSIS}${SECTION_SEPARATOR}` : ''}${parts.join(SECTION_SEPARATOR)}`;
  while (render().length > SECTION_MAX_CHARS && parts.length > 1) {
    parts.shift();
    dropped = true;
  }
  const label = render();
  return label.length > SECTION_MAX_CHARS ? `${label.slice(0, SECTION_MAX_CHARS - SECTION_ELLIPSIS.length).trimEnd()}${SECTION_ELLIPSIS}` : label;
}

// The section label at a 1-based line: the last section that starts at or
// before it. '' before the first heading.
export function sectionLabelAt(sections, line) {
  let found = null;
  for (const section of sections) {
    if (section.start > line) break;
    found = section;
  }
  return found ? sectionLabel(found.path) : '';
}

// The first section of a Markdown document whose heading path renders as
// `label` (sectionLabel): { start, end, text } with 1-based inclusive lines and
// the section's own text (its heading down to the next heading of any level,
// trailing blank space ignored), or null when the document has no such section.
// Freshness uses it to compare one section across two versions of a doc.
export function findSection(text, label) {
  if (typeof label !== 'string' || label === '') return null;
  const { lines, sections } = parseMarkdownDoc(text);
  const found = sections.find((section) => section.level > 0 && sectionLabel(section.path) === label);
  if (!found) return null;
  const end = Math.max(found.start, Math.min(found.end, lines.length));
  return { start: found.start, end, text: lines.slice(found.start - 1, end).join('\n').trimEnd() };
}
