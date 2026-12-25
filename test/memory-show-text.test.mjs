import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { buildFreshnessEvent } from '../lib/memory/freshness-state.mjs';

const execFile = promisify(execFileCallback);

test('show prints full details for multiple ids and keeps the legacy JSON with --json', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mnema-show-'));
  const { events, freshness, inbox } = await initMemoryProject(root);
  const record = {
    id: 'mem_first', type: 'result', status: 'superseded', subject: 'A measured result',
    statement: 'First line\nA full statement. '.repeat(30),
    created_at: '2026-01-01T00:00:00Z', valid_from: '2026-01-01T00:00:00Z', valid_until: '2026-01-02T00:00:00Z',
    freshness: { state: 'needs_recheck' },
    evidence: [{ kind: 'file', ref: 'first.txt' }, { kind: 'file', ref: 'second.txt' }],
    review: { verification: { evidence: [{ index: 1, reason: 'file unchanged' }, { index: 0, reason: 'file missing' }] } },
    supersedes: ['mem_previous'], superseded_by: ['mem_second'],
  };
  const second = {
    id: 'mem_second', type: 'result', status: 'accepted', subject: 'Second result', statement: 'New measurement',
    evidence: [{ kind: 'file', ref: 'second.txt' }],
  };
  await writeFile(events, [record, second].map((item) => JSON.stringify(item)).join('\n') + '\n');
  const correction = { ...second, id: 'mem_correction', status: 'candidate', supersedes: [second.id] };
  await writeFile(inbox, JSON.stringify(correction) + '\n');
  const recheck = buildFreshnessEvent({
    recordId: second.id, event: 'needs_recheck', at: record.valid_until, reason: 'file missing',
    evidence: [{ index: 0, kind: 'file', ref: 'second.txt', class: 'gone', fingerprint: null, reason: 'file missing' }],
  });
  await writeFile(freshness, JSON.stringify(recheck) + '\n');
  const show = (...args) => execFile(process.execPath, [fromRepoRoot('bin', 'mnema.mjs'), 'show', ...args, '--root', root], {
    env: { ...process.env, MNEMA_DISCOVERY: 'off', MNEMA_SCHEDULE: 'off' },
  });

  const { stdout } = await show(record.id, second.id);
  assert.match(stdout, /^mem_first.*result.*superseded/im);
  assert.match(stdout, /stale/i);
  assert.ok(stdout.includes(record.statement));
  assert.ok(stdout.includes(record.subject));
  assert.ok(stdout.includes(record.created_at) && stdout.includes(record.valid_until));
  assert.match(stdout, /first\.txt.*file missing/);
  assert.match(stdout, /second\.txt.*file unchanged/);
  assert.match(stdout, /supersedes.*mem_previous/i);
  assert.match(stdout, /superseded.by.*mem_second/i);
  assert.match(stdout, /^mem_second result accepted\nPOSSIBLY STALE \([^\n]*\)\nPENDING CORRECTION \([^\n]*mem_correction[^\n]*\)$/m);
  assert.match(stdout, /New measurement/);
  assert.equal((await show(record.id, '--json')).stdout, JSON.stringify(record, null, 2) + '\n');
  assert.equal((await show(second.id, '--json')).stdout, JSON.stringify(second, null, 2) + '\n');
  assert.equal((await show(record.id, second.id, '--json')).stdout, JSON.stringify([record, second], null, 2) + '\n');
  await assert.rejects(show('mem_missing'), { code: 1 });

  await writeFile(inbox, 'invalid JSON\n');
  assert.match((await show(second.id)).stdout, /^mem_second result accepted\nPOSSIBLY STALE /m);
  await rename(inbox, `${inbox}.invalid`);
  await mkdir(inbox);
  assert.match((await show(second.id)).stdout, /^mem_second result accepted\nPOSSIBLY STALE /m);
  await rm(join(root, '.mnema', 'freshness.jsonl'), { force: true });
  await mkdir(join(root, '.mnema', 'freshness.jsonl'));
  assert.match((await show(second.id)).stdout, /New measurement/, 'an unreadable freshness log does not hide a record');
});
