import { Tooltip } from '@base-ui/react/tooltip'
import { useUserNames } from '../profiles'

// One of three colours, always the same for a user, so their avatar looks the same everywhere
const tone = (id: string) => [...id].reduce((sum, c) => sum + c.charCodeAt(0), 0) % 3

// A user, with an avatar made of the first letter of their name and their email address on hover, or always with it;
// among the collaborators of a page, the name and email address go in a tooltip
export function User({ userId, withEmail = false, presence = false }: { userId: string; withEmail?: boolean; presence?: boolean }) {
  const userName = useUserNames([userId])
  const name = userName(userId, withEmail)
  const user = (
    <span className="user" title={presence ? undefined : userName(userId, true)}>
      <span className="avatar" data-tone={tone(userId)} aria-hidden>
        {name[0]?.toUpperCase()}
      </span>
      <span className="user-name">{name}</span>
    </span>
  )
  if (!presence) return user
  return (
    <Tooltip.Root>
      <Tooltip.Trigger render={user} tabIndex={0} delay={100} />
      <Tooltip.Portal>
        <Tooltip.Positioner side="bottom" sideOffset={6} className="name-tooltip">
          <Tooltip.Popup role="tooltip">{userName(userId, true)}</Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  )
}
