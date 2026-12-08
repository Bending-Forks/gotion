import { decodeOperation, encodeOperation } from '@gotion/crdt';
import type { Pool } from 'pg';
import type { SnapshotStore } from '../app/session-log.ts';

// The operations a page appends between two of its snapshots: a page left open when Editing stops replays about as many from its log, more if a write was under way or failed.
export const SNAPSHOT_EVERY = 1000;

// The characters of operations in a part of a snapshot: the thread encodes, and the driver sends, about as many at a time, one operation more at most.
const SLICE = 65_536;

// The snapshots in the tables `page_snapshots`, the seq each page reaches, and `page_snapshot_parts`, its operations in JSON arrays, each operation encoded as in the session log. The writes take their connections from `writes`, a pool of their own where they wait their turn, so that the snapshots of many pages at once leave the connections of `pool` to the edits.
export function createSnapshotStore(pool: Pool, writes: Pool = pool): SnapshotStore {
  return {
    // One statement, so the seq and the parts come from the same commit. The decoder reads the operations of older versions of the protocol too, as for the log.
    async last(page) {
      const { rows } = await pool.query<{ seq: string; operations: unknown[] | null }>(
        'SELECT s.seq, p.operations FROM page_snapshots s LEFT JOIN page_snapshot_parts p ON p.page_id = s.page_id WHERE s.page_id = $1 ORDER BY p.seq, p.part',
        [page],
      );
      return rows[0] && { seq: Number(rows[0].seq), operations: rows.flatMap((row) => (row.operations ?? []).map(decodeOperation)) };
    },

    async seq(page) {
      const { rows } = await pool.query<{ seq: string }>('SELECT seq FROM page_snapshots WHERE page_id = $1', [page]);
      return Number(rows[0]?.seq ?? 0);
    },

    // One transaction: the first snapshot of a page is inserted, a later one moves its row from `from` to `seq`, and the lock on the row makes a concurrent extension from the same seq wait and then find the row moved. The operations follow in parts of about SLICE characters, one statement each, which lets the thread run other work between them.
    async extend(page, from, seq, operations) {
      const tx = await writes.connect();
      let failed = false;
      try {
        await tx.query('BEGIN');
        const { rowCount } =
          from === 0
            ? await tx.query('INSERT INTO page_snapshots (page_id, seq) VALUES ($1, $2) ON CONFLICT (page_id) DO NOTHING', [page, seq])
            : await tx.query('UPDATE page_snapshots SET seq = $3 WHERE page_id = $1 AND seq = $2', [page, from, seq]);
        if (rowCount !== 1) throw new Error(`the snapshot of page ${page} is not at seq ${from}`);
        let encoded: string[] = [];
        let size = 0;
        let part = 0;
        const write = async () => {
          await tx.query('INSERT INTO page_snapshot_parts (page_id, seq, part, operations) VALUES ($1, $2, $3, $4)', [page, seq, part++, `[${encoded.join(',')}]`]);
          encoded = [];
          size = 0;
        };
        for (const operation of operations) {
          size += encoded[encoded.push(encodeOperation(operation)) - 1]!.length;
          if (size >= SLICE) await write();
        }
        if (encoded.length > 0) await write();
        await tx.query('COMMIT');
      } catch (err) {
        failed = true;
        await tx.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        // A connection whose transaction failed is closed rather than reused.
        tx.release(failed);
      }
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
