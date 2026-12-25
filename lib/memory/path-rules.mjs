// Path rules: domain rules a harness-agnostic file (MNEMA_PATH_RULES) maps to
// path globs, shown to the agent once per session when it reads or edits a
// matching file. The file is generated elsewhere, so it is untrusted input:
// everything is validated and capped, and any problem turns the feature off
// for that call. Nothing here decides allow or deny.
import { readFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { worktreeRelativePath } from './memory-root.mjs';
import { productGlobMatches } from './doc-surfaces.mjs';
import { toolPaths } from './docs-access.mjs';

export const PATH_RULES_LIMITS = Object.freeze({ domains: 20, textChars: 1000, fileBytes: 256 * 1024, titleChars: 80 });
const DOMAIN_NAME = /^[a-z][a-z-]*$/;

// Returns { domains: [{ name, title, globs, text }], debug } and never throws.
export async function loadPathRules(env = process.env) {
  const file = env?.MNEMA_PATH_RULES;
  if (typeof file !== 'string' || file === '') return { domains: [], debug: null };
  if (!isAbsolute(file)) return { domains: [], debug: 'path rules off: MNEMA_PATH_RULES is not an absolute path' };
  let parsed;
  try {
    const raw = await readFile(file, 'utf8');
    if (raw.length > PATH_RULES_LIMITS.fileBytes) return { domains: [], debug: 'path rules off: rules file too large' };
    parsed = JSON.parse(raw);
  } catch (error) {
    return { domains: [], debug: `path rules off: ${error.code ?? 'invalid JSON'}` };
  }
  if (parsed?.version !== 1 || !parsed.domains || typeof parsed.domains !== 'object' || Array.isArray(parsed.domains)) {
    return { domains: [], debug: 'path rules off: unsupported format' };
  }
  const domains = [];
  for (const [name, entry] of Object.entries(parsed.domains)) {
    if (domains.length >= PATH_RULES_LIMITS.domains) break;
    if (!DOMAIN_NAME.test(name) || !entry || typeof entry !== 'object') continue;
    const { globs, text, title } = entry;
    if (typeof text !== 'string' || text.trim() === '') continue;
    if (!Array.isArray(globs) || globs.length === 0 || !globs.every((glob) => typeof glob === 'string' && glob.trim() !== '')) continue;
    domains.push({
      name,
      title: typeof title === 'string' && title.trim() !== '' ? title.trim().slice(0, PATH_RULES_LIMITS.titleChars) : name,
      globs: globs.map((glob) => glob.trim()),
      text: text.slice(0, PATH_RULES_LIMITS.textChars),
    });
  }
  return { domains, debug: null };
}

// Project-relative, forward-slash file paths a tool call reads or edits.
// Directory and glob targets and paths outside the project are skipped; a file in
// another linked worktree of it counts by its path there (`root` is the memory root).
export async function targetRelativePaths(input, pathRoot, { root = null, untrusted = false } = {}) {
  if (!pathRoot) return [];
  const found = new Set();
  for (const raw of toolPaths(input)) {
    if (typeof raw !== 'string' || raw === '' || /[*?[{]/.test(raw)) continue;
    const inWorktree = root ? await worktreeRelativePath(raw, root, { untrusted }) : null;
    if (inWorktree) {
      found.add(inWorktree);
      continue;
    }
    const inside = relative(pathRoot, resolve(pathRoot, raw)).replace(/\\/g, '/');
    if (inside === '' || inside === '..' || inside.startsWith('../') || isAbsolute(inside)) continue;
    found.add(inside);
  }
  return [...found];
}

// Domains (not in `shown`) whose globs match any of the paths.
export function matchPathRules(domains, paths, shown = []) {
  const seen = new Set(shown);
  return domains.filter((domain) => !seen.has(domain.name) && paths.some((path) => domain.globs.some((glob) => productGlobMatches(glob, path))));
}

export function renderPathRules(matched) {
  return matched.map((domain) => `Rules for ${domain.title} files (shown once per session):\n${domain.text}`).join('\n\n');
}
