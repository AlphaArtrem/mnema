import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { isAsOfDate } from '../era.mjs';
import { candidateRecord, shortQuote, stableMemoryId } from './common.mjs';
import { SAFE_GIT_FLAGS } from '../git-provenance.mjs';

const execFile = promisify(execFileCallback);

async function gitLog(root, limit) {
  const { stdout } = await execFile('git', [...SAFE_GIT_FLAGS,
    'log',
    `--max-count=${limit}`,
    '--date=iso-strict',
    '--pretty=format:%H%x1f%ad%x1f%s',
  ], { cwd: root });
  return stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [sha, date, subject] = line.split('\x1f');
      return { sha, date, subject };
    });
}

// The author's own calendar day, from `--date=iso-strict`
// ("2026-01-05T23:30:00-05:00"), or '' when git printed something else.
function commitDayOf(date) {
  const day = String(date ?? '').slice(0, 10);
  return isAsOfDate(day) ? day : '';
}

export async function importGitCandidates(root, { limit = 10, now = new Date() } = {}) {
  const commits = await gitLog(root, limit);
  const timestamp = now.toISOString().replace(/\.\d{3}Z$/, 'Z');

  return commits.map((commit) => candidateRecord({
    id: stableMemoryId('import_git', [commit.sha, commit.subject]),
    type: 'artifact',
    scope: 'repo',
    subject: `commit ${commit.sha.slice(0, 12)}`,
    statement: `Commit ${commit.sha.slice(0, 12)}: ${shortQuote(commit.subject)}.`,
    evidence: [{
      kind: 'commit',
      ref: commit.sha,
      quote: shortQuote(commit.subject),
      observed_at: timestamp,
    }],
    tags: ['imported', 'git'],
    // A commit message is history, true about the day of the commit
    // (era.mjs). `observed_at` below is when it was imported.
    asOf: commitDayOf(commit.date),
    now,
  }));
}
