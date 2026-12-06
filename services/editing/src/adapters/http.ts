import { STATUS_CODES } from 'node:http';
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import metrics from 'fastify-metrics';

// A check of readiness resolves when its dependency is usable and rejects otherwise.
export type Check = () => Promise<unknown>;

// A UUID in any case: the adapters then read the ids in lower case, the one spelling Editing stores them with.
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// An error as in RFC 9457, the Problem of the contracts, titled by its status.
export function problem(reply: FastifyReply, status: number, detail?: string) {
  return reply
    .code(status)
    .type('application/problem+json')
    .send({ title: STATUS_CODES[status] ?? 'Error', status, ...(detail === undefined ? {} : { detail }) });
}

// The Fastify server of Editing with the routes every service has: liveness, readiness and /metrics (Observability). Logs are JSON on the standard output, by pino.
export async function buildServer(options: { logLevel: string; ready: Record<string, Check> }): Promise<FastifyInstance> {
  // A path the router refuses, such as a parameter that is not valid percent-encoding or is too long for any id, does not match the contract either.
  const app = Fastify({ logger: { level: options.logLevel }, frameworkErrors: (err, _request, reply) => void problem(reply, 400, err.message) });
  await app.register(metrics.default, { endpoint: '/metrics' });

  // Kubernetes polls the checks every few seconds, so their requests are not logged, as fastify-metrics does for /metrics.
  const quiet = { logLevel: 'warn' } as const;

  // Liveness checks no dependency: restarting Editing does not bring its database back.
  app.get('/health/live', quiet, async () => ({ status: 'up' }));

  // Created at the first ready answer, so it tells no time before then. A restart starts a new process, so the time from a crash to readiness is this plus the wait for the restart.
  let startup: InstanceType<typeof app.metrics.client.Gauge> | undefined;
  app.get('/health/ready', quiet, async (_request, reply) => {
    const names = Object.keys(options.ready);
    const results = await Promise.allSettled(Object.values(options.ready).map((check) => check()));
    const status = Object.fromEntries(names.map((name, i) => [name, results[i]?.status === 'fulfilled' ? 'up' : 'down']));
    const ready = !Object.values(status).includes('down');
    if (ready && !startup) {
      startup = new app.metrics.client.Gauge({ name: 'editing_startup_seconds', help: 'Time from the start of the process to its first ready answer' });
      startup.set(process.uptime());
    }
    return reply.code(ready ? 200 : 503).send(status);
  });

  return app;
}
