import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import confluent from '@confluentinc/kafka-javascript';

// For the integration tests against a real Kafka at `brokers`, the TEST_KAFKA_BROKERS, where they create and delete their own topics. Call connect first and close last.
export function createTestKafka(brokers: string[]) {
  const kafka = new confluent.KafkaJS.Kafka({ kafkaJS: { brokers, logLevel: confluent.KafkaJS.logLevel.NOTHING } });
  const admin = kafka.admin();
  const topics: string[] = [];
  return {
    kafka,
    admin,
    connect: () => admin.connect(),
    // A topic of its own for each test, with three partitions as compose.yaml creates them.
    async createTopic(): Promise<string> {
      const topic = `editing-test-${crypto.randomUUID()}`;
      // A broker in a container on a busy machine may take longer than the 5 s the client waits by default.
      await admin.createTopics({ topics: [{ topic, numPartitions: 3 }], timeout: 30_000 });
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
