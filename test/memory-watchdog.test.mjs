import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CONTEXT_TAIL_BYTES,
  parseContextUsageTail,
  readContextUsage,
} from '../lib/memory/context-usage.mjs';
import {
  DEFAULT_WATCHDOG_CONFIG,
  defaultContextConfig,
  normalizeContextConfig,
  validateContextConfig,
} from '../lib/memory/context-config.mjs';
import {
  CATCHUP_PRIORITY_RESERVE,
  composePromptContext,
  PROMPT_CONTEXT_BUDGET,
  runHook,
  WATCHDOG_MAX_CHARS,
} from '../lib/memory/hooks.mjs';
import { readHookState } from '../lib/memory/hook-state.mjs';
import { defaultPolicy, loadPolicy } from '../lib/memory/policy.mjs';
import { writeStageOrHandoff } from '../lib/memory/stage-handoff.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';

process.env.MNEMA_DISCOVERY = 'off';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'mnema-watchdog-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function claudeLine(input, cacheCreate = 0, cacheRead = 0) {
  return JSON.stringify({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      usage: {
        input_tokens: input,
        cache_creation_input_tokens: cacheCreate,
        cache_read_input_tokens: cacheRead,
      },
    },
  });
}

function codexLine(input, window = 200000) {
  return JSON.stringify({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        last_token_usage: { input_tokens: input },
        model_context_window: window,
      },
    },
  });
}

function antigravityLine(input, cacheRead = 0) {
  return JSON.stringify({
    step_index: 1,
    type: 'PLANNER_RESPONSE',
    input_tokens: input,
    cache_read_tokens: cacheRead,
    tool_calls: [],
  });
}

test('parseContextUsageTail and readContextUsage parse Claude, Codex, and Antigravity at 140K, 160K, 210K', async (t) => {
  assert.equal(CONTEXT_TAIL_BYTES, 256 * 1024);

  for (const tokens of [140_000, 160_000, 210_000]) {
    const claude = parseContextUsageTail(
      `${claudeLine(10_000)}\n${claudeLine(2_000, 8_000, tokens - 10_000)}\n`,
    );
    assert.deepEqual(claude, { ctx: tokens, window: null, app: 'claude', estimated: false });

    const codex = parseContextUsageTail(
      `${codexLine(50_000, 258_000)}\n${codexLine(tokens, 258_000)}\n`,
    );
    assert.deepEqual(codex, { ctx: tokens, window: 258_000, app: 'codex', estimated: false });

    const agy = parseContextUsageTail(
      `${antigravityLine(5_000)}\n${antigravityLine(10_000, tokens - 10_000)}\n`,
    );
    assert.deepEqual(agy, { ctx: tokens, window: null, app: 'antigravity', estimated: false });
  }

  // Corrupt trailing line is skipped in favour of earlier valid usage line
  const dir = await fixture(t);
  const path = join(dir, 'corrupt-tail.jsonl');
  await writeFile(path, `${claudeLine(160_000)}\n{"type":"assistant","broken":\n`, 'utf8');
  assert.deepEqual(await readContextUsage(path), {
    ctx: 160_000,
    window: null,
    app: 'claude',
    estimated: false,
  });
});

test('readContextUsage handles unknown-app fallback, missing, empty, directory, malformed JSONL, and 50 MB < 50 ms', async (t) => {
  const dir = await fixture(t);

  // Unknown-app valid JSONL falls back to chars / 3.5 with estimated: true
  const unknownLine = JSON.stringify({ role: 'assistant', text: 'a'.repeat(3400) });
  const unknownText = Array.from({ length: 10 }, () => unknownLine).join('\n');
  const unknownPath = join(dir, 'unknown.jsonl');
  await writeFile(unknownPath, unknownText, 'utf8');
  const unknownUsage = await readContextUsage(unknownPath);
  assert.equal(unknownUsage.app, 'unknown');
  assert.equal(unknownUsage.window, null);
  assert.equal(unknownUsage.estimated, true);
  assert.equal(unknownUsage.ctx, Math.round(Buffer.byteLength(unknownText) / 3.5));

  // Missing, empty, directory, pure malformed JSONL all fail open with null
  assert.equal(await readContextUsage(join(dir, 'missing.jsonl')), null);
  assert.equal(await readContextUsage(null), null);
  assert.equal(await readContextUsage(dir), null);

  const emptyPath = join(dir, 'empty.jsonl');
  await writeFile(emptyPath, '', 'utf8');
  assert.equal(await readContextUsage(emptyPath), null);

  const badPath = join(dir, 'bad.jsonl');
  await writeFile(badPath, '{not json\nstill broken\n', 'utf8');
  assert.equal(await readContextUsage(badPath), null);

  // Known-harness tails without usage (e.g. only user/GENERIC/response_item lines) return null rather than estimating from fileBytes
  for (const [name, tail] of [
    ['claude-user-only.jsonl', `${JSON.stringify({ type: 'user', message: { content: 'hi' } })}\n`],
    ['codex-no-usage.jsonl', `${JSON.stringify({ type: 'response_item', payload: { type: 'message' } })}\n`],
    ['agy-generic-only.jsonl', `${JSON.stringify({ step_index: 2, type: 'GENERIC', content: 'ok' })}\n`],
  ]) {
    const p = join(dir, name);
    await writeFile(p, tail.repeat(10), 'utf8');
    assert.equal(await readContextUsage(p), null, `${name} should return null without usage`);
    assert.equal(parseContextUsageTail(tail, { fileBytes: 50 * 1024 * 1024 }), null, `${name} tail should not fall back to fileBytes / 3.5`);
  }

  // 50 MB transcript read via tail-only last 256 KB in < 50 ms
  const bigPath = join(dir, 'big-50mb.jsonl');
  const fillerLine = `${JSON.stringify({ type: 'user', message: { content: 'x'.repeat(900) } })}\n`;
  const chunk = fillerLine.repeat(1024); // ~1 MB
  await writeFile(bigPath, chunk.repeat(50) + `${claudeLine(175_000)}\n`, 'utf8');

  const t0 = performance.now();
  const bigUsage = await readContextUsage(bigPath);
  const elapsedMs = performance.now() - t0;
  assert.deepEqual(bigUsage, { ctx: 175_000, window: null, app: 'claude', estimated: false });
  assert.ok(elapsedMs < 50, `expected < 50 ms for 50 MB tail read, took ${elapsedMs.toFixed(1)} ms`);
});

test('context.watchdog config defaults and strict validation', async (t) => {
  assert.deepEqual(DEFAULT_WATCHDOG_CONFIG, { enabled: true, warn: 150000, handoff: 200000 });
  assert.deepEqual(defaultContextConfig().watchdog, { enabled: true, warn: 150000, handoff: 200000 });
  assert.deepEqual(normalizeContextConfig(undefined).watchdog, { enabled: true, warn: 150000, handoff: 200000 });
  assert.deepEqual(normalizeContextConfig({ watchdog: { warn: 120000 } }).watchdog, {
    enabled: true,
    warn: 120000,
    handoff: 200000,
  });

  // Valid custom config
  assert.deepEqual(validateContextConfig({ watchdog: { enabled: false, warn: 100000, handoff: 180000 } }, 'policy.context'), []);

  // Rejects non-object, unknown keys, non-boolean enabled, non-positive/non-integer thresholds, warn >= handoff
  for (const invalid of [
    null,
    'yes',
    [],
    { extra: 1 },
    { enabled: 'true' },
    { warn: 0 },
    { warn: -10 },
    { warn: 1.5 },
    { handoff: 0 },
    { handoff: 150.5 },
    { warn: 200000, handoff: 200000 },
    { warn: 220000, handoff: 200000 },
    { warn: 210000 }, // >= default handoff 200000
    { handoff: 140000 }, // <= default warn 150000
  ]) {
    const diags = validateContextConfig({ watchdog: invalid }, 'policy.context');
    assert.ok(diags.length > 0, `expected validation error for ${JSON.stringify(invalid)}`);
  }

  // loadPolicy accepts valid watchdog section and rejects invalid one
  const root = await fixture(t);
  await initMemoryProject(root);
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify({
    ...defaultPolicy(),
    context: { watchdog: { enabled: true, warn: 140000, handoff: 190000 } },
  }));
  const loaded = await loadPolicy(root);
  assert.equal(loaded.ok, true);
  assert.deepEqual(loaded.policy.context.watchdog, { enabled: true, warn: 140000, handoff: 190000 });

  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify({
    ...defaultPolicy(),
    context: { watchdog: { warn: 250000, handoff: 200000 } },
  }));
  const bad = await loadPolicy(root);
  assert.equal(bad.ok, false);
});

test('composePromptContext enforces priority order, 3000 char cap, and 2500 char catchup reserve', () => {
  assert.equal(PROMPT_CONTEXT_BUDGET, 3000);
  assert.equal(CATCHUP_PRIORITY_RESERVE, 2500);
  assert.equal(WATCHDOG_MAX_CHARS, 250);

  const watchdogText = 'mnema watchdog: context at 210K tokens (>= 200K); run `mnema handoff` now.';
  const docsText = 'mnema: the user asked for the project docs, so reading them is fine for the rest of this session.';
  const longCatchup = `CATCHUP:${'x'.repeat(2900)}`;

  // Even when catchup comes first in the array and exceeds 2500 chars,
  // watchdog + docs fit in the remaining 500 chars and priority order is enforced.
  const combined = composePromptContext([
    { kind: 'catchup', text: longCatchup },
    { kind: 'docs', text: docsText },
    { kind: 'watchdog', text: watchdogText },
  ], { maxChars: 3000 });

  assert.ok(combined.length <= 3000, `length ${combined.length} exceeded 3000`);
  assert.ok(combined.includes(watchdogText), 'watchdog must fit');
  assert.ok(combined.includes(docsText), 'docs must fit');
  assert.ok(combined.includes('CATCHUP:'), 'catchup must get its reserved slot');
  assert.ok(combined.indexOf(watchdogText) < combined.indexOf(docsText));
  assert.ok(combined.indexOf(docsText) < combined.indexOf('CATCHUP:'));

  // Low-priority 'other' never crowds out catchup's 2500 char priority slot
  const withOther = composePromptContext([
    { kind: 'other', text: `OTHER:${'y'.repeat(1200)}` },
    { kind: 'catchup', text: `CATCHUP:${'z'.repeat(2400)}` },
  ], { maxChars: 3000 });
  assert.ok(withOther.length <= 3000);
  assert.ok(withOther.includes(`CATCHUP:${'z'.repeat(2400)}`), 'catchup keeps its 2500-char slot');
});

test('userPromptSubmitHook detects same-second handoff writes via created_at + pre_handoff_id', async (t) => {
  const root = await fixture(t);
  await initMemoryProject(root);
  const transcript = join(root, 'transcript.jsonl');
  await writeFile(transcript, `${claudeLine(210_000)}\n`, 'utf8');

  const fixedNow = new Date('2026-12-13T05:00:00.250Z');
  // Pre-existing handoff in the exact same second before 210K fires
  const old = await writeStageOrHandoff(root, 'handoff', 'Stage: old\nOpen tasks: old\nFiles touched: a.mjs\nFailing tests: none\nNext command: npm test', { now: fixedNow });
  assert.equal(old.ok, true);

  const invoke = (prompt = 'continue') => runHook('user-prompt-submit', JSON.stringify({
    session_id: 'same-sec',
    transcript_path: transcript,
    cwd: root,
    hook_event_name: 'UserPromptSubmit',
    prompt,
  }), { root, now: fixedNow });

  // What the handoff command prints in this session.
  const printed = (id) => appendFile(transcript, `${JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: `Recorded handoff ${id}.` }] } })}\n`);

  // Prompt 1 at 210K emits handoff request (does NOT treat pre-existing old handoff as new)
  const first = await invoke('next');
  const firstCtx = JSON.parse(first.stdout).hookSpecificOutput.additionalContext;
  assert.match(firstCtx, /mnema handoff/);
  assert.ok(firstCtx.length <= WATCHDOG_MAX_CHARS);

  // Repeat prompt without new handoff stays silent
  assert.equal((await invoke('still going')).stdout, '');

  // Same-second incomplete handoff write is detected
  const partial = await writeStageOrHandoff(root, 'handoff', 'Stage: s6\nOpen tasks: finish', { now: fixedNow });
  assert.equal((await invoke('another session wrote it')).stdout, '', 'nothing in this transcript shows that handoff');
  await printed(partial.record.id);
  const incomplete = await invoke('wrote partial handoff');
  const incCtx = JSON.parse(incomplete.stdout).hookSpecificOutput.additionalContext;
  assert.match(incCtx, /files touched/i);
  assert.match(incCtx, /failing tests/i);
  assert.match(incCtx, /next command/i);
  assert.ok(incCtx.length <= WATCHDOG_MAX_CHARS);

  // Same-second complete handoff write is detected
  const whole = await writeStageOrHandoff(root, 'handoff', 'Stage: s6\nOpen tasks: none\nFiles touched: hooks.mjs\nFailing tests: none\nNext command: node test/run-all.mjs', { now: fixedNow });
  assert.equal((await invoke('another session wrote it')).stdout, '', '/clear is not safe on the strength of another session');
  await printed(whole.record.id);
  const complete = await invoke('done');
  const compCtx = JSON.parse(complete.stdout).hookSpecificOutput.additionalContext;
  assert.match(compCtx, /handoff complete; \/clear is safe/);
  assert.ok(compCtx.length <= WATCHDOG_MAX_CHARS);

  const state = await readHookState(root);
  assert.ok(state.sessions['same-sec'].watchdog.completed_at);
  assert.equal(state.sessions['same-sec'].watchdog.pre_handoff_id, old.record.id);
});

test('the watchdog speaks again when the context refills after a compaction', async (t) => {
  const root = await fixture(t);
  await initMemoryProject(root);
  const transcript = join(root, 'transcript.jsonl');
  const promptAt = async (tokens) => {
    await writeFile(transcript, `${claudeLine(tokens)}\n`, 'utf8');
    const result = await runHook('user-prompt-submit', JSON.stringify({
      session_id: 'refill', transcript_path: transcript, cwd: root, hook_event_name: 'UserPromptSubmit', prompt: `at ${tokens}`,
    }), { root });
    return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput.additionalContext : '';
  };
  assert.match(await promptAt(210_000), /run `mnema handoff` now/);
  assert.doesNotMatch(await promptAt(211_000), /watchdog/);
  assert.doesNotMatch(await promptAt(30_000), /watchdog/);
  assert.match(await promptAt(210_000), /run `mnema handoff` now/);
});

test('a prompt right after a Claude compaction does not report the old context size', async (t) => {
  const root = await fixture(t);
  await initMemoryProject(root);
  const transcript = join(root, 'transcript.jsonl');
  const boundary = JSON.stringify({ type: 'system', subtype: 'compact_boundary', isSidechain: false, compactMetadata: { trigger: 'manual', preTokens: 210_000, postTokens: 20_000 } });
  await writeFile(transcript, `${claudeLine(210_000)}\n${boundary}\n`, 'utf8');
  assert.equal((await readContextUsage(transcript)).ctx, 20_000);
  const result = await runHook('user-prompt-submit', JSON.stringify({
    session_id: 'compacted', transcript_path: transcript, cwd: root, hook_event_name: 'UserPromptSubmit', prompt: 'go on',
  }), { root });
  assert.doesNotMatch(result.stdout, /watchdog/);
});
