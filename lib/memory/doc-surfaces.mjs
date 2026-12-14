// Built doc-surface detector: finds product/API/generated documentation
// toolchains in a repository so docs-access hooks exempt product docs while
// continuing to guard internal human_docs (design docs, runbooks, handoffs).
//
// Fast, deterministic, zero subprocesses: bounded directory walk up to `depth`.
import { lstat, open, readdir } from 'node:fs/promises';
import { basename, join, posix } from 'node:path';
import { normalizePath } from './guard.mjs';

const SKIP_DIRS = new Set([
  '.git',
  '.mnema',
  '.aw',
  'node_modules',
  'dist',
  'build',
  '.next',
  'target',
  'coverage',
]);

const MAX_CONFIG_BYTES = 64 * 1024;

function joinPrefix(dir, sub) {
  if (!dir) return sub;
  if (!sub) return dir;
  return `${dir}/${sub}`;
}

// Resolves a config-relative subdirectory (`srcDir`, `docs_dir`, `out`, etc.)
// into a safe project-relative posix path, or null if invalid / escaping root.
function resolveRelativeDir(baseDir, rawValue) {
  if (typeof rawValue !== 'string') return null;
  const cleaned = rawValue.trim().replace(/^['"]|['"]$/g, '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (cleaned === '' || cleaned.startsWith('/')) return null;
  const combined = baseDir ? `${baseDir}/${cleaned}` : cleaned;
  const normalized = posix.normalize(combined).replace(/\/+$/, '');
  if (normalized === '' || normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    return null;
  }
  return normalized;
}

async function readHead(path) {
  let handle;
  try {
    handle = await open(path, 'r');
    const buf = Buffer.alloc(MAX_CONFIG_BYTES);
    const { bytesRead } = await handle.read(buf, 0, MAX_CONFIG_BYTES, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EISDIR', 'EACCES'].includes(error.code)) return null;
    throw error;
  } finally {
    await handle?.close();
  }
}

async function isDir(path) {
  try {
    const info = await lstat(path);
    return !info.isSymbolicLink() && info.isDirectory();
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) return false;
    throw error;
  }
}

async function safeReaddir(path) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) return [];
    throw error;
  }
}

function sortEntries(entries) {
  return [...entries].sort((left, right) => (left.name < right.name ? -1 : Number(left.name > right.name)));
}

function parseVitepressSrcDir(text, dir) {
  const match = /\bsrcDir\s*:\s*['"`]([^'"`\r\n]+)['"`]|"srcDir"\s*:\s*"([^"\r\n]+)"/.exec(text);
  const raw = match?.[1] ?? match?.[2];
  return raw ? resolveRelativeDir(dir, raw) : null;
}

function parseMkdocsDocsDir(text, dir) {
  const match = /^\s*docs_dir\s*:\s*['"]?([^'"#\r\n]+?)['"]?\s*(?:#.*)?$/m.exec(text);
  return match ? resolveRelativeDir(dir, match[1]) : null;
}

function parseMdbookSrc(text, dir) {
  const match = /^\s*src\s*=\s*['"]([^'"\r\n]+)['"]/m.exec(text);
  return match ? resolveRelativeDir(dir, match[1]) : null;
}

function parseTypedocOut(text, dir) {
  try {
    const parsed = JSON.parse(text);
    return typeof parsed?.out === 'string' ? resolveRelativeDir(dir, parsed.out) : null;
  } catch {
    return null;
  }
}

function parseDoxygenOutputDir(text, dir) {
  const match = /^\s*OUTPUT_DIRECTORY\s*=\s*['"]?([^'"#\r\n]*?)['"]?\s*(?:#.*)?$/m.exec(text);
  if (!match || !match[1].trim()) return null;
  return resolveRelativeDir(dir, match[1]);
}

function isDocsSubdir(dir) {
  return dir === 'docs' || dir.startsWith('docs/') || basename(dir) === 'docs';
}

function isMintlifyDocsJson(text) {
  if (!text) return false;
  if (/\bmintlify\b/i.test(text)) return true;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (typeof parsed.$schema === 'string' && /mintlify/i.test(parsed.$schema)) return true;
      if (Object.hasOwn(parsed, 'navigation') && (Object.hasOwn(parsed, 'theme') || Object.hasOwn(parsed, 'name') || Object.hasOwn(parsed, 'colors'))) {
        return true;
      }
    }
  } catch {
    // Ignore non-JSON docs.json
  }
  return false;
}

function addSurface(surfaces, seenGlobs, { kind, dir, config, globs }) {
  const cleanGlobs = [...new Set(globs.filter(Boolean))];
  surfaces.push({ kind, root: dir || '.', config, globs: cleanGlobs });
  for (const glob of cleanGlobs) seenGlobs.add(glob);
}

async function inspectDirectory(absDir, relDir, entries, surfaces, seenGlobs, skipFernDocsYml) {
  const fileNames = [];
  const dirNames = new Set();

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) dirNames.add(entry.name);
    else if (entry.isFile()) fileNames.push(entry.name);
  }

  for (const name of fileNames) {
    const absFile = join(absDir, name);
    const relFile = joinPrefix(relDir, name);

    if (/^docusaurus\.config\.(?:js|mjs|cjs|ts|mts|cts)$/.test(name)) {
      addSurface(surfaces, seenGlobs, {
        kind: 'docusaurus',
        dir: relDir,
        config: relFile,
        globs: [joinPrefix(relDir, 'docs/**'), joinPrefix(relDir, 'versioned_docs/**')],
      });
      continue;
    }

    if (/^astro\.config\.(?:js|mjs|cjs|ts|mts)$/.test(name)) {
      const text = await readHead(absFile);
      if (text && /@astrojs\/starlight/.test(text)) {
        addSurface(surfaces, seenGlobs, {
          kind: 'starlight',
          dir: relDir,
          config: relFile,
          globs: [joinPrefix(relDir, 'src/content/docs/**')],
        });
      }
      continue;
    }

    if (/^source\.config\.(?:ts|mjs|js)$/.test(name)) {
      addSurface(surfaces, seenGlobs, {
        kind: 'fumadocs',
        dir: relDir,
        config: relFile,
        globs: [joinPrefix(relDir, 'content/docs/**')],
      });
      continue;
    }

    if (/^next\.config\.(?:js|mjs|cjs|ts|mts)$/.test(name)) {
      const text = await readHead(absFile);
      if (!text) continue;
      if (/\bfumadocs\b/i.test(text)) {
        addSurface(surfaces, seenGlobs, {
          kind: 'fumadocs',
          dir: relDir,
          config: relFile,
          globs: [joinPrefix(relDir, 'content/docs/**')],
        });
      }
      if (/\bnextra\b/i.test(text)) {
        addSurface(surfaces, seenGlobs, {
          kind: 'nextra',
          dir: relDir,
          config: relFile,
          globs: [joinPrefix(relDir, 'pages/**'), joinPrefix(relDir, 'content/**'), joinPrefix(relDir, 'docs/**')],
        });
      }
      continue;
    }

    if (name === 'mkdocs.yml') {
      const text = await readHead(absFile);
      const docsDir = text ? parseMkdocsDocsDir(text, relDir) : null;
      addSurface(surfaces, seenGlobs, {
        kind: 'mkdocs',
        dir: relDir,
        config: relFile,
        globs: [docsDir ? `${docsDir}/**` : joinPrefix(relDir, 'docs/**')],
      });
      continue;
    }

    if (name === 'conf.py') {
      const text = await readHead(absFile);
      if (text && /\b(?:sphinx|breathe)\b/i.test(text)) {
        addSurface(surfaces, seenGlobs, {
          kind: 'sphinx',
          dir: relDir,
          config: relFile,
          globs: relDir ? [`${relDir}/**`] : ['source/**', 'docs/**'],
        });
      }
      continue;
    }

    if (name === 'book.toml') {
      const text = await readHead(absFile);
      const srcDir = text ? parseMdbookSrc(text, relDir) : null;
      addSurface(surfaces, seenGlobs, {
        kind: 'mdbook',
        dir: relDir,
        config: relFile,
        globs: [srcDir ? `${srcDir}/**` : joinPrefix(relDir, 'src/**')],
      });
      continue;
    }

    if (name === 'antora.yml' || name === 'antora-playbook.yml') {
      addSurface(surfaces, seenGlobs, {
        kind: 'antora',
        dir: relDir,
        config: relFile,
        globs: [joinPrefix(relDir, 'modules/*/pages/**'), joinPrefix(relDir, 'modules/**')],
      });
      continue;
    }

    if (name === 'docfx.json') {
      addSurface(surfaces, seenGlobs, {
        kind: 'docfx',
        dir: relDir,
        config: relFile,
        globs: relDir ? [`${relDir}/**`] : ['articles/**', 'api/**', 'docs/**'],
      });
      continue;
    }

    if (/\.shfbproj$/i.test(name)) {
      addSurface(surfaces, seenGlobs, {
        kind: 'sandcastle',
        dir: relDir,
        config: relFile,
        globs: relDir ? [`${relDir}/**`] : ['Content/**', 'docs/**'],
      });
      continue;
    }

    if (name === 'mint.json') {
      addSurface(surfaces, seenGlobs, {
        kind: 'mintlify',
        dir: relDir,
        config: relFile,
        globs: relDir ? [`${relDir}/**`] : ['docs/**'],
      });
      continue;
    }

    if (name === 'docs.json') {
      const text = await readHead(absFile);
      if (isMintlifyDocsJson(text)) {
        addSurface(surfaces, seenGlobs, {
          kind: 'mintlify',
          dir: relDir,
          config: relFile,
          globs: relDir ? [`${relDir}/**`] : ['docs/**'],
        });
      }
      continue;
    }

    if (name === 'fern.config.json') {
      addSurface(surfaces, seenGlobs, {
        kind: 'fern',
        dir: relDir,
        config: relFile,
        globs: relDir ? [`${relDir}/**`] : ['docs/**', 'fern/**'],
      });
      continue;
    }

    if (name === 'docs.yml' && !skipFernDocsYml) {
      const hasSiblingFernConfig = fileNames.includes('fern.config.json');
      const text = hasSiblingFernConfig ? null : await readHead(absFile);
      if (hasSiblingFernConfig || (text && /\b(?:instances|products|navigation)\s*:/.test(text))) {
        addSurface(surfaces, seenGlobs, {
          kind: 'fern',
          dir: relDir,
          config: relFile,
          globs: relDir ? [`${relDir}/**`] : ['docs/**', 'fern/**'],
        });
      }
      continue;
    }

    if (name === 'typedoc.json') {
      const text = await readHead(absFile);
      const outDir = text ? parseTypedocOut(text, relDir) : null;
      addSurface(surfaces, seenGlobs, {
        kind: 'typedoc',
        dir: relDir,
        config: relFile,
        globs: [outDir ? `${outDir}/**` : joinPrefix(relDir, 'docs/**')],
      });
      continue;
    }

    if (name === 'Doxyfile') {
      const text = await readHead(absFile);
      const outDir = text ? parseDoxygenOutputDir(text, relDir) : null;
      const globs = outDir
        ? [`${outDir}/**`]
        : (isDocsSubdir(relDir) ? [`${relDir}/**`] : []);
      if (globs.length > 0) {
        addSurface(surfaces, seenGlobs, {
          kind: 'doxygen',
          dir: relDir,
          config: relFile,
          globs,
        });
      }
      continue;
    }

    if (/^(?:openapi|swagger)\.(?:yaml|yml|json)$/i.test(name) || name === 'redocly.yaml' || /^scalar\.config\.(?:json|js|ts|mjs)$/.test(name)) {
      const globs = [relFile];
      if (isDocsSubdir(relDir)) globs.push(`${relDir}/**`);
      addSurface(surfaces, seenGlobs, {
        kind: 'openapi',
        dir: relDir,
        config: relFile,
        globs,
      });
      continue;
    }

    if (name === 'pubspec.yaml' && !dirNames.has('widgetbook')) {
      const text = await readHead(absFile);
      if (text && /\bwidgetbook\b/.test(text)) {
        addSurface(surfaces, seenGlobs, {
          kind: 'widgetbook',
          dir: relDir,
          config: relFile,
          globs: [joinPrefix(relDir, 'widgetbook/**')],
        });
      }
    }
  }

  if (dirNames.has('.vitepress')) {
    const vpEntries = sortEntries(await safeReaddir(join(absDir, '.vitepress')));
    for (const vpEntry of vpEntries) {
      if (!vpEntry.isFile() || vpEntry.isSymbolicLink()) continue;
      if (/^config\.(?:js|mjs|ts|mts)$/.test(vpEntry.name)) {
        const text = await readHead(join(absDir, '.vitepress', vpEntry.name));
        const srcDir = text ? parseVitepressSrcDir(text, relDir) : null;
        addSurface(surfaces, seenGlobs, {
          kind: 'vitepress',
          dir: relDir,
          config: joinPrefix(relDir, `.vitepress/${vpEntry.name}`),
          globs: [srcDir ? `${srcDir}/**` : (relDir ? `${relDir}/**` : 'docs/**')],
        });
      }
    }
  }

  let handledFernSubdir = false;
  if (dirNames.has('fern')) {
    const fernDocsYml = join(absDir, 'fern', 'docs.yml');
    const fernText = await readHead(fernDocsYml);
    if (fernText !== null) {
      handledFernSubdir = true;
      addSurface(surfaces, seenGlobs, {
        kind: 'fern',
        dir: relDir,
        config: joinPrefix(relDir, 'fern/docs.yml'),
        globs: relDir ? [`${relDir}/**`] : ['docs/**', 'fern/**'],
      });
    }
  }

  if (dirNames.has('.storybook')) {
    const sbGlobs = relDir
      ? [joinPrefix(relDir, '.storybook/**'), joinPrefix(relDir, '**/*.stories.*'), joinPrefix(relDir, '**/*.mdx')]
      : ['.storybook/**', '**/*.stories.*', 'stories/**/*.mdx', 'src/**/*.mdx', '*.mdx'];
    addSurface(surfaces, seenGlobs, {
      kind: 'storybook',
      dir: relDir,
      config: joinPrefix(relDir, '.storybook'),
      globs: sbGlobs,
    });
  }

  if (dirNames.has('widgetbook')) {
    addSurface(surfaces, seenGlobs, {
      kind: 'widgetbook',
      dir: relDir,
      config: joinPrefix(relDir, 'widgetbook'),
      globs: [joinPrefix(relDir, 'widgetbook/**')],
    });
  }

  return handledFernSubdir;
}

export async function detectBuiltDocSurfaces(root, { depth = 3 } = {}) {
  const maxDepth = Number.isInteger(depth) && depth >= 0 ? depth : 3;
  const surfaces = [];
  const seenGlobs = new Set();

  if (!(await isDir(root))) return { globs: [], surfaces: [] };

  async function walk(absDir, relDir, currentDepth, skipFernDocsYml = false) {
    const entries = sortEntries(await safeReaddir(absDir));
    const handledFern = await inspectDirectory(absDir, relDir, entries, surfaces, seenGlobs, skipFernDocsYml);
    if (currentDepth >= maxDepth) return;
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      await walk(
        join(absDir, entry.name),
        joinPrefix(relDir, entry.name),
        currentDepth + 1,
        handledFern && entry.name === 'fern',
      );
    }
  }

  await walk(root, '', 0);
  return { globs: [...seenGlobs], surfaces };
}

function escapeRegex(text) {
  return text.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

export function productGlobMatches(pattern, path) {
  const trimmed = normalizePath(pattern);
  if (!trimmed) return false;
  let body = '';
  for (let index = 0; index < trimmed.length; index += 1) {
    const char = trimmed[index];
    if (char === '*' && trimmed[index + 1] === '*') {
      if (trimmed[index + 2] === '/') {
        body += '(?:.*/)?';
        index += 2;
      } else {
        body += '.*';
        index += 1;
      }
    } else if (char === '*') {
      body += '[^/]*';
    } else if (char === '?') {
      body += '[^/]';
    } else {
      body += escapeRegex(char);
    }
  }
  return new RegExp(`^${body}(?:/.*)?$`).test(path);
}

export function isProductDoc(path, { productDocs = [] } = {}) {
  if (typeof path !== 'string' || path === '' || !Array.isArray(productDocs) || productDocs.length === 0) return false;
  const normalized = normalizePath(path);
  if (!normalized) return false;
  return productDocs.some((glob) => typeof glob === 'string' && glob.trim() !== '' && productGlobMatches(glob, normalized));
}

export function isProductDocDir(path, { productDocs = [] } = {}) {
  if (typeof path !== 'string' || path === '' || !Array.isArray(productDocs) || productDocs.length === 0) return false;
  const normalized = normalizePath(path);
  if (!normalized || normalized === '.') return false;
  return productDocs.some((glob) => {
    if (typeof glob !== 'string' || (!glob.endsWith('/**') && !glob.endsWith('/**/*'))) return false;
    return productGlobMatches(glob, `${normalized}/_`);
  });
}
