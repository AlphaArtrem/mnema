// C3 worktree routing, provenance, branch-aware evidence/freshness, and
// branch-only boot/attempts rendering end-to-end verification.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { compactAttemptsCard, sessionAttemptsCard } from '../lib/memory/attempts.mjs';
import { buildBootCard, buildSubagentCard } from '../lib/memory/boot-card.mjs';
import { loadBootCardInputs, loadSubagentInputs } from '../lib/memory/boot-card-data.mjs';
import { verifyRecordEvidence } from '../lib/memory/evidence-verify.mjs';
import { gitTreeFileExists, isRegisteredRepoWorktree, readGitBlob } from '../lib/memory/git-provenance.mjs';
import { checkFreshness, recheckFreshness } from '../lib/memory/freshness.mjs';
import { runHook, sessionStartHook, subagentStartHook } from '../lib/memory/hooks.mjs';
import { bootMemory } from '../lib/memory/operations.mjs';
import { buildBootContext } from '../lib/memory/projections.mjs';
import { MEMORY_SCHEMA_VERSION } from '../lib/memory/schema.mjs';
import { foldSupersession } from '../lib/memory/store.mjs';
import { loadPolicy, policyPath, renderPolicyFile } from '../lib/memory/policy.mjs';

async function setPolicy(root, patch) {
  const loaded = await loadPolicy(root);
  assert.equal(loaded.ok, true);
  const next = {
    ...loaded.policy,
    ...(patch.context ? { context: { ...loaded.policy.context, ...patch.context } } : {}),
    ...(patch.freshness ? { freshness: { ...loaded.policy.freshness, ...patch.freshness } } : {}),
    ...(patch.auto_review ? { auto_review: { ...loaded.policy.auto_review, ...patch.auto_review } } : {}),
  };
  await writeFile(policyPath(root), renderPolicyFile(next), 'utf8');
}

const cliPath = fromRepoRoot('bin', 'mnema.mjs');

function runCli(args, { cwd, env: extraEnv = {}, stdin = '' } = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env, MNEMA_SCHEDULE: 'off', MNEMA_DISCOVERY: 'off', ...extraEnv };
    delete env.CLAUDE_PROJECT_DIR;
    delete env.MNEMA_BIN;
    const child = spawn(process.execPath, [cliPath, ...args], { env, cwd });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', ...args], {
    cwd,
    encoding: 'utf8',
  });
}

async function createRepoWithMemory(t, { customStoreDir = null } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mnema-c3-main-')));
  const extraWorktrees = [];
  t.after(async () => {
    for (const wt of extraWorktrees) {
      if (existsSync(wt)) {
        try {
          git(root, 'worktree', 'remove', '--force', wt);
        } catch {
          // Best-effort cleanup if already removed.
        }
        await rm(wt, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  git(root, 'init', '-q', '-b', 'main');
  git(root, 'commit', '-q', '--allow-empty', '-m', 'init main');
  const env = customStoreDir ? { MNEMA_STORE_DIR: customStoreDir } : {};
  const init = await runCli(['init', '--root', root], { cwd: root, env });
  assert.equal(init.code, 0, init.stderr);

  const storeDir = customStoreDir ?? '.mnema';
  if (!customStoreDir) {
    await setPolicy(root, {
      context: { boot: 'lite' },
      freshness: { enabled: true, auto_recheck: false },
      auto_review: { ai: { provider: 'none' } },
    });
  }
  return { root, storeDir, env, registerWorktree: (wt) => extraWorktrees.push(wt) };
}

async function addWorktree(t, repo, relOrAbsPath, branch, { external = false } = {}) {
  const target = external
    ? join(await realpath(await mkdtemp(join(tmpdir(), 'mnema-c3-wt-'))), branch)
    : join(repo.root, relOrAbsPath);
  if (external) {
    const parent = join(target, '..');
    t.after(async () => {
      if (existsSync(target)) {
        try {
          git(repo.root, 'worktree', 'remove', '--force', target);
        } catch {
          // Already removed.
        }
      }
      await rm(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
  } else {
    await mkdir(join(target, '..'), { recursive: true });
    repo.registerWorktree(target);
  }
  git(repo.root, 'worktree', 'add', '-q', '-b', branch, target);
  return target;
}

async function readJsonl(filePath) {
  const text = await readFile(filePath, 'utf8');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

test('all worktree locations (.claude/worktrees, .codex/worktrees, aw-worktrees, manual) route live read/write to main store', async (t) => {
  const repo = await createRepoWithMemory(t);
  const layouts = [
    { rel: '.claude/worktrees/wt-claude', branch: 'feat/claude-wt', external: false },
    { rel: '.codex/worktrees/wt-codex', branch: 'feat/codex-wt', external: false },
    { rel: 'aw-worktrees/wt-aw', branch: 'feat/aw-wt', external: false },
    { rel: null, branch: 'feat/manual-wt', external: true },
  ];

  for (const layout of layouts) {
    const wt = await addWorktree(t, repo, layout.rel, layout.branch, { external: layout.external });
    const res = await runCli(
      ['attempt', `probe-${layout.branch}`, '--thread', 'c3-routing', '--verdict', 'running'],
      { cwd: wt },
    );
    assert.equal(res.code, 0, res.stderr);
    assert.equal(existsSync(join(wt, '.mnema')), false, `no store created in ${wt}`);
  }

  const events = await readJsonl(join(repo.root, '.mnema', 'events.jsonl'));
  for (const layout of layouts) {
    const match = events.find((r) => r.statement.includes(`probe-${layout.branch}`));
    assert.ok(match, `expected main ledger to contain attempt from ${layout.branch}`);
    assert.equal(match.origin_branch, layout.branch);
    assert.ok(match.origin_worktree);
  }

  const search = await runCli(['search', 'probe-feat/claude-wt'], { cwd: join(repo.root, '.codex/worktrees/wt-codex') });
  assert.equal(search.code, 0, search.stderr);
  assert.match(search.stdout, /probe-feat\/claude-wt/);
});

test('worktree attempt, record, review accept, stage, handoff, and Stop hook capture land in main store with provenance and survive worktree removal', async (t) => {
  const repo = await createRepoWithMemory(t);
  const wt = await addWorktree(t, repo, '.claude/worktrees/c3-write', 'feat/c3-write');

  await mkdir(join(wt, 'src'), { recursive: true });
  await writeFile(join(wt, 'src', 'feature.js'), 'export const c3Flag = true;\n', 'utf8');
  git(wt, 'add', 'src/feature.js');
  git(wt, 'commit', '-q', '-m', 'add feature file on branch');

  // attempt
  const att = await runCli(
    ['attempt', 'worktree attempt idea', '--thread', 'c3-thread', '--verdict', 'confirmed', '--result', '100% pass'],
    { cwd: wt },
  );
  assert.equal(att.code, 0, att.stderr);

  // record (--candidate) + review accept
  const rec = await runCli([
    'record', 'decision',
    '--subject', 'c3 provenance decision',
    '--statement', 'Worktree decisions keep origin provenance across accept.',
    '--evidence', 'file:src/feature.js',
    '--candidate',
    '--json',
  ], { cwd: wt });
  assert.equal(rec.code, 0, rec.stderr);
  const recParsed = JSON.parse(rec.stdout);
  assert.equal(recParsed.origin_branch, 'feat/c3-write');
  assert.equal(recParsed.origin_worktree, wt);

  const acc = await runCli(['review', 'accept', recParsed.id, '--reviewer', 'agent'], { cwd: wt });
  assert.equal(acc.code, 0, acc.stderr);
  const shownAcc = JSON.parse((await runCli(['show', recParsed.id, '--json'], { cwd: wt })).stdout);
  assert.equal(shownAcc.origin_branch, 'feat/c3-write');
  assert.equal(shownAcc.origin_worktree, wt);

  // stage & handoff
  const stg = await runCli(['stage', 'C3 worktree stage', '--json'], { cwd: wt });
  assert.equal(stg.code, 0, stg.stderr);
  assert.equal(JSON.parse(stg.stdout).stage.origin_branch, 'feat/c3-write');
  assert.equal(JSON.parse(stg.stdout).stage.origin_worktree, wt);

  const hnd = await runCli(['handoff', '# Next\n1. merge feat/c3-write', '--json'], { cwd: wt });
  assert.equal(hnd.code, 0, hnd.stderr);
  assert.equal(JSON.parse(hnd.stdout).handoff.origin_branch, 'feat/c3-write');
  assert.equal(JSON.parse(hnd.stdout).handoff.origin_worktree, wt);

  // Stop hook capture from worktree writes to main inbox with provenance.
  const transcript = join(wt, 'transcript.jsonl');
  const failCall = (id) => [
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'npm run build' } }] } }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: 'Exit code 1\nError: Cannot find module missing' }] } }),
  ];
  await writeFile(transcript, `${[...failCall('c1'), ...failCall('c2')].join('\n')}\n`, 'utf8');
  const stopRes = await runHook('stop', JSON.stringify({
    session_id: 'c3-stop-sess',
    transcript_path: transcript,
    cwd: wt,
    hook_event_name: 'Stop',
    stop_hook_active: false,
  }), { cwd: wt, env: { ...process.env, MNEMA_SCHEDULE: 'off', MNEMA_DISCOVERY: 'off' } });
  assert.equal(stopRes.exitCode, 0);

  // Remove worktree; everything remains in main store.
  git(repo.root, 'worktree', 'remove', '--force', wt);
  assert.equal(existsSync(wt), false);

  const events = foldSupersession(await readJsonl(join(repo.root, '.mnema', 'events.jsonl')));
  const inbox = await readJsonl(join(repo.root, '.mnema', 'inbox.jsonl'));
  assert.ok(events.some((r) => r.subject === 'c3 provenance decision' && r.origin_branch === 'feat/c3-write' && r.origin_worktree === wt));
  assert.ok(events.some((r) => r.type === 'state' && r.statement === 'C3 worktree stage' && r.origin_branch === 'feat/c3-write' && r.origin_worktree === wt));
  assert.ok(events.some((r) => r.type === 'handoff' && r.origin_branch === 'feat/c3-write' && r.origin_worktree === wt));
  assert.ok(events.some((r) => r.type === 'experiment' && r.origin_branch === 'feat/c3-write' && r.origin_worktree === wt));
  assert.ok(inbox.some((r) => r.origin_branch === 'feat/c3-write' && r.origin_worktree === wt), 'Stop hook candidate carries worktree provenance');
});

test('tracked worktree store (.mnema and MNEMA_STORE_DIR=.aw/memory) is shadowed by main store and SessionStart emits notice once per session', async (t) => {
  for (const customStoreDir of [null, '.aw/memory']) {
    const repo = await createRepoWithMemory(t, { customStoreDir });
    const storeName = customStoreDir ?? '.mnema';
    const wt = await addWorktree(t, repo, null, `feat/shadow-${customStoreDir ? 'aw' : 'mnema'}`, { external: true });

    // Seed main store with a stage only in main.
    assert.equal((await runCli(['stage', 'Main live stage only'], { cwd: repo.root, env: repo.env })).code, 0);

    // Initialize and track a stale copy inside the worktree.
    assert.equal((await runCli(['init', '--root', wt], { cwd: wt, env: repo.env })).code, 0);
    assert.equal((await runCli(['stage', 'Stale worktree store stage', '--root', wt], { cwd: wt, env: repo.env })).code, 0);
    git(wt, 'add', '-f', join(storeName, 'events.jsonl'));
    git(wt, 'commit', '-q', '-m', 'track worktree store');
    const wtSnapshotBefore = await readFile(join(wt, storeName, 'events.jsonl'), 'utf8');

    // Boot from worktree reads main's live store, not worktree copy.
    const bootRes = await runCli(['boot', '--lite'], { cwd: wt, env: repo.env });
    assert.equal(bootRes.code, 0, bootRes.stderr);
    assert.match(bootRes.stdout, /Main live stage only/);
    assert.doesNotMatch(bootRes.stdout, /Stale worktree store stage/);
    assert.match(bootRes.stdout, /Shadowed store in worktree .* is ignored; using main checkout store/);

    // Write from worktree appends to main store, never worktree copy.
    const attRes = await runCli(['attempt', 'shadow-write-check', '--thread', 'shadow', '--verdict', 'running'], { cwd: wt, env: repo.env });
    assert.equal(attRes.code, 0, attRes.stderr);
    const wtSnapshotAfter = await readFile(join(wt, storeName, 'events.jsonl'), 'utf8');
    assert.equal(wtSnapshotAfter, wtSnapshotBefore);
    assert.match(await readFile(join(repo.root, storeName, 'events.jsonl'), 'utf8'), /shadow-write-check/);

    // The notice is volatile: SessionStart never carries it; the first prompt of a session does, once.
    const start = async (source) => {
      const res = await runCli(['hook', 'session-start'], { cwd: wt, env: repo.env, stdin: JSON.stringify({ session_id: 'shadow-sess-1', source }) });
      assert.equal(res.code, 0, res.stderr);
      return JSON.parse(res.stdout).hookSpecificOutput.additionalContext;
    };
    const prompt = async (text) => {
      const res = await runCli(['hook', 'user-prompt-submit'], { cwd: wt, env: repo.env, stdin: JSON.stringify({ session_id: 'shadow-sess-1', prompt: text }) });
      assert.equal(res.code, 0, res.stderr);
      return res.stdout ? JSON.parse(res.stdout).hookSpecificOutput?.additionalContext ?? '' : '';
    };
    assert.doesNotMatch(await start('startup'), /Shadowed store in worktree/);
    assert.match(await prompt('go'), /Shadowed store in worktree .* is ignored; using main checkout store/);

    const stateAfterFirst = JSON.parse(await readFile(join(repo.root, storeName, 'cache', 'hook-state.json'), 'utf8'));
    assert.equal(stateAfterFirst.sessions['shadow-sess-1'].worktree_shadow_noticed, true);

    assert.doesNotMatch(await start('resume'), /Shadowed store in worktree/);
    assert.doesNotMatch(await start('startup'), /Shadowed store in worktree/);
    assert.doesNotMatch(await prompt('again'), /Shadowed store in worktree/);
  }
});

test('unmerged branch B evidence/freshness resolves via worktree and git branch B, renders [branch: B] (branch only) on main/other branch, and resolves cleanly on main after merge', async (t) => {
  const repo = await createRepoWithMemory(t);
  const wtB = await addWorktree(t, repo, null, 'feat/branch-b', { external: true });
  const wtC = await addWorktree(t, repo, null, 'feat/branch-c', { external: true });

  await mkdir(join(wtB, 'src'), { recursive: true });
  await writeFile(join(wtB, 'src', 'only-on-b.js'), 'export const line1 = 1;\nexport const branchValue = 42;\n', 'utf8');
  git(wtB, 'add', 'src/only-on-b.js');
  git(wtB, 'commit', '-q', '-m', 'add only-on-b');

  // Record trap, decision, stage, handoff, and attempt on branch B (direct accept).
  const trapRec = JSON.parse((await runCli([
    'record', 'trap',
    '--subject', 'branch-b trap',
    '--statement', 'Do not call before branchValue is initialized.',
    '--evidence', 'file:src/only-on-b.js:2',
    '--quote', 'branchValue = 42',
    '--json',
  ], { cwd: wtB })).stdout);
  assert.equal(trapRec.status, 'accepted');
  assert.equal(trapRec.accepted_by, 'agent-direct');

  const decRec = JSON.parse((await runCli([
    'record', 'decision',
    '--subject', 'branch-b decision',
    '--statement', 'Keep branchValue in src/only-on-b.js.',
    '--evidence', 'file:src/only-on-b.js:1-2',
    '--json',
  ], { cwd: wtB })).stdout);
  assert.equal(decRec.status, 'accepted');
  assert.equal(decRec.accepted_by, 'agent-direct');

  assert.equal((await runCli(['stage', 'Working on branch B feature'], { cwd: wtB })).code, 0);
  assert.equal((await runCli(['handoff', '# Next\n1. finish branch B tests'], { cwd: wtB })).code, 0);
  assert.equal((await runCli([
    'attempt', 'branch-b attempt',
    '--thread', 'branch-b-work',
    '--verdict', 'disproved',
    '--result', 'p95 800 ms',
  ], { cwd: wtB })).code, 0);

  // Build accepted record view for verifyRecordEvidence.
  const acceptedRecords = foldSupersession(await readJsonl(join(repo.root, '.mnema', 'events.jsonl')));
  const acceptedTrap = acceptedRecords.find((r) => r.id === trapRec.id);
  assert.ok(acceptedTrap);

  // 1) While wtB exists, verifyRecordEvidence resolves via origin_worktree (and line range works).
  const vWithWt = await verifyRecordEvidence(repo.root, acceptedTrap, { checkoutRoot: repo.root });
  assert.equal(vWithWt.evidence[0].status, 'verified');

  // 2) checkFreshness on main does NOT mark branch-B record stale.
  const freshMain1 = await checkFreshness(repo.root, { checkoutRoot: repo.root });
  assert.equal(freshMain1.ok, true);
  assert.equal(freshMain1.counts.gone, 0);
  assert.equal(freshMain1.counts.changed, 0);
  assert.deepEqual(freshMain1.possibly_stale, []);

  // 3) On main (and on branch C): boot, boot --lite, sessionStartHook (lite & full),
  // subagentStartHook, buildBootCard/buildSubagentCard, buildBootContext, and
  // sessionAttemptsCard/compactAttemptsCard all show [branch: feat/branch-b] (branch only).
  for (const viewRoot of [repo.root, wtC]) {
    const inputs = await loadBootCardInputs(repo.root, { checkoutRoot: viewRoot, includeCoverage: false });
    const liteCard = buildBootCard({ stage: inputs.stage, handoff: inputs.handoff, traps: inputs.traps, decisions: inputs.decisions, counts: inputs.counts, notes: inputs.liveStateNotes });
    assert.match(liteCard, /Stage: Working on branch B feature.*\[branch: feat\/branch-b\] \(branch only\)/);
    assert.match(liteCard, /Handoff .* \[branch: feat\/branch-b\] \(branch only\), next:/);
    assert.match(liteCard, /branch-b trap.*\[branch: feat\/branch-b\] \(branch only\)/);
    assert.match(liteCard, /branch-b decision \[branch: feat\/branch-b\] \(branch only\)/);

    const subInputs = await loadSubagentInputs(repo.root, { checkoutRoot: viewRoot });
    const subCard = buildSubagentCard({ stage: subInputs.stage, traps: subInputs.traps });
    assert.match(subCard, /Stage: Working on branch B feature \[branch: feat\/branch-b\] \(branch only\)/);
    assert.match(subCard, /branch-b trap.*\[branch: feat\/branch-b\] \(branch only\)/);

    const fullBoot = await bootMemory(repo.root, { checkoutRoot: viewRoot, includeCoverage: false });
    assert.match(fullBoot.text, /\[branch: feat\/branch-b\] \(branch only\)/);

    const attCard = await sessionAttemptsCard(repo.root, { checkoutRoot: viewRoot, focus: 'branch-b-work' });
    assert.match(attCard, /branch-b attempt.*\[branch: feat\/branch-b\] \(branch only\)/);

    const hookLite = await sessionStartHook(repo.root, { source: 'startup' }, { pathRoot: viewRoot, includeCoverage: false });
    const hookLiteText = JSON.parse(hookLite.stdout).hookSpecificOutput.additionalContext;
    assert.match(hookLiteText, /\[branch: feat\/branch-b\] \(branch only\)/);

    await setPolicy(repo.root, { context: { boot: 'full' } });
    const hookFull = await sessionStartHook(repo.root, { source: 'startup' }, { pathRoot: viewRoot, includeCoverage: false });
    const hookFullText = JSON.parse(hookFull.stdout).hookSpecificOutput.additionalContext;
    assert.match(hookFullText, /\[branch: feat\/branch-b\] \(branch only\)/);
    await setPolicy(repo.root, { context: { boot: 'lite' } });

    const subHook = await subagentStartHook(repo.root, { prompt: 'branch-b-work' }, { pathRoot: viewRoot });
    const subHookText = JSON.parse(subHook.stdout).hookSpecificOutput.additionalContext;
    assert.match(subHookText, /\[branch: feat\/branch-b\] \(branch only\)/);
  }

  // CLI boot and boot --lite from main show [branch: feat/branch-b] (branch only).
  const cliBoot = await runCli(['boot'], { cwd: repo.root });
  assert.equal(cliBoot.code, 0, cliBoot.stderr);
  assert.match(cliBoot.stdout, /\[branch: feat\/branch-b\] \(branch only\)/);

  const cliBootLite = await runCli(['boot', '--lite'], { cwd: repo.root });
  assert.equal(cliBootLite.code, 0, cliBootLite.stderr);
  assert.match(cliBootLite.stdout, /\[branch: feat\/branch-b\] \(branch only\)/);

  // 4) On branch B itself, boot & boot --lite & sessionStartHook render plain (no [branch: ...]).
  const cliBootOnB = await runCli(['boot'], { cwd: wtB });
  assert.equal(cliBootOnB.code, 0, cliBootOnB.stderr);
  assert.doesNotMatch(cliBootOnB.stdout, /\[branch: feat\/branch-b\] \(branch only\)/);

  const cliBootLiteOnB = await runCli(['boot', '--lite'], { cwd: wtB });
  assert.equal(cliBootLiteOnB.code, 0, cliBootLiteOnB.stderr);
  assert.doesNotMatch(cliBootLiteOnB.stdout, /\[branch: feat\/branch-b\] \(branch only\)/);

  const hookOnB = await sessionStartHook(repo.root, { source: 'startup' }, { pathRoot: wtB, includeCoverage: false });
  assert.doesNotMatch(JSON.parse(hookOnB.stdout).hookSpecificOutput.additionalContext, /\[branch: feat\/branch-b\] \(branch only\)/);

  // Pure compactAttemptsCard & buildBootContext direct contract checks.
  const directCompact = compactAttemptsCard(
    [{ id: 'a1', thread: 't1', idea: 'direct test', verdict: 'disproved', text: 'DISPROVED: direct test — 10ms', created_at: '2026-12-13T10:00:00Z', origin_branch: 'feat/x', branchOnly: true }],
    { focus: 't1' },
  );
  assert.match(directCompact, /\[branch: feat\/x\] \(branch only\)/);
  const directBoot = buildBootContext(
    [{ ...acceptedTrap, branchOnly: true }],
  );
  assert.match(directBoot.text, /\[branch: feat\/branch-b\] \(branch only\)/);

  // 5) Remove wtB BEFORE merge: verifyRecordEvidence and checkFreshness still resolve against git branch B!
  git(repo.root, 'worktree', 'remove', '--force', wtB);
  assert.equal(existsSync(wtB), false);

  const vWithoutWt = await verifyRecordEvidence(repo.root, acceptedTrap, { checkoutRoot: repo.root });
  assert.equal(vWithoutWt.evidence[0].status, 'verified');

  const freshUnmergedNoWt = await checkFreshness(repo.root, { checkoutRoot: repo.root });
  assert.equal(freshUnmergedNoWt.counts.gone, 0);
  assert.equal(freshUnmergedNoWt.counts.changed, 0);
  assert.deepEqual(freshUnmergedNoWt.possibly_stale, []);

  // Out-of-range line on branch B blob is caught cleanly as contradicted.
  const badRange = { ...acceptedTrap, evidence: [{ kind: 'file', ref: 'src/only-on-b.js:99', observed_at: acceptedTrap.created_at }] };
  const vBadRange = await verifyRecordEvidence(repo.root, badRange, { checkoutRoot: repo.root });
  assert.equal(vBadRange.evidence[0].status, 'contradicted');

  // Directory paths on branch B are trees, not blobs, so they are never treated as file blobs.
  assert.equal(gitTreeFileExists(repo.root, 'feat/branch-b', 'src'), false);
  assert.equal(readGitBlob(repo.root, 'feat/branch-b', 'src'), null);
  const dirEvidence = { ...acceptedTrap, evidence: [{ kind: 'file', ref: 'src', observed_at: acceptedTrap.created_at }] };
  const vDir = await verifyRecordEvidence(repo.root, dirEvidence, { checkoutRoot: repo.root });
  assert.equal(vDir.evidence[0].status, 'unverifiable');

  // 6) Merge branch B into main -> verifyRecordEvidence, checkFreshness, recheckFreshness, and boot all resolve cleanly on main and render plain.
  git(repo.root, 'merge', '-q', '--no-ff', 'feat/branch-b', '-m', 'merge branch B');
  assert.equal(existsSync(join(repo.root, 'src', 'only-on-b.js')), true);

  const vMerged = await verifyRecordEvidence(repo.root, acceptedTrap, { checkoutRoot: repo.root });
  assert.equal(vMerged.evidence[0].status, 'verified');

  const freshMerged = await checkFreshness(repo.root, { checkoutRoot: repo.root });
  assert.equal(freshMerged.counts.gone, 0);
  assert.equal(freshMerged.counts.changed, 0);
  assert.deepEqual(freshMerged.possibly_stale, []);

  const recheckMerged = await recheckFreshness(repo.root, { noAi: true, checkoutRoot: repo.root });
  assert.equal(recheckMerged.ok, true);

  const bootAfterMerge = await runCli(['boot'], { cwd: repo.root });
  assert.equal(bootAfterMerge.code, 0, bootAfterMerge.stderr);
  assert.doesNotMatch(bootAfterMerge.stdout, /\[branch: feat\/branch-b\] \(branch only\)/);

  const bootLiteAfterMerge = await runCli(['boot', '--lite'], { cwd: repo.root });
  assert.equal(bootLiteAfterMerge.code, 0, bootLiteAfterMerge.stderr);
  assert.doesNotMatch(bootLiteAfterMerge.stdout, /\[branch: feat\/branch-b\] \(branch only\)/);
});

test('existing store without provenance fields passes validate and doctor cleanly and schema version is unchanged', async (t) => {
  assert.equal(MEMORY_SCHEMA_VERSION, 'project-memory.event.v1');
  const repo = await createRepoWithMemory(t);
  await writeFile(join(repo.root, 'doc.md'), '# Spec\nLegacy fact.\n', 'utf8');
  git(repo.root, 'add', 'doc.md');
  git(repo.root, 'commit', '-q', '-m', 'add doc');

  const legacyEvent = {
    schema_version: MEMORY_SCHEMA_VERSION,
    id: 'mem_legacy_0001',
    type: 'decision',
    scope: 'project',
    subject: 'legacy decision',
    statement: 'Existing records without provenance fields remain valid.',
    status: 'accepted',
    valid_from: '2026-12-01T00:00:00Z',
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: 'doc.md', observed_at: '2026-12-01T00:00:00Z' }],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: '2026-12-01T00:00:00Z' },
    tags: [],
    created_by: 'human',
    created_at: '2026-12-01T00:00:00Z',
  };
  await writeFile(join(repo.root, '.mnema', 'events.jsonl'), `${JSON.stringify(legacyEvent)}\n`, 'utf8');

  const val = await runCli(['validate', '--root', repo.root], { cwd: repo.root });
  assert.equal(val.code, 0, val.stderr);

  const doc = await runCli(['doctor', '--root', repo.root], { cwd: repo.root });
  assert.equal(doc.code, 0, doc.stderr);
});

test('post-merge ignores stale origin_worktree and reads root; unregistered origin_worktree is never read; checked-out checkoutRoot resolves unmerged branch', async (t) => {
  const repo = await createRepoWithMemory(t);
  const wtB = await addWorktree(t, repo, null, 'feat/security-check', { external: true });
  const forgedDir = await realpath(await mkdtemp(join(tmpdir(), 'mnema-c3-forged-')));
  t.after(() => rm(forgedDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  await mkdir(join(wtB, 'src'), { recursive: true });
  await writeFile(join(wtB, 'src', 'check.js'), 'export const val = "merged-truth";\n', 'utf8');
  git(wtB, 'add', 'src/check.js');
  git(wtB, 'commit', '-q', '-m', 'commit on branch');

  // (b) Unregistered/forged origin_worktree is never read by verifyRecordEvidence or checkFreshness.
  await mkdir(join(forgedDir, 'src'), { recursive: true });
  await writeFile(join(forgedDir, 'src', 'forged.js'), 'export const forged = true;\n', 'utf8');
  assert.equal(await isRegisteredRepoWorktree(repo.root, wtB), true);
  assert.equal(await isRegisteredRepoWorktree(repo.root, forgedDir), false);

  const forgedRecord = {
    schema_version: MEMORY_SCHEMA_VERSION,
    id: 'mem_forged_0001',
    type: 'decision',
    scope: 'project',
    subject: 'forged worktree check',
    statement: 'Forged origin_worktree must not be read.',
    status: 'accepted',
    valid_from: '2026-12-13T00:00:00Z',
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: 'src/forged.js', quote: 'forged = true', observed_at: '2026-12-13T00:00:00Z' }],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'agent', reviewed_at: '2026-12-13T00:00:00Z' },
    tags: [],
    created_by: 'agent',
    created_at: '2026-12-13T00:00:00Z',
    origin_branch: 'feat/security-check',
    origin_worktree: forgedDir,
  };
  const vForged = await verifyRecordEvidence(repo.root, forgedRecord, { checkoutRoot: repo.root });
  assert.equal(vForged.evidence[0].status, 'unverifiable');

  // (c) Uncommitted file on branch B when branch B is checked out in checkoutRoot (and no origin_worktree set).
  await writeFile(join(wtB, 'src', 'uncommitted-on-b.js'), 'export const liveOnB = 7;\n', 'utf8');
  const checkoutRecord = {
    ...forgedRecord,
    id: 'mem_checkout_0001',
    origin_worktree: undefined,
    evidence: [{ kind: 'file', ref: 'src/uncommitted-on-b.js', quote: 'liveOnB = 7', observed_at: '2026-12-13T00:00:00Z' }],
  };
  const vCheckedOut = await verifyRecordEvidence(repo.root, checkoutRecord, { checkoutRoot: wtB });
  assert.equal(vCheckedOut.evidence[0].status, 'verified');

  // (a) Post-merge: even if stale origin_worktree still exists on disk with different content,
  // verifyRecordEvidence and checkFreshness read ONLY from root (main checkout).
  const branchRecord = {
    ...forgedRecord,
    id: 'mem_merge_0001',
    origin_worktree: wtB,
    evidence: [{ kind: 'file', ref: 'src/check.js', quote: 'merged-truth', observed_at: '2026-12-13T00:00:00Z' }],
  };
  await writeFile(join(repo.root, '.mnema', 'events.jsonl'), `${JSON.stringify(branchRecord)}\n`, 'utf8');
  // Baseline freshness while unmerged.
  const preMergeFresh = await checkFreshness(repo.root, { checkoutRoot: repo.root });
  assert.equal(preMergeFresh.counts.gone, 0);

  // Merge feat/security-check into main, then tamper with stale wtB file!
  git(repo.root, 'merge', '-q', '--no-ff', 'feat/security-check', '-m', 'merge security check');
  await writeFile(join(wtB, 'src', 'check.js'), 'export const val = "stale-tampered";\n', 'utf8');

  const vPostMerge = await verifyRecordEvidence(repo.root, branchRecord, { checkoutRoot: repo.root });
  assert.equal(vPostMerge.evidence[0].status, 'verified', 'post-merge must read root, ignoring stale origin_worktree');

  const fPostMerge = await checkFreshness(repo.root, { checkoutRoot: repo.root });
  assert.equal(fPostMerge.counts.changed, 0, 'freshness post-merge must read root, ignoring stale origin_worktree');
  assert.equal(fPostMerge.counts.gone, 0);

  // Now modify root's merged file -> verifyRecordEvidence and checkFreshness detect contradiction/change on root (not wtB).
  await writeFile(join(wtB, 'src', 'check.js'), 'export const val = "merged-truth";\n', 'utf8');
  await writeFile(join(repo.root, 'src', 'check.js'), 'export const val = "main-updated";\n', 'utf8');
  const vRootChanged = await verifyRecordEvidence(repo.root, branchRecord, { checkoutRoot: repo.root });
  assert.equal(vRootChanged.evidence[0].status, 'contradicted');
  const fRootChanged = await checkFreshness(repo.root, { checkoutRoot: repo.root });
  assert.equal(fRootChanged.counts.changed, 1);
});

test('gitTreeFileExists and readGitBlob reject git symlinks (120000), oversized (>2 MiB) blobs, and unsafe ref/path specs', async (t) => {
  const repo = await createRepoWithMemory(t);
  const wt = await addWorktree(t, repo, null, 'feat/blob-guards', { external: true });

  await writeFile(join(wt, 'normal.txt'), 'hello\n', 'utf8');
  await symlink('/etc/passwd', join(wt, 'link.txt'));
  await writeFile(join(wt, 'huge.bin'), Buffer.alloc(2 * 1024 * 1024 + 1, 'a'));
  git(wt, 'add', 'normal.txt', 'link.txt', 'huge.bin');
  git(wt, 'commit', '-q', '-m', 'add normal, symlink, and oversized file');

  assert.equal(gitTreeFileExists(repo.root, 'feat/blob-guards', 'normal.txt'), true);
  assert.equal(readGitBlob(repo.root, 'feat/blob-guards', 'normal.txt'), 'hello\n');

  // Symlink (120000) rejected.
  assert.equal(gitTreeFileExists(repo.root, 'feat/blob-guards', 'link.txt'), false);
  assert.equal(readGitBlob(repo.root, 'feat/blob-guards', 'link.txt'), null);

  // Oversized (> 2 MiB) rejected.
  assert.equal(gitTreeFileExists(repo.root, 'feat/blob-guards', 'huge.bin'), false);
  assert.equal(readGitBlob(repo.root, 'feat/blob-guards', 'huge.bin'), null);

  // Unsafe specs rejected.
  for (const [ref, path] of [
    ['-evil', 'normal.txt'],
    ['feat/blob-guards:x', 'normal.txt'],
    ['feat..other', 'normal.txt'],
    ['feat/blob-guards', '../normal.txt'],
    ['feat/blob-guards', '/normal.txt'],
    ['feat/blob-guards', '-flag'],
    ['feat/blob-guards', 'a\0b'],
  ]) {
    assert.equal(gitTreeFileExists(repo.root, ref, path), false, `expected false for (${ref}, ${path})`);
    assert.equal(readGitBlob(repo.root, ref, path), null, `expected null for (${ref}, ${path})`);
  }
});

test('boot when main lacks a store does not create hook-state.json', async (t) => {
  const main = await realpath(await mkdtemp(join(tmpdir(), 'mnema-c3-nostore-')));
  t.after(() => rm(main, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'commit', '-q', '--allow-empty', '-m', 'init');

  const wt = await addWorktree(t, { root: main, registerWorktree: () => {} }, null, 'feat/no-main-store', { external: true });
  assert.equal((await runCli(['init', '--root', wt], { cwd: wt })).code, 0);
  git(wt, 'add', '-f', '.mnema/events.jsonl');
  git(wt, 'commit', '-q', '-m', 'track wt store');

  const res = await bootMemory(main, {
    includeCoverage: false,
    shadowedWorktreeStore: join(wt, '.mnema'),
    sessionId: 'no-store-sess',
  });
  assert.equal(res.ok, false);
  assert.equal(existsSync(join(main, '.mnema', 'cache', 'hook-state.json')), false);

  const cliBootLite = await runCli(['boot', '--lite'], { cwd: wt });
  assert.notEqual(cliBootLite.code, 0);
  assert.equal(existsSync(join(main, '.mnema', 'cache', 'hook-state.json')), false);
});
