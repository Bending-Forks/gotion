import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { call } from '../api/client'
import type { Member } from '../api/types'
import type { Post, Thread } from './Comments'

/**
 * The threads of a page, read again every 5 s while the page is open and after each command, the members who can
 * be mentioned, and the commands that post a comment, open a thread and resolve one (US-09). Without a page, none.
 */
export function useDiscussion(workspaceId: string, pageId: string | undefined) {
  const navigate = useNavigate()
  const path = pageId && `/v1/pages/${pageId}/threads`
  const [threads, setThreads] = useState<Thread[]>()
  const [members, setMembers] = useState<string[]>([])
  const [error, setError] = useState('')
  const [offline, setOffline] = useState(false)
  const [busy, setBusy] = useState(false)
  // Counts the commands that answered, so the threads are read again after each, also when its busy state never rendered
  const [sent, setSent] = useState(0)

  useEffect(() => {
    let active = true
    void call<{ members: Member[] }>('GET', `/v1/workspaces/${workspaceId}/members`).then(
      ({ members }) => {
        if (active) setMembers(members?.map((m) => m.userId) ?? [])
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
    if (busy || !path) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function refresh() {
      try {
        const result = await call<{ threads: Thread[] }>('GET', path!)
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
  }, [path, busy, sent, navigate])

  async function send(url: string, body?: unknown) {
    setBusy(true)
    setError('')
    try {
      await call('POST', url, body)
      setSent((n) => n + 1)
      return true
    } catch (e) {
      if (e instanceof Response) void navigate('/sign-in')
      else setError(e instanceof Error ? e.message : 'Could not save your comment.')
      return false
    } finally {
      setBusy(false)
    }
  }

  return {
    threads,
    members,
    busy,
    error: error || (offline ? 'Could not refresh comments. Retrying…' : ''),
    post: ({ threadId, ...body }: Post) => send(threadId ? `/v1/threads/${threadId}/comments` : path!, body),
    resolve: (threadId: string) => void send(`/v1/threads/${threadId}/resolve`),
  }
}
