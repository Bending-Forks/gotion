import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import Fastify from 'fastify';
import { Pool } from 'pg';
import { createTestDatabase } from '../database-fixture.ts';
import type { EventEnvelope } from '../events/envelope.ts';
import { createTestKafka, eventually } from '../kafka-fixture.ts';
import { createConsumer } from '../kafka.ts';
import { migrate } from '../postgres.ts';
import { createAccessCopy } from '../roles.ts';
import { listenSessionExits } from '../session-exits.ts';
import { handleMembershipEvents } from './consumer.ts';

// Integration test against a real Kafka and PostgreSQL: TEST_KAFKA_BROKERS names the brokers, where the test creates and deletes its own topics, and TEST_DATABASE_URL a server where it may create and drop a database.
const brokers = process.env.TEST_KAFKA_BROKERS?.split(',');
const server = process.env.TEST_DATABASE_URL;
const testKafka = createTestKafka(brokers ?? []);

// An event of Membership as it publishes it, keyed by the workspace.
const event = (type: string, data: { workspaceId: string; userId?: string; role?: string }): EventEnvelope => ({
  eventId: crypto.randomUUID(),
  type,
  version: 1,
  aggregateId: data.workspaceId,
  occurredAt: new Date().toISOString(),
  data,
});

describe('the consumer of the events of Membership', { skip: (!brokers || !server) && 'TEST_KAFKA_BROKERS or TEST_DATABASE_URL is not set' }, () => {
  let pool: Pool | undefined;
  let drop: (() => Promise<void>) | undefined;
  let topic: string;
  let consumer: ReturnType<typeof createConsumer> | undefined;
  let listener: ReturnType<typeof listenSessionExits> | undefined;
  // The session exits that reached the instance, as workspace and user, or workspace alone for the whole membership.
  const exits: string[] = [];
  // The events the consumer told of once their change was committed.
  const reported: string[] = [];

  before(async () => {
    await testKafka.connect();
    let url: string;
    ({ url, drop } = await createTestDatabase(server!));
    await migrate(url, fileURLToPath(new URL('../../../migrations', import.meta.url)), { debug() {}, info() {}, warn() {}, error() {} });
    pool = new Pool({ connectionString: url });
    topic = await testKafka.createTopic();
    consumer = createConsumer(brokers!, `editing-test-${crypto.randomUUID()}`, pool, Fastify().log, (e) => void reported.push(e.eventId));
    handleMembershipEvents(consumer, topic);
    let listening = false;
    listener = listenSessionExits(url, { revoke: (workspace, user) => void exits.push(user ? `${workspace} ${user}` : workspace), recheck: async () => void (listening = true) }, Fastify().log);
    await eventually('the instance listens to the session exits', async () => listening);
    await consumer.run();
  });
  after(async () => {
    try {
      await listener?.close();
      await consumer?.disconnect();
      await pool?.end();
      await testKafka.close();
    } finally {
      await drop?.();
    }
  });

  const applied = async (e: EventEnvelope) => (await pool!.query('SELECT FROM applied_events WHERE event_id = $1', [e.eventId])).rowCount === 1;
  const publish = async (...events: EventEnvelope[]) => {
    await testKafka.send(topic, events[0]!.aggregateId, events.map((e) => JSON.stringify(e)));
    await eventually(`${events.at(-1)!.type} is applied`, () => applied(events.at(-1)!));
  };
  const access = (user: string, workspace: string) => createAccessCopy(pool!).get(user, workspace);

  test('turns the role of a member into an access, and follows its changes', async () => {
    const [workspace, admin, editor, viewer] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    await publish(
      event('MemberJoined', { workspaceId: workspace, userId: admin, role: 'Admin' }),
      event('MemberJoined', { workspaceId: workspace, userId: editor, role: 'Editor' }),
      event('MemberJoined', { workspaceId: workspace, userId: viewer, role: 'Viewer' }),
    );
    assert.deepEqual([await access(admin, workspace), await access(editor, workspace), await access(viewer, workspace)], ['change', 'change', 'read']);

    await publish(event('MemberRoleChanged', { workspaceId: workspace, userId: editor, role: 'Viewer' }), event('MemberRoleChanged', { workspaceId: workspace, userId: viewer, role: 'Editor' }));
    assert.deepEqual([await access(editor, workspace), await access(viewer, workspace)], ['read', 'change']);
  });

  test('takes the access from a member who is removed or leaves, and from every member of a deleted membership', async () => {
    const [workspace, other, removed, leaving, staying] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    await publish(...[removed, leaving, staying].map((userId) => event('MemberJoined', { workspaceId: workspace, userId, role: 'Editor' })));
    await publish(event('MemberJoined', { workspaceId: other, userId: staying, role: 'Viewer' }));

    await publish(event('MemberRemoved', { workspaceId: workspace, userId: removed }), event('MemberLeft', { workspaceId: workspace, userId: leaving }));
    assert.deepEqual([await access(removed, workspace), await access(leaving, workspace), await access(staying, workspace)], [undefined, undefined, 'change']);

    await publish(event('WorkspaceMembershipDeleted', { workspaceId: workspace }));
    assert.deepEqual([await access(staying, workspace), await access(staying, other)], [undefined, 'read']);
    await eventually('the exits reach the listener', async () => exits.includes(workspace));
    assert.deepEqual(
      exits.filter((exit) => exit.startsWith(workspace)),
      [`${workspace} ${removed}`, `${workspace} ${leaving}`, workspace],
      'each loss of the access makes its users leave the sessions, in the order of the events',
    );
  });

  test('applies an event delivered twice once, so a repeated Member Joined does not undo a later change', async () => {
    const [workspace, user] = [crypto.randomUUID(), crypto.randomUUID()];
    const joined = event('MemberJoined', { workspaceId: workspace, userId: user, role: 'Editor' });
    await publish(joined, event('MemberRoleChanged', { workspaceId: workspace, userId: user, role: 'Viewer' }), joined, event('MemberLeft', { workspaceId: crypto.randomUUID(), userId: user }));
    assert.equal(await access(user, workspace), 'read');
  });

  test('skips a Member Removed without its user, and applies the events after it', async () => {
    const [workspace, user] = [crypto.randomUUID(), crypto.randomUUID()];
    const broken = event('MemberRemoved', { workspaceId: workspace });
    await publish(event('MemberJoined', { workspaceId: workspace, userId: user, role: 'Editor' }), broken, event('MemberRoleChanged', { workspaceId: workspace, userId: user, role: 'Viewer' }));
    assert.equal(await applied(broken), false);
    assert.equal(await access(user, workspace), 'read');
  });

  test('gives no access for a role Editing does not know', async () => {
    const [workspace, user] = [crypto.randomUUID(), crypto.randomUUID()];
    await publish(event('MemberJoined', { workspaceId: workspace, userId: user, role: 'Editor' }), event('MemberRoleChanged', { workspaceId: workspace, userId: user, role: 'Owner' }));
    assert.equal(await access(user, workspace), undefined);
    await eventually('the user leaves the sessions', async () => exits.includes(`${workspace} ${user}`));
  });

  test('tells of an event once its change is committed, once even when it is delivered twice', async () => {
    const workspace = crypto.randomUUID();
    const joined = event('MemberJoined', { workspaceId: workspace, userId: crypto.randomUUID(), role: 'Editor' });
    // The last event is read after both copies of the first.
    const last = event('MemberJoined', { workspaceId: workspace, userId: crypto.randomUUID(), role: 'Viewer' });
    await publish(joined, joined, last);
    await eventually('the last event is told of', async () => reported.includes(last.eventId));
    assert.equal(reported.filter((id) => id === joined.eventId).length, 1);
  });
});
