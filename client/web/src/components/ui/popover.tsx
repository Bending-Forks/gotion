import { Popover as Primitive } from '@base-ui/react/popover'
import { cn } from 'cn'

export const Popover = Primitive.Root
export const PopoverTrigger = Primitive.Trigger
export const PopoverClose = Primitive.Close

// The popup of a Popover, below its trigger and aligned to its start; kept mounted while closed so a form in it keeps
// what the user typed
export function PopoverContent({ className, ...props }: Primitive.Popup.Props) {
  return (
    <Primitive.Portal keepMounted>
      <Primitive.Positioner side="bottom" align="start" sideOffset={4} collisionPadding={8} className="z-50">
        <Primitive.Popup className={cn('menu', className)} {...props} />
      </Primitive.Positioner>
    </Primitive.Portal>
  )
}
