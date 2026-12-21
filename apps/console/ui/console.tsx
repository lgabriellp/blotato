'use client'

import {
  type Automation,
  type Change,
  type ConsoleData,
  type Tenant,
  validate,
  workflowIssue,
} from '@bloatato/contracts'
import { useRef, useState } from 'react'
import { Icon, Logo, steps, triggerSummary, WorkflowPreview } from './art'
import { Editor } from './editor'
import { Avatar, ConflictNotice, Modal, ProfileForm, Toggle } from './forms'

type Page = 'Automations' | 'Editor' | 'Profiles'
type Dialog =
  | { type: 'tenant'; item?: Tenant }
  | { type: 'remove'; item: Tenant | Automation }
  | { type: 'enable' | 'disable'; item: Automation }
type Save = (state: ConsoleData, change: Change) => Promise<ConsoleData & { tenant_id: string; automationId?: string }>

const persist: Save = async (_, change) => {
  const response = await fetch('/api/console', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(change),
  })
  if (!response.ok)
    throw new Error((await response.json().catch(() => null))?.error ?? 'Save failed. Please try again.')
  return response.json()
}

type Preview = { save: Save; page?: Page; item?: Automation; edit?: boolean }

export function Console({ initial, preview }: { initial: ConsoleData; preview?: Preview }) {
  const shell = useRef<HTMLDivElement>(null)
  const Content = preview ? 'div' : 'main'
  const [data, setData] = useState(initial)
  const [active, setActive] = useState(initial.tenants[0]?.tenant_id)
  const tenant = data.tenants.find((t) => t.tenant_id === active) ?? data.tenants[0]
  const [page, setPage] = useState<Page>(preview?.page ?? (tenant ? 'Automations' : 'Profiles'))
  const [{ item: selection, edit }, setSelection] = useState<{ item?: Automation; edit: boolean }>({
    item: preview?.item,
    edit: !!preview?.edit,
  })
  const [dialog, setDialog] = useState<Dialog>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [version, setVersion] = useState(0)
  const automations = data.automations.filter((a) => a.tenant_id === tenant?.tenant_id)

  function go(to: Page, item?: Automation, edit = false) {
    setError('')
    setSelection({ item, edit })
    setPage(to)
    setVersion((v) => v + 1)
    if (preview) return shell.current?.scrollIntoView({ block: 'start' })
    window.scrollTo(0, 0)
  }

  function switchProfile(id: string) {
    setActive(id)
    go('Automations')
  }

  function open(value?: Dialog) {
    setError('')
    setDialog(value)
  }

  async function save(change: Change) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const result = await (preview?.save ?? persist)(data, validate(change))
      setData(result)
      open()
      if (change.type === 'tenant' && !change.tenant_id) switchProfile(result.tenant_id)
      if (change.type === 'approve') go('Automations')
      if (change.type === 'automation') {
        setActive(result.tenant_id)
        const item = result.automations.find((a) => a.tenant_id === result.tenant_id && a.id === result.automationId)
        go(item ? 'Editor' : 'Automations', item)
      }
      if (change.type === 'removeTenant') {
        if (active === change.tenant_id) setActive(result.tenants[0]?.tenant_id)
        go('Profiles')
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to save.')
    } finally {
      setBusy(false)
    }
  }

  const newProfile = () => open({ type: 'tenant' })
  const back = () => go('Automations')
  const alert = error && (
    <div className="error" role="alert">
      {error}
    </div>
  )
  const removed = dialog?.type === 'remove' ? dialog.item : null
  const review = dialog?.type === 'enable' ? dialog.item : null
  const disabling = dialog?.type === 'disable' ? dialog.item : null
  const toggle = (a: Automation, enabled: boolean) =>
    save({ type: 'toggle', id: a.id, tenant_id: a.tenant_id, revision: a.revision, enabled })

  return (
    <>
      <div className="shell" ref={shell}>
        {!preview?.page && (
          <aside className="sidebar">
            <Logo />
            {tenant ? (
              <div className="profile-select">
                <Avatar tenant={tenant} />
                <div>
                  <b>{tenant.name}</b>
                  <span>
                    @{tenant.handle}
                    {tenant.test && ' · Test'}
                  </span>
                </div>
                <Icon name="switch" size={16} />
                <select
                  aria-label="Switch profile"
                  value={tenant.tenant_id}
                  onChange={(e) => (e.target.value === 'new' ? newProfile() : switchProfile(e.target.value))}
                >
                  {data.tenants.map((t) => (
                    <option key={t.tenant_id} value={t.tenant_id}>
                      {t.name} · @{t.handle}
                      {t.test && ' · Test'}
                    </option>
                  ))}
                  <option value="new">+ Create profile</option>
                </select>
              </div>
            ) : null}
            <nav aria-label="Workspace">
              <span className="eyebrow">Workspace</span>
              <button
                type="button"
                disabled={!tenant}
                aria-current={page === 'Automations' || page === 'Editor' ? 'page' : undefined}
                onClick={back}
              >
                <Icon name="flow" />
                Automations
              </button>
              <button
                type="button"
                aria-current={page === 'Profiles' ? 'page' : undefined}
                onClick={() => go('Profiles')}
              >
                <Icon name="profiles" />
                Profiles
              </button>
            </nav>
            <div className="sandbox">
              <Icon name="flask" />
              <div>
                <b>Sandbox mode</b>
                <small>Instagram activity is simulated.</small>
              </div>
            </div>
          </aside>
        )}
        <Content key={version} className="console-body">
          {page === 'Editor' && (
            <button type="button" className="back" onClick={back}>
              <Icon name="back" size={16} />
              Automations
            </button>
          )}
          {!dialog && alert}
          {page === 'Profiles' ? (
            <>
              <header className="page-heading">
                <div>
                  <h1>Profiles</h1>
                  <p>Manage Instagram profiles and their automations.</p>
                </div>
                {tenant && (
                  <button type="button" className="button primary" onClick={newProfile}>
                    <Icon name="plus" />
                    New profile
                  </button>
                )}
              </header>
              {data.tenants.length ? (
                <div className="profiles">
                  {data.tenants.map((t) => (
                    <section className="profile-row" key={t.tenant_id}>
                      <Avatar tenant={t} />
                      <div>
                        <h3>{t.name}</h3>
                        <span className="muted">
                          @{t.handle}
                          {t.test && ' · Test · No Meta calls'}
                        </span>
                      </div>
                      <button type="button" className="button" onClick={() => switchProfile(t.tenant_id)}>
                        Open
                        <Icon name="right" size={16} />
                      </button>
                      <button
                        type="button"
                        className="icon"
                        aria-label={`Edit ${t.name}`}
                        onClick={() => open({ type: 'tenant', item: t })}
                      >
                        <Icon name="edit" />
                      </button>
                      <button
                        type="button"
                        className="icon"
                        disabled={t.test || data.automations.some((a) => a.tenant_id === t.tenant_id)}
                        title={
                          t.test
                            ? 'Test profiles cannot be deleted.'
                            : data.automations.some((a) => a.tenant_id === t.tenant_id)
                              ? 'Profiles with automations cannot be deleted.'
                              : 'Delete profile'
                        }
                        aria-label={`Delete ${t.name}`}
                        onClick={() => open({ type: 'remove', item: t })}
                      >
                        <Icon name="trash" />
                      </button>
                    </section>
                  ))}
                </div>
              ) : (
                <Empty
                  title="Create your first profile"
                  text="Use a mock Instagram username to start building your first automation."
                  action="Create profile"
                  click={newProfile}
                />
              )}
            </>
          ) : page === 'Editor' ? (
            <Editor
              tenant={tenant}
              items={automations}
              automation={selection}
              startEditing={edit}
              busy={busy}
              cancel={back}
              save={(config) =>
                save({
                  type: 'automation',
                  tenant_id: tenant.tenant_id,
                  id: selection?.id,
                  revision: selection?.revision,
                  draft_config: config,
                })
              }
              approve={(a, runs) =>
                save({ type: 'approve', tenant_id: a.tenant_id, id: a.id, revision: a.revision, runs })
              }
            />
          ) : (
            <>
              <header className="page-heading">
                <div>
                  <h1>{page}</h1>
                  <p>
                    Manage Instagram automations for <b>@{tenant.handle}</b>.
                    {tenant.test && ' This test profile simulates deliveries without contacting Meta.'}
                  </p>
                </div>
                {automations.length > 0 && (
                  <button type="button" className="button primary" onClick={() => go('Editor')}>
                    <Icon name="plus" />
                    New automation
                  </button>
                )}
              </header>
              {automations.length ? (
                <Library
                  items={automations}
                  go={go}
                  busy={busy}
                  toggle={(a, enabled) => open({ type: enabled ? 'enable' : 'disable', item: a })}
                  remove={(item) => open({ type: 'remove', item })}
                />
              ) : (
                <Empty
                  title="No automations yet"
                  text="Choose a trigger, add actions, then save to simulate the conversation."
                  action="New automation"
                  click={() => go('Editor')}
                />
              )}
            </>
          )}
        </Content>
      </div>
      {dialog && (
        <Modal
          title={
            review
              ? 'Enable automation?'
              : disabling
                ? 'Disable automation?'
                : removed
                  ? 'draft_config' in removed
                    ? 'Archive automation?'
                    : 'Delete profile?'
                  : dialog.item
                    ? 'Edit profile'
                    : 'New profile'
          }
          close={() => open()}
        >
          {alert}
          {review && (
            <div className="stack">
              <p>
                <strong>
                  {review.draft_config.name} · v{review.revision}
                </strong>
              </p>
              <p>
                {review.active_config
                  ? 'Enable this version to replace the currently enabled workflow.'
                  : 'Ready to enable this automation?'}
              </p>
              {review.draft_config.steps[0]?.kind === 'trigger' && (
                <ConflictNotice
                  items={automations}
                  tenant={tenant}
                  id={review.id}
                  trigger={review.draft_config.steps[0]}
                />
              )}
              <footer>
                <button type="button" className="button" onClick={() => open()}>
                  Later
                </button>
                <button type="button" className="button primary" disabled={busy} onClick={() => toggle(review, true)}>
                  Enable v{review.revision}
                </button>
              </footer>
            </div>
          )}
          {dialog.type === 'tenant' && (
            <ProfileForm
              tenant={dialog.item}
              busy={busy}
              close={() => open()}
              save={(name, handle) => save({ type: 'tenant', name, handle, tenant_id: dialog.item?.tenant_id })}
            />
          )}
          {disabling && (
            <div className="stack">
              <p>
                Disabling <strong>{disabling.draft_config.name}</strong> stops all running conversations. Enabling it
                again only starts new ones.
              </p>
              <footer>
                <button type="button" className="button" onClick={() => open()}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="button danger"
                  disabled={busy}
                  onClick={() => toggle(disabling, false)}
                >
                  Disable
                </button>
              </footer>
            </div>
          )}
          {removed && (
            <div className="stack">
              {'draft_config' in removed ? (
                <p>
                  Archiving <strong>{removed.draft_config.name}</strong> stops all running conversations. The automation
                  stays in Archived as a read-only record.
                </p>
              ) : (
                <p>
                  This permanently deletes the profile <strong>{removed.name}</strong>.
                </p>
              )}
              <footer>
                <button type="button" className="button" onClick={() => open()}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="button danger"
                  disabled={busy}
                  onClick={() =>
                    save(
                      'draft_config' in removed
                        ? {
                            type: 'archiveAutomation',
                            id: removed.id,
                            tenant_id: removed.tenant_id,
                            revision: removed.revision,
                          }
                        : { type: 'removeTenant', tenant_id: removed.tenant_id },
                    )
                  }
                >
                  {'draft_config' in removed ? 'Archive' : 'Delete'}
                </button>
              </footer>
            </div>
          )}
        </Modal>
      )}
    </>
  )
}

function Empty({ title, text, action, click }: { title: string; text: string; action: string; click: () => void }) {
  return (
    <section className="empty">
      <WorkflowPreview index={0} />
      <h2>{title}</h2>
      <p>{text}</p>
      <button type="button" className="button primary" onClick={click}>
        <Icon name="plus" />
        {action}
      </button>
    </section>
  )
}

function Library({
  items,
  go,
  busy,
  toggle,
  remove,
}: {
  items: Automation[]
  go: (page: Page, item: Automation, edit?: boolean) => void
  busy: boolean
  toggle: (item: Automation, enabled: boolean) => void
  remove: (item: Automation) => void
}) {
  const [filter, setFilter] = useState('All')
  const [query, setQuery] = useState('')
  const matches = (a: Automation, key: string) =>
    key === 'Archived' ? a.archived_at : !a.archived_at && (key === 'All' || !!a.enabled_at === (key === 'Enabled'))
  const visible = items.filter(
    (a) =>
      matches(a, filter) &&
      [
        a.draft_config.name,
        a.draft_config.steps[0]?.kind === 'trigger' ? (a.draft_config.steps[0].keyword ?? '') : '',
      ].some((v) => v.toLowerCase().includes(query.trim().toLowerCase())),
  )
  return (
    <>
      <div className="tools">
        <div className="filters">
          {['All', 'Enabled', 'Disabled', 'Archived'].map((f) => (
            <button type="button" key={f} onClick={() => setFilter(f)} aria-pressed={filter === f}>
              {f}
              <span>{items.filter((a) => matches(a, f)).length}</span>
            </button>
          ))}
        </div>
        <label className="search">
          <Icon name="search" size={17} />
          <input
            type="search"
            aria-label="Search automations"
            placeholder="Search automations"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
      </div>
      {visible.length === 0 && (
        <div className="empty">
          <h2>No matches</h2>
          <button
            type="button"
            className="button"
            onClick={() => {
              setQuery('')
              setFilter('All')
            }}
          >
            Clear filters
          </button>
        </div>
      )}
      <div className="cards">
        {visible.map((a) => {
          if (a.archived_at)
            return (
              <article key={a.id}>
                <WorkflowPreview index={a.draft_config.cover} sequence={a.draft_config.steps} />
                <div className="card-body">
                  <strong>{a.draft_config.name}</strong>
                  <div className="revision">v{a.revision} · Archived</div>
                  <details>
                    <summary>View steps</summary>
                    {(a.draft_config.repair ?? [a.draft_config.steps]).map((path, i) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: This is a read-only sequence of steps that may repeat.
                      <ol key={i}>
                        {path.map((step, j) => (
                          // biome-ignore lint/suspicious/noArrayIndexKey: This is a read-only sequence of steps that may repeat.
                          <li key={j}>
                            {step.kind === 'trigger' ? triggerSummary(step) : `${steps[step.type][0]} “${step.text}”`}
                          </li>
                        ))}
                      </ol>
                    ))}
                  </details>
                </div>
              </article>
            )
          const invalid = workflowIssue(a.draft_config.steps)
          return (
            <article key={a.id}>
              <button
                type="button"
                className="workflow-button"
                aria-label={`Open ${a.draft_config.name}`}
                onClick={() => go('Editor', a)}
              >
                <WorkflowPreview index={a.draft_config.cover} sequence={a.draft_config.steps} />
              </button>
              <div className="card-body">
                <div className="card-heading">
                  <button type="button" onClick={() => go('Editor', a)}>
                    {a.draft_config.name}
                  </button>
                  <button
                    type="button"
                    className="icon"
                    title="Edit automation"
                    aria-label={`Edit ${a.draft_config.name}`}
                    onClick={() => go('Editor', a, true)}
                  >
                    <Icon name="edit" size={16} />
                  </button>
                </div>
                <div className="revision">
                  <span>
                    v{a.revision} · {a.approved_at ? 'Approved' : 'Saved'}
                  </span>
                  {a.active_config && a.active_revision !== a.revision && (
                    <span
                      title={
                        a.active_config.steps[0]?.kind === 'trigger' ? a.active_config.steps[0].keyword : undefined
                      }
                    >
                      Previous version enabled
                    </span>
                  )}
                </div>
                <footer>
                  {invalid ? (
                    <button type="button" className="test" title={invalid} onClick={() => go('Editor', a)}>
                      Fix workflow
                    </button>
                  ) : (
                    !a.approved_at && (
                      <button type="button" className="test" onClick={() => go('Editor', a)}>
                        Review
                      </button>
                    )
                  )}
                  {((a.approved_at && !invalid) || a.enabled_at) && (
                    <Toggle
                      name={a.draft_config.name}
                      enabled={!!a.enabled_at}
                      busy={busy}
                      change={() => toggle(a, !a.enabled_at)}
                    />
                  )}
                  {a.active_config && a.active_revision !== a.revision && a.approved_at && !invalid && (
                    <button type="button" className="test" onClick={() => toggle(a, true)}>
                      Enable edits
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon"
                    title="Archive automation"
                    aria-label={`Archive ${a.draft_config.name}`}
                    disabled={busy}
                    onClick={() => remove(a)}
                  >
                    <Icon name="archive" size={15} />
                  </button>
                </footer>
              </div>
            </article>
          )
        })}
      </div>
    </>
  )
}
