// Project memory scaffold: `mnema scaffold adopt-existing|create-new`.
//
// One command that inspects a repository, returns a concrete file plan, and
// (unless it is a dry run) applies the plan:
//
// - initializes `.mnema/` through the existing `initMemoryProject`
// - writes `policy.yaml` with the chosen guard mode, human-only commands, and
//   auto-review enabled from hooks (AI reviewer `auto`), only when no policy
//   exists (an existing policy is never overwritten)
// - imports existing docs (typed facts from the deterministic rules; AI
//   extraction continues later through `mnema import docs` or upkeep),
//   scripts, or git history as candidates only
// - excludes the generated `.mnema/cache/` and the machine-specific
//   `.mnema/bin/` shim in `.git/info/exclude` (local to this clone; `.gitignore`
//   is only proposed, never edited)
// - adds the committed team files through init (hook-install.mjs
//   ensureTeamFiles): `.mnema/.gitignore` for machine-local files and a
//   `.mnema/*.jsonl merge=mnema-ledger` line in `.gitattributes` (appended,
//   never rewritten)
// - records unresolved setup choices as candidate `open_question` records
// - writes projections
// - wires the agent protocol: in `create-new` it creates missing instruction
//   files; otherwise it writes a proposal (instructions.mjs: the protocol
//   section plus a precise diff that replaces only the passages telling agents
//   to load context from docs) and never edits an existing one
// - writes a `context` policy section with `docs_access: warn` and the human
//   docs it found (context-config.mjs), so agents reading docs the user did
//   not ask for get a note from the hooks
//
// - installs harness and git hooks (`--hooks`, default `claude,git`) through
//   hook-install.mjs, which merges into `.claude/settings.json` and chains
//   existing git hooks instead of replacing them
// - installs the nightly upkeep schedule (`--schedule`, default `local`)
//   through schedule.mjs: a per-user launchd agent, systemd user timer, or
//   crontab line outside the project, printed with how to remove it. It is
//   skipped when the CI environment variable is set unless asked for.
//
// Every other write outside `.mnema/projections/` uses the `wx` flag, so a
// file that exists is kept byte-for-byte, and a re-run only regenerates
// projections (which are deterministic) and skips already-recorded candidates.
//
// The agent protocol text is canonical in instructions.mjs. A reference document
// repeats it, and test/memory-scaffold.test.mjs asserts the two match.
import { execFile as execFileCallback } from 'node:child_process';
import { appendFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { initMemoryProject, memoryPaths } from './store.mjs';
import { defaultPolicy, loadPolicy, POLICY_MODES, renderPolicyFile, validatePolicy } from './policy.mjs';
import { scaffoldAutoReviewSection } from './auto-review-config.mjs';
import { scaffoldFreshnessSection } from './freshness-config.mjs';
import { scaffoldRetrievalSection } from './retrieval-adapters/config.mjs';
import { PROJECTION_FILENAMES, writeMemoryProjections } from './projections.mjs';
import { parseDocBlocks, syncDocBlockContents } from './doc-blocks.mjs';
import { DOC_FILE_EXTENSIONS, DOC_FILE_LIMITS } from './doc-files.mjs';
import { candidateRecord, collectFiles, isoNow, stableMemoryId } from './importers/common.mjs';
import { DOC_EXTENSIONS, extractDocFacts, importDocPlaceholders } from './importers/docs.mjs';
import { normalizeDocImportConfig } from './doc-import-config.mjs';
import { readDocCoverage, writeDocCoverage } from './doc-coverage.mjs';
import { importScriptCandidates } from './importers/scripts.mjs';
import { importGitCandidates } from './importers/git.mjs';
import {
  appendImportCandidates,
  loadValidatedCorpus,
  loadValidatedLedger,
  partitionValidCandidates,
} from './operations.mjs';
import { applyHooks, GITATTRIBUTES_LINE, GITATTRIBUTES_PATH, MEMORY_GITIGNORE_LINES, MEMORY_GITIGNORE_PATH, normalizeHookTargets, gitHooksInstalled, renderHookChanges, setGitHooksOff } from './hook-install.mjs';
import { scaffoldUpkeepSection } from './upkeep-config.mjs';
import { installSchedule, renderScheduleChanges, SCHEDULE_MODES } from './schedule.mjs';
import { scaffoldContextSection } from './context-config.mjs';
import { planDocImport, renderDocImportPlan } from './doc-import-plan.mjs';
import { isHumanDoc } from './human-docs.mjs';
import {
  AGENT_PROTOCOL_HEADING,
  findContextBlocks,
  hasAgentProtocol,
  INSTRUCTION_FILES,
  newAgentsFile,
  PLACEHOLDER_NOTE,
  planInstructionPatch,
  proposalPath,
  protocolState,
  renderAgentProtocolSection,
  writeInstructionProposal,
} from './instructions.mjs';
import { cliName, resolveStoreLayout, storeDirPosix } from './layout.mjs';

export { AGENT_PROTOCOL_HEADING, hasAgentProtocol, INSTRUCTION_FILES, PLACEHOLDER_NOTE, proposalPath, renderAgentProtocolSection };

const execFile = promisify(execFileCallback);

export const SCAFFOLD_MODES = Object.freeze(['adopt-existing', 'create-new']);
export const SCAFFOLD_IMPORT_SOURCES = Object.freeze(['docs', 'scripts', 'git']);
export const SCAFFOLD_GIT_LIMIT = 10;
// Docs the scaffold writes carry PLACEHOLDER_NOTE (instructions.mjs) until
// someone rewrites them. A doc that still has it is a placeholder: it is not
// imported as a candidate and does not count as hand-written prose.

// Validation commands every scaffolded project can run.
export const VALIDATE_COMMANDS = Object.freeze([
  `${cliName()} validate`,
  `${cliName()} project docs --check`,
  `${cliName()} boot --task "<task>"`,
  `${cliName()} guard --cmd "<command>"`,
  `${cliName()} docs drift`,
  `${cliName()} review list`,
  `${cliName()} schedule status`,
  `${cliName()} upkeep --dry-run`,
]);

const SCRIPT_DIRS = Object.freeze(['scripts', 'bin', 'tools']);
const GENERATED_DIRS = Object.freeze(['dist', 'build', 'out', 'public', 'coverage', 'target', '.next', '.agents']);
// Directories the inventory walk never enters: VCS, memory, dependencies, and
// generated output (listed separately above).
const WALK_SKIP = new Set(['.git', '.mnema', 'node_modules', ...GENERATED_DIRS]);
const WALK_LIMITS = Object.freeze({ depth: 4, files: 5000 });
const TEST_FILE = /(^|\/)(test|tests|__tests__|spec)\/|\.(test|spec)\.[a-z0-9]+$|(^|\/)test_[^/]+\.py$/;
const DOC_ROLES = Object.freeze({
  state: /state|status|tracker|progress/i,
  handoff: /handoff|next-steps/i,
  traps: /hazard|trap|pitfall|gotcha/i,
  plan: /plan|roadmap/i,
});
const cacheIgnoreLine = () => `${storeDirPosix()}/cache/`;
// The per-clone shim (hook-install.mjs) holds an absolute path on this machine.
const binIgnoreLine = () => `${resolveStoreLayout().binDirSegments.join('/')}/`;
const localIgnoreLines = () => [cacheIgnoreLine(), binIgnoreLine()];
// True when a .gitignore line covers `path` or a folder above it.
const ignoresPath = (line, path) => {
  const pattern = line.replace(/^\//, '').replace(/\/$/, '');
  return pattern !== '' && `${path.replace(/\/$/, '')}/`.startsWith(`${pattern}/`);
};

function diagnostic(code, path, message) {
  return { code, path, message };
}

function failure(diagnostics) {
  return { ok: false, diagnostics };
}

async function pathKind(path) {
  try {
    const info = await stat(path);
    return info.isDirectory() ? 'dir' : 'file';
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

async function readTextOrNull(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// Code-point order, so output does not depend on the locale.
function byCodePoint(left, right) {
  return left < right ? -1 : Number(left > right);
}

// A directory with its own `.git` (a nested repository, submodule, or linked
// worktree such as .claude/worktrees/<name>) is another checkout.
async function isNestedCheckout(path) {
  return await pathKind(join(path, '.git')) !== null;
}

// Bounded walk returning posix paths relative to the root. Symlinks and nested
// checkouts are skipped, so the walk cannot leave the project or count another
// checkout's files (pilot bug B12: worktrees tripled the test-file count).
async function walkProject(root) {
  const files = [];
  let truncated = false;

  async function visit(relativeDir, depth) {
    let entries;
    try {
      entries = await readdir(join(root, relativeDir), { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'EACCES') return;
      throw error;
    }
    entries.sort((left, right) => byCodePoint(left.name, right.name));
    for (const entry of entries) {
      if (files.length >= WALK_LIMITS.files) {
        truncated = true;
        return;
      }
      const path = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!WALK_SKIP.has(entry.name) && depth < WALK_LIMITS.depth && !await isNestedCheckout(join(root, path))) await visit(path, depth + 1);
      } else if (entry.isFile()) {
        files.push(path);
      }
    }
  }

  await visit('', 0);
  return { files, truncated };
}

function isDocFile(path) {
  const dot = path.lastIndexOf('.');
  return dot > 0 && DOC_FILE_EXTENSIONS.includes(path.slice(dot).toLowerCase());
}

async function countJsonlLines(path) {
  const contents = await readTextOrNull(path);
  if (contents === null) return 0;
  return contents.split(/\r?\n/).filter((line) => line.trim() !== '').length;
}

// ---------------------------------------------------------------------------
// Inspection (read-only)

// Describes what the repository already has. Read-only and safe on a missing
// root (everything is reported absent).
export async function inspectProject(root) {
  const projectRoot = resolve(root);
  const paths = memoryPaths(projectRoot);
  const { files, truncated } = await walkProject(projectRoot);

  // Docs: root-level doc files and everything under docs/.
  const docFiles = files.filter((path) => isDocFile(path) && (!path.includes('/') || path.startsWith('docs/')));
  const docs = [];
  for (const path of docFiles.slice(0, DOC_FILE_LIMITS.files)) {
    const absolute = join(projectRoot, path);
    const info = await stat(absolute);
    if (info.size > DOC_FILE_LIMITS.bytes) {
      docs.push({ path, roles: [], markers: false, placeholder: false, oversized: true });
      continue;
    }
    const contents = await readFile(absolute, 'utf8');
    const name = basename(path).toLowerCase();
    docs.push({
      path,
      roles: Object.entries(DOC_ROLES).filter(([, pattern]) => pattern.test(name)).map(([role]) => role),
      markers: parseDocBlocks(contents).blocks.length > 0,
      placeholder: contents.includes(PLACEHOLDER_NOTE),
    });
  }

  const instructionFiles = [];
  const patch = await planInstructionPatch(projectRoot, { createMissing: false });
  for (const path of INSTRUCTION_FILES) {
    const contents = await readTextOrNull(join(projectRoot, path));
    const target = patch.targets.find((item) => item.path === path);
    instructionFiles.push({
      path,
      exists: contents !== null,
      has_protocol: contents !== null && hasAgentProtocol(contents),
      protocol: contents === null ? 'missing' : protocolState(contents),
      context_passages: contents === null ? 0 : findContextBlocks(contents).length,
      points_to_agents: path !== 'AGENTS.md' && contents !== null && contents.includes('AGENTS.md'),
      placeholder: contents !== null && contents.includes(PLACEHOLDER_NOTE),
      patch: target ? { action: target.action, reason: target.reason } : null,
    });
  }

  const topLevel = async (names) => {
    const found = [];
    for (const name of names) if (await pathKind(join(projectRoot, name)) === 'dir') found.push(name);
    return found;
  };
  const scriptDirs = await topLevel(SCRIPT_DIRS);
  const gitignore = await readTextOrNull(join(projectRoot, '.gitignore'));
  const exclude = await gitExcludeState(projectRoot);

  return {
    root_exists: await pathKind(projectRoot) === 'dir',
    walk_truncated: truncated,
    docs,
    instruction_files: instructionFiles,
    readme: await pathKind(join(projectRoot, 'README.md')) === 'file',
    docs_dir: await pathKind(join(projectRoot, 'docs')) === 'dir',
    script_dirs: scriptDirs,
    script_files: files.filter((path) => scriptDirs.some((dir) => path.startsWith(`${dir}/`))).length,
    test_files: files.filter((path) => TEST_FILE.test(path)).length,
    generated_dirs: await topLevel(GENERATED_DIRS),
    git: await pathKind(join(projectRoot, '.git')) !== null,
    gitignore: {
      exists: gitignore !== null,
      ignores_cache: gitignore !== null && gitignore.split(/\r?\n/).some((line) => ignoresPath(line.trim(), cacheIgnoreLine())),
    },
    git_exclude: exclude,
    team_files: {
      memory_gitignore: await teamFileState(join(projectRoot, MEMORY_GITIGNORE_PATH), MEMORY_GITIGNORE_LINES),
      gitattributes: await teamFileState(join(projectRoot, GITATTRIBUTES_PATH), [GITATTRIBUTES_LINE]),
    },
    memory: {
      initialized: await pathKind(paths.events) === 'file',
      policy: await pathKind(paths.policy) === 'file',
      proposal: await pathKind(join(projectRoot, proposalPath())) === 'file',
      ledger_records: await countJsonlLines(paths.events),
      inbox_records: await countJsonlLines(paths.inbox),
      existing: {
        events: await pathKind(paths.events) === 'file',
        inbox: await pathKind(paths.inbox) === 'file',
        schemasLock: await pathKind(paths.schemasLock) === 'file',
        projections: await pathKind(paths.projections) === 'dir',
        cache: await pathKind(paths.cache) === 'dir',
      },
    },
  };
}

// { exists, missing } for a committed team file (hook-install.mjs).
async function teamFileState(path, wanted) {
  const text = await readTextOrNull(path);
  const present = new Set((text ?? '').split(/\r?\n/).map((line) => line.trim()));
  return { exists: text !== null, missing: wanted.filter((line) => !present.has(line)) };
}

// `.git/info/exclude` of this checkout (git resolves it for linked worktrees
// too): { path, missing: [lines not yet there] }, or null outside a git work
// tree or without git.
async function gitExcludeState(root) {
  let path;
  try {
    const { stdout } = await execFile('git', ['rev-parse', '--git-path', 'info/exclude'], { cwd: root });
    path = stdout.trim();
  } catch (error) {
    if (error.code === 'ENOENT' || typeof error.code === 'number') return null;
    throw error;
  }
  const absolute = isAbsolute(path) ? path : resolve(root, path);
  const lines = ((await readTextOrNull(absolute)) ?? '').split(/\r?\n/).map((line) => line.trim());
  return {
    path: absolute,
    missing: localIgnoreLines().filter((wanted) => !lines.some((line) => ignoresPath(line, wanted))),
  };
}

// Appends the missing lines to .git/info/exclude. Returns the lines added.
async function updateGitExclude(state) {
  if (!state || state.missing.length === 0) return [];
  const current = (await readTextOrNull(state.path)) ?? '';
  await mkdir(dirname(state.path), { recursive: true });
  const prefix = current === '' || current.endsWith('\n') ? '' : '\n';
  await appendFile(state.path, `${prefix}# mnema: generated cache and the per-clone command shim\n${state.missing.join('\n')}\n`, 'utf8');
  return state.missing;
}

// Root-level handoff, state or tracker, and traps files (outside docs/) for
// the policy's human_docs globs.
function rootHumanDocs(inventory) {
  return inventory.docs
    .filter((doc) => !doc.path.includes('/') && doc.roles.some((role) => ['handoff', 'state', 'traps'].includes(role)))
    .map((doc) => doc.path)
    .filter((path) => isHumanDoc(path, { globs: ['*'] }));
}

// Hand-written docs: existing doc files that are not scaffold placeholders.
function handWrittenDocs(inventory) {
  return inventory.docs.filter((doc) => !doc.placeholder);
}

function docsWithRole(inventory, role) {
  return inventory.docs.filter((doc) => doc.roles.includes(role)).map((doc) => doc.path);
}

// ---------------------------------------------------------------------------
// Minimal docs for create-new. Each holds the placeholder line and, where it
// lists memory, generated blocks filled from the ledger before writing.

function minimalDocTemplates(root) {
  const name = basename(resolve(root)) || 'Project';
  return {
    'README.md': [
      `# ${name}`,
      '',
      PLACEHOLDER_NOTE,
      '',
      `Agent instructions are in \`AGENTS.md\`. Project memory lives in \`${storeDirPosix()}/\`.`,
      '',
    ].join('\n'),
    'docs/state.md': [
      '# Project State',
      '',
      PLACEHOLDER_NOTE,
      '',
      'Write what exists today and the single next action here. The blocks below come from accepted',
      'project memory.',
      '',
      '## Current State',
      '',
      '<!-- mnema:begin current-state -->',
      '<!-- mnema:end current-state -->',
      '',
      '## Handoff',
      '',
      '<!-- mnema:begin handoff -->',
      '<!-- mnema:end handoff -->',
      '',
      '## Open Questions',
      '',
      '<!-- mnema:begin open-questions -->',
      '<!-- mnema:end open-questions -->',
      '',
    ].join('\n'),
    'docs/hazards.md': [
      '# Hazards',
      '',
      PLACEHOLDER_NOTE,
      '',
      'Predicted hazards stay prose here until an incident confirms them. Confirmed traps and failed',
      'approaches come from accepted project memory.',
      '',
      '<!-- mnema:begin traps -->',
      '<!-- mnema:end traps -->',
      '',
    ].join('\n'),
  };
}

function claudeFileContents() {
  return [
    '# Agent Instructions',
    '',
    PLACEHOLDER_NOTE,
    '',
    'Read `AGENTS.md`. It holds this project\'s agent instructions, including the project memory',
    'protocol.',
    '',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Planning (pure)

function memoryLayoutEntries(inventory) {
  const existing = inventory.memory.existing;
  const entry = (path, present, created) => ({
    path,
    action: present ? 'keep' : 'create',
    reason: present ? 'already exists' : created,
  });
  return [
    entry(`${storeDirPosix()}/events.jsonl`, existing.events, 'empty append-only ledger'),
    entry(`${storeDirPosix()}/inbox.jsonl`, existing.inbox, 'empty review queue'),
    entry(`${storeDirPosix()}/schemas.lock.json`, existing.schemasLock, 'schema version lock'),
    entry(`${storeDirPosix()}/cache/`, existing.cache, 'generated query index directory'),
    entry(`${storeDirPosix()}/projections/`, existing.projections, 'generated projection directory'),
  ];
}

function policyEntry(inventory, options) {
  if (inventory.memory.policy) {
    return { path: `${storeDirPosix()}/policy.yaml`, action: 'keep', reason: 'an existing policy is never overwritten' };
  }
  const count = options.humanOnly.length;
  return {
    path: `${storeDirPosix()}/policy.yaml`,
    action: 'create',
    reason: `guard mode ${options.guardMode}, ${count} human-only command pattern(s)`,
  };
}

function createNewDocEntries(inventory, { withDocs = false } = {}) {
  const entries = [];
  const exists = (path) => inventory.docs.some((doc) => doc.path === path);
  entries.push(exists('README.md')
    ? { path: 'README.md', action: 'keep', reason: 'already exists' }
    : { path: 'README.md', action: 'create', reason: 'minimal placeholder' });

  if (!withDocs) return entries;

  const roleDoc = (path, role, label) => {
    if (exists(path)) return { path, action: 'keep', reason: 'already exists' };
    const others = docsWithRole(inventory, role);
    if (others.length > 0) {
      return { path, action: 'skip', reason: `${label} already exists (${others.join(', ')}); add mnema blocks there by hand` };
    }
    return { path, action: 'create', reason: `placeholder ${label} with generated mnema blocks` };
  };
  entries.push(roleDoc('docs/state.md', 'state', 'state tracker'));
  entries.push(roleDoc('docs/hazards.md', 'traps', 'hazards file'));
  return entries;
}

function gitignoreEntry(inventory, mode) {
  if (inventory.gitignore.ignores_cache) return null;
  if (!inventory.gitignore.exists && mode === 'create-new') {
    return { path: '.gitignore', action: 'create', reason: `ignores the generated ${cacheIgnoreLine()} and the per-clone ${binIgnoreLine()}` };
  }
  return null;
}

// The committed team files init adds (hook-install.mjs ensureTeamFiles).
function teamFileEntries(inventory) {
  const entry = (path, state, created) => {
    if (state.missing.length === 0) return { path, action: 'keep', reason: 'already present' };
    return { path, action: state.exists ? 'update' : 'create', reason: created };
  };
  return [
    entry(MEMORY_GITIGNORE_PATH, inventory.team_files.memory_gitignore, 'commits the ledgers, ignores machine-local files (cache, locks, hook state and logs)'),
    entry(GITATTRIBUTES_PATH, inventory.team_files.gitattributes, `appends \`${GITATTRIBUTES_LINE}\` so two clones' ledger appends merge cleanly`),
  ];
}

// Local ignore lines for this clone only; the file lives inside .git.
function gitExcludeEntry(inventory) {
  if (!inventory.git_exclude || inventory.git_exclude.missing.length === 0) return null;
  return { path: '.git/info/exclude', action: 'update', reason: `adds ${inventory.git_exclude.missing.join(', ')} for this clone only, so a \`git add -A\` never commits the cache` };
}

// Decides what happens to AGENTS.md and CLAUDE.md. Existing files are never
// edited; create-new creates missing ones; everything else is proposed
// (instructions.mjs): the protocol section when it is missing or outdated,
// and a rewrite of passages that tell agents to load context from docs.
function instructionEntries(inventory, mode) {
  const byPath = Object.fromEntries(inventory.instruction_files.map((file) => [file.path, file]));
  const noneExist = inventory.instruction_files.every((file) => !file.exists);
  return INSTRUCTION_FILES.flatMap((path) => {
    const file = byPath[path];
    // Existing files follow the instruction patch plan (instructions.mjs).
    if (file.exists) return [{ path, action: file.patch.action === 'keep' ? 'keep' : 'propose', reason: file.patch.reason }];
    if (mode === 'create-new') {
      return [{
        path,
        action: 'create',
        reason: path === 'AGENTS.md' ? 'placeholder with the project memory protocol' : 'placeholder pointing to AGENTS.md',
      }];
    }
    if (path === 'AGENTS.md' && noneExist) {
      return [{ path, action: 'propose', reason: 'missing; create it with the proposed section' }];
    }
    return [{ path, action: 'skip', reason: 'missing; adopt-existing does not create instruction files' }];
  });
}

function importPlan(inventory, options) {
  if (options.imports === null) return [];
  const docPaths = ['README.md', 'AGENTS.md', 'CLAUDE.md', 'docs'].filter((path) => (path === 'docs'
    ? inventory.docs_dir
    : inventory.docs.some((doc) => doc.path === path) || inventory.instruction_files.some((file) => file.path === path && file.exists)));
  return options.imports.map((source) => {
    if (source === 'docs') {
      return docPaths.length > 0
        ? { source, paths: docPaths, state: 'planned' }
        : { source, paths: [], state: 'skipped', reason: 'no existing docs' };
    }
    if (source === 'scripts') {
      return inventory.script_dirs.length > 0
        ? { source, paths: inventory.script_dirs, state: 'planned' }
        : { source, paths: [], state: 'skipped', reason: `no ${SCRIPT_DIRS.join(', ')} directory` };
    }
    return inventory.git
      ? { source, paths: [], state: 'planned', limit: SCAFFOLD_GIT_LIMIT }
      : { source, paths: [], state: 'skipped', reason: 'not a git repository' };
  });
}

// Setup choices the command cannot make. Each becomes a candidate
// `open_question` with a key-derived id, so re-runs never duplicate it.
function setupQuestions(inventory, options, policySummary) {
  const questions = [];
  if (policySummary.human_only_commands.length === 0) {
    questions.push({
      key: 'human-only-commands',
      subject: 'scaffold setup: human-only commands',
      statement: 'Which commands may only a human or operator run in this project? The guard policy lists none in human_only_commands, so guard cannot return needs_human for a command until they are added to .mnema/policy.yaml.',
    });
  }

  const hasExisting = handWrittenDocs(inventory).length > 0 || inventory.script_dirs.length > 0;
  if (options.imports === null && hasExisting) {
    questions.push({
      key: 'import-scope',
      subject: 'scaffold setup: import scope',
      statement: 'Which existing docs, scripts, or git history should enter project memory as review candidates? The scaffold imported nothing; run mnema import docs, scripts, or git with the chosen paths.',
    });
  }

  const handWritten = handWrittenDocs(inventory);
  if (handWritten.length > 0 && !handWritten.some((doc) => doc.markers)) {
    const generated = inventory.generated_dirs.length > 0
      ? ` Generated output directories found: ${inventory.generated_dirs.join(', ')}.`
      : '';
    questions.push({
      key: 'generated-doc-boundaries',
      subject: 'scaffold setup: generated doc boundaries',
      statement: `Which doc sections should become generated mnema blocks, and which docs stay hand-authored? No existing doc has mnema markers, and projections are written only to .mnema/projections/.${generated}`,
    });
  }
  return questions;
}

function questionRecord(question, mode, now) {
  return candidateRecord({
    id: stableMemoryId('scaffold_question', [question.key]),
    type: 'open_question',
    scope: 'project',
    subject: question.subject,
    statement: question.statement,
    evidence: [{
      kind: 'command',
      ref: `mnema scaffold ${mode}`,
      quote: `open setup question: ${question.key}`,
      observed_at: isoNow(now),
    }],
    tags: ['scaffold', 'setup'],
    confidence: 'medium',
    now,
  });
}

// Pure: the file plan, import plan, and setup questions for an inventory.
export function planScaffold(inventory, options, policySummary) {
  const files = [
    ...memoryLayoutEntries(inventory),
    policyEntry(inventory, options),
    ...Object.values(PROJECTION_FILENAMES).sort(byCodePoint).map((filename) => ({
      path: `${storeDirPosix()}/projections/${filename}`,
      action: 'generate',
      reason: 'regenerated from accepted memory on every run',
    })),
  ];
  if (options.mode === 'create-new') files.push(...createNewDocEntries(inventory, options));
  const ignore = gitignoreEntry(inventory, options.mode);
  if (ignore) files.push(ignore);
  const exclude = gitExcludeEntry(inventory);
  if (exclude) files.push(exclude);
  files.push(...teamFileEntries(inventory));

  const instructions = instructionEntries(inventory, options.mode);
  files.push(...instructions);
  const proposed = instructions.filter((entry) => entry.action === 'propose');
  if (proposed.length > 0) {
    files.push(inventory.memory.proposal
      ? { path: proposalPath(), action: 'keep', reason: 'an existing proposal is kept; delete it to regenerate' }
      : { path: proposalPath(), action: 'create', reason: `agent instruction patch for ${proposed.map((entry) => entry.path).join(', ')}` });
  }

  return {
    files,
    proposalTargets: proposed,
    imports: importPlan(inventory, options),
    questions: setupQuestions(inventory, options, policySummary),
  };
}

// ---------------------------------------------------------------------------
// Options

export function normalizeScaffoldOptions(input = {}) {
  const diagnostics = [];
  const mode = input.mode;
  if (!SCAFFOLD_MODES.includes(mode)) {
    diagnostics.push(diagnostic('scaffold.mode', 'mode', `must be one of: ${SCAFFOLD_MODES.join(', ')}`));
  }

  const guardMode = input.guardMode ?? 'warn-only';
  if (!POLICY_MODES.includes(guardMode)) {
    diagnostics.push(diagnostic('scaffold.guard_mode', 'guard_mode', `must be one of: ${POLICY_MODES.join(', ')}`));
  }

  // null means "not decided" (an open setup question); [] means "import nothing".
  let imports = null;
  if (input.imports !== undefined && input.imports !== null) {
    const list = input.imports.filter((item) => item !== 'none');
    const unknown = list.filter((item) => !SCAFFOLD_IMPORT_SOURCES.includes(item));
    if (unknown.length > 0 || (input.imports.includes('none') && list.length > 0)) {
      diagnostics.push(diagnostic('scaffold.import', 'import', `must be none or a list of: ${SCAFFOLD_IMPORT_SOURCES.join(', ')}`));
    }
    imports = [...new Set(list)];
  }

  const hooks = normalizeHookTargets(input.hooks);
  if (!hooks.ok) diagnostics.push(...hooks.diagnostics);

  const schedule = input.schedule ?? 'local';
  if (!SCHEDULE_MODES.includes(schedule)) {
    diagnostics.push(diagnostic('scaffold.schedule', 'schedule', `must be one of: ${SCHEDULE_MODES.join(', ')}`));
  }

  const humanOnly = [...new Set(input.humanOnly ?? [])];
  // Auto-review is on from hooks with provider auto: the owner's configured
  // OpenAI-compatible endpoint, else the Claude Code CLI, else the Codex CLI,
  // else machine checks only (ai-resolve.mjs). Semantic retrieval is on with
  // the best embeddings provider available at run time (the owner's endpoint,
  // LM Studio, ollama, voyage, then the offline local provider).
  const policy = {
    ...defaultPolicy(),
    mode: guardMode,
    human_only_commands: humanOnly,
    retrieval: scaffoldRetrievalSection(),
    auto_review: scaffoldAutoReviewSection(),
    freshness: scaffoldFreshnessSection(),
    upkeep: scaffoldUpkeepSection(),
  };
  if (diagnostics.length === 0) diagnostics.push(...validatePolicy(policy, { file: 'scaffold policy' }));

  if (diagnostics.length > 0) return failure(diagnostics);
  return {
    ok: true,
    options: { mode, guardMode, imports, humanOnly, hooks: hooks.targets, schedule, scheduleGiven: input.schedule !== undefined, dryRun: Boolean(input.dryRun), withDocs: Boolean(input.withDocs), policy },
  };
}

// ---------------------------------------------------------------------------
// Execution

// Writes a file only if it does not exist. Returns 'created' or 'kept'.
async function writeIfAbsent(path, contents) {
  try {
    await writeFile(path, contents, { encoding: 'utf8', flag: 'wx' });
    return 'created';
  } catch (error) {
    if (error.code === 'EEXIST') return 'kept';
    throw error;
  }
}

// Docs import in the scaffold: the deterministic rules only (fast, no model
// call); the coverage it records lets `mnema import docs` or upkeep add
// AI extraction later. `doc_import.mode: placeholder` keeps the old import.
async function scaffoldDocImport(root, item, { placeholders, docImport, now }) {
  const files = (await collectFiles(root, item.paths, DOC_EXTENSIONS))
    .map((file) => file.replace(/\\/g, '/'))
    .filter((file) => !placeholders.has(file));
  if (docImport.mode === 'placeholder') return { ...item, records: await importDocPlaceholders(root, files, { now }) };
  const extracted = await extractDocFacts(root, files, { config: docImport, now });
  return { ...item, records: extracted.records, coverage: extracted.entries };
}

async function readImportRecords(root, plan, inventory, { now, docImport }) {
  const placeholders = new Set([
    ...inventory.docs.filter((doc) => doc.placeholder).map((doc) => doc.path),
    ...inventory.instruction_files.filter((file) => file.placeholder).map((file) => file.path),
  ]);
  const results = [];
  for (const item of plan) {
    if (item.state !== 'planned') {
      results.push({ ...item, records: [] });
      continue;
    }
    if (item.source === 'docs') {
      results.push(await scaffoldDocImport(root, item, { placeholders, docImport, now }));
    } else if (item.source === 'scripts') {
      results.push({ ...item, records: await importScriptCandidates(root, item.paths, { now }) });
    } else {
      try {
        results.push({ ...item, records: await importGitCandidates(root, { limit: SCAFFOLD_GIT_LIMIT, now }) });
      } catch {
        // A repository with no commits, or no git binary: nothing to cite.
        results.push({ ...item, state: 'skipped', reason: 'git log failed (no commits or no git binary)', records: [] });
      }
    }
  }
  return results;
}

// Adds or previews candidates. Before memory exists (dry run on a fresh
// project) there is nothing to deduplicate against.
async function addCandidates(root, records, { dryRun, initialized }) {
  if (dryRun && !initialized) {
    const { valid, invalid } = partitionValidCandidates(records);
    return { ok: true, appended: valid.length, duplicates: 0, invalid, records: valid };
  }
  return appendImportCandidates(root, records, { dryRun });
}

async function currentPolicySummary(root, inventory, options) {
  if (!inventory.memory.policy) {
    return { state: 'create', mode: options.guardMode, human_only_commands: options.humanOnly, diagnostics: [] };
  }
  const loaded = await loadPolicy(root);
  if (!loaded.ok) {
    return { state: 'keep', mode: null, human_only_commands: [], diagnostics: loaded.diagnostics.map((item) => item.code) };
  }
  return { state: 'keep', mode: loaded.policy.mode, human_only_commands: loaded.policy.human_only_commands, diagnostics: [] };
}

function reviewItems(result, inventory, options, policySummary) {
  const items = [];
  const wait = result.dry_run ? 'would wait' : 'wait';
  if (result.inbox_candidates > 0) {
    items.push(`${result.inbox_candidates} candidate(s) ${wait} in ${storeDirPosix()}/inbox.jsonl; nothing is accepted automatically. Review them with ${cliName()} review list, then accept, edit, merge, or reject each.`);
  }
  if (result.setup_questions.length > 0) {
    items.push(`${result.setup_questions.length} open setup question(s) ${wait} as candidates; answer each (for example by editing policy.yaml or importing), then reject the question or supersede it with a decision.`);
  }
  if (result.plan.some((entry) => entry.path === proposalPath())) {
    items.push(`Review ${proposalPath()}, then apply it with \`${cliName()} instructions apply --yes\` or discard it; existing instruction files were not modified.`);
  }
  if (policySummary.state === 'keep') {
    if (policySummary.diagnostics.length > 0) {
      items.push(`The existing policy.yaml is invalid (${policySummary.diagnostics.join(', ')}); fix it, then run ${cliName()} validate.`);
    }
    const requestedMode = options.guardModeGiven && policySummary.mode !== null && policySummary.mode !== options.guardMode;
    const missingHumanOnly = options.humanOnly.filter((command) => !policySummary.human_only_commands.includes(command));
    if (requestedMode || missingHumanOnly.length > 0) {
      items.push('The existing policy.yaml was kept, so the requested guard mode or human-only commands were not applied; edit it by hand if they should be.');
    }
  }
  if (!inventory.gitignore.ignores_cache && !result.plan.some((entry) => entry.path === '.gitignore' && entry.action === 'create')) {
    const local = inventory.git_exclude ? ' They are excluded for this clone in .git/info/exclude;' : '';
    items.push(`Add \`${cacheIgnoreLine()}\` and \`${binIgnoreLine()}\` to .gitignore so no clone commits the generated cache or the machine-specific shim.${local} the scaffold never edits an existing .gitignore.`);
  }
  for (const change of result.hooks.changes.filter((item) => item.result === 'skipped')) {
    items.push(`The ${change.target} hook was not installed (${change.reason}); run ${cliName()} hooks install --hooks ${change.target} after fixing it.`);
  }
  if (result.schedule.error) {
    items.push(`The nightly upkeep schedule is not active (${result.schedule.error}); run ${cliName()} schedule install after fixing it, or rely on the session-start catch-up.`);
  }
  if (result.hooks.targets.includes('codex')) {
    items.push('Codex runs project hooks only after you trust them: open /hooks in Codex and approve .codex/hooks.json.');
  }
  if (options.mode === 'create-new') {
    items.push('Docs with the scaffold placeholder line are skeletons. Write the plan, external facts, hazards, and project purpose with the workspace:project-docs-scaffold workflow.');
  }
  return items;
}

// Installs the nightly schedule unless `--schedule none`, or unless the CI
// environment variable is set and no schedule was asked for (a CI runner has
// no user scheduler worth writing to). Returns the schedule.mjs result.
async function scaffoldSchedule(root, options, { scheduleContext, env }) {
  if (options.schedule === 'none') return { ok: true, action: 'install', dry_run: options.dryRun, changes: [], skipped: 'not requested (--schedule none)' };
  if (!options.scheduleGiven && env.CI) {
    return { ok: true, action: 'install', dry_run: options.dryRun, changes: [], skipped: 'the CI environment variable is set; pass --schedule local to install anyway' };
  }
  const result = await installSchedule(root, { dryRun: options.dryRun, context: scheduleContext });
  if (!result.ok) return { ok: true, action: 'install', dry_run: options.dryRun, changes: [], skipped: result.diagnostics.map((item) => item.message).join('; ') };
  return result;
}

// Options: now, env, and scheduleContext (schedule.mjs context overrides:
// tests pass a temporary HOME and fake scheduler binaries).
export async function scaffoldProject(root, input, { now = new Date(), env = process.env, scheduleContext } = {}) {
  const normalized = normalizeScaffoldOptions(input);
  if (!normalized.ok) return normalized;
  const options = { ...normalized.options, guardModeGiven: input.guardMode !== undefined };
  const projectRoot = resolve(root);

  const rootKind = await pathKind(projectRoot);
  if (rootKind === 'file' || (rootKind === null && options.mode === 'adopt-existing')) {
    return failure([diagnostic('scaffold.root_missing', 'root', 'adopt-existing needs an existing project directory')]);
  }

  const inventory = await inspectProject(projectRoot);
  if (inventory.memory.initialized) {
    // Existing memory must be valid before anything is added to it.
    const corpus = await loadValidatedCorpus(projectRoot);
    if (!corpus.ok) return corpus;
  }

  // Agents take context from memory; reads of the human docs found here get
  // a note from the hooks (context.docs_access warn).
  options.policy = { ...options.policy, context: scaffoldContextSection(rootHumanDocs(inventory)) };
  const policySummary = await currentPolicySummary(projectRoot, inventory, options);
  const plan = planScaffold(inventory, options, policySummary);
  const docImport = normalizeDocImportConfig((inventory.memory.policy ? (await loadPolicy(projectRoot)).policy?.doc_import : undefined) ?? options.policy.doc_import);
  const importResults = await readImportRecords(projectRoot, plan.imports, inventory, { now, docImport });
  const questionRecords = plan.questions.map((question) => questionRecord(question, options.mode, now));

  if (!options.dryRun) {
    await mkdir(projectRoot, { recursive: true });
    const paths = memoryPaths(projectRoot);
    await mkdir(paths.dir, { recursive: true });
    if (!inventory.memory.policy) await writeIfAbsent(paths.policy, renderPolicyFile(options.policy));
    await initMemoryProject(projectRoot, { now });
  }

  const imports = [];
  for (const item of importResults) {
    if (item.state !== 'planned') {
      imports.push({ source: item.source, paths: item.paths, state: item.state, reason: item.reason, candidates: 0, duplicates: 0, invalid: [] });
      continue;
    }
    const added = await addCandidates(projectRoot, item.records, { dryRun: options.dryRun, initialized: inventory.memory.initialized });
    if (!added.ok) return added;
    if (!options.dryRun && item.coverage) await recordScaffoldCoverage(projectRoot, item.coverage, added.invalid);
    imports.push({
      source: item.source,
      paths: item.paths,
      state: options.dryRun ? 'planned' : 'imported',
      candidates: added.appended,
      duplicates: added.duplicates,
      invalid: added.invalid,
      ids: added.records.map((record) => record.id),
    });
  }

  const questionsAdded = await addCandidates(projectRoot, questionRecords, { dryRun: options.dryRun, initialized: inventory.memory.initialized });
  if (!questionsAdded.ok) return questionsAdded;
  const addedIds = new Set(questionsAdded.records.map((record) => record.id));
  const setupQuestions = plan.questions.map((question, index) => {
    const id = questionRecords[index].id;
    let state = 'already_recorded';
    if (addedIds.has(id)) state = options.dryRun ? 'planned' : 'recorded';
    return { key: question.key, id, state, question: question.statement };
  });

  const files = options.dryRun ? plan.files.map((entry) => ({ ...entry, result: 'planned' })) : await applyFilePlan(projectRoot, options, plan, inventory);
  const hooks = await applyHooks(projectRoot, { action: 'install', targets: options.hooks, dryRun: options.dryRun });
  // `--hooks none` is a choice, so nightly upkeep must not add the git hooks later.
  // Hooks that are already there stay, and upkeep goes on repairing them.
  if (options.hooks.length === 0 && !options.dryRun && !await gitHooksInstalled(projectRoot)) await setGitHooksOff(projectRoot, true);
  const schedule = await scaffoldSchedule(projectRoot, options, { scheduleContext: { env, ...scheduleContext }, env });

  const result = {
    mode: options.mode,
    dry_run: options.dryRun,
    inventory,
    policy: {
      path: `${storeDirPosix()}/policy.yaml`,
      state: options.dryRun ? policySummary.state : (policySummary.state === 'create' ? 'created' : 'kept'),
      mode: policySummary.mode,
      human_only_commands: policySummary.human_only_commands,
    },
    plan: files,
    hooks: { targets: options.hooks, bin: hooks.bin, changes: hooks.changes, ...(hooks.shim ? { shim: hooks.shim } : {}) },
    schedule: scheduleSummary(schedule),
    imports,
    setup_questions: setupQuestions,
    inbox_candidates: options.dryRun
      ? inventory.memory.inbox_records + imports.reduce((sum, item) => sum + item.candidates, 0) + questionsAdded.appended
      : await countJsonlLines(memoryPaths(projectRoot).inbox),
    validate_commands: [...VALIDATE_COMMANDS],
  };
  result.needs_review = reviewItems(result, inventory, options, policySummary);
  return { ok: true, ...result, text: renderScaffoldReport(result) };
}

// `scaffold adopt-existing --plan`: what adopting this project would cost,
// before anything is written or spent (doc-import-plan.mjs). Writes nothing at
// all, not even `.mnema/`: it inspects the project, takes the policy the scaffold
// would use (the project's own when it has one), and plans the doc import the
// owner would run next. Options: env, context (a machineContext, tests), now.
// Returns { ok, plan, text } or { ok: false, diagnostics }.
export async function planAdoption(root, input, { now = new Date(), env = process.env, context } = {}) {
  if (input?.mode !== 'adopt-existing') {
    return failure([diagnostic('scaffold.plan_mode', 'mode', '--plan is for adopt-existing: it reports the cost of adopting a project that already has docs')]);
  }
  const normalized = normalizeScaffoldOptions(input);
  if (!normalized.ok) return normalized;
  const projectRoot = resolve(root);
  if (await pathKind(projectRoot) !== 'dir') {
    return failure([diagnostic('scaffold.root_missing', 'root', 'adopt-existing needs an existing project directory')]);
  }
  const inventory = await inspectProject(projectRoot);
  let policy = { ...normalized.options.policy, context: scaffoldContextSection(rootHumanDocs(inventory)) };
  if (inventory.memory.policy) {
    const loaded = await loadPolicy(projectRoot);
    if (!loaded.ok) return loaded;
    policy = loaded.policy;
  }
  // The docs the scaffold itself imports (README, instruction files, docs/),
  // minus its own placeholders; with none, a path that selects nothing (an
  // empty list would mean the tracked doc set).
  const docsImport = importPlan(inventory, { imports: ['docs'] })[0];
  const placeholders = [
    ...inventory.docs.filter((doc) => doc.placeholder).map((doc) => doc.path),
    ...inventory.instruction_files.filter((file) => file.placeholder).map((file) => file.path),
  ];
  const planned = await planDocImport(projectRoot, {
    paths: docsImport.state === 'planned' ? docsImport.paths : ['docs'],
    skip: placeholders,
    policy,
    env,
    now,
    ...(context ? { context } : {}),
  });
  if (!planned.ok) return planned;
  const note = `The scaffold itself imports by rules only; the AI calls above start with \`${cliName()} import docs\`.`;
  return { ok: true, plan: planned.plan, text: renderDocImportPlan(planned.plan, { proceed: `Run \`${cliName()} scaffold adopt-existing\` to proceed.`, note }) };
}

// Adds the scaffold's doc coverage entries. An entry already recorded for the
// same content (for example with AI extraction done) is kept as it is.
async function recordScaffoldCoverage(root, entries, invalid) {
  const invalidIds = new Set(invalid.map((item) => item.id));
  const coverage = await readDocCoverage(root);
  for (const [path, entry] of Object.entries(entries)) {
    if (coverage.docs[path]?.sha256 === entry.sha256) continue;
    coverage.docs[path] = { ...entry, fact_ids: entry.fact_ids.filter((id) => !invalidIds.has(id)) };
  }
  await writeDocCoverage(root, coverage);
}

function scheduleSummary(result) {
  const summary = { mode: result.skipped ? 'none' : 'local', scheduler: result.scheduler ?? null, changes: result.changes, load: result.load ?? null };
  if (result.time) summary.time = result.time;
  if (result.remove) summary.remove = result.remove;
  if (result.skipped) summary.skipped = result.skipped;
  if (result.error) summary.error = result.error;
  return summary;
}

// Applies the non-memory part of the plan and regenerates projections.
// Returns the plan entries with the `result` of each.
async function applyFilePlan(root, options, plan, inventory) {
  const ledger = await loadValidatedLedger(root);
  if (!ledger.ok) throw new Error(`project memory ledger is invalid after init: ${ledger.diagnostics.map((item) => item.code).join(', ')}`);

  await mkdir(memoryPaths(root).projections, { recursive: true });
  await writeMemoryProjections(root, ledger.records);

  const templates = minimalDocTemplates(root);
  const contentsFor = (path) => {
    if (templates[path]) return syncDocBlockContents(templates[path], ledger.records).contents;
    if (path === 'AGENTS.md') return newAgentsFile();
    if (path === 'CLAUDE.md') return claudeFileContents();
    if (path === '.gitignore') return `${localIgnoreLines().join('\n')}\n`;
    return null;
  };

  const applied = [];
  for (const entry of plan.files) {
    if (entry.path === GITATTRIBUTES_PATH || entry.path === MEMORY_GITIGNORE_PATH) {
      // initMemoryProject (through ensureShim) already wrote them.
      applied.push({ ...entry, result: { create: 'created', update: 'updated' }[entry.action] ?? 'kept' });
      continue;
    }
    if (entry.path === '.git/info/exclude') {
      const added = await updateGitExclude(inventory.git_exclude);
      applied.push({ ...entry, result: added.length > 0 ? 'updated' : 'kept' });
      continue;
    }
    if (entry.path.startsWith(`${storeDirPosix()}/`) && entry.path !== proposalPath()) {
      // Layout, policy, and projections were handled above.
      applied.push({ ...entry, result: entry.action === 'create' ? 'created' : entry.action === 'generate' ? 'generated' : entry.action === 'keep' ? 'kept' : entry.action });
      continue;
    }
    if (entry.action !== 'create') {
      applied.push({ ...entry, result: entry.action === 'propose' ? 'proposed' : entry.action === 'keep' ? 'kept' : 'skipped' });
      continue;
    }
    if (entry.path === proposalPath()) {
      // The patch is planned after the instruction files above are written,
      // so it only covers files that already existed.
      await writeInstructionProposal(root, await planInstructionPatch(root), { source: `${cliName()} scaffold ${options.mode}` });
      applied.push({ ...entry, result: 'created' });
      continue;
    }
    const target = join(root, entry.path);
    await mkdir(dirname(target), { recursive: true });
    applied.push({ ...entry, result: await writeIfAbsent(target, contentsFor(entry.path)) });
  }
  return applied;
}

// ---------------------------------------------------------------------------
// Report

function describeInventory(inventory) {
  const list = (items) => (items.length > 0 ? items.join(', ') : 'none');
  const role = (name) => list(docsWithRole(inventory, name));
  const instructions = inventory.instruction_files.map((file) => {
    if (!file.exists) return `${file.path} (missing)`;
    const passages = file.context_passages > 0 ? `, ${file.context_passages} context-loading passage(s)` : '';
    return `${file.path} (${file.has_protocol ? 'has' : 'no'} memory protocol${passages})`;
  });
  const memory = inventory.memory.initialized
    ? `initialized (${inventory.memory.ledger_records} ledger, ${inventory.memory.inbox_records} inbox record(s))`
    : 'not initialized';
  return [
    `- Agent instructions: ${instructions.join(', ')}`,
    `- Docs: ${inventory.docs.length} file(s)${inventory.docs_dir ? ', including docs/' : ''}; hand-written: ${handWrittenDocs(inventory).length}`,
    `- State or tracker: ${role('state')}; handoff: ${role('handoff')}; traps or hazards: ${role('traps')}; plan: ${role('plan')}`,
    `- Docs with mnema blocks: ${list(inventory.docs.filter((doc) => doc.markers).map((doc) => doc.path))}`,
    `- Scripts: ${list(inventory.script_dirs.map((dir) => `${dir}/`))} (${inventory.script_files} file(s)); test files: ${inventory.test_files}`,
    `- Generated outputs: ${list(inventory.generated_dirs.map((dir) => `${dir}/`))}`,
    `- Memory: ${memory}; git: ${inventory.git ? 'yes' : 'no'}${inventory.walk_truncated ? '; file walk truncated' : ''}`,
  ];
}

const RESULT_GROUPS = Object.freeze([
  ['created', 'Created'],
  ['updated', 'Updated'],
  ['generated', 'Generated'],
  ['proposed', 'Proposed (apply by hand)'],
  ['kept', 'Kept unchanged'],
  ['skipped', 'Skipped'],
]);

function describeImport(item) {
  const scope = item.paths.length > 0 ? ` (${item.paths.join(', ')})` : '';
  if (item.state === 'skipped') return `- ${item.source}: skipped, ${item.reason}`;
  const verb = item.state === 'planned' ? 'would add' : 'added';
  const invalid = item.invalid.length > 0
    ? `, ${item.invalid.length} skipped as invalid (${item.invalid.map((entry) => `${entry.id}: ${entry.codes.join(', ')}`).join('; ')})`
    : '';
  return `- ${item.source}${scope}: ${verb} ${item.candidates} candidate(s), ${item.duplicates} already present${invalid}`;
}

export function renderScaffoldReport(result) {
  const lines = [
    '# Project Memory Scaffold',
    '',
    `Mode: ${result.mode}.${result.dry_run ? ' Dry run: nothing was written; the plan below is what a real run would do.' : ''}`,
    'Nothing was accepted into project memory; imports and setup questions are review candidates.',
    '',
    '## Inventory',
    '',
    ...describeInventory(result.inventory),
    '',
    '## File Plan',
    '',
  ];

  if (result.dry_run) {
    lines.push(...result.plan.map((entry) => `- ${entry.action} \`${entry.path}\`: ${entry.reason}`));
  } else {
    for (const [state, title] of RESULT_GROUPS) {
      const entries = result.plan.filter((entry) => entry.result === state);
      if (entries.length === 0) continue;
      lines.push(`${title}:`, ...entries.map((entry) => `- \`${entry.path}\`: ${entry.reason}`), '');
    }
    if (lines.at(-1) === '') lines.pop();
  }

  const policy = result.policy;
  lines.push(
    '',
    `Policy: \`${policy.path}\` ${policy.state}; mode ${policy.mode ?? 'unknown (invalid policy)'}; human-only commands: ${policy.human_only_commands.length > 0 ? policy.human_only_commands.map((item) => `\`${item}\``).join(', ') : 'none'}.`,
    '',
    ...renderHookChanges({ action: 'install', dry_run: result.dry_run, bin: result.hooks.bin, changes: result.hooks.changes, shim: result.hooks.shim }).split('\n'),
    ...renderScheduleChanges({ action: 'install', dry_run: result.dry_run, ...result.schedule }).split('\n'),
    '## Imported As Candidates',
    '',
    ...(result.imports.length > 0 ? result.imports.map(describeImport) : ['- none requested (pass --import docs,scripts,git or --import none)']),
    '',
    '## Open Setup Questions',
    '',
    ...(result.setup_questions.length > 0
      ? result.setup_questions.map((item) => `- \`${item.id}\` (${item.key}, ${item.state.replace('_', ' ')}): ${item.question}`)
      : ['- none']),
    '',
    '## Needs Human Review',
    '',
    ...(result.needs_review.length > 0 ? result.needs_review.map((item) => `- ${item}`) : ['- none']),
    '',
    '## Validate The Setup',
    '',
    ...result.validate_commands.map((command) => `- \`${command}\``),
    '',
  );
  return `${lines.join('\n')}`;
}
