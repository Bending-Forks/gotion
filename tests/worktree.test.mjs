import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/new-worktree.sh', import.meta.url));

// A folder with an origin, a clone of it named gotion that holds the script, as the main checkout does, and a seed clone
// that pushes to origin. PATH has fake npm and gh, and git reads no configuration of the developer's machine.
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'worktree-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const fake = (name, body) => {
    writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  fake('npm', 'exit 0');
  fake('gh', 'echo "$FAKE_PR"');
  writeFileSync(join(dir, 'gitconfig'), '[user]\nname = t\nemail = t@t\n[commit]\ngpgsign = false\n[init]\ndefaultBranch = main\n');
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd, ...args) => {
    const r = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    return { ok: r.status === 0, out: r.stdout.trim() };
  };
  const commit = (cwd, name) => {
    writeFileSync(join(cwd, name), name);
    git(cwd, 'add', name);
    git(cwd, 'commit', '-qm', name);
  };
  git(dir, 'init', '-q', '--bare', 'origin.git');
  git(dir, 'clone', '-q', 'origin.git', 'seed');
  const seed = join(dir, 'seed');
  commit(seed, 'first');
  git(seed, 'push', '-q', 'origin', 'main');
  git(dir, 'clone', '-q', 'origin.git', 'gotion');
  const repo = join(dir, 'gotion');
  mkdirSync(join(repo, 'scripts'));
  copyFileSync(script, join(repo, 'scripts', 'new-worktree.sh'));
  writeFileSync(join(repo, 'CLAUDE.local.md'), 'private');
  return {
    dir, repo, seed, git, commit,
    run(args, extra = {}) {
      return spawnSync('bash', [join(repo, 'scripts', 'new-worktree.sh'), ...args], { cwd: repo, env: { ...env, ...extra }, encoding: 'utf8' });
    },
  };
}

test('links CLAUDE.local.md of the main checkout into the new worktree', () => {
  const s = sandbox();
  const r = s.run(['feat/x']);
  assert.equal(r.status, 0, r.stderr);
  const local = join(s.dir, 'gotion-x', 'CLAUDE.local.md');
  assert.ok(lstatSync(local).isSymbolicLink());
  assert.equal(readlinkSync(local), join(s.repo, 'CLAUDE.local.md'));
});

test('takes the branch of a pull request from its number', () => {
  const s = sandbox();
  s.git(s.seed, 'checkout', '-qb', 'fix/y');
  s.commit(s.seed, 'fix');
  s.git(s.seed, 'push', '-q', 'origin', 'fix/y');
  const r = s.run(['7'], { FAKE_PR: 'fix/y false' });
  assert.equal(r.status, 0, r.stderr);
  const wt = join(s.dir, 'gotion-y');
  assert.equal(s.git(wt, 'branch', '--show-current').out, 'fix/y');
  assert.equal(s.git(wt, 'rev-parse', 'HEAD').out, s.git(s.seed, 'rev-parse', 'fix/y').out);
});

test('stops when the branch of a pull request is not on origin', () => {
  const s = sandbox();
  for (const pr of ['gone/z false', 'main true']) {
    const r = s.run(['8'], { FAKE_PR: pr });
    assert.notEqual(r.status, 0, pr);
    assert.match(r.stderr, /not on origin/, pr);
  }
  assert.ok(!existsSync(join(s.dir, 'gotion-z')));
  assert.ok(!existsSync(join(s.dir, 'gotion-main')));
  assert.ok(!s.git(s.repo, 'rev-parse', '-q', '--verify', 'refs/heads/gone/z').ok);
});

test('brings the local main up to origin/main', () => {
  const s = sandbox();
  s.commit(s.seed, 'second');
  s.git(s.seed, 'push', '-q', 'origin', 'main');
  const r = s.run(['feat/w']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(s.git(s.repo, 'rev-parse', 'main').out, s.git(s.seed, 'rev-parse', 'main').out);
});

test('warns and goes on when the local main cannot fast-forward', () => {
  const s = sandbox();
  s.commit(s.repo, 'local');
  const local = s.git(s.repo, 'rev-parse', 'main').out;
  s.commit(s.seed, 'second');
  s.git(s.seed, 'push', '-q', 'origin', 'main');
  const r = s.run(['feat/v']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /warning: local main /);
  assert.equal(s.git(s.repo, 'rev-parse', 'main').out, local);
  assert.equal(s.git(join(s.dir, 'gotion-v'), 'rev-parse', 'HEAD').out, s.git(s.seed, 'rev-parse', 'main').out);
});

test('warns when the local main has commits that origin/main lacks', () => {
  const s = sandbox();
  s.commit(s.repo, 'local');
  const r = s.run(['feat/u']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /warning: local main /);
});

test('leaves main and the stash alone when a change in the main checkout is in the way', () => {
  const s = sandbox();
  s.git(s.repo, 'config', 'merge.autostash', 'true');
  writeFileSync(join(s.repo, 'first'), 'changed here');
  const local = s.git(s.repo, 'rev-parse', 'main').out;
  writeFileSync(join(s.seed, 'first'), 'changed on origin');
  s.git(s.seed, 'commit', '-qam', 'change');
  s.git(s.seed, 'push', '-q', 'origin', 'main');
  const r = s.run(['feat/t']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /warning: local main /);
  assert.equal(s.git(s.repo, 'rev-parse', 'main').out, local);
  assert.equal(s.git(s.repo, 'stash', 'list').out, '');
});

test('takes the branch from origin when another remote has it too', () => {
  const s = sandbox();
  s.git(s.seed, 'checkout', '-qb', 'fix/s');
  s.commit(s.seed, 'fix');
  s.git(s.seed, 'push', '-q', 'origin', 'fix/s');
  s.git(s.repo, 'remote', 'add', 'other', join(s.dir, 'origin.git'));
  s.git(s.repo, 'fetch', '-q', 'other');
  const r = s.run(['9'], { FAKE_PR: 'fix/s false' });
  assert.equal(r.status, 0, r.stderr);
  const wt = join(s.dir, 'gotion-s');
  assert.equal(s.git(wt, 'rev-parse', '--abbrev-ref', '@{upstream}').out, 'origin/fix/s');
});
