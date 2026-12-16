import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applied, ci, comment, digest, fits, properties, proposals, requestHeaders, review, settled, state, taskIds, type, verdict } from '../.github/scripts/notion.mjs';

const id = '41bf720c4b16817aac38e36d2d0cecf0';

test('sends Notion-Version only to the Notion API origin', () => {
  const version = (url) => requestHeaders(url, 'token')['Notion-Version'];
  assert.ok(version('https://api.notion.com/v1/pages'));
  assert.equal(version('https://api.github.com/repos/org/notion.com/pulls'), undefined);
  assert.equal(version('https://api.notion.com.example.org/'), undefined);
  assert.equal(version('http://api.notion.com/'), undefined);
});

test('takes the page ID of every Notion link once, whatever the form of the link', () => {
  const body = `Tasks:
- [Account](https://app.notion.com/p/Account-contracts-${id}?pvs=4)
- https://www.notion.so/41bf720c-4b16-817e-903b-f9ed11c2f7fa#heading
- <https://notion.so/workspace/${id}>
- (https://www.notion.com/41bf720c4b1681d38956c77dbca9dca6)
Not Notion: https://github.com/x/y/pull/1, https://example.com/${id}`;
  assert.deepEqual(taskIds(body), [id, '41bf720c4b16817e903bf9ed11c2f7fa', '41bf720c4b1681d38956c77dbca9dca6']);
  assert.deepEqual(taskIds(null), []);
});

test('maps a pull request to its state, merged first', () => {
  assert.equal(state({ state: 'open', draft: true }), 'Draft');
  assert.equal(state({ state: 'open', draft: false }), 'Open');
  assert.equal(state({ state: 'closed', draft: true }), 'Closed');
  assert.equal(state({ state: 'open', draft: true, merged_at: '2026-11-19T10:00:00Z' }), 'Merged');
});

test('takes the Conventional Commits type of the title, with or without scope, breaking mark or prefix', () => {
  assert.equal(type('feat: event envelope'), 'feat');
  assert.equal(type('feat(web)!: React client'), 'feat');
  assert.equal(type('[interrotto] docs: the ADRs'), 'docs');
  assert.equal(type('chore(deps): update node to v24'), 'chore');
  assert.equal(type('Update the README'), null);
});

test('maps the success check of the head to the CI: pending until it completes, passed only when it succeeds', () => {
  assert.equal(ci(undefined), 'Pending');
  assert.equal(ci({ status: 'in_progress', conclusion: null }), 'Pending');
  assert.equal(ci({ status: 'completed', conclusion: 'success' }), 'Passed');
  assert.equal(ci({ status: 'completed', conclusion: 'failure' }), 'Failed');
  assert.equal(ci({ status: 'completed', conclusion: 'cancelled' }), 'Failed');
});

test('maps the review decision, and to none when the base requires no review', () => {
  assert.equal(review('REVIEW_REQUIRED'), 'Waiting');
  assert.equal(review('APPROVED'), 'Approved');
  assert.equal(review('CHANGES_REQUESTED'), 'Changes requested');
  assert.equal(review(null), null);
});

test('builds the properties of the page, with no merge date until the merge', () => {
  const pr = { number: 7, title: 'feat: "quoted"', html_url: 'https://github.com/x/y/pull/7', state: 'open', draft: false,
    user: { login: 'someone' }, head: { ref: 'feat/x' }, base: { ref: 'main' }, created_at: '2026-11-19T09:00:00Z', merged_at: null,
    labels: [{ id: 1, name: 'editing', color: 'ededed' }, { id: 2, name: 'crdt', color: 'ededed' }],
    additions: 120, deletions: 4, changed_files: 3, check: { status: 'completed', conclusion: 'success' }, decision: 'APPROVED',
    reviews: [{ state: 'APPROVED', author: { login: 'other' } }, { state: 'CHANGES_REQUESTED', author: { login: 'third' } }] };
  const p = properties(pr, [id]);
  assert.equal(p.Title.title[0].text.content, '#7 feat: "quoted"');
  assert.equal(p.State.status.name, 'Open');
  assert.equal(p.Type.select.name, 'feat');
  assert.equal(properties({ ...pr, title: 'no type' }, []).Type.select, null);
  assert.equal(p.Base.rich_text[0].text.content, 'main');
  assert.equal(p.Merged.date, null);
  assert.deepEqual(p.Tasks.relation, [{ id }]);
  assert.deepEqual(p.Labels.multi_select, [{ name: 'editing' }, { name: 'crdt' }]);
  assert.deepEqual(properties({ ...pr, labels: [] }, []).Labels.multi_select, []);
  assert.deepEqual([p.Adds.number, p.Dels.number, p.Files.number], [120, 4, 3]);
  assert.equal(p.CI.select.name, 'Passed');
  assert.equal(p.Review.select.name, 'Approved');
  assert.equal(properties({ ...pr, decision: null }, []).Review.select, null);
  assert.deepEqual(p['Approved by'].multi_select, [{ name: 'other' }]);
});

const url = 'https://github.com/x/y/pull/7';
const section = (json) => `## Linked tasks\n\nAs [the other task](https://app.notion.com/p/Other-${'0'.repeat(32)}) says.\n\n<!-- linked-tasks\n${json}\n-->`;

test('leaves out the links of the Linked tasks section, so the pull request does not take those tasks', () => {
  const body = `Tasks: https://app.notion.com/p/Task-${id}\n\n${section('[]')}\n\n## Progress\n- [x] https://www.notion.so/${'1'.repeat(32)}`;
  assert.deepEqual(taskIds(body), [id, '1'.repeat(32)]);
});

test('reads the proposals of the hidden block, with the end of a comment escaped, and none without the block', () => {
  const edits = [{ old_str: 'a --> b', new_str: 'c' }];
  const json = JSON.stringify([{ task: id, sha256: 'abc', edits }]).replaceAll('-->', '--\\u003e');
  assert.deepEqual(proposals(`intro\n\n${section(json)}\n\nmore`), [{ task: id, sha256: 'abc', edits }]);
  const crlf = `intro\n\n${section(json)}\n\nmore`.replaceAll('\n', '\r\n');
  assert.deepEqual(proposals(crlf), [{ task: id, sha256: 'abc', edits }], 'a description edited on github.com has CRLF line ends');
  assert.deepEqual(taskIds(crlf), []);
  assert.deepEqual(proposals('no block'), []);
  assert.deepEqual(proposals(null), []);
  assert.throws(() => proposals(section('[{')), SyntaxError);
});

test('fits accepts non-empty disjoint edits whose old_str each appear once, and rejects missing, repeated or overlapping ones', () => {
  assert.equal(fits('prima riga\nseconda riga', [{ old_str: 'prima', new_str: '1' }, { old_str: 'seconda', new_str: '2' }]), true);
  assert.equal(fits('abcd', [{ old_str: 'ab', new_str: 'x' }, { old_str: 'cd', new_str: 'y' }]), true, 'adjacent spans do not overlap');
  assert.equal(fits('abcde', [{ old_str: 'abc', new_str: 'x' }, { old_str: 'cde', new_str: 'y' }]), false, 'overlapping spans');
  assert.equal(fits('aaa', [{ old_str: 'aa', new_str: 'b' }]), false, 'overlapping occurrences count as repeated');
  assert.equal(fits('uno due uno', [{ old_str: 'uno', new_str: 'x' }]), false);
  assert.equal(fits('uno due', [{ old_str: 'tre', new_str: 'x' }]), false);
  assert.equal(fits('uno due', []), false);
  assert.equal(fits('uno due', undefined), false);
  assert.equal(fits('uno due', [{ old_str: '', new_str: 'x' }]), false);
  assert.equal(fits('uno due', [{ old_str: 'uno' }]), false);
});

test('applies a proposal on a merge to a Not started task when the digest matches or every edited passage still matches once', () => {
  const markdown = '## Task description\nprima frase.\nseconda frase.';
  const sha256 = digest(markdown);
  const edits = [{ old_str: 'seconda frase.', new_str: 'seconda frase aggiornata.' }];
  assert.equal(verdict({ merged: true, status: 'Not started', markdown, sha256, edits }), null);
  assert.match(verdict({ merged: false, status: 'Not started', markdown, sha256, edits }), /caduta/);
  assert.match(verdict({ merged: true, status: 'In progress', markdown, sha256, edits }), /In progress/);
  const changedElsewhere = '## Task description\nprima frase cambiata.\nseconda frase.';
  assert.equal(verdict({ merged: true, status: 'Not started', markdown: changedElsewhere, sha256, edits }), null);
  assert.match(verdict({ merged: true, status: 'In progress', markdown: changedElsewhere, sha256, edits }), /In progress/);
  assert.match(verdict({ merged: true, status: 'Not started', markdown: '## Task description\nseconda frase cambiata.', sha256, edits }), /cambiata/);
  assert.match(verdict({ merged: true, status: 'Not started', markdown: changedElsewhere, sha256 }), /cambiata/);
});

test('applied notes when the description had changed elsewhere and when Notion skipped some edits', () => {
  assert.equal(applied({ changed: false }), ': descrizione aggiornata con la proposta di aggiornamento.');
  assert.equal(
    applied({ changed: true }),
    ': descrizione aggiornata con la proposta di aggiornamento (la descrizione era cambiata altrove, ma i tratti toccati coincidevano).',
  );
  assert.equal(
    applied({ changed: false, missed: 'x' }),
    ': descrizione aggiornata con la proposta di aggiornamento, tranne queste modifiche: x.',
  );
  assert.equal(
    applied({ changed: true, missed: 'x' }),
    ': descrizione aggiornata con la proposta di aggiornamento (la descrizione era cambiata altrove, ma i tratti toccati coincidevano), tranne queste modifiche: x.',
  );
});

test('settles a proposal once per outcome: a later run finds the comment of the merge or of the closing', () => {
  const said = (merged, rest) => comment(url, merged, rest).map((r) => r.text.content).join('');
  const merge = said(true, ': descrizione aggiornata.');
  assert.ok(settled([merge], url, true));
  assert.ok(!settled([merge], url, false));
  assert.ok(!settled([said(false, ': caduta.')], url, true), 'a pull request closed, reopened and then merged still applies');
  assert.ok(settled(['other', said(false, ': caduta.')], url, false));
  assert.ok(!settled([`🤖 Proposta di aggiornamento da ${url}: caduta`, merge.replace(url, `${url}0`)], url, true));
  assert.equal(comment(url, true, '.').find((r) => r.text.link).text.link.url, url);
});
