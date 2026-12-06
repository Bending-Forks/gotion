import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import confluent from '@confluentinc/kafka-javascript';
import type { Pool } from 'pg';
import type { EventEnvelope } from './events/envelope.ts';

const { ErrorCodes } = confluent.KafkaJS;

// For the integration tests against a real Kafka at `brokers`, the TEST_KAFKA_BROKERS, where they create and delete their own topics. Call connect first and close last.
export function createTestKafka(brokers: string[]) {
  const kafka = new confluent.KafkaJS.Kafka({ kafkaJS: { brokers, logLevel: confluent.KafkaJS.logLevel.NOTHING } });
  const admin = kafka.admin();
  const topics: string[] = [];
  return {
    kafka,
    admin,
    connect: () => admin.connect(),
    // A topic of its own for each test, with three partitions as compose.yaml creates them: topic, when the test needs its name before the topic exists.
    async createTopic(topic = `editing-test-${crypto.randomUUID()}`): Promise<string> {
      // A broker in a container on a busy machine may take longer than the 5 s the client waits by default.
      const create = () => admin.createTopics({ topics: [{ topic, numPartitions: 3 }], timeout: 30_000 });
      // Once it knows the brokers of the cluster, the client closes its connection to the bootstrap broker, and fails a request still waiting there: right after connect, that can be this one. librdkafka asks to send such a request again, and the client counts a topic that the first request did create as created.
      await create().catch((err) => {
        if (!err?.errors?.every((e: { code?: number }) => e.code === ErrorCodes.ERR__DESTROY_BROKER || e.code === ErrorCodes.ERR__TRANSPORT)) throw err;
        return create();
      });
      topics.push(topic);
      return topic;
    },
    // Writes raw records to topic, as another service would; the producer is closed even when the send fails, or it would keep the process alive.
    async send(topic: string, key: string, values: string[]): Promise<void> {
      const producer = kafka.producer();
      await producer.connect();
      try {
        await producer.send({ topic, messages: values.map((value) => ({ key, value })) });
      } finally {
        await producer.disconnect();
      }
    },
    async close(): Promise<void> {
      try {
        if (topics.length) await admin.deleteTopics({ topics });
      } finally {
        await admin.disconnect();
      }
    },
  };
}

export async function eventually(what: string, check: () => Promise<boolean>): Promise<void> {
  for (const deadline = Date.now() + 30_000; Date.now() < deadline; await sleep(100)) if (await check()) return;
  assert.fail(`timed out waiting until ${what}`);
}

// An event as its producer publishes it, keyed by aggregateId.
export const testEvent = (type: string, aggregateId: string, data: object): EventEnvelope => ({
  eventId: crypto.randomUUID(),
  type,
  version: 1,
  aggregateId,
  occurredAt: new Date().toISOString(),
  data,
});

// Whether the consumer has applied event, on the database of pool.
export const applied = async (pool: Pool, event: EventEnvelope) => (await pool.query('SELECT FROM applied_events WHERE event_id = $1', [event.eventId])).rowCount === 1;
