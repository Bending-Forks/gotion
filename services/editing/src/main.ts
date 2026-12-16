// Reads the configuration, builds the adapters and connects them to the ports.
import { fileURLToPath } from 'node:url';
import { handleAccountEvents } from './adapters/account-events/consumer.ts';
import { readConfig } from './adapters/config.ts';
import { handleEditingEvents } from './adapters/editing-events.ts';
import { buildServer } from './adapters/http.ts';
import { registerExport } from './adapters/export.ts';
import { createExportReader } from './adapters/export-store.ts';
import { createConsumer, createProducer, sessionPublisher } from './adapters/kafka.ts';
import { createSessionLog } from './adapters/log-store.ts';
import { createMembershipClient } from './adapters/membership.ts';
import { handleMembershipEvents } from './adapters/membership-events/consumer.ts';
import { createMetrics } from './adapters/metrics.ts';
import { createPageRepository } from './adapters/page-store.ts';
import { createPool, migrate } from './adapters/postgres.ts';
import { createReplicaRegistry } from './adapters/replica-store.ts';
import { registerRestApi } from './adapters/rest.ts';
import { createAccessCopy, createAccessLookup } from './adapters/roles.ts';
import { listenSessionExits } from './adapters/session-exits.ts';
import { createSnapshotStore, SNAPSHOT_EVERY } from './adapters/snapshot-store.ts';
import { registerSessions, SESSION_LIMITS } from './adapters/websocket.ts';
import { EditingSessions } from './app/session.ts';

// Only a developer sets SENTRY_DSN: then the uncaught errors and the error logs go to Sentry, without cookies or bodies of
// requests; an installation has none, loads no SDK and reports nothing. The SDK reads the DSN from the environment
if (process.env.SENTRY_DSN) {
  const Sentry = await import('@sentry/node');
  Sentry.init({
    integrations: [Sentry.pinoIntegration({ log: { levels: [] }, error: { levels: ['error', 'fatal'] } })],
    dataCollection: { cookies: false, httpBodies: [], userInfo: false },
  });
}

const config = readConfig(process.env);
let replayed = false;
const ready = {
  database: () => pool.query('SELECT 1'),
  kafka: () => kafka.reachable(),
  // The pages that were being edited when Editing stopped are replayed first, so a page opens again from a tree that holds every operation acknowledged before the stop.
  replay: async () => {
    if (!replayed) throw new Error('the session logs are being replayed');
  },
};

const app = await buildServer({ logLevel: config.logLevel, ready });
const metrics = createMetrics(app);
const pool = createPool(config.databaseUrl, app.log);
// The writes of the snapshots wait their turn for two connections of their own, so that however many pages write one at once the edits always find a connection.
const snapshotWrites = createPool(config.databaseUrl, app.log, { max: 2, connectionTimeoutMillis: 0 });
const kafka = createProducer(config.kafkaBrokers, 'editing', app.log);
// One consumer per topic, each in a group of its own, so that a handler that waits to publish Page Deleted holds up neither the revocations of Membership nor a rebalance of their group.
const accountEvents = createConsumer(config.kafkaBrokers, 'editing-account', pool, app.log);
// Every event of Membership it applies changes the copy of the roles.
const membershipEvents = createConsumer(config.kafkaBrokers, 'editing-membership', pool, app.log, (event) => metrics.rolesApplied(event.occurredAt));
// Editing reads its own topic too: Page Deleted takes the deletion of a page to its sub-pages, its session and its content.
const pageEvents = createConsumer(config.kafkaBrokers, 'editing-pages', pool, app.log);
handleAccountEvents(accountEvents, 'account', kafka.publish);
handleMembershipEvents(membershipEvents, 'membership');
handleEditingEvents(pageEvents, 'editing', pool, kafka.publish);
const pages = createPageRepository(pool);
const membership = createMembershipClient(config.membershipUrl, app.log);
const access = createAccessLookup(createAccessCopy(pool), membership);
registerExport(app, { ...createExportReader(pool), mayExport: membership.mayExport });
registerRestApi(app, { pages, access, measured: metrics.measured });
const sessions = new EditingSessions({
  pages,
  access,
  log: createSessionLog(pool),
  replicas: createReplicaRegistry(pool),
  publisher: sessionPublisher(kafka.publish, app.log),
  failed: (err) => app.log.error({ err }, 'a session of a page, its snapshot or the deletion of a sub-page failed'),
  replayed: metrics.replayed,
  maxWaiting: SESSION_LIMITS.maxWaiting,
  snapshots: createSnapshotStore(pool, snapshotWrites),
  snapshotEvery: SNAPSHOT_EVERY,
  instances: config.instances,
  ordinal: config.ordinal,
});
registerSessions(app, sessions, SESSION_LIMITS, metrics.acked);
// The members who lose the access leave the sessions of this instance, and the sessions of the deleted pages close, whichever instance applied the event.
const exits = listenSessionExits(config.databaseUrl, sessions, app.log);
app.addHook('onClose', async () => {
  sessions.close();
  // Together, so that a handler waiting for the producer to publish gives up when it closes, and its consumer can stop.
  await Promise.all([accountEvents.disconnect(), membershipEvents.disconnect(), pageEvents.disconnect(), kafka.disconnect(), exits.close()]);
  await Promise.all([pool.end(), snapshotWrites.end()]);
});

// Kubernetes stops a pod with SIGTERM: Fastify finishes the requests in flight, then the hook above closes Kafka and the pool.
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => void app.close());

await migrate(config.databaseUrl, fileURLToPath(new URL('../migrations', import.meta.url)), app.log);
// Listening before Kafka is connected keeps liveness free of Kafka; readiness answers that Kafka is down until it is.
await app.listen({ host: '0.0.0.0', port: config.port });
await kafka.connect();
// The replay deletes the sub-pages a stop left behind, which publishes Page Deleted: it ends with the producer connected, before readiness and the consumers.
await sessions.replay();
replayed = true;
await Promise.all([accountEvents.run(), membershipEvents.run(), pageEvents.run()]);
