import type { FastifyBaseLogger } from 'fastify';
import { Client, type Pool, type PoolClient } from 'pg';
import type { SessionExits, UserId } from '../app/access.ts';
import type { EditingSessions } from '../app/session.ts';
import type { WorkspaceId } from '../domain/page.ts';

// The channel of PostgreSQL that carries the exits to every instance of Editing.
const CHANNEL = 'session_exits';

type Exit = { workspace: WorkspaceId; user?: UserId };

/**
 * The session exits as a NOTIFY of PostgreSQL in the transaction of `db`, the one that takes the
 * access from the copy of the roles: PostgreSQL delivers it to every instance that listens only when
 * that transaction commits, and never if it rolls back.
 */
export function createSessionExits(db: Pool | PoolClient): SessionExits {
  const notify = async (exit: Exit) => void (await db.query('SELECT pg_notify($1, $2)', [CHANNEL, JSON.stringify(exit)]));
  return {
    leave: (user, workspace) => notify({ workspace, user }),
    leaveAll: (workspace) => notify({ workspace }),
  };
}

/**
 * Listens to the session exits on a connection of its own, and makes the sessions of this instance
 * follow them. A notification sent while the connection is down is lost, so each time the connection
 * is made, the first included, the sessions check again every user with a page open; a connection
 * that drops is made again after a second, until `close`.
 */
export function listenSessionExits(databaseUrl: string, sessions: Pick<EditingSessions, 'revoke' | 'recheck'>, log: FastifyBaseLogger) {
  const stop = new AbortController();
  let client: Client | undefined;
  const listen = async () => {
    while (!stop.signal.aborted) {
      const connection = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 2000 });
      const { promise: lost, resolve: drop } = Promise.withResolvers<unknown>();
      connection.on('error', drop);
      connection.on('end', () => drop(undefined));
      connection.on('notification', ({ payload }) => {
        try {
          const { workspace, user } = JSON.parse(payload ?? '') as Exit;
          sessions.revoke(workspace, user);
        } catch (err) {
          log.error({ err, payload }, 'a session exit could not be read');
        }
      });
      try {
        client = connection;
        await connection.connect();
        await connection.query(`LISTEN ${CHANNEL}`);
        void sessions.recheck();
        const err = await lost;
        if (!stop.signal.aborted) log.warn({ err }, 'lost the connection that listens to the session exits, connecting again');
      } catch (err) {
        if (!stop.signal.aborted) log.warn({ err }, 'could not listen to the session exits, trying again');
      } finally {
        client = undefined;
        await connection.end().catch(() => {});
      }
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1000);
        stop.signal.addEventListener('abort', () => resolve(clearTimeout(timer)), { once: true });
      });
    }
  };
  const listening = listen();
  return {
    async close(): Promise<void> {
      stop.abort();
      await client?.end().catch(() => {});
      await listening;
    },
  };
}
