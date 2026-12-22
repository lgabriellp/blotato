import type { Automation, Step, Tenant } from '@bloatato/contracts'
import { conflicts } from '@bloatato/domain/review'
import { type ReactNode, useEffect, useId, useRef } from 'react'
import { Icon } from './art'

export function Modal({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return (
    <dialog ref={ref} aria-labelledby={titleId} onCancel={close}>
      <header>
        <h2 id={titleId}>{title}</h2>
        <button type="button" aria-label="Close" onClick={close}>
          <Icon name="close" />
        </button>
      </header>
      {children}
    </dialog>
  )
}

export function Avatar({ tenant }: { tenant: Tenant }) {
  return (
    <span className="avatar" data-tone={tenant.handle.charCodeAt(0) % 3} aria-hidden="true">
      {tenant.name
        .split(/\s+/)
        .slice(0, 2)
        .map((w) => w[0])
        .join('')
        .toUpperCase()}
    </span>
  )
}

export function activationLabel(enabled: boolean) {
  if (enabled) return 'Enabled'
  return 'Disabled'
}

export function Toggle({
  visible = true,
  enabled,
  name,
  change,
  busy,
}: {
  visible?: boolean
  enabled: boolean
  name: string
  change: () => void
  busy?: boolean
}) {
  if (!visible) return null

  return (
    <button
      type="button"
      className="toggle"
      role="switch"
      aria-label={name}
      aria-checked={enabled}
      disabled={busy}
      onClick={change}
    >
      <span />
      {activationLabel(enabled)}
    </button>
  )
}

function profileSubmitLabel(tenant?: Tenant) {
  if (tenant) return 'Save changes'
  return 'Create profile'
}

export function ProfileForm({
  tenant,
  save,
  close,
  busy,
}: {
  tenant?: Tenant
  save: (name: string, handle: string) => void
  close: () => void
  busy: boolean
}) {
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault()
        const data = new FormData(e.currentTarget)
        save(String(data.get('name')), String(data.get('handle')))
      }}
    >
      <label>
        Profile name
        <input
          required
          // biome-ignore lint/a11y/noAutofocus: Focus the first field when opening the profile dialog.
          autoFocus
          name="name"
          maxLength={60}
          defaultValue={tenant?.name}
          placeholder="Enter a profile name"
        />
      </label>
      <label>
        Instagram username
        <input
          required
          name="handle"
          maxLength={31}
          defaultValue={tenant?.handle}
          placeholder="Enter your Instagram username"
        />
      </label>
      <footer>
        <button type="button" className="button" onClick={close}>
          Cancel
        </button>
        <button type="submit" className="button primary" disabled={busy}>
          {profileSubmitLabel(tenant)}
        </button>
      </footer>
    </form>
  )
}

export function ConflictNotice({
  items,
  tenant,
  id,
  trigger,
  input,
}: {
  items: Automation[]
  tenant: Tenant
  id?: string
  trigger?: Step
  input?: string
}) {
  if (trigger?.kind !== 'trigger') return null

  const matches = conflicts(items, tenant.tenant_id, id, trigger, input)
  if (!matches.length) return null
  return (
    <div className="warning" role="status">
      <strong>Possible trigger conflict</strong>
      <ul>
        {matches.map(({ name, keyword, enabled }, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: These read-only warnings can have identical names and keywords.
          <li key={i}>
            {name} · “{keyword}” · {activationLabel(enabled)}
          </li>
        ))}
      </ul>
      Each person can have one active conversation per profile. If none is active, the matching automation you enabled
      first starts the conversation.
    </div>
  )
}

export function FieldError({ invalid, children, role }: { invalid: boolean; children: string; role?: 'alert' }) {
  if (!invalid) return null
  return (
    <small className="field-error" role={role}>
      {children}
    </small>
  )
}

export function previousConfig(item?: Automation) {
  if (!item || item.active_revision === item.revision) return
  return item.active_config ?? undefined
}

export function PreviousVersion({
  config,
  title,
  children,
}: {
  config?: Automation['active_config']
  title?: string
  children: string
}) {
  if (!config) return null
  return <span title={title}>{children}</span>
}
