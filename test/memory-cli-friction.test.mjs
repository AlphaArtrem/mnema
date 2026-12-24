import { execFile as execFileCallback } from 'node:child_process';
import { access, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';

// CLI friction fixes: per-command help, one-line usage errors, tag and attempt
// length forgiveness, archive-aware show/list, retention, folded call sites.
process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');

async function runCli(args, cwd) {
  try {
    const { stdout, stderr } = await execFile(process.execPath, [cliPath, ...args], { cwd });
    return { stdout, stderr, code: 0 };
  } catch (error) {
    if (typeof error.code !== 'number') throw error;
    return { stdout: error.stdout, stderr: error.stderr, code: error.code };
  }
}

async function project() {
  const root = await mkdtemp(join(tmpdir(), 'mnema-friction-'));
  await execFile('git', ['init', '-q'], { cwd: root });
  const init = await runCli(['init'], root);
  assert.equal(init.code, 0, init.stderr);
  await writeFile(join(root, 'a.md'), '# A\n', 'utf8');
  return root;
}

const RECORD_ARGS = ['--subject', 'subj', '--statement', 'stmt', '--evidence', 'file:a.md'];

test('<cmd> --help, -h and help <cmd> print only that command usage and exit 0', async () => {
  const root = await project();
  const core = await runCli([], root);
  assert.match(core.stdout, /Core commands:/);
  assert.match(core.stdout, /mnema setup/);
  assert.match(core.stdout, /mnema --help --all/);
  const full = await runCli(['--help', '--all'], root);
  assert.ok(full.stdout.length > 10000, '--help --all prints the full help');
  for (const args of [['record', '--help'], ['record', '-h'], ['help', 'record']]) {
    const result = await runCli(args, root);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /mnema record <type>/);
    assert.doesNotMatch(result.stdout, /mnema attempt/);
    assert.ok(result.stdout.length < 1200, `${args.join(' ')} is short`);
  }
  const sub = await runCli(['review', 'accept', '--help'], root);
  assert.match(sub.stdout, /review accept/);
  assert.doesNotMatch(sub.stdout, /review triage/);
  assert.match((await runCli(['help'], root)).stdout, /mnema attempt/);
  assert.match((await runCli(['--help'], root)).stdout, /mnema attempt/);
});

test('a usage error prints one line plus that command usage, never the full help', async () => {
  const root = await project();
  const result = await runCli(['show'], root);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /^show requires a memory record id\n/);
  assert.match(result.stderr, /mnema show <id>/);
  assert.doesNotMatch(result.stderr, /mnema import/);
  assert.ok(result.stderr.length < 400);
  const unknown = await runCli(['nonsense'], root);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /Unknown command: nonsense/);
  assert.ok(unknown.stderr.length < 200);
});

test('record normalises tags with a warning and lists valid enum values', async () => {
  const root = await project();
  const ok = await runCli(['record', 'trap', ...RECORD_ARGS, '--tags', 'Memory Review,foo_bar,fine', '--json'], root);
  assert.equal(ok.code, 0, ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout).tags, ['memory-review', 'foo-bar', 'fine']);
  assert.match(ok.stderr, /tag "Memory Review" written as "memory-review"/);
  assert.doesNotMatch(ok.stderr, /"fine"/);

  const type = await runCli(['record', 'bogus', ...RECORD_ARGS], root);
  assert.equal(type.code, 1);
  assert.match(type.stderr, /must be one of: decision, trap/);
  const kind = await runCli(['record', 'trap', '--subject', 's', '--statement', 't', '--evidence', 'bad:x'], root);
  assert.match(kind.stderr, /must be one of: file, command, commit, test, url, conversation/);
  const verdict = await runCli(['attempt', 'idea', '--thread', 't', '--verdict', 'nope'], root);
  assert.equal(verdict.code, 1);
  assert.match(verdict.stderr, /running\|disproved\|confirmed\|inconclusive/);
});

test('attempt shortens over-length fields at a word boundary with a warning', async () => {
  const root = await project();
  const idea = Array.from({ length: 60 }, (_, index) => `word${index}`).join(' ');
  const result = await runCli(['attempt', idea, '--thread', 'long', '--verdict', 'running', '--json'], root);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /attempt idea was \d+ characters; shortened to \d+ at a word boundary \(limit 200\)/);
  const text = JSON.parse(result.stdout).attempt.text;
  assert.ok(text.endsWith('…'));
  const kept = text.slice(text.indexOf('word0'), -1);
  assert.ok(idea.startsWith(kept) && idea[kept.length] === ' ', 'cut falls between words');
});

test('show and list --all reach archived records; retention runs', async () => {
  const root = await project();
  const archived = { id: 'mem_archived_one', status: 'superseded', type: 'trap', scope: 'project', subject: 'old fact', created_at: '2020-01-01T00:00:00.000Z' };
  await writeFile(join(root, '.mnema', 'events.archive.jsonl'), `${JSON.stringify(archived)}\n`);

  const shown = await runCli(['show', 'mem_archived_one', '--json'], root);
  assert.equal(shown.code, 0, shown.stderr);
  assert.match(shown.stderr, /\(archived\)/);
  assert.equal(JSON.parse(shown.stdout).subject, 'old fact');

  const listed = await runCli(['list', '--all'], root);
  assert.match(listed.stdout, /mem_archived_one\tsuperseded \(archived\)/);
  assert.doesNotMatch((await runCli(['list'], root)).stdout, /mem_archived_one/);

  const dry = await runCli(['retention', '--dry-run'], root);
  assert.equal(dry.code, 0, dry.stderr);
  assert.match(dry.stdout, /Retention: would archive 0 record\(s\)/);
  const real = await runCli(['retention', '--json'], root);
  assert.equal(JSON.parse(real.stdout).archived, 0);
  assert.match((await runCli(['retention', '--help'], root)).stdout, /mnema retention/);
});

test('review, migrate and bundle import read an append-only ledger with folded backlinks', async () => {
  const root = await project();
  for (const text of ['first stage', 'second stage']) {
    const stage = await runCli(['stage', text], root);
    assert.equal(stage.code, 0, stage.stderr);
  }
  const ledger = (await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(ledger.some((record) => !record.superseded_by?.length && ledger.some((other) => other.supersedes?.includes(record.id))), 'older line has no backlink on disk');

  const candidate = await runCli(['record', 'trap', ...RECORD_ARGS, '--candidate', '--json'], root);
  assert.equal(candidate.code, 0, candidate.stderr);
  const { id } = JSON.parse(candidate.stdout);
  const accepted = await runCli(['review', 'accept', id, '--reviewer', 'human'], root);
  assert.equal(accepted.code, 0, accepted.stderr);

  const migrate = await runCli(['migrate', '--json'], root);
  assert.equal(migrate.code, 0, migrate.stderr);

  const bundle = join(root, 'bundle');
  assert.equal((await runCli(['export', bundle], root)).code, 0);
  const target = await project();
  const imported = await runCli(['import', 'bundle', bundle], target);
  assert.equal(imported.code, 0, imported.stderr);
});

test('list --all skips a torn archive line with one warning', async () => {
  const root = await project();
  const good = { id: 'mem_archived_two', status: 'rejected', type: 'trap', scope: 'project', subject: 'kept', created_at: '2020-01-01T00:00:00.000Z' };
  await writeFile(join(root, '.mnema', 'events.archive.jsonl'), `${JSON.stringify(good)}\n{"id":"mem_torn","sta`);
  const listed = await runCli(['list', '--all'], root);
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout, /mem_archived_two/);
  assert.equal(listed.stderr.trim().split('\n').length, 1);
  assert.match(listed.stderr, /skipped 1 unreadable line/);
});

const hasMergeModule = await access(fromRepoRoot('lib', 'memory', 'ledger-merge.mjs')).then(() => true, () => false);

test('merge-driver merges by id, writes <ours>, is silent, and needs no memory root', { skip: !hasMergeModule && 'ledger-merge.mjs not present yet' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mnema-merge-driver-'));
  const line = (id, text) => JSON.stringify({ id, statement: text, created_at: '2026-01-01T00:00:00.000Z' });
  await writeFile(join(dir, 'base'), `${line('mem_a', 'a')}\n`);
  await writeFile(join(dir, 'ours'), `${line('mem_a', 'a')}\n${line('mem_b', 'b')}\n`);
  await writeFile(join(dir, 'theirs'), `${line('mem_a', 'a')}\n${line('mem_c', 'c')}\n`);
  const result = await runCli(['merge-driver', join(dir, 'base'), join(dir, 'ours'), join(dir, 'theirs'), '.mnema/events.jsonl'], dir);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout + result.stderr, '');
  const merged = (await readFile(join(dir, 'ours'), 'utf8')).trim().split('\n').map((entry) => JSON.parse(entry).id);
  assert.deepEqual(merged, ['mem_a', 'mem_b', 'mem_c']);
  const missing = await runCli(['merge-driver'], dir);
  assert.equal(missing.code, 1);
  assert.match((await runCli(['merge-driver', '--help'], dir)).stdout, /mnema merge-driver/);
});
