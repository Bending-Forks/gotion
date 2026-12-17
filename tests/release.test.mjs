import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bump, changelog, latest, paths, releaseAs } from '../.github/scripts/release.mjs';

const commit = (title, body = '', sha = 'abcdef1234567890') => ({ sha, title, body });

test('the first release is 0.1.0, once a feature or a fix touches the image', () => {
  assert.equal(bump(null, [commit('feat(account): register a user')]), '0.1.0');
  assert.equal(bump(null, [commit('fix: refuse an empty name')]), '0.1.0');
  assert.equal(bump(null, [commit('docs: explain the release')]), null);
  assert.equal(bump(null, []), null);
});

test('a feature makes a minor release, a fix or a performance improvement a patch, any other type none', () => {
  assert.equal(bump('0.1.0', [commit('fix(gateway): bound each request')]), '0.1.1');
  assert.equal(bump('0.1.0', [commit('perf: index the sequence')]), '0.1.1');
  assert.equal(bump('0.1.3', [commit('fix: a'), commit('feat: b')]), '0.2.0');
  assert.equal(bump('1.4.2', [commit('chore(deps): update grpc'), commit('test: cover it'), commit('refactor: split it')]), null);
});

test('a breaking change makes a major release, or a minor one while the major is 0', () => {
  assert.equal(bump('1.4.2', [commit('feat(api)!: drop version 1 of the query')]), '2.0.0');
  assert.equal(bump('1.4.2', [commit('fix: rename the field', 'Why.\n\nBREAKING CHANGE: the field is now name')]), '2.0.0');
  assert.equal(bump('1.4.2', [commit('refactor!: move the topic')]), '2.0.0');
  assert.equal(bump('0.3.1', [commit('feat!: drop version 1 of the query')]), '0.4.0');
  assert.equal(bump('1.4.2', [commit('fix: mention a BREAKING CHANGE: in passing')]), '1.4.3');
  assert.equal(bump('1.4.2', [commit('fix: explain the footer', 'An example:\n\nBREAKING CHANGE: the field is now name\n\nRefs: #12')]), '1.4.3');
  assert.equal(bump('1.4.2', [commit('docs: show the footer', 'For example:\n\n```\nBREAKING CHANGE: the field is now name\n```')]), null);
  assert.equal(bump('1.4.2', [commit('docs: show the footers', 'For example:\n\n```\nfix: rename the field\n\nRefs: #12\nBREAKING CHANGE: the field is now name\n```')]), null);
  assert.equal(bump('1.4.2', [commit('fix: rename the field', 'Why.\n\nRefs: #12\nBREAKING CHANGE: the field is now name')]), '2.0.0');
});

test('a Release-As footer sets the next version, if higher than the last one, whatever the type of the commit', () => {
  assert.equal(releaseAs('0.26.0', [commit('ci: release with a footer', 'Why.\n\nRelease-As: 1.0.0'), commit('docs: explain it')]), '1.0.0');
  assert.equal(releaseAs(null, [commit('chore: mark the delivery', 'release-as: 1.0.0')]), '1.0.0');
  assert.equal(releaseAs('0.1.0', [commit('chore: a', 'Release-As: 0.5.0'), commit('chore: b', 'Release-As: 1.0.0')]), '1.0.0');
  assert.equal(releaseAs('0.1.0', [commit('docs: show the footer', 'For example:\n\n```\nRelease-As: 1.0.0\n```')]), null);
  assert.equal(releaseAs('0.1.0', [commit('docs: explain it', 'Release-As: 1.0.0\n\nis how a release gets a version')]), null);
  assert.equal(releaseAs('0.1.0', [commit('docs: mention Release-As: 1.0.0 in passing')]), null);
  assert.equal(releaseAs('0.1.0', []), null);
  assert.throws(() => releaseAs('1.0.0', [commit('chore: again', 'Release-As: 1.0.0')]), /1\.0\.0/);
  assert.throws(() => releaseAs('1.2.0', [commit('chore: back', 'Release-As: 1.1.9')]), /1\.1\.9/);
  assert.throws(() => releaseAs('0.1.0', [commit('chore: short', 'Release-As: 1.0')]), /1\.0/);
});

test('the last release is the highest version among the tags of the service', () => {
  assert.equal(latest(['account/v0.2.0', 'account/v0.10.0', 'account/v0.9.1', 'account/vnext']), '0.10.0');
  assert.equal(latest(['account/v1.0.0', 'account/v0.12.4']), '1.0.0');
  assert.equal(latest([]), null);
});

test('the changelog lists the breaking changes, the features and the fixes, with the scope and the commit', () => {
  const notes = changelog([
    commit('fix(gateway): bound each request', '', '1111111aaaa'),
    commit('docs: explain the release', '', '2222222bbbb'),
    commit('feat: compose the directory', '', '3333333cccc'),
    commit('feat(api)!: drop version 1', '', '4444444dddd'),
    commit('perf(crdt): index the sequence', '', '5555555eeee'),
  ]);
  assert.equal(notes, `## Breaking changes

- api: drop version 1 (4444444)

## Features

- compose the directory (3333333)

## Fixes

- gateway: bound each request (1111111)
- crdt: index the sequence (5555555)
`);
});

test('an image is built from its folder, the packages of its language and the files that language shares', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const account = paths('services/account', root);
  assert.deepEqual(account.slice(0, 2), ['services/account/', 'packages/chassis/']);
  assert.ok(['go.work.sum', ':(glob)services/*/go.*', 'services/go.Dockerfile', '.dockerignore', '.github/actions/image/'].every((path) => account.includes(path)));
  assert.ok(!account.includes('package-lock.json'));
  const web = paths('client/web', root);
  assert.deepEqual(web.slice(0, 2), ['client/web/', 'packages/crdt/']);
  assert.ok(['package-lock.json', ':(glob)*/*/package.json', '.github/actions/image/'].every((path) => web.includes(path)));
  assert.ok(!web.includes('go.work.sum'));
});

test('release.mjs releases the commits since the last tag that touch the image, or the version of a Release-As footer, and nothing without either', () => {
  const dir = mkdtempSync(join(tmpdir(), 'release-'));
  // Outside the repository, so no commit takes it along
  const notes = join(mkdtempSync(join(tmpdir(), 'notes-')), 'notes.md');
  const git = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  const change = (file, title, content = title, body = '') => {
    mkdirSync(join(dir, file, '..'), { recursive: true });
    writeFileSync(join(dir, file), content);
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-qm', title, ...(body ? ['-m', body] : []));
  };
  const release = () => spawnSync('node', [fileURLToPath(new URL('../.github/scripts/release.mjs', import.meta.url)), 'services/account', notes], { cwd: dir, encoding: 'utf8' });
  git('init', '-q');
  writeFileSync(join(dir, 'package.json'), '{"workspaces": []}');
  change('go.work', 'build: join the modules', 'use (\n\t./packages/chassis\n\t./services/account\n)\n');
  change('services/account/main.go', 'feat(account): register a user');
  git('tag', 'account/v0.1.0');
  change('packages/chassis/server.go', 'fix(chassis): stop on SIGTERM');
  change('services/discussion/main.go', 'feat(discussion): post a comment');
  change('services/account/main_test.go', 'test(account): cover registration');
  const out = release();
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, 'name=account\nversion=0.1.1\ntag=account/v0.1.1\n');
  assert.equal(readFileSync(notes, 'utf8'), `## Fixes\n\n- chassis: stop on SIGTERM (${git('rev-parse', '--short=7', 'HEAD~2').stdout.trim()})\n`);
  // A rerun after the job created the tag works out the same release, to finish it
  git('tag', 'account/v0.1.1');
  assert.equal(release().stdout, 'name=account\nversion=0.1.1\ntag=account/v0.1.1\n');
  change('services/account/main_test.go', 'test(account): cover the errors', 'more');
  const none = release();
  assert.equal(none.status, 0, none.stderr);
  assert.equal(none.stdout, '');
  // A fix to a dependency that touches only the checksums of the workspace changes the image too
  change('go.work.sum', 'fix(deps): update x/net');
  assert.equal(release().stdout, 'name=account\nversion=0.1.2\ntag=account/v0.1.2\n');
  // A rerun of the job of 0.1.1 once 0.1.2 is out still finishes 0.1.1
  git('tag', 'account/v0.1.2');
  git('checkout', '-q', 'account/v0.1.1');
  assert.equal(release().stdout, 'name=account\nversion=0.1.1\ntag=account/v0.1.1\n');
  assert.match(readFileSync(notes, 'utf8'), /chassis: stop on SIGTERM/);
  // A Release-As footer on a commit outside the image sets the version once; the next release follows the commits again
  git('checkout', '-q', '-');
  change('docs/release.md', 'docs: mark the delivered version', 'x', 'Release-As: 1.0.0');
  assert.equal(release().stdout, 'name=account\nversion=1.0.0\ntag=account/v1.0.0\n');
  git('tag', 'account/v1.0.0');
  change('services/account/main.go', 'feat(account): rename a user');
  assert.equal(release().stdout, 'name=account\nversion=1.1.0\ntag=account/v1.1.0\n');
});
