// Portable memory bundles for moving project memory between checkouts or
// projects. A bundle is a directory:
//
//   <bundle>/
//     manifest.json      format, schema version, created_at, and per-file sha256
//     events.jsonl       byte-for-byte copy of the ledger
//     inbox.jsonl        byte-for-byte copy of the review queue (when present)
//     freshness.jsonl    byte-for-byte copy of the freshness log (when present;
//                        bundles written before Phase 17 have none)
//     policy.yaml        project policy (when present)
//     schemas.lock.json  schema lock (when present)
//
// cache/ (SQLite index, embeddings) and projections/ are never exported; they
// are regenerated from the ledger. Checksums detect corruption and accidental
// edits. They are not signatures: anyone who can edit the files can also edit
// the manifest.
//
// Import verifies every checksum and validates the bundle on its own and
// merged with the target before writing anything. It never overwrites or
// rewrites an existing record: any id already in the target refuses the whole
// import. Into an empty target the ledger, inbox, and freshness log are
// written byte-for-byte; into a compatible non-empty target the bundle lines
// are appended. The target is read, checked, and written inside the memory
// lock, and every file change is one journaled operation (journal.mjs), so a
// crash never leaves the ledger imported without the inbox.
import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { MEMORY_SCHEMA_VERSION } from './schema.mjs';
import { ARCHIVE_FILENAME, foldSupersession, initMemoryProject, memoryPaths, parseJsonl } from './store.mjs';
import { validateFreshnessEvents, validateMemoryRecord, validateMemoryRecords } from './validate.mjs';
import { knownFreshnessRows } from './freshness-state.mjs';
import { rebuildColdArchiveIndex } from './archive-index.mjs';
import { parsePolicyText, renderDefaultPolicyFile } from './policy.mjs';
import { commitJournaled } from './journal.mjs';
import { withMemoryLock } from './write-layer.mjs';

export const BUNDLE_FORMAT = 'mnema.bundle.v1';
export const BUNDLE_MANIFEST = 'manifest.json';

// Bundle file name -> memoryPaths key. Nothing else is read from a bundle.
export const BUNDLE_FILES = Object.freeze({
  'events.jsonl': 'events',
  'inbox.jsonl': 'inbox',
  'freshness.jsonl': 'freshness',
  [ARCHIVE_FILENAME]: 'archive',
  'policy.yaml': 'policy',
  'schemas.lock.json': 'schemasLock',
});

export const BUNDLE_LIMITS = Object.freeze({ bytes: 64 * 1024 * 1024 });

function diagnostic(code, path, message) {
  return { code, path, message };
}

function failure(diagnostics) {
  return { ok: false, diagnostics };
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function isInside(parent, target) {
  const rel = relative(parent, target);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

async function readIfExists(path) {
  try {
    return await readFile(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function lstatOrNull(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function countJsonlRecords(text) {
  return text.split(/\r?\n/).filter((line) => line.trim() !== '').length;
}

// ---------------------------------------------------------------------------
// Export

// Freshness rows about records the ledger no longer has are ignored here
// (freshness-state.mjs) but refused by an import, so they are not exported.
function withoutLeftoverFreshness(contents) {
  const log = contents.get('freshness.jsonl');
  if (!log) return contents;
  const lines = nonEmptyLines(log.toString('utf8'));
  const rows = lines.map((line) => JSON.parse(line));
  const known = new Set(knownFreshnessRows(rows, parseJsonl(contents.get('events.jsonl')?.toString('utf8') ?? '').records));
  if (known.size === rows.length) return contents;
  const kept = lines.filter((_line, index) => known.has(rows[index]));
  return contents.set('freshness.jsonl', Buffer.from(kept.map((line) => `${line}\n`).join(''), 'utf8'));
}

// Copies the memory files into a new or empty directory and writes the
// manifest last, so a bundle without a manifest is visibly incomplete. The
// caller validates the memory before exporting.
export async function writeMemoryBundle(root, outDir, { now = new Date() } = {}) {
  const paths = memoryPaths(root);
  const target = resolve(outDir);
  if (isInside(paths.dir, target)) {
    return failure([diagnostic('export.inside_memory', outDir, 'the bundle directory must be outside .mnema')]);
  }

  const existing = await lstatOrNull(target);
  if (existing && (!existing.isDirectory() || (await readdir(target)).length > 0)) {
    return failure([diagnostic('export.exists', outDir, 'the bundle directory must not exist or must be empty')]);
  }
  await mkdir(target, { recursive: true });

  // One consistent snapshot: no writer can change a file between the reads.
  const snapshot = await withMemoryLock(root, async () => {
    const read = [];
    for (const [name, key] of Object.entries(BUNDLE_FILES)) read.push([name, await readIfExists(paths[key])]);
    return withoutLeftoverFreshness(new Map(read));
  }, { purpose: 'export' });

  const files = [];
  for (const [name, contents] of snapshot) {
    if (contents === null) continue;
    await writeFile(join(target, name), contents, { flag: 'wx' });
    const entry = { path: name, bytes: contents.length, sha256: sha256(contents) };
    if (name.endsWith('.jsonl')) entry.records = countJsonlRecords(contents.toString('utf8'));
    files.push(entry);
  }
  files.sort((left, right) => (left.path < right.path ? -1 : Number(left.path > right.path)));

  const manifest = {
    format: BUNDLE_FORMAT,
    schema_version: MEMORY_SCHEMA_VERSION,
    created_at: now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    excluded: ['cache/', 'projections/'],
    files,
  };
  await writeFile(join(target, BUNDLE_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' });
  return { ok: true, path: target, manifest };
}

// ---------------------------------------------------------------------------
// Import

function checkManifest(manifest) {
  const diagnostics = [];
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return [diagnostic('bundle.manifest', BUNDLE_MANIFEST, 'must be a JSON object')];
  }
  if (manifest.format !== BUNDLE_FORMAT) diagnostics.push(diagnostic('bundle.format', `${BUNDLE_MANIFEST}.format`, `must be ${BUNDLE_FORMAT}`));
  if (manifest.schema_version !== MEMORY_SCHEMA_VERSION) {
    diagnostics.push(diagnostic('bundle.schema_version', `${BUNDLE_MANIFEST}.schema_version`, `must be ${MEMORY_SCHEMA_VERSION}`));
  }
  if (!Array.isArray(manifest.files)) {
    diagnostics.push(diagnostic('bundle.manifest', `${BUNDLE_MANIFEST}.files`, 'must be an array'));
    return diagnostics;
  }
  const seen = new Set();
  manifest.files.forEach((entry, index) => {
    const path = `${BUNDLE_MANIFEST}.files[${index}]`;
    if (entry === null || typeof entry !== 'object' || !Object.hasOwn(BUNDLE_FILES, entry.path)) {
      diagnostics.push(diagnostic('bundle.file', path, `path must be one of: ${Object.keys(BUNDLE_FILES).join(', ')}`));
      return;
    }
    if (seen.has(entry.path)) diagnostics.push(diagnostic('bundle.file', path, `duplicates ${entry.path}`));
    seen.add(entry.path);
    if (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256)) diagnostics.push(diagnostic('bundle.file', `${path}.sha256`, 'must be a hex sha256 digest'));
    if (!Number.isInteger(entry.bytes) || entry.bytes < 0 || entry.bytes > BUNDLE_LIMITS.bytes) {
      diagnostics.push(diagnostic('bundle.file', `${path}.bytes`, `must be an integer from 0 to ${BUNDLE_LIMITS.bytes}`));
    }
  });
  if (!seen.has('events.jsonl')) diagnostics.push(diagnostic('bundle.file', `${BUNDLE_MANIFEST}.files`, 'must include events.jsonl'));
  return diagnostics;
}

// Reads the manifest and every listed file, verifying sizes and checksums.
// Symlinks and non-regular files are refused, so a bundle cannot point the
// importer at a file outside it.
export async function readMemoryBundle(bundleDir) {
  const dir = resolve(bundleDir);
  const manifestPath = join(dir, BUNDLE_MANIFEST);
  const manifestStat = await lstatOrNull(manifestPath);
  if (!manifestStat || !manifestStat.isFile()) {
    return failure([diagnostic('bundle.missing', bundleDir, `is not a memory bundle (no regular ${BUNDLE_MANIFEST})`)]);
  }

  let manifest;
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  } catch (error) {
    return failure([diagnostic('bundle.manifest', BUNDLE_MANIFEST, `is not valid JSON (${error.message})`)]);
  }
  const manifestIssues = checkManifest(manifest);
  if (manifestIssues.length > 0) return failure(manifestIssues);

  const files = {};
  const diagnostics = [];
  for (const entry of manifest.files) {
    const path = join(dir, entry.path);
    const info = await lstatOrNull(path);
    if (!info || !info.isFile()) {
      diagnostics.push(diagnostic('bundle.file', entry.path, 'is listed in the manifest but is not a regular file in the bundle'));
      continue;
    }
    if (info.size !== entry.bytes) {
      diagnostics.push(diagnostic('bundle.checksum', entry.path, `size ${info.size} does not match the manifest (${entry.bytes})`));
      continue;
    }
    const contents = await readFile(path);
    if (sha256(contents) !== entry.sha256) {
      diagnostics.push(diagnostic('bundle.checksum', entry.path, 'sha256 does not match the manifest; the bundle was modified or corrupted'));
      continue;
    }
    files[entry.path] = contents.toString('utf8');
  }
  if (diagnostics.length > 0) return failure(diagnostics);
  return { ok: true, manifest, files };
}

// The ledger (events.jsonl) is folded: append-only re-records (stage, handoff,
// attempt) carry no backlink on the older line until readers fold it in.
function parseBundleJsonl(files, name) {
  const text = files[name] ?? '';
  const parsed = parseJsonl(text, { source: `bundle:${name}` });
  return { text, ...parsed, records: name === 'events.jsonl' ? foldSupersession(parsed.records) : parsed.records };
}

// The archived records of a file: the lines that hold a valid record, and their
// ids. The cold archive may hold a torn or outdated line that every reader
// skips (archive-index.mjs), so such a line is left behind, not refused.
function parseArchive(text) {
  const lines = [];
  const ids = new Set();
  let skipped = 0;
  for (const line of nonEmptyLines(text ?? '')) {
    let record = null;
    try {
      record = JSON.parse(line);
    } catch {
      // A torn line: `record` stays null, which is not a valid record.
    }
    if (validateMemoryRecord(record).length > 0) {
      skipped += 1;
      continue;
    }
    lines.push(line);
    ids.add(record.id);
  }
  return { lines, ids, skipped };
}

function checkSchemasLock(text) {
  if (text === undefined) return [];
  try {
    const lock = JSON.parse(text);
    const event = lock?.schemas?.find?.((schema) => schema?.name === 'event');
    if (event?.version === MEMORY_SCHEMA_VERSION) return [];
  } catch (error) {
    return [diagnostic('bundle.schemas_lock', 'schemas.lock.json', `is not valid JSON (${error.message})`)];
  }
  return [diagnostic('bundle.schemas_lock', 'schemas.lock.json', `must lock the event schema at ${MEMORY_SCHEMA_VERSION}`)];
}

// Reads the target's current memory for the compatibility check.
async function readTargetMemory(root) {
  const paths = memoryPaths(root);
  const text = async (path) => (await readIfExists(path))?.toString('utf8') ?? null;
  const events = await text(paths.events);
  const inbox = await text(paths.inbox);
  const freshness = await text(paths.freshness);
  const policy = await text(paths.policy);
  const archiveText = await text(paths.archive);
  const lockExists = (await readIfExists(paths.schemasLock)) !== null;
  const source = (path) => relative(process.cwd(), path) || path;
  const ledger = parseJsonl(events ?? '', { source: source(paths.events) });
  ledger.records = foldSupersession(ledger.records);
  const queue = parseJsonl(inbox ?? '', { source: source(paths.inbox) });
  const log = parseJsonl(freshness ?? '', { source: source(paths.freshness) });
  return { paths, events, inbox, freshness, policy, archiveText, archive: parseArchive(archiveText), lockExists, ledger, queue, log };
}

function nonEmptyLines(text) {
  return text.split(/\r?\n/).filter((line) => line.trim() !== '');
}

// The text that appends the bundle's lines to `existing`.
function appendedLines(existing, text) {
  const lines = nonEmptyLines(text);
  if (lines.length === 0) return '';
  const prefix = existing === null || existing === '' || existing.endsWith('\n') ? '' : '\n';
  return `${prefix}${lines.join('\n')}\n`;
}

// Parses and validates a bundle on its own. Returns { ok, events, inbox,
// freshness, policy, archive } or a failure.
function parseBundle(bundle) {
  const events = parseBundleJsonl(bundle.files, 'events.jsonl');
  const inbox = parseBundleJsonl(bundle.files, 'inbox.jsonl');
  const freshness = parseBundleJsonl(bundle.files, 'freshness.jsonl');
  const parseIssues = [...events.diagnostics, ...inbox.diagnostics, ...freshness.diagnostics, ...checkSchemasLock(bundle.files['schemas.lock.json'])];
  let policy = null;
  if (bundle.files['policy.yaml'] !== undefined) {
    const parsed = parsePolicyText(bundle.files['policy.yaml'], { file: 'bundle:policy.yaml' });
    parseIssues.push(...parsed.diagnostics);
    policy = bundle.files['policy.yaml'];
  }
  if (parseIssues.length > 0) return failure(parseIssues);

  const archive = parseArchive(bundle.files[ARCHIVE_FILENAME]);
  const ownIssues = [
    ...validateMemoryRecords(events.records, { path: 'bundle:events.jsonl', archivedIds: archive.ids }),
    ...validateMemoryRecords([...events.records, ...inbox.records], {
      path: 'bundle:corpus',
      requireSupersessionBacklinks: false,
      requireSupersededStatus: false,
      archivedIds: archive.ids,
    }),
    ...validateFreshnessEvents(freshness.records, events.records, { path: 'bundle:freshness.jsonl' }),
  ];
  if (ownIssues.length > 0) {
    const needsArchive = bundle.files[ARCHIVE_FILENAME] === undefined && events.records.some((record) => record.archived_supersedes?.length > 0);
    if (needsArchive) {
      ownIssues.unshift(diagnostic('bundle.no_archive', ARCHIVE_FILENAME, 'this bundle names archived records but was exported without them, by an older version; export the project again with this version'));
    }
    return failure(ownIssues);
  }
  return { ok: true, events, inbox, freshness, policy, archive };
}

function fileAction(bundleCount, targetCount) {
  if (bundleCount === 0) return 'unchanged';
  return targetCount === 0 ? 'written' : 'appended';
}

// Checks the parsed bundle against the target and plans the writes.
async function planImport(root, bundle, parsed) {
  const { events, inbox, freshness, archive, policy: bundlePolicy } = parsed;
  const target = await readTargetMemory(root);
  const targetIssues = [...target.ledger.diagnostics, ...target.queue.diagnostics, ...target.log.diagnostics];
  if (targetIssues.length > 0) return failure(targetIssues);
  const existingIds = new Set([...[...target.ledger.records, ...target.queue.records, ...target.log.records].map((record) => record.id), ...target.archive.ids]);
  const clashes = [...[...events.records, ...inbox.records, ...freshness.records].map((record) => record.id), ...archive.ids].filter((id) => existingIds.has(id));
  if (clashes.length > 0) {
    return failure([diagnostic(
      'import.clobber',
      clashes.slice(0, 10).join(', '),
      `${clashes.length} bundle record id(s) already exist in the target; import never overwrites records`,
    )]);
  }

  const mergedLedger = foldSupersession([...target.ledger.records, ...events.records]);
  const archivedIds = new Set([...target.archive.ids, ...archive.ids]);
  const mergedIssues = [
    ...validateMemoryRecords(mergedLedger, { path: 'merged:events', archivedIds }),
    ...validateMemoryRecords([...mergedLedger, ...target.queue.records, ...inbox.records], {
      path: 'merged:corpus',
      requireSupersessionBacklinks: false,
      requireSupersededStatus: false,
      archivedIds,
    }),
    ...validateFreshnessEvents([...knownFreshnessRows(target.log.records, mergedLedger), ...freshness.records], mergedLedger, { path: 'merged:freshness' }),
  ];
  if (mergedIssues.length > 0) return failure(mergedIssues);

  // A policy is written only when the target has none or has the untouched
  // default; a customized target policy is kept.
  const targetPolicyIsDefault = target.policy === null || target.policy === renderDefaultPolicyFile();
  const plan = {
    'events.jsonl': target.ledger.records.length === 0 ? 'written' : 'appended',
    'inbox.jsonl': fileAction(inbox.records.length, target.queue.records.length),
    'freshness.jsonl': fileAction(freshness.records.length, target.log.records.length),
    [ARCHIVE_FILENAME]: fileAction(archive.lines.length, nonEmptyLines(target.archiveText ?? '').length),
    'policy.yaml': bundlePolicy === null || bundlePolicy === target.policy ? 'unchanged' : (targetPolicyIsDefault ? 'written' : 'kept_existing'),
    'schemas.lock.json': bundle.files['schemas.lock.json'] === undefined || target.lockExists ? 'unchanged' : 'written',
  };
  return { ok: true, plan, target };
}

// One journal step per changed file: `written` files are replaced with the
// bundle bytes, `appended` ones get the bundle lines.
function importSteps(plan, target, bundle, parsed) {
  const { paths } = target;
  // The archive first: a ledger line may name an archived record.
  const steps = [];
  const jsonl = [
    [ARCHIVE_FILENAME, paths.archive, target.archiveText, parsed.archive.lines.map((line) => `${line}\n`).join('')],
    ['events.jsonl', paths.events, target.events, parsed.events.text],
    ['inbox.jsonl', paths.inbox, target.inbox, parsed.inbox.text],
    ['freshness.jsonl', paths.freshness, target.freshness, parsed.freshness.text],
  ];
  for (const [name, path, existing, text] of jsonl) {
    if (plan[name] === 'written') steps.push({ path, contents: text });
    else if (plan[name] === 'appended') steps.push({ path, append: appendedLines(existing, text) });
  }
  if (plan['policy.yaml'] === 'written') steps.push({ path: paths.policy, contents: parsed.policy });
  if (plan['schemas.lock.json'] === 'written') steps.push({ path: paths.schemasLock, contents: bundle.files['schemas.lock.json'] });
  return steps;
}

// Validates a bundle against itself and the target, then restores it unless
// `dryRun`. Returns what was (or would be) written per file. A bundle without
// freshness.jsonl (written before Phase 17) imports with the log unchanged.
export async function importMemoryBundle(root, bundleDir, { dryRun = false } = {}) {
  const bundle = await readMemoryBundle(bundleDir);
  if (!bundle.ok) return bundle;
  const parsed = parseBundle(bundle);
  if (!parsed.ok) return parsed;
  const counts = { events: parsed.events.records.length, inbox: parsed.inbox.records.length, freshness: parsed.freshness.records.length, archive: parsed.archive.lines.length, archive_skipped: parsed.archive.skipped };

  if (dryRun) {
    const planned = await planImport(root, bundle, parsed);
    if (!planned.ok) return planned;
    return { ok: true, dry_run: true, manifest: bundle.manifest, files: planned.plan, records: counts };
  }

  return withMemoryLock(root, async () => {
    const planned = await planImport(root, bundle, parsed);
    if (!planned.ok) return planned;
    // Planned against the target as it was; init only adds missing files.
    await initMemoryProject(root);
    await commitJournaled(memoryPaths(root).cache, 'import', importSteps(planned.plan, planned.target, bundle, parsed));
    if (planned.plan[ARCHIVE_FILENAME] !== 'unchanged') await rebuildColdArchiveIndex(root);
    return { ok: true, dry_run: false, manifest: bundle.manifest, files: planned.plan, records: counts };
  }, { purpose: 'import bundle' });
}
