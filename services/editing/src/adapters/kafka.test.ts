import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import Fastify from 'fastify';
import { Pool } from 'pg';
import type { EventEnvelope } from './events/envelope.ts';
import { createConsumer, createProducer } from './kafka.ts';
import { createTestKafka, eventually } from './kafka-fixture.ts';
import { migrate } from './postgres.ts';
import { createTestDatabase } from './database-fixture.ts';

// Integration test against a real Kafka and PostgreSQL: TEST_KAFKA_BROKERS names the brokers, where the test creates and deletes its own topics, and TEST_DATABASE_URL a server where it may create and drop a database.
const brokers = process.env.TEST_KAFKA_BROKERS?.split(',');
const server = process.env.TEST_DATABASE_URL;
const log = Fastify().log;
const { kafka, admin, createTopic, send, ...testKafka } = createTestKafka(brokers ?? []);

const envelope = (aggregateId: string): EventEnvelope => ({
  eventId: crypto.randomUUID(),
  type: 'ThingHappened',
  version: 1,
  aggregateId,
  occurredAt: new Date().toISOString(),
  data: { thingId: aggregateId },
});

describe('the Kafka adapters', { skip: (!brokers || !server) && 'TEST_KAFKA_BROKERS or TEST_DATABASE_URL is not set' }, () => {
  let pool: Pool | undefined;
  let drop: (() => Promise<void>) | undefined;

  before(async () => {
    await testKafka.connect();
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
      await testKafka.close();
    } finally {
      await drop?.();
    }
  });

  const effects = async () => (await pool!.query<{ event_id: string }>('SELECT event_id FROM effects')).rows.map((r) => r.event_id).sort();
  const applied = async (event: EventEnvelope) => (await pool!.query('SELECT FROM applied_events WHERE event_id = $1', [event.eventId])).rowCount === 1;

  test('an event delivered twice changes the state once, its id in either case, and a record that is not an envelope is skipped', async () => {
    const topic = await createTopic();
    const consumer = createConsumer(brokers!, `editing-test-${crypto.randomUUID()}`, pool!, log);
    consumer.handle(topic, 'ThingHappened', 1, async (tx, event) => void (await tx.query('INSERT INTO effects (event_id) VALUES ($1)', [event.eventId])));
    await consumer.run();
    after(() => consumer.disconnect());

    const aggregate = crypto.randomUUID();
    const twice = envelope(aggregate);
    const last = envelope(aggregate);
    const notUuid = { ...envelope(aggregate), eventId: 'not\u0000a uuid' };
    const noTime = { ...envelope(aggregate), occurredAt: 'yesterday' };
    // A date that Date.parse reads, with no time of day, which the date-time of the envelope requires.
    const noTimeOfDay = { ...envelope(aggregate), occurredAt: '2026-11-17' };
    const noBody = { ...envelope(aggregate), data: [] };
    const values = [twice, 'not an envelope', notUuid, noTime, noTimeOfDay, noBody, { ...twice, eventId: twice.eventId.toUpperCase() }, last];
    await send(topic, aggregate, values.map((v) => (typeof v === 'string' ? v : JSON.stringify(v))));

    await eventually('the last event is applied', () => applied(last));
    assert.deepEqual(await effects(), [twice.eventId, last.eventId].sort());
  });

  test('a consumer started before its topic exists reads the topic once it is created', async () => {
    const topic = `editing-test-${crypto.randomUUID()}`;
    // The client logs that the broker has no such topic once the consumer has asked for it, which happens some time after run.
    let missing = false;
    const watched = Fastify({ logger: { stream: { write: (line: string) => void (missing ||= line.includes('Unknown topic or partition')) } } }).log;
    const consumer = createConsumer(brokers!, `editing-test-${crypto.randomUUID()}`, pool!, watched);
    consumer.handle(topic, 'ThingHappened', 1, async () => {});
    await consumer.run();
    after(() => consumer.disconnect());

    await eventually('the consumer finds no topic', async () => missing);
    await createTopic(topic);
    const event = envelope(crypto.randomUUID());
    await send(topic, event.aggregateId, [JSON.stringify(event)]);
    await eventually('the event is applied', () => applied(event));
  });

  test('an event whose handler fails is delivered again, and its change is kept once', async () => {
    const topic = await createTopic();
    const consumer = createConsumer(brokers!, `editing-test-${crypto.randomUUID()}`, pool!, log);
    let calls = 0;
    consumer.handle(topic, 'ThingHappened', 1, async (tx, event) => {
      await tx.query('INSERT INTO effects (event_id) VALUES ($1)', [event.eventId]);
      // A rejection with no Error at all, which the client could not read the stack of.
      if (++calls === 1) throw undefined;
    });
    await consumer.run();
    after(() => consumer.disconnect());

    const event = envelope(crypto.randomUUID());
    await send(topic, event.aggregateId, [JSON.stringify(event)]);

    await eventually('the event is applied', () => applied(event));
    assert.equal(calls, 2);
    assert.deepEqual((await effects()).filter((id) => id === event.eventId), [event.eventId]);
  });

  test('an event waiting in its handler does not hold up a consumer of another group', async () => {
    const [stuck, free] = [await createTopic(), await createTopic()];
    const waiting = createConsumer(brokers!, `editing-test-${crypto.randomUUID()}`, pool!, log);
    const reading = createConsumer(brokers!, `editing-test-${crypto.randomUUID()}`, pool!, log);
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    waiting.handle(stuck, 'ThingHappened', 1, () => released);
    reading.handle(free, 'ThingHappened', 1, async (tx, event) => void (await tx.query('INSERT INTO effects (event_id) VALUES ($1)', [event.eventId])));
    await Promise.all([waiting.run(), reading.run()]);
    // The handler lets go first, or its consumer would wait for it to stop.
    after(() => release());
    after(() => Promise.all([waiting.disconnect(), reading.disconnect()]));

    const [held, passing] = [envelope(crypto.randomUUID()), envelope(crypto.randomUUID())];
    await send(stuck, held.aggregateId, [JSON.stringify(held)]);
    await send(free, passing.aggregateId, [JSON.stringify(passing)]);
    await eventually('the event of the other topic is applied', () => applied(passing));
    assert.equal(await applied(held), false);
  });

  test('the offset of an event is committed only after its transaction', async () => {
    const topic = await createTopic();
    const groupId = `editing-test-${crypto.randomUUID()}`;
    const consumer = createConsumer(brokers!, groupId, pool!, log);
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    let started = false;
    consumer.handle(topic, 'ThingHappened', 1, async (tx, event) => {
      await tx.query('INSERT INTO effects (event_id) VALUES ($1)', [event.eventId]);
      started = true;
      await released;
    });
    await consumer.run();
    // Released before the consumer disconnects, even when an assertion fails, or the disconnection would wait for the handler.
    after(async () => {
      release();
      await consumer.disconnect();
    });
    const committed = async () => (await admin.fetchOffsets({ groupId, topics: [topic] })).flatMap((t) => t.partitions).reduce((sum, p) => sum + Math.max(Number(p.offset), 0), 0);

    const event = envelope(crypto.randomUUID());
    await send(topic, event.aggregateId, [JSON.stringify(event)]);

    await eventually('the handler runs', async () => started);
    // The client commits every 5 s: 6 s give it the chance to commit too early.
    await sleep(6000);
    assert.equal(await committed(), 0, 'an offset was committed while the transaction of the event was open');
    release();
    await eventually('the offset is committed after the transaction', async () => (await committed()) === 1);
    assert.ok(await applied(event));
  });

  test('every published event has the identity of its aggregate as its key', async () => {
    const topic = await createTopic();
    const producer = createProducer(brokers!, topic, log);
    await producer.connect();
    after(() => producer.disconnect());
    const pages = [crypto.randomUUID(), crypto.randomUUID()].sort();
    // The same page in upper case: its key and its aggregateId are in lower case, so its events stay in one partition.
    const pageDeleted = { pageId: pages[0]!.toUpperCase() };
    const blockDeleted = { pageId: pages[1]!, blockId: { replica: 1, counter: 7 }, pageBlocks: [] };
    await producer.publish({ type: 'PageDeleted', data: pageDeleted });
    await producer.publish({ type: 'BlockDeleted', data: blockDeleted });
    await assert.rejects(producer.publish({ type: 'PageDeleted', data: { pageId: 'not-a-uuid' } }));

    const received: { key: string; event: EventEnvelope }[] = [];
    const reader = kafka.consumer({ kafkaJS: { groupId: `editing-test-${crypto.randomUUID()}`, fromBeginning: true } });
    await reader.connect();
    after(() => reader.disconnect());
    await reader.subscribe({ topics: [topic] });
    await reader.run({ eachMessage: async ({ message }) => void received.push({ key: String(message.key), event: JSON.parse(String(message.value)) }) });
    await eventually('both events are read', async () => received.length === 2);

    const sorted = received.sort((a, b) => a.key.localeCompare(b.key));
    assert.deepEqual(sorted.map((r) => [r.key, r.event.aggregateId, r.event.type, r.event.version, r.event.data]), [
      [pages[0], pages[0], 'PageDeleted', 1, pageDeleted],
      [pages[1], pages[1], 'BlockDeleted', 1, blockDeleted],
    ]);
    for (const { event } of received) assert.ok(!Number.isNaN(Date.parse(event.occurredAt)) && /^[0-9a-f-]{36}$/.test(event.eventId));
  });

  test('a producer or a consumer stopped right after it starts ends disconnected', async () => {
    const producer = createProducer(brokers!, 'editing', log);
    const connecting = producer.connect();
    await producer.disconnect();
    await connecting;
    await assert.rejects(producer.reachable());

    const group = `editing-test-${crypto.randomUUID()}`;
    const consumer = createConsumer(brokers!, group, pool!, log);
    consumer.handle(await createTopic(), 'ThingHappened', 1, async () => {});
    const running = consumer.run();
    await consumer.disconnect();
    await running;
    const { groups } = await admin.describeGroups([group]);
    assert.deepEqual(groups.flatMap((g) => g.members), []);
  });

  test('a send still waiting for Kafka fails when the producer stops', async () => {
    // Kafka does not create the topic, so the send waits for it.
    const producer = createProducer(brokers!, `editing-test-${crypto.randomUUID()}`, log);
    await producer.connect();
    const sent = producer.publish({ type: 'PageDeleted', data: { pageId: crypto.randomUUID() } });
    await sleep(500);
    await producer.disconnect();
    await assert.rejects(sent);
  });
});

test('a producer or a consumer stopped before it starts, or as it starts while no broker answers, does not connect', async () => {
  // No broker listens there, so connecting would go on until the test times out; the pool is never used.
  const pool = new Pool();
  const consumer = createConsumer(['127.0.0.1:1'], 'editing-test', pool, log);
  const producer = createProducer(['127.0.0.1:1'], 'editing', log);
  await Promise.all([consumer.disconnect(), producer.disconnect()]);
  await producer.connect();
  await consumer.run();

  // The client is still preparing the connection when the stop comes.
  const starting = createConsumer(['127.0.0.1:1'], 'editing-test', pool, log);
  const startingProducer = createProducer(['127.0.0.1:1'], 'editing', log);
  const started = Promise.all([starting.run(), startingProducer.connect()]);
  await Promise.all([starting.disconnect(), startingProducer.disconnect()]);
  await started;
  await pool.end();
});
