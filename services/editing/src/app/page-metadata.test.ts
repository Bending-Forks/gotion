import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { PageId } from '../domain/document.ts';
import { PageError, RootPage, SubPage, type Page, type PageMetadata } from '../domain/page.ts';
import { RolesUnavailableError, type Access, type AccessLookupService } from './access.ts';
import { PageNotFoundError, ReadOnlyError, setPageMetadata } from './page-metadata.ts';
import type { PageRepository } from './page-repository.ts';

const workspace = '6f1c2b7e-0d4a-4c8e-9b3f-2a5d7e9c1b40';
const root = new RootPage('1e7a3c5b-9d2f-4a6e-8c1b-3f5d7a9e2c41', workspace);
const experiments = root.createSubPage('2c4e6a8b-1d3f-4b5c-9e7a-0f2d4c6e8a52');
const alice = 'a11ce000-0000-4000-8000-000000000001';
const bob = 'b0b00000-0000-4000-8000-000000000002';
const carol = 'ca401000-0000-4000-8000-000000000003';
const dave = 'da7e0000-0000-4000-8000-000000000004';

// The pages in memory as rows, so that a page loaded and changed stays unchanged in the store until it is saved.
function fakePages(...pages: Page[]) {
  const rows = new Map<PageId, { workspace: string; parent?: PageId; metadata: PageMetadata }>();
  const keep = (page: Page) => void rows.set(page.id, { workspace: page.workspace, ...(page instanceof SubPage ? { parent: page.parent } : {}), metadata: page.metadata });
  pages.forEach(keep);
  const repository: PageRepository = {
    async get(id) {
      const row = rows.get(id);
      if (!row) return undefined;
      return row.parent === undefined ? new RootPage(id, row.workspace, row.metadata) : new SubPage(id, row.workspace, row.parent, row.metadata);
    },
    getRoot: async () => undefined,
    add: async (page) => keep(page),
    save: async (page) => rows.has(page.id) && (keep(page), true),
    remove: async (id) => void rows.delete(id),
  };
  return { repository, metadataOf: (id: PageId) => rows.get(id)?.metadata };
}

// Alice is an Editor, Bob a Viewer, Carol no member; the role of Dave is not known, as when Membership does not answer. Each lookup is counted.
let lookups = 0;
const access: AccessLookupService = (() => {
  const roles = new Map<string, Access>([
    [alice, 'change'],
    [bob, 'read'],
  ]);
  const of = async (user: string, w: string) => {
    lookups++;
    if (user === dave) throw new RolesUnavailableError(user, w);
    return w === workspace ? roles.get(user) : undefined;
  };
  return { access: of, canRead: async (u, w) => (await of(u, w)) !== undefined, canChange: async (u, w) => (await of(u, w)) === 'change' };
})();

describe('setting the title, icon and cover of a page', () => {
  test('an Editor sets them, and the store keeps them', async () => {
    const { repository, metadataOf } = fakePages(root, experiments);
    const metadata = { title: 'Lab notebook', icon: 'FlaskConical', cover: 'https://example.com/cover.png' };

    const changed = await setPageMetadata(repository, access, alice, experiments.id, metadata);

    assert.deepEqual(changed, { pageId: experiments.id, metadata });
    assert.deepEqual(metadataOf(experiments.id), metadata);
  });

  test('leaving out the icon and the cover removes them and keeps the title', async () => {
    const page = root.createSubPage('3d5f7b9c-2e4a-4c6d-8f1b-1a3c5e7d9b63');
    page.setMetadata({ title: 'Lab notebook', icon: 'FlaskConical', cover: 'https://example.com/cover.png' });
    const { repository, metadataOf } = fakePages(page);

    await setPageMetadata(repository, access, alice, page.id, { title: 'Lab notebook' });

    assert.deepEqual(metadataOf(page.id), { title: 'Lab notebook' });
  });

  test('a Viewer is refused as read-only after one lookup of the role, and the page does not change', async () => {
    const { repository, metadataOf } = fakePages(experiments);

    lookups = 0;
    await assert.rejects(setPageMetadata(repository, access, bob, experiments.id, { title: 'Mine' }), ReadOnlyError);
    assert.equal(lookups, 1);

    assert.deepEqual(metadataOf(experiments.id), { title: '' });
  });

  test('a user who is no member gets the same refusal as for a page that does not exist', async () => {
    const { repository, metadataOf } = fakePages(experiments);

    await assert.rejects(setPageMetadata(repository, access, carol, experiments.id, { title: 'Mine' }), PageNotFoundError);
    await assert.rejects(setPageMetadata(repository, access, alice, '4e6a8c0d-3f5b-4d7e-9a2c-2b4d6f8a0c74', { title: 'Mine' }), PageNotFoundError);

    assert.deepEqual(metadataOf(experiments.id), { title: '' });
  });

  test('a page deleted after it was loaded is told as one that does not exist', async () => {
    const { repository } = fakePages(experiments);

    await assert.rejects(setPageMetadata({ ...repository, save: async () => false }, access, alice, experiments.id, { title: 'Mine' }), PageNotFoundError);
  });

  test('when the role cannot be told, the command is refused as such, and the page does not change', async () => {
    const { repository, metadataOf } = fakePages(experiments);

    await assert.rejects(setPageMetadata(repository, access, dave, experiments.id, { title: 'Mine' }), RolesUnavailableError);

    assert.deepEqual(metadataOf(experiments.id), { title: '' });
  });

  test('metadata that breaks the rules of a page is refused, and the page does not change', async () => {
    const { repository, metadataOf } = fakePages(experiments);

    await assert.rejects(setPageMetadata(repository, access, alice, experiments.id, { title: 'two\nlines' }), PageError);

    assert.deepEqual(metadataOf(experiments.id), { title: '' });
  });
});
