import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import Fastify from 'fastify';
import { Pool } from 'pg';
import { examples } from '../contract-fixture.ts';
import { createMigratedDatabase } from '../database-fixture.ts';
import type { EventEnvelope } from '../events/envelope.ts';
import { applied, createTestKafka, eventually, testEvent } from '../kafka-fixture.ts';
import { createConsumer, type EditingEvent } from '../kafka.ts';
import { handleAccountEvents } from './consumer.ts';

// Integration test against a real Kafka and PostgreSQL: TEST_KAFKA_BROKERS names the brokers, where the test creates and deletes its own topics, and TEST_DATABASE_URL a server where it may create and drop a database.
const brokers = process.env.TEST_KAFKA_BROKERS?.split(',');
const server = process.env.TEST_DATABASE_URL;
const testKafka = createTestKafka(brokers ?? []);

// An event of Account as it publishes it, keyed by the workspace.
const event = (type: string, workspaceId: string) => testEvent(type, workspaceId, type === 'WorkspaceCreated' ? { workspaceId, creatorId: crypto.randomUUID() } : { workspaceId });

describe('the consumer of the events of Account', { skip: (!brokers || !server) && 'TEST_KAFKA_BROKERS or TEST_DATABASE_URL is not set' }, () => {
  let pool: Pool | undefined;
  let close: (() => Promise<void>) | undefined;
  let topic: string;
  let consumer: ReturnType<typeof createConsumer> | undefined;
  // Page Deleted as the consumer publishes it, to a Kafka that is up while kafkaUp is true.
  const published: EditingEvent[] = [];
  let attempts = 0;
  let kafkaUp = true;

  before(async () => {
    await testKafka.connect();
    ({ pool, close } = await createMigratedDatabase(server!));
    topic = await testKafka.createTopic();
    consumer = createConsumer(brokers!, `editing-test-${crypto.randomUUID()}`, pool, Fastify().log);
    handleAccountEvents(consumer, topic, async (e) => {
      attempts++;
      if (!kafkaUp) throw new Error('Kafka is down');
      published.push(e);
    });
    await consumer.run();
  });
  after(async () => {
    try {
      await consumer?.disconnect();
      await testKafka.close();
    } finally {
      await close?.();
    }
  });

  const send = async (...events: EventEnvelope[]) => testKafka.send(topic, events[0]!.aggregateId, events.map((e) => JSON.stringify(e)));
  const rootPages = async (workspace: string) => (await pool!.query<{ id: string }>('SELECT id FROM pages WHERE workspace_id = $1 AND parent_id IS NULL', [workspace])).rows.map((r) => r.id);

  test('a workspace has exactly one root page, even when Workspace Created arrives twice', async () => {
    const workspace = crypto.randomUUID();
    const created = event('WorkspaceCreated', workspace);
    // The same event delivered again, then another Workspace Created of the workspace, in upper case.
    const again = event('WorkspaceCreated', workspace.toUpperCase());
    await send(created, created, again);
    await eventually('both events are applied', async () => (await applied(pool!, created)) && (await applied(pool!, again)));

    assert.equal((await rootPages(workspace)).length, 1);
  });

  test('a Workspace Created whose workspace is not a UUID is skipped, and the events after it are applied', async () => {
    const workspace = crypto.randomUUID();
    const broken = { ...event('WorkspaceCreated', workspace), data: { workspaceId: 'not-a-uuid', creatorId: crypto.randomUUID() } };
    const created = event('WorkspaceCreated', workspace);
    await send(broken, created);
    await eventually('the next event is applied', async () => applied(pool!, created));

    assert.equal(await applied(pool!, broken), false);
    assert.equal((await rootPages(workspace)).length, 1);
  });

  test('the events Editing expects of Account, in its api/contracts/editing/, create the root page of the workspace, then delete it', async () => {
    const { WorkspaceCreated: created, WorkspaceDeleted: deleted } = Object.fromEntries(examples('account/api/contracts/editing/*.json').map(({ event }) => [event!.type, event!]));
    const workspace = String(created!.data.workspaceId);
    await send(created!);
    await eventually('Workspace Created is applied', async () => applied(pool!, created!));
    assert.equal((await rootPages(workspace)).length, 1);

    assert.equal(deleted!.data.workspaceId, workspace);
    await send(deleted!);
    await eventually('Workspace Deleted is applied', async () => applied(pool!, deleted!));
    assert.deepEqual(await rootPages(workspace), []);
  });

  test('Workspace Deleted removes the root page and publishes Page Deleted for it', async () => {
    const workspace = crypto.randomUUID();
    const created = event('WorkspaceCreated', workspace);
    await send(created);
    await eventually('the root page is created', async () => applied(pool!, created));
    const [root] = await rootPages(workspace);

    const deleted = event('WorkspaceDeleted', workspace);
    await send(deleted, deleted);
    await eventually('the workspace is deleted', async () => applied(pool!, deleted));

    assert.deepEqual(await rootPages(workspace), []);
    assert.deepEqual(
      published.filter((e) => e.data.pageId === root),
      [{ type: 'PageDeleted', data: { pageId: root } }],
    );
  });

  test('the root page stays until Page Deleted is published, then goes', async () => {
    const workspace = crypto.randomUUID();
    const created = event('WorkspaceCreated', workspace);
    await send(created);
    await eventually('the root page is created', async () => applied(pool!, created));
    const [root] = await rootPages(workspace);

    kafkaUp = false;
    attempts = 0;
    const deleted = event('WorkspaceDeleted', workspace);
    await send(deleted);
    await eventually('the deletion is tried twice', async () => attempts >= 2);
    assert.deepEqual(await rootPages(workspace), [root], 'the root page was deleted while Page Deleted was not published');
    assert.equal(await applied(pool!, deleted), false);

    kafkaUp = true;
    await eventually('the workspace is deleted', async () => applied(pool!, deleted));
    assert.deepEqual(await rootPages(workspace), []);
    assert.equal(published.filter((e) => e.data.pageId === root).length, 1);
  });
});
