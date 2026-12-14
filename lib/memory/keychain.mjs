// macOS login Keychain access for API keys, through the `security` tool.
//
// Items use service `mnema` and the environment variable name as the
// account, so `security find-generic-password -s mnema -a <ENV_NAME> -w`
// reads one back. Scheduled launchd jobs do not inherit the shell
// environment, so a key stored here still reaches the nightly upkeep.
//
// A key never appears in argv: reads print it on the tool's stdout, and
// writes go through `security -i`, which reads its command from stdin. Values
// are held in memory only (a per-process cache) and never logged or written.
import { execFile, spawn } from 'node:child_process';
import { access, constants } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { discoveryEnabled, isValidEnvName } from './ai-config.mjs';
import { resolveBrand, resolveBrandForEnv } from './layout.mjs';

const MODULE_BRAND = resolveBrand(process.env);
export const KEYCHAIN_SERVICE = MODULE_BRAND.keychainService;
const DEFAULT_SECURITY_BIN = '/usr/bin/security';
const READ_TIMEOUT_MS = 5000;
const MAX_KEY_CHARS = 4096;
// Characters `security -i` would need escaped inside a quoted word, plus
// whitespace and controls. API keys never contain them.
const UNSAFE_KEY_CHARS = /["'\\\s\0-\x1f\x7f]/;

let readCache = new Map();

export function clearKeychainCache() {
  readCache = new Map();
}

async function isExecutable(path) {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// `security` on PATH first (tests put a fake there), then /usr/bin/security.
export async function resolveSecurityBin(context) {
  if (context.securityBin) return context.securityBin;
  for (const dir of String(context.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const candidate = join(dir, 'security');
    if (await isExecutable(candidate)) return candidate;
  }
  return DEFAULT_SECURITY_BIN;
}

function runSecurity(bin, args, { home, input = null, timeoutMs = READ_TIMEOUT_MS } = {}) {
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = execFile(bin, args, { timeout: timeoutMs, maxBuffer: 64 * 1024, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: home ?? '' } }, (error, stdout) => {
        resolvePromise({ code: error ? (typeof error.code === 'number' ? error.code : -1) : 0, stdout: String(stdout ?? '') });
      });
    } catch {
      resolvePromise({ code: -1, stdout: '' });
      return;
    }
    child.stdin?.on('error', () => {});
    if (input !== null) child.stdin?.end(input);
    else child.stdin?.end();
  });
}

// Reads a key from the login Keychain. Returns the value or null (not macOS,
// discovery off, no item, or any failure). Never throws.
export async function readKeychainSecret(name, context) {
  if (context.platform !== 'darwin' || !discoveryEnabled(context.env) || !isValidEnvName(name)) return null;
  const service = resolveBrandForEnv(context?.env, MODULE_BRAND).keychainService;
  const bin = await resolveSecurityBin(context);
  const cacheKey = `${bin}\n${service}\n${name}`;
  if (!readCache.has(cacheKey)) {
    readCache.set(cacheKey, runSecurity(bin, ['find-generic-password', '-s', service, '-a', name, '-w'], { home: context.home }).then(({ code, stdout }) => {
      const value = stdout.replace(/\r?\n$/, '');
      return code === 0 && value.trim() !== '' && value.length <= MAX_KEY_CHARS ? value.trim() : null;
    }));
  }
  return readCache.get(cacheKey);
}

// A reader bound to one context, for resolveEndpointKey.
export function keychainReader(context) {
  return (name) => readKeychainSecret(name, context);
}

// Checks a key read from stdin before it is stored.
export function checkKeyValue(value) {
  const text = String(value ?? '').replace(/\r?\n$/, '');
  if (text.trim() === '') return { ok: false, error: 'no key was given on stdin' };
  if (text.length > MAX_KEY_CHARS) return { ok: false, error: `the key is longer than ${MAX_KEY_CHARS} characters` };
  if (UNSAFE_KEY_CHARS.test(text)) return { ok: false, error: 'the key contains whitespace, quotes, backslashes, or control characters' };
  return { ok: true, value: text };
}

// Stores `value` as the Keychain item for `name` (replacing an existing one)
// through `security -i`, so the key is on stdin and never in any argv. The
// write is confirmed by reading the item back (the interactive mode's exit
// status does not reflect a failed command).
export async function writeKeychainSecret(name, value, context) {
  const brand = resolveBrandForEnv(context?.env, MODULE_BRAND);
  const service = brand.keychainService;
  if (context.platform !== 'darwin') {
    return { ok: false, error: `the Keychain is only available on macOS; set ${name} in the environment of the shell or scheduler instead` };
  }
  if (!isValidEnvName(name)) return { ok: false, error: `the name must be an environment variable name like ${brand.aiKeyEnv}` };
  const checked = checkKeyValue(value);
  if (!checked.ok) return checked;
  const bin = await resolveSecurityBin(context);
  const command = `add-generic-password -U -s ${service} -a ${name} -l "${service} ${name}" -w "${checked.value}"\n`;
  const result = await new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(bin, ['-i'], { stdio: ['pipe', 'ignore', 'ignore'], env: { PATH: '/usr/bin:/bin', HOME: context.home } });
    } catch {
      resolvePromise({ code: -1 });
      return;
    }
    const timer = setTimeout(() => child.kill('SIGTERM'), 15000);
    child.on('error', () => {
      clearTimeout(timer);
      resolvePromise({ code: -1 });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolvePromise({ code });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(command);
  });
  if (result.code !== 0) return { ok: false, error: `security exited with status ${result.code}` };
  readCache.delete(`${bin}\n${service}\n${name}`);
  const stored = await runSecurity(bin, ['find-generic-password', '-s', service, '-a', name, '-w'], { home: context.home });
  if (stored.code !== 0 || stored.stdout.replace(/\r?\n$/, '').trim() !== checked.value) {
    return { ok: false, error: 'the Keychain item could not be read back after writing' };
  }
  return { ok: true, name, service };
}
