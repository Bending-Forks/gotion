import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { buildServer } from './http.ts';
import { createMetrics } from './metrics.ts';
import { registerRestApi } from './rest.ts';
import { createAccessLookup } from './roles.ts';

const page = '2c4e6a8b-1d3f-4b5c-9e7a-0f2d4c6e8a52';
const alice = 'a11ce000-0000-4000-8000-000000000001';

// The server of Editing with its metrics and its REST API, on no page and no role: the measures of the client need neither.
const app = await buildServer({ logLevel: 'silent', ready: {} });
const metrics = createMetrics(app);
const nothing = async () => undefined;
const access = createAccessLookup({ get: nothing }, { access: nothing });
registerRestApi(app, { pages: { get: nothing, getRoot: nothing, add: async () => {}, save: async () => false, remove: async () => {}, subPagesOf: async () => [], inWorkspace: async () => [] }, access, measured: metrics.measured });
after(() => app.close());

// A null user sends no X-User-Id.
const send = (body: unknown, user: string | null = alice, id = page) =>
  app.inject({ method: 'POST', url: `/v1/pages/${id}/measures`, headers: user === null ? {} : { 'x-user-id': user }, payload: body as object });
const series = async () => (await app.inject('/metrics')).body;
const clientSeries = async () => (await series()).split('\n').filter((line) => line.startsWith('editing_client_seconds'));

test('every measure of the client is on /metrics at zero before the first one arrives', async () => {
  const text = await series();
  for (const measure of ['render', 'ack', 'remoteRender', 'interactive']) assert.match(text, new RegExp(`^editing_client_seconds_count\\{measure="${measure}"\\} 0$`, 'm'));
});

test('a measure the client sends is on /metrics', async () => {
  const sent = await send({ measures: [{ measure: 'render', seconds: 0.02 }, { measure: 'render', seconds: 0.03 }, { measure: 'interactive', seconds: 1.2 }] });
  assert.equal(sent.statusCode, 204);
  const text = await series();
  assert.match(text, /^editing_client_seconds_count\{measure="render"\} 2$/m);
  assert.match(text, /^editing_client_seconds_sum\{measure="render"\} 0\.05$/m);
  assert.match(text, /^editing_client_seconds_count\{measure="interactive"\} 1$/m);
});

test('/metrics has the time to ack, to replay a page, and from the start to readiness', async () => {
  metrics.acked(0.01);
  metrics.replayed(0.2);
  assert.equal((await app.inject('/health/ready')).statusCode, 200);
  const text = await series();
  assert.match(text, /^editing_ack_seconds_count 1$/m);
  assert.match(text, /^editing_replay_seconds_count 1$/m);
  assert.match(text, /^editing_startup_seconds \d+(\.\d+)?(e[-+]\d+)?$/m);
});

test('the lag of a change of the roles runs from when it occurred, and a time ahead of the clock of Editing gives none', async () => {
  metrics.rolesApplied(new Date(Date.now() - 1500).toISOString());
  metrics.rolesApplied(new Date(Date.now() + 60_000).toISOString());
  const text = await series();
  assert.match(text, /^editing_roles_lag_seconds_count 2$/m);
  // The change ahead of the clock is the one sample within 0.1 s.
  assert.match(text, /^editing_roles_lag_seconds_bucket\{le="0.1"\} 1$/m);
  const sum = Number(/^editing_roles_lag_seconds_sum (\S+)$/m.exec(text)?.[1]);
  assert.ok(sum >= 1.5 && sum < 3, `${sum}`);
});

test('measures off the contract are refused with a Problem, and none of them is recorded', async () => {
  const before = await clientSeries();
  for (const [name, body, user, id] of [
    ['a measure that is not one of the client', { measures: [{ measure: 'typing', seconds: 0.1 }] }],
    ['a negative time', { measures: [{ measure: 'render', seconds: -0.1 }] }],
    ['a time over a minute', { measures: [{ measure: 'render', seconds: 61 }] }],
    ['a time that is no number', { measures: [{ measure: 'render', seconds: '0.1' }] }],
    ['a valid measure next to a wrong one', { measures: [{ measure: 'ack', seconds: 0.1 }, { measure: 'ack' }] }],
    ['no measures', { measures: [] }],
    ['more than 100 measures', { measures: Array.from({ length: 101 }, () => ({ measure: 'ack', seconds: 0.1 })) }],
    ['a body without measures', {}],
    ['no user', { measures: [{ measure: 'ack', seconds: 0.1 }] }, null],
    ['a page that is no UUID', { measures: [{ measure: 'ack', seconds: 0.1 }] }, alice, 'experiments'],
  ] as const) {
    const response = await send(body, user, id);
    assert.equal(response.statusCode, 400, name);
    assert.match(String(response.headers['content-type']), /^application\/problem\+json/, name);
  }
  assert.deepEqual(await clientSeries(), before);
});
