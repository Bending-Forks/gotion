import { decodeOperation, encodeOperation } from '@gotion/crdt';
import type { Pool } from 'pg';
import { LogExtendedError, SubPageTakenError, type LoggedOperation, type SessionLog } from '../app/session-log.ts';
import { MAX_INTEGER } from './replica-store.ts';

// The columns of a row of the log as an operation at its seq: bigint comes back as a string, and a seq stays far below 2^53. The decoder reads the operations of older versions of the protocol too.
const logged = (row: { seq: string; operation: unknown }): LoggedOperation => ({ seq: Number(row.seq), operation: decodeOperation(row.operation) });

// The Log store: the session log in the table `session_log` of the database of Editing.
export function createSessionLog(pool: Pool): SessionLog {
  return {
    async lastSeq(page) {
      const { rows } = await pool.query<{ seq: string }>('SELECT coalesce(max(seq), 0) AS seq FROM session_log WHERE page_id = $1', [page]);
      return Number(rows[0]!.seq);
    },

    // One statement outside BEGIN is a transaction of its own, which PostgreSQL commits, and with the default synchronous_commit flushes to disk, before it answers: the promise resolves only once the append is durable. The primary key refuses a seq already taken; the key of sub_pages a sub-page already claimed, by the CTE that runs in the same statement, so both rows are written or neither. The name of the constraint tells the two unique violations apart.
    async append(page, seq, operation) {
      const subPage = operation.type === 'insertBlock' && operation.content.type === 'pageBlock' ? operation.content.subPage : null;
      try {
        await pool.query(
          'WITH claim AS (INSERT INTO sub_pages (sub_page_id, page_id) SELECT $4, $1 WHERE $4::uuid IS NOT NULL) INSERT INTO session_log (page_id, seq, operation) VALUES ($1, $2, $3)',
          [page, seq, encodeOperation(operation), subPage],
        );
      } catch (err) {
        const { code, constraint } = err as { code?: unknown; constraint?: unknown };
        if (code === '23505' && constraint === 'sub_pages_pkey') throw new SubPageTakenError(page, subPage!);
        if (code === '23505') throw new LogExtendedError(page, seq);
        throw err;
      }
    },

    async after(page, seq) {
      const { rows } = await pool.query('SELECT seq, operation FROM session_log WHERE page_id = $1 AND seq > $2 ORDER BY seq', [page, seq]);
      return rows.map(logged);
    },

    // One statement, so the rows go together; the parts of the snapshot reference its row, and the foreign key is checked at the end of the statement. The claims in sub_pages stay.
    async drop(page) {
      await pool.query(
        'WITH parts AS (DELETE FROM page_snapshot_parts WHERE page_id = $1), snapshot AS (DELETE FROM page_snapshots WHERE page_id = $1), numbers AS (DELETE FROM replicas WHERE page_id = $1) DELETE FROM session_log WHERE page_id = $1',
        [page],
      );
    },

    // The expressions of the index session_log_operation_id, so the lookup uses it. No replica has a number the integer cannot hold.
    async find(page, id) {
      if (id.replica > MAX_INTEGER) return undefined;
      const { rows } = await pool.query(
        "SELECT seq, operation FROM session_log WHERE page_id = $1 AND (operation #>> '{id,replica}')::integer = $2 AND (operation #>> '{id,counter}')::bigint = $3",
        [page, id.replica, id.counter],
      );
      return rows[0] && logged(rows[0]);
    },
  };
}
