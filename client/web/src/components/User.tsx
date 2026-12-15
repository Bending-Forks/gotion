import { useUserNames } from '../profiles'

// A user, with an avatar made of the first letter of their name
export function User({ userId }: { userId: string }) {
  const name = useUserNames([userId])(userId)
  return (
    <span className="user" title={name}>
      <span className="avatar" aria-hidden>
        {name[0]?.toUpperCase()}
      </span>
      <span className="user-name">{name}</span>
    </span>
  )
}
