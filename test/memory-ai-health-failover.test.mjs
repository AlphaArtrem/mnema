// M5: pure failover helpers in ai-health.mjs used by callers that switch
// between several providers (AW's worker registry): exponential cooldown, the
// failure streak an entry carries, rate-limit detection, and base_url_id.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BACKOFF_MAX_MINUTES,
  STREAK_WINDOW_MINUTES,
  backoffCooldownMinutes,
  baseUrlId,
  failureStreak,
  isRateLimited,
} from '../lib/memory/ai-health.mjs';

const NOW = new Date('2026-12-16T12:00:00Z');

test('backoffCooldownMinutes doubles per failure and stops at the cap', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map((n) => backoffCooldownMinutes(n)), [1, 2, 4, 8, 16, 32, 60, 60]);
  assert.equal(backoffCooldownMinutes(1000), BACKOFF_MAX_MINUTES);
  assert.equal(backoffCooldownMinutes(3, { baseMinutes: 5, maxMinutes: 15 }), 15);
  for (const bad of [0, -1, 1.5, NaN, undefined, '3']) assert.equal(backoffCooldownMinutes(bad), 1, String(bad));
});

test('failureStreak keeps the count while cooling down and for a window after', () => {
  const entry = (untilOffsetMinutes, failures = 3) => ({ state: 'unavailable', until: new Date(NOW.getTime() + untilOffsetMinutes * 60_000).toISOString(), failures });
  assert.equal(failureStreak(entry(10), NOW), 3, 'still cooling down');
  assert.equal(failureStreak(entry(-(STREAK_WINDOW_MINUTES - 1)), NOW), 3, 'expired inside the window');
  assert.equal(failureStreak(entry(-(STREAK_WINDOW_MINUTES + 1)), NOW), 0, 'expired outside the window');
  assert.equal(failureStreak(entry(-30), NOW, { windowMinutes: 10 }), 0);
  assert.equal(failureStreak(null, NOW), 0);
  assert.equal(failureStreak({ until: 'garbage', failures: 2 }, NOW), 0);
  assert.equal(failureStreak({ until: NOW.toISOString(), failures: 0 }, NOW), 0);
});

test('isRateLimited sees a bare 429 and rate-limit messages, not other failures', () => {
  assert.equal(isRateLimited({ status: 429 }), true);
  assert.equal(isRateLimited({ stderr: 'Error: 429 Too Many Requests' }), true);
  assert.equal(isRateLimited({ error: 'rate_limit_error: slow down' }), true);
  assert.equal(isRateLimited({ status: 500, stderr: 'internal error' }), false);
  assert.equal(isRateLimited({ stderr: 'not logged in' }), false);
  assert.equal(isRateLimited(), false);
});

test('baseUrlId keeps only host and port, never credentials or paths', () => {
  assert.equal(baseUrlId('https://api.Z.ai/api/anthropic'), 'api.z.ai');
  assert.equal(baseUrlId('http://127.0.0.1:1234/v1'), '127.0.0.1:1234');
  assert.equal(baseUrlId('https://user:sk-secret@gw.example.com:8443/v1?key=abc#x'), 'gw.example.com:8443');
  assert.equal(baseUrlId('http://[::1]:8080/v1'), '[::1]:8080');
  for (const bad of ['', '   ', 'not a url', 'file:///etc/passwd', 'ftp://host', null, 42]) assert.equal(baseUrlId(bad), null, String(bad));
});
