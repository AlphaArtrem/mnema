// Remembers that an AI provider is unavailable, so a provider that is out of
// quota or logged out is asked once and then left alone instead of being called
// again by every candidate, chunk, and run (Phase 34.3).
//
// A pilot showed the cost of not remembering: a Codex plan hit its usage limit,
// and four later `import docs` runs each made 60 failing calls, recorded
// nothing, and used up the next window's quota; one `review auto` round waited
// 48 minutes on 25 calls that each ran into the CLI timeout.
//
// - classifyAiFailure names why a call failed: quota, auth, timeout, failing (a
//   CLI that exits non-zero and says nothing recognisable), or other (not a
//   provider problem, e.g. a malformed answer).
// - parseResetTime reads when the provider says it is usable again.
// - `.mnema/cache/ai-health.json` keeps one entry per provider that is
//   unavailable until a time. It is a local cache: losing it costs one more
//   failing call and nothing else. An expired entry counts as available and is
//   dropped on the next write.
//
// The text a failure is classified from is provider output (an error message, a
// CLI's stderr) and untrusted: it picks a class and a reset time, and only a
// short, redacted, one-line excerpt is ever stored or shown.
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWriteFile } from './atomic-file.mjs';
import { redactSecrets } from './redaction.mjs';
import { memoryPaths } from './store.mjs';
import { withCacheLock } from './write-layer.mjs';

export const AI_HEALTH_FILENAME = 'ai-health.json';
export const AI_FAILURE_CLASSES = Object.freeze(['quota', 'auth', 'timeout', 'failing', 'other']);
// Classes that make a provider unavailable. `failing` only does so after
// FAILING_STREAK consecutive failing calls (the reviewer counts them);
// `timeout` and `other` never do.
export const UNAVAILABLE_CLASSES = Object.freeze(['quota', 'auth', 'failing']);
export const FAILING_STREAK = 2;
export const FAILING_COOLDOWN_MINUTES = 15;
export const DEFAULT_COOLDOWN_MINUTES = 60;
export const MAX_REASON_CHARS = 200;
// A reset time further out than this is more likely a misread than a real
// plan window, so the cooldown is used instead.
const MAX_RESET_DAYS = 8;
// How much stderr or stdout a classification reads.
const CLASSIFY_CHARS = 8192;

const QUOTA = /usage[ _-]?limit|rate[ _-]?limit|quota|limit reached|too many requests|credit[ _-]?balance/i;
const BILLING = /billing|payment|credit/i;
const AUTH = /not logged in|\/login|unauthori[sz]ed|invalid api key|authentication/i;
const TIMEOUT = /timed out/i;
const EXITED = /exited with status/i;

// ---------------------------------------------------------------------------
// Classification

function failureText({ error, stderr, stdout, exitCode }) {
  const failed = typeof exitCode === 'number' && exitCode !== 0;
  // stdout of a call that succeeded is the model's own words (it may well
  // discuss rate limits), so it is read only when the process itself failed.
  return [error, stderr, failed ? stdout : null]
    .filter((part) => typeof part === 'string' && part !== '')
    .map((part) => part.slice(0, CLASSIFY_CHARS))
    .join('\n');
}

// Why a provider call failed. `error` is our own description of the failure,
// `stderr` and `stdout` come from a CLI or command, `exitCode` is its exit
// status, and `status` is an HTTP status. Returns 'quota' | 'auth' | 'timeout'
// | 'failing' | 'other'.
export function classifyAiFailure({ error, stderr, stdout, exitCode, status } = {}) {
  const text = failureText({ error, stderr, stdout, exitCode });
  const quota = QUOTA.test(text);
  if (status === 429) return quota ? 'quota' : 'other';
  if (status === 403) return quota || BILLING.test(text) ? 'quota' : 'auth';
  if (quota) return 'quota';
  if (status === 401 || AUTH.test(text)) return 'auth';
  if (TIMEOUT.test(text)) return 'timeout';
  if ((typeof exitCode === 'number' && exitCode !== 0) || EXITED.test(text)) return 'failing';
  return 'other';
}

// ---------------------------------------------------------------------------
// Reset times

const UNIT_MS = Object.freeze({ d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 });
const DURATION_PART = '(\\d+)\\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\\b';
const DURATION = new RegExp(`\\bin\\s+((?:${DURATION_PART}[\\s,]*(?:and\\s+)?)+)`, 'i');
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/;
const EPOCH = /\|\s*(\d{10})(?!\d)/;
const CLOCK = /\b(?:resets?|try again|available again|retry)\s*(?:at|on|after)?\s*(\d{1,2})(?::(\d{2}))?\s*(?:([ap])\.?m\.?(?![a-z]))?/i;

function validDate(date) {
  return date instanceof Date && !Number.isNaN(date.getTime()) ? date : null;
}

function asDate(now) {
  return validDate(now instanceof Date ? now : new Date(now)) ?? new Date();
}

function durationMs(text) {
  let total = 0;
  for (const [, amount, unit] of text.matchAll(new RegExp(DURATION_PART, 'gi'))) {
    total += Number(amount) * UNIT_MS[unit[0].toLowerCase()];
  }
  return total;
}

// The next local time at hour:minute after `now`, or null when the pieces are
// not a time of day.
function nextClockTime(now, hour, minute, meridiem) {
  let h = hour;
  if (meridiem) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (meridiem.toLowerCase() === 'p' ? 12 : 0);
  } else if (h > 23) {
    return null;
  }
  if (minute > 59) return null;
  const at = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, minute, 0, 0);
  if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
  return at;
}

// When a provider says it is usable again, from the text of its error:
// an ISO timestamp, a wait ("try again in 2 days 3 hours 5 minutes", "in 2h
// 13m", "in 45 minutes"), a time of day ("resets 3pm", "try again at 6:12 PM",
// the next occurrence in local time), or a ten-digit epoch after a `|`.
// Returns a Date, or null when the text has none of these.
export function parseResetTime(text, now = new Date()) {
  if (typeof text !== 'string' || text === '') return null;
  const base = asDate(now);

  const epoch = EPOCH.exec(text);
  if (epoch) return validDate(new Date(Number(epoch[1]) * 1000));

  const iso = ISO.exec(text);
  if (iso) {
    const parsed = validDate(new Date(iso[0]));
    if (parsed) return parsed;
  }

  const wait = DURATION.exec(text);
  if (wait) {
    const ms = durationMs(wait[1]);
    if (ms > 0) return new Date(base.getTime() + ms);
  }

  const clock = CLOCK.exec(text);
  // A bare number after "retry" or "resets" is not a time of day: it needs a
  // meridiem or minutes ("resets 3pm", "at 18:30").
  if (clock && (clock[3] || clock[2] !== undefined)) return nextClockTime(base, Number(clock[1]), Number(clock[2] ?? 0), clock[3]);
  return null;
}

// ---------------------------------------------------------------------------
// The state file

function emptyHealth() {
  return { version: 1, providers: {} };
}

function isoSeconds(date) {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// `until` as stored: a UTC timestamp, rounded up to the second so a provider is
// never called a moment before its stated reset.
export function untilIso(until) {
  return isoSeconds(new Date(Math.ceil(asDate(until).getTime() / 1000) * 1000));
}

function healthPath(root) {
  return join(memoryPaths(root).cache, AI_HEALTH_FILENAME);
}

// The recorded health. A missing or corrupt file reads as healthy: it only
// remembers, and forgetting costs one more call.
export async function readAiHealth(root) {
  try {
    const parsed = JSON.parse(await readFile(healthPath(root), 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.providers && typeof parsed.providers === 'object' && !Array.isArray(parsed.providers)) {
      return { version: 1, providers: parsed.providers };
    }
    return emptyHealth();
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return emptyHealth();
    throw error;
  }
}

function untilMs(entry) {
  const value = Date.parse(entry?.until);
  return Number.isNaN(value) ? 0 : value;
}

// Whether `provider` may be called at `now` (a Date or epoch ms). An entry
// whose `until` has passed, or that is malformed, counts as available.
export function providerAvailability(health, provider, now = new Date()) {
  const entry = health?.providers?.[provider];
  const at = asDate(now).getTime();
  if (!entry || entry.state !== 'unavailable' || untilMs(entry) <= at) return { available: true, until: null, class: null, reason: null };
  return { available: false, until: entry.until, class: entry.class ?? 'other', reason: typeof entry.reason === 'string' ? entry.reason : '' };
}

// { provider, class, until }: what a run summary says about the provider that
// stopped it (the reason stays in `mnema ai status`).
export function summarizeUnavailable({ provider, class: failureClass, until }) {
  return { provider, class: failureClass, until };
}

// { ai_providers, ai_switch? } for a run summary: the providers a reviewer used
// in order, and, when an `auto` choice moved on from an exhausted one, who
// stopped and who took over ({ from, to, class, until }).
export function summarizeProviders(reviewer) {
  const switched = reviewer.switched;
  return { ai_providers: reviewer.providersUsed, ...(switched ? { ai_switch: switched } : {}) };
}

export function describeProviderSwitch({ from, to, until }) {
  return `AI: ${from} unavailable until ${until}; continued on ${to}`;
}

// An error body or message that says the account is out of quota or credit,
// not just momentarily rate limited. Retrying such a call only costs more.
const EXHAUSTED = /quota|usage[ _-]?limit|limit reached|credit[ _-]?balance|billing/i;

export function isExhaustedText(text) {
  return typeof text === 'string' && EXHAUSTED.test(text);
}

// Why a provider is unavailable, in one short redacted line: the line of the
// provider's own output that names the cause (quota and auth only; any other
// class reports our own description), else `error`.
export function failureReason(failureClass, { error, stderr }) {
  const pattern = failureClass === 'quota' ? QUOTA : failureClass === 'auth' ? AUTH : null;
  const line = pattern && typeof stderr === 'string'
    ? stderr.split('\n').map((item) => item.trim()).find((item) => item !== '' && pattern.test(item))
    : null;
  return shortReason(line ?? error);
}

// One short line of provider text for the state file and for display: secrets
// redacted, whitespace collapsed, at most MAX_REASON_CHARS characters.
export function shortReason(text) {
  const line = redactSecrets(text).replace(/\s+/g, ' ').trim() || 'no detail';
  return line.length > MAX_REASON_CHARS ? `${line.slice(0, MAX_REASON_CHARS - 3)}...` : line;
}

function liveProviders(health, nowMs) {
  return Object.fromEntries(Object.entries(health.providers).filter(([, entry]) => entry?.state === 'unavailable' && untilMs(entry) > nowMs));
}

// Read-modify-write under the cache lock. A busy lock returns null: the entry
// is only a cache, and the reviewer keeps its own copy for the rest of the run.
async function updateHealth(root, change) {
  await mkdir(memoryPaths(root).cache, { recursive: true });
  return withCacheLock(root, 'ai-health', async () => {
    const current = await readAiHealth(root);
    const next = change(current);
    if (next === null) return current;
    await atomicWriteFile(healthPath(root), `${JSON.stringify(next, null, 2)}\n`, { fsync: false });
    return next;
  }, { onBusy: () => null });
}

// The date a provider becomes usable again: the reset time its message names
// when that is in the future and plausible, else `now` plus the cooldown.
export function resolveUntil(text, now, cooldownMinutes) {
  const at = asDate(now);
  const parsed = parseResetTime(text, at);
  if (parsed && parsed.getTime() > at.getTime() && parsed.getTime() <= at.getTime() + MAX_RESET_DAYS * 86_400_000) return parsed;
  return new Date(at.getTime() + cooldownMinutes * 60_000);
}

// Records that `provider` is unavailable until `until`. Returns the entry, or
// null when the cache was busy. Expired entries of other providers are dropped.
export async function recordAiUnavailable(root, provider, { class: failureClass, reason, until, now = new Date(), failures = 1 }) {
  const at = asDate(now);
  const nowMs = at.getTime();
  let written = null;
  const result = await updateHealth(root, (current) => {
    const providers = liveProviders(current, nowMs);
    const previous = current.providers[provider];
    written = {
      state: 'unavailable',
      class: failureClass,
      reason: shortReason(reason),
      since: isoSeconds(at),
      until: untilIso(until),
      failures: (Number.isInteger(previous?.failures) ? previous.failures : 0) + failures,
    };
    return { version: 1, providers: { ...providers, [provider]: written } };
  });
  return result === null ? null : written;
}

// A successful call: forgets the provider's entry (and any expired ones).
// Writes nothing when there is no entry to forget.
export async function clearAiProvider(root, provider, { now = new Date() } = {}) {
  if (!Object.hasOwn((await readAiHealth(root)).providers, provider)) return;
  await updateHealth(root, (current) => {
    if (!Object.hasOwn(current.providers, provider)) return null;
    const { [provider]: _cleared, ...rest } = current.providers;
    return { version: 1, providers: liveProviders({ providers: rest }, asDate(now).getTime()) };
  });
}

// `mnema ai reset`: forgets the unavailable note of `provider`, or of every
// provider when it is null, under the cache lock. Returns the entries it
// cleared as [{ provider, class, until }]; empty when there was nothing to
// clear. Returns null when the cache lock stayed busy.
export async function resetAiHealth(root, provider = null) {
  let cleared = [];
  const result = await updateHealth(root, (current) => {
    const names = Object.keys(current.providers).filter((name) => provider === null || name === provider);
    cleared = names.map((name) => ({ provider: name, class: current.providers[name]?.class ?? 'other', until: current.providers[name]?.until ?? null }));
    if (names.length === 0) return null;
    return { version: 1, providers: Object.fromEntries(Object.entries(current.providers).filter(([name]) => !names.includes(name))) };
  });
  return result === null ? null : cleared;
}

export function describeReset(cleared) {
  if (cleared.length === 0) return 'nothing to clear';
  return cleared.map((item) => `cleared ${item.provider} (${item.class}, until ${item.until})`).join('; ');
}

// ---------------------------------------------------------------------------
// Failover helpers for callers that switch between several providers (M5).
// They are pure: the caller keeps its own state file in the same
// { version, providers } shape and reads it with providerAvailability.

export const BACKOFF_BASE_MINUTES = 1;
export const BACKOFF_MAX_MINUTES = 60;
// An entry whose `until` passed less than this long ago still counts toward the
// streak, so a provider that fails again right after its cooldown waits longer.
export const STREAK_WINDOW_MINUTES = 360;

// The cooldown for the `streak`-th failure in a row: baseMinutes, doubling per
// failure, capped at maxMinutes. A streak below 1 or not an integer counts as 1.
export function backoffCooldownMinutes(streak, { baseMinutes = BACKOFF_BASE_MINUTES, maxMinutes = BACKOFF_MAX_MINUTES } = {}) {
  const n = Number.isInteger(streak) && streak > 1 ? streak : 1;
  // Bad options fall back to the defaults: a zero, negative or NaN cooldown
  // would mean the provider is never cooled down at all.
  const base = positiveFinite(baseMinutes, BACKOFF_BASE_MINUTES);
  const max = Math.max(base, positiveFinite(maxMinutes, BACKOFF_MAX_MINUTES));
  // 2 ** 30 minutes already exceeds any sane cap; stop doubling there.
  return Math.min(max, base * 2 ** Math.min(n - 1, 30));
}

function positiveFinite(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

// How many failures in a row `entry` (one provider entry of a health file)
// carries into the next failure at `now`: its `failures` while its `until` is
// in the future or passed within windowMinutes, else 0.
export function failureStreak(entry, now = new Date(), { windowMinutes = STREAK_WINDOW_MINUTES } = {}) {
  if (!entry || !Number.isInteger(entry.failures) || entry.failures < 1) return 0;
  const until = untilMs(entry);
  if (until === 0) return 0;
  const window = typeof windowMinutes === 'number' && Number.isFinite(windowMinutes) && windowMinutes >= 0 ? windowMinutes : STREAK_WINDOW_MINUTES;
  return until + window * 60_000 > asDate(now).getTime() ? entry.failures : 0;
}

// Word-bounded, and not after "no" ("no rate limit issues"): provider text is
// untrusted and a false positive moves work off a healthy provider.
const RATE_LIMIT = /(?<!\bno\s)\b(?:too many requests|rate[ _-]?limit(?:ed|_error|_exceeded)?|429)\b/i;

// A rate limit, whether or not the account is exhausted: HTTP 429, or a
// provider message that says so. classifyAiFailure calls a bare 429 'other'
// (the account itself may be fine), but a caller with another provider to try
// should still move on and back off.
export function isRateLimited({ status, error, stderr } = {}) {
  if (Number(status) === 429) return true;
  return [error, stderr].some((part) => typeof part === 'string' && RATE_LIMIT.test(part.slice(0, CLASSIFY_CHARS)));
}

// A base URL reduced to what telemetry may keep: the lowercase host, plus the
// port when one is given. Credentials, path, query and fragment are dropped.
// Returns null for anything that is not an http(s) URL.
export function baseUrlId(url) {
  if (typeof url !== 'string' || url.trim() === '') return null;
  let parsed;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  // A trailing dot names the same host (`localhost.`); drop it so one relay
  // has one id. URL already drops a scheme's default port.
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) return null;
  return parsed.port ? `${host}:${parsed.port}` : host;
}
