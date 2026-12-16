import { readFile } from 'node:fs/promises';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { MEMORY_TOOLS } from '../lib/memory/mcp-tools.mjs';

// docs/memory-mcp-tools.md and docs/mcp/index.md are maintained by hand. These
// tests compare them with the tool definitions, so a new, renamed or removed
// tool fails here until both pages are updated.

const toolNames = MEMORY_TOOLS.map((tool) => tool.name);
const readOnly = new Map(MEMORY_TOOLS.map((tool) => [tool.name, tool.annotations?.readOnlyHint === true]));

// Normalize line endings so a CRLF checkout (Windows autocrlf) reads the same as LF.
const toolsPage = (await readFile(fromRepoRoot('docs', 'memory-mcp-tools.md'), 'utf8')).replace(/\r\n/g, '\n');
const indexPage = (await readFile(fromRepoRoot('docs', 'mcp', 'index.md'), 'utf8')).replace(/\r\n/g, '\n');

const sorted = (list) => [...list].sort();

// "## mnema_x" headings only; other "##" headings (for example "Thread tools") are not tools.
function toolSections(page) {
  return [...page.matchAll(/^## (mnema_\w+)\s*$/gm)].map((m) => m[1]);
}

// Rows of the index table: | `mnema_x` | purpose | Read / Write (...) |
function indexRows(page) {
  return [...page.matchAll(/^\| `(mnema_\w+)` \|.*\| (Read|Write)\b[^|]*\|\s*$/gm)].map((m) => ({ name: m[1], label: m[2] }));
}

function statedCount(page) {
  const match = page.match(/^description: "The (\d+) tools /m);
  return match ? Number(match[1]) : null;
}

test('memory-mcp-tools.md has one section per defined tool and no others', () => {
  assert.deepEqual(sorted(toolSections(toolsPage)), sorted(toolNames));
});

test('mcp/index.md lists every defined tool once and no other mnema_* tool in its table', () => {
  const names = indexRows(indexPage).map((row) => row.name);
  assert.deepEqual(sorted(names), sorted(toolNames));
});

test('memory-mcp-tools.md front-matter count equals the number of tools', () => {
  assert.equal(statedCount(toolsPage), toolNames.length);
});

test('mcp/index.md labels Read for read-only tools and Write for the rest', () => {
  for (const { name, label } of indexRows(indexPage)) {
    assert.equal(label, readOnly.get(name) ? 'Read' : 'Write', `${name} is labelled ${label}`);
  }
});

test('the checks catch drift in scratch copies of the pages', () => {
  const missingSection = toolsPage.replace('## mnema_status\n', '## mnema_status_gone\n');
  assert.notDeepEqual(sorted(toolSections(missingSection)), sorted(toolNames));

  const missingRow = indexPage.split('\n').filter((line) => !line.startsWith('| `mnema_report`')).join('\n');
  assert.notDeepEqual(sorted(indexRows(missingRow).map((row) => row.name)), sorted(toolNames));

  assert.notEqual(statedCount(toolsPage.replace(`The ${toolNames.length} tools`, `The ${toolNames.length - 1} tools`)), toolNames.length);

  const wrongLabel = indexPage.replace(/(\| `mnema_boot` \|.*\| )Read/, '$1Write');
  assert.notDeepEqual(indexRows(wrongLabel).find((row) => row.name === 'mnema_boot'), { name: 'mnema_boot', label: 'Read' });
});
