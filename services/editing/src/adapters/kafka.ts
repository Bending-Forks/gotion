import { setTimeout as sleep } from 'node:timers/promises';
import confluent from '@confluentinc/kafka-javascript';
import type { FastifyBaseLogger } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import type { SessionPublisher } from '../app/session.ts';
import type { BlockDeletedV1 } from './events/block-deleted.v1.ts';
import type { EventEnvelope } from './events/envelope.ts';
import type { PageDeletedV1 } from './events/page-deleted.v1.ts';
import { UUID } from './http.ts';

// The events Editing publishes, all at version 1. Both belong to a page, whose PageId is the identity of their aggregate.
export type EditingEvent = { type: 'PageDeleted'; data: PageDeletedV1 } | { type: 'BlockDeleted'; data: BlockDeletedV1 };

// The client gives up connecting after 5 retries by default, which would stop Editing while Kafka is down. As many retries as librdkafka takes keep it trying, the sends included, since Editing retries an event until Kafka acknowledges it.
const retry = { retries: 2147483647 };

function client(brokers: string[], log: FastifyBaseLogger) {
  return new confluent.KafkaJS.Kafka({ kafkaJS: { brokers, retry, logger: kafkaLogger(log) } });
}

// The producer of Editing, which publishes its events directly, with no outbox (ADR-05), on topic: editing, the one channel of its events.
export function createProducer(brokers: string[], topic: string, log: FastifyBaseLogger) {
  // Every in-sync replica acknowledges an event; the idempotent producer keeps the events of a partition in order through its retries; with no message timeout an event stays in memory, sent again, until Kafka acknowledges it.
  const producer = client(brokers, log).producer({ kafkaJS: { acks: -1, idempotent: true }, 'message.timeout.ms': 0 });
  const admin = producer.dependentAdmin();
  // The last event of each page not yet acknowledged.
  const queues = new Map<string, Promise<void>>();
  let closing = false;
  let connecting: Promise<unknown> | undefined;
  // The sends still waiting for Kafka, which give up when the producer stops: the client would keep them pending, with no message timeout.
  const waiting = new Set<(err: Error) => void>();
  const disconnect = async () => {
    await admin.disconnect();
    await producer.disconnect();
  };
  return {
    // The client retries until a broker answers. A stop before connect, or while it connects, is no error: connect then returns, and leaves the producer disconnected.
    async connect(): Promise<void> {
      if (closing) return;
      const connected = (async () => {
        await producer.connect();
        await admin.connect();
      })();
      connecting = settled(connected);
      try {
        await connected;
      } catch (err) {
        if (!closing) throw err;
      } finally {
        connecting = undefined;
      }
      if (closing) await disconnect();
    },
    async disconnect(): Promise<void> {
      closing = true;
      for (const giveUp of waiting) giveUp(new Error('the producer stopped'));
      await stopWhile(() => connecting, disconnect);
    },
    // Readiness requires Kafka, because an event Editing cannot publish is lost (Observability). Listing the topics asks a broker, where the cluster id the producer also has would come from its cache.
    reachable: () => admin.listTopics({ timeout: 2000 }),
    // Publishes an event in a new envelope, keyed by the PageId of its page in lower case so that the events of one page stay in one partition, and resolves once Kafka has acknowledged it.
    publish(event: EditingEvent): Promise<void> {
      const { type, data } = event;
      // A consumer skips an envelope whose aggregateId is not a UUID, so the event would be lost after its acknowledgement.
      if (!UUID.test(data.pageId)) return Promise.reject(new Error(`the PageId of ${type} is not a UUID: ${data.pageId}`));
      const envelope = envelopeOf(event);
      const page = envelope.aggregateId;
      const message = { key: page, value: JSON.stringify(envelope) };
      // An event of a page waits for the one before it, so a retry below never lets a later event of the page pass it.
      const sent = (queues.get(page) ?? Promise.resolve()).then(async () => {
        // A send can fail before Kafka takes the event, on a full queue of the client or a topic missing for a while: it is tried again, from memory, until Kafka acknowledges it or Editing stops.
        for (;;) {
          const { promise: stopped, reject: giveUp } = Promise.withResolvers<never>();
          waiting.add(giveUp);
          try {
            return void (await Promise.race([producer.send({ topic, messages: [message] }), stopped]));
          } catch (err) {
            if (closing) throw err;
            log.warn({ err, page, type }, 'an event was not published, trying again');
            await sleep(1000);
          } finally {
            waiting.delete(giveUp);
          }
        }
      });
      const queued = sent.catch(() => {});
      queues.set(page, queued);
      void queued.then(() => queues.get(page) === queued && queues.delete(page));
      return sent;
    },
  };
}

// An event of Editing in a new envelope, whose aggregate is the page, its PageId in lower case.
export const envelopeOf = ({ type, data }: EditingEvent): EventEnvelope => ({ eventId: crypto.randomUUID(), type, version: 1, aggregateId: data.pageId.toLowerCase(), occurredAt: new Date().toISOString(), data });

// The events the sessions publish, once their operation is in the session log: Page Deleted of the sub-page of a deleted page block, which resolves once Kafka has acknowledged it, and Block Deleted, for Discussion, which nothing waits for, since the producer tries a send again until Kafka acknowledges it.
export function sessionPublisher(publish: (event: EditingEvent) => Promise<void>, log: FastifyBaseLogger): SessionPublisher {
  return {
    pageDeleted: (data) => publish({ type: 'PageDeleted', data }),
    blockDeleted({ pageId, blockId, pageBlocks }) {
      publish({ type: 'BlockDeleted', data: { pageId, blockId, pageBlocks: [...pageBlocks] } }).catch((err: unknown) => log.error({ err, pageId }, 'Block Deleted was not published'));
    },
  };
}

// Applies one event in tx, the transaction in which the consumer records the event as applied. An error rolls the transaction back, and the event is delivered again, unless it is a MalformedEventError.
export type Handler = (tx: PoolClient, event: EventEnvelope) => Promise<void>;

// The body of an event breaks the contract of its producer: the consumer logs the event and skips it.
export class MalformedEventError extends Error {
  override name = 'MalformedEventError';
}

// The identifiers `fields` of the body of `event`, which its contract requires to be UUIDs; throws MalformedEventError otherwise.
export function idsOf<F extends string>(event: EventEnvelope, ...fields: F[]): Record<F, string> {
  const data = event.data as Record<string, unknown>;
  for (const field of fields) {
    const id = data[field];
    if (typeof id !== 'string' || !UUID.test(id)) throw new MalformedEventError(`${event.type} ${event.eventId} has no UUID in ${field}`);
  }
  return data as Record<F, string>;
}

// The consumers of Editing, in its consumer group: each event is applied once, its identifier recorded in the transaction of its change (Contracts).
// `applied` learns of each event once its change is committed, and of none it skips or has already applied.
export function createConsumer(brokers: string[], groupId: string, pool: Pool, log: FastifyBaseLogger, applied: (event: EventEnvelope) => void = () => {}) {
  // A new consumer group starts from the oldest event, so Editing also reads the events published before its first start. A consumer that finds no topic of its own when it subscribes, such as one started before the topics are created, looks for it again only at the next refresh of the metadata, every 5 minutes by default: every 10 s, it reads the topic soon after it appears.
  const consumer = client(brokers, log).consumer({ kafkaJS: { groupId, fromBeginning: true, metadataMaxAge: 10_000 } });
  const handlers = new Map<string, Map<string, Handler>>();
  let closing = false;
  let connecting: Promise<unknown> | undefined;
  return {
    // Has handler apply the events of type and version that arrive on topic; the consumer skips the other events. Call it before run.
    handle(topic: string, type: string, version: number, handler: Handler): void {
      handlers.set(topic, (handlers.get(topic) ?? new Map<string, Handler>()).set(`${type} ${version}`, handler));
    },
    // Reads the topics of the handlers. The client stores the offset of an event, and later commits it, only once eachMessage resolves, so after the transaction; when eachMessage rejects, it delivers the event again.
    // The client retries until a broker answers. A stop before run, or while it connects, is no error: run then returns without reading.
    async run(): Promise<void> {
      if (closing) return;
      try {
        const connected = consumer.connect();
        connecting = settled(connected);
        try {
          await connected;
        } finally {
          connecting = undefined;
        }
        if (closing) return await consumer.disconnect();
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
              if (await apply(pool, event, handler)) applied(event);
            } catch (err) {
              // The same: its transaction has rolled back, so the event changed nothing.
              if (err instanceof MalformedEventError) {
                log.error({ err, topic, partition, offset: message.offset, eventId: event.eventId }, 'skip an event whose body breaks the contract of its producer');
                return;
              }
              // Tried again once a second, for instance while the database is down. The client delivers the event again only when it can read the stack of the rejection, so it gets an Error.
              await sleep(1000);
              throw err instanceof Error ? err : new Error('the handler of an event failed', { cause: err });
            }
          },
        });
      } catch (err) {
        if (!closing) throw err;
      }
    },
    async disconnect(): Promise<void> {
      closing = true;
      await stopWhile(() => connecting, () => consumer.disconnect());
    },
  };
}

const settled = (p: Promise<unknown>) => p.then(() => {}, () => {});

// Disconnects a client, after its connection, if one is under way, has settled. The client ignores a disconnect while it still prepares the connection and then connects all the same, so the disconnect is asked again until the connection has settled, aborted or made.
async function stopWhile(connecting: () => Promise<unknown> | undefined, disconnect: () => Promise<void>): Promise<void> {
  for (let c = connecting(); c; c = connecting()) {
    await disconnect();
    await Promise.race([c, sleep(100)]);
  }
  await disconnect();
}

// Resolves with whether this delivery applied the event.
async function apply(pool: Pool, event: EventEnvelope, handler: Handler): Promise<boolean> {
  const tx = await pool.connect();
  let failed = false;
  try {
    await tx.query('BEGIN');
    const { rowCount } = await tx.query('SELECT FROM applied_events WHERE event_id = $1', [event.eventId]);
    if (rowCount !== 0) {
      await tx.query('COMMIT');
      return false;
    }
    await handler(tx, event);
    // A concurrent delivery of the same event waits here for the other transaction, and gives up if that one committed.
    const recorded = await tx.query('INSERT INTO applied_events (event_id) VALUES ($1) ON CONFLICT DO NOTHING', [event.eventId]);
    await tx.query(recorded.rowCount === 0 ? 'ROLLBACK' : 'COMMIT');
    return recorded.rowCount !== 0;
  } catch (err) {
    failed = true;
    await tx.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    // A connection whose transaction failed is closed rather than reused.
    tx.release(failed);
  }
}

// The date-time of RFC 3339 that the envelope requires: Date.parse alone also reads a date with no time, or a bare number.
export const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/i;

// The fields of the envelope the consumer relies on before a handler reads the data it knows. The identifiers are UUIDs, in lower case as the Go chassis reads them, so an event has one identifier whatever case it was written in.
function decode(value: Buffer | null): EventEnvelope | undefined {
  try {
    const e = JSON.parse(String(value));
    const valid = UUID.test(e?.eventId) && typeof e.type === 'string' && Number.isInteger(e.version) && UUID.test(e.aggregateId) && DATE_TIME.test(e.occurredAt) && !Number.isNaN(Date.parse(e.occurredAt)) && typeof e.data === 'object' && e.data !== null && !Array.isArray(e.data);
    return valid ? { ...e, eventId: e.eventId.toLowerCase(), aggregateId: e.aggregateId.toLowerCase() } : undefined;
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
