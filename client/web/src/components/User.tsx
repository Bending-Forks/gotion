import { useUserNames } from '../profiles'

// A user, with an avatar made of the first letter of their name and their email address on hover, or always with it
export function User({ userId, withEmail = false }: { userId: string; withEmail?: boolean }) {
  const userName = useUserNames([userId])
  const name = userName(userId, withEmail)
  return (
    <span className="user" title={userName(userId, true)}>
      <span className="avatar" aria-hidden>
        {name[0]?.toUpperCase()}
      </span>
      <span className="user-name">{name}</span>
    </span>
  )
}
