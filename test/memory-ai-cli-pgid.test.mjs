import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runHeadless } from '../lib/memory/ai-cli.mjs';

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('runHeadless timeout kills grandchildren via the process group', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mnema-pgid-'));
  const pidFile = join(dir, 'grandchild.pid');
  let grandchild = null;
  try {
    const script = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const g = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));
      setInterval(() => {}, 1000);`;
    await assert.rejects(
      runHeadless(process.execPath, ['-e', script], { input: '', cwd: dir, env: process.env, timeoutMs: 1000, label: 'pgid-test' }),
      /timed out/,
    );
    assert.ok(existsSync(pidFile), 'grandchild pid file written before timeout');
    grandchild = Number(readFileSync(pidFile, 'utf8'));
    for (let i = 0; i < 20 && alive(grandchild); i += 1) await sleep(100);
    assert.equal(alive(grandchild), false, 'grandchild must be gone after timeout');
  } finally {
    if (grandchild && alive(grandchild)) process.kill(grandchild, 'SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
});
