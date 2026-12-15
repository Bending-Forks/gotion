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
    try {
      const body = await call<{ profiles: Profile[] }>('GET', `/v1/users?${chunk.map((id) => `userId=${id}`).join('&')}`)
      body.profiles.forEach((p) => profiles.set(p.userId, p))
    } catch {
      // The start of the id stays, as for a user the reader may not read
    } finally {
      chunk.forEach((id) => asked.delete(id))
    }
  }
  changed()
}

// Shows a profile that the user just read or changed, their own on the profile page
export function showProfile(profile: Profile) {
  profiles.set(profile.userId, profile)
  changed()
}

// Whoever signs in next on the same page sees only the users Account shows them
export function forgetProfiles() {
  profiles.clear()
  changed()
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

// The name of each user: the first and last name, or the email address without them, or the start of the id while Account
// has not answered or when the reader may not read the user
export function useUserNames(userIds: string[]): (userId: string) => string {
  useSyncExternalStore(subscribe, () => version)
  const key = userIds.join('&')
  useEffect(() => ask(key ? key.split('&') : []), [key])
  return (userId) => {
    const p = profiles.get(userId)
    return p ? `${p.firstName} ${p.lastName}`.trim() || p.email : userId.slice(0, 8)
  }
}

// The id of the signed-in user, once Account answers; their profile joins the others
export function useMe(): string | undefined {
  const [me, setMe] = useState<string>()
  useEffect(() => {
    // Without an answer, whoever shows the user does without their name
    call<Profile>('GET', '/v1/users/me')
      .then((profile) => {
        showProfile(profile)
        setMe(profile.userId)
      })
      .catch(() => {})
  }, [])
  return me
}
