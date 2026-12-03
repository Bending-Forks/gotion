import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, beforeEach, describe, test } from 'node:test';
import Fastify from 'fastify';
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

  // The lookup with an empty copy of the roles, so that every check asks Membership.
  const lookup = (client = createMembershipClient(url, log, { timeout: 200 })) => createAccessLookup({ get: async () => undefined }, client);

  test('asks the role of the user in the workspace, and lets an Editor change and a Viewer only read', async () => {
    answers = [role('Editor')];
    assert.equal(await lookup().canChange(user, workspace), true);
    assert.deepEqual(asked, [`/internal/v1/workspaces/${workspace}/members/${user}/role`]);

    answers = [role('Viewer')];
    const viewer = lookup();
    assert.equal(await viewer.canRead(user, workspace), true);
    assert.equal(await viewer.canChange(user, workspace), false);
  });

  test('denies a Membership that denies, and does not ask it again for that user and workspace for a while', async () => {
    answers = [status(404)];
    const client = createMembershipClient(url, log, { timeout: 200, negativeTtl: 100 });
    assert.equal(await lookup(client).canRead(user, workspace), false);
    assert.equal(await lookup(client).canRead(user, workspace), false);
    assert.equal(asked.length, 1);
    // Another user of the workspace is a question of its own.
    assert.equal(await lookup(client).canRead(crypto.randomUUID(), workspace), false);
    assert.equal(asked.length, 2);

    await sleep(150);
    answers = [role('Editor')];
    asked = [];
    assert.equal(await lookup(client).canChange(user, workspace), true);
    assert.equal(asked.length, 1);
  });

  test('denies a Membership that is unreachable', async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));
    assert.equal(await lookup(createMembershipClient(`http://127.0.0.1:${port}`, log)).canRead(user, workspace), false);
  });

  test('denies a Membership slower than the timeout, without waiting for its answer', async () => {
    answers = [(req, res) => void setTimeout(() => role('Admin')(req, res), 1000)];
    const started = Date.now();
    assert.equal(await lookup().canRead(user, workspace), false);
    assert.ok(Date.now() - started < 900, `the check took ${Date.now() - started} ms`);
  });

  test('tries once more after a 5xx, and denies after two', async () => {
    answers = [status(503), role('Editor')];
    assert.equal(await lookup().canChange(user, workspace), true);
    assert.equal(asked.length, 2);

    asked = [];
    answers = [status(500)];
    assert.equal(await lookup().canRead(user, workspace), false);
    assert.equal(asked.length, 2);

    // A 5xx whose body does not come: the retry does not wait for it.
    asked = [];
    answers = [(_req, res) => void res.writeHead(503, { 'content-type': 'application/problem+json' }).write('{'), role('Editor')];
    assert.equal(await lookup().canChange(user, workspace), true);
    assert.equal(asked.length, 2);
  });

  test('denies an answer outside the contract, and does not keep it', async () => {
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
      assert.equal(await lookup(client).canRead(user, workspace), false);
      answers = [role('Viewer')];
      assert.equal(await lookup(client).canRead(user, workspace), true);
    }
  });

  test('stops asking after 6 failed calls, and denies at once', async () => {
    answers = [status(500)];
    const client = createMembershipClient(url, log, { timeout: 200 });
    for (let i = 0; i < 6; i++) assert.equal(await lookup(client).canRead(user, workspace), false);
    assert.equal(asked.length, 12);
    answers = [role('Editor')];
    assert.equal(await lookup(client).canRead(user, workspace), false);
    assert.equal(asked.length, 12);

    // Answers outside the contract are failures too.
    asked = [];
    answers = [status(400)];
    const another = createMembershipClient(url, log, { timeout: 200 });
    for (let i = 0; i < 7; i++) assert.equal(await lookup(another).canRead(user, workspace), false);
    assert.equal(asked.length, 6);
  });
});
