import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const testDir = fileURLToPath(new URL('.', import.meta.url));
const quickMode = process.argv.includes('--quick');

const QUICK_TESTS = [
  'mnema-setup.test.mjs',
  'memory-cursor-hooks.test.mjs',
  'memory-copilot-hooks.test.mjs',
  'memory-opencode-hooks.test.mjs',
  'codex-project-parity.test.mjs',
  'codex-user-hooks.test.mjs',
  'memory-antigravity-hooks.test.mjs',
  'memory-cli-friction.test.mjs',
  'setup-detect.test.mjs',
  'mcp-install.test.mjs',
  'setup-wizard.test.mjs',
  'memory-ai-agy-local.test.mjs',
  'claude-auto-import.test.mjs',
  'memory-c4-policy-boot.test.mjs',
  'memory-c4-integration.test.mjs',
].map((name) => join(testDir, name));

const testsToRun = quickMode
  ? QUICK_TESTS
  : readdirSync(testDir)
      .filter((name) => name.endsWith('.test.mjs'))
      .sort()
      .map((name) => join(testDir, name));

if (testsToRun.length > 0) {
  const tempHome = process.env.MNEMA_HOME ? null : mkdtempSync(join(tmpdir(), 'mnema-test-home-'));
  try {
    execFileSync(process.execPath, ['--test', ...testsToRun], {
      stdio: 'inherit',
      env: tempHome ? { ...process.env, MNEMA_HOME: tempHome } : { ...process.env },
    });
  } finally {
    if (tempHome) rmSync(tempHome, { recursive: true, force: true });
  }
}
