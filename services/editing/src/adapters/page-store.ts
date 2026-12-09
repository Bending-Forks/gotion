import type { Pool, PoolClient } from 'pg';
import { PageExistsError, ParentDeletedError, type PageRepository } from '../app/page-repository.ts';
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

    async subPagesOf(parent) {
      const { rows } = await db.query<{ id: string }>('SELECT id FROM pages WHERE parent_id = $1', [parent]);
      return rows.map((row) => row.id);
    },

    async inWorkspace(workspace) {
      const { rows } = await db.query<Row>(`SELECT ${COLUMNS} FROM pages WHERE workspace_id = $1`, [workspace]);
      return rows.map(toPage);
    },

    // The primary key refuses a page with the id of another, the partial unique index a second root page of a workspace. A sub-page takes its parent from the row of the parent, which it locks as a foreign key would: a removal of the parent under way makes it wait, and then find no row and store nothing, while a removal that comes after waits for it to commit.
    async add(page) {
      const { title, icon, cover } = page.metadata;
      const values = [page.id, page.workspace, page instanceof SubPage ? page.parent : null, title, icon ?? null, cover ?? null];
      let rowCount: number | null;
      try {
        ({ rowCount } =
          page instanceof SubPage
            ? await db.query(`INSERT INTO pages (${COLUMNS}) SELECT $1::uuid, $2::uuid, id, $4::text, $5::text, $6::text FROM pages WHERE id = $3 FOR KEY SHARE`, values)
            : await db.query(`INSERT INTO pages (${COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6)`, values));
      } catch (err) {
        if ((err as { code?: unknown }).code === '23505') throw new PageExistsError(page);
        throw err;
      }
      if (rowCount === 0) throw new ParentDeletedError(page as SubPage);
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
