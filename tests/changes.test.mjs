import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deployables, jobs, modules } from '../.github/scripts/changes.mjs';

const repo = [
  { dir: 'packages/chassis', lang: 'go', consumers: [] },
  { dir: 'services/account', lang: 'go', consumers: [] },
  { dir: 'services/discussion', lang: 'go', consumers: [] },
  { dir: 'packages/crdt', lang: 'node', consumers: [] },
  { dir: 'services/editing', lang: 'node', consumers: ['discussion'] },
  { dir: 'client/web', lang: 'node', consumers: [] },
];
const none = { go: [], node: [], images: [], site: false, compose: false, system: false, kubernetes: false };
const images = ['services/account', 'services/discussion', 'services/editing', 'client/web'];
// A pull request that builds an image also starts the whole system, since an image that builds may still fail to start
const started = { ...none, system: true };

test('a change inside one module runs the tests of that module only, and builds its image', () => {
  assert.deepEqual(jobs(['services/account/internal/domain/email.go'], repo), { ...started, go: ['services/account'], images: ['services/account'] });
  assert.deepEqual(jobs(['client/web/src/main.tsx'], repo), { ...started, node: ['client/web'], images: ['client/web'] });
});

test('a change in a package runs the tests of every module in its language, and builds their images', () => {
  assert.deepEqual(jobs(['packages/chassis/outbox/outbox.go'], repo), { ...started, go: ['packages/chassis', 'services/account', 'services/discussion'], images: ['services/account', 'services/discussion'] });
  assert.deepEqual(jobs(['packages/crdt/src/sequence.ts'], repo), { ...started, node: ['packages/crdt', 'services/editing', 'client/web'], images: ['services/editing', 'client/web'] });
});

test('a change in a file that the images share builds them and starts the system without testing the modules', () => {
  assert.deepEqual(jobs(['services/go.Dockerfile'], repo), { ...started, images: ['services/account', 'services/discussion'] });
  assert.deepEqual(jobs(['services/go.Dockerfile.dockerignore'], repo), { ...started, images: ['services/account', 'services/discussion'] });
  assert.deepEqual(jobs(['.dockerignore'], repo), { ...started, images });
  assert.deepEqual(jobs(['.github/actions/image/action.yml'], repo), { ...started, images, kubernetes: true });
});

test('a change in the manifests of one module builds every image of its language, which copies them all', () => {
  assert.deepEqual(jobs(['services/account/go.mod'], repo), { ...started, go: ['services/account'], images: ['services/account', 'services/discussion'] });
  assert.deepEqual(jobs(['packages/chassis/go.sum'], repo).images, ['services/account', 'services/discussion']);
  assert.deepEqual(jobs(['services/editing/package.json'], repo), { ...started, node: ['services/editing'], images: ['services/editing', 'client/web'] });
});

test('a deleted manifest builds the images of its language too, though its module is gone', () => {
  const withoutCrdt = repo.filter((m) => m.dir !== 'packages/crdt');
  assert.deepEqual(jobs(['packages/crdt/package.json'], withoutCrdt).images, ['services/editing', 'client/web']);
});

test('publish pushes, and release releases, the image of every service and client that a pull request can build', () => {
  const found = modules(fileURLToPath(new URL('..', import.meta.url)));
  const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const lists = [...ci.matchAll(/^ {8}dir: \[(.+)\]$/gm)].map(([, list]) => list.split(',').map((dir) => dir.trim()).toSorted());
  assert.equal(lists.length, 2);
  for (const list of lists) assert.deepEqual(list, deployables(found).toSorted());
});

test('a change in a file that every module of a language builds with runs all of them', () => {
  assert.deepEqual(jobs(['go.work.sum'], repo).go, ['packages/chassis', 'services/account', 'services/discussion']);
  assert.deepEqual(jobs(['package-lock.json'], repo).node, ['packages/crdt', 'services/editing', 'client/web']);
  assert.deepEqual(jobs(['.golangci.yml'], repo).node, []);
  assert.deepEqual(jobs(['api/envelope.schema.json'], repo).go, ['packages/chassis', 'services/account', 'services/discussion']);
  assert.deepEqual(jobs(['services/account/api/openapi.yaml'], repo).go, ['services/account']);
});

test('a change in the servers of compose.yaml runs the compose job, the system that extends them and every module, whose integration tests use them', () => {
  assert.deepEqual(jobs(['compose.yaml'], repo), {
    ...none,
    go: ['packages/chassis', 'services/account', 'services/discussion'],
    node: ['packages/crdt', 'services/editing', 'client/web'],
    images,
    compose: true,
    system: true,
  });
});

test('a change in the api of a service also runs the tests of the consumers that have a contract there', () => {
  const both = { ...started, go: ['services/discussion'], node: ['services/editing'], images: ['services/discussion', 'services/editing'] };
  assert.deepEqual(jobs(['services/editing/api/events/page-deleted.v1.json'], repo), both);
  assert.deepEqual(jobs(['services/editing/api/contracts/discussion/page-deleted.json'], repo), both);
  assert.deepEqual(jobs(['services/editing/src/main.ts'], repo), { ...started, node: ['services/editing'], images: ['services/editing'] });
});

test('a change in the contract of a consumer runs its tests even once the folder of the contract is gone', () => {
  const deleted = repo.map((m) => ({ ...m, consumers: [] }));
  assert.deepEqual(jobs(['services/editing/api/contracts/discussion/page-deleted.json'], deleted), { ...started, go: ['services/discussion'], node: ['services/editing'], images: ['services/discussion', 'services/editing'] });
});

test('the report and the manifests run only their own job', () => {
  assert.deepEqual(jobs(['docs/devops.md'], repo), { ...none, site: true });
  assert.deepEqual(jobs(['deploy/kubernetes/kafka.yaml'], repo), { ...none, kubernetes: true });
  assert.deepEqual(jobs(['deploy/compose/nginx.conf'], repo), { ...none, system: true });
});

test('a change in the CI runs everything', () => {
  const all = { go: ['packages/chassis', 'services/account', 'services/discussion'], node: ['packages/crdt', 'services/editing', 'client/web'], images, site: true, compose: true, system: true, kubernetes: true };
  assert.deepEqual(jobs(['.github/workflows/ci.yml'], repo), all);
  assert.deepEqual(jobs(['.github/scripts/changes.mjs'], repo), all);
});

test('a change outside every part runs none of these jobs', () => {
  assert.deepEqual(jobs(['README.md', '.github/workflows/notion.yml', 'docsy.md', 'services/accounting/x.go'], repo), none);
  assert.deepEqual(jobs([], repo), none);
});

test('finds the Go modules of go.work and the npm workspaces of the repository, with the consumers in their contracts', () => {
  const found = modules(fileURLToPath(new URL('..', import.meta.url)));
  assert.ok(found.some((m) => m.dir === 'packages/chassis' && m.lang === 'go'));
  assert.ok(found.some((m) => m.dir === 'services/account' && m.lang === 'go'));
  assert.ok(found.some((m) => m.dir === 'services/editing' && m.lang === 'node'));
  assert.ok(found.some((m) => m.dir === 'client/web' && m.lang === 'node'));
  assert.ok(!found.some((m) => m.dir === 'services/gateway' && m.lang === 'node'), 'a folder without package.json is no workspace');
  assert.ok(found.every((m) => Array.isArray(m.consumers) && !m.consumers.includes('.gitkeep')));
  // The fitness test of Discussion and the lint rules of Editing read the event schemas of Membership, so a change there must test both
  const membership = jobs(['services/membership/api/events/member-removed.v1.json'], found);
  assert.ok(membership.go.includes('services/discussion'));
  assert.ok(membership.node.includes('services/editing'));
});
