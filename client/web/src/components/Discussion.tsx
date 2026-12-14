import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { idKey, type Replica, type ShownBlock } from '@gotion/crdt'
import { call } from '../api/client'
import type { Member } from '../api/types'
import { Comments, type Thread } from './Comments'

type Props = { workspaceId: string; pageId: string; replica?: Replica; close: () => void }

export function Discussion({ workspaceId, pageId, replica, close }: Props) {
  const navigate = useNavigate()
  const path = `/v1/pages/${pageId}/threads`
  const [threads, setThreads] = useState<Thread[]>()
  const [members, setMembers] = useState<string[]>([])
  const [error, setError] = useState('')
  const [offline, setOffline] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let active = true
    void call<{ members: Member[] }>('GET', `/v1/workspaces/${workspaceId}/members`).then(
      ({ members }) => {
        if (active) setMembers(members.map((m) => m.userId))
      },
      (e) => {
        if (!active) return
        if (e instanceof Response) void navigate('/sign-in')
        else setError('Mentions are temporarily unavailable.')
      },
    )
    return () => {
      active = false
    }
  }, [workspaceId, navigate])

  useEffect(() => {
    if (busy) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function refresh() {
      try {
        const result = await call<{ threads: Thread[] }>('GET', path)
        if (active) {
          setThreads(result.threads)
          setOffline(false)
        }
      } catch (e) {
        if (active && e instanceof Response) return void navigate('/sign-in')
        if (active) setOffline(true)
      }
      if (active) timer = setTimeout(refresh, 5000)
    }
    void refresh()
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [path, busy, navigate])

  async function send(url: string, body?: unknown) {
    setBusy(true)
    setError('')
    try {
      await call('POST', url, body)
      return true
    } catch (e) {
      if (e instanceof Response) void navigate('/sign-in')
      else setError(e instanceof Error ? e.message : 'Could not save your comment.')
      return false
    } finally {
      setBusy(false)
    }
  }

  const blocks = new Map<string, { id: ShownBlock['block']; label: string }>()
  function visit(nodes: readonly ShownBlock[]) {
    for (const { block, text, children } of nodes) {
      const label = text
        .map((span) => span.text)
        .join('')
        .trim()
        .slice(0, 60)
      blocks.set(idKey(block), { id: block, label: label || `Block ${blocks.size + 1}` })
      visit(children)
    }
  }
  if (replica) visit(replica.blocks())

  return (
    <Comments
      threads={(threads ?? []).filter((t) => !t.blockId || blocks.has(idKey(t.blockId)))}
      members={members}
      blocks={blocks}
      busy={busy}
      loading={!threads}
      error={error || (offline ? 'Could not refresh comments. Retrying…' : '')}
      close={close}
      onPost={({ threadId, ...body }) => send(threadId ? `/v1/threads/${threadId}/comments` : path, body)}
      onResolve={(id) => void send(`/v1/threads/${id}/resolve`)}
    />
  )
}
