import { idKey } from '@gotion/crdt'
import { ArrowUp, Check, MessageSquare, X } from 'lucide-react'
import type { components } from '../api/generated/discussion'
import { useUserNames } from '../profiles'
import { User } from './User'

export type Thread = components['schemas']['Thread']
type Post = components['schemas']['NewComment'] & { threadId?: string; blockId?: Thread['blockId'] }
type Props = {
  threads: Thread[]
  members?: string[]
  blocks?: Map<string, { id: NonNullable<Thread['blockId']>; label: string }>
  busy?: boolean
  loading?: boolean
  error?: string
  close?: () => void
  onPost?: (post: Post) => Promise<boolean> | void
  onResolve?: (threadId: string) => void
}

export function Comments({ threads, members = [], blocks, busy, loading, error, close, onPost, onResolve }: Props) {
  const userName = useUserNames(threads.flatMap((t) => t.comments.flatMap((c) => c.mentions)))
  return (
    <aside className="comments" aria-label="Comments">
      <header className="actions">
        <MessageSquare aria-hidden size={16} />
        <h2 className="grow">Comments</h2>
        {close && (
          <button type="button" aria-label="Close comments" onClick={close}>
            <X size={18} />
          </button>
        )}
      </header>
      {onPost && <Composer label="Comment" members={members} blocks={blocks} busy={busy} onPost={onPost} />}
      {error && <p role="alert">{error}</p>}
      {loading ? <p role="status">Loading comments…</p> : threads.length === 0 && <p className="muted empty-comments">No comments yet</p>}
      {threads.map((t) => (
        <article key={t.threadId} className="thread">
          <p className="muted">
            {t.blockId ? (blocks?.get(idKey(t.blockId))?.label ?? 'On a block') : 'On the page'}
            {t.resolved && ', resolved'}
          </p>
          {t.comments.map((c) => (
            <div key={c.commentId} className="comment">
              <User userId={c.authorId} />
              <p>
                {c.text}
                {c.mentions.map((m) => (
                  <span key={m} className="mention">
                    {' '}
                    @{userName(m)}
                  </span>
                ))}
              </p>
            </div>
          ))}
          {!t.resolved && onPost && (
            <Composer label="Reply" members={members} busy={busy} onPost={(post) => onPost({ ...post, threadId: t.threadId })} />
          )}
          {!t.resolved && onResolve && (
            <button type="button" disabled={busy} onClick={() => onResolve(t.threadId)}>
              <Check aria-hidden size={14} /> Resolve
            </button>
          )}
        </article>
      ))}
    </aside>
  )
}

function Composer({
  label,
  members,
  blocks,
  busy,
  onPost,
}: Pick<Props, 'blocks' | 'busy'> & { label: string; members: string[]; onPost: NonNullable<Props['onPost']> }) {
  const userName = useUserNames(members)
  return (
    <form
      className="composer"
      onSubmit={async (event) => {
        event.preventDefault()
        const form = event.currentTarget
        const data = new FormData(form)
        const text = String(data.get('text')).trim()
        const blockId = blocks?.get(String(data.get('block')))?.id
        if (!text || busy) return
        const saved = await onPost({ text, mentions: data.getAll('mention').map(String).filter(Boolean), ...(blockId && { blockId }) })
        if (saved !== false) form.reset()
      }}
    >
      {blocks && blocks.size > 0 && (
        <select name="block" aria-label="Comment on" disabled={busy}>
          <option value="">On the page</option>
          {[...blocks].map(([key, { label }]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
      )}
      <textarea
        name="text"
        rows={label === 'Reply' ? 1 : 2}
        aria-label={label}
        placeholder={label === 'Reply' ? 'Reply…' : 'Add a comment…'}
        required
        disabled={busy}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) e.currentTarget.form?.requestSubmit()
        }}
      />
      <div className="actions">
        {members.length > 0 && (
          <select name="mention" aria-label="Mention" disabled={busy}>
            <option value="">@ Mention</option>
            {members.map((m) => (
              <option key={m} value={m}>
                @{userName(m, true)}
              </option>
            ))}
          </select>
        )}
        <button type="submit" className="primary" title={label} disabled={busy}>
          <ArrowUp aria-hidden size={17} /><span className="sr-only">{label}</span>
        </button>
      </div>
    </form>
  )
}
