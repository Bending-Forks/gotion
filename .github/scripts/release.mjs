// Works out the next release of a service or of the client from its Conventional Commits, for the release job of ci.yml. Each one is versioned on its own: its releases are the tags <name>/v<version>, and the commits that count are those since the last one that touch what its image is built from. A tag already on the commit is a release the job made before it failed, so a rerun finishes that release, even once later ones exist. A feature makes a minor release, a fix or a performance improvement a patch, a breaking change (a ! after the type, or a BREAKING CHANGE: footer, in the last paragraph of the body) a major one, or a minor one while the major is 0; the other types make none. The first release is 0.1.0. A Release-As: <version> footer on any commit since the last release, whatever it changes, sets the version instead, if higher than the last one.
// node release.mjs DIR NOTES writes the changelog of the release into NOTES and prints name=, version= and tag= for $GITHUB_OUTPUT; with nothing to release it prints nothing.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IMAGES, modules } from './changes.mjs';

const TITLE = /^(\w+)(?:\(([^)]*)\))?(!)?: (.+)$/;
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

function parse({ sha, title, body }) {
  const [, type, scope, bang, description] = title.match(TITLE) ?? [];
  // The footers are the last paragraph outside the code blocks, when it starts with one, such as Refs: #12
  const last = body.replace(/^```[^]*?^```/gm, '').trim().split(/\n\s*\n/).pop();
  const footers = /^(BREAKING CHANGE|[\w-]+)(: | #)/.test(last) ? last : '';
  const breaking = Boolean(bang) || /^BREAKING[ -]CHANGE: /m.test(footers);
  const releaseAs = footers.match(/^Release-As: *(.*)$/im)?.[1].trim();
  return { sha, type, scope, description, breaking, releaseAs };
}

// The files outside the modules that every image of a language copies, as the pathspecs of git log: the workspace with the manifests of all its modules, and the files its images share, as changes.mjs lists them: the Dockerfile the Go services share, the .dockerignore Docker reads and the action of the CI that builds them
const SHARED = {
  go: ['go.work', 'go.work.sum', ':(glob)packages/*/go.*', ':(glob)services/*/go.*', ...IMAGES.go],
  node: ['package.json', 'package-lock.json', ':(glob)*/*/package.json', 'tsconfig.base.json', ...IMAGES.node],
};

// What the image of DIR is built from: its folder, the packages of its language and the files its language shares
export function paths(dir, root = '.') {
  const all = modules(root);
  const lang = all.find((m) => m.dir === dir).lang;
  const packages = all.filter((m) => m.lang === lang && m.dir.startsWith('packages/')).map((m) => `${m.dir}/`);
  return [`${dir}/`, ...packages, ...SHARED[lang]];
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

// The version of the latest Release-As: footer among these commits, whatever they change, or null; it must be higher than previous
export function releaseAs(previous, commits) {
  const version = commits.map(parse).findLast((c) => c.releaseAs)?.releaseAs ?? null;
  if (version && (version === previous || latest([previous, version].filter(Boolean)) !== version)) {
    throw new Error(`Release-As: ${version} is not a version higher than ${previous}`);
  }
  return version;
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
  // A large buffer, since the bodies of the dependency updates since the last release can add up to megabytes
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28 });
  const list = (...args) => git('tag', '--list', `${name}/v*`, ...args).split('\n').filter(Boolean);
  // A tag already on HEAD is a release that a run of this job made before it failed: a rerun finishes that one, even once later releases exist
  const done = list('--points-at', 'HEAD');
  const previous = latest(list(...(done.length ? ['--merged', 'HEAD'] : [])).filter((tag) => !done.includes(tag)));
  const since = previous ? [`${name}/v${previous}..HEAD`] : ['HEAD'];
  // Fields split by the unit separator, commits by the record separator, which no title or body holds
  const log = (...pathspec) =>
    git('log', '--format=%H%x1f%s%x1f%b%x1e', ...since, ...pathspec)
      .split('\x1e')
      .map((record) => record.trim())
      .filter(Boolean)
      .map((record) => {
        const [sha, title, body] = record.split('\x1f');
        return { sha, title, body };
      })
      .reverse();
  const commits = log('--', ...paths(dir));
  // A Release-As: footer counts on any commit, since it names the version of every image
  const version = done.length ? latest(done) : (releaseAs(previous, log()) ?? bump(previous, commits));
  if (version) {
    writeFileSync(notes, changelog(commits));
    console.log(`name=${name}\nversion=${version}\ntag=${name}/v${version}`);
  }
}
