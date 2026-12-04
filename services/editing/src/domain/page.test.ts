import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { PageError, RootPage, SubPage } from './page.ts';

const workspace = '6f1c2b7e-0d4a-4c8e-9b3f-2a5d7e9c1b40';
const otherWorkspace = '0b8e4d2a-7c1f-4e3b-a9d6-5f2c8e1a7b30';
const rootId = '1e7a3c5b-9d2f-4a6e-8c1b-3f5d7a9e2c41';
const subId = '2c4e6a8b-1d3f-4b5c-9e7a-0f2d4c6e8a52';

describe('a page', () => {
  test('starts with an empty title and no icon or cover', () => {
    assert.deepEqual(new RootPage(rootId, workspace).metadata, { title: '' });
  });

  test('creates a sub-page in its own workspace, with itself as the parent', () => {
    const root = new RootPage(rootId, workspace);
    const sub = root.createSubPage(subId);
    const subSub = sub.createSubPage('3d5f7b9c-2e4a-4c6d-8f1b-1a3c5e7d9b63');

    assert.ok(sub instanceof SubPage);
    assert.deepEqual([sub.id, sub.workspace, sub.parent, sub.metadata], [subId, workspace, rootId, { title: '' }]);
    assert.deepEqual([subSub.workspace, subSub.parent], [workspace, subId]);
  });

  test('refuses an id that is not a UUID in lower case', () => {
    const root = new RootPage(rootId, workspace);
    assert.throws(() => root.createSubPage('not-a-uuid'), PageError);
    assert.throws(() => root.createSubPage(subId.toUpperCase()), PageError);
    assert.throws(() => new RootPage('', workspace), PageError);
  });

  test('refuses a sub-page that would be its own parent', () => {
    const root = new RootPage(rootId, workspace);
    assert.throws(() => root.createSubPage(rootId), PageError);
  });

  test('replaces its metadata, and leaving out the icon or the cover removes it', () => {
    const page = new RootPage(rootId, workspace);
    const changed = page.setMetadata({ title: 'Lab notes 🧪', icon: 'FlaskConical', cover: 'https://example.com/my%20cover.png' });
    const metadata = { title: 'Lab notes 🧪', icon: 'FlaskConical', cover: 'https://example.com/my%20cover.png' };
    assert.deepEqual(page.metadata, metadata);
    assert.deepEqual(changed, { pageId: rootId, metadata });

    page.setMetadata({ title: 'Lab notes' });
    assert.deepEqual(page.metadata, { title: 'Lab notes' });
  });

  test('changes its metadata only through Set title, icon, cover', () => {
    const page = new RootPage(rootId, workspace);
    assert.throws(() => Object.assign(page.metadata, { title: 'one\ntwo' }), TypeError);
    assert.deepEqual(page.metadata, { title: '' });
  });

  test('takes a title of 200 characters, however many UTF-16 units they need', () => {
    const page = new RootPage(rootId, workspace);
    page.setMetadata({ title: '🧪'.repeat(200) });
    assert.equal(page.metadata.title, '🧪'.repeat(200));
  });

  const refused = {
    'a title on two lines': { title: 'one\ntwo' },
    'a title with a control character': { title: 'tab\there' },
    'a title with a line separator': { title: 'one\u2028two' },
    'a title with half of a surrogate pair': { title: 'half \ud83e' },
    'a title of 201 characters': { title: 'a'.repeat(201) },
    'an icon that is not the name of a Lucide icon': { title: '', icon: 'flask-conical' },
    'an empty icon': { title: '', icon: '' },
    'an icon name of 65 characters': { title: '', icon: 'A'.repeat(65) },
    'a cover that is not an http or https link': { title: '', cover: 'javascript:alert(1)' },
    'a relative cover': { title: '', cover: '/cover.png' },
    'a cover that is not a URL': { title: '', cover: 'https://exa mple.com/cover.png' },
    'a cover with a space': { title: '', cover: 'https://example.com/my cover.png' },
    'a cover with a backslash': { title: '', cover: 'https://example.com/a\\b.png' },
    'a cover with a character a URI does not allow': { title: '', cover: 'https://example.com/<cover>.png' },
    'a cover with a second # in its fragment': { title: '', cover: 'https://example.com/cover.png#one#two' },
    'a cover with brackets in its user information': { title: '', cover: 'https://[ab]@example.com/cover.png' },
    'a cover with brackets outside the host': { title: '', cover: 'https://example.com/a[b].png' },
    'a cover with a malformed percent-encoding': { title: '', cover: 'https://example.com/cover%zz.png' },
    'a cover with a NUL': { title: '', cover: 'https://example.com/cover\u0000.png' },
    'a cover of 2049 characters': { title: '', cover: `https://example.com/${'a'.repeat(2029)}` },
  };
  for (const [name, metadata] of Object.entries(refused)) {
    test(`refuses ${name} and keeps its metadata`, () => {
      const page = new RootPage(rootId, workspace);
      page.setMetadata({ title: 'Lab notes', icon: 'FlaskConical' });

      assert.throws(() => page.setMetadata(metadata), PageError);
      assert.deepEqual(page.metadata, { title: 'Lab notes', icon: 'FlaskConical' });
    });
  }

  test('takes a cover whose host is an IPv6 address in brackets', () => {
    const page = new RootPage(rootId, workspace);
    page.setMetadata({ title: '', cover: 'http://[2001:db8::1]:8080/cover.png?size=large#top' });
    assert.equal(page.metadata.cover, 'http://[2001:db8::1]:8080/cover.png?size=large#top');
  });

  test('refuses stored metadata that breaks the rules', () => {
    assert.throws(() => new SubPage(subId, workspace, rootId, { title: 'one\ntwo' }), PageError);
  });
});

describe('deleting a page', () => {
  test('deletes the root page together with its workspace', () => {
    assert.deepEqual(new RootPage(rootId, workspace).delete({ kind: 'workspaceDeleted', workspace }), { pageId: rootId });
    assert.deepEqual(new RootPage(rootId, workspace).delete({ kind: 'workspaceDeleted', workspace: workspace.toUpperCase() }), { pageId: rootId });
  });

  test('refuses to delete the root page for any other reason', () => {
    const root = new RootPage(rootId, workspace);
    assert.throws(() => root.delete({ kind: 'pageBlockDeleted' }), PageError);
    assert.throws(() => root.delete({ kind: 'workspaceDeleted', workspace: otherWorkspace }), PageError);
  });

  test('deletes a sub-page together with its page block, and only then', () => {
    const sub = new RootPage(rootId, workspace).createSubPage(subId);
    assert.throws(() => sub.delete({ kind: 'workspaceDeleted', workspace }), PageError);
    assert.deepEqual(sub.delete({ kind: 'pageBlockDeleted' }), { pageId: subId });
  });
});
