import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';

// Hermetic: never discover AI CLIs, LM Studio, the user config, or the Keychain
// on the machine running the tests (ai-config.mjs). Tests that exercise
// discovery pass their own environment.
process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const fixtureDir = fromRepoRoot('test', 'fixtures', 'evals', 'fixtures');

async function runCli(args) {
  try {
    const { stdout, stderr } = await execFile(process.execPath, [cliPath, ...args], { cwd: fromRepoRoot() });
    return { stdout, stderr, code: 0 };
  } catch (error) {
    if (typeof error.code !== 'number') throw error;
    return { stdout: error.stdout, stderr: error.stderr, code: error.code };
  }
}

async function tempDir(prefix) {
  return mkdtemp(join(tmpdir(), prefix));
}

function memoryFile(root, ...parts) {
  return join(root, '.mnema', ...parts);
}

// A fixture project with a candidate in the inbox, a custom policy, and
// generated cache and projection files that must not be exported.
async function fixtureProject() {
  const root = await tempDir('mnema-archive-');
  assert.equal((await runCli(['init', '--root', root])).code, 0);
  const events = await readFile(join(fixtureDir, 'research-heavy.events.jsonl'), 'utf8');
  await writeFile(memoryFile(root, 'events.jsonl'), events, 'utf8');
  const recorded = await runCli(['record', 'open_question', '--root', root, '--subject', 'refresh cadence',
    '--statement', 'Decide how often the snapshot refreshes.', '--evidence', 'file:docs/plan.md', '--candidate']);
  assert.equal(recorded.code, 0, recorded.stderr);
  await writeFile(memoryFile(root, 'policy.yaml'), `${JSON.stringify({ version: 1, mode: 'block-capable', blocked_commands: ['rm -rf data'] }, null, 2)}\n`, 'utf8');
  assert.equal((await runCli(['project', 'docs', '--root', root])).code, 0);
  await writeFile(memoryFile(root, 'cache', 'memory.sqlite'), 'generated index', 'utf8');
  return root;
}

async function exportBundle(root) {
  const bundle = join(await tempDir('mnema-bundle-'), 'bundle');
  const result = await runCli(['export', bundle, '--root', root, '--json']);
  assert.equal(result.code, 0, result.stderr);
  return { bundle, result: JSON.parse(result.stdout) };
}

test('export writes a checksummed bundle without cache or projections, and import round-trips it', async () => {
  const source = await fixtureProject();
  const { bundle, result } = await exportBundle(source);

  assert.deepEqual((await readdir(bundle)).sort(), ['events.jsonl', 'inbox.jsonl', 'manifest.json', 'policy.yaml', 'schemas.lock.json']);
  const manifest = JSON.parse(await readFile(join(bundle, 'manifest.json'), 'utf8'));
  assert.equal(manifest.format, 'mnema.bundle.v1');
  assert.deepEqual(manifest, result.manifest);
  assert.deepEqual(manifest.files.map((file) => [file.path, file.records]), [
    ['events.jsonl', 9], ['inbox.jsonl', 1], ['policy.yaml', undefined], ['schemas.lock.json', undefined],
  ]);
  assert.ok(manifest.files.every((file) => /^[0-9a-f]{64}$/.test(file.sha256)));
  assert.doesNotMatch(JSON.stringify(manifest.files), /sqlite|projections|boot-context/);

  // Export refuses a non-empty directory.
  const again = await runCli(['export', bundle, '--root', source]);
  assert.equal(again.code, 1);
  assert.match(again.stderr, /export\.exists/);

  // Import into a fresh directory (not initialized) restores identical files.
  const target = await tempDir('mnema-restore-');
  const imported = await runCli(['import', 'bundle', bundle, '--root', target, '--json']);
  assert.equal(imported.code, 0, imported.stderr);
  assert.deepEqual(JSON.parse(imported.stdout).files, {
    'events.jsonl': 'written', 'inbox.jsonl': 'written', 'freshness.jsonl': 'unchanged', 'events.archive.jsonl': 'unchanged', 'policy.yaml': 'written', 'schemas.lock.json': 'written',
  });
  for (const file of ['events.jsonl', 'inbox.jsonl', 'policy.yaml', 'schemas.lock.json']) {
    assert.equal(await readFile(memoryFile(target, file), 'utf8'), await readFile(memoryFile(source, file), 'utf8'), `${file} round-trips byte-for-byte`);
  }
  assert.deepEqual(await readdir(memoryFile(target, 'cache')), ['.gitignore'], 'no cache is restored (only the ignore file init writes)');
  assert.deepEqual(await readdir(memoryFile(target, 'projections')), [], 'no projections are restored');
  assert.equal((await runCli(['validate', '--root', target])).code, 0);

  // The restored project answers the same queries.
  const left = await runCli(['search', 'wallet', '--root', source, '--json', '--no-index']);
  const right = await runCli(['search', 'wallet', '--root', target, '--json', '--no-index']);
  assert.deepEqual(JSON.parse(right.stdout), JSON.parse(left.stdout));
});

test('import refuses a bundle whose files do not match the manifest checksums', async () => {
  const source = await fixtureProject();
  const { bundle } = await exportBundle(source);
  const eventsPath = join(bundle, 'events.jsonl');
  const original = await readFile(eventsPath, 'utf8');
  // Same length, different content, so only the digest catches it.
  await writeFile(eventsPath, original.replace('"confidence":"high"', '"confidence":"hig1"'), 'utf8');

  const target = await tempDir('mnema-tamper-');
  const result = await runCli(['import', 'bundle', bundle, '--root', target]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /bundle\.checksum events\.jsonl: sha256 does not match/);
  assert.deepEqual(await readdir(target), [], 'nothing is written');

  // A manifest cannot point outside the bundle.
  await writeFile(eventsPath, original, 'utf8');
  const manifestPath = join(bundle, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.files[0].path = '../events.jsonl';
  await writeFile(manifestPath, JSON.stringify(manifest), 'utf8');
  const traversal = await runCli(['import', 'bundle', bundle, '--root', target]);
  assert.equal(traversal.code, 1);
  assert.match(traversal.stderr, /bundle\.file/);
});

test('import never clobbers existing records and merges into a compatible project', async () => {
  const source = await fixtureProject();
  const { bundle } = await exportBundle(source);

  // Same ids already present: refused, nothing changes.
  const before = await readFile(memoryFile(source, 'events.jsonl'), 'utf8');
  const clobber = await runCli(['import', 'bundle', bundle, '--root', source]);
  assert.equal(clobber.code, 1);
  assert.match(clobber.stderr, /import\.clobber/);
  assert.equal(await readFile(memoryFile(source, 'events.jsonl'), 'utf8'), before);

  // A project with different records and a customized policy: records are
  // appended, the target policy is kept.
  const target = await tempDir('mnema-merge-');
  assert.equal((await runCli(['init', '--root', target])).code, 0);
  const smaller = await readFile(join(fixtureDir, 'smaller-project.events.jsonl'), 'utf8');
  await writeFile(memoryFile(target, 'events.jsonl'), smaller, 'utf8');
  const targetPolicy = `${JSON.stringify({ version: 1, human_only_commands: ['deploy'] })}\n`;
  await writeFile(memoryFile(target, 'policy.yaml'), targetPolicy, 'utf8');

  const dryRun = await runCli(['import', 'bundle', bundle, '--root', target, '--dry-run']);
  assert.equal(dryRun.code, 0, dryRun.stderr);
  assert.match(dryRun.stdout, /events\.jsonl: would be appended/);
  assert.equal(await readFile(memoryFile(target, 'events.jsonl'), 'utf8'), smaller, 'dry run writes nothing');

  const merged = await runCli(['import', 'bundle', bundle, '--root', target, '--json']);
  assert.equal(merged.code, 0, merged.stderr);
  assert.deepEqual(JSON.parse(merged.stdout).files, {
    'events.jsonl': 'appended', 'inbox.jsonl': 'written', 'freshness.jsonl': 'unchanged', 'events.archive.jsonl': 'unchanged', 'policy.yaml': 'kept_existing', 'schemas.lock.json': 'unchanged',
  });
  assert.equal(await readFile(memoryFile(target, 'events.jsonl'), 'utf8'), `${smaller}${before}`);
  assert.equal(await readFile(memoryFile(target, 'policy.yaml'), 'utf8'), targetPolicy);
  assert.equal((await runCli(['validate', '--root', target])).code, 0);
});

test('compact summarizes old inactive records with backlinks and never changes the ledger', async () => {
  const root = await tempDir('mnema-compact-');
  assert.equal((await runCli(['init', '--root', root])).code, 0);
  const fixtures = ['research-heavy.events.jsonl', 'smaller-project.events.jsonl'];
  const events = (await Promise.all(fixtures.map((file) => readFile(join(fixtureDir, file), 'utf8')))).join('');
  await writeFile(memoryFile(root, 'events.jsonl'), events, 'utf8');
  const asOf = '2027-06-01T00:00:00Z';

  const dryRun = await runCli(['compact', '--dry-run', '--root', root, '--as-of', asOf, '--json']);
  assert.equal(dryRun.code, 0, dryRun.stderr);
  const plan = JSON.parse(dryRun.stdout);
  assert.equal(plan.dry_run, true);
  assert.deepEqual(plan.written, []);
  assert.deepEqual(await readdir(memoryFile(root, 'projections')), [], 'dry run writes nothing');

  assert.equal(plan.eligible_records, 2);
  const [superseded, rejected] = plan.summaries;
  assert.deepEqual(superseded.record_ids, ['mem_research_0001']);
  assert.deepEqual(superseded.statuses, { superseded: 1 });
  assert.deepEqual(superseded.replaced_by, ['mem_research_0007'], 'backlink to the current replacement');
  assert.deepEqual(superseded.evidence, [{ record_id: 'mem_research_0001', kind: 'file', ref: 'docs/research/wallet-qualification.md' }]);
  assert.deepEqual(rejected.record_ids, ['mem_small_0007']);
  assert.deepEqual(rejected.replaced_by, []);

  // Current accepted records, candidates, and retired scripts are never eligible.
  const ids = plan.summaries.flatMap((summary) => summary.record_ids);
  for (const id of ['mem_research_0002', 'mem_research_0003', 'mem_research_0009', 'mem_research_0007']) assert.ok(!ids.includes(id), id);

  // Not old enough yet: nothing is eligible.
  const early = JSON.parse((await runCli(['compact', '--dry-run', '--root', root, '--as-of', '2026-10-01T00:00:00Z', '--json'])).stdout);
  assert.equal(early.eligible_records, 0);

  const written = await runCli(['compact', '--root', root, '--as-of', asOf]);
  assert.equal(written.code, 0, written.stderr);
  assert.equal(await readFile(memoryFile(root, 'events.jsonl'), 'utf8'), events, 'events.jsonl is byte-for-byte unchanged');
  const lines = (await readFile(memoryFile(root, 'projections', 'compacted-history.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(lines, plan.summaries);
  const markdown = await readFile(memoryFile(root, 'projections', 'compacted-history.md'), 'utf8');
  assert.match(markdown, /Originals: `mem_research_0001`/);
  assert.match(markdown, /Replaced by: `mem_research_0007`/);

  // The originals stay reachable.
  const shown = await runCli(['show', 'mem_small_0007', '--json', '--root', root]);
  assert.equal(JSON.parse(shown.stdout).status, 'rejected');
  const historical = await runCli(['search', 'wallet qualification source', '--historical', '--root', root, '--json', '--no-index']);
  assert.ok(JSON.parse(historical.stdout).some((record) => record.id === 'mem_research_0001'));

  // Repeat runs are identical.
  await runCli(['compact', '--root', root, '--as-of', asOf]);
  assert.equal(await readFile(memoryFile(root, 'projections', 'compacted-history.md'), 'utf8'), markdown);
});

test('export refuses invalid memory and a destination inside .mnema', async () => {
  const root = await fixtureProject();
  const inside = await runCli(['export', memoryFile(root, 'export'), '--root', root]);
  assert.equal(inside.code, 1);
  assert.match(inside.stderr, /export\.inside_memory/);

  await writeFile(memoryFile(root, 'events.jsonl'), '{broken\n', 'utf8');
  const out = join(await tempDir('mnema-bad-'), 'bundle');
  const invalid = await runCli(['export', out, '--root', root]);
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /ledger\.malformed_jsonl/);
  await mkdir(out, { recursive: true });
  assert.deepEqual(await readdir(out), []);
});
