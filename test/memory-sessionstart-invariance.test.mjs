import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultPolicy } from '../lib/memory/policy.mjs';
import { fromRepoRoot } from './helpers/paths.mjs';
import { writeAttempt } from '../lib/memory/attempts.mjs';
import { sessionStartHook, userPromptSubmitHook } from '../lib/memory/hooks.mjs';
import { memoryPaths } from '../lib/memory/store.mjs';
import { writeStageOrHandoff } from '../lib/memory/stage-handoff.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const SOURCES = ['startup', 'resume', 'compact', 'clear'];
const CLOCKS = [new Date('2026-12-11T02:00:00Z'), new Date('2026-12-13T02:00:00Z')];
const ZONES = ['UTC', 'America/Los_Angeles'];

async function project(boot) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-invariance-'));
  const init = spawnSync(process.execPath, [fromRepoRoot('bin', 'mnema.mjs'), 'init', '--root', root], {
    env: { ...process.env, MNEMA_SCHEDULE: 'off', MNEMA_DISCOVERY: 'off' },
    encoding: 'utf8',
  });
  assert.equal(init.status, 0, init.stderr);
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify({ ...defaultPolicy(), context: { boot } }));
  const t = (iso) => ({ now: new Date(iso) });
  await writeStageOrHandoff(root, 'state', 'Cache-safe session start work', t('2026-12-10T23:30:00Z'));
  await writeStageOrHandoff(root, 'handoff', 'Next: verify the card is stable', t('2026-12-10T23:40:00Z'));
  await writeAttempt(root, { thread: 'cache-card', idea: 'Pin the card clock', verdict: 'running', result: 'in progress' }, t('2026-12-11T00:30:00Z'));
  await writeAttempt(root, { thread: 'cache-card', idea: 'Wall clock card', verdict: 'disproved', result: 'varies per hour' }, t('2026-12-11T01:30:00Z'));
  // A pending inbox line: a volatile count that must not reach SessionStart.
  await appendFile(memoryPaths(root).inbox, `${JSON.stringify({ id: 'cand-1', type: 'trap', statement: 'x' })}\n`);
  return root;
}

const sha = (text) => createHash('sha256').update(text).digest('hex');
const contextOf = (stdout) => JSON.parse(stdout).hookSpecificOutput.additionalContext;

async function cardsFor(root) {
  const out = new Map();
  const savedTz = process.env.TZ;
  try {
    for (const zone of ZONES) {
      process.env.TZ = zone;
      for (const now of CLOCKS) {
        for (const source of SOURCES) {
          const input = { source, session_id: `fresh-${zone}-${now.getTime()}-${source}`, cwd: root };
          const response = await sessionStartHook(root, input, { now });
          out.set(`${source}|${zone}|${now.toISOString()}`, contextOf(response.stdout));
        }
      }
    }
  } finally {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
  }
  return out;
}

for (const boot of ['lite', 'full']) {
  test(`SessionStart context is byte-identical across source, wall clock and time zone (${boot} boot)`, async () => {
    const root = await project(boot);
    const cards = await cardsFor(root);
    assert.equal(cards.size, SOURCES.length * CLOCKS.length * ZONES.length);
    // startup/resume/clear are byte-identical. compact adds only a suffix (the
    // "record the summary's Not yet in memory items" note, which must arrive
    // before the agent continues): its prefix is the same card.
    const plain = [...cards].filter(([k]) => !k.startsWith('compact|'));
    const hashes = new Set(plain.map(([, v]) => sha(v)));
    assert.equal(hashes.size, 1, `distinct cards: ${plain.map(([k, v]) => `${k}=${sha(v).slice(0, 8)}`).join(' ')}`);
    const [[, text]] = plain;
    const compacted = new Set([...cards].filter(([k]) => k.startsWith('compact|')).map(([, v]) => sha(v)));
    assert.equal(compacted.size, 1, 'compact payloads are identical across clock and time zone');
    const compactText = cards.get([...cards.keys()].find((k) => k.startsWith('compact|')));
    const card = text.trimEnd();
    assert.ok(compactText.startsWith(card), 'compact payload starts with the same card');
    assert.match(compactText.slice(card.length), /Not yet in memory/);
    assert.match(text, /Cache-safe session start work/);
    assert.match(text, /Pin the card clock/);
    assert.doesNotMatch(text, /candidate\(s\) wait for review|pending|possibly stale|\d+ stale/i, 'no volatile counts at session start');
  });
}

test('the volatile turn-0 note rides the first user prompt of a session only', async () => {
  const root = await project('lite');
  const prompt = (text, session = 's-turn0') => ({ session_id: session, prompt: text, cwd: root });
  const first = await userPromptSubmitHook(root, prompt('please continue the work'), { now: CLOCKS[0] });
  assert.ok(first.stdout, 'first prompt carries the note');
  assert.match(contextOf(first.stdout), /Memory:.*1 candidate/s);
  const second = await userPromptSubmitHook(root, prompt('and another thing'), { now: CLOCKS[0] });
  assert.equal(second.stdout, '', 'no repeat in the same session');
  const other = await userPromptSubmitHook(root, prompt('a new session', 's-other'), { now: CLOCKS[0] });
  assert.match(contextOf(other.stdout), /1 candidate/);
});
