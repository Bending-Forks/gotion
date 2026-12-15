import { Select as Primitive } from '@base-ui/react/select'
import { cn } from 'cn'
import { Check, ChevronDown } from 'lucide-react'

type Props = {
  options: { value: string; label: string }[]
  'aria-label': string
  name?: string
  disabled?: boolean
  value?: string
  defaultValue?: string
  onValueChange?: (value: string) => void
  className?: string
}

export function Select({ options, 'aria-label': label, className, onValueChange, ...props }: Props) {
  return (
    <Primitive.Root<string> items={options} onValueChange={(value) => value !== null && onValueChange?.(value)} {...props}>
      <Primitive.Trigger
        aria-label={label}
        className={cn('inline-flex h-8 min-w-0 items-center justify-between gap-2 rounded-lg border border-input px-2.5 text-sm hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50', className)}
      >
        <Primitive.Value className="truncate" />
        <Primitive.Icon className="shrink-0 text-muted-foreground"><ChevronDown size={14} /></Primitive.Icon>
      </Primitive.Trigger>
      <Primitive.Portal>
        <Primitive.Positioner alignItemWithTrigger={false} sideOffset={4} className="z-50">
          <Primitive.Popup className="max-h-[min(20rem,var(--available-height))] min-w-(--anchor-width) max-w-[min(24rem,var(--available-width))] overflow-y-auto rounded-lg border bg-popover p-1 text-popover-foreground shadow-md">
            {options.map(({ value, label }) => (
              <Primitive.Item key={value} value={value} className="flex cursor-default items-center justify-between gap-3 rounded-md px-2 py-1.5 text-sm outline-none select-none data-highlighted:bg-muted">
                <Primitive.ItemText className="truncate">{label}</Primitive.ItemText>
                <Primitive.ItemIndicator><Check aria-hidden size={14} /></Primitive.ItemIndicator>
              </Primitive.Item>
            ))}
          </Primitive.Popup>
        </Primitive.Positioner>
      </Primitive.Portal>
    </Primitive.Root>
  )
}
