import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const skill = new URL('../.claude/skills/pr-page/', import.meta.url).pathname;
const jq = spawnSync('sh', ['-c', 'command -v jq'], { encoding: 'utf8' }).stdout.trim();

// A fake gh that answers `gh api repos/<repo>/<path> [--jq <expr>]` from the JSON of <path> in api, through the real jq
// when there is an expression, prints a hint on stderr as gh does, and fails with 404 for a path it doesn't know.
function sandbox(name, api) {
  const dir = mkdtempSync(join(tmpdir(), 'pr-page-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  symlinkSync(jq, join(bin, 'jq'));
  for (const [path, json] of Object.entries(api)) {
    const file = join(dir, 'api/repos/Bending-Forks/gotion', `${path}.json`);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, JSON.stringify(json));
  }
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env bash
[[ $1 == api ]] || exit 1
f="${dir}/api/$2.json"; expr=
shift 2
while (( $# )); do [[ $1 == --jq ]] && { expr=$2; shift; }; shift; done
echo 'hint: if you need to wait for this pull request, use gh event listen' >&2
[[ -f $f ]] || { echo 'gh: Not Found (HTTP 404)' >&2; exit 1; }
if [[ -n $expr ]]; then jq -r "$expr" "$f"; else cat "$f"; fi
`);
  chmodSync(join(bin, 'gh'), 0o755);
  return (n = '7', env = {}) =>
    spawnSync('bash', [join(skill, name), n], { cwd: dir, encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, ...env } });
}

// sources.sh on pull request 7, with its commits and files.
const sources = (pr = {}, commits = [], files = []) => sandbox('sources.sh', {
  'pulls/7': { number: 7, body: 'Why.', head: { ref: 'feat/x' }, base: { ref: 'main' }, ...pr },
  'pulls/7/commits': commits,
  'pulls/7/files': files,
});

const commit = (sha, message) => ({ sha, commit: { message } });
const file = (filename, patch, { status = 'modified', additions = 1, deletions = 0 } = {}) =>
  ({ filename, status, additions, deletions, ...(patch === null ? {} : { patch }) });

test('sources.sh prints the description with the branches, the full message of each commit and the patch of each file', () => {
  const run = sources({}, [commit('abcdef1234567890', 'feat: a\n\nLonger body.')], [file('src/a.go', '@@ -1 +1 @@\n+x')]);
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `==> description of #7, feat/x into main <==

Why.

==> commit abcdef1 <==

feat: a

Longer body.

==> diff of src/a.go (modified, +1 −0) <==

@@ -1 +1 @@
+x
`);
});

test('sources.sh says so when the pull request has no description', () => {
  const r = sources({ body: null })();
  assert.equal(r.stdout, '==> description of #7, feat/x into main <==\n\n(none)\n');
});

test('sources.sh leaves out lock files, wherever they are', () => {
  const r = sources({}, [], [file('package-lock.json', '+a'), file('services/account/go.sum', '+b'), file('go.work.sum', '+c')])();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.match(/\(lock file, left out\)/g)?.length, 3);
  assert.doesNotMatch(r.stdout, /^\+[abc]$/m);
});

test('sources.sh prints a patch as long as the limit and leaves out a longer one with its length', () => {
  const run = sources({}, [], [file('short.md', '+1\n+2'), file('long.md', '+1\n+2\n+3')]);
  const r = run('7', { MAX_PATCH_LINES: '2' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /==> diff of short\.md \(modified, \+1 −0\) <==\n\n\+1\n\+2\n/);
  assert.match(r.stdout, /==> diff of long\.md \(modified, \+1 −0\) <==\n\n\(patch of 3 lines, left out: read it with git diff if the text needs it\)\n/);
});

test('sources.sh says so when GitHub gives no patch for a file', () => {
  const r = sources({}, [], [file('logo.png', null, { status: 'added', additions: 0 })])();
  assert.match(r.stdout, /==> diff of logo\.png \(added, \+0 −0\) <==\n\n\(no patch: binary, or too large for the API\)\n/);
});

test('sources.sh keeps the hints of gh out of the output when it succeeds', () => {
  const r = sources()();
  assert.equal(r.status, 0);
  assert.equal(r.stderr, '');
});

test('sources.sh fails with the error of gh when a call fails', () => {
  const r = sources()('8');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Not Found \(HTTP 404\)/);
  assert.equal(r.stdout, '');
});

// facts.sh on pull request 7, with one commit that touches one file.
const facts = () => {
  const touched = [{ filename: 'src/a.go', additions: 3, deletions: 1 }];
  return sandbox('facts.sh', {
    'pulls/7/files': touched,
    'pulls/7/commits': [{ sha: 'abcdef1234567890' }],
    'commits/abcdef1234567890': { sha: 'abcdef1234567890', commit: { message: 'feat: change main.go\n\nBody.' }, files: touched },
  });
};

test('facts.sh prints the body of the page with the files and lines of the pull request and of each commit', () => {
  const r = facts()();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `## Riassunto

_(riassunto)_

## File toccati

1 file, +3 −1

| File | + | − |
| --- | --- | --- |
| \`src/a.go\` | 3 | 1 |

## Commit

### \`abcdef1\` feat: change \`main.go\`

_(descrizione)_

1 file, +3 −1: \`src/a.go\` (+3 −1)
`);
});

test('facts.sh keeps the hints of gh out of the output when it succeeds', () => {
  const r = facts()();
  assert.equal(r.status, 0);
  assert.equal(r.stderr, '');
});

test('facts.sh fails with the error of gh when a call fails', () => {
  const r = facts()('8');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Not Found \(HTTP 404\)/);
});
