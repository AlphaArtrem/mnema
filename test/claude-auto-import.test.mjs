import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { checkFreshness } from '../lib/memory/operations.mjs';
import { reviewCandidate } from '../lib/memory/review.mjs';
import {
  decodeClaudeProjectSlug,
  encodeClaudeProjectSlug,
  importClaudeAuto,
  isOffLimitsPath,
  isOffLimitsSlug,
} from '../lib/memory/importers/claude-auto.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');

async function tempDir(prefix = 'mnema-claude-auto-') {
  return realpath(await mkdtemp(join(tmpdir(), prefix)));
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

async function readJsonl(path) {
  const contents = await readFile(path, 'utf8');
  return contents.trim() === '' ? [] : contents.trim().split('\n').map((line) => JSON.parse(line));
}

async function git(cwd, ...args) {
  return execFile('git', args, { cwd });
}

async function initGitRepo(dir) {
  await mkdir(dir, { recursive: true });
  await git(dir, 'init');
  await git(dir, 'config', 'user.email', 'test@example.com');
  await git(dir, 'config', 'user.name', 'Test User');
  await writeFile(join(dir, 'README.md'), '# Repo\n', 'utf8');
  await git(dir, 'add', 'README.md');
  await git(dir, 'commit', '-m', 'init');
}

async function runCli(args, options = {}) {
  return execFile(process.execPath, [cliPath, ...args], {
    cwd: options.cwd ?? fromRepoRoot(),
    ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
  });
}

test('encodeClaudeProjectSlug replaces non-alphanumerics 1:1 without collapsing dashes', () => {
  assert.equal(encodeClaudeProjectSlug('/Users/dev/my-app'), '-Users-dev-my-app');
  assert.equal(encodeClaudeProjectSlug('/tmp/my.proj_1/App Support'), '-tmp-my-proj-1-App-Support');
  assert.equal(encodeClaudeProjectSlug('C:\\Users\\dev\\repo'), 'C--Users-dev-repo');
});

test('decodeClaudeProjectSlug matches jsonl cwd and rejects mismatched cwd', async () => {
  const base = await tempDir();
  const repoDir = join(base, 'workspace', 'web-app', 'my-app');
  await mkdir(repoDir, { recursive: true });
  const wrongDir = join(base, 'workspace', 'other-app');
  await mkdir(wrongDir, { recursive: true });

  const projectDir = join(base, 'claude', 'projects', encodeClaudeProjectSlug(repoDir));
  await mkdir(projectDir, { recursive: true });

  // First file has mismatched cwd; second file has matching cwd.
  await writeFile(join(projectDir, '01-session.jsonl'), `${JSON.stringify({ cwd: wrongDir })}\n`, 'utf8');
  await writeFile(
    join(projectDir, '02-session.jsonl'),
    `${JSON.stringify({ type: 'meta' })}\n${JSON.stringify({ cwd: repoDir })}\n`,
    'utf8',
  );

  const decoded = await decodeClaudeProjectSlug(encodeClaudeProjectSlug(repoDir), projectDir);
  assert.equal(decoded, repoDir);

  // If the only matching cwd is off-limits, reject it.
  const offLimitsDir = join(base, 'tor_vm', 'shared');
  await mkdir(offLimitsDir, { recursive: true });
  const offLimitsSlug = encodeClaudeProjectSlug(offLimitsDir);
  const offLimitsProj = join(base, 'claude', 'projects', offLimitsSlug);
  await mkdir(offLimitsProj, { recursive: true });
  await writeFile(join(offLimitsProj, 'session.jsonl'), `${JSON.stringify({ cwd: offLimitsDir })}\n`, 'utf8');
  assert.equal(await decodeClaudeProjectSlug(offLimitsSlug, offLimitsProj), null);
});

test('decodeClaudeProjectSlug falls back to filesystem walk for hyphenated, dotted, underscored, and spaced dirs', async () => {
  const fsRoot = await tempDir('mnema-fsroot-');
  // Create both `web` and `web-app` to test longest-match ordering.
  await mkdir(join(fsRoot, 'work', 'web', 'nested'), { recursive: true });
  const target = join(fsRoot, 'work', 'web-app', 'my.proj_1', 'App Support');
  await mkdir(target, { recursive: true });

  const projectDir = await tempDir('mnema-proj-');
  const virtualSlug = '-work-web-app-my-proj-1-App-Support';
  const decoded = await decodeClaudeProjectSlug(virtualSlug, projectDir, { fsRoot });
  assert.equal(decoded, target);

  // Also works when slug encodes the real fsRoot prefix without passing fsRoot.
  const realTarget = await realpath(target);
  const realSlug = encodeClaudeProjectSlug(realTarget);
  const decodedFromRoot = await decodeClaudeProjectSlug(realSlug, projectDir);
  assert.equal(decodedFromRoot, realTarget);
});

test('off-limits denylist rejects sensitive paths and slugs without reading notes or descending', async () => {
  assert.equal(isOffLimitsSlug('-Users-vault'), true);
  assert.equal(isOffLimitsSlug('-Users-vault-notes'), true);
  assert.equal(isOffLimitsSlug('-Users-Shared-torvm-handoff'), true);
  assert.equal(isOffLimitsSlug('-Users-dev-tor_vm-shared'), true);
  assert.equal(isOffLimitsSlug('-Users-dev-tor-vm-shared'), true);
  assert.equal(isOffLimitsSlug('-Users-dev-tor-vm-vm-docs'), true);
  assert.equal(isOffLimitsSlug('-Users-dev-utm-tracker'), false);

  assert.equal(isOffLimitsPath('/Users/vault'), true);
  assert.equal(isOffLimitsPath('/Users/vault/sub'), true);
  assert.equal(isOffLimitsPath('/Users/Shared/torvm-handoff'), true);
  assert.equal(isOffLimitsPath('/tmp/work/tor_vm/shared'), true);
  assert.equal(isOffLimitsPath('/tmp/work/tor_vm/vm-docs/doc'), true);
  assert.equal(isOffLimitsPath('/tmp/machines/box.utm/Data'), true);
  assert.equal(isOffLimitsPath('C:\\machines\\BOX.UTM\\Data'), true);
  assert.equal(isOffLimitsPath('/tmp/work/utm-tracker'), false);

  // Walk should skip *.utm bundles without descending.
  const fsRoot = await tempDir('mnema-utm-');
  const utmSub = join(fsRoot, 'machines', 'vm.utm', 'inside');
  await mkdir(utmSub, { recursive: true });
  const projDir = await tempDir('mnema-utm-proj-');
  assert.equal(await decodeClaudeProjectSlug('-machines-vm-utm-inside', projDir, { fsRoot }), null);

  // importClaudeAuto skips off-limits slug and jsonl-decoded off-limits path without importing or archiving.
  const base = await tempDir('mnema-offlimits-import-');
  const claudeDir = join(base, 'claude');
  const projectsDir = join(claudeDir, 'projects');
  const slugDir = join(projectsDir, '-Users-vault-secret-repo');
  await mkdir(join(slugDir, 'memory'), { recursive: true });
  await writeFile(join(slugDir, 'memory', 'MEMORY.md'), '# Secret\nShould never be read.\n', 'utf8');

  const utmTarget = join(base, 'boxes', 'mybox.utm', 'repo');
  await initGitRepo(utmTarget);
  const utmSlugDir = join(projectsDir, encodeClaudeProjectSlug(utmTarget));
  await mkdir(join(utmSlugDir, 'memory'), { recursive: true });
  await writeFile(join(utmSlugDir, 'session.jsonl'), `${JSON.stringify({ cwd: utmTarget })}\n`, 'utf8');
  await writeFile(join(utmSlugDir, 'memory', 'MEMORY.md'), '# UTM\nSkip me.\n', 'utf8');

  // Symlink pointing to an off-limits directory (via jsonl cwd, walk, and memory/).
  const hiddenOffLimits = join(base, 'tor_vm', 'shared');
  await initGitRepo(hiddenOffLimits);
  const safeAliasDir = join(base, 'safe-alias');
  await symlink(hiddenOffLimits, safeAliasDir, process.platform === 'win32' ? 'junction' : 'dir');
  const aliasSlugDir = join(projectsDir, encodeClaudeProjectSlug(safeAliasDir));
  await mkdir(join(aliasSlugDir, 'memory'), { recursive: true });
  await writeFile(join(aliasSlugDir, 'session.jsonl'), `${JSON.stringify({ cwd: safeAliasDir })}\n`, 'utf8');
  await writeFile(join(aliasSlugDir, 'memory', 'MEMORY.md'), '# Symlink\nSkip symlinked off-limits.\n', 'utf8');

  const symlinkMemTarget = join(hiddenOffLimits, 'notes');
  await mkdir(symlinkMemTarget, { recursive: true });
  await writeFile(join(symlinkMemTarget, 'MEMORY.md'), '# Linked memory\nNever read.\n', 'utf8');
  const linkedMemProj = join(projectsDir, '-linked-mem-proj');
  await mkdir(linkedMemProj, { recursive: true });
  await symlink(symlinkMemTarget, join(linkedMemProj, 'memory'), process.platform === 'win32' ? 'junction' : 'dir');

  const result = await importClaudeAuto({ claudeDir });
  assert.equal(result.ok, true);
  assert.equal(result.totals.imported_records, 0);
  assert.equal(result.totals.off_limits, 4);
  assert.equal(await exists(join(slugDir, 'memory')), true);
  assert.equal(await exists(join(utmSlugDir, 'memory')), true);
  assert.equal(await exists(join(aliasSlugDir, 'memory')), true);
  assert.equal(await exists(join(utmTarget, '.mnema')), false);
  assert.equal(await exists(join(hiddenOffLimits, '.mnema')), false);
});

test('worktree slug maps to main checkout and dedupes shared notes', async () => {
  const base = await tempDir('mnema-wt-');
  const mainRepo = join(base, 'main-repo');
  await initGitRepo(mainRepo);
  const wtRepo = join(base, 'wt-repo');
  await git(mainRepo, 'worktree', 'add', '-b', 'feat/wt', wtRepo);

  const claudeDir = join(base, 'claude');
  const projectsDir = join(claudeDir, 'projects');
  const mainSlugDir = join(projectsDir, encodeClaudeProjectSlug(mainRepo));
  const wtSlugDir = join(projectsDir, encodeClaudeProjectSlug(wtRepo));
  await mkdir(join(mainSlugDir, 'memory'), { recursive: true });
  await mkdir(join(wtSlugDir, 'memory'), { recursive: true });

  const sharedNote = '---\nname: Shared decision\ntype: project\n---\n\nAlways validate inputs at the boundary.\n';
  const wtOnlyNote = '---\nname: Worktree trap\ntype: feedback\n---\n\nWatch out for symlinked paths on macOS.\n';
  await writeFile(join(mainSlugDir, 'memory', 'MEMORY.md'), sharedNote, 'utf8');
  await writeFile(join(wtSlugDir, 'memory', 'MEMORY.md'), sharedNote, 'utf8');
  await writeFile(join(wtSlugDir, 'memory', 'trap.md'), wtOnlyNote, 'utf8');

  const result = await importClaudeAuto({ claudeDir, now: new Date('2026-12-13T10:00:00Z') });
  assert.equal(result.ok, true);
  assert.equal(result.totals.imported_records, 2);
  assert.equal(result.totals.duplicates, 1);

  const realMain = await realpath(mainRepo);
  assert.equal(await exists(join(realMain, '.mnema', 'inbox.jsonl')), true);
  assert.equal(await exists(join(wtRepo, '.mnema')), false);

  const inbox = await readJsonl(join(realMain, '.mnema', 'inbox.jsonl'));
  assert.equal(inbox.length, 2);
  assert.deepEqual(inbox.map((r) => r.type).sort(), ['decision', 'trap']);

  // Both memory dirs archived.
  assert.equal(await exists(join(mainSlugDir, 'memory')), false);
  assert.equal(await exists(join(mainSlugDir, 'memory.migrated-to-aw-2026-12-13')), true);
  assert.equal(await exists(join(wtSlugDir, 'memory')), false);
  assert.equal(await exists(join(wtSlugDir, 'memory.migrated-to-aw-2026-12-13')), true);
});

test('non-git folders, missing paths, and empty memory dirs are left untouched and reported', async () => {
  const base = await tempDir('mnema-skip-');
  const nonGit = join(base, 'plain-folder');
  const emptyRepo = join(base, 'empty-repo');
  await mkdir(nonGit, { recursive: true });
  await initGitRepo(emptyRepo);

  const claudeDir = join(base, 'claude');
  const projectsDir = join(claudeDir, 'projects');
  const nonGitProj = join(projectsDir, encodeClaudeProjectSlug(nonGit));
  const missingProj = join(projectsDir, '-nonexistent-missing-path-xyz');
  const emptyProj = join(projectsDir, encodeClaudeProjectSlug(emptyRepo));

  await mkdir(join(nonGitProj, 'memory'), { recursive: true });
  await writeFile(join(nonGitProj, 'memory', 'MEMORY.md'), '# Non-git\nKeep untouched.\n', 'utf8');
  await writeFile(join(nonGitProj, 'session.jsonl'), `${JSON.stringify({ cwd: nonGit })}\n`, 'utf8');

  await mkdir(join(missingProj, 'memory'), { recursive: true });
  await writeFile(join(missingProj, 'memory', 'MEMORY.md'), '# Missing\nKeep untouched.\n', 'utf8');

  await mkdir(join(emptyProj, 'memory'), { recursive: true });
  await writeFile(join(emptyProj, 'memory', 'MEMORY.md'), '   \n\n  ', 'utf8');
  await writeFile(join(emptyProj, 'memory', 'frontmatter-only.md'), '---\ntype: project\n---\n', 'utf8');
  await writeFile(join(emptyProj, 'session.jsonl'), `${JSON.stringify({ cwd: emptyRepo })}\n`, 'utf8');

  const result = await importClaudeAuto({ claudeDir });
  assert.equal(result.ok, true);
  assert.equal(result.totals.non_git, 1);
  assert.equal(result.totals.missing_path, 1);
  assert.equal(result.totals.empty, 1);
  assert.equal(result.totals.imported_records, 0);

  assert.equal(await exists(join(nonGit, '.mnema')), false);
  assert.equal(await exists(join(emptyRepo, '.mnema')), false);
  assert.equal(await exists(join(nonGitProj, 'memory')), true);
  assert.equal(await exists(join(missingProj, 'memory')), true);
  assert.equal(await exists(join(emptyProj, 'memory')), true);
});

test('respects MNEMA_STORE_DIR=.aw/memory, redacts secrets, parses frontmatter, and chunks long notes', async () => {
  const base = await tempDir('mnema-aw-store-');
  const repo = join(base, 'project');
  await initGitRepo(repo);

  const claudeDir = join(base, 'claude');
  const projDir = join(claudeDir, 'projects', encodeClaudeProjectSlug(repo));
  await mkdir(join(projDir, 'memory', 'sub'), { recursive: true });

  const secretNote = [
    '---',
    'name: API credentials setup',
    'description: Key handling note',
    'type: reference',
    '---',
    '',
    'Never commit sk-proj-abcdefghijklmnopqrstuvwxyz123456 or ghp_abcdefghijklmnopqrstuvwxyz123456 or AKIAIOSFODNN7EXAMPLE.',
  ].join('\n');
  await writeFile(join(projDir, 'memory', 'secrets.md'), secretNote, 'utf8');

  const sectionA = `## Alpha Section\n\n${'word '.repeat(220)}`;
  const sectionB = `## Beta Section\n\n${'item '.repeat(220)}`;
  const longNote = `# Long Overview\n\n${sectionA}\n\n${sectionB}\n`;
  await writeFile(join(projDir, 'memory', 'sub', 'long.md'), longNote, 'utf8');

  const prevStoreDir = process.env.MNEMA_STORE_DIR;
  process.env.MNEMA_STORE_DIR = '.aw/memory';
  try {
    const result = await importClaudeAuto({ claudeDir, now: new Date('2026-12-13T10:00:00Z') });
    assert.equal(result.ok, true);
    assert.ok(result.totals.imported_records >= 3);

    const realRepo = await realpath(repo);
    assert.equal(await exists(join(realRepo, '.mnema')), false);
    assert.equal(await exists(join(realRepo, '.aw', 'memory', 'inbox.jsonl')), true);
    assert.equal(await exists(join(realRepo, '.aw', 'memory', 'cache', 'claude-auto-ledger.json')), true);

    const inbox = await readJsonl(join(realRepo, '.aw', 'memory', 'inbox.jsonl'));
    const secretRec = inbox.find((r) => r.type === 'artifact');
    assert.ok(secretRec);
    assert.equal(secretRec.created_by, 'agent');
    assert.equal(secretRec.status, 'candidate');
    assert.deepEqual(secretRec.tags, ['claude-auto-memory', 'imported']);
    assert.equal(secretRec.evidence[0].kind, 'conversation');
    assert.ok(secretRec.evidence[0].ref.startsWith('file:'));
    assert.ok(secretRec.evidence[0].ref.length <= 1000);
    assert.match(secretRec.evidence[0].sha256, /^[0-9a-f]{64}$/);
    assert.doesNotMatch(secretRec.statement, /sk-proj-|ghp_|AKIAIOSFODNN7EXAMPLE/);
    assert.match(secretRec.statement, /\[redacted\]/);

    // Accepting an imported candidate must pass checkFreshness without schema.freshness errors.
    const reviewed = await reviewCandidate(realRepo, secretRec.id, { action: 'accept', reviewer: 'agent' });
    assert.equal(reviewed.ok, true);
    const fresh = await checkFreshness(realRepo);
    assert.equal(fresh.ok, true);

    const longChunks = inbox.filter((r) => r.type === 'result');
    assert.ok(longChunks.length >= 2);
    for (const chunk of longChunks) {
      assert.ok(chunk.statement.length <= 1600, `chunk exceeded 1600 chars: ${chunk.statement.length}`);
    }
  } finally {
    if (prevStoreDir === undefined) delete process.env.MNEMA_STORE_DIR;
    else process.env.MNEMA_STORE_DIR = prevStoreDir;
  }
});

test('dry-run writes nothing, initializes nothing, and archives nothing', async () => {
  const base = await tempDir('mnema-dry-');
  const repo = join(base, 'repo');
  await initGitRepo(repo);

  const claudeDir = join(base, 'claude');
  const projDir = join(claudeDir, 'projects', encodeClaudeProjectSlug(repo));
  await mkdir(join(projDir, 'memory'), { recursive: true });
  await writeFile(join(projDir, 'memory', 'MEMORY.md'), '# Dry Run\nDo not persist me.\n', 'utf8');

  const result = await importClaudeAuto({ claudeDir, dryRun: true });
  assert.equal(result.ok, true);
  assert.equal(result.dry_run, true);
  assert.equal(result.totals.imported_records, 1);

  const realRepo = await realpath(repo);
  assert.equal(await exists(join(realRepo, '.mnema')), false);
  assert.equal(await exists(join(projDir, 'memory')), true);

  // Missing <claude-dir>/projects returns clean empty report.
  const emptyClaudeDir = join(base, 'claude-without-projects');
  await mkdir(emptyClaudeDir, { recursive: true });
  const missingProjectsResult = await importClaudeAuto({ claudeDir: emptyClaudeDir });
  assert.equal(missingProjectsResult.ok, true);
  assert.equal(missingProjectsResult.claude_dir, emptyClaudeDir);
  assert.equal(missingProjectsResult.claude_dir_exists, false);
  assert.equal(missingProjectsResult.totals.projects_scanned, 0);
});

test('failure leaves memory/ intact, archive handles -2 collision, and re-runs are idempotent via ledger', async () => {
  const base = await tempDir('mnema-fail-idemp-');
  const brokenRepo = join(base, 'broken-repo');
  await initGitRepo(brokenRepo);
  // Corrupt existing events.jsonl so import flush fails.
  await mkdir(join(brokenRepo, '.mnema'), { recursive: true });
  await writeFile(join(brokenRepo, '.mnema', 'events.jsonl'), '{not valid json\n', 'utf8');

  const goodRepo = join(base, 'good-repo');
  await initGitRepo(goodRepo);

  const claudeDir = join(base, 'claude');
  const projectsDir = join(claudeDir, 'projects');
  const brokenProj = join(projectsDir, encodeClaudeProjectSlug(brokenRepo));
  await mkdir(join(brokenProj, 'memory'), { recursive: true });
  await writeFile(join(brokenProj, 'memory', 'MEMORY.md'), '# Broken\nShould not archive.\n', 'utf8');

  const goodProj = join(projectsDir, encodeClaudeProjectSlug(goodRepo));
  await mkdir(join(goodProj, 'memory'), { recursive: true });
  // Pre-create archive dir for collision -> -2.
  await mkdir(join(goodProj, 'memory.migrated-to-aw-2026-12-13'), { recursive: true });
  const noteText = '# Good\nThis should import once and archive to -2.\n';
  await writeFile(join(goodProj, 'memory', 'MEMORY.md'), noteText, 'utf8');

  const first = await importClaudeAuto({ claudeDir, now: new Date('2026-12-13T10:00:00Z') });
  assert.equal(first.totals.errors, 1);
  assert.equal(first.totals.imported_records, 1);
  assert.equal(await exists(join(brokenProj, 'memory')), true);
  assert.equal(await exists(join(brokenProj, 'memory.migrated-to-aw-2026-12-13')), false);

  assert.equal(await exists(join(goodProj, 'memory')), false);
  assert.equal(await exists(join(goodProj, 'memory.migrated-to-aw-2026-12-13-2')), true);

  // Re-create memory/ with identical note content -> ledger deduplicates, no new records added.
  await mkdir(join(goodProj, 'memory'), { recursive: true });
  await writeFile(join(goodProj, 'memory', 'MEMORY.md'), noteText, 'utf8');
  const second = await importClaudeAuto({ claudeDir, now: new Date('2026-12-13T11:00:00Z') });
  assert.equal(second.totals.imported_records, 0);
  assert.equal(second.totals.duplicates, 1);
  assert.equal(await exists(join(goodProj, 'memory.migrated-to-aw-2026-12-13-3')), true);

  const realGood = await realpath(goodRepo);
  const inbox = await readJsonl(join(realGood, '.mnema', 'inbox.jsonl'));
  assert.equal(inbox.length, 1);
});

test('CLI import claude-auto runs from non-git cwd with --claude-dir and --json', async () => {
  const base = await tempDir('mnema-cli-');
  const nonGitCwd = join(base, 'outside');
  await mkdir(nonGitCwd, { recursive: true });

  const repo = join(base, 'repo');
  await initGitRepo(repo);

  const claudeDir = join(base, 'claude');
  const projDir = join(claudeDir, 'projects', encodeClaudeProjectSlug(repo));
  await mkdir(join(projDir, 'memory'), { recursive: true });
  await writeFile(join(projDir, 'memory', 'MEMORY.md'), '# CLI Test\nImported via CLI.\n', 'utf8');

  const dry = await runCli(
    ['import', 'claude-auto', '--claude-dir', claudeDir, '--dry-run', '--json'],
    { cwd: nonGitCwd },
  );
  const dryParsed = JSON.parse(dry.stdout);
  assert.equal(dryParsed.dry_run, true);
  assert.equal(dryParsed.totals.imported_records, 1);
  assert.equal(dryParsed.totals.errors, 0);
  assert.equal(await exists(join(projDir, 'memory')), true);

  // Also runs from a bare repo cwd without refusing on bare-no-memory.
  const bareDir = join(base, 'bare.git');
  await mkdir(bareDir, { recursive: true });
  await git(bareDir, 'init', '--bare');
  const bareDry = await runCli(
    ['import', 'claude-auto', '--claude-dir', claudeDir, '--dry-run', '--json'],
    { cwd: bareDir },
  );
  assert.equal(JSON.parse(bareDry.stdout).totals.imported_records, 1);

  // Headless guard refuses writes without --dry-run.
  await assert.rejects(
    () => runCli(['import', 'claude-auto', '--claude-dir', claudeDir, '--json'], {
      cwd: nonGitCwd,
      env: { MNEMA_HEADLESS_REVIEWER: '1' },
    }),
    /review\.headless_refused/,
  );

  const real = await runCli(
    ['import', 'claude-auto', '--claude-dir', claudeDir, '--json'],
    { cwd: nonGitCwd, env: { MNEMA_STORE_DIR: '.aw/memory' } },
  );
  const realParsed = JSON.parse(real.stdout);
  assert.equal(realParsed.dry_run, false);
  assert.equal(realParsed.totals.imported_records, 1);
  assert.equal(realParsed.totals.errors, 0);
  assert.equal(await exists(join(projDir, 'memory')), false);

  const realRepo = await realpath(repo);
  assert.equal(await exists(join(realRepo, '.aw', 'memory', 'inbox.jsonl')), true);

  // Missing --claude-dir argument or unexpected positional arg fails cleanly.
  await assert.rejects(
    () => runCli(['import', 'claude-auto', '--claude-dir'], { cwd: nonGitCwd }),
    /--claude-dir requires a directory/,
  );
  await assert.rejects(
    () => runCli(['import', 'claude-auto', 'extra-arg'], { cwd: nonGitCwd }),
    /import claude-auto takes no positional arguments/,
  );
});
