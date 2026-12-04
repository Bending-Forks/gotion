import type { Pool, PoolClient } from 'pg';
import { PageExistsError, type PageRepository } from '../app/page-repository.ts';
import { RootPage, SubPage, type Page } from '../domain/page.ts';

type Row = { id: string; workspace_id: string; parent_id: string | null; title: string; icon: string | null; cover: string | null };

const COLUMNS = 'id, workspace_id, parent_id, title, icon, cover';

function toPage({ id, workspace_id, parent_id, title, icon, cover }: Row): Page {
  const metadata = { title, ...(icon === null ? {} : { icon }), ...(cover === null ? {} : { cover }) };
  return parent_id === null ? new RootPage(id, workspace_id, metadata) : new SubPage(id, workspace_id, parent_id, metadata);
}

// The Page repository: the pages in the table `pages` of the database of Editing. `db` is the pool, or the connection of the transaction of an event, so a policy changes the pages in the transaction that records the event as applied.
export function createPageRepository(db: Pool | PoolClient): PageRepository {
  return {
    async get(id) {
      const { rows } = await db.query<Row>(`SELECT ${COLUMNS} FROM pages WHERE id = $1`, [id]);
      return rows[0] && toPage(rows[0]);
    },

    async getRoot(workspace) {
      const { rows } = await db.query<Row>(`SELECT ${COLUMNS} FROM pages WHERE workspace_id = $1 AND parent_id IS NULL`, [workspace]);
      return rows[0] && (toPage(rows[0]) as RootPage);
    },

    // The primary key refuses a page with the id of another, the partial unique index a second root page of a workspace.
    async add(page) {
      const { title, icon, cover } = page.metadata;
      const parent = page instanceof SubPage ? page.parent : null;
      try {
        await db.query(`INSERT INTO pages (${COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6)`, [page.id, page.workspace, parent, title, icon ?? null, cover ?? null]);
      } catch (err) {
        if ((err as { code?: unknown }).code === '23505') throw new PageExistsError(page);
        throw err;
      }
    },

    async save(page) {
      const { title, icon, cover } = page.metadata;
      const { rowCount } = await db.query('UPDATE pages SET title = $2, icon = $3, cover = $4 WHERE id = $1', [page.id, title, icon ?? null, cover ?? null]);
      return rowCount === 1;
    },

    async remove(id) {
      await db.query('DELETE FROM pages WHERE id = $1', [id]);
    },
  };
}
