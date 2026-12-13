// Path helpers for code that must build or compare paths for a platform other
// than the one running (tests inject `platform`; config files belong to the
// user's OS). A path written in the platform's own style uses that platform's
// path module; any other path (a host temp folder, say) uses the host's.
import { join as hostJoin, posix, resolve as hostResolve, sep as hostSep, win32 } from 'node:path';

export const pathFor = (platform) => (platform === 'win32' ? win32 : posix);

// True when `path` is absolute in `platform`'s own style.
function isNativeAbsolute(platform, path) {
  return platform === 'win32' ? /^(?:[a-zA-Z]:[\\/]|[\\/]{2})/.test(path) : path.startsWith('/');
}

export function resolveFor(platform, path) {
  return isNativeAbsolute(platform, path) ? pathFor(platform).resolve(path) : hostResolve(path);
}

// Joins with the module that matches `base`'s style.
export function joinFor(platform, base, ...parts) {
  return isNativeAbsolute(platform, base) ? pathFor(platform).join(base, ...parts) : hostJoin(base, ...parts);
}

// A comparison key: resolved, no trailing separator, and case-folded on
// Windows, where paths are case-insensitive.
export function normalizePath(path, platform = process.platform) {
  const resolved = resolveFor(platform, path);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function samePath(a, b, platform = process.platform) {
  return normalizePath(a, platform) === normalizePath(b, platform);
}

// True when `child` is `parent` or inside it.
export function isInside(parent, child, platform = process.platform) {
  const p = normalizePath(parent, platform);
  const c = normalizePath(child, platform);
  const sep = isNativeAbsolute(platform, parent) ? pathFor(platform).sep : hostSep;
  return c === p || c.startsWith(p.endsWith(sep) ? p : `${p}${sep}`);
}
