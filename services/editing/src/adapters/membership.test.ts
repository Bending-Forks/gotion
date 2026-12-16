import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, beforeEach, describe, test } from 'node:test';
import Fastify from 'fastify';
import { RolesUnavailableError } from '../app/access.ts';
import { examples, serve } from './contract-fixture.ts';
import { createMembershipClient } from './membership.ts';
import { createAccessLookup } from './roles.ts';

const log = Fastify({ logger: false }).log;
const workspace = crypto.randomUUID();
const user = crypto.randomUUID();
const role = (r: string) => (_req: IncomingMessage, res: ServerResponse) => void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ role: r }));
const status = (s: number) => (_req: IncomingMessage, res: ServerResponse) => void res.writeHead(s, { 'content-type': 'application/problem+json' }).end(JSON.stringify({ title: 'Problem', status: s }));

// A stub of Membership: it answers each request with the next of `answers`, the last one repeating, and keeps the paths it was asked.
describe('the query to Membership', () => {
  let answers: ((req: IncomingMessage, res: ServerResponse) => void)[] = [];
  let asked: string[] = [];
  const membership = createServer((req, res) => {
    asked.push(req.url!);
    answers[Math.min(asked.length, answers.length) - 1]!(req, res);
  });
  let url: string;

  before(async () => {
    await new Promise<void>((resolve) => membership.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(membership.address() as AddressInfo).port}`;
  });
  after(() => {
    membership.closeAllConnections();
    membership.close();
  });
  beforeEach(() => {
    asked = [];
  });

  test('only an Admin may export, and a previous grant never authorizes a second export', async () => {
    answers = [role('Admin'), role('Editor'), role('Viewer'), status(404), role('Admin'), role('unknown')];
    const client = createMembershipClient(url, log);
    for (const expected of [true, false, false, undefined, true]) {
      assert.equal(await client.mayExport(user, workspace), expected);
    }
    await assert.rejects(client.mayExport(user, workspace), RolesUnavailableError);
    assert.equal(asked.length, 6);
  });

  // The lookup with an empty copy of the roles, so that every check asks Membership.
  const lookup = (client = createMembershipClient(url, log, { timeout: 200 })) => createAccessLookup({ get: async () => undefined }, client);

  test('asks the role of the user in the workspace, and lets an Editor change and a Viewer only read', async () => {
    answers = [role('Editor')];
    assert.equal(await lookup().access(user, workspace), 'change');
    assert.deepEqual(asked, [`/internal/v1/workspaces/${workspace}/members/${user}/role`]);

    answers = [role('Viewer')];
    assert.equal(await lookup().access(user, workspace), 'read');
  });

  test('the answers Editing expects of Membership, in its api/contracts/editing/, give the access of the role, and none to a user who is not a member', async () => {
    const accessOf: Record<string, string> = { Admin: 'change', Editor: 'change', Viewer: 'read' };
    for (const { query } of examples('membership/api/contracts/editing/get-role*.json')) {
      const [, workspaceId, userId] = /^\/internal\/v1\/workspaces\/([^/]+)\/members\/([^/]+)\/role$/.exec(query!.request.path)!;
      answers = [serve(query!)];
      asked = [];
      const role = (query!.response.body as { role?: string }).role;
      assert.equal(await lookup().access(userId!, workspaceId!), role && accessOf[role], query!.request.path);
    }
  });

  test('denies a Membership that denies, and does not ask it again for that user and workspace for a while', async () => {
    answers = [status(404)];
    const client = createMembershipClient(url, log, { timeout: 200, negativeTtl: 100 });
    assert.equal(await lookup(client).access(user, workspace), undefined);
    assert.equal(await lookup(client).access(user, workspace), undefined);
    assert.equal(asked.length, 1);
    // Another user of the workspace is a question of its own.
    assert.equal(await lookup(client).access(crypto.randomUUID(), workspace), undefined);
    assert.equal(asked.length, 2);

    await sleep(150);
    answers = [role('Editor')];
    asked = [];
    assert.equal(await lookup(client).access(user, workspace), 'change');
    assert.equal(asked.length, 1);
  });

  test('refuses the check, as unavailable, when Membership is unreachable', async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));
    await assert.rejects(lookup(createMembershipClient(`http://127.0.0.1:${port}`, log)).access(user, workspace), RolesUnavailableError);
  });

  test('refuses the check, as unavailable, when Membership is slower than the timeout, without waiting for its answer', async () => {
    answers = [(req, res) => void setTimeout(() => role('Admin')(req, res), 1000)];
    const started = Date.now();
    await assert.rejects(lookup().access(user, workspace), RolesUnavailableError);
    assert.ok(Date.now() - started < 900, `the check took ${Date.now() - started} ms`);
  });

  test('tries once more after a 5xx, and refuses the check after two', async () => {
    answers = [status(503), role('Editor')];
    assert.equal(await lookup().access(user, workspace), 'change');
    assert.equal(asked.length, 2);

    asked = [];
    answers = [status(500)];
    await assert.rejects(lookup().access(user, workspace), RolesUnavailableError);
    assert.equal(asked.length, 2);

    // A 5xx whose body does not come: the retry does not wait for it.
    asked = [];
    answers = [(_req, res) => void res.writeHead(503, { 'content-type': 'application/problem+json' }).write('{'), role('Editor')];
    assert.equal(await lookup().access(user, workspace), 'change');
    assert.equal(asked.length, 2);
  });

  test('refuses the check, as unavailable, on an answer outside the contract, and does not keep it', async () => {
    const plain = (_req: IncomingMessage, res: ServerResponse) => void res.writeHead(200, { 'content-type': 'text/plain' }).end(JSON.stringify({ role: 'Editor' }));
    // A redirect to where an Editor is found.
    const moved = (req: IncomingMessage, res: ServerResponse) => (req.url === '/elsewhere' ? role('Editor')(req, res) : void res.writeHead(302, { location: '/elsewhere' }).end());
    // The 404 of a proxy, not of Membership.
    const html = (_req: IncomingMessage, res: ServerResponse) => void res.writeHead(404, { 'content-type': 'text/html' }).end('<h1>Not Found</h1>');
    // A problem without the title and status its schema requires.
    const bare = (_req: IncomingMessage, res: ServerResponse) => void res.writeHead(404, { 'content-type': 'application/problem+json' }).end('{}');
    for (const answer of [role('Owner'), status(400), (_req: IncomingMessage, res: ServerResponse) => void res.end('not json'), plain, moved, html, bare]) {
      answers = [answer];
      const client = createMembershipClient(url, log, { timeout: 200 });
      await assert.rejects(lookup(client).access(user, workspace), RolesUnavailableError);
      answers = [role('Viewer')];
      assert.equal(await lookup(client).access(user, workspace), 'read');
    }
  });

  test('stops asking after 6 failed calls, and refuses the check at once', async () => {
    answers = [status(500)];
    const client = createMembershipClient(url, log, { timeout: 200 });
    for (let i = 0; i < 6; i++) await assert.rejects(lookup(client).access(user, workspace), RolesUnavailableError);
    assert.equal(asked.length, 12);
    answers = [role('Editor')];
    await assert.rejects(lookup(client).access(user, workspace), RolesUnavailableError);
    assert.equal(asked.length, 12);

    // Answers outside the contract are failures too.
    asked = [];
    answers = [status(400)];
    const another = createMembershipClient(url, log, { timeout: 200 });
    for (let i = 0; i < 7; i++) await assert.rejects(lookup(another).access(user, workspace), RolesUnavailableError);
    assert.equal(asked.length, 6);
  });
});
