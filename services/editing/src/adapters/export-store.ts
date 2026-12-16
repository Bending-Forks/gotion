import { decodeOperation } from '@gotion/crdt';
import type { Pool } from 'pg';
import type { ExportSource } from '../app/export-workspace.ts';
import { SubPage } from '../domain/page.ts';
import { createPageRepository } from './page-store.ts';

export function createExportReader(pool: Pool): Pick<ExportSource, 'inWorkspace' | 'operations'> {
  return {
    inWorkspace: createPageRepository(pool).inWorkspace,

    // One statement gives the title, parent, snapshot and tail the same PostgreSQL read view,
    // even during an append, a snapshot write or a deletion. A matching empty page has one
    // null row. A missing or renamed page has none. Release the connection before yielding bytes.
    async operations(page) {
      const { rows } = await pool.query<{ operations: unknown[] | null }>(
        `SELECT history.operations
           FROM pages p
           LEFT JOIN page_snapshots s ON s.page_id = p.id
           LEFT JOIN LATERAL (
             SELECT seq, part, operations FROM page_snapshot_parts WHERE page_id = p.id
             UNION ALL
             SELECT seq, 0, jsonb_build_array(operation) FROM session_log
               WHERE page_id = p.id AND seq > coalesce(s.seq, 0)
           ) history ON true
          WHERE p.id = $1 AND p.workspace_id = $2 AND p.title = $3
            AND p.parent_id IS NOT DISTINCT FROM $4
          ORDER BY history.seq, history.part`,
        [page.id, page.workspace, page.metadata.title, page instanceof SubPage ? page.parent : null],
      );
      return rows.length ? rows.flatMap(row => (row.operations ?? []).map(decodeOperation)) : undefined;
    },
  };
}
