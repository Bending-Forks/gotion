// The measures of the web client, end to end: its session against the WebSocket adapter of Editing, over the ports in
// memory, and its sender against the REST API, until the times are on /metrics.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Operation } from '@gotion/crdt';
import { MeasureSender } from '../../../../client/web/src/measures.ts';
import { Session } from '../../../../client/web/src/session.ts';
import { ALICE, BOB, memoryPorts, PAGE } from '../app/session-fixture.ts';
import { buildServer } from './http.ts';
import { createMetrics } from './metrics.ts';
import { registerRestApi } from './rest.ts';
import { createAccessLookup } from './roles.ts';
import { registerSessions, SESSION_LIMITS } from './websocket.ts';

const app = await buildServer({ logLevel: 'silent', ready: {} });
const metrics = createMetrics(app);
const nothing = async () => undefined;
registerSessions(app, memoryPorts().sessions(), SESSION_LIMITS, metrics.acked);
registerRestApi(app, {
  pages: { get: nothing, getRoot: nothing, add: async () => {}, save: async () => false, remove: async () => {}, subPagesOf: async () => [], inWorkspace: async () => [] },
  access: createAccessLookup({ get: nothing }, { access: nothing }),
  measured: metrics.measured,
});
await app.listen({ host: '127.0.0.1', port: 0 });
const base = `127.0.0.1:${(app.server.address() as { port: number }).port}`;
const opened: { session: Session; sender: MeasureSender }[] = [];
after(async () => {
  for (const { session, sender } of opened) {
    session.leave();
    sender.stop();
  }
  await app.close();
});

async function until(what: string, done: () => boolean | Promise<boolean>) {
  for (let waited = 0; !(await done()); waited += 10) {
    if (waited > 5000) assert.fail(`still waiting until ${what}`);
    await sleep(10);
  }
}

/** A client of `user`, as the browser opens it through the gateway, with its view attached and its measures sent to Editing. */
async function client(user: string) {
  const sender = new MeasureSender(PAGE, {
    every: 20,
    post: (path, body) => fetch(`http://${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-user-id': user }, body: JSON.stringify(body) }),
  });
  const session = new Session(`ws://${base}/v1/pages/${PAGE}/session`, {
    measure: sender.record,
    connect: (url) => new WebSocket(url, { headers: { 'x-user-id': user } } as unknown as string[]),
  });
  opened.push({ session, sender });
  await until(`${user} joins`, () => session.state.status === 'joined');
  const replica = session.state.page!.replica;
  const handle = session.attach({
    receive: (operations, shown) => {
      operations.forEach((operation) => replica.apply(operation));
      shown();
    },
    withdraw: (operations) => replica.withdraw(operations),
  });
  return { session, replica, handle };
}

const count = async (measure: string) => Number(new RegExp(`^editing_client_seconds_count\\{measure="${measure}"\\} (\\d+)$`, 'm').exec((await app.inject('/metrics')).body)?.[1] ?? 0);

test('the times the client measures while two users edit a page reach /metrics of Editing', async () => {
  const alice = await client(ALICE);
  const bob = await client(BOB);
  const typedAt = performance.now();
  const typed: Operation = { type: 'insertBlock', version: 2, id: { replica: alice.session.state.page!.number, counter: 1 }, at: alice.replica.positionAfter(null), place: { parent: null, key: 'a0' }, content: { type: 'text' } };
  alice.replica.apply(typed);
  alice.handle.submit([typed], typedAt);
  await until('Bob has what Alice typed', () => bob.replica.blocks().length === 1);

  for (const [measure, least] of [['interactive', 2], ['render', 1], ['ack', 1], ['remoteRender', 1]] as const) {
    await until(`${least} ${measure} on /metrics`, async () => (await count(measure)) >= least);
  }
});
