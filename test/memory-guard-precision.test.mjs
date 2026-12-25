// Guard precision and speed (review slice S1): heredoc bodies, data arguments
// of read-only search/print commands, stricter path tokens, doc-imported facts
// matched only by exact path, and the small cached guard index.
import { appendFile, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { commandPatternMatches, commandSegments, evaluateGuard, extractPathTokens, heredocBodies } from '../lib/memory/guard.mjs';
import { guardAction } from '../lib/memory/operations.mjs';
import { defaultPolicy, parsePolicyText } from '../lib/memory/policy.mjs';
import { findToolRecords } from '../lib/memory/search.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const T0 = '2026-09-01T10:00:00Z';

function memoryRecord(id, overrides = {}) {
  return {
    schema_version: 'project-memory.event.v1',
    id,
    type: 'trap',
    scope: 'command',
    subject: id.replace(/_/g, ' '),
    statement: 'placeholder statement',
    status: 'accepted',
    valid_from: T0,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: `docs/${id}.md`, quote: 'cited source', observed_at: T0 }],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: T0 },
    tags: [],
    created_by: 'human',
    created_at: T0,
    ...overrides,
  };
}

const toJsonl = (records) => records.map((record) => JSON.stringify(record)).join('\n') + (records.length > 0 ? '\n' : '');

// The human-only patterns a real project used, where three of four stops were
// false: prose inside a heredoc doc edit, and a process search over ssh.
const policy = parsePolicyText(JSON.stringify({
  ...defaultPolicy(),
  mode: 'block-capable',
  human_only_commands: ['ssh *--apply*', 'bash *--apply', 'curl *-X POST*', 'ssh *pkill*', 'sudo'],
  domains: [{
    name: 'live-config',
    outcome: 'needs_human',
    reason: 'writes the live config',
    commands: ['ssh *> *app/config/live.json'],
    paths: [],
    tags: [],
  }],
})).policy;

const outcomeOf = (command, records = []) => evaluateGuard(records, policy, { command }).outcome;

// ---------------------------------------------------------------------------
// Heredocs

test('heredocBodies reads each delimiter form, its quoting, consumer, and body', () => {
  const bodies = heredocBodies([
    "python3 - <<'EOF'",
    'print("bash deploy.sh --apply")',
    'EOF',
    'cat <<"END" > notes.md',
    'two',
    'END',
    'bash <<-SCRIPT',
    '\techo indented',
    '\tSCRIPT',
    'sudo cat <<PLAIN',
    '$(date)',
    'PLAIN',
  ].join('\n'));
  assert.deepEqual(bodies.map(({ delimiter, quoted, consumer, body }) => ({ delimiter, quoted, consumer, body })), [
    { delimiter: 'EOF', quoted: true, consumer: 'python3', body: 'print("bash deploy.sh --apply")' },
    { delimiter: 'END', quoted: true, consumer: 'cat', body: 'two' },
    { delimiter: 'SCRIPT', quoted: false, consumer: 'bash', body: 'echo indented' },
    { delimiter: 'PLAIN', quoted: false, consumer: 'cat', body: '$(date)' },
  ]);
});

test('a heredoc fed to a non-shell is data: its lines never become command segments', () => {
  const command = [
    "python3 - <<'EOF'",
    'p="docs/plan.md"; s=open(p).read()',
    'new="Operator runs bash ~/deploy-stage/deploy.sh --apply after the dry run"',
    'open(p,"w").write(s.replace("x", new))',
    'EOF',
    'echo done',
  ].join('\n');
  const segments = commandSegments(command);
  assert.ok(segments.some((segment) => segment.startsWith('python3 -')));
  assert.ok(!segments.some((segment) => segment.includes('--apply')), `segments: ${JSON.stringify(segments)}`);
  assert.equal(outcomeOf(command), 'allow', 'prose inside a doc edit is not an action');
});

test('a heredoc fed to a shell, or to ssh with no remote command, is a script and is checked', () => {
  assert.equal(outcomeOf("bash <<'EOF'\ncd /srv\nbash deploy.sh --apply\nEOF"), 'needs_human');
  assert.equal(outcomeOf('ssh -i key.pem host <<EOF\n./deploy.sh --apply\nEOF'), 'needs_human', 'ssh *--apply* sees the remote script');
  assert.equal(outcomeOf("ssh host bash -s <<'EOF'\nbash deploy.sh --apply\nEOF"), 'needs_human');
  assert.equal(outcomeOf("cat <<'EOF' | sh\nbash deploy.sh --apply\nEOF"), 'needs_human', 'a heredoc piped into a shell is a script');
  assert.ok(commandSegments("sh <<'EOF'\nls -la\nEOF").includes('ls -la'));
});

test('substitutions in an unquoted heredoc body run locally and are checked; quoted bodies are inert', () => {
  assert.equal(outcomeOf('cat <<EOF > out.txt\nresult: $(bash deploy.sh --apply)\nEOF'), 'needs_human');
  assert.equal(outcomeOf('cat <<EOF > out.txt\nresult: `bash deploy.sh --apply`\nEOF'), 'needs_human');
  assert.equal(outcomeOf("cat <<'EOF' > out.txt\nresult: $(bash deploy.sh --apply)\nEOF"), 'allow');
});

test('a here-string to a non-shell is data, and to a shell is a script', () => {
  assert.equal(outcomeOf('cat <<< "bash deploy.sh --apply"'), 'allow');
  assert.equal(outcomeOf("bash <<< 'bash deploy.sh --apply'"), 'needs_human');
});

test('commands after the heredoc terminator are still checked', () => {
  assert.equal(outcomeOf("python3 - <<'EOF'\nprint(1)\nEOF\ncurl -s -X POST https://example.test/send"), 'needs_human');
});

// ---------------------------------------------------------------------------
// Data arguments

test('arguments of read-only search and print commands are data', () => {
  const statusCheck = "ssh -i key.pem -o ConnectTimeout=15 user@host 'date -u; tail -5 ~/stage/apply.log 2>/dev/null | cut -c1-200; pgrep -a -f \"deploy-scope.sh --apply\" | grep -v pgrep || echo \"no process\"'";
  assert.equal(outcomeOf(statusCheck), 'allow', 'a process search over ssh is not the apply');
  for (const command of [
    'grep -n -- "--apply" docs/plan.md',
    'rg "bash deploy.sh --apply" docs',
    'echo "next: bash deploy.sh --apply"',
    "printf '%s\\n' 'bash deploy.sh --apply'",
    'git grep -n -- "--apply"',
    'git log --oneline --grep "bash deploy.sh --apply"',
    'egrep -c "bash x --apply" log.txt; fgrep "bash x --apply" log.txt; ag "bash x --apply"; ack "bash x --apply"',
  ]) {
    assert.equal(outcomeOf(command), 'allow', command);
  }
});

test('the real action is still matched, inside or outside a wrapper', () => {
  assert.equal(outcomeOf("ssh host 'bash x.sh --apply'"), 'needs_human');
  const segments = commandSegments("ssh host 'bash x.sh --apply'");
  assert.ok(segments.some((segment) => segment.startsWith('ssh ') && segment.includes('--apply')), 'ssh form keeps the action');
  assert.ok(segments.includes('bash x.sh --apply'));
  // The correct stop: a mutating POST run on the remote box.
  const post = "ssh -i key.pem user@host 'H=https://rpc.example.test; for body in a b; do echo \"--- POST / $body\" | cut -c1-90; curl -s -m 8 -X POST -H \"content-type: application/json\" -d \"$body\" $H/ | head -c 400; done'";
  assert.equal(outcomeOf(post), 'needs_human');
  assert.equal(outcomeOf('ssh host pkill -f worker'), 'needs_human', 'pkill is an action, not a search');
  assert.equal(outcomeOf('sudo grep -r token /var/log'), 'needs_human', 'the wrapper itself still matches');
  assert.equal(outcomeOf('echo "$(bash deploy.sh --apply)"'), 'needs_human', 'substitutions in data still run');
  assert.equal(outcomeOf("echo 'bash deploy.sh --apply' | bash"), 'needs_human', 'data piped into a shell is a script');
  assert.equal(outcomeOf("ssh host 'echo {} > ~/app/config/live.json'"), 'needs_human', 'redirect targets of data commands still count');
});

// ---------------------------------------------------------------------------
// Path tokens

test('only real path tokens count: no domains, abbreviations, versions, or A/B', () => {
  assert.deepEqual(extractPathTokens('pump.fun e.g. v1.2 A/B 1/2 x/y 0.76 and/or'), ['and/or']);
  assert.deepEqual(
    extractPathTokens('./run ../up ~/key.pem /etc/hosts scripts/a.mjs live-runs.md server.pem app.config.ts Makefile notes.txt'),
    ['run', '../up', '~/key.pem', '/etc/hosts', 'scripts/a.mjs', 'live-runs.md', 'server.pem', 'app.config.ts', 'notes.txt'],
  );
});

test('a record naming a domain-like token never matches commands that mention it', () => {
  const trap = memoryRecord('mem_record_pumpfun', { statement: 'pump.fun sells revert when the compute limit is too low.' });
  const result = evaluateGuard([trap], policy, { command: 'node scripts/check.mjs --venue pump.fun' });
  assert.equal(result.outcome, 'allow');
});

// ---------------------------------------------------------------------------
// Doc-imported facts

test('doc-imported facts warn only on an exact path; agent records keep basename matching', () => {
  const imported = memoryRecord('mem_import_doc_0001', {
    type: 'invariant',
    created_by: 'importer',
    statement: 'docs/live-runs.md lists every live run in order.',
  });
  const agent = memoryRecord('mem_record_0001', {
    statement: 'docs/live-runs.md must be updated after each run.',
  });
  const records = [imported, agent];
  const basenameOnly = evaluateGuard(records, policy, { command: 'wc -l live-runs.md' });
  assert.deepEqual(basenameOnly.findings.flatMap((finding) => finding.record_ids), ['mem_record_0001']);

  const exact = evaluateGuard(records, policy, { command: 'wc -l docs/live-runs.md' });
  assert.deepEqual(exact.findings.flatMap((finding) => finding.record_ids).sort(), ['mem_import_doc_0001', 'mem_record_0001']);

  const under = evaluateGuard([memoryRecord('mem_import_doc_0002', { created_by: 'importer', statement: 'Never touch data/live by hand.' })], policy, { paths: ['data/live/a.csv'] });
  assert.equal(under.outcome, 'allow', 'a doc-imported directory does not cover files under it');
});

// ---------------------------------------------------------------------------
// Guard index

async function project(events, inbox = []) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-guard-precision-'));
  await initMemoryProject(root);
  await writeFile(join(root, '.mnema', 'events.jsonl'), toJsonl(events), 'utf8');
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), toJsonl(inbox), 'utf8');
  return root;
}

test('guardAction caches a guard-only index and rebuilds it when the store changes', async () => {
  const trap = memoryRecord('mem_record_trap', { statement: 'scripts/export.sh overwrites reports/out.csv.' });
  const decision = memoryRecord('mem_record_decision', { type: 'decision', statement: 'scripts/export.sh is the export entry point.' });
  const candidate = memoryRecord('mem_record_candidate', {
    type: 'failure',
    status: 'candidate',
    review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null },
    statement: 'scripts/export.sh failed once on a cold cache.',
  });
  const root = await project([trap, decision], [candidate]);

  const first = await guardAction(root, { command: 'bash scripts/export.sh' }, { semantic: 'off' });
  assert.equal(first.ok, true);
  assert.equal(first.outcome, 'warn');
  assert.deepEqual(first.findings.flatMap((finding) => finding.record_ids), ['mem_record_trap']);
  assert.deepEqual(first.notes.flatMap((note) => note.record_ids), ['mem_record_candidate']);

  const indexPath = join(root, '.mnema', 'cache', 'guard-index.json');
  const index = JSON.parse(await readFile(indexPath, 'utf8'));
  const indexedIds = index.records.map((record) => record.id).sort();
  assert.deepEqual(indexedIds, ['mem_record_candidate', 'mem_record_trap'], 'only records the guard can use are indexed');

  const warm = await guardAction(root, { command: 'bash scripts/export.sh' }, { semantic: 'off' });
  assert.deepEqual(warm.findings, first.findings, 'a warm call returns the same decision');

  const operator = memoryRecord('mem_record_operator', { type: 'operator_action', statement: 'Only the operator runs scripts/export.sh.' });
  await appendFile(join(root, '.mnema', 'events.jsonl'), toJsonl([operator]), 'utf8');
  const after = await guardAction(root, { command: 'bash scripts/export.sh' }, { semantic: 'off' });
  assert.deepEqual(after.findings.flatMap((finding) => finding.record_ids).sort(), ['mem_record_operator', 'mem_record_trap']);
});

test('a corrupt guard index is ignored and rebuilt', async () => {
  const trap = memoryRecord('mem_record_trap', { statement: 'scripts/export.sh overwrites reports/out.csv.' });
  const root = await project([trap]);
  await guardAction(root, { command: 'bash scripts/export.sh' }, { semantic: 'off' });
  const indexPath = join(root, '.mnema', 'cache', 'guard-index.json');
  await writeFile(indexPath, '{not json', 'utf8');
  const result = await guardAction(root, { command: 'bash scripts/export.sh' }, { semantic: 'off' });
  assert.equal(result.outcome, 'warn');
  JSON.parse(await readFile(indexPath, 'utf8'));
});

test('a heredoc or printed text written to a file that the same command then runs is checked as a script', () => {
  for (const command of [
    "cat > run.sh <<'EOF'\nbash deploy.sh --apply\nEOF\nbash run.sh",
    "cat <<'EOF' >> ./run.sh\nbash deploy.sh --apply\nEOF\nchmod +x run.sh && ./run.sh",
    "cat <<'EOF' | tee run.sh >/dev/null\nbash deploy.sh --apply\nEOF\nsource run.sh",
    "echo 'bash deploy.sh --apply' > run.sh; sh run.sh",
    "printf '%s\\n' 'bash deploy.sh --apply' > run.sh && . ./run.sh",
    "cat > run.sh <<'EOF'\nbash deploy.sh --apply\nEOF\nssh host 'bash -s' < run.sh",
  ]) {
    assert.equal(outcomeOf(command), 'needs_human', command);
  }
  // Written but never run here: still data.
  assert.equal(outcomeOf("cat > run.sh <<'EOF'\nbash deploy.sh --apply\nEOF\nwc -l run.sh"), 'allow');
  assert.equal(outcomeOf("cat > notes.md <<'EOF'\nOperator runs bash deploy.sh --apply\nEOF\ncat notes.md"), 'allow');
});

test('an interpreter heredoc is data except the strings it passes to exec APIs', () => {
  const command = "python3 - <<'EOF'\nimport subprocess\nsubprocess.run(['bash', 'deploy.sh', '--apply'])\nEOF";
  assert.equal(outcomeOf(command), 'needs_human', 'the subprocess call runs bash deploy.sh --apply');
  assert.equal(outcomeOf("python3 - <<'EOF'\nprint('bash deploy.sh --apply')\nEOF"), 'allow', 'printed text is data');
  assert.equal(outcomeOf("ruby <<'EOF'\nputs `bash deploy.sh --apply`\nEOF"), 'needs_human', 'ruby backquotes run');
});

// Real read-only ssh checks that matched a live-config write pattern because
// the ssh match form ran remote commands together (replay regression).
const livePolicy = parsePolicyText(JSON.stringify({
  ...defaultPolicy(),
  mode: 'block-capable',
  human_only_commands: ['ssh *--apply*'],
  domains: [{
    name: 'live-config',
    outcome: 'needs_human',
    reason: 'writes the live config',
    commands: [
      'ssh *> *sol_copy_trading/config/live-real-probe.json',
      'ssh *tee *sol_copy_trading/config/live-real-probe.json',
      'scp *.json ec2-user@*:*sol_copy_trading/config*',
    ],
    paths: [],
    tags: [],
  }],
})).policy;
const liveOutcome = (command) => evaluateGuard([], livePolicy, { command }).outcome;
const SSH = 'ssh -i ~/k.pem -o HostKeyAlias=10.0.0.1 ec2-user@192.0.2.10';

test('read-only ssh checks of the live config are not writes to it', () => {
  for (const command of [
    `${SSH} 'LOG=~/sol_copy_trading/outputs/live-real-probe.log; tail -n 20000 $LOG | awk "/2026-12-02T08:3[4-9]/" | python3 -c "import sys"; grep -o "\\"preconf\\":[^}]*}" ~/sol_copy_trading/config/live-real-probe.json'`,
    `date -u; ${SSH} 'date -u; systemctl show probe -p NRestarts 2>/dev/null || systemctl list-units --type=service | grep -i probe; ls -1dt ~/deploy-backup/lane-* 2>/dev/null | head; md5sum ~/sol_copy_trading/config/live-real-probe.json ~/sol_copy_trading/dist/x.js 2>&1; grep -c "fast_lane.x" ~/sol_copy_trading/outputs/live-real-probe.log'`,
    `A=.mnema/bin/mnema; $A show mem_x 2>&1 | sed -n 1,25p; echo ===; date -u; ${SSH} 'md5sum ~/sol_copy_trading/config/live-real-probe.json; systemctl show probe -p NRestarts; grep -o "\\"tritonPreconf\\":{[^}]*}[^}]*}" ~/sol_copy_trading/config/live-real-probe.json | head -2; ls -dt ~/deploy-backup/*triton* | head -4'`,
    `${SSH} 'ls 2> /dev/null; md5sum ~/sol_copy_trading/config/live-real-probe.json'`,
    `${SSH} 'echo "a -> b" ; cat ~/sol_copy_trading/config/live-real-probe.json'`,
  ]) {
    assert.equal(liveOutcome(command), 'allow', command);
  }
});

test('real writes to the live config still need a human', () => {
  assert.equal(liveOutcome(`${SSH} 'cat x > ~/sol_copy_trading/config/live-real-probe.json'`), 'needs_human');
  assert.equal(liveOutcome(`${SSH} 'cd /tmp; echo {} > ~/sol_copy_trading/config/live-real-probe.json'`), 'needs_human');
  assert.equal(liveOutcome(`${SSH} 'jq . new.json | tee ~/sol_copy_trading/config/live-real-probe.json'`), 'needs_human');
  assert.equal(liveOutcome('scp new.json ec2-user@192.0.2.10:~/sol_copy_trading/config/live-real-probe.json'), 'needs_human');
  assert.equal(liveOutcome(`${SSH} 'cd ~/stage; bash deploy.sh --apply'`), 'needs_human', 'an action in a later remote command still matches');
});

// ---------------------------------------------------------------------------
// Round 3 (review H3, L9): fail closed. A heredoc or pipe is data only for
// known non-executing readers; shells and script runners get a script, and
// interpreters get the strings they pass to exec APIs checked as shell.

const matchesPattern = (command, pattern) => commandSegments(command).some((segment) => commandPatternMatches(pattern, segment));

test('every H3 bypass matches its pattern again, as before the precision change', () => {
  const rmBody = (consumer) => `${consumer} <<EOF\nrm -rf zdir\nEOF`;
  const cases = [
    ["bash -c \"$(cat <<'EOF'\nrm -rf zdir\nEOF\n)\"", 'rm -rf*'],
    [rmBody('bash -o pipefail'), 'rm -rf*'],
    [rmBody('bash --norc'), 'rm -rf*'],
    [rmBody('bash /dev/stdin'), 'rm -rf*'],
    [rmBody('sudo -s'), 'rm -rf*'],
    [rmBody('su - root'), 'rm -rf*'],
    [rmBody('ssh host -- bash'), 'rm -rf*'],
    [rmBody('docker exec -i c sh'), 'rm -rf*'],
    [rmBody('kubectl exec -i pod -- bash'), 'rm -rf*'],
    [rmBody('script -q /dev/null'), 'rm -rf*'],
    ['python3 - <<EOF\nimport os; os.system("rm -rf zdir")\nEOF', 'rm -rf*'],
    ['node - <<EOF\nrequire("child_process").execSync("rm -rf zdir")\nEOF', 'rm -rf*'],
    ['perl <<EOF\nsystem("rm -rf zdir")\nEOF', 'rm -rf*'],
    ['psql <<SQL\nDROP TABLE users;\nSQL', '*DROP TABLE*'],
    ['mysql <<EOF\nDROP TABLE users;\nEOF', '*DROP TABLE*'],
    ['echo "DROP TABLE users" | psql', '*DROP TABLE*'],
    ["printf '%s\\n' 'deploy.sh --apply' | xargs -I{} sh -c {}", '*--apply*'],
    ["printf '%s\\n' 'deploy.sh --apply' | xargs -I{} sh -c {}", '*deploy.sh*'],
    ['echo deploy.sh --apply | source /dev/stdin', '*--apply*'],
    ['echo deploy.sh --apply | node', '*--apply*'],
    ['cat <<EOF\r\nhello\r\nEOF\r\nrm -rf zdir\r\n', 'rm -rf*'],
    ['cat <<EOF > a.sh\nrm -rf zdir\nEOF\ncat a.sh | bash', 'rm -rf*'],
    ['cat <<EOF > a.sh\nrm -rf zdir\nEOF\ncp a.sh b.sh; bash b.sh', 'rm -rf*'],
    ['cat <<EOF > a.sh\nrm -rf zdir\nEOF\nsh ./sub/../a.sh', 'rm -rf*'],
    ['cat <<EOF > a.sh\nrm -rf zdir\nEOF\nsh "$PWD/a.sh"', 'rm -rf*'],
    ['cat <<EOF > a.sh\nrm -rf zdir\nEOF\nsh $(pwd)/a.sh', 'rm -rf*'],
    ['cat <<EOF > /tmp/a.sh\nrm -rf zdir\nEOF\nbash /private/tmp/a.sh', 'rm -rf*'],
    ['cat > x.py <<EOF\nimport os; os.system("rm -rf zdir")\nEOF\npython3 x.py', 'rm -rf*'],
    ['cat <<EOF > a.sh\nrm -rf zdir\nEOF\nxargs -a a.sh -I{} sh -c {}', 'rm -rf*'],
  ];
  for (const [command, pattern] of cases) {
    assert.ok(matchesPattern(command, pattern), `${pattern} should match ${JSON.stringify(command)}: ${JSON.stringify(commandSegments(command))}`);
  }
});

test('unknown heredoc readers get the old line-by-line check; known data readers do not', () => {
  assert.ok(matchesPattern('some-tool --stdin <<EOF\nrm -rf zdir\nEOF', 'rm -rf*'), 'an unknown reader is checked line by line');
  for (const reader of ['cat > notes.md', 'tee notes.md', 'wc -l', 'grep -c x', 'jq .', 'base64', '.mnema/bin/mnema handoff --stdin']) {
    assert.ok(!matchesPattern(`${reader} <<'EOF'\nrm -rf zdir\nEOF`, 'rm -rf*'), reader);
  }
  assert.ok(!matchesPattern("python3 - <<'EOF'\nopen('docs/a.md','w').write('run rm -rf zdir')\nEOF", 'rm -rf*'), 'interpreter text outside exec calls is data');
  assert.ok(!matchesPattern("echo 'rm -rf zdir' | python3 -c 'import sys; print(sys.stdin.read())'", 'rm -rf*'), 'stdin of a program given with -c is data');
});

test('the real doc-edit heredocs stay unblocked', () => {
  const docEdit = [
    "python3 - <<'EOF'",
    'p="docs/plans/speed/SPEED-PLAN.md"; s=open(p).read()',
    'old="Operator runs both `--apply` |"',
    'new="STAGED, dry run PASS (`deploy-scope-lane-readable.sh`). Operator applies: `bash ~/deploy-stage/deploy.sh --apply` |"',
    'assert old in s; s=s.replace(old,new,1); open(p,"w").write(s)',
    'print("ok")',
    'EOF',
    ".mnema/bin/mnema handoff --stdin <<'EOF' 2>&1 | tail -1",
    'START HERE: run `bash scripts/send-path-timing-run.sh --send` only when the operator says so; ssh box `./deploy.sh --apply`.',
    'EOF',
  ].join('\n');
  const strict = parsePolicyText(JSON.stringify({
    ...defaultPolicy(),
    mode: 'block-capable',
    human_only_commands: ['bash *--apply', 'bash *--send', 'ssh *--apply*', 'ssh *--send*', './*--apply'],
  })).policy;
  assert.equal(evaluateGuard([], strict, { command: docEdit }).outcome, 'allow');
});

test('L9: a search pattern that looks like an option keeps the file operand', () => {
  assert.ok(commandSegments('grep "--apply" deploy.sh').some((segment) => segment.split(' ').includes('deploy.sh')));
  assert.ok(!matchesPattern('grep "--apply" deploy.sh', '*--apply*'), 'the pattern itself is still data');
});

test('exec calls count only in program code, never inside a string or comment, and options objects are ignored', () => {
  const editsATestFile = [
    "python3 - <<'PYEOF'",
    "new = '''const result = spawnSync(\"bash\", [SCRIPT, \"--send\"], { encoding: \"utf8\" });'''",
    "# subprocess.run(['bash', 'deploy.sh', '--send'])",
    "open('t.test.mjs', 'w').write(new)",
    'PYEOF',
  ].join('\n');
  assert.ok(!matchesPattern(editsATestFile, 'bash *--send'), JSON.stringify(commandSegments(editsATestFile)));
  const options = "node - <<'EOF'\nrequire('child_process').spawnSync('bash', ['deploy.sh'], { env: { MODE: '--send' } })\nEOF";
  assert.ok(matchesPattern(options, 'bash deploy.sh*'));
  assert.ok(!matchesPattern(options, '*--send*'), 'strings in the options object are not arguments');
});

// ---------------------------------------------------------------------------
// Round 4 (review N2, N3)

test('N2: interpreter exec forms without parentheses, %x, and non-literal arguments are checked', () => {
  const forms = [
    "ruby <<'EOF'\nexec \"rm -rf zdir\"\nEOF",
    "ruby <<'EOF'\n%x(rm -rf zdir)\nEOF",
    "perl <<'EOF'\nsystem \"rm -rf zdir\";\nEOF",
    "ruby <<'EOF'\nsystem \"rm -rf zdir\"\nEOF",
    "python3 - <<'EOF'\ncmd = \"rm -rf zdir\"\nos.system(cmd)\nEOF",
    "python3 - <<'EOF'\nimport os\nos.system(f\"rm -rf {d}\")\nEOF",
    "python3 - <<'EOF'\nimport os\nos.system(\"rm \" + \"-rf zdir\")\nEOF",
    "python3 - <<'EOF'\nimport os\nos.system(\n  \"rm -rf zdir\"\n)\nEOF",
    "python3 - <<'EOF'\nimport os\nos.system(\"\"\"rm -rf zdir\"\"\")\nEOF",
    "node - <<'EOF'\nimport { execSync } from \"node:child_process\"; execSync(`rm -rf zdir`)\nEOF",
    "perl <<'EOF'\nmy $c = 'rm -rf zdir'; system $c;\nEOF",
  ];
  for (const command of forms) {
    assert.ok(matchesPattern(command, 'rm -rf*') || matchesPattern(command, '*rm -rf*'), `${JSON.stringify(command)}: ${JSON.stringify(commandSegments(command))}`);
  }
  // Still data: no exec call at all.
  assert.ok(!matchesPattern("python3 - <<'EOF'\nprint('rm -rf zdir')\nEOF", '*rm -rf*'));
});

test('N3: a long command is checked in full, and a 1 MiB command still evaluates quickly', async () => {
  const lines = (from, count) => Array.from({ length: count }, (_, index) => `echo line ${String(from + index).padStart(4, '0')}`);
  const command = [...lines(0, 200), 'rm -rf zdir', ...lines(200, 250)].join('\n');
  assert.ok(command.length > 6000 && command.indexOf('rm -rf') > 2900);
  const blocking = parsePolicyText(JSON.stringify({ ...defaultPolicy(), mode: 'block-capable', blocked_commands: ['rm -rf*'] })).policy;
  assert.equal(evaluateGuard([], blocking, { command }).outcome, 'block');

  const root = await project([]);
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify({ ...defaultPolicy(), mode: 'block-capable', blocked_commands: ['rm -rf*'] }), 'utf8');
  const viaAction = await guardAction(root, { command }, { semantic: 'off' });
  assert.equal(viaAction.ok, true, JSON.stringify(viaAction.diagnostics));
  assert.equal(viaAction.outcome, 'block');

  const huge = `${lines(0, 30000).join('\n')}\nrm -rf zdir\n`.padEnd(1024 * 1024 - 16, '#');
  const started = performance.now();
  const hugeResult = await guardAction(root, { command: huge }, { semantic: 'off' });
  const elapsed = performance.now() - started;
  assert.equal(hugeResult.outcome, 'block');
  assert.ok(elapsed < 3000, `1 MiB command took ${elapsed.toFixed(0)} ms`);
});

test('guard time stays linear: a 1 MiB single word or heredoc body evaluates in under a second and still blocks', async () => {
  const root = await project([]);
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify({ ...defaultPolicy(), mode: 'block-capable', blocked_commands: ['rm -rf*'] }), 'utf8');
  const MiB = 1024 * 1024;
  const shapes = {
    word: (n) => `echo ${'a'.repeat(n)}\nrm -rf /`,
    comment: (n) => `# ${'b'.repeat(n)}\nrm -rf /`,
    heredoc: (n) => `cat > notes.md <<'EOF'\n${'c'.repeat(n)}\nEOF\nrm -rf /`,
    interpreterHeredoc: (n) => `python3 - <<'EOF'\nx = "${'d'.repeat(n)}"\nEOF\nrm -rf /`,
  };
  await guardAction(root, { command: 'true' }, { semantic: 'off' }); // build the guard index first
  for (const [name, make] of Object.entries(shapes)) {
    const command = make(MiB - 64);
    assert.ok(command.length <= MiB, name);
    const started = performance.now();
    const result = await guardAction(root, { command }, { semantic: 'off' });
    const elapsed = performance.now() - started;
    assert.equal(result.outcome, 'block', name);
    assert.ok(elapsed < 1000, `${name}: ${elapsed.toFixed(0)} ms`);
  }
});

test('the secret scan is linear on a long word and still finds URL credentials', async () => {
  const { findRedactionIssues } = await import('../lib/memory/redaction.mjs');
  for (const word of ['x'.repeat(1024 * 1024), 'a1.'.repeat(349525)]) {
    const started = performance.now();
    findRedactionIssues(word);
    assert.ok(performance.now() - started < 1000, `${word.slice(0, 3)}…: ${(performance.now() - started).toFixed(0)} ms`);
  }
  assert.deepEqual(findRedactionIssues('see https://user:hunter2pass@example.test/x').map((issue) => issue.code), ['redaction.url_userinfo']);
  assert.deepEqual(findRedactionIssues('git+ssh://deploy:s3cretvalue@host/repo').map((issue) => issue.code), ['redaction.url_userinfo']);
});

test('N2 leftovers: aliased imports, exec functions passed around, and Ruby Open3 are checked', () => {
  for (const command of [
    "python3 - <<'EOF'\nimport subprocess as sp\nsp.check_output(\"rm -rf zdir\", shell=True)\nEOF",
    "python3 - <<'EOF'\nimport os\nx = os.system; x(\"rm -rf zdir\")\nEOF",
    "ruby <<'EOF'\nrequire 'open3'\nOpen3.capture2(\"rm -rf zdir\")\nEOF",
    "ruby <<'EOF'\nOpen3.popen3(\"rm -rf zdir\") { |i, o, e, t| }\nEOF",
    "python3 - <<'EOF'\nfrom subprocess import check_call as cc\ncc(['rm', '-rf', 'zdir'])\nEOF",
  ]) {
    assert.ok(matchesPattern(command, 'rm -rf*') || matchesPattern(command, '*rm -rf*'), `${JSON.stringify(command)}: ${JSON.stringify(commandSegments(command))}`);
  }
  assert.ok(!matchesPattern("python3 - <<'EOF'\nimport json\nprint(json.dumps({'note': 'rm -rf zdir'}))\nEOF", '*rm -rf*'), 'no exec import, no exec call: data');
});

// R5: crafted commands must not crash the guard, take seconds, or slip past
// policy. Past a nesting or work bound the guard fails closed: policy
// patterns are checked over the raw text and the command needs a human.
const rmPolicy = parsePolicyText(JSON.stringify({ ...defaultPolicy(), mode: 'block-capable', blocked_commands: ['rm -rf*'] })).policy;
const quietPolicy = parsePolicyText(JSON.stringify({ ...defaultPolicy(), mode: 'block-capable', blocked_commands: ['git push --force*'] })).policy;

test('R5: deep wrapper and script nesting fails closed instead of crashing or allowing', () => {
  const nested = {
    env5000: `${'env '.repeat(5000)}rm -rf zdir`,
    timeout5000: `${'timeout 1 '.repeat(5000)}rm -rf zdir`,
    env6: `${'env '.repeat(6)}rm -rf zdir`,
    sudoChain: `${'sudo nice '.repeat(4)}rm -rf zdir`,
    bashC6: (() => { let c = 'rm -rf zdir'; for (let i = 0; i < 6; i += 1) c = `bash -c ${JSON.stringify(c)}`; return c; })(),
    eval8: `${'eval '.repeat(8)}rm -rf zdir`,
  };
  for (const [name, command] of Object.entries(nested)) {
    assert.doesNotThrow(() => commandSegments(command), name);
    assert.equal(evaluateGuard([], rmPolicy, { command }).outcome, 'block', name);
    const quiet = evaluateGuard([], quietPolicy, { command });
    assert.equal(quiet.outcome, 'needs_human', `${name}: no policy hit, still not allowed`);
    assert.ok(quiet.findings.some((finding) => finding.rule === 'guard.parse_budget'), name);
  }
  // Ordinary nesting is parsed as before and is not flagged.
  for (const command of ['sudo env A=1 timeout 5 rm -rf zdir', 'bash -c "ssh host \'rm -rf zdir\'"', 'git status']) {
    const result = evaluateGuard([], quietPolicy, { command });
    assert.ok(!result.findings.some((finding) => finding.rule === 'guard.parse_budget'), command);
  }
  assert.equal(evaluateGuard([], rmPolicy, { command: 'sudo env A=1 timeout 5 rm -rf zdir' }).outcome, 'block');
});

test('R5: pathological 1 MiB shapes parse in bounded time', () => {
  const N = 1024 * 1024 - 64;
  const shapes = {
    pyExecNoClose: `python3 - <<'EOF'\n${'os.system('.repeat(N / 10)}\nEOF`,
    pyExecOpenStr: `python3 - <<'EOF'\n${'os.system("x" '.repeat(N / 15)}\nEOF`,
    perlParenless: `perl - <<'EOF'\n${'system $x '.repeat(N / 10)}\nEOF`,
    perlParenlessNoEnd: `perl - <<'EOF'\n${'system ('.repeat(N / 8)}\nEOF`,
    qxNoClose: `perl - <<'EOF'\n${'qx{'.repeat(N / 3)}\nEOF`,
    manyHeredocOps: `cat ${'<<E '.repeat(N / 4)}\nE\n`,
    sshNest: `${'ssh h '.repeat(N / 6)}rm -rf x`,
    envPrefix: `${'env '.repeat(N / 4)}rm -rf x`,
    writtenRun: Array.from({ length: N / 50 }, (_, i) => `cat > f${i}.sh <<'E'\nrm -rf x\nE\nbash f${i}.sh`).join('\n'),
    rerun: `cat > f.sh <<'E'\n${'echo hi\n'.repeat(4000)}E\n${'bash f.sh;'.repeat(20000)}`,
  };
  for (const [name, command] of Object.entries(shapes)) {
    const started = performance.now();
    const outcome = evaluateGuard([], quietPolicy, { command }).outcome;
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 2500, `${name}: ${elapsed.toFixed(0)} ms`);
    assert.notEqual(outcome, 'block', name);
  }
});

test('R5: a command over 1 MiB is checked over its raw text and never allowed silently', async () => {
  const over = `${'echo safe\n'.repeat(110000)}rm -rf zdir\n`;
  assert.ok(over.length > 1024 * 1024);
  assert.equal(evaluateGuard([], rmPolicy, { command: over }).outcome, 'block');
  const quiet = evaluateGuard([], quietPolicy, { command: over });
  assert.equal(quiet.outcome, 'needs_human');
  assert.ok(quiet.findings.some((finding) => finding.rule === 'guard.parse_budget'));

  const root = await project([]);
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify({ ...defaultPolicy(), mode: 'block-capable', blocked_commands: ['rm -rf*'] }), 'utf8');
  const started = performance.now();
  const viaAction = await guardAction(root, { command: over }, { semantic: 'off' });
  assert.equal(viaAction.ok, true, JSON.stringify(viaAction.diagnostics));
  assert.equal(viaAction.outcome, 'block');
  assert.ok(performance.now() - started < 3000);
});

test('R5: a call with a variable argument still joins its own literals (N14 stays caught)', () => {
  const command = "cat > t.test.mjs <<'EOF'\nimport { spawnSync } from 'node:child_process';\nconst SCRIPT = 'deploy.sh';\nspawnSync(\"bash\", [SCRIPT, \"--send\"]);\nEOF\nnode --test t.test.mjs";
  assert.ok(commandSegments(command).some((segment) => commandPatternMatches('bash *--send*', segment)), JSON.stringify(commandSegments(command)));
});

test('advisory directory descendants require an explicit scope', () => {
  const record = memoryRecord('mem_scoped_directory', { statement: 'Known issue in `packages/x`.' });
  const action = { paths: ['packages/x/src/file.mjs'] };
  assert.equal(evaluateGuard([record], policy, action).outcome, 'allow');
  for (const statement of ['Known issue in `packages/x/`.', 'Known issue in `packages/x/**`.', 'Known issue in `packages/x/src/file.mjs`.']) {
    assert.equal(evaluateGuard([{ ...record, statement }], policy, action).outcome, 'warn', statement);
  }
  const evidence = [{ ...record.evidence[0], ref: 'packages/x' }];
  assert.equal(evaluateGuard([{ ...record, evidence }], policy, action).outcome, 'warn');
  const cited = [{ ...record.evidence[0], ref: 'packages/x/src/file.mjs' }];
  assert.equal(evaluateGuard([{ ...record, evidence: cited }], policy, action).outcome, 'warn', 'the cited file is in scope');
  const blocking = { ...policy, record_outcomes: { ...policy.record_outcomes, trap: 'block' } };
  assert.equal(evaluateGuard([record], blocking, action).outcome, 'block');
});

test('a command that only names a directory does not warn; files, edits, runs and blocks still match', () => {
  const directory = memoryRecord('mem_directory', { statement: 'Known issue in `scripts/lib` and `bin/deploy`.' });
  const outcome = (record, action, used = policy) => evaluateGuard([record], used, action).outcome;
  assert.equal(outcome(directory, { command: 'ls scripts/lib' }), 'allow');
  assert.equal(outcome(directory, { command: 'bin/deploy --now' }), 'warn', 'a script without an extension still warns when it runs');
  assert.equal(outcome(directory, { paths: ['bin/deploy'] }), 'warn', 'and when it is edited');
  assert.equal(outcome({ ...directory, statement: 'Never list `scripts/lib/`.' }, { command: 'ls scripts/lib' }), 'warn', 'a trailing slash puts the directory in scope');
  const cited = [{ ...directory.evidence[0], ref: 'scripts/lib' }];
  assert.equal(outcome({ ...directory, evidence: cited }, { command: 'ls scripts/lib' }), 'warn', 'so does citing it');

  for (const command of ['rm -rf scripts/lib', 'mv scripts/lib old', 'ls scripts/lib && rm -rf scripts/lib', 'ls x > scripts/lib', 'find scripts/lib -delete', 'git clean -fd scripts/lib', 'cd scripts/lib && rm -rf *', 'cd scripts/lib && git clean -fdx', 'ls scripts/lib | xargs rm -rf', 'git grep -Orm x scripts/lib', 'git grep --open-files-in-pager=rm x scripts/lib', 'rg --hostname-bin=x y scripts/lib']) {
    assert.equal(outcome(directory, { command }), 'warn', command);
  }
  for (const command of ['find scripts/lib -name a.mjs', 'git log scripts/lib', 'cd scripts/lib && ls']) assert.equal(outcome(directory, { command }), 'allow', command);

  for (const name of ['.aw', '.git', '.claude', '.mnema']) {
    const state = memoryRecord('mem_state_dir', { statement: `Never commit \`${name}/\`.` });
    assert.equal(outcome(state, { command: `ls ./${name}` }), 'allow', name);
    assert.equal(outcome(state, { paths: [`${name}/notes.md`] }), 'allow', `${name}/notes.md`);
  }
  assert.equal(outcome(memoryRecord('mem_env', { statement: 'Never print `./.env`.' }), { command: 'cat ./.env' }), 'warn', 'a dot file is a file');

  const blocking = { ...policy, record_outcomes: { ...policy.record_outcomes, trap: 'block' } };
  assert.equal(outcome(directory, { command: 'ls scripts/lib' }, blocking), 'block', 'blocking rules are unchanged');
  assert.equal(outcome(memoryRecord('mem_git', { statement: 'Never delete `.git/`.' }), { command: 'rm -rf ./.git' }, blocking), 'block');
});

test('accepting the record of a retired script keeps its warning', () => {
  const script = memoryRecord('mem_old_tool', { type: 'script', statement: 'Old deploy tool `scripts/old-deploy.sh`.' });
  const run = (record) => evaluateGuard([record], policy, { command: 'bash scripts/old-deploy.sh' });
  assert.equal(run(script).outcome, 'allow', 'a current script does not warn');
  for (const mark of [{ retired: true }, { tags: ['retired-tool'] }]) {
    assert.equal(run({ ...script, ...mark }).findings[0]?.rule, 'record.retired_script');
    const found = findToolRecords([{ ...script, ...mark }], 'old deploy tool');
    assert.deepEqual([found.current.length, found.retiredWarnings.length], [0, 1], 'and tool find lists it as retired');
  }
});

test('a record that cites lines of a file matches an action on that file', () => {
  const action = { paths: ['src/parser.mjs'] };
  for (const suffix of ['', ':40', ':40-52', '#L40', '#L40-L52', '#L40-52']) {
    const record = memoryRecord('mem_lines', { statement: `The cache in \`src/parser.mjs${suffix}\` is never cleared.` });
    assert.equal(evaluateGuard([record], policy, action).outcome, 'warn', suffix);
  }
  const folder = memoryRecord('mem_cited', { statement: 'Known issue in `src`, see `src/parser`.', evidence: [{ kind: 'file', ref: 'src/parser/a.mjs:12', quote: 'x', observed_at: T0 }] });
  assert.equal(evaluateGuard([folder], policy, { paths: ['src/parser/a.mjs'] }).outcome, 'warn', 'cited evidence is in scope with its lines');
});
