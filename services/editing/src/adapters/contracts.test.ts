import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { examples, invalid, mismatches, type EventExample } from './contract-fixture.ts';
import { envelopeOf, sessionPublisher, type EditingEvent } from './kafka.ts';

const page = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';

test('an example is in a message that holds its fields, with its values, any identity and any time', () => {
  const example = { eventId: page, occurredAt: '2026-12-01T09:30:00Z', data: { role: 'Editor', ids: [{ n: 1 }] } };
  const message = (data: unknown, eventId = '0B9A6C1E-6F0D-4C7A-9A43-2F1D5E8B7C10') => ({ eventId, occurredAt: '2026-12-08T10:00:00.123+01:00', extra: true, data });
  assert.deepEqual(mismatches(example, message({ role: 'Editor', ids: [{ n: 1, m: 2 }] })), []);
  assert.deepEqual(mismatches(example, message({ newRole: 'Editor', ids: [{ n: 1 }] })), ['/data/role: missing']);
  assert.deepEqual(mismatches(example, message({ role: 'Writer', ids: [{ n: '1' }] })), ['/data/ids/0/n: "1", want 1', '/data/role: "Writer", want "Editor"']);
  assert.deepEqual(mismatches(example, message({ role: 'Editor', ids: [] }, '7')), ['/data/ids: [], want 1 items', `/eventId: "7", want "${page}"`]);
});

test('every example a consumer keeps in api/contracts/ is in what Editing publishes', async (t) => {
  // The scenario of the events: a session deletes a paragraph of the page, and a sub-page.
  const published: EditingEvent[] = [];
  const publisher = sessionPublisher(async (e) => void published.push(e), Fastify({ logger: false }).log);
  publisher.blockDeleted({ type: 'BlockDeleted', pageId: page, blockId: { replica: 3, counter: 12 }, pageBlocks: [] });
  await publisher.pageDeleted({ pageId: page });
  // As a consumer reads it off Kafka.
  const envelopes: EventExample[] = published.map((e) => JSON.parse(JSON.stringify(envelopeOf(e))));

  for (const { name, event, query } of examples('editing/api/contracts/*/*.json')) {
    await t.test(name, { skip: query && 'Editing does not answer the query yet' }, () => {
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
