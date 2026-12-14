import { execFile as execFileCallback, spawn } from 'node:child_process';
import { mkdir, rm, rename } from 'node:fs/promises';
import { tempPathFor } from './atomic-file.mjs';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import { memoryPaths, readMemoryCorpus } from './store.mjs';

const execFile = promisify(execFileCallback);
const SQLITE_TIMEOUT_MS = 10000;

function evidenceValues(record, field) {
  return (record.evidence ?? [])
    .map((evidence) => evidence[field])
    .filter((value) => value !== null && value !== undefined)
    .join(' ');
}

function searchableFields(record) {
  return {
    id: record.id,
    type: record.type,
    scope: record.scope,
    subject: record.subject,
    statement: record.statement,
    tags: (record.tags ?? []).join(' '),
    evidence_refs: evidenceValues(record, 'ref'),
    evidence_quotes: evidenceValues(record, 'quote'),
  };
}

function sqlString(value) {
  return `'${String(value ?? '').replaceAll("'", "''")}'`;
}

function insertRecordSql(record, source, sourceOrder) {
  const fields = searchableFields(record);
  const supersededByCount = Array.isArray(record.superseded_by) ? record.superseded_by.length : 0;
  const values = [
    sqlString(record.id),
    sqlString(source),
    String(sourceOrder),
    sqlString(record.status),
    sqlString(record.type),
    sqlString(record.scope),
    sqlString(record.subject),
    sqlString(record.statement),
    sqlString(record.valid_until ?? ''),
    String(supersededByCount),
    sqlString(record.created_at ?? ''),
    // The read-time `freshness` label (freshness-state.mjs) is not stored.
    sqlString(JSON.stringify({ ...record, freshness: undefined })),
  ];
  const ftsValues = [
    sqlString(record.id),
    sqlString(fields.id),
    sqlString(fields.type),
    sqlString(fields.scope),
    sqlString(fields.subject),
    sqlString(fields.statement),
    sqlString(fields.tags),
    sqlString(fields.evidence_refs),
    sqlString(fields.evidence_quotes),
  ];

  return [
    `INSERT INTO records VALUES (${values.join(', ')});`,
    `INSERT INTO memory_fts(rowid, id, record_id, type, scope, subject, statement, tags, evidence_refs, evidence_quotes) VALUES (last_insert_rowid(), ${ftsValues.join(', ')});`,
  ].join('\n');
}

async function runSqlite(dbPath, sql) {
  await runSqliteWithInput([dbPath], sql);
}

function runSqliteWithInput(args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn('sqlite3', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout = [];
    const stderr = [];
    const timeout = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`sqlite3 timed out after ${SQLITE_TIMEOUT_MS}ms`));
    }, SQLITE_TIMEOUT_MS);

    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.on('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timeout);
      const output = Buffer.concat(stdout).toString('utf8');
      const errors = Buffer.concat(stderr).toString('utf8');
      if (code !== 0) {
        reject(new Error(errors || `sqlite3 exited with status ${code}`));
        return;
      }
      resolve({ stdout: output, stderr: errors });
    });

    child.stdin.end(input);
  });
}

export async function sqliteAvailable() {
  try {
    await execFile('sqlite3', ['-version'], { timeout: SQLITE_TIMEOUT_MS });
    return true;
  } catch {
    return false;
  }
}

export function buildMemoryIndexSql(records) {
  const statements = [
    'PRAGMA journal_mode=DELETE;',
    'PRAGMA synchronous=OFF;',
    'BEGIN;',
    'DROP TABLE IF EXISTS records;',
    'DROP TABLE IF EXISTS index_metadata;',
    'DROP TABLE IF EXISTS memory_fts;',
    [
      'CREATE TABLE records (',
      '  id TEXT PRIMARY KEY,',
      '  source TEXT NOT NULL,',
      '  source_order INTEGER NOT NULL,',
      '  status TEXT NOT NULL,',
      '  type TEXT NOT NULL,',
      '  scope TEXT NOT NULL,',
      '  subject TEXT NOT NULL,',
      '  statement TEXT NOT NULL,',
      '  valid_until TEXT NOT NULL,',
      '  superseded_by_count INTEGER NOT NULL,',
      '  created_at TEXT NOT NULL,',
      '  json TEXT NOT NULL',
      ');',
    ].join('\n'),
    [
      'CREATE VIRTUAL TABLE memory_fts USING fts5(',
      '  id UNINDEXED,',
      '  record_id,',
      '  type,',
      '  scope,',
      '  subject,',
      '  statement,',
      '  tags,',
      '  evidence_refs,',
      '  evidence_quotes',
      ');',
    ].join('\n'),
    'CREATE TABLE index_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);',
  ];

  records.forEach((record, index) => {
    statements.push(insertRecordSql(record, record.status === 'candidate' ? 'inbox' : 'events', index));
  });

  statements.push(
    `INSERT INTO index_metadata VALUES ('schema', 'project-memory.index.v1');`,
    `INSERT INTO index_metadata VALUES ('record_count', ${sqlString(String(records.length))});`,
    `INSERT INTO index_metadata VALUES ('rebuilt_at', ${sqlString(new Date(0).toISOString().replace(/\.\d{3}Z$/, 'Z'))});`,
    'COMMIT;',
    'VACUUM;',
  );

  return `${statements.join('\n')}\n`;
}

export async function rebuildMemoryIndex(root, records = null) {
  if (!await sqliteAvailable()) {
    return { ok: false, reason: 'sqlite3 command is not available', path: memoryPaths(root).index };
  }

  const paths = memoryPaths(root);
  const corpus = records ?? (await readMemoryCorpus(root)).records;
  // A unique temp database per build, so concurrent rebuilds never write into
  // one file; the last rename wins and both results are complete.
  const tempPath = tempPathFor(paths.index);

  await mkdir(dirname(paths.index), { recursive: true });
  try {
    await runSqlite(tempPath, buildMemoryIndexSql(corpus));
    await rename(tempPath, paths.index);
  } catch (error) {
    await rm(tempPath, { force: true });
    throw error;
  }

  return { ok: true, path: paths.index, records: corpus.length };
}

function ftsTokens(query) {
  return String(query ?? '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function ftsQuery(query) {
  const tokens = ftsTokens(query);
  if (tokens.length === 0) return null;
  return tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(' AND ');
}

function statusSql(statuses) {
  return [...statuses].map(sqlString).join(', ');
}

function currentSql({ includeHistorical }) {
  if (includeHistorical) return '';
  return "AND records.superseded_by_count = 0 AND records.valid_until = ''";
}

export async function indexedMemoryRecordIds(root, query, {
  statuses,
  includeHistorical = false,
  limit = 100,
} = {}) {
  if (!await sqliteAvailable()) return null;

  const match = ftsQuery(query);
  if (!match) return [];

  const paths = memoryPaths(root);
  const sql = [
    '.mode json',
    'SELECT records.id AS id',
    'FROM memory_fts',
    'JOIN records ON records.id = memory_fts.id',
    `WHERE memory_fts MATCH ${sqlString(match)}`,
    `AND records.status IN (${statusSql(statuses)})`,
    currentSql({ includeHistorical }),
    'ORDER BY bm25(memory_fts), records.created_at, records.id',
    `LIMIT ${Number.isInteger(limit) && limit > 0 ? limit : 100};`,
  ].filter(Boolean).join('\n');

  try {
    const { stdout } = await runSqliteWithInput([paths.index], sql);
    return JSON.parse(stdout || '[]').map((row) => row.id);
  } catch {
    return null;
  }
}
