import { setTimeout as sleep } from 'node:timers/promises';
import confluent from '@confluentinc/kafka-javascript';
import type { FastifyBaseLogger } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import type { EventEnvelope } from './events/envelope.ts';

// The client gives up connecting after 5 retries by default, which would stop Editing while Kafka is down. As many retries as librdkafka takes keep it trying, the sends included, since Editing retries an event until Kafka acknowledges it.
const retry = { retries: 2147483647 };

function client(brokers: string[], log: FastifyBaseLogger) {
  return new confluent.KafkaJS.Kafka({ kafkaJS: { brokers, retry, logger: kafkaLogger(log) } });
}

// The producer of Editing, which publishes its events directly, with no outbox (ADR-05).
export function createProducer(brokers: string[], log: FastifyBaseLogger) {
  // Every in-sync replica acknowledges an event; the idempotent producer keeps the events of a partition in order through its retries; with no message timeout an event stays in memory, sent again, until Kafka acknowledges it.
  const producer = client(brokers, log).producer({ kafkaJS: { acks: -1, idempotent: true }, 'message.timeout.ms': 0 });
  const admin = producer.dependentAdmin();
  let closing = false;
  return {
    // The client retries until a broker answers; a stop in the meantime aborts the connection, which is then no error.
    async connect(): Promise<void> {
      try {
        await producer.connect();
        await admin.connect();
      } catch (err) {
        if (!closing) throw err;
      }
    },
    async disconnect(): Promise<void> {
      closing = true;
      await admin.disconnect();
      await producer.disconnect();
    },
    // Readiness requires Kafka, because an event Editing cannot publish is lost (Observability). Listing the topics asks a broker, where the cluster id the producer also has would come from its cache.
    reachable: () => admin.listTopics({ timeout: 2000 }),
    // Publishes an event in a new envelope, keyed by the identity of its aggregate so that the events of one aggregate stay in order, and resolves once Kafka has acknowledged it.
    async publish(topic: string, { type, version, aggregateId, data }: Omit<EventEnvelope, 'eventId' | 'occurredAt'>): Promise<void> {
      const envelope: EventEnvelope = { eventId: crypto.randomUUID(), type, version, aggregateId, occurredAt: new Date().toISOString(), data };
      await producer.send({ topic, messages: [{ key: aggregateId, value: JSON.stringify(envelope) }] });
    },
  };
}

// Applies one event in tx, the transaction in which the consumer records the event as applied. An error rolls the transaction back, and the event is delivered again.
export type Handler = (tx: PoolClient, event: EventEnvelope) => Promise<void>;

// The consumers of Editing, in its consumer group: each event is applied once, its identifier recorded in the transaction of its change (Contracts).
export function createConsumer(brokers: string[], groupId: string, pool: Pool, log: FastifyBaseLogger) {
  // A new consumer group starts from the oldest event, so Editing also reads the events published before its first start.
  const consumer = client(brokers, log).consumer({ kafkaJS: { groupId, fromBeginning: true } });
  const handlers = new Map<string, Map<string, Handler>>();
  return {
    // Has handler apply the events of type and version that arrive on topic; the consumer skips the other events. Call it before run.
    handle(topic: string, type: string, version: number, handler: Handler): void {
      handlers.set(topic, (handlers.get(topic) ?? new Map<string, Handler>()).set(`${type} ${version}`, handler));
    },
    // Reads the topics of the handlers. The client stores the offset of an event, and later commits it, only once eachMessage resolves, so after the transaction; when eachMessage rejects, it delivers the event again.
    async run(): Promise<void> {
      await consumer.connect();
      await consumer.subscribe({ topics: [...handlers.keys()] });
      await consumer.run({
        eachMessage: async ({ topic, partition, message }) => {
          const event = decode(message.value);
          if (!event) {
            // Delivered again, it would fail the same way and hold up every event after it in its partition.
            log.error({ topic, partition, offset: message.offset }, 'skip a record that is not an event envelope');
            return;
          }
          const handler = handlers.get(topic)?.get(`${event.type} ${event.version}`);
          if (!handler) return;
          try {
            await apply(pool, event, handler);
          } catch (err) {
            // Tried again once a second, for instance while the database is down.
            await sleep(1000);
            throw err;
          }
        },
      });
    },
    disconnect: () => consumer.disconnect(),
  };
}

async function apply(pool: Pool, event: EventEnvelope, handler: Handler): Promise<void> {
  const tx = await pool.connect();
  let failed = false;
  try {
    await tx.query('BEGIN');
    const { rowCount } = await tx.query('SELECT FROM applied_events WHERE event_id = $1', [event.eventId]);
    if (rowCount === 0) {
      await handler(tx, event);
      // A concurrent delivery of the same event waits here for the other transaction, and gives up if that one committed.
      const recorded = await tx.query('INSERT INTO applied_events (event_id) VALUES ($1) ON CONFLICT DO NOTHING', [event.eventId]);
      if (recorded.rowCount === 0) {
        await tx.query('ROLLBACK');
        return;
      }
    }
    await tx.query('COMMIT');
  } catch (err) {
    failed = true;
    await tx.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    // A connection whose transaction failed is closed rather than reused.
    tx.release(failed);
  }
}

// The fields of the envelope the consumer relies on before a handler reads the data it knows.
function decode(value: Buffer | null): EventEnvelope | undefined {
  try {
    const e = JSON.parse(String(value));
    const valid = typeof e?.eventId === 'string' && typeof e.type === 'string' && Number.isInteger(e.version) && typeof e.aggregateId === 'string' && typeof e.occurredAt === 'string' && typeof e.data === 'object' && e.data !== null;
    return valid ? e : undefined;
  } catch {
    return undefined;
  }
}

// The client of Confluent writes its logs through pino, so they are JSON on the standard output like the others.
function kafkaLogger(log: FastifyBaseLogger): confluent.KafkaJS.Logger {
  const logger: confluent.KafkaJS.Logger = {
    info: (message, extra) => log.info(extra, message),
    error: (message, extra) => log.error(extra, message),
    warn: (message, extra) => log.warn(extra, message),
    debug: (message, extra) => log.debug(extra, message),
    namespace: () => logger,
    setLogLevel: () => {},
  };
  return logger;
}
