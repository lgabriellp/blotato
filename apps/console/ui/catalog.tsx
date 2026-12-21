import { type ReactNode, useEffect, useRef, useState } from 'react'
import { Icon, Logo } from './art'

export type Example = { name: string; keywords?: string; content: ReactNode; reset?: boolean }
type Groups = Record<string, Example[]>

function slug(name: string) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-')
}

function CopyName({ name }: { name: string }) {
  const [status, setStatus] = useState('Copy name')
  useEffect(() => {
    if (status === 'Copy name') return
    const timer = window.setTimeout(() => setStatus('Copy name'), 2000)
    return () => window.clearTimeout(timer)
  }, [status])

  async function copy() {
    try {
      await navigator.clipboard.writeText(name)
    } catch {
      // Local HTML previews may not have clipboard access.
      const selection = window.getSelection()
      const heading = document.getElementById(`${slug(name)}-name`)
      if (heading) selection?.selectAllChildren(heading)
      if (!heading || !selection || !document.execCommand?.('copy')) {
        setStatus('Copy manually')
        return
      }
      selection?.removeAllRanges()
    }
    setStatus('Copied')
  }
  let icon: 'check' | 'copy' = 'copy'
  if (status === 'Copied') icon = 'check'
  return (
    <button type="button" className="test" aria-label={`Copy name of ${name}`} onClick={copy}>
      <Icon name={icon} size={15} />
      <span aria-live="polite">{status}</span>
    </button>
  )
}

function Sample({ example, group }: { example: Example; group: string }) {
  const [version, setVersion] = useState(0)
  const id = slug(example.name)
  const screen = group === 'Entry points' || group === 'Workflow screens'
  let className = 'example'
  if (screen) className = 'screen-example'
  return (
    <section className="sample" id={id} tabIndex={-1} aria-labelledby={`${id}-name`}>
      <header>
        <div>
          <span className="eyebrow">{group}</span>
          <h2 id={`${id}-name`}>{example.name}</h2>
        </div>
        <div className="actions">
          <CopyName name={example.name} />
          {(screen || example.reset) && (
            <button
              type="button"
              className="test"
              aria-label={`Reset ${example.name}`}
              onClick={() => setVersion((v) => v + 1)}
            >
              <Icon name="reset" size={15} />
              Reset
            </button>
          )}
        </div>
      </header>
      <div key={version} className={className}>
        {example.content}
      </div>
    </section>
  )
}

export function Catalog({ groups }: { groups: Groups }) {
  const [query, setQuery] = useState('')
  const [active, setActive] = useState('')
  const drawer = useRef<HTMLDialogElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const [mobile, setMobile] = useState(() => window.matchMedia('(max-width: 800px)').matches)
  const results = Object.entries(groups)
    .map(([group, examples]) => ({
      group,
      examples: examples.filter(({ name, keywords }) =>
        `${name} ${keywords ?? ''}`.toLowerCase().includes(query.trim().toLowerCase()),
      ),
    }))
    .filter((section) => section.examples.length)

  useEffect(() => {
    const media = window.matchMedia('(max-width: 800px)')
    const resize = () => setMobile(media.matches)
    const sections = Array.from(document.querySelectorAll<HTMLElement>('.sample'))
    function onScroll() {
      const current = sections.findLast((section) => section.getBoundingClientRect().top <= 100)
      setActive(current?.id ?? sections[0].id)
    }
    document.getElementById(location.hash.slice(1))?.scrollIntoView()
    onScroll()
    media.addEventListener('change', resize)
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      media.removeEventListener('change', resize)
      window.removeEventListener('scroll', onScroll)
    }
  }, [])

  const index = (
    <div className="catalog-index">
      <div className="catalog-logo">
        <Logo />
        {mobile && (
          <button
            type="button"
            className="icon"
            aria-label="Close component drawer"
            onClick={() => drawer.current?.close()}
          >
            <Icon name="close" />
          </button>
        )}
      </div>
      <label className="search">
        <Icon name="search" size={17} />
        <input
          type="search"
          ref={search}
          aria-label="Search components"
          placeholder="Search components"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') document.querySelector<HTMLAnchorElement>('.catalog-index a')?.click()
          }}
        />
      </label>
      <nav aria-label="Component index">
        {results.map(({ group, examples }) => (
          <div key={group}>
            <h2 className="eyebrow">{group}</h2>
            {examples.map(({ name }) => (
              <a
                key={name}
                href={`#${slug(name)}`}
                aria-current={(active === slug(name) && 'location') || undefined}
                onClick={() => drawer.current?.close()}
              >
                {name}
              </a>
            ))}
          </div>
        ))}
        {!results.length && (
          <div role="status">
            <p>No matching components.</p>
            <button
              type="button"
              className="text-link"
              onClick={() => {
                setQuery('')
                search.current?.focus()
              }}
            >
              Clear search
            </button>
          </div>
        )}
      </nav>
    </div>
  )

  return (
    <div className="catalog">
      {mobile && (
        <>
          <div className="catalog-bar">
            <button
              type="button"
              className="button"
              aria-haspopup="dialog"
              onClick={() => {
                drawer.current?.showModal()
                search.current?.focus()
              }}
            >
              <Icon name="list" />
              Browse components
            </button>
          </div>
          <dialog className="catalog-drawer" aria-label="Browse components" ref={drawer}>
            {index}
          </dialog>
        </>
      )}
      {!mobile && <aside className="catalog-drawer">{index}</aside>}
      <main className="catalog-body">
        <header className="catalog-title">
          <h1>Design system</h1>
          <p>Explore the components and try each screen with its own sample data.</p>
        </header>
        {Object.entries(groups).map(([group, examples]) =>
          examples.map((example) => <Sample key={example.name} group={group} example={example} />),
        )}
      </main>
    </div>
  )
}
