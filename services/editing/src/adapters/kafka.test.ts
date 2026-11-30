import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import confluent from '@confluentinc/kafka-javascript';
import Fastify from 'fastify';
import { Pool } from 'pg';
import type { EventEnvelope } from './events/envelope.ts';
import { createConsumer, createProducer } from './kafka.ts';
import { migrate } from './postgres.ts';
import { createTestDatabase } from './database-fixture.ts';

// Integration test against a real Kafka and PostgreSQL: TEST_KAFKA_BROKERS names the brokers, where the test creates and deletes its own topics, and TEST_DATABASE_URL a server where it may create and drop a database.
const brokers = process.env.TEST_KAFKA_BROKERS?.split(',');
const server = process.env.TEST_DATABASE_URL;
const log = Fastify().log;
const kafka = new confluent.KafkaJS.Kafka({ kafkaJS: { brokers: brokers ?? [], logLevel: confluent.KafkaJS.logLevel.NOTHING } });

const envelope = (aggregateId: string): EventEnvelope => ({
  eventId: crypto.randomUUID(),
  type: 'ThingHappened',
  version: 1,
  aggregateId,
  occurredAt: new Date().toISOString(),
  data: { thingId: aggregateId },
});

async function eventually(what: string, check: () => Promise<boolean>): Promise<void> {
  for (const deadline = Date.now() + 30_000; Date.now() < deadline; await sleep(100)) if (await check()) return;
  assert.fail(`timed out waiting until ${what}`);
}

describe('the Kafka adapters', { skip: (!brokers || !server) && 'TEST_KAFKA_BROKERS or TEST_DATABASE_URL is not set' }, () => {
  const admin = kafka.admin();
  const topics: string[] = [];
  let pool: Pool | undefined;
  let drop: (() => Promise<void>) | undefined;

  // A topic of its own for each test, with three partitions as compose.yaml creates them.
  async function createTopic(): Promise<string> {
    const topic = `editing-test-${crypto.randomUUID()}`;
    await admin.createTopics({ topics: [{ topic, numPartitions: 3 }] });
    topics.push(topic);
    return topic;
  }

  before(async () => {
    await admin.connect();
    let url: string;
    ({ url, drop } = await createTestDatabase(server!));
    await migrate(url, fileURLToPath(new URL('../../migrations', import.meta.url)), { debug() {}, info() {}, warn() {}, error() {} });
    pool = new Pool({ connectionString: url });
    // What the handlers of the tests change, in the transaction of the consumer.
    await pool.query('CREATE TABLE effects (event_id text NOT NULL)');
  });
  after(async () => {
    try {
      await pool?.end();
      if (topics.length) await admin.deleteTopics({ topics });
      await admin.disconnect();
    } finally {
      await drop?.();
    }
  });

  const effects = async () => (await pool!.query<{ event_id: string }>('SELECT event_id FROM effects')).rows.map((r) => r.event_id).sort();
  const applied = async (event: EventEnvelope) => (await pool!.query('SELECT FROM applied_events WHERE event_id = $1', [event.eventId])).rowCount === 1;

  test('an event delivered twice changes the state once, and a record that is not an envelope is skipped', async () => {
    const topic = await createTopic();
    const consumer = createConsumer(brokers!, `editing-test-${crypto.randomUUID()}`, pool!, log);
    consumer.handle(topic, 'ThingHappened', 1, async (tx, event) => void (await tx.query('INSERT INTO effects (event_id) VALUES ($1)', [event.eventId])));
    await consumer.run();
    after(() => consumer.disconnect());

    const aggregate = crypto.randomUUID();
    const twice = envelope(aggregate);
    const last = envelope(aggregate);
    const producer = kafka.producer();
    await producer.connect();
    const values = [JSON.stringify(twice), 'not an envelope', JSON.stringify(twice), JSON.stringify(last)];
    await producer.send({ topic, messages: values.map((value) => ({ key: aggregate, value })) });
    await producer.disconnect();

    await eventually('the last event is applied', () => applied(last));
    assert.deepEqual(await effects(), [twice.eventId, last.eventId].sort());
  });

  test('an event whose handler fails is delivered again, and its change is kept once', async () => {
    const topic = await createTopic();
    const consumer = createConsumer(brokers!, `editing-test-${crypto.randomUUID()}`, pool!, log);
    let calls = 0;
    consumer.handle(topic, 'ThingHappened', 1, async (tx, event) => {
      await tx.query('INSERT INTO effects (event_id) VALUES ($1)', [event.eventId]);
      if (++calls === 1) throw new Error('the database went away');
    });
    await consumer.run();
    after(() => consumer.disconnect());

    const event = envelope(crypto.randomUUID());
    const producer = kafka.producer();
    await producer.connect();
    await producer.send({ topic, messages: [{ key: event.aggregateId, value: JSON.stringify(event) }] });
    await producer.disconnect();

    await eventually('the event is applied', () => applied(event));
    assert.equal(calls, 2);
    assert.deepEqual((await effects()).filter((id) => id === event.eventId), [event.eventId]);
  });

  test('every published event has the identity of its aggregate as its key', async () => {
    const topic = await createTopic();
    const producer = createProducer(brokers!, log);
    await producer.connect();
    after(() => producer.disconnect());
    const pages = [crypto.randomUUID(), crypto.randomUUID()];
    for (const page of pages) await producer.publish(topic, { type: 'PageDeleted', version: 1, aggregateId: page, data: { pageId: page } });

    const received: { key: string; event: EventEnvelope }[] = [];
    const reader = kafka.consumer({ kafkaJS: { groupId: `editing-test-${crypto.randomUUID()}`, fromBeginning: true } });
    await reader.connect();
    await reader.subscribe({ topics: [topic] });
    await reader.run({ eachMessage: async ({ message }) => void received.push({ key: String(message.key), event: JSON.parse(String(message.value)) }) });
    await eventually('both events are read', async () => received.length === 2);
    await reader.disconnect();

    const sorted = received.sort((a, b) => a.key.localeCompare(b.key));
    assert.deepEqual(sorted.map((r) => [r.key, r.event.aggregateId, r.event.type, r.event.data]), pages.sort().map((page) => [page, page, 'PageDeleted', { pageId: page }]));
    for (const { event } of received) assert.ok(!Number.isNaN(Date.parse(event.occurredAt)) && /^[0-9a-f-]{36}$/.test(event.eventId));
  });
});
