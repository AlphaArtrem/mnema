// A memory store that lost, moved or never wanted part of its files: archived
// records in bundles and federated search, a deleted ledger, a declined
// repository, and evidence that does not support what it is attached to.
import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { bootstrapRepo, ensureMemoryInitialized, projectStatus } from '../lib/memory/auto-init.mjs';
import { importMemoryBundle, writeMemoryBundle } from '../lib/memory/bundle.mjs';
import { runHook } from '../lib/memory/hooks.mjs';
import { closeSession, exportMemory, importMemory, loadValidatedMemory, memoryReport } from '../lib/memory/operations.mjs';
import { compactApply, findArchived } from '../lib/memory/retention.mjs';
import { writeStageOrHandoff } from '../lib/memory/stage-handoff.mjs';
import { appendMemoryRecords, initMemoryProject, memoryPaths } from '../lib/memory/store.mjs';
import { searchFederatedSources } from '../lib/memory/federation.mjs';
import { writeAttempt } from '../lib/memory/attempts.mjs';

process.env.MNEMA_DISCOVERY = 'off';
const execFile = promisify(execFileCallback);
const NOW = new Date('2026-06-01T00:00:00Z');

const temp = (name) => mkdtemp(join(tmpdir(), `mnema-leftover-${name}-`));
const git = (cwd, ...args) => execFile('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd });

// A store with one stage in the ledger and the stage it replaced in the archive.
async function compactedProject(root) {
  await initMemoryProject(root);
  await writeStageOrHandoff(root, 'state', 'stage one', { now: new Date('2026-01-01T00:00:00Z') });
  await writeStageOrHandoff(root, 'state', 'stage two', { now: new Date('2026-02-01T00:00:00Z') });
  const compacted = await compactApply(root, { supersededAfterDays: 30, now: NOW });
  assert.equal(compacted.archived_count, 1);
  const [line] = (await readFile(memoryPaths(root).archive, 'utf8')).trim().split('\n');
  return JSON.parse(line).id;
}

test('a bundle carries the archive, so the imported memory can be read', async () => {
  const source = await temp('source');
  const archivedId = await compactedProject(source);
  const dir = join(await temp('bundle'), 'bundle');
  const exported = await exportMemory(source, dir);
  assert.equal(exported.ok, true);

  const target = await temp('target');
  const dry = await importMemory(target, dir, { dryRun: true });
  assert.equal(dry.records.archive, 1);
  assert.match(dry.text, /Archived records: 1\./);
  assert.equal((await importMemoryBundle(target, dir)).ok, true);
  assert.equal((await loadValidatedMemory(target)).ok, true);
  assert.equal((await findArchived(target, archivedId)).id, archivedId);

  const again = await importMemoryBundle(target, dir);
  assert.equal(again.ok, false);
  assert.match(again.diagnostics[0].path, new RegExp(archivedId), 'an archived id counts as already there');
});

test('a bundle without the archive its records name is refused with the reason', async () => {
  const source = await temp('old');
  await compactedProject(source);
  await rm(memoryPaths(source).archive);
  const dir = join(await temp('oldbundle'), 'bundle');
  await writeMemoryBundle(source, dir);
  const target = await temp('oldtarget');
  const refused = await importMemoryBundle(target, dir);
  assert.equal(refused.ok, false);
  assert.equal(refused.diagnostics[0].code, 'bundle.no_archive');
  assert.deepEqual(await readdir(target), []);
});

test('federated search reads a project whose ledger names an archived record, and writes nothing there', async () => {
  const parent = await temp('fed');
  const [a, b] = [join(parent, 'a'), join(parent, 'b')];
  await mkdir(a);
  await mkdir(b);
  const archivedId = await compactedProject(a);
  // The older form of the link, which compaction has not migrated.
  const paths = memoryPaths(a);
  const ledger = (await readFile(paths.events, 'utf8')).trim().split('\n').map((line) => {
    const { archived_supersedes: _archived, ...record } = JSON.parse(line);
    return JSON.stringify({ ...record, supersedes: [archivedId] });
  });
  await writeFile(paths.events, `${ledger.join('\n')}\n`, 'utf8');
  await rm(join(paths.cache, 'archive-index.json'), { force: true });

  await initMemoryProject(b);
  const policy = JSON.parse(await readFile(memoryPaths(b).policy, 'utf8').then((text) => text.replace(/^#.*$/gm, '')));
  policy.sharing = { ...(policy.sharing ?? {}), federated_projects: [{ name: 'a', root: '../a' }] };
  await writeFile(memoryPaths(b).policy, JSON.stringify(policy), 'utf8');
  const before = (await readdir(paths.cache)).sort();
  const result = await searchFederatedSources(b, 'stage', { store: join(parent, 'shared') });
  assert.doesNotMatch(JSON.stringify(result), /unavailable/);
  assert.match(JSON.stringify(result), /stage two/);
  assert.deepEqual((await readdir(paths.cache)).sort(), before);
});

async function hermeticEnv(base) {
  const home = join(base, 'home');
  await mkdir(home, { recursive: true });
  return { ...process.env, HOME: home, MNEMA_HOME: home, MNEMA_AUTO_INIT_ALLOW_TMP: '1', MNEMA_DISCOVERY: 'off' };
}

test('memory declined in a git repository is not created again, in any checkout, until asked for', async () => {
  const base = await temp('decline');
  const env = await hermeticEnv(base);
  const repo = join(base, 'repo');
  await mkdir(join(repo, 'sub'), { recursive: true });
  await git(repo, 'init', '-q', '-b', 'main');
  await git(repo, 'commit', '-q', '--allow-empty', '-m', 'first');
  const linked = join(base, 'linked');
  await git(repo, 'worktree', 'add', '-q', linked);

  const declined = await bootstrapRepo(join(repo, 'sub'), { decline: true, env });
  assert.equal(declined.ok, true, JSON.stringify(declined.diagnostics));
  assert.equal(await realpath(declined.root), await realpath(repo));
  for (const dir of [repo, join(repo, 'sub'), linked]) {
    assert.equal((await ensureMemoryInitialized(dir, { env })).declined, true, dir);
    const status = await projectStatus(dir, { env });
    assert.deepEqual([status.status, status.declined, status.initialized], ['declined', true, false], dir);
  }
  const hook = await runHook('session-start', JSON.stringify({ session_id: 's1', cwd: repo, source: 'startup' }), { cwd: repo, env });
  assert.equal(hook.stdout, '');
  assert.equal((await readdir(repo)).includes('.mnema'), false);

  await initMemoryProject(repo, { env });
  assert.equal((await projectStatus(repo, { env })).status, 'initialized', 'an explicit init wins');
});

test('a session start says that an earlier ledger is gone', async () => {
  const base = await temp('lost');
  const env = await hermeticEnv(base);
  const start = async (repo) => {
    const out = await runHook('session-start', JSON.stringify({ session_id: 's1', cwd: repo, source: 'startup' }), { cwd: repo, env });
    return JSON.parse(out.stdout).hookSpecificOutput.additionalContext;
  };
  const fresh = join(base, 'fresh');
  const lost = join(base, 'lost');
  for (const repo of [fresh, lost]) {
    await mkdir(repo);
    await git(repo, 'init', '-q');
  }
  // What `git clean -fd` leaves of an uncommitted store: the ignored cache.
  await mkdir(join(lost, '.mnema', 'cache'), { recursive: true });
  await writeFile(join(lost, '.mnema', 'cache', 'upkeep-last.json'), '{}\n', 'utf8');

  assert.doesNotMatch(await start(fresh), /ledger was missing/);
  assert.match(await start(lost), /ledger was missing although this project had one.*restore that file/);
});

test('the report does not call an attempt or stage weak evidence, and caps the list', async () => {
  const root = await temp('report');
  await initMemoryProject(root);
  await writeStageOrHandoff(root, 'state', 'building', { now: NOW });
  const attempt = await writeAttempt(root, { idea: 'try it', thread: 'work', verdict: 'confirmed', result: 'it worked' }, { now: NOW });
  assert.equal(attempt.ok, true, JSON.stringify(attempt.diagnostics));
  assert.deepEqual((await memoryReport(root, { now: NOW })).evidence_gaps, []);
  const { ledger: [stage] } = await loadValidatedMemory(root);
  const facts = Array.from({ length: 55 }, (_, index) => ({ ...stage, id: `mem_fact_${index}`, type: 'decision', tags: ['fact'], subject: `fact ${index}`, statement: `Fact number ${index}.` }));
  const added = await appendMemoryRecords(root, facts);
  assert.equal(added.appended, 55, JSON.stringify(added.diagnostics));
  const { evidence_gaps: gaps, text } = await memoryReport(root, { now: NOW });
  assert.equal(gaps.length, 55);
  assert.match(text, /- 5 more not listed; `--json` has them all\./);
});

test('close-session cites a commit only for an item that names its file or its SHA', async () => {
  const root = await temp('commits');
  await git(root, 'init', '-q');
  const project = join(root, 'pkg');
  await mkdir(project);
  await initMemoryProject(project);
  for (const name of ['one', 'two']) {
    await writeFile(join(project, `${name}.mjs`), `export const ${name} = 1;\n`, 'utf8');
    await git(root, 'add', `pkg/${name}.mjs`);
    await git(root, 'commit', '-q', '-m', `add ${name}`);
  }
  const { stdout } = await git(root, 'log', '--format=%H');
  const [second, first] = stdout.trim().split('\n');
  const commitsOf = async (decision) => {
    const closed = await closeSession(project, { decisions: [decision], commits: 2, dry_run: true });
    const [item] = [...(closed.accepted ?? []), ...(closed.candidates ?? [])];
    return item.evidence.filter((entry) => entry.kind === 'commit').map((entry) => entry.ref);
  };
  assert.deepEqual(await commitsOf('Keep the value in one.mjs.'), [first]);
  assert.deepEqual(await commitsOf(`Commit ${second.slice(0, 7)} is the one to ship.`), [second]);
  assert.deepEqual(await commitsOf('Prefer small modules.'), []);
});
