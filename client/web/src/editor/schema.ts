import {
  BlockNoteSchema,
  createBulletListItemBlockSpec,
  createCheckListItemBlockSpec,
  createCodeBlockSpec,
  createExtension,
  createHeadingBlockSpec,
  createNumberedListItemBlockSpec,
  createParagraphBlockSpec,
  createStyleSpecFromTipTapMark,
  defaultInlineContentSpecs,
  defaultStyleSpecs,
  getBlockInfoAt,
  getBlockInfoFromSelection,
  getNextBlockInfo,
  getParentBlockInfo,
  type BlockInfo,
  type BlockSpec,
  type PropSchema,
} from '@blocknote/core'
import { isLinkUrl } from '@gotion/crdt'
import { Fragment, Slice, type Node, type NodeType } from 'prosemirror-model'
import { Plugin, type EditorState } from 'prosemirror-state'
import { SyntaxHighlightingExtension, type SyntaxHighlightingOptions } from '@blocknote/core/extensions'
import { createHighlighterCore } from 'shiki/core'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'
import { pageBlock } from './PageBlock'
import { pageBlocks } from './pageBlocks'

// Keeps only the fields of a block type, as the CRDT does (packages/crdt/src/schema.ts): the colours and the alignment BlockNote gives every block are not Markdown (BR-03)
function only<T extends string, P extends PropSchema, C extends 'inline' | 'none' | 'plain', K extends keyof P & string>(
  spec: BlockSpec<T, P, C>,
  ...fields: K[]
) {
  const propSchema = Object.fromEntries(fields.map((field) => [field, spec.config.propSchema[field]]))
  return { ...spec, config: { ...spec.config, propSchema } } as unknown as BlockSpec<T, Pick<P, K>, C>
}

// The language of a code block is the word after the opening fence in Markdown
export const languages = ['bash', 'css', 'go', 'html', 'java', 'javascript', 'json', 'markdown', 'python', 'sql', 'typescript', 'yaml']

export const schema = BlockNoteSchema.create({
  blockSpecs: {
    paragraph: only(createParagraphBlockSpec()),
    heading: only(createHeadingBlockSpec({ levels: [1, 2, 3, 4, 5, 6], allowToggleHeadings: false }), 'level'),
    bulletListItem: only(createBulletListItemBlockSpec()),
    numberedListItem: only(createNumberedListItemBlockSpec()),
    checkListItem: only(createCheckListItemBlockSpec(), 'checked'),
    codeBlock: createCodeBlockSpec({
      supportedLanguages: Object.fromEntries([['text', { name: 'Plain text' }], ...languages.map((l) => [l, { name: l }])]),
    }),
    pageBlock: pageBlock(),
  },
  styleSpecs: {
    bold: defaultStyleSpecs.bold,
    italic: defaultStyleSpecs.italic,
    strike: defaultStyleSpecs.strike,
    // Inline code does not grow at its end, as in the CRDT, so what is typed right after it has no style in the editor either
    code: createStyleSpecFromTipTapMark(defaultStyleSpecs.code.implementation.mark.extend({ inclusive: false }), 'boolean'),
  },
  // Text and links
  inlineContentSpecs: defaultInlineContentSpecs,
})

/**
 * The extensions every editor of a page needs: a link keeps only a URL the CRDT takes, http or https. BlockNote also
 * links mailto:, tel: and other schemes, and its link toolbar checks none, so the editor drops those links, however
 * they came, rather than show one that no operation could carry. Pasted or dropped text holds no character a text
 * of the CRDT refuses: it shows each as the adapter reads it, so the editor shows what the replica does. A control
 * character is replaced already in the HTML, which ProseMirror parses turning some into spaces, and which BlockNote
 * makes of plain text too, read as Markdown. And no two blocks have the same id, which the adapter reads as one block:
 * BlockNote gives a block divided by a paste of nested blocks its id on both parts, and the later one takes a new id.
 * Delete does nothing where it would join a block whose text cannot join the other, which BlockNote removes instead.
 * And a page block is copied, cut, pasted and undone as `pageBlocks` tells.
 */
export const extensions = [
  // The colours of the code in a code block, from the languages and the two themes in the bundle, loaded with the first code block
  SyntaxHighlightingExtension({
    createHighlighter: () =>
      createHighlighterCore({
        engine: createJavaScriptRegexEngine(),
        themes: [import('shiki/themes/github-light.mjs'), import('shiki/themes/github-dark.mjs')],
        langs: [
          import('shiki/langs/bash.mjs'),
          import('shiki/langs/css.mjs'),
          import('shiki/langs/go.mjs'),
          import('shiki/langs/html.mjs'),
          import('shiki/langs/java.mjs'),
          import('shiki/langs/javascript.mjs'),
          import('shiki/langs/json.mjs'),
          import('shiki/langs/markdown.mjs'),
          import('shiki/langs/python.mjs'),
          import('shiki/langs/sql.mjs'),
          import('shiki/langs/typescript.mjs'),
          import('shiki/langs/yaml.mjs'),
        ],
        // The highlighter of shiki/core takes only the languages and themes above, where BlockNote types any
      }) as ReturnType<SyntaxHighlightingOptions['createHighlighter']>,
  }),
  createExtension({
    key: 'pastedText',
    prosemirrorPlugins: [
      new Plugin({
        props: {
          transformPastedHTML: (html) => html.replace(/(?![\t\n\r])[\p{Cc}\p{Cs}]/gu, '\uFFFD'),
          transformPasted: (slice) => new Slice(clean(slice.content, null), slice.openStart, slice.openEnd),
        },
      }),
    ],
  }),
  pageBlocks,
  createExtension({
    key: 'blockIds',
    prosemirrorPlugins: [
      new Plugin({
        appendTransaction: (transactions, _, state) => {
          if (!transactions.some((transaction) => transaction.docChanged)) {
            return null
          }
          const tr = state.tr
          const seen = new Set<unknown>()
          state.doc.descendants((node, position) => {
            if (node.type.name === 'blockContainer') {
              if (seen.has(node.attrs['id'])) {
                tr.setNodeMarkup(position, undefined, { ...node.attrs, id: `${String(node.attrs['id'])}-${++renumbered}` })
              }
              seen.add(node.attrs['id'])
            }
          })
          return tr.docChanged ? tr : null
        },
      }),
    ],
  }),
  createExtension({
    key: 'deleteKeepsBlocks',
    // Before the code block of BlockNote, whose Delete removes an empty code block with the blocks nested in it, also
    // when a selection starts there: a selection goes as the Delete of BlockNote deletes it first
    runsBefore: ['code-block-keyboard-shortcuts'],
    keyboardShortcuts: {
      Delete: ({ editor }) => {
        const state = editor.prosemirrorState
        if (state.selection.empty) {
          return joinsUnjoinable(state)
        }
        editor.transact((tr) => tr.deleteSelection())
        return true
      },
    },
  }),
  createExtension({
    key: 'linkUrls',
    prosemirrorPlugins: [
      new Plugin({
        appendTransaction: (transactions, _, state) => {
          if (!transactions.some((transaction) => transaction.docChanged)) {
            return null
          }
          const tr = state.tr
          state.doc.descendants((node, position) => {
            const link = node.marks.find((mark) => mark.type.name === 'link')
            if (link !== undefined && !isLinkUrl(String(link.attrs['href']))) {
              tr.removeMark(position, position + node.nodeSize, link)
            }
          })
          return tr.docChanged ? tr : null
        },
      }),
    ],
  }),
]

/**
 * Whether Delete at the cursor would join a block and the block after it when the text of one cannot go into the
 * other: a code block, whose text is plain, or a page block, which has none. BlockNote 0.57 then removes the block
 * after, with its text or its sub-page.
 */
function joinsUnjoinable(state: EditorState): boolean {
  const block = getBlockInfoFromSelection(state)
  if (!block.hasContent || !state.selection.empty || state.selection.from !== block.contentEnd) {
    return false
  }
  // An empty code block with no blocks nested in it holds nothing to lose: the code block of BlockNote removes it
  if (block.blockNoteType === 'codeBlock' && block.isContentEmpty && block.children === undefined) {
    return false
  }
  // As BlockNote finds it: the first block nested in this one, or the next one after it or after a block it is nested in
  let next = block.children === undefined ? undefined : getBlockInfoAt(state.doc, block.children.childrenStart)
  for (let at: BlockInfo | undefined = block; next === undefined && at !== undefined; at = getParentBlockInfo(state.doc, at.block.beforePos)) {
    next = getNextBlockInfo(state.doc, at.block.beforePos)
  }
  return next?.hasContent === true && (block.contentKind !== 'inline' || next.contentKind !== 'inline')
}

/** How many blocks took a new id, which makes each new id unique. */
let renumbered = 0

/**
 * `fragment`, the content of a node of the type `parent`, with each character a text of the CRDT refuses as the adapter
 * reads it: a line or paragraph separator as a line break, and any other, a control character other than a tab or a
 * line feed or half of a surrogate pair, as U+FFFD. The line break is a line feed in a code block, and in text with no
 * parent, as ProseMirror gives text pasted or dropped into a code block, wherever the cursor is: a line feed holds in a
 * code block and shows as a line break elsewhere.
 */
function clean(fragment: Fragment, parent: NodeType | null): Fragment {
  const nodes: Node[] = []
  fragment.forEach((node) => {
    if (!node.isText) {
      nodes.push(node.copy(clean(node.content, node.type)))
      return
    }
    const { schema } = node.type
    const text = (node.text ?? '').replace(/(?![\t\n])[\p{Cc}\p{Cs}]/gu, '\uFFFD')
    const lineBreak = parent === null || parent.spec.code === true ? null : schema.linebreakReplacement
    if (lineBreak === null) {
      nodes.push(schema.text(text.replace(/[\u2028\u2029]/gu, '\n'), node.marks))
      return
    }
    for (const [index, line] of text.split(/[\u2028\u2029]/u).entries()) {
      if (index > 0) {
        nodes.push(lineBreak.create(null, null, node.marks))
      }
      if (line !== '') {
        nodes.push(schema.text(line, node.marks))
      }
    }
  })
  return Fragment.from(nodes)
}
