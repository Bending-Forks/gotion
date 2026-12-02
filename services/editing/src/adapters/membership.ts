import type { FastifyBaseLogger } from 'fastify';
import CircuitBreaker from 'opossum';
import type { Access, UserId } from '../app/access.ts';
import type { WorkspaceId } from '../domain/page.ts';
import type { components } from './membership-api.ts';
import { accessOf } from './roles.ts';

type Answer = { status: number; type: string; body: string };

// ponytail: the timeout, the circuit and the cache of the negative answers take the values of the Go services until the services are measured on the reference deployment.
const defaults = { timeout: 2000, negativeTtl: 5000, negativeMax: 10_000 };

/**
 * The query to Membership for the role of a user in a workspace, at `baseUrl`, which the roles
 * adapter makes only when the copy of the roles has no row. `access` resolves with the access the
 * role gives, or undefined, which denies the check, when the user is no member or Membership did
 * not answer: the call failed, took longer than `timeout` with its one retry, got a 5xx twice,
 * answered outside its contract or found the circuit open. The checks of a pair of user and
 * workspace made while a call for it is under way share that call.
 *
 * The circuit opens when at least 6 calls in 10 s all failed, an answer outside the contract
 * counting as a failure, as the breaker of the Go services does after 6 failures in a row, and
 * lets one call through after 60 s. The negative answers are
 * kept for `negativeTtl`, so a non-member who probes the pages of a workspace costs Membership one
 * call per `negativeTtl`, for at most `negativeMax` pairs of user and workspace.
 */
export function createMembershipClient(baseUrl: string, log: FastifyBaseLogger, options: Partial<typeof defaults> = {}) {
  const { timeout, negativeTtl, negativeMax } = { ...defaults, ...options };
  const breaker = new CircuitBreaker((url: URL) => ask(url, timeout), { name: 'membership', timeout: false, volumeThreshold: 6, errorThresholdPercentage: 99, resetTimeout: 60_000 });
  // The time until which each pair of workspace and user is no member, in the order they were refused.
  const negatives = new Map<string, number>();
  // The call under way for each pair, which the checks of that pair made meanwhile share.
  const calls = new Map<string, Promise<Access | undefined>>();
  return {
    async access(user: UserId, workspace: WorkspaceId): Promise<Access | undefined> {
      const key = `${workspace} ${user}`;
      if ((negatives.get(key) ?? 0) > Date.now()) return undefined;
      negatives.delete(key);
      let call = calls.get(key);
      if (!call) {
        call = breaker
          .fire(new URL(`/internal/v1/workspaces/${encodeURIComponent(workspace)}/members/${encodeURIComponent(user)}/role`, baseUrl))
          .then(
            (access) => {
              if (access) return access;
              if (negatives.size >= negativeMax) negatives.delete(negatives.keys().next().value!);
              negatives.set(key, Date.now() + negativeTtl);
              return undefined;
            },
            (err: unknown) => {
              log.warn({ err, user, workspace }, 'Membership did not tell the role of a user, so the check is denied');
              return undefined;
            },
          )
          .finally(() => calls.delete(key));
        calls.set(key, call);
      }
      return call;
    },
  };
}

// The access the role of the answer gives, or undefined for a 404, the answer for a user who is no member; any other answer is outside the contract and throws, so the circuit counts it as a failure.
async function ask(url: URL, timeout: number): Promise<Access | undefined> {
  const { status, type, body } = await send(url, timeout);
  if (status === 404) return undefined;
  const access = status === 200 && JSON_TYPE.test(type) ? accessOf((JSON.parse(body) as Partial<components['schemas']['RoleBody']> | null)?.role) : undefined;
  if (!access) throw new Error(`Membership answered the role with ${status} ${body.slice(0, 200)}`);
  return access;
}

const JSON_TYPE = /^application\/json\s*(;|$)/i;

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
