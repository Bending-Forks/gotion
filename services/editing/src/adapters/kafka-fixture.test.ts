import assert from 'node:assert/strict';
import { test } from 'node:test';
import confluent from '@confluentinc/kafka-javascript';
import { createTestKafka } from './kafka-fixture.ts';

const { ErrorCodes, KafkaJSAggregateError, KafkaJSCreateTopicError } = confluent.KafkaJS;
// What createTopics of the client throws when the creation of a topic fails with code.
const failure = (code: number) => new KafkaJSAggregateError('Topic creation errors', [new KafkaJSCreateTopicError('failed', 'a topic', { code })]);

test('createTopic tries again when the client loses the broker it asked, and on no other error', async () => {
  // No broker listens there: the admin client never connects, since its createTopics is replaced.
  const { admin, createTopic } = createTestKafka(['127.0.0.1:1']);
  for (const code of [ErrorCodes.ERR__DESTROY_BROKER, ErrorCodes.ERR__TRANSPORT]) {
    let calls = 0;
    admin.createTopics = async () => {
      if (++calls === 1) throw failure(code);
      return true;
    };
    await createTopic();
    assert.equal(calls, 2, `code ${code}`);
  }

  let calls = 0;
  admin.createTopics = async () => {
    calls++;
    throw failure(ErrorCodes.ERR_TOPIC_AUTHORIZATION_FAILED);
  };
  await assert.rejects(createTopic(), KafkaJSAggregateError);
  assert.equal(calls, 1);
});
