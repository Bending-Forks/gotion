import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { examples, invalid, mismatches, type EventExample } from './contract-fixture.ts';
import { SubPage } from '../domain/page.ts';
import { envelopeOf, sessionPublisher, type EditingEvent } from './kafka.ts';
import { registerRestApi } from './rest.ts';

const page = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';

test('a message contains an example with its fields and values, any time, and an identity the provider draws wherever the example repeats it', () => {
  const [event, workspace, other, alice, bob] = ['9f8e7d6c-5b4a-4392-8170-6e5d4c3b2a19', '4d5e6f70-8192-4a3b-8c4d-5e6f708192a3', '2c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f', '0b9a6c1e-6f0d-4c7a-9a43-2f1d5e8b7c10', '5d2f8e4a-1c3b-4e6f-8a9d-7b0c2e4f6a81'];
  const message = ({ eventId = event, aggregateId = workspace, occurredAt = '2026-12-01T09:30:00Z', workspaceId = workspace, userId = bob, role = 'Editor' as unknown, ids = [{ n: 1 }] as unknown[] } = {}) => ({ eventId, aggregateId, occurredAt, data: { workspaceId, userId, role, ids } });
  const example = message();
  assert.deepEqual(mismatches(example, { ...message({ eventId: other, aggregateId: '7E6D5C4B-3A29-4817-9F6E-5D4C3B2A1908', workspaceId: '7e6d5c4b-3a29-4817-9f6e-5d4c3b2a1908', userId: bob.toUpperCase(), occurredAt: '2026-12-08T10:00:00.123+01:00', ids: [{ n: 1, m: 2 }] }), extra: true }), []);
  assert.deepEqual(mismatches(example, message({ userId: alice })), [`/data/userId: "${alice}", want "${bob}"`]);
  assert.deepEqual(mismatches(example, message({ workspaceId: other })), [`/data/workspaceId: "${other}", want "${workspace}"`]);
  assert.deepEqual(mismatches(example, message({ aggregateId: alice, workspaceId: alice })), [`/aggregateId: "${alice}", which the example has as another identity`, `/data/workspaceId: "${alice}", which the example has as another identity`]);
  assert.deepEqual(mismatches(example, message({ eventId: workspace })), [`/eventId: "${workspace}", which the example has as another identity`]);
  assert.deepEqual(mismatches(example, message({ role: 'Writer', ids: [{ n: '1' }] })), ['/data/ids/0/n: "1", want 1', '/data/role: "Writer", want "Editor"']);
  assert.deepEqual(mismatches(example, message({ eventId: '7', ids: [] })), ['/data/ids: [], want 1 items', `/eventId: "7", want "${event}"`]);
  assert.deepEqual(mismatches(example, message({ occurredAt: '2026-99-99T99:99:99Z' })), ['/occurredAt: "2026-99-99T99:99:99Z", want "2026-12-01T09:30:00Z"']);
  assert.deepEqual(mismatches(example, message({ occurredAt: '2026-12-01t09:30:00z' })), ['/occurredAt: "2026-12-01t09:30:00z", want "2026-12-01T09:30:00Z"']);
});

test('an event of Editing with a time the Go services do not read does not validate', () => {
  const page = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
  for (const occurredAt of ['2026-99-99T99:99:99Z', '2026-12-01t09:30:00z', '2026-12-01 09:30:00Z']) {
    assert.deepEqual(invalid({ eventId: page, type: 'PageDeleted', version: 1, aggregateId: page, occurredAt, data: { pageId: page } }), ['/occurredAt must match format "date-time"'], occurredAt);
  }
});

test('every example a consumer keeps in api/contracts/ is in what Editing publishes', async (t) => {
  // The scenario of the events: a session deletes a paragraph of the page, and a sub-page.
  const published: EditingEvent[] = [];
  const publisher = sessionPublisher(async (e) => void published.push(e), Fastify({ logger: false }).log);
  publisher.blockDeleted({ type: 'BlockDeleted', pageId: page, blockId: { replica: 3, counter: 12 }, pageBlocks: [] });
  await publisher.pageDeleted({ pageId: page });
  // As a consumer reads it off Kafka.
  const envelopes: EventExample[] = published.map((e) => JSON.parse(JSON.stringify(envelopeOf(e))));
  // A consumer applies an identifier once, so a second event with it would be lost.
  assert.equal(new Set(envelopes.map((e) => e.eventId)).size, envelopes.length, 'two events of the scenario have one identifier');

  // The pages a query finds: the page of the scenario, in a workspace.
  const api = Fastify({ logger: false });
  const workspace = '7c1e2d3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
  const pages = { get: async (id: string) => (id === page ? new SubPage(page, workspace, workspace) : undefined) };
  registerRestApi(api, { pages: pages as never, access: undefined as never, measured: () => {} });

  for (const { name, event, query } of examples('editing/api/contracts/*/*.json')) {
    if (query) {
      await t.test(name, async () => {
        const answer = await api.inject({ method: query.request.method as 'GET', url: query.request.path });
        assert.equal(answer.statusCode, query.response.status);
        assert.match(String(answer.headers['content-type']), answer.statusCode < 400 ? /^application\/json/ : /^application\/problem\+json/);
        assert.deepEqual(mismatches(query.response.body, answer.json()), []);
        // The Problem of the specification has a title too, which no example of Discussion reads
        if (answer.statusCode >= 400) assert.equal(typeof (answer.json() as { title?: unknown }).title, 'string');
      });
      continue;
    }
    await t.test(name, () => {
      const same = envelopes.filter((e) => e.type === event!.type && e.version === event!.version);
      assert.ok(same.length > 0, `the scenario publishes no ${event!.type} of version ${event!.version}`);
      for (const e of same) assert.deepEqual(invalid(e), [], `${e.type} does not validate against its schemas`);
      const found = same.map((e) => mismatches(event, e));
      assert.ok(
        found.some((m) => m.length === 0),
        `no event of the scenario contains the example: ${found.map((m) => m.join('; ')).join(' | ')}`,
      );
    });
  }
});
