import type { Pool } from 'pg';
import type { ReplicaRegistry } from '../app/session.ts';

// The greatest value of an integer column of PostgreSQL.
export const MAX_INTEGER = 2147483647;

// The numbers of the replicas in the table `replicas` of the database of Editing. A page takes its joins one at a time, so two numbers of the same page are never computed at once on one instance; on two, the primary key refuses the second, and that join fails.
export function createReplicaRegistry(pool: Pool): ReplicaRegistry {
  return {
    async add(page, user) {
      const { rows } = await pool.query<{ replica: number }>(
        'INSERT INTO replicas (page_id, replica, user_id) SELECT $1, coalesce(max(replica), 0) + 1, $2 FROM replicas WHERE page_id = $1 RETURNING replica',
        [page, user],
      );
      return rows[0]!.replica;
    },

    async userOf(page, replica) {
      // A number the column cannot hold was never given.
      if (replica > MAX_INTEGER) return undefined;
      const { rows } = await pool.query<{ user_id: string }>('SELECT user_id FROM replicas WHERE page_id = $1 AND replica = $2', [page, replica]);
      return rows[0]?.user_id;
    },
  };
}
