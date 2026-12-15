// The names of the users, read from Account and kept while the app stays open
import { useEffect, useState, useSyncExternalStore } from 'react'
import { call } from './api/client'
import type { Profile } from './api/types'

// The profiles read so far, for as long as the app stays open; Account leaves out a user whom the reader may not read, who
// is asked again each time a component shows them
const profiles = new Map<string, Profile>()
const asked = new Set<string>()
const listeners = new Set<() => void>()
let version = 0
let batch: string[] = []
// The ticks order the reads with the profiles shown and the sign-outs: a read keeps a profile only when neither came after it started
let ticks = 0
let forgotten = 0
const shown = new Map<string, number>()

function keep(profile: Profile, at: number) {
  if (forgotten <= at && (shown.get(profile.userId) ?? 0) <= at) profiles.set(profile.userId, profile)
}

function changed() {
  version++
  listeners.forEach((listener) => listener())
}

// The users the components ask for while React commits go out together once it is done, at most 100 in a request as Account takes
function ask(userIds: string[]) {
  const missing = userIds.filter((id) => !profiles.has(id) && !asked.has(id))
  if (missing.length === 0) return
  if (batch.length === 0) queueMicrotask(flush)
  missing.forEach((id) => asked.add(id))
  batch.push(...missing)
}

async function flush() {
  const userIds = batch
  batch = []
  for (let i = 0; i < userIds.length; i += 100) {
    const chunk = userIds.slice(i, i + 100)
    const at = ticks
    try {
      const body = await call<{ profiles: Profile[] }>('GET', `/v1/users?${chunk.map((id) => `userId=${id}`).join('&')}`)
      body.profiles.forEach((p) => keep(p, at))
    } catch {
      // The start of the id stays, as for a user the reader may not read
    } finally {
      if (forgotten <= at) chunk.forEach((id) => asked.delete(id))
    }
  }
  changed()
}

// Shows a profile that the user just read or changed, their own on the profile page
export function showProfile(profile: Profile) {
  shown.set(profile.userId, ++ticks)
  profiles.set(profile.userId, profile)
  changed()
}

// Whoever signs in next on the same page sees only the users Account shows them, and asks again those the user before asked
export function forgetProfiles() {
  forgotten = ++ticks
  seen = undefined
  profiles.clear()
  shown.clear()
  asked.clear()
  batch = []
  changed()
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

// The name of each user: the first and last name, or the email address without them, or the start of the id while Account
// has not answered or when the reader may not read the user; with the email address after the name where users with the
// same name must be told apart
export function useUserNames(userIds: string[]): (userId: string, withEmail?: boolean) => string {
  useSyncExternalStore(subscribe, () => version)
  const key = userIds.join('&')
  useEffect(() => ask(key ? key.split('&') : []), [key])
  return (userId, withEmail = false) => {
    const p = profiles.get(userId)
    if (!p) return userId.slice(0, 8)
    const name = `${p.firstName} ${p.lastName}`.trim()
    return !name ? p.email : withEmail ? `${name} (${p.email})` : name
  }
}

// The id of the signed-in user as a page tells it, for when Account cannot say who they are
let seen: string | undefined

// Presence counts the user too, so alone on a page they are its one collaborator
export function sawMe(userId: string) {
  if (seen === userId) return
  seen = userId
  changed()
}

// The id of the signed-in user, once Account answers or a page tells it; their profile joins the others
export function useMe(): string | undefined {
  const fallback = useSyncExternalStore(subscribe, () => seen)
  const [me, setMe] = useState<string>()
  useEffect(() => {
    // Without an answer, whoever shows the user does without their name
    const at = ticks
    call<Profile>('GET', '/v1/users/me')
      .then((profile) => {
        if (forgotten > at) return
        keep(profile, at)
        changed()
        setMe(profile.userId)
      })
      .catch(() => {})
  }, [])
  return me ?? fallback
}
