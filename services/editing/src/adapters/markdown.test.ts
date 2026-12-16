import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BlockContent, ShownBlock, Span } from '@gotion/crdt';
import { RootPage } from '../domain/page.ts';
import { markdown } from './markdown.ts';

const root = new RootPage('966def63-a238-4765-a88c-f78c4064901e', 'research');

function block(content: BlockContent, text: string | Span[] = '', children: ShownBlock[] = []): ShownBlock {
  return {
    block: { replica: 1, counter: 1 }, place: { parent: null, key: 'a0' },
    content, children, elements: [],
    text: typeof text === 'string' ? [{ text, styles: {} }] : text,
  };
}

test('even an empty page has a title', () => {
  assert.equal(markdown(root, [], new Map()), '# Untitled\n');
});

test('duplicate, empty and path-like titles stay labels, including on an empty page', () => {
  const first = root.createSubPage('4d84afae-65c2-42fa-a94a-1a1f2c50740e');
  const second = root.createSubPage('536845a6-603c-4c10-a34b-857091d32067');
  const empty = root.createSubPage('698769de-7fee-44ff-b0d2-f989e29d3374');
  first.setMetadata({ title: '../[東京](x) *β*' });
  second.setMetadata(first.metadata);
  const children = [first, second, empty];
  const pages = new Map(children.map(page => [page.id, page]));
  const blocks = children.map(page => block({ type: 'pageBlock', subPage: page.id }));
  const label = '../\\[東京\\](x) \\*β\\*';
  assert.equal(markdown(first, [], pages), `# ${label}\n`);
  assert.equal(markdown(root, blocks, pages), `# Untitled\n\n[${label}](${first.id}.md)\n\n[${label}](${second.id}.md)\n\n[Untitled](${empty.id}.md)\n`);
});

test('headings keep their level and list numbers follow siblings, including after a nested list', () => {
  const numbered = { type: 'numberedList' } as const;
  const blocks = [
    block({ type: 'heading', level: 2 }, 'Method'),
    block(numbered, 'Design', [
      block({ type: 'bulletedList' }, 'Study', [
        block({ type: 'toDo', checked: false }, 'Recruit'),
        block({ type: 'toDo', checked: true }, 'Plan'),
      ]),
      block({ type: 'bulletedList' }, 'Pilot'),
    ]),
    block(numbered, 'Report'),
    block({ type: 'text' }, 'Next', [block({ type: 'text' }, 'Follow up', [block(numbered, 'Interview')])]),
    block(numbered, 'Publish'),
  ];
  assert.equal(markdown(root, blocks, new Map()), `# Untitled

## Method

1. Design
   - Study
     - [ ] Recruit
     - [x] Plan
   - Pilot
2. Report

Next

> Follow up
>
> > 1. Interview

1. Publish
`);
});

test('code stays literal even inside a checked item and its fence outlasts the longest backtick run', () => {
  const blocks = [
    block({ type: 'toDo', checked: true }, 'Run', [
      block({ type: 'code', language: 'python' }, 'print("*ok*")\n```\n\n````'),
    ]),
    block({ type: 'code' }, '<tag>'),
  ];
  assert.equal(markdown(root, blocks, new Map()), '# Untitled\n\n- [x] Run\n\n  `````python\n  print("*ok*")\n  ```\n\n  ````\n  `````\n\n```\n<tag>\n```\n');
});

function paragraph(...text: Span[]): string {
  return markdown(root, [block({ type: 'text' }, text)], new Map());
}

test('text cannot introduce markup, extra blocks or an indented code block', () => {
  const blocks = ['# title', '1) one', '---', '+ add', '    # indented', 'a\n<img src=x> &lt; ![x](file) \\~`'].map(value => block({ type: 'text' }, value));
  assert.equal(markdown(root, blocks, new Map()), '# Untitled\n\n\\# title\n\n1\\) one\n\n\\---\n\n\\+ add\n\n&#32;   \\# indented\n\na<br>&lt;img src=x&gt; &amp;lt; \\!\\[x\\](file) \\\\\\~\\`\n');
});

test('isolated styles use Markdown and inline code keeps backticks, spaces and literal symbols', () => {
  assert.equal(paragraph(
    { text: 'Heads', styles: { bold: true } },
    { text: ' or ', styles: {} },
    { text: 'tails', styles: { italic: true } },
    { text: ' ', styles: {} },
    { text: 'edge', styles: { strikethrough: true } },
    { text: ' ', styles: {} },
    { text: '`x``*\n y ', styles: { code: true } },
  ), '# Untitled\n\n**Heads** or *tails* ~~edge~~ ``` `x``* ```<br>`  y  `\n');
});

test('crossing styles and whitespace at a mark boundary do not leave unmatched delimiters', () => {
  assert.equal(paragraph(
    { text: 'a', styles: { bold: true } },
    { text: 'b', styles: { bold: true, italic: true } },
    { text: 'c', styles: { italic: true } },
    { text: ' d ', styles: { strikethrough: true, code: true } },
  ), '# Untitled\n\n<strong>a</strong><strong><em>b</em></strong><em>c</em><del>`  d  `</del>\n');
});

test('a link cannot close its own label or destination, and only the URL schemes of the document survive', () => {
  assert.equal(paragraph(
    { text: 'x](other)', styles: { link: 'https://host.test/a)b?x=1&copy;=<tag>' } },
    { text: ' ', styles: {} },
    { text: 'ok', styles: { bold: true, link: 'http://example.org' } },
    { text: ' ', styles: {} },
    { text: 'denied', styles: { link: 'javascript:alert(1)' } },
  ), '# Untitled\n\n[x\\](other)](<https://host.test/a)b?x=1&amp;copy;=%3Ctag%3E>) [**ok**](<http://example.org>) denied\n');
});

test('unusual code languages cannot add HTML attributes and blank items can have children', () => {
  const blocks = [
    block({ type: 'code', language: '{onclick=alert(1)}' }, 'alert(1)'),
    block({ type: 'bulletedList' }, '', [block({ type: 'text' }, 'still nested')]),
  ];
  assert.equal(markdown(root, blocks, new Map()), '# Untitled\n\n```\nalert(1)\n```\n\n- <br>\n\n  still nested\n');
});

test('one link stays one link across a style change and ends at the next destination', () => {
  const link = 'https://example.org';
  assert.equal(paragraph(
    { text: 'Read ', styles: { link } },
    { text: 'more', styles: { link, bold: true } },
    { text: '?', styles: { link: 'https://example.org/help' } },
  ), '# Untitled\n\n[Read <strong>more</strong>](<https://example.org>)[?](<https://example.org/help>)\n');
});
