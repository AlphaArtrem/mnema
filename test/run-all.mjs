import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const testDir = fileURLToPath(new URL('.', import.meta.url));
const quickMode = process.argv.includes('--quick');

const QUICK_TESTS = [
  'mnema-setup.test.mjs',
  'memory-cursor-hooks.test.mjs',
  'codex-project-parity.test.mjs',
  'codex-user-hooks.test.mjs',
  'memory-antigravity-hooks.test.mjs',
  'memory-cli-friction.test.mjs',
  'setup-detect.test.mjs',
  'mcp-install.test.mjs',
  'setup-wizard.test.mjs',
  'memory-ai-agy-local.test.mjs',
  'claude-auto-import.test.mjs',
].map((name) => join(testDir, name));

const testsToRun = quickMode
  ? QUICK_TESTS
  : readdirSync(testDir)
      .filter((name) => name.endsWith('.test.mjs'))
      .sort()
      .map((name) => join(testDir, name));

if (testsToRun.length > 0) {
  execFileSync(process.execPath, ['--test', ...testsToRun], {
    stdio: 'inherit',
    env: { ...process.env },
  });
}
