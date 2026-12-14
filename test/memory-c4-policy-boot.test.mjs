import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultPolicy,
  loadPolicy,
  normalizePolicy,
  parsePolicyText,
  policyPath,
  renderDefaultPolicyFile,
  upgradePolicy,
  validatePolicy,
} from '../lib/memory/policy.mjs';
import { defaultContextConfig } from '../lib/memory/context-config.mjs';
import { defaultUpkeepConfig } from '../lib/memory/upkeep-config.mjs';
import { defaultFreshnessConfig } from '../lib/memory/freshness-config.mjs';
import { DEFAULT_AI_ESCALATION_MODEL, DEFAULT_AI_MODEL, normalizeAutoReviewConfig } from '../lib/memory/auto-review-config.mjs';
import { buildBootContext } from '../lib/memory/projections.mjs';
import { loadBootCardInputs } from '../lib/memory/boot-card-data.mjs';
import { buildBootCard } from '../lib/memory/boot-card.mjs';
import { appendMemoryRecords, initMemoryProject } from '../lib/memory/store.mjs';

process.env.MNEMA_DISCOVERY = 'off';

test('C4 promoted policy defaults round-trip through normalizePolicy and validatePolicy', () => {
  assert.equal(defaultContextConfig().docs_access, 'block');
  assert.equal(defaultUpkeepConfig().catch_up_hours, 36);
  assert.equal(defaultFreshnessConfig().enabled, true);

  const defaults = defaultPolicy();
  assert.deepEqual(defaults.freshness, defaultFreshnessConfig());
  assert.deepEqual(defaults.upkeep, defaultUpkeepConfig());
  assert.deepEqual(defaults.context, defaultContextConfig());
  assert.deepEqual(normalizePolicy(defaults), defaults);
  assert.deepEqual(validatePolicy(defaults), []);
  assert.deepEqual(parsePolicyText(renderDefaultPolicyFile()).policy, defaults);
});

test('upgradePolicy handles missing, dryRun, onlyIfExists, comment-only, and invalid policy files', async () => {
  const missingRoot = await mkdtemp(join(tmpdir(), 'mnema-c4-upgrade-missing-'));
  const skipped = await upgradePolicy(missingRoot, { onlyIfExists: true });
  assert.deepEqual(skipped, {
    ok: true,
    action: 'skipped',
    changed: false,
    added: [],
    path: policyPath(missingRoot),
  });
  await assert.rejects(stat(policyPath(missingRoot)), { code: 'ENOENT' });

  const dryCreated = await upgradePolicy(missingRoot, { dryRun: true });
  assert.deepEqual(dryCreated, {
    ok: true,
    action: 'created',
    changed: true,
    added: ['context', 'upkeep', 'freshness'],
    path: policyPath(missingRoot),
  });
  await assert.rejects(stat(policyPath(missingRoot)), { code: 'ENOENT' });

  const created = await upgradePolicy(missingRoot);
  assert.deepEqual(created, {
    ok: true,
    action: 'created',
    changed: true,
    added: ['context', 'upkeep', 'freshness'],
    path: policyPath(missingRoot),
  });
  assert.equal(await readFile(policyPath(missingRoot), 'utf8'), renderDefaultPolicyFile());
  const loadedCreated = await loadPolicy(missingRoot);
  assert.equal(loadedCreated.ok, true);
  assert.deepEqual(loadedCreated.policy, defaultPolicy());

  const emptyRoot = await mkdtemp(join(tmpdir(), 'mnema-c4-upgrade-empty-'));
  await initMemoryProject(emptyRoot);
  const commentOnly = '# Placeholder policy.\n# Keep defaults.\n';
  await writeFile(policyPath(emptyRoot), commentOnly, 'utf8');
  const emptyRes = await upgradePolicy(emptyRoot);
  assert.deepEqual(emptyRes, {
    ok: true,
    action: 'unchanged',
    changed: false,
    added: [],
    source: 'empty',
    path: policyPath(emptyRoot),
  });
  assert.equal(await readFile(policyPath(emptyRoot), 'utf8'), commentOnly);

  const badJsonRoot = await mkdtemp(join(tmpdir(), 'mnema-c4-upgrade-badjson-'));
  await initMemoryProject(badJsonRoot);
  await writeFile(policyPath(badJsonRoot), '{ bad json\n', 'utf8');
  const badJsonRes = await upgradePolicy(badJsonRoot);
  assert.equal(badJsonRes.ok, false);
  assert.equal(badJsonRes.path, policyPath(badJsonRoot));
  assert.ok(badJsonRes.diagnostics.length > 0);
  assert.equal(badJsonRes.diagnostics[0].code, 'policy.parse');
  assert.equal(await readFile(policyPath(badJsonRoot), 'utf8'), '{ bad json\n');

  const invalidRoot = await mkdtemp(join(tmpdir(), 'mnema-c4-upgrade-invalid-'));
  await initMemoryProject(invalidRoot);
  const invalidBody = JSON.stringify({ version: 1, mode: 'strict' }, null, 2);
  await writeFile(policyPath(invalidRoot), invalidBody, 'utf8');
  const invalidRes = await upgradePolicy(invalidRoot);
  assert.equal(invalidRes.ok, false);
  assert.equal(invalidRes.path, policyPath(invalidRoot));
  assert.ok(invalidRes.diagnostics.some((d) => d.code === 'policy.enum'));
  assert.equal(await readFile(policyPath(invalidRoot), 'utf8'), invalidBody);
});

test('upgradePolicy adds only missing sections, preserves leading comments and existing values, and is idempotent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mnema-c4-upgrade-partial-'));
  await initMemoryProject(root);
  const original = [
    '# Custom header line 1',
    '# Custom header line 2',
    JSON.stringify({
      version: 1,
      mode: 'block-capable',
      human_only_commands: ['make release'],
      context: { docs_access: 'off', human_docs: ['docs/**', 'SPEC.md'] },
    }, null, 2),
    '',
  ].join('\n');
  await writeFile(policyPath(root), original, 'utf8');

  const dry = await upgradePolicy(root, { dryRun: true });
  assert.deepEqual(dry, {
    ok: true,
    action: 'upgraded',
    changed: true,
    added: ['upkeep', 'freshness'],
    path: policyPath(root),
  });
  assert.equal(await readFile(policyPath(root), 'utf8'), original);

  const upgraded = await upgradePolicy(root);
  assert.deepEqual(upgraded, {
    ok: true,
    action: 'upgraded',
    changed: true,
    added: ['upkeep', 'freshness'],
    path: policyPath(root),
  });

  const textAfter = await readFile(policyPath(root), 'utf8');
  assert.ok(textAfter.startsWith('# Custom header line 1\n# Custom header line 2\n{'), textAfter);
  const parsed = parsePolicyText(textAfter);
  assert.equal(parsed.diagnostics.length, 0);
  assert.equal(parsed.policy.mode, 'block-capable');
  assert.deepEqual(parsed.policy.human_only_commands, ['make release']);
  assert.equal(parsed.policy.context.docs_access, 'off');
  assert.deepEqual(parsed.policy.context.human_docs, ['docs/**', 'SPEC.md']);
  assert.equal(parsed.policy.upkeep.catch_up_hours, 36);
  assert.equal(parsed.policy.freshness.enabled, true);

  const second = await upgradePolicy(root);
  assert.deepEqual(second, {
    ok: true,
    action: 'unchanged',
    changed: false,
    added: [],
    path: policyPath(root),
  });
  assert.equal(await readFile(policyPath(root), 'utf8'), textAfter);

  const allPresentRoot = await mkdtemp(join(tmpdir(), 'mnema-c4-upgrade-full-'));
  await initMemoryProject(allPresentRoot);
  const customAll = `${JSON.stringify({
    version: 1,
    context: { docs_access: 'off' },
    upkeep: { catch_up_hours: 0 },
    freshness: { enabled: false },
  }, null, 2)}\n`;
  await writeFile(policyPath(allPresentRoot), customAll, 'utf8');
  const noop = await upgradePolicy(allPresentRoot);
  assert.deepEqual(noop, {
    ok: true,
    action: 'unchanged',
    changed: false,
    added: [],
    path: policyPath(allPresentRoot),
  });
  assert.equal(await readFile(policyPath(allPresentRoot), 'utf8'), customAll);
});

test('auto-review model defaults use haiku and opus aliases', () => {
  assert.equal(DEFAULT_AI_MODEL, 'haiku');
  assert.equal(DEFAULT_AI_ESCALATION_MODEL, 'opus');
  const normalized = normalizeAutoReviewConfig({});
  assert.equal(normalized.ai.model, 'haiku');
  assert.equal(normalized.ai.escalation_model, 'opus');
});

test('boot context and boot card handle 0-byte ledgers cleanly without deleting files', async () => {
  const emptyContext = buildBootContext([]);
  assert.match(emptyContext.text, /\bmemory empty\b/);
  assert.doesNotMatch(emptyContext.text, /No current memory records yet\./);

  const taskContext = buildBootContext([], { task: 'worker pool' });
  assert.match(taskContext.text, /No matching current memory records\./);
  assert.doesNotMatch(taskContext.text, /\bmemory empty\b/);

  const emptyCard = buildBootCard({ empty: true });
  assert.equal(emptyCard.match(/\bmemory empty\b/g)?.length ?? 0, 1);
  assert.doesNotMatch(emptyCard, /Stage: none recorded/);
  assert.match(emptyCard, /search "<topic>"/);

  const defaultCard = buildBootCard({});
  assert.match(defaultCard, /Stage: none recorded/);
  assert.doesNotMatch(defaultCard, /\bmemory empty\b/);

  const root = await mkdtemp(join(tmpdir(), 'mnema-c4-empty-boot-'));
  await initMemoryProject(root);
  const initialInputs = await loadBootCardInputs(root, { includeCoverage: false });
  assert.equal(initialInputs.ok, true);
  assert.equal(initialInputs.empty, true);
  assert.equal((await stat(join(root, '.mnema', 'events.jsonl'))).size, 0);
  assert.equal((await stat(join(root, '.mnema', 'inbox.jsonl'))).size, 0);

  await writeFile(join(root, '.mnema', 'inbox.jsonl'), '{"id":"cand_1"}\n', 'utf8');
  const inboxOnlyInputs = await loadBootCardInputs(root, { includeCoverage: false });
  assert.equal(inboxOnlyInputs.ok, true);
  assert.equal(inboxOnlyInputs.empty, false);

  await writeFile(join(root, '.mnema', 'inbox.jsonl'), '', 'utf8');
  await appendMemoryRecords(root, [{
    schema_version: 'project-memory.event.v1',
    id: 'mem_c4_boot_1',
    type: 'decision',
    scope: 'project',
    subject: 'C4 boot test',
    statement: 'Keep non-empty stores non-empty.',
    status: 'accepted',
    valid_from: '2026-12-13T00:00:00Z',
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: 'README.md', quote: 'memory', observed_at: '2026-12-13T00:00:00Z' }],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: '2026-12-13T00:00:00Z' },
    tags: [],
    created_by: 'human',
    created_at: '2026-12-13T00:00:00Z',
  }]);
  const nonEmptyInputs = await loadBootCardInputs(root, { includeCoverage: false });
  assert.equal(nonEmptyInputs.ok, true);
  assert.equal(nonEmptyInputs.empty, false);
});
