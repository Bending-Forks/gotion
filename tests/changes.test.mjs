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
const none = { go: [], node: [], site: false, compose: false, system: false, kubernetes: false, install: false };
// A pull request that changes an image builds and starts the whole system, since an image that builds may still fail to start
const started = { ...none, system: true, kubernetes: true };

test('a change inside one module runs the tests of that module only, and starts the system with its image', () => {
  assert.deepEqual(jobs(['services/account/internal/domain/email.go'], repo), { ...started, go: ['services/account'] });
  assert.deepEqual(jobs(['client/web/src/main.tsx'], repo), { ...started, node: ['client/web'] });
});

test('a change in a package runs the tests of every module in its language, and starts the system with their images', () => {
  assert.deepEqual(jobs(['packages/chassis/outbox/outbox.go'], repo), { ...started, go: ['packages/chassis', 'services/account', 'services/discussion'] });
  assert.deepEqual(jobs(['packages/crdt/src/sequence.ts'], repo), { ...started, node: ['packages/crdt', 'services/editing', 'client/web'] });
});

test('a change in a file that the images share starts the system, Kubernetes and the installation without testing the modules', () => {
  assert.deepEqual(jobs(['services/go.Dockerfile'], repo), { ...started, install: true });
  assert.deepEqual(jobs(['services/go.Dockerfile.dockerignore'], repo), { ...started, install: true });
  assert.deepEqual(jobs(['.dockerignore'], repo), { ...started, install: true });
  assert.deepEqual(jobs(['.github/actions/image/action.yml'], repo), { ...started, install: true });
});

test('the Dockerfile of a module also starts the installation', () => {
  assert.deepEqual(jobs(['services/editing/Dockerfile'], repo), { ...started, node: ['services/editing'], install: true });
  assert.deepEqual(jobs(['client/web/Dockerfile'], repo), { ...started, node: ['client/web'], install: true });
  assert.deepEqual(jobs(['services/editing/Dockerfile.dockerignore'], repo), { ...started, node: ['services/editing'], install: true });
});

test('a change in the manifests of one module starts the system, since every image of its language copies them all', () => {
  assert.deepEqual(jobs(['services/account/go.mod'], repo), { ...started, go: ['services/account'] });
  assert.deepEqual(jobs(['services/editing/package.json'], repo), { ...started, node: ['services/editing'] });
});

test('a deleted manifest starts the system too, though its module is gone', () => {
  const withoutCrdt = repo.filter((m) => m.dir !== 'packages/crdt');
  assert.deepEqual(jobs(['packages/crdt/package.json'], withoutCrdt), started);
});

test('publish pushes, and release releases, the image of every service and client that a pull request can build', () => {
  const found = modules(fileURLToPath(new URL('..', import.meta.url)));
  const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const [, anchor, list] = ci.match(/^ {8}dir: &(\S+) \[(.+)\]$/m);
  assert.deepEqual(list.split(',').map((dir) => dir.trim()).toSorted(), deployables(found).toSorted());
  // publish names the list, release takes it by its anchor
  assert.deepEqual([...ci.matchAll(/^ {8}dir: (\S+)/gm)].map(([, value]) => value), [`&${anchor}`, `*${anchor}`]);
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
    compose: true,
    system: true,
    kubernetes: true,
  });
});

test('a change in the api of a service also runs the tests of the consumers that have a contract there', () => {
  const both = { ...started, go: ['services/discussion'], node: ['services/editing'] };
  assert.deepEqual(jobs(['services/editing/api/events/page-deleted.v1.json'], repo), both);
  assert.deepEqual(jobs(['services/editing/api/contracts/discussion/page-deleted.json'], repo), both);
  assert.deepEqual(jobs(['services/editing/src/main.ts'], repo), { ...started, node: ['services/editing'] });
});

test('a change in the contract of a consumer runs its tests even once the folder of the contract is gone', () => {
  const deleted = repo.map((m) => ({ ...m, consumers: [] }));
  assert.deepEqual(jobs(['services/editing/api/contracts/discussion/page-deleted.json'], deleted), { ...started, go: ['services/discussion'], node: ['services/editing'] });
});

test('the report, deployment manifests and load generator run the jobs that use them', () => {
  assert.deepEqual(jobs(['docs/devops.md'], repo), { ...none, site: true });
  assert.deepEqual(jobs(['deploy/kubernetes/kafka.yaml'], repo), { ...none, kubernetes: true, install: true });
  assert.deepEqual(jobs(['tests/load/workload.ts'], repo), { ...none, kubernetes: true });
  assert.deepEqual(jobs(['deploy/compose/nginx.conf'], repo), { ...none, system: true });
});

test('the helpers of the system tests also run the smoke test of the installation', () => {
  assert.deepEqual(jobs(['deploy/compose/tests/system.mjs'], repo), { ...none, system: true, install: true });
});

test('a change to a Gherkin feature of the report also starts the system', () => {
  assert.deepEqual(jobs(['docs/_includes/features/US-03.feature'], repo), { ...none, system: true, site: true });
});

test('a change in the CI runs everything', () => {
  const all = { go: ['packages/chassis', 'services/account', 'services/discussion'], node: ['packages/crdt', 'services/editing', 'client/web'], site: true, compose: true, system: true, kubernetes: true, install: true };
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
