import { Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import type { FastifyBaseLogger } from 'fastify';
import { Client, type Pool, type PoolClient } from 'pg';
import type { SessionExits, UserId } from '../app/access.ts';
import type { SessionClosing } from '../app/page-deleted.ts';
import type { EditingSessions } from '../app/session.ts';
import type { PageId } from '../domain/document.ts';
import type { WorkspaceId } from '../domain/page.ts';

// The channel of PostgreSQL that carries the exits to every instance of Editing: the users who lose the access to a workspace, and the sessions of the deleted pages.
const CHANNEL = 'session_exits';

// The channel on which the table `pages` notifies, from a trigger, the workspace of each page created, changed or deleted, as text (trigger `pages_notify_page_tree` of the migration).
const TREES = 'page_trees';

type Exit = { workspace: WorkspaceId; user?: UserId } | { page: PageId };

/**
 * The times of the listener, in milliseconds: how often it asks PostgreSQL whether its connection
 * still answers, how long it waits for an answer, there and for each role the check of the sessions
 * reads again, and how long it waits before it connects again.
 */
export type ListenerTiming = { heartbeat: number; timeout: number; retry: number };

export const LISTENER_TIMING: ListenerTiming = { heartbeat: 10_000, timeout: 5_000, retry: 1_000 };

/**
 * The session exits as a NOTIFY of PostgreSQL in the transaction of `db`, the one that takes the
 * access from the copy of the roles, or that deletes the page: PostgreSQL delivers it to every
 * instance that listens only when that transaction commits, and never if it rolls back. On the pool,
 * the NOTIFY is a transaction of its own.
 */
export function createSessionExits(db: Pool | PoolClient): SessionExits & SessionClosing {
  const notify = async (exit: Exit) => void (await db.query('SELECT pg_notify($1, $2)', [CHANNEL, JSON.stringify(exit)]));
  return {
    leave: (user, workspace) => notify({ workspace, user }),
    leaveAll: (workspace) => notify({ workspace }),
    close: (page) => notify({ page }),
  };
}

/**
 * Listens to the session exits and to the changes of the page trees on a connection of its own, and
 * makes the sessions of this instance follow them. A notification sent while the connection is down
 * is lost, so each time the connection is made, the first included, the sessions check again every
 * user with a page open and every page they hold, and tell every client to read its page tree again. A connection that drops, or that stops answering without closing, as in a silent
 * partition, is made again, until `close`.
 */
export function listenSessionExits(databaseUrl: string, sessions: Pick<EditingSessions, 'revoke' | 'pageDeleted' | 'recheck' | 'treeChanged'>, log: FastifyBaseLogger, timing: ListenerTiming = LISTENER_TIMING) {
  const stop = new AbortController();
  const listen = async () => {
    while (!stop.signal.aborted) {
      // The socket is made here, so that it can be destroyed when the other side does not answer the close.
      const socket = new Socket();
      const connection = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: timing.timeout, query_timeout: timing.timeout, stream: () => socket });
      const { promise: lost, resolve: drop } = Promise.withResolvers<unknown>();
      const stopped = () => drop(undefined);
      stop.signal.addEventListener('abort', stopped);
      connection.on('error', drop);
      connection.on('end', stopped);
      connection.on('notification', ({ channel, payload }) => {
        if (channel === TREES) {
          if (payload) sessions.treeChanged(payload);
          return;
        }
        try {
          const exit = JSON.parse(payload ?? '') as Exit;
          if ('page' in exit) sessions.pageDeleted(exit.page);
          else sessions.revoke(exit.workspace, exit.user);
        } catch (err) {
          log.error({ err, payload }, 'a session exit could not be read');
        }
      });
      // A query that gets no answer in time drops the connection, which would never close on its own.
      const heartbeat = setInterval(() => void connection.query('SELECT 1').catch(drop), timing.heartbeat);
      try {
        await connection.connect();
        await connection.query(`LISTEN ${CHANNEL}; LISTEN ${TREES}`);
        sessions.treeChanged();
        void sessions.recheck(timing.timeout).catch((err: unknown) => log.error({ err }, 'the users with a page open could not be checked again'));
        const err = await lost;
        if (!stop.signal.aborted) log.warn({ err }, 'lost the connection that listens to the session exits, connecting again');
      } catch (err) {
        if (!stop.signal.aborted) log.warn({ err }, 'could not listen to the session exits, trying again');
      } finally {
        clearInterval(heartbeat);
        stop.signal.removeEventListener('abort', stopped);
        // On a connection that stopped answering, ending it would wait for TCP to give up, and its socket would keep the process alive until then.
        await Promise.race([connection.end().catch(() => {}), sleep(timing.timeout, undefined, { ref: false })]);
        socket.destroy();
      }
      await sleep(timing.retry, undefined, { signal: stop.signal }).catch(() => {});
    }
  };
  const listening = listen();
  return {
    async close(): Promise<void> {
      stop.abort();
      await listening;
    },
  };
}
