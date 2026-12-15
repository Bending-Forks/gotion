import { after, before, describe, test } from 'node:test';
import Fastify from 'fastify';
import { Pool } from 'pg';
import { block } from '../app/session-fixture.ts';
import { handleAccountEvents } from './account-events/consumer.ts';
import { createMigratedDatabase } from './database-fixture.ts';
import { handleEditingEvents } from './editing-events.ts';
import { applied, createTestKafka, eventually, testEvent } from './kafka-fixture.ts';
import { createConsumer, createProducer } from './kafka.ts';
import { createSessionLog } from './log-store.ts';
import { createPageRepository } from './page-store.ts';
import { listenSessionExits } from './session-exits.ts';

// Integration test against a real Kafka and PostgreSQL: TEST_KAFKA_BROKERS names the brokers, where the test creates and deletes its own topics, and TEST_DATABASE_URL a server where it may create and drop a database.
const brokers = process.env.TEST_KAFKA_BROKERS?.split(',');
const server = process.env.TEST_DATABASE_URL;
const testKafka = createTestKafka(brokers ?? []);

describe('the consumer of the events of Editing', { skip: (!brokers || !server) && 'TEST_KAFKA_BROKERS or TEST_DATABASE_URL is not set' }, () => {
  let pool: Pool | undefined;
  let close: (() => Promise<void>) | undefined;
  let account: string;
  let consumer: ReturnType<typeof createConsumer> | undefined;
  let producer: ReturnType<typeof createProducer> | undefined;
  let listener: ReturnType<typeof listenSessionExits> | undefined;
  // The pages whose sessions the instance that listens was told to close.
  const closed: string[] = [];

  before(async () => {
    await testKafka.connect();
    let url: string;
    ({ url, pool, close } = await createMigratedDatabase(server!));
    account = await testKafka.createTopic();
    const editing = await testKafka.createTopic();
    producer = createProducer(brokers!, editing, Fastify().log);
    await producer.connect();
    // One consumer for both topics, where Editing has a group for each.
    consumer = createConsumer(brokers!, `editing-test-${crypto.randomUUID()}`, pool, Fastify().log);
    handleAccountEvents(consumer, account, producer.publish);
    handleEditingEvents(consumer, editing, pool, producer.publish);
    let listening = false;
    listener = listenSessionExits(url, { revoke: () => {}, pageDeleted: (page) => void closed.push(page), recheck: async () => void (listening = true), treeChanged: () => {} }, Fastify().log);
    await eventually('the instance listens to the session exits', async () => listening);
    await consumer.run();
  });
  after(async () => {
    try {
      await Promise.all([consumer?.disconnect(), producer?.disconnect(), listener?.close()]);
      await testKafka.close();
    } finally {
      await close?.();
    }
  });

  test('Workspace Deleted deletes the root page, then every page under it, level by level, with the session and the content of each', async () => {
    const pages = createPageRepository(pool!);
    const log = createSessionLog(pool!);
    const workspace = crypto.randomUUID();
    const created = testEvent('WorkspaceCreated', workspace, { workspaceId: workspace, creatorId: crypto.randomUUID() });
    await testKafka.send(account, workspace, [JSON.stringify(created)]);
    await eventually('the root page is created', async () => applied(pool!, created));
    const root = (await pages.getRoot(workspace))!;
    const experiments = root.createSubPage(crypto.randomUUID());
    const trial = experiments.createSubPage(crypto.randomUUID());
    for (const page of [experiments, trial]) await pages.add(page);
    for (const page of [root, experiments, trial]) await log.append(page.id, 1, block(1, 1));

    const deleted = testEvent('WorkspaceDeleted', workspace, { workspaceId: workspace });
    await testKafka.send(account, workspace, [JSON.stringify(deleted)]);
    await eventually('every page of the workspace is gone, with its log', async () => {
      const { rowCount } = await pool!.query('SELECT FROM pages WHERE workspace_id = $1 UNION ALL SELECT FROM session_log WHERE page_id = ANY($2)', [workspace, [root.id, experiments.id, trial.id]]);
      return rowCount === 0;
    });
    await eventually('the session of every page is closed', async () => [root.id, experiments.id, trial.id].every((page) => closed.includes(page)));
  });
});
