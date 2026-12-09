import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import Fastify from 'fastify';
import type { Access } from '../app/access.ts';
import type { PageRepository } from '../app/page-repository.ts';
import type { PageId } from '../domain/document.ts';
import { RootPage, SubPage, type PageMetadata } from '../domain/page.ts';
import { createMembershipClient } from './membership.ts';
import { registerRestApi } from './rest.ts';
import { createAccessLookup } from './roles.ts';

const workspace = '6f1c2b7e-0d4a-4c8e-9b3f-2a5d7e9c1b40';
const root = '1e7a3c5b-9d2f-4a6e-8c1b-3f5d7a9e2c41';
const page = '2c4e6a8b-1d3f-4b5c-9e7a-0f2d4c6e8a52';
const alice = 'a11ce000-0000-4000-8000-000000000001';
const bob = 'b0b00000-0000-4000-8000-000000000002';
const carol = 'ca401000-0000-4000-8000-000000000003';
const cover = 'https://example.com/cover.png';

// A stub of Membership that answers every query with `answer`.
let answer: (req: IncomingMessage, res: ServerResponse) => void;
let asked = 0;
const membership = createServer((req, res) => {
  asked++;
  answer(req, res);
});
const denies = (_req: IncomingMessage, res: ServerResponse) => void res.writeHead(404, { 'content-type': 'application/problem+json' }).end(JSON.stringify({ title: 'Not Found', status: 404 }));
let membershipUrl: string;
before(async () => {
  await new Promise<void>((resolve, reject) => membership.once('error', reject).listen(0, '127.0.0.1', resolve));
  membershipUrl = `http://127.0.0.1:${(membership.address() as AddressInfo).port}`;
});
after(() => {
  membership.closeAllConnections();
  membership.close();
});

// The REST API on one sub-page kept in memory, with a copy of the roles where Alice is an Editor and Bob a Viewer; any other user is asked to Membership at `url`.
async function serve(url = membershipUrl) {
  const stored = new Map<PageId, PageMetadata>([[page, { title: 'Experiments', icon: 'FlaskConical', cover }]]);
  const pages: PageRepository = {
    get: async (id) => (stored.has(id) ? new SubPage(id, workspace, root, stored.get(id)) : undefined),
    getRoot: async () => undefined,
    add: async () => {},
    save: async (p) => stored.has(p.id) && (stored.set(p.id, p.metadata), true),
    remove: async (id) => void stored.delete(id),
    subPagesOf: async () => [],
    inWorkspace: async (w) => (w === workspace ? [new RootPage(root, workspace, { title: 'Research' }), ...[...stored].map(([id, metadata]) => new SubPage(id, workspace, root, metadata))] : []),
  };
  const copy = new Map<string, Access>([
    [alice, 'change'],
    [bob, 'read'],
  ]);
  const access = createAccessLookup({ get: async (user, w) => (w === workspace ? copy.get(user) : undefined) }, createMembershipClient(url, Fastify().log, { timeout: 500 }));
  const app = Fastify({ logger: false });
  registerRestApi(app, { pages, access, measured: () => {} });
  const put = (user: string | undefined, body: unknown, id = page) =>
    app.inject({ method: 'PUT', url: `/v1/pages/${id}/metadata`, headers: user === undefined ? {} : { 'x-user-id': user }, payload: body as object });
  const malformed = () => app.inject({ method: 'PUT', url: `/v1/pages/${page}/metadata`, headers: { 'x-user-id': alice, 'content-type': 'application/json' }, payload: '{"title": ' });
  const workspaceOf = (id: string) => app.inject({ method: 'GET', url: `/internal/v1/pages/${id}/workspace` });
  const tree = (user: string | undefined, id = workspace) => app.inject({ method: 'GET', url: `/v1/workspaces/${id}/pages`, headers: user === undefined ? {} : { 'x-user-id': user } });
  return { put, malformed, workspaceOf, tree, metadata: () => stored.get(page), close: () => app.close() };
}

function assertProblem(response: { statusCode: number; headers: Record<string, unknown>; json(): unknown }, status: number) {
  assert.equal(response.statusCode, status);
  assert.match(String(response.headers['content-type']), /^application\/problem\+json/);
  assert.equal((response.json() as { status: number }).status, status);
}

describe('PUT /v1/pages/{pageId}/metadata', () => {
  test('an Editor sets the title, icon and cover of a page', async () => {
    const api = await serve();
    const response = await api.put(alice, { title: 'Lab notebook', icon: 'NotebookPen', cover: 'https://example.com/lab.png' });

    assert.equal(response.statusCode, 204);
    assert.deepEqual(api.metadata(), { title: 'Lab notebook', icon: 'NotebookPen', cover: 'https://example.com/lab.png' });
    await api.close();
  });

  test('an Editor removes the icon and the cover by leaving them out, and the title stays', async () => {
    const api = await serve();
    const response = await api.put(alice, { title: 'Experiments' });

    assert.equal(response.statusCode, 204);
    assert.deepEqual(api.metadata(), { title: 'Experiments' });
    await api.close();
  });

  test('reads the ids in any case, as UUIDs', async () => {
    const api = await serve();
    const response = await api.put(alice.toUpperCase(), { title: 'Lab notebook' }, page.toUpperCase());

    assert.equal(response.statusCode, 204);
    assert.deepEqual(api.metadata(), { title: 'Lab notebook' });
    await api.close();
  });

  test('a Viewer gets 403, and the page does not change', async () => {
    const api = await serve();
    assertProblem(await api.put(bob, { title: 'Mine' }), 403);
    assert.deepEqual(api.metadata(), { title: 'Experiments', icon: 'FlaskConical', cover });
    await api.close();
  });

  test('with no row in the copy of the roles, a user Membership denies gets the 404 of a page that does not exist, and the page does not change', async () => {
    answer = denies;
    const api = await serve();
    assertProblem(await api.put(carol, { title: 'Mine' }), 404);
    assertProblem(await api.put(alice, { title: 'Mine' }, '4e6a8c0d-3f5b-4d7e-9a2c-2b4d6f8a0c74'), 404);
    assert.deepEqual(api.metadata(), { title: 'Experiments', icon: 'FlaskConical', cover });
    await api.close();
  });

  test('with no row in the copy of the roles, a Viewer Membership knows gets 403 after one query, and the page does not change', async () => {
    answer = (_req, res) => void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ role: 'Viewer' }));
    asked = 0;
    const api = await serve();
    assertProblem(await api.put(carol, { title: 'Mine' }), 403);
    assert.equal(asked, 1);
    assert.deepEqual(api.metadata(), { title: 'Experiments', icon: 'FlaskConical', cover });
    await api.close();
  });

  test('with no row in the copy of the roles, a Membership that is slow gives 503, and the page does not change', async () => {
    answer = (req, res) => void setTimeout(() => denies(req, res), 2000);
    const api = await serve();
    assertProblem(await api.put(carol, { title: 'Mine' }), 503);
    assert.deepEqual(api.metadata(), { title: 'Experiments', icon: 'FlaskConical', cover });
    await api.close();
  });

  test('with no row in the copy of the roles, a Membership that is unreachable gives 503, and the page does not change', async () => {
    const closed = createServer();
    await new Promise<void>((resolve, reject) => closed.once('error', reject).listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));

    const api = await serve(`http://127.0.0.1:${port}`);
    assertProblem(await api.put(carol, { title: 'Mine' }), 503);
    assert.deepEqual(api.metadata(), { title: 'Experiments', icon: 'FlaskConical', cover });
    await api.close();
  });

  test('a failure of the store gets a 500 Problem that tells nothing of it', async () => {
    const app = Fastify({ logger: false });
    const failing = { get: async () => Promise.reject(new Error('connection to 10.0.0.7 refused')) } as unknown as PageRepository;
    registerRestApi(app, { pages: failing, access: createAccessLookup({ get: async () => 'change' }, { access: async () => undefined }), measured: () => {} });
    const response = await app.inject({ method: 'PUT', url: `/v1/pages/${page}/metadata`, headers: { 'x-user-id': alice }, payload: { title: 'Lab' } });

    assertProblem(response, 500);
    assert.doesNotMatch(response.body, /10\.0\.0\.7/);
    await app.close();
  });

  test('a request outside the contract gets 400, and the page does not change', async () => {
    const api = await serve();
    for (const body of [{}, { title: 7 }, { title: 'Lab', icon: null }, { title: 'Lab', cover: 42 }, [], { title: 'two\nlines' }, { title: 'Lab', icon: 'flask' }, { title: 'Lab', cover: 'ftp://example.com/c.png' }]) {
      assertProblem(await api.put(alice, body), 400);
    }
    assertProblem(await api.put(undefined, { title: 'Lab' }), 400);
    assertProblem(await api.put('alice', { title: 'Lab' }), 400);
    assertProblem(await api.put(alice, { title: 'Lab' }, 'experiments'), 400);
    assertProblem(await api.malformed(), 400);
    assert.deepEqual(api.metadata(), { title: 'Experiments', icon: 'FlaskConical', cover });
    await api.close();
  });
});

describe('GET /v1/workspaces/{workspaceId}/pages', () => {
  test('a member reads every page of the workspace, whatever the role, the root page with no parent', async () => {
    const api = await serve();
    for (const member of [alice, bob.toUpperCase()]) {
      const response = await api.tree(member, workspace.toUpperCase());
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json(), {
        pages: [
          { pageId: root, title: 'Research' },
          { pageId: page, parentId: root, title: 'Experiments', icon: 'FlaskConical', cover },
        ],
      });
    }
    await api.close();
  });

  test('with no row in the copy of the roles, a user Membership denies gets the same 404 as for a workspace that does not exist', async () => {
    answer = denies;
    const api = await serve();
    const denied = await api.tree(carol);
    const missing = await api.tree(carol, '4e6a8c0d-3f5b-4d7e-9a2c-2b4d6f8a0c74');
    assertProblem(denied, 404);
    assert.deepEqual([denied.statusCode, denied.headers['content-type'], denied.body], [missing.statusCode, missing.headers['content-type'], missing.body]);
    await api.close();
  });

  test('with no row in the copy of the roles, a Membership that is slow gives 503', async () => {
    answer = (req, res) => void setTimeout(() => denies(req, res), 2000);
    const api = await serve();
    assertProblem(await api.tree(carol), 503);
    await api.close();
  });

  test('a request outside the contract gets 400', async () => {
    const api = await serve();
    assertProblem(await api.tree(undefined), 400);
    assertProblem(await api.tree('alice'), 400);
    assertProblem(await api.tree(alice, 'research'), 400);
    await api.close();
  });
});

describe('GET /internal/v1/pages/{pageId}/workspace', () => {
  test('gives the workspace of a page, and 404 for an id that is no page', async () => {
    const api = await serve();
    const found = await api.workspaceOf(page.toUpperCase());
    assert.equal(found.statusCode, 200);
    assert.deepEqual(found.json(), { workspaceId: workspace });
    assertProblem(await api.workspaceOf(root), 404);
    assertProblem(await api.workspaceOf('experiments'), 404);
    await api.close();
  });
});
