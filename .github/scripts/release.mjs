// Works out the next release of a service or of the client from its Conventional Commits, for the release job of ci.yml. Each one is versioned on its own: its releases are the tags <name>/v<version>, and the commits that count are those since the last one that touch what its image is built from. A feature makes a minor release, a fix or a performance improvement a patch, a breaking change (a ! after the type, or a BREAKING CHANGE: footer) a major one, or a minor one while the major is 0; the other types make none. The first release is 0.1.0.
// node release.mjs DIR NOTES writes the changelog of the release into NOTES and prints name=, version= and tag= for $GITHUB_OUTPUT; with nothing to release it prints nothing.
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { modules } from './changes.mjs';

const TITLE = /^(\w+)(?:\(([^)]*)\))?(!)?: (.+)$/;
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

function parse({ sha, title, body }) {
  const [, type, scope, bang, description] = title.match(TITLE) ?? [];
  const breaking = Boolean(bang) || /^BREAKING[ -]CHANGE: /m.test(body);
  return { sha, type, scope, description, breaking };
}

// What the image of DIR is built from: its folder, the packages of its language, and services/go.Dockerfile for a Go service, which has no Dockerfile of its own
export function paths(dir, root = '.') {
  const all = modules(root);
  const lang = all.find((m) => m.dir === dir).lang;
  const packages = all.filter((m) => m.lang === lang && m.dir.startsWith('packages/')).map((m) => `${m.dir}/`);
  return [`${dir}/`, ...packages, ...(existsSync(`${root}/${dir}/Dockerfile`) ? [] : ['services/go.Dockerfile'])];
}

// The highest version among the tags <name>/v<version>
export function latest(tags) {
  const versions = tags.map((tag) => tag.replace(/^.*\/v/, '').match(SEMVER)).filter(Boolean).map((m) => m.slice(1).map(Number));
  versions.sort((a, b) => b[0] - a[0] || b[1] - a[1] || b[2] - a[2]);
  return versions.length ? versions[0].join('.') : null;
}

// The version after previous for these commits, or null if none of them makes a release
export function bump(previous, commits) {
  const parsed = commits.map(parse);
  const level = Math.max(0, ...parsed.map((c) => (c.breaking ? 3 : c.type === 'feat' ? 2 : ['fix', 'perf'].includes(c.type) ? 1 : 0)));
  if (level === 0) return null;
  if (previous === null) return '0.1.0';
  const [major, minor, patch] = previous.split('.').map(Number);
  if (level === 3 && major > 0) return `${major + 1}.0.0`;
  if (level >= 2) return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

export function changelog(commits) {
  const parsed = commits.map(parse);
  const sections = [
    ['Breaking changes', parsed.filter((c) => c.breaking)],
    ['Features', parsed.filter((c) => !c.breaking && c.type === 'feat')],
    ['Fixes', parsed.filter((c) => !c.breaking && ['fix', 'perf'].includes(c.type))],
  ];
  return sections
    .filter(([, list]) => list.length)
    .map(([heading, list]) => `## ${heading}\n\n${list.map((c) => `- ${c.scope ? `${c.scope}: ` : ''}${c.description} (${c.sha.slice(0, 7)})`).join('\n')}\n`)
    .join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [dir, notes] = process.argv.slice(2);
  const name = basename(dir);
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
  const previous = latest(git('tag', '--list', `${name}/v*`).split('\n').filter(Boolean));
  const since = previous ? [`${name}/v${previous}..HEAD`] : ['HEAD'];
  // Fields split by the unit separator, commits by the record separator, which no title or body holds
  const commits = git('log', '--format=%H%x1f%s%x1f%b%x1e', ...since, '--', ...paths(dir))
    .split('\x1e')
    .map((record) => record.trim())
    .filter(Boolean)
    .map((record) => {
      const [sha, title, body] = record.split('\x1f');
      return { sha, title, body };
    })
    .reverse();
  const version = bump(previous, commits);
  if (version) {
    writeFileSync(notes, changelog(commits));
    console.log(`name=${name}\nversion=${version}\ntag=${name}/v${version}`);
  }
}
