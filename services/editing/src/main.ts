// Reads the configuration, builds the adapters and connects them to the ports.
import { fileURLToPath } from 'node:url';
import { handleAccountEvents } from './adapters/account-events/consumer.ts';
import { readConfig } from './adapters/config.ts';
import { buildServer } from './adapters/http.ts';
import { createConsumer, createProducer } from './adapters/kafka.ts';
import { createMembershipClient } from './adapters/membership.ts';
import { handleMembershipEvents } from './adapters/membership-events/consumer.ts';
import { createPageRepository } from './adapters/page-store.ts';
import { createPool, migrate } from './adapters/postgres.ts';
import { registerRestApi } from './adapters/rest.ts';
import { createAccessCopy, createAccessLookup } from './adapters/roles.ts';

const config = readConfig(process.env);
const ready = { database: () => pool.query('SELECT 1'), kafka: () => kafka.reachable() };

const app = await buildServer({ logLevel: config.logLevel, ready });
const pool = createPool(config.databaseUrl, app.log);
const kafka = createProducer(config.kafkaBrokers, 'editing', app.log);
// One consumer per topic, each in a group of its own, so that a handler of Account that waits to publish Page Deleted holds up neither the revocations of Membership nor a rebalance of their group.
const accountEvents = createConsumer(config.kafkaBrokers, 'editing-account', pool, app.log);
const membershipEvents = createConsumer(config.kafkaBrokers, 'editing-membership', pool, app.log);
handleAccountEvents(accountEvents, 'account', kafka.publish);
handleMembershipEvents(membershipEvents, 'membership');
registerRestApi(app, { pages: createPageRepository(pool), access: createAccessLookup(createAccessCopy(pool), createMembershipClient(config.membershipUrl, app.log)) });
app.addHook('onClose', async () => {
  // Together, so that a handler waiting for the producer to publish gives up when it closes, and its consumer can stop.
  await Promise.all([accountEvents.disconnect(), membershipEvents.disconnect(), kafka.disconnect()]);
  await pool.end();
});

// Kubernetes stops a pod with SIGTERM: Fastify finishes the requests in flight, then the hook above closes Kafka and the pool.
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => void app.close());

await migrate(config.databaseUrl, fileURLToPath(new URL('../migrations', import.meta.url)), app.log);
// Listening before Kafka is connected keeps liveness free of Kafka; readiness answers that Kafka is down until it is.
await app.listen({ host: '0.0.0.0', port: config.port });
await kafka.connect();
await Promise.all([accountEvents.run(), membershipEvents.run()]);
