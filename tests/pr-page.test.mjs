import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const script = new URL('../.claude/skills/pr-page/sources.sh', import.meta.url).pathname;
const jq = spawnSync('sh', ['-c', 'command -v jq'], { encoding: 'utf8' }).stdout.trim();

// A fake gh that answers `gh api repos/<repo>/<path> ... --jq <expr>` from api/repos/<repo>/<path>.json through the real
// jq, prints a hint on stderr as gh does, and fails with 404 for a path it has no file for.
function sandbox(pr = {}, commits = [], files = []) {
  const dir = mkdtempSync(join(tmpdir(), 'pr-page-'));
  const bin = join(dir, 'bin');
  const api = join(dir, 'api/repos/Bending-Forks/gotion/pulls');
  mkdirSync(bin);
  mkdirSync(join(api, '7'), { recursive: true });
  symlinkSync(jq, join(bin, 'jq'));
  writeFileSync(join(api, '7.json'), JSON.stringify({ number: 7, body: 'Why.', head: { ref: 'feat/x' }, base: { ref: 'main' }, ...pr }));
  writeFileSync(join(api, '7/commits.json'), JSON.stringify(commits));
  writeFileSync(join(api, '7/files.json'), JSON.stringify(files));
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env bash
[[ $1 == api ]] || exit 1
f="${dir}/api/$2.json"; expr=
shift 2
while (( $# )); do [[ $1 == --jq ]] && { expr=$2; shift; }; shift; done
echo 'hint: if you need to wait for this pull request, use gh event listen' >&2
[[ -f $f ]] || { echo 'gh: Not Found (HTTP 404)' >&2; exit 1; }
jq -r "$expr" "$f"
`);
  chmodSync(join(bin, 'gh'), 0o755);
  return (n = '7', env = {}) =>
    spawnSync('bash', [script, n], { cwd: dir, encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, ...env } });
}

const commit = (sha, message) => ({ sha, commit: { message } });
const file = (filename, patch, { status = 'modified', additions = 1, deletions = 0 } = {}) =>
  ({ filename, status, additions, deletions, ...(patch === null ? {} : { patch }) });

test('prints the description with the branches, the full message of each commit and the patch of each file', () => {
  const run = sandbox({}, [commit('abcdef1234567890', 'feat: a\n\nLonger body.')], [file('src/a.go', '@@ -1 +1 @@\n+x')]);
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

test('says so when the pull request has no description', () => {
  const r = sandbox({ body: null })();
  assert.equal(r.stdout, '==> description of #7, feat/x into main <==\n\n(none)\n');
});

test('leaves out lock files, wherever they are', () => {
  const r = sandbox({}, [], [file('package-lock.json', '+a'), file('services/account/go.sum', '+b'), file('go.work.sum', '+c')])();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.match(/\(lock file, left out\)/g)?.length, 3);
  assert.doesNotMatch(r.stdout, /^\+[abc]$/m);
});

test('prints a patch as long as the limit and leaves out a longer one with its length', () => {
  const run = sandbox({}, [], [file('short.md', '+1\n+2'), file('long.md', '+1\n+2\n+3')]);
  const r = run('7', { MAX_PATCH_LINES: '2' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /==> diff of short\.md \(modified, \+1 −0\) <==\n\n\+1\n\+2\n/);
  assert.match(r.stdout, /==> diff of long\.md \(modified, \+1 −0\) <==\n\n\(patch of 3 lines, left out: read it with git diff if the text needs it\)\n/);
});

test('says so when GitHub gives no patch for a file', () => {
  const r = sandbox({}, [], [file('logo.png', null, { status: 'added', additions: 0 })])();
  assert.match(r.stdout, /==> diff of logo\.png \(added, \+0 −0\) <==\n\n\(no patch: binary, or too large for the API\)\n/);
});

test('keeps the hints of gh out of the output when it succeeds', () => {
  const r = sandbox()();
  assert.equal(r.status, 0);
  assert.equal(r.stderr, '');
});

test('fails with the error of gh when a call fails', () => {
  const r = sandbox()('8');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Not Found \(HTTP 404\)/);
  assert.equal(r.stdout, '');
});
