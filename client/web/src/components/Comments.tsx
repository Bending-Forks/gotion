import { useState } from 'react'
import { Field } from '@base-ui/react/field'
import { ArrowUp, Check } from 'lucide-react'
import type { components } from '../api/generated/discussion'
import { useUserNames } from '../profiles'
import { User } from './User'
import { Button } from './ui/button'
import { Select } from './ui/select'

export type Thread = components['schemas']['Thread']
export type Post = components['schemas']['NewComment'] & { threadId?: string; blockId?: Thread['blockId'] }
type Handlers = {
  members?: string[]
  busy?: boolean
  onPost?: (post: Post) => Promise<boolean> | void
  onResolve?: (threadId: string) => void
}

// The open threads of a page or of a block, one under the other, and the composer of a new one when `adding`
// (US-09); `onDone` closes that composer once it posted or the user cancelled it
export function Threads({ threads, adding, onDone, label, ...handlers }: Handlers & { threads: Thread[]; adding?: boolean; onDone?: () => void; label: string }) {
  const { members = [], busy, onPost } = handlers
  return (
    <section className="threads" aria-label={label}>
      {threads.map((t) => (
        <ThreadCard key={t.threadId} thread={t} {...handlers} />
      ))}
      {adding && onPost && (
        <Composer label="Comment" members={members} busy={busy} autoFocus onCancel={onDone} onPost={async (post) => {
          const saved = await onPost(post)
          if (saved !== false) onDone?.()
          return saved !== false
        }} />
      )}
    </section>
  )
}

// How long a resolved thread takes to close, as style.css animates it
const CLOSING = 200

export function ThreadCard({ thread, members = [], busy, onPost, onResolve }: Handlers & { thread: Thread }) {
  const [closing, setClosing] = useState(false)
  const userName = useUserNames(thread.comments.flatMap((c) => c.mentions))
  return (
    <article className="thread" data-resolved={thread.resolved} data-closing={closing || undefined}>
      {thread.comments.map((c) => (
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
      {thread.resolved && <p className="muted">Resolved</p>}
      {!thread.resolved && onPost && (
        <Composer label="Reply" members={members} busy={busy} onPost={(post) => onPost({ ...post, threadId: thread.threadId })} />
      )}
      {!thread.resolved && onResolve && (
        <Button variant="ghost" size="icon-sm" className="resolve" title="Resolve" aria-label="Resolve" disabled={busy || closing} onClick={() => {
          setClosing(true)
          setTimeout(() => onResolve(thread.threadId), CLOSING)
        }}>
          <Check aria-hidden />
        </Button>
      )}
    </article>
  )
}

function Composer({
  label,
  members,
  busy,
  autoFocus,
  onCancel,
  onPost,
}: { label: string; members: string[]; busy?: boolean; autoFocus?: boolean; onCancel?: () => void; onPost: NonNullable<Handlers['onPost']> }) {
  const [mention, setMention] = useState('')
  const userName = useUserNames(members)
  return (
    <form
      className="composer"
      onSubmit={async (event) => {
        event.preventDefault()
        const form = event.currentTarget
        const text = String(new FormData(form).get('text')).trim()
        if (!text || busy) return
        const saved = await onPost({ text, mentions: members.includes(mention) ? [mention] : [] })
        if (saved !== false) {
          form.reset()
          setMention('')
        }
      }}
    >
      <Field.Control
        render={<textarea rows={1} />}
        name="text"
        aria-label={label}
        placeholder={label === 'Reply' ? 'Reply…' : 'Add a comment…'}
        required
        autoFocus={autoFocus}
        disabled={busy}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) e.currentTarget.form?.requestSubmit()
          if (e.key === 'Escape' && onCancel) onCancel()
        }}
      />
      <div className="actions">
        {members.length > 0 && (
          <Select
            aria-label="Mention"
            disabled={busy}
            value={members.includes(mention) ? mention : ''}
            onValueChange={setMention}
            className="border-0 px-1.5 text-muted-foreground"
            options={[{ value: '', label: '@ Mention' }, ...members.map((value) => ({ value, label: `@${userName(value, true)}` }))]}
          />
        )}
        <span className="grow" />
        {onCancel && (
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
        )}
        <Button type="submit" size="icon-sm" className="rounded-full" title={label} disabled={busy}>
          <ArrowUp aria-hidden /><span className="sr-only">{label}</span>
        </Button>
      </div>
    </form>
  )
}
