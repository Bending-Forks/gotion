import { isLinkUrl, type PageId, type ShownBlock, type Span } from '@gotion/crdt';
import type { Page } from '../domain/page.ts';

function literal(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replace(/[\\`*_[\]~|#!]|^[+-]/gu, '\\$&')
    .replace(/^(\d{1,9})([.)])/u, '$1\\$2')
    .replaceAll('\n', '<br>');
}

function title(page: Page): string {
  return literal(page.metadata.title || 'Untitled');
}

function backticks(text: string, minimum: number): string {
  let count = minimum;
  for (const [run] of text.matchAll(/`+/gu)) count = Math.max(count, run.length + 1);
  return '`'.repeat(count);
}

function inlineCode(text: string): string {
  if (!text) return '';
  const fence = backticks(text, 1);
  // Markdown trims one space on both sides unless the whole span consists of spaces.
  const pad = /^`|`$|^ .* $/u.test(text) && /[^ ]/u.test(text) ? ' ' : '';
  return fence + pad + text + pad + fence;
}

function inline(spans: readonly Span[]): string {
  return spans.map(({ text, styles }, index) => {
    let value = styles.code ? text.split('\n').map(inlineCode).join('<br>') : literal(text);
    // Touching delimiters can merge and a delimiter against whitespace cannot open or close.
    const before = spans[index - 1];
    const after = spans[index + 1];
    const tags = /^\s|\s$/u.test(text) || /\S$/u.test(before?.text ?? '') || /^\S/u.test(after?.text ?? '');
    if (styles.italic) value = tags ? `<em>${value}</em>` : `*${value}*`;
    if (styles.bold) value = tags ? `<strong>${value}</strong>` : `**${value}**`;
    if (styles.strikethrough) value = tags ? `<del>${value}</del>` : `~~${value}~~`;
    if (styles.link && isLinkUrl(styles.link)) {
      if (before?.styles.link !== styles.link) value = '[' + value;
      if (after?.styles.link !== styles.link) {
        const url = styles.link.replaceAll('&', '&amp;').replace(/[<>\\]/gu, encodeURIComponent);
        value += `](<${url}>)`;
      }
    }
    return value;
  }).join('').replace(/^[ \t]/u, space => space === ' ' ? '&#32;' : '&#9;') || '<br>';
}

export function markdown(page: Page, blocks: readonly ShownBlock[], pages: ReadonlyMap<PageId, Page>): string {
  const lines = [`# ${title(page)}`];

  function write(siblings: readonly ShownBlock[], prefix: string, afterItem: boolean, separator = ''): void {
    let number = 0;
    for (const { content, text, children } of siblings) {
      number = content.type === 'numberedList' ? number + 1 : 0;
      const bullet = content.type === 'bulletedList' || content.type === 'toDo';
      const marker = number ? `${number}. ` : bullet ? '- ' : '';
      if (!afterItem || !marker) lines.push(separator);
      separator = prefix.trimEnd();
      afterItem = marker !== '';

      switch (content.type) {
        case 'pageBlock': {
          const child = pages.get(content.subPage)!;
          lines.push(`${prefix}[${title(child)}](${child.id}.md)`);
          break;
        }
        case 'code': {
          const code = text.map(span => span.text).join('');
          const fence = backticks(code, 3);
          const language = content.language ?? '';
          lines.push(prefix + fence + (/^[\p{L}\p{N}_.+#-]+$/u.test(language) ? language : ''));
          for (const line of code.split('\n')) lines.push(line ? prefix + line : prefix.trimEnd());
          lines.push(prefix + fence);
          break;
        }
        default: {
          const heading = content.type === 'heading' ? '#'.repeat(content.level) + ' ' : '';
          const box = content.type === 'toDo' ? (content.checked ? '[x] ' : '[ ] ') : '';
          lines.push(prefix + marker + heading + box + inline(text));
        }
      }
      if (children.length) {
        // Only list items can contain other blocks in Markdown. Quote children of other parents.
        write(children, prefix + (marker ? ' '.repeat(marker.length) : '> '), afterItem, separator);
      }
    }
  }

  write(blocks, '', false);
  return lines.join('\n') + '\n';
}
