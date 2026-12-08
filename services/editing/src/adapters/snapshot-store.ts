import { decodeOperation, encodeOperation } from '@gotion/crdt';
import type { Pool } from 'pg';
import type { SnapshotStore } from '../app/session-log.ts';

// The operations a page appends between two of its snapshots: a page left open when Editing stops replays about as many from its log, more if a snapshot failed, and a snapshot compacts and encodes about as many on the thread.
export const SNAPSHOT_EVERY = 1000;

// The characters of operations the thread encodes before it lets other work run.
const SLICE = 65_536;

// The snapshots in the table `page_snapshots` of the database of Editing, one row per page, with its operations in a JSON array, each encoded as in the session log.
export function createSnapshotStore(pool: Pool): SnapshotStore {
  return {
    // The decoder reads the operations of older versions of the protocol too, as for the log.
    async last(page) {
      const { rows } = await pool.query<{ seq: string; operations: unknown[] }>('SELECT seq, operations FROM page_snapshots WHERE page_id = $1', [page]);
      return rows[0] && { seq: Number(rows[0].seq), operations: rows[0].operations.map(decodeOperation) };
    },

    // One statement, a transaction of its own: the first snapshot of a page is inserted, a later one appends its operations to the array of the row, only if the row is still at `from`. PostgreSQL rewrites the whole array, which spares the thread of Editing encoding it again.
    async extend(page, from, seq, operations) {
      const parts: string[] = [];
      let size = 0;
      for (const operation of operations) {
        size += parts[parts.push(encodeOperation(operation)) - 1]!.length;
        if (size < SLICE) continue;
        size = 0;
        await new Promise((resolve) => setImmediate(resolve));
      }
      const encoded = `[${parts.join(',')}]`;
      const { rowCount } =
        from === 0
          ? await pool.query('INSERT INTO page_snapshots (page_id, seq, operations) VALUES ($1, $2, $3) ON CONFLICT (page_id) DO NOTHING', [page, seq, encoded])
          : await pool.query('UPDATE page_snapshots SET seq = $3, operations = operations || $4::jsonb WHERE page_id = $1 AND seq = $2', [page, from, seq, encoded]);
      if (rowCount !== 1) throw new Error(`the snapshot of page ${page} is not at seq ${from}`);
    },

    // ponytail: groups the whole log at each start; a table of the last seq of each page replaces the scan if the log grows large.
    async behind() {
      const { rows } = await pool.query<{ page_id: string }>(
        'SELECT l.page_id FROM session_log l LEFT JOIN page_snapshots s ON s.page_id = l.page_id GROUP BY l.page_id, s.seq HAVING max(l.seq) > coalesce(s.seq, 0)',
      );
      return rows.map((row) => row.page_id);
    },
  };
}
