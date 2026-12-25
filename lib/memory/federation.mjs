// Team and multi-project mode: a shared memory store for reusable, sanitized
// lessons, reviewed promotion from project memory into it, opt-in federated
// search, and export of accepted lessons as registry reference drafts.
//
// Boundaries:
// - Project memory stays local. Nothing here writes a project's .mnema,
//   and a project's ledger is read only to propose one accepted record, or,
//   for another project, only when the searching project lists it under
//   `sharing.federated_projects`.
// - The shared store is its own directory (default <project workspace>/.mnema/shared-memory,
//   or `sharing.store`, or --store) holding shared-events.jsonl (reviewed
//   lessons) and shared-inbox.jsonl (candidates). It may not sit inside any
//   .mnema directory.
// - Proposing only ever adds a candidate. Only review (accept or reject) moves
//   it into the shared ledger, through the same review rules as project memory
//   (review.mjs).
// - Sanitization refuses; it never rewrites. A proposer who wants to share a
//   lesson whose wording is project-specific supplies neutral wording with
//   --subject/--statement/--tags, which is checked again.
// - Registry export writes drafts to a directory the caller names. It never
//   writes the canonical .mnema-registry/ tree or registry.json.
//
// See docs/references/project-memory-sharing.md.
import { scrubHeuristicSecrets } from './redaction.mjs';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { MEMORY_SCHEMA_VERSION } from './schema.mjs';
import { appendJsonlRecords, foldSupersession, memoryPaths, readArchivedIds, readJsonlFile } from './store.mjs';
import { SHARED_STATE_DIRNAME, withQueueLock } from './write-layer.mjs';
import { validateMemoryRecord, validateMemoryRecords } from './validate.mjs';
import { loadPolicy } from './policy.mjs';
import { SHAREABLE_TYPES, normalizeSharingConfig } from './sharing-config.mjs';
import { listQueueCandidates, reviewQueueCandidate } from './review.mjs';
import { hasNoSupersession, isStillValid, searchFilter } from './search.mjs';
import { createRetrievalSession } from './retrieval-adapters/index.mjs';
import { extractPaths } from './retrieval-adapters/code-graph.mjs';
import { isoNow, stableMemoryId } from './importers/common.mjs';
import { annotateDisputes, annotatePendingCorrections, pendingCorrections, recordLine } from './projections.mjs';
import { annotateWithFreshness } from './freshness-state.mjs';
import { cliName, storeDirPosix } from './layout.mjs';

export const SHARED_FORMAT = 'mnema.shared.v1';
export const DEFAULT_SHARED_STORE = process.env.MNEMA_SHARED_STORE || join(homedir(), '.mnema', 'shared-memory');
export const SHARED_STORE_FILES = Object.freeze({ events: 'shared-events.jsonl', inbox: 'shared-inbox.jsonl' });
export const SHARE_REVIEW_ACTIONS = Object.freeze(['list', 'accept', 'reject']);
export const REGISTRY_ENTRIES_FILENAME = 'registry-entries.json';

export async function loadNeutralityPatterns() {
  const path = process.env.MNEMA_NEUTRALITY_PATTERNS;
  if (!path) return [];
  const data = JSON.parse(await readFile(path, 'utf8'));
  if (!Array.isArray(data?.patterns)) return [];
  return Object.freeze(data.patterns.map(({ source, flags }) => new RegExp(source, flags ?? '')));
}

export function findNeutralityMatches(text, patterns) {
  return patterns.filter((pattern) => pattern.test(String(text ?? '')));
}

export function extractRelativeMarkdownLinks(contents) {
  const links = [];
  for (const match of String(contents ?? '').matchAll(/!?\[[^\]]+\]\(([^)]+)\)/g)) {
    const [href] = match[1].trim().split('#');
    if (href === '' || href.startsWith('/') || href.startsWith('mailto:') || /^[a-z][a-z0-9+.-]*:/i.test(href)) continue;
    links.push(href);
  }
  return links;
}

export const SHARE_LIMITS = Object.freeze({ subject: 200, statement: 2000, tags: 20 });

// Host names that are reserved for documentation (RFC 2606 and RFC 6761), so
// naming them does not identify anyone.
const GENERIC_HOSTS = /^(?:localhost|(?:[a-z0-9-]+\.)*example(?:\.(?:com|net|org))?|(?:[a-z0-9-]+\.)*(?:test|invalid|localhost))$/i;

// Directory names too generic to count as a project identifier.
const GENERIC_DIR_NAMES = new Set(['app', 'api', 'backend', 'client', 'code', 'frontend', 'main', 'project', 'repo', 'server', 'service', 'site', 'src', 'web', 'workspace']);

const URL_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s)<>\]'"`]+/gi;
const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+\b/g;
const IPV4_PATTERN = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const HOSTNAME_PATTERN = /\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|net|org|io|dev|app|ai|co|cloud|tech|biz|info|internal|intranet|corp|local|lan|home|private)\b/gi;
const ABSOLUTE_PATH_PATTERN = /(?:^|[\s(`'"=])((?:~|\/[A-Za-z0-9._-]+)\/[^\s`'")]*|[A-Za-z]:\\[^\s`'")]*)/g;

function diagnostic(code, path, message) {
  return { code, path, message };
}

function failure(diagnostics) {
  return { ok: false, diagnostics };
}

function sha256(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

function isInside(parent, target) {
  const rel = relative(parent, target);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function hasMemoryDirSegment(dir) {
  const resolved = resolve(dir);
  const segments = resolved.split(sep);
  if (segments.includes('.mnema')) return true;
  const custom = process.env.MNEMA_STORE_DIR?.trim();
  if (custom) {
    const customParts = custom.split(/[\\/]+/).filter(Boolean);
    for (let i = 0; i <= segments.length - customParts.length; i += 1) {
      if (customParts.every((part, j) => segments[i + j] === part)) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Configuration and store location

// The shared store for this call: --store (resolved by the caller), then
// `sharing.store` relative to the project root, then the project workspace default.
export function resolveSharedStore(root, config, override) {
  const configured = override ?? config.store;
  const dir = configured ? resolve(root, configured) : DEFAULT_SHARED_STORE;
  if (hasMemoryDirSegment(dir)) {
    return failure([diagnostic('share.store_location', dir, 'the shared store must not be inside any .mnema directory; project memory stays local')]);
  }
  return {
    ok: true,
    dir,
    events: join(dir, SHARED_STORE_FILES.events),
    inbox: join(dir, SHARED_STORE_FILES.inbox),
    // Lock, journal, spool, and quarantine for this store (write-layer.mjs).
    stateDir: join(dir, SHARED_STATE_DIRNAME),
    // The shared ledger appears on the first accepted lesson.
    ledgerRequired: false,
  };
}

async function loadSharingContext(root, { store } = {}) {
  const policy = await loadPolicy(root);
  if (!policy.ok) return policy;
  const config = normalizeSharingConfig(policy.policy.sharing);
  const location = resolveSharedStore(root, config, store);
  if (!location.ok) return location;
  return { ok: true, config, store: location };
}

// Stable, non-identifying project identity for provenance: the configured
// label (or a hash-derived one) and a hash of the project's real path.
async function projectIdentity(root, config) {
  const real = await realpath(resolve(root));
  const hash = sha256(real).slice(0, 16);
  return { label: config.project_label ?? `project-${hash.slice(0, 8)}`, hash, dirName: basename(real) };
}

// ---------------------------------------------------------------------------
// Sanitization

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Words that identify the source project: configured `private_terms` plus the
// project directory name when it is specific enough to be an identifier.
function privateTermsFor(config, identity) {
  const terms = [...config.private_terms];
  if (identity && identity.dirName.length >= 4 && !GENERIC_DIR_NAMES.has(identity.dirName.toLowerCase())) terms.push(identity.dirName);
  return terms;
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

// Project-specific content in one text field. Tokens are echoed so the proposer
// can fix them; secrets are reported by validateMemoryRecord without echo.
export function findPrivateContent(text, path, { patterns, privateTerms = [] }) {
  const value = String(text ?? '');
  const issues = [];
  const add = (code, message) => issues.push(diagnostic(code, path, message));

  for (const pattern of findNeutralityMatches(value, patterns)) {
    add('share.neutrality', `matches project-neutrality pattern ${pattern}; shared lessons must not name companies or products`);
  }

  const urls = value.match(URL_PATTERN) ?? [];
  for (const url of urls) {
    const host = hostOf(url);
    if (host === null || !GENERIC_HOSTS.test(host)) add('share.url', `names URL ${JSON.stringify(url)}; use a documentation host such as example.com or describe the service generically`);
  }
  const withoutUrls = urls.reduce((rest, url) => rest.replace(url, ' '), value);

  for (const email of withoutUrls.match(EMAIL_PATTERN) ?? []) {
    if (!GENERIC_HOSTS.test(email.slice(email.indexOf('@') + 1))) add('share.email', `names email address ${JSON.stringify(email)}; remove people and mailboxes`);
  }
  const withoutEmails = withoutUrls.replace(EMAIL_PATTERN, ' ');
  for (const address of withoutEmails.match(IPV4_PATTERN) ?? []) add('share.ip_address', `names IP address ${JSON.stringify(address)}; describe the network generically`);
  for (const host of withoutEmails.match(HOSTNAME_PATTERN) ?? []) {
    if (!GENERIC_HOSTS.test(host)) add('share.hostname', `names host ${JSON.stringify(host)}; use a documentation host such as api.example.com`);
  }
  for (const match of withoutEmails.matchAll(ABSOLUTE_PATH_PATTERN)) {
    add('share.absolute_path', `names absolute path ${JSON.stringify(match[1])}; machine and checkout paths are project-specific`);
  }
  for (const projectPath of new Set(extractPaths(withoutEmails).filter((token) => token.includes('/')))) {
    add('share.project_path', `names project path ${JSON.stringify(projectPath)}; describe the file's role instead (bare file names like package.json are fine)`);
  }
  for (const term of privateTerms) {
    if (new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(term)}(?![A-Za-z0-9])`, 'i').test(value)) {
      add('share.private_term', `names private term ${JSON.stringify(term)} (sharing.private_terms or the project directory name)`);
    }
  }
  return issues;
}

// Every check a shared lesson must pass: the record schema and secret
// redaction (validateMemoryRecord), then project neutrality and project-specific
// identifiers in the lesson text, tags, and provenance label.
export function checkSharedLesson(record, { patterns, privateTerms = [] }) {
  const diagnostics = validateMemoryRecord(record, { path: record.id ?? 'lesson' });
  const options = { patterns, privateTerms };
  diagnostics.push(...findPrivateContent(record.subject, `${record.id}.subject`, options));
  diagnostics.push(...findPrivateContent(record.statement, `${record.id}.statement`, options));
  (record.tags ?? []).forEach((tag, index) => diagnostics.push(...findPrivateContent(tag, `${record.id}.tags[${index}]`, options)));
  diagnostics.push(...findPrivateContent(record.provenance?.source_project, `${record.id}.provenance.source_project`, { patterns }));
  return diagnostics;
}

// ---------------------------------------------------------------------------
// Promotion

function checkOverrides(overrides) {
  const diagnostics = [];
  for (const field of ['subject', 'statement']) {
    const value = overrides[field];
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.trim() === '' || value.length > SHARE_LIMITS[field]) {
      diagnostics.push(diagnostic('input.invalid', field, `must be a non-empty string of at most ${SHARE_LIMITS[field]} characters`));
    }
  }
  if (overrides.tags !== undefined && (!Array.isArray(overrides.tags) || overrides.tags.length > SHARE_LIMITS.tags)) {
    diagnostics.push(diagnostic('input.invalid', 'tags', `must be an array of at most ${SHARE_LIMITS.tags} tags`));
  }
  return diagnostics;
}

// Evidence refs point into the source project (files, commits, URLs), so the
// shared copy keeps each entry's kind and time and replaces the ref with
// `<label>:<source id>#<hash of kind and ref>`. The source project can match
// the hash; nobody else learns the ref. Quotes are dropped.
function sharedEvidence(record, identity) {
  return record.evidence.map((item) => ({
    kind: item.kind,
    ref: `${identity.label}:${record.id}#${sha256(`${item.kind}\u0000${item.ref}`).slice(0, 12)}`,
    observed_at: item.observed_at,
  }));
}

export function buildSharedCandidate(record, { identity, overrides = {}, createdBy = 'agent', now = new Date() }) {
  const subject = overrides.subject ?? record.subject;
  const statement = overrides.statement ?? record.statement;
  const tags = overrides.tags ?? record.tags ?? [];
  const timestamp = isoNow(now);
  return {
    schema_version: MEMORY_SCHEMA_VERSION,
    id: stableMemoryId('shared', [identity.hash, record.id, subject, statement]),
    type: record.type,
    scope: 'workspace',
    subject,
    statement,
    status: 'candidate',
    valid_from: timestamp,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: sharedEvidence(record, identity),
    confidence: record.confidence,
    review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null },
    tags: [...tags],
    created_by: createdBy,
    created_at: timestamp,
    provenance: {
      format: SHARED_FORMAT,
      source_project: identity.label,
      source_project_hash: identity.hash,
      source_id: record.id,
      source_type: record.type,
      source_reviewed_at: record.review?.reviewed_at ?? null,
      source_statement_sha256: sha256(record.statement),
      evidence_count: record.evidence.length,
      rewritten: ['subject', 'statement', 'tags'].filter((field) => overrides[field] !== undefined),
    },
  };
}

// Why a project record may not be proposed, before any text is examined.
function shareabilityIssues(record, config, id) {
  if (!record) {
    return [diagnostic('share.not_found', id, 'no ledger record with this id; only accepted records in events.jsonl can be shared (review inbox candidates first)')];
  }
  const issues = [];
  if (record.status !== 'accepted' || !hasNoSupersession(record) || !isStillValid(record)) {
    issues.push(diagnostic('share.not_current', id, `record is ${record.status}${hasNoSupersession(record) ? '' : ', superseded'}${isStillValid(record) ? '' : ', expired'}; only accepted, current records can be shared`));
  }
  if (!SHAREABLE_TYPES.includes(record.type)) {
    issues.push(diagnostic('share.type_not_allowed', id, `${record.type} records describe one project and are never shared; shareable types: ${SHAREABLE_TYPES.join(', ')}`));
  } else if (!config.types.includes(record.type)) {
    issues.push(diagnostic('share.type_not_allowed', id, `${record.type} is not in sharing.types (${config.types.length > 0 ? config.types.join(', ') : 'empty'}); a project owner adds it in ${storeDirPosix()}/policy.yaml`));
  }
  return issues;
}

// `archivedIds`: records a project moved to its cold archive, which its ledger may still name.
async function readValidatedJsonl(path, { required = false, backlinks = true, archivedIds = null } = {}) {
  const file = await readJsonlFile(path, { required });
  if (file.diagnostics.length > 0) return failure(file.diagnostics);
  // Re-records (stage, handoff, attempt) are append-only: fold their backlinks
  // as every other ledger reader does (store.mjs foldSupersession).
  const records = foldSupersession(file.records);
  const diagnostics = validateMemoryRecords(records, {
    requireSupersessionBacklinks: backlinks,
    requireSupersededStatus: backlinks,
    archivedIds,
  });
  if (diagnostics.length > 0) return failure(diagnostics);
  return { ok: true, records };
}

async function readSharedStore(store) {
  const ledger = await readValidatedJsonl(store.events);
  if (!ledger.ok) return ledger;
  const inbox = await readJsonlFile(store.inbox);
  if (inbox.diagnostics.length > 0) return failure(inbox.diagnostics);
  const corpusIssues = validateMemoryRecords([...ledger.records, ...inbox.records], {
    requireSupersessionBacklinks: false,
    requireSupersededStatus: false,
  });
  if (corpusIssues.length > 0) return failure(corpusIssues);
  return { ok: true, ledger: ledger.records, inbox: inbox.records };
}

function refusal(diagnostics) {
  return failure([
    ...diagnostics,
    diagnostic('share.refused', 'share propose', 'nothing was written. Fix the items above, or pass project-neutral wording with --subject, --statement, and --tags; the new wording is checked the same way'),
  ]);
}

function displayPath(path) {
  return relative(process.cwd(), path) || path;
}

// Proposes one accepted project record as a shared lesson. The result is a
// candidate in the shared store's inbox; project memory is not written.
export async function proposeSharedLesson(root, id, {
  subject,
  statement,
  tags,
  store,
  createdBy = 'agent',
  now = new Date(),
} = {}) {
  if (typeof id !== 'string' || id === '') return failure([diagnostic('input.required', 'id', 'share propose requires a memory record id')]);
  const overrides = Object.fromEntries(Object.entries({ subject, statement, tags }).filter(([, value]) => value !== undefined));
  const inputIssues = checkOverrides(overrides);
  if (inputIssues.length > 0) return failure(inputIssues);

  const context = await loadSharingContext(root, { store });
  if (!context.ok) return context;
  const { config } = context;
  if (!config.enabled) {
    return failure([diagnostic('share.disabled', 'sharing.enabled', `sharing is off for this project (the default); a project owner sets sharing.enabled and sharing.types in ${storeDirPosix()}/policy.yaml`)]);
  }

  const ledger = await readValidatedJsonl(memoryPaths(root).events, { required: true, archivedIds: await readArchivedIds(root) });
  if (!ledger.ok) return ledger;
  const record = ledger.records.find((item) => item.id === id) ?? null;
  const shareIssues = shareabilityIssues(record, config, id);
  if (shareIssues.length > 0) return failure(shareIssues);

  const identity = await projectIdentity(root, config);
  const candidate = buildSharedCandidate(record, { identity, overrides, createdBy, now });
  const patterns = await loadNeutralityPatterns();
  const issues = checkSharedLesson(candidate, { patterns, privateTerms: privateTermsFor(config, identity) });
  if (issues.length > 0) return refusal(issues);

  // The shared store is read, checked, and appended under its own lock, so
  // two projects proposing at once cannot both pass the duplicate check.
  await mkdir(context.store.dir, { recursive: true });
  const written = await withQueueLock(context.store, async () => {
    const shared = await readSharedStore(context.store);
    if (!shared.ok) return shared;
    if ([...shared.ledger, ...shared.inbox].some((item) => item.id === candidate.id)) {
      return failure([diagnostic('share.duplicate', candidate.id, 'this lesson, with this wording, was already proposed to the shared store')]);
    }
    const merged = validateMemoryRecords([...shared.ledger, ...shared.inbox, candidate], {
      requireSupersessionBacklinks: false,
      requireSupersededStatus: false,
    });
    if (merged.length > 0) return failure(merged);
    // A shared lesson is new text too: heuristic secrets (seed phrases, key bytes) are redacted.
    await appendJsonlRecords(context.store.inbox, [scrubHeuristicSecrets(candidate).value]);
    return { ok: true };
  }, { purpose: 'share propose' });
  if (!written.ok) return written;
  return {
    ok: true,
    record: candidate,
    store: context.store.dir,
    text: [
      `Proposed shared lesson ${candidate.id} from ${record.id} (project label ${identity.label}) to ${displayPath(context.store.inbox)}.`,
      `It is a shared candidate: federated search and registry export ignore it until \`${cliName()} share review accept ${candidate.id}\`.`,
      recordLine(candidate),
      '',
    ].join('\n'),
  };
}

// ---------------------------------------------------------------------------
// Review

function provenanceLine(record) {
  const provenance = record.provenance ?? {};
  return `  provenance: project ${provenance.source_project ?? 'unknown'} (${provenance.source_project_hash ?? 'no hash'}), record ${provenance.source_id ?? 'unknown'}, ${provenance.evidence_count ?? 0} evidence item(s)${provenance.rewritten?.length ? `, reworded ${provenance.rewritten.join(', ')}` : ''}`;
}

function renderLessons(title, records, empty) {
  const lines = [`## ${title}`, ''];
  if (records.length === 0) lines.push(empty);
  for (const record of records) lines.push(recordLine(record), provenanceLine(record));
  lines.push('');
  return lines;
}

// Lists shared candidates and accepted lessons, or accepts or rejects one
// candidate. Accepting re-runs the sanitization checks with the reviewer's own
// private terms, then uses the project review rules (citation lock, append-only
// ledger, inbox as a work queue).
export async function reviewSharedLesson(root, { action, id, reviewer = 'agent', store, now = new Date() } = {}) {
  if (!SHARE_REVIEW_ACTIONS.includes(action)) {
    return failure([diagnostic('share.review_action', String(action), `action must be one of: ${SHARE_REVIEW_ACTIONS.join(', ')}`)]);
  }
  const context = await loadSharingContext(root, { store });
  if (!context.ok) return context;

  if (action === 'list') {
    const shared = await readSharedStore(context.store);
    if (!shared.ok) return shared;
    const queue = await listQueueCandidates(context.store);
    const accepted = shared.ledger.filter((record) => record.status === 'accepted');
    return {
      ok: true,
      candidates: queue.records,
      accepted,
      text: [
        '# Shared Memory Review Queue',
        '',
        ...renderLessons('Candidates', queue.records, 'No shared candidates.'),
        ...renderLessons('Accepted lessons', accepted, 'No accepted shared lessons.'),
      ].join('\n'),
    };
  }

  if (typeof id !== 'string' || id === '') return failure([diagnostic('input.required', 'id', `share review ${action} requires a shared candidate id`)]);

  if (action === 'accept') {
    const queue = await listQueueCandidates(context.store);
    if (queue.diagnostics.length > 0) return failure(queue.diagnostics);
    const candidate = queue.records.find((record) => record.id === id);
    if (candidate) {
      const patterns = await loadNeutralityPatterns();
      const identity = await projectIdentity(root, context.config);
      const issues = checkSharedLesson(candidate, { patterns, privateTerms: privateTermsFor(context.config, identity) });
      if (issues.length > 0) {
        return failure([...issues, diagnostic('share.refused', id, `not accepted; reject it with ${cliName()} share review reject ${id} and propose neutral wording`)]);
      }
    }
  }

  const result = await reviewQueueCandidate(context.store, id, { action, reviewer, now });
  if (!result.ok) return result;
  return {
    ok: true,
    record: result.record,
    remaining: result.remaining,
    text: `Reviewed shared lesson ${id} as ${result.record.status}; ${result.remaining} shared candidate(s) remain.\n`,
  };
}

// ---------------------------------------------------------------------------
// Federated search

function labeled(record, origin) {
  return { ...record, origin };
}

async function rankSource(query, records, limit) {
  // Lexical only and no index: federated sources are read, never cached into
  // this project's .mnema/cache.
  const session = createRetrievalSession({ root: null, corpus: records, useIndex: false });
  const ranked = await session.rank(query, records, { filter: searchFilter(), limit });
  return ranked.records;
}

// Another project's records with the same warnings its own search shows. Reads
// only: nothing is cached in the other project. An unreadable freshness log or
// inbox costs its labels, never the results.
async function withWarnings(root, records) {
  const fresh = await annotateWithFreshness(root, records);
  const labeledRecords = fresh.ok ? fresh.records : records;
  const inbox = await readJsonlFile(memoryPaths(root).inbox);
  const corrections = inbox.diagnostics.length > 0 ? new Map() : pendingCorrections([...labeledRecords, ...inbox.records]);
  return {
    freshnessUnknown: !fresh.ok,
    records: annotateDisputes(annotatePendingCorrections(labeledRecords, corrections)),
  };
}

function unavailable(source, name, result) {
  return { source, name, status: 'unavailable', codes: [...new Set(result.diagnostics.map((item) => item.code))], records: [] };
}

// Searches the shared store and the projects listed in
// `sharing.federated_projects`, each on its own: accepted, current records
// only (the search filter runs before ranking), lexical ranking, no writes.
// A source that cannot be read is reported and skipped. Other projects'
// memory is never read unless listed.
export async function searchFederatedSources(root, query, { limit = 10, store } = {}) {
  const context = await loadSharingContext(root, { store });
  if (!context.ok) return context;

  const sources = [];
  const shared = await readValidatedJsonl(context.store.events);
  if (!shared.ok) sources.push(unavailable('shared', 'shared', shared));
  else {
    const records = await rankSource(query, shared.records, limit);
    sources.push({
      source: 'shared',
      name: 'shared',
      status: 'ok',
      records: records.map((record) => labeled(record, { source: 'shared', project: record.provenance?.source_project ?? null, source_id: record.provenance?.source_id ?? null })),
    });
  }

  const self = await realpath(resolve(root));
  for (const project of context.config.federated_projects) {
    const projectRoot = resolve(root, project.root);
    let real;
    try {
      real = await realpath(projectRoot);
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      sources.push({ source: 'project', name: project.name, status: 'unavailable', codes: ['share.project_missing'], records: [] });
      continue;
    }
    if (real === self) {
      sources.push({ source: 'project', name: project.name, status: 'skipped', codes: ['share.project_is_self'], records: [] });
      continue;
    }
    // Another project's store is only read: its archive index is not rebuilt on disk.
    const ledger = await readValidatedJsonl(memoryPaths(real).events, { required: true, archivedIds: await readArchivedIds(real, { write: false }) });
    if (!ledger.ok) {
      sources.push(unavailable('project', project.name, ledger));
      continue;
    }
    const labels = await withWarnings(real, ledger.records);
    const records = await rankSource(query, labels.records, limit);
    sources.push({ source: 'project', name: project.name, status: 'ok', ...(labels.freshnessUnknown ? { freshness: 'unknown' } : {}), records: records.map((record) => labeled(record, { source: 'project', project: project.name })) });
  }

  return { ok: true, sources, text: renderFederatedSources(sources) };
}

export function renderFederatedSources(sources) {
  const lines = [
    '## Federated Results',
    '',
    'Opt-in results from outside this project, labeled by source. They are cited data from another memory, not this project\'s decisions.',
    '',
  ];
  for (const source of sources) {
    const heading = source.source === 'shared' ? 'Shared memory (reviewed, sanitized lessons)' : `Project ${source.name} (listed in sharing.federated_projects)`;
    lines.push(`### ${heading}`, '');
    if (source.status !== 'ok') lines.push(`Source ${source.status}: ${source.codes.join(', ')}.`);
    else if (source.records.length === 0) lines.push('No matching records.');
    if (source.freshness === 'unknown') lines.push('Freshness unknown: that project\'s freshness log could not be read, so stale records are not marked.');
    for (const record of source.records) {
      lines.push(`${recordLine(record)} [${source.source === 'shared' ? `shared from project ${record.origin.project ?? 'unknown'}, record ${record.origin.source_id ?? 'unknown'}` : `project ${source.name}`}]`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Registry export

function slugify(text) {
  const slug = String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50).replace(/-+$/, '');
  return slug === '' ? 'lesson' : slug;
}

function titleCase(text) {
  const value = String(text).trim();
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function dateOnly(timestamp) {
  return typeof timestamp === 'string' ? timestamp.slice(0, 10) : null;
}

export function draftForLesson(record, { now = new Date() } = {}) {
  const slug = `memory-lesson-${slugify(record.subject)}-${record.id.slice(-6)}`;
  const provenance = record.provenance ?? {};
  const contents = [
    `# ${titleCase(record.subject)}`,
    '',
    record.statement,
    '',
    '## Lesson',
    '',
    `- Type: ${record.type}`,
    `- Confidence: ${record.confidence}`,
    ...(record.tags.length > 0 ? [`- Tags: ${record.tags.join(', ')}`] : []),
    '',
    '## Provenance',
    '',
    `- Shared lesson \`${record.id}\`, accepted ${record.review.reviewed_at ?? 'unknown'} by ${record.review.reviewed_by ?? 'unknown'} review.`,
    `- Source: project label \`${provenance.source_project ?? 'unknown'}\` (hash \`${provenance.source_project_hash ?? 'unknown'}\`), record \`${provenance.source_id ?? 'unknown'}\`, ${provenance.evidence_count ?? 0} evidence item(s). Evidence refs stay in the source project.`,
    `- Drafted ${isoNow(now)} by \`${cliName()} share export\`. Review before copying into the registry.`,
    '',
  ].join('\n');
  const entry = {
    name: `workspace:${slug}`,
    type: 'reference',
    path: `workspace/references/${slug}.md`,
    description: `Shared ${record.type.replace('_', ' ')} lesson: ${record.subject}.`.slice(0, 200),
    status: 'experimental',
    domain: 'workspace',
  };
  const reviewedAt = dateOnly(record.review.reviewed_at);
  if (reviewedAt) entry.reviewedAt = reviewedAt;
  return { filename: `${slug}.md`, contents, entry };
}

function checkEntryAgainstSchema(entry, schema) {
  const itemSchema = schema.properties.entries.items;
  const issues = [];
  for (const field of itemSchema.required) {
    if (typeof entry[field] !== 'string' || entry[field] === '') issues.push(diagnostic('draft.entry', field, 'is required by registry.schema.json'));
  }
  for (const [field, value] of Object.entries(entry)) {
    const property = itemSchema.properties[field];
    if (!property) {
      issues.push(diagnostic('draft.entry', field, 'is not a registry entry field'));
      continue;
    }
    if (property.enum && !property.enum.includes(value)) issues.push(diagnostic('draft.entry', field, `must be one of: ${property.enum.join(', ')}`));
    if (property.pattern && !new RegExp(property.pattern).test(value)) issues.push(diagnostic('draft.entry', field, `must match ${property.pattern}`));
  }
  return issues;
}

export function validateLessonDraft({ contents, entry }, { patterns = [] } = {}) {
  const issues = [];
  const text = `${contents}\n${JSON.stringify(entry)}`;
  for (const pattern of findNeutralityMatches(text, patterns)) issues.push(diagnostic('draft.neutrality', entry.path, `matches project-neutrality pattern ${pattern}`));
  if (extractRelativeMarkdownLinks(contents).length > 0) {
    issues.push(diagnostic('draft.link', entry.path, 'has relative links; a shared lesson must stand alone'));
  }
  if (!/^# \S/.test(contents)) issues.push(diagnostic('draft.heading', entry.path, 'must start with a level-one heading'));
  for (const field of ['name', 'type', 'path', 'description']) {
    if (typeof entry[field] !== 'string' || entry[field] === '') issues.push(diagnostic('draft.entry', field, 'is required'));
  }
  return issues;
}

async function checkExportTarget(outDir) {
  const target = resolve(outDir);
  let realTarget = target;
  let probe = target;
  // Resolve the nearest existing ancestor so a symlink cannot lead into memory.
  for (;;) {
    try {
      realTarget = join(await realpath(probe), relative(probe, target));
      break;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  if (hasMemoryDirSegment(target) || hasMemoryDirSegment(realTarget)) {
    return [diagnostic('share.export_location', outDir, 'drafts must not be written inside a memory directory')];
  }
  try {
    const info = await lstat(target);
    if (!info.isDirectory() || (await readdir(target)).length > 0) {
      return [diagnostic('share.export_exists', outDir, 'the draft directory must not exist or must be empty')];
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return [];
}

// Writes accepted shared lessons as standalone markdown drafts plus an index,
// for human review. Lessons that fail sanitization or draft checks are skipped
// and reported by id and code.
export async function exportSharedLessons(root, outDir, { store, now = new Date() } = {}) {
  if (typeof outDir !== 'string' || outDir.trim() === '') {
    return failure([diagnostic('input.required', 'out', 'share export requires a draft directory')]);
  }
  const targetIssues = await checkExportTarget(outDir);
  if (targetIssues.length > 0) return failure(targetIssues);

  const context = await loadSharingContext(root, { store });
  if (!context.ok) return context;
  const shared = await readValidatedJsonl(context.store.events);
  if (!shared.ok) return shared;

  const [patterns, identity] = await Promise.all([
    loadNeutralityPatterns(),
    projectIdentity(root, context.config),
  ]);
  const privateTerms = privateTermsFor(context.config, identity);

  const lessons = shared.records.filter(searchFilter()).filter((record) => record.status === 'accepted');
  const drafts = [];
  const skipped = [];
  const names = new Set();
  for (const lesson of lessons) {
    const draft = draftForLesson(lesson, { now });
    const issues = [
      ...checkSharedLesson(lesson, { patterns, privateTerms }),
      ...validateLessonDraft(draft, { patterns }),
    ];
    if (names.has(draft.entry.name)) issues.push(diagnostic('draft.name_taken', draft.entry.name, 'duplicates another draft'));
    if (issues.length > 0) {
      skipped.push({ id: lesson.id, codes: [...new Set(issues.map((item) => item.code))] });
      continue;
    }
    names.add(draft.entry.name);
    drafts.push({ ...draft, id: lesson.id });
  }

  const target = resolve(outDir);
  if (drafts.length > 0) {
    await mkdir(target, { recursive: true });
    for (const draft of drafts) await writeFile(join(target, draft.filename), draft.contents, { encoding: 'utf8', flag: 'wx' });
    await writeFile(join(target, REGISTRY_ENTRIES_FILENAME), `${JSON.stringify(drafts.map((draft) => draft.entry), null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  }

  const lines = [
    drafts.length > 0 ? `Wrote ${drafts.length} shared lesson draft(s) to ${displayPath(target)}.` : 'No accepted shared lessons passed the checks; nothing was written.',
    ...drafts.map((draft) => `- ${draft.filename} (${draft.id}) -> ${draft.entry.name}`),
    ...skipped.map((item) => `- skipped ${item.id}: ${item.codes.join(', ')}`),
    '',
  ];
  return {
    ok: true,
    path: drafts.length > 0 ? target : null,
    drafts: drafts.map(({ id, filename, entry }) => ({ id, filename, entry })),
    skipped,
    text: lines.join('\n'),
  };
}

