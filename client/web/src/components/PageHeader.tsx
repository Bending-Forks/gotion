import { useId, useState } from 'react'
import { ImagePlus, Shapes } from 'lucide-react'
import type { PageMetadata } from '../api/types'
import { isIconName, PageIcon, pageIcons, type IconName } from './PageIcon'

type Props = { page: PageMetadata; onChange?: (page: PageMetadata) => void }

// The cover, icon and title of a page; without onChange, as for a Viewer, they can be read but not changed (US-04)
export function PageHeader({ page, onChange }: Props) {
  const iconPicker = useId()
  const coverForm = useId()
  const [checking, setChecking] = useState<string>()
  const [problem, setProblem] = useState('')
  const [failed, setFailed] = useState<string>()
  const setCover = (cover: string | undefined) => {
    setChecking(undefined)
    setFailed(undefined)
    onChange?.({ ...page, cover })
    document.getElementById(coverForm)?.hidePopover()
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
        {onChange && (
          <div className="page-controls">
            <button type="button" popoverTarget={iconPicker}>
              <Shapes aria-hidden size={16} /> {page.icon ? 'Change icon' : 'Add icon'}
            </button>
            <button type="button" popoverTarget={coverForm}>
              <ImagePlus aria-hidden size={16} /> {page.cover ? 'Change cover' : 'Add cover'}
            </button>
            <div id={iconPicker} popover="auto" className="menu icon-picker" aria-label="Icons">
              {(Object.keys(pageIcons) as IconName[]).map((icon) => (
                <button
                  key={icon}
                  type="button"
                  aria-label={icon}
                  popoverTarget={iconPicker}
                  popoverTargetAction="hide"
                  onClick={() => onChange({ ...page, icon })}
                >
                  <PageIcon icon={icon} />
                </button>
              ))}
              {page.icon && (
                <button type="button" popoverTarget={iconPicker} popoverTargetAction="hide" onClick={() => onChange({ ...page, icon: undefined })}>
                  Remove
                </button>
              )}
            </div>
            <form
              id={coverForm}
              popover="auto"
              className="menu inline-form"
              onBeforeToggle={(e) => {
                if (e.newState === 'closed') setChecking(undefined)
              }}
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
              <input
                key={page.cover ?? ''}
                name="cover"
                type="url"
                aria-label="Link to the cover image"
                placeholder="https://…"
                defaultValue={page.cover}
                required
              />
              <button type="submit" disabled={!!checking}>
                {checking ? 'Checking…' : 'Save'}
              </button>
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
                <button type="button" onClick={() => setCover(undefined)}>
                  Remove
                </button>
              )}
            </form>
          </div>
        )}
        <input
          className="title"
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
