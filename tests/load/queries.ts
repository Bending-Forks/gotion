// Measures the latency of each query between services as its caller sees it, from a pod in the namespace of Gotion,
// where the internal API of every service answers. The pod holds none of the repository, so this file imports nothing
// and takes its input as one JSON argument; tests/load/results/README.md has the command.
import http from 'node:http';

type Input = {
  readonly workspaceId: string;
  readonly userIds: readonly string[];
  readonly emails: readonly string[];
  readonly pageIds: readonly string[];
  /** Requests per second of each query in each mode. */
  readonly rate: number;
  readonly durationSeconds: number;
};

const input = JSON.parse(process.argv[1]!) as Input;
const pick = <T>(list: readonly T[]): T => list[Math.floor(Math.random() * list.length)]!;
const e = encodeURIComponent;
const workspace = e(input.workspaceId);
const users = (n: number) => Array.from({ length: n }, () => `userId=${e(pick(input.userIds))}`).join('&');

// Each query a service makes to another, with a path drawn from the seeded workspace at every request; the role of a user who is no member answers 404.
const QUERIES: readonly { name: string; callers: string; url: () => string }[] = [
  { name: 'role', callers: 'Account, Editing', url: () => `http://membership:8080/internal/v1/workspaces/${workspace}/members/${e(pick(input.userIds))}/role` },
  { name: 'roleOfNonMember', callers: 'Account, Editing', url: () => `http://membership:8080/internal/v1/workspaces/${workspace}/members/${crypto.randomUUID()}/role` },
  { name: 'fellows', callers: 'Account', url: () => `http://membership:8080/internal/v1/users/${e(pick(input.userIds))}/fellows?${users(10)}` },
  { name: 'members', callers: 'Discussion', url: () => `http://membership:8080/internal/v1/workspaces/${workspace}/members?${users(2)}` },
  { name: 'workspaces', callers: 'API gateway', url: () => `http://membership:8080/internal/v1/users/${e(pick(input.userIds))}/workspaces` },
  { name: 'userByEmail', callers: 'Membership', url: () => `http://account:8080/internal/v1/users?email=${e(pick(input.emails))}` },
  { name: 'workspaceNames', callers: 'API gateway', url: () => `http://account:8080/internal/v1/workspaces?id=${workspace}` },
  { name: 'mainWorkspace', callers: 'API gateway', url: () => `http://account:8080/internal/v1/users/${e(pick(input.userIds))}/main-workspace` },
  { name: 'pageWorkspace', callers: 'Discussion', url: () => `http://editing:8080/internal/v1/pages/${e(pick(input.pageIds))}/workspace` },
];

// warm keeps the connection open between requests, as the client of a caller does; cold opens a new one, with its DNS lookup, for every request.
const MODES = { warm: () => new http.Agent({ keepAlive: true }), cold: () => false as const };

/** Resolves with the status and the milliseconds from the request to the end of the body, or rejects on a network error or after 10 s. */
function get(url: string, agent: http.Agent | false): Promise<{ status: number; ms: number }> {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const request = http.get(url, { agent, headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) }, (response) => {
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode!, ms: performance.now() - start }));
      response.resume();
    });
    request.on('error', reject);
  });
}

// The nearest rank of tests/load/stats.ts, which the pod does not have.
const rank = (sorted: readonly number[], p: number) => Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]! * 1000) / 1000;

/** Starts a request every 1/rate s for the duration, whether or not the one before has answered, so a slow answer does not delay the next. */
async function measure(query: (typeof QUERIES)[number], mode: keyof typeof MODES) {
  const agent = MODES[mode]();
  const samples: number[] = [];
  const statuses: Record<number, number> = {};
  const errors: string[] = [];
  const pending: Promise<void>[] = [];
  const end = Date.now() + input.durationSeconds * 1000;
  for (let next = Date.now(); next < end; next += 1000 / input.rate) {
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, next - Date.now())));
    pending.push(
      get(query.url(), agent).then(
        ({ status, ms }) => {
          samples.push(ms);
          statuses[status] = (statuses[status] ?? 0) + 1;
        },
        (err: Error) => void errors.push(err.message),
      ),
    );
  }
  await Promise.all(pending);
  if (agent) agent.destroy();
  const sorted = samples.sort((a, b) => a - b);
  const at = (p: number) => (sorted.length ? rank(sorted, p) : null);
  return { query: query.name, callers: query.callers, mode, count: sorted.length, statuses, errors: errors.length, p50Ms: at(0.5), p95Ms: at(0.95), p99Ms: at(0.99), p999Ms: at(0.999), maxMs: at(1) };
}

const startedAt = new Date().toISOString();
const results = await Promise.all(QUERIES.flatMap((query) => (Object.keys(MODES) as (keyof typeof MODES)[]).map((mode) => measure(query, mode))));
console.log(JSON.stringify({ startedAt, rate: input.rate, durationSeconds: input.durationSeconds, results }, null, 2));
