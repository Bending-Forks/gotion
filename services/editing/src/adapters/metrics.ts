import type { FastifyInstance } from 'fastify';

/** The times the client measures and sends to Editing: from a keystroke to its render (`render`) and to the arrival of its ack (`ack`), from the arrival of the operation of another collaborator to its render plus the last round trip (`remoteRender`), and from opening a page to the page accepting input (`interactive`). */
export const CLIENT_MEASURES = ['render', 'ack', 'remoteRender', 'interactive'] as const;
export type ClientMeasure = (typeof CLIENT_MEASURES)[number];

// In seconds. The targets of the latencies are bounds of buckets, so the share of requests within a target is read without interpolation.
const LATENCY = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.3, 0.5, 1, 1.5, 2.5, 5, 10];

/** The metrics of the sessions, of the copy of the roles and of the client, on the registry `/metrics` serves; each function records one sample, in seconds. */
export function createMetrics(app: FastifyInstance) {
  const { Histogram } = app.metrics.client;
  const ack = new Histogram({ name: 'editing_ack_seconds', help: 'Time from reading a Submit edit to sending its ack', buckets: LATENCY });
  const replay = new Histogram({ name: 'editing_replay_seconds', help: 'Time to replay the session log of a page when its session opens', buckets: [0.01, 0.05, 0.1, 0.5, 1, 2.5, 5, 10, 30, 60] });
  const roles = new Histogram({
    name: 'editing_roles_lag_seconds',
    help: 'Time from a change in Membership to its application in the local copy of the roles',
    buckets: [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60],
  });
  const client = new Histogram({ name: 'editing_client_seconds', help: 'The times the client measured and sent', labelNames: ['measure'], buckets: LATENCY });
  // Each measure starts at zero, or the first one after a start would only create its series, which a rate cannot tell from one that was there.
  for (const measure of CLIENT_MEASURES) client.zero({ measure });
  return {
    acked: (seconds: number) => ack.observe(seconds),
    replayed: (seconds: number) => replay.observe(seconds),
    // From the time the change occurred in Membership, so the wait in its outbox counts; a clock of Editing behind that of Membership gives 0.
    rolesApplied: (occurredAt: string) => roles.observe(Math.max(0, Date.now() - Date.parse(occurredAt)) / 1000),
    measured: (measure: ClientMeasure, seconds: number) => client.observe({ measure }, seconds),
  };
}
