import { useEditorChange, useEditorSelectionChange } from '@blocknote/react'
import { useEffect, useReducer, useState } from 'react'
import { createPortal } from 'react-dom'
import { Select } from '../components/ui/select'
import type { Editor } from './adapter'
import { languages } from './schema'

const options = [{ value: 'text', label: 'Plain text' }, ...languages.map((value) => ({ value, label: value }))]

const codeBlockOf = (target: EventTarget | null) =>
  target instanceof Element ? target.closest('[data-content-type="codeBlock"]')?.closest('[data-id]')?.getAttribute('data-id') ?? undefined : undefined

// The language of the code block under the pointer, or else of the one the cursor is in, on the Select of the client
// at its top right corner, in place of the native select of BlockNote, which editor.css hides
export function CodeLanguage({ editor, editable }: { editor: Editor; editable: boolean }) {
  const [, redraw] = useReducer((n: number) => n + 1, 0)
  useEditorChange(redraw, editor)
  useEditorSelectionChange(redraw, editor)
  const [hovered, setHovered] = useState<string>()
  useEffect(() => {
    const over = (event: MouseEvent) => {
      // The Select and its list are outside the editor: the pointer over them keeps the block it shows
      if (event.target instanceof Element && event.target.closest('.code-language, [role="listbox"]')) return
      setHovered(codeBlockOf(event.target))
    }
    document.addEventListener('mouseover', over)
    window.addEventListener('resize', redraw)
    return () => {
      document.removeEventListener('mouseover', over)
      window.removeEventListener('resize', redraw)
    }
  }, [])
  const cursor = editor.isFocused() ? editor.getTextCursorPosition().block : undefined
  const id = hovered ?? (cursor?.type === 'codeBlock' ? cursor.id : undefined)
  const block = id === undefined ? undefined : editor.getBlock(id)
  const element = block && editor.domElement?.querySelector(`[data-id="${block.id}"] [data-content-type="codeBlock"]`)
  if (block?.type !== 'codeBlock' || !element) return null
  const { top, right } = element.getBoundingClientRect()
  return createPortal(
    <div
      className="code-language"
      style={{ top: Math.round(top + window.scrollY + 6), right: Math.round(document.documentElement.clientWidth - right + 6) }}
    >
      <Select
        aria-label="Language of the code block"
        options={options}
        value={block.props.language}
        disabled={!editable}
        className="h-6 gap-1 border-0 bg-background/70 px-2 text-xs text-muted-foreground backdrop-blur-sm"
        onValueChange={(language) => editor.updateBlock(block.id, { props: { language } })}
      />
    </div>,
    document.body,
  )
}
