import type { FastifyBaseLogger } from 'fastify';
import CircuitBreaker from 'opossum';
import { RolesUnavailableError, type Access, type UserId } from '../app/access.ts';
import type { WorkspaceId } from '../domain/page.ts';
import type { components } from './membership-api.ts';
import { accessOf } from './roles.ts';

type Role = components['schemas']['Role'];

type Answer = { status: number; type: string; body: string };

const defaults = { timeout: 250, negativeTtl: 5000, negativeMax: 10_000 };

/**
 * The query to Membership for the role of a user in a workspace, at `baseUrl`, used on a miss of
 * the local copy and on every export. `access` resolves with the access the
 * role gives, or undefined, which denies the check, when the user is no member. It rejects with
 * `RolesUnavailableError` when Membership did not answer: the call failed, took longer than
 * `timeout` with its one retry, got a 5xx twice, answered outside its contract or found the
 * circuit open. Each check makes its own call, so a check that starts after a revocation never
 * takes an answer read before it.
 *
 * The circuit opens when at least 6 calls were made in 10 s and more than 99% of them failed,
 * which below 100 calls means all of them, an answer outside the contract counting as a failure;
 * the breaker of the Go services opens after 6 failures in a row. It lets one call through after
 * 5 s, as theirs does. The negative answers are kept for `negativeTtl`, for at most `negativeMax`
 * pairs of user and workspace: while the answer of a pair is kept, its checks make no call, though
 * checks that miss the cache at the same moment each make their own.
 */
export function createMembershipClient(baseUrl: string, log: FastifyBaseLogger, options: Partial<typeof defaults> = {}) {
  const { timeout, negativeTtl, negativeMax } = { ...defaults, ...options };
  const breaker = new CircuitBreaker((url: URL) => ask(url, timeout), { name: 'membership', timeout: false, volumeThreshold: 6, errorThresholdPercentage: 99, resetTimeout: 5_000 });
  // The time until which each pair of workspace and user is no member, in the order they were refused.
  const negatives = new Map<string, number>();
  async function roleOf(user: UserId, workspace: WorkspaceId) {
    try {
      return await breaker.fire(new URL(`/internal/v1/workspaces/${encodeURIComponent(workspace)}/members/${encodeURIComponent(user)}/role`, baseUrl));
    } catch (err) {
      log.warn({ err, user, workspace }, 'Membership did not tell the role of a user, so the request is refused');
      throw new RolesUnavailableError(user, workspace, { cause: err });
    }
  }

  return {
    async mayExport(user: UserId, workspace: WorkspaceId) {
      const role = await roleOf(user, workspace);
      return role === undefined ? undefined : role === 'Admin';
    },
    async access(user: UserId, workspace: WorkspaceId): Promise<Access | undefined> {
      const key = `${workspace} ${user}`;
      if ((negatives.get(key) ?? 0) > Date.now()) return undefined;
      negatives.delete(key);
      const access = accessOf(await roleOf(user, workspace));
      if (access) return access;
      if (negatives.size >= negativeMax) negatives.delete(negatives.keys().next().value!);
      negatives.set(key, Date.now() + negativeTtl);
      return undefined;
    },
  };
}

// The role, or undefined for a 404 with a problem, the answer for a user who is no member; any other answer, such as the 404 of a proxy, is outside the contract and throws, so the circuit counts it as a failure.
async function ask(url: URL, timeout: number): Promise<Role | undefined> {
  const { status, type, body } = await send(url, timeout);
  if (status === 404 && PROBLEM_TYPE.test(type)) {
    const problem = JSON.parse(body) as Partial<components['schemas']['Problem']> | null;
    if (typeof problem?.title === 'string' && problem.status === 404) return undefined;
  }
  const role = status === 200 && JSON_TYPE.test(type) ? (JSON.parse(body) as Partial<components['schemas']['RoleBody']> | null)?.role : undefined;
  if (!role || !accessOf(role)) throw new Error(`Membership answered the role with ${status} ${body.slice(0, 200)}`);
  return role;
}

const JSON_TYPE = /^application\/json\s*(;|$)/i;
const PROBLEM_TYPE = /^application\/problem\+json\s*(;|$)/i;

// One call, with one retry on a failure or a 5xx, both within `timeout`; the queries only read, so a retry is safe. The body is read within the timeout too.
async function send(url: URL, timeout: number): Promise<Answer> {
  const signal = AbortSignal.timeout(timeout);
  const attempt = async (): Promise<Answer> => {
    // A redirect is outside the contract: fetch fails on it rather than follow it.
    const response = await fetch(url, { signal, redirect: 'error', headers: { accept: 'application/json' } });
    if (response.status >= 500) {
      // The retry goes at once, without waiting for a body that is not needed and may be slow.
      await response.body?.cancel();
      throw new Error(`Membership answered ${response.status}`);
    }
    return { status: response.status, type: response.headers.get('content-type') ?? '', body: await response.text() };
  };
  try {
    return await attempt();
  } catch (err) {
    if (signal.aborted) throw err;
    return attempt();
  }
}
