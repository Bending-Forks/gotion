import { useState, type ReactNode } from 'react'
import { ImagePlus, MessageSquare, Shapes } from 'lucide-react'
import type { PageMetadata } from '../api/types'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from './ui/popover'
import { isIconName, PageIcon, pageIcons, type IconName } from './PageIcon'

type Props = { page: PageMetadata; onChange?: (page: PageMetadata) => void; onComment?: () => void; children?: ReactNode }

// The cover, icon and title of a page; without onChange, as for a Viewer, they can be read but not changed (US-04).
// `onComment` adds Add comment to the controls, and `children`, the comments of the page, go right above the title
export function PageHeader({ page, onChange, onComment, children }: Props) {
  const [coverOpen, setCoverOpen] = useState(false)
  const [checking, setChecking] = useState<string>()
  const [problem, setProblem] = useState('')
  const [failed, setFailed] = useState<string>()
  const setCover = (cover: string | undefined) => {
    setChecking(undefined)
    setFailed(undefined)
    onChange?.({ ...page, cover })
    setCoverOpen(false)
  }
  return (
    <header className="page-header">
      {page.cover &&
        (failed === page.cover ? (
          <p className="page-notice" role="status">
            Cover unavailable
          </p>
        ) : (
          <img key={page.cover} className="cover" src={page.cover} alt="" referrerPolicy="no-referrer" onError={() => setFailed(page.cover)} />
        ))}
      <div className="page-title">
        {isIconName(page.icon) && <PageIcon icon={page.icon} size={64} />}
        {(onChange || onComment) && (
          <div className="page-controls">
            {onChange && (
              <>
                <Popover>
                  <PopoverTrigger render={<Button variant="ghost" size="sm" />}>
                    <Shapes aria-hidden /> {page.icon ? 'Change icon' : 'Add icon'}
                  </PopoverTrigger>
                  <PopoverContent className="icon-picker" aria-label="Icons">
                    {(Object.keys(pageIcons) as IconName[]).map((icon) => (
                      <PopoverClose key={icon} render={<Button variant="ghost" size="icon" />} aria-label={icon} onClick={() => onChange({ ...page, icon })}>
                        <PageIcon icon={icon} />
                      </PopoverClose>
                    ))}
                    {page.icon && (
                      <PopoverClose render={<Button variant="ghost" size="sm" />} onClick={() => onChange({ ...page, icon: undefined })}>
                        Remove
                      </PopoverClose>
                    )}
                  </PopoverContent>
                </Popover>
                <Popover
                  open={coverOpen}
                  onOpenChange={(open) => {
                    setCoverOpen(open)
                    if (!open) setChecking(undefined)
                  }}
                >
                  <PopoverTrigger render={<Button variant="ghost" size="sm" />}>
                    <ImagePlus aria-hidden /> {page.cover ? 'Change cover' : 'Add cover'}
                  </PopoverTrigger>
                  <PopoverContent>
                    <form
                      className="inline-form"
                      onChange={() => {
                        setChecking(undefined)
                        setProblem('')
                      }}
                      onSubmit={(e) => {
                        e.preventDefault()
                        const url = URL.parse(String(new FormData(e.currentTarget).get('cover')))
                        if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
                          setProblem('Use a public HTTP or HTTPS image link.')
                          return
                        }
                        if (url.href.length > 2048) {
                          setProblem('The image link must be at most 2048 characters.')
                          return
                        }
                        setProblem('')
                        setChecking(url.href)
                      }}
                    >
                      <Input
                        key={page.cover ?? ''}
                        name="cover"
                        type="url"
                        aria-label="Link to the cover image"
                        placeholder="https://…"
                        defaultValue={page.cover}
                        required
                      />
                      <Button type="submit" disabled={!!checking}>
                        {checking ? 'Checking…' : 'Save'}
                      </Button>
                      {checking && (
                        <img
                          key={checking}
                          hidden
                          alt=""
                          referrerPolicy="no-referrer"
                          src={checking}
                          onLoad={() => setCover(checking)}
                          onError={() => {
                            setChecking(undefined)
                            setProblem('Could not load this image. Paste a direct image link that opens without signing in.')
                          }}
                        />
                      )}
                      {problem && <p role="alert">{problem}</p>}
                      {page.cover && (
                        <Button type="button" variant="ghost" onClick={() => setCover(undefined)}>
                          Remove
                        </Button>
                      )}
                    </form>
                  </PopoverContent>
                </Popover>
              </>
            )}
            {onComment && (
              <Button variant="ghost" size="sm" onClick={onComment}>
                <MessageSquare aria-hidden /> Add comment
              </Button>
            )}
          </div>
        )}
        {children}
        <Input
          className="title h-auto rounded-none border-0 bg-transparent p-0 text-[length:clamp(32px,5.4cqw,44px)] leading-[1.2] shadow-none focus-visible:ring-0 md:text-[length:clamp(32px,5.4cqw,44px)] dark:bg-transparent"
          aria-label="Title"
          placeholder="Untitled"
          value={page.title}
          readOnly={!onChange}
          onChange={(e) => onChange?.({ ...page, title: e.target.value })}
        />
      </div>
    </header>
  )
}
