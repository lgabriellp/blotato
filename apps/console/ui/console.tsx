'use client'

import {
  type Automation,
  type Change,
  type ConsoleData,
  type ConversationEntry,
  type Tenant,
  type TestConversation,
  validate,
  workflowIssue,
} from '@blotato/contracts'
import { useRef, useState } from 'react'
import { Icon, Logo, stepSummary, WorkflowPreview } from './art'
import { Conversations } from './conversations'
import { Editor } from './editor'
import { Avatar, ConflictNotice, Modal, PreviousVersion, ProfileForm, previousConfig, Toggle } from './forms'

type Page = 'Automations' | 'Editor' | 'Profiles' | 'Conversations'
type Navigate = (page: Page, item?: Automation, edit?: boolean) => void
type OpenDialog = (dialog?: Dialog) => void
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

export function saveError(error: unknown) {
  if (error instanceof Error) return error.message
  return 'Unable to save.'
}

function enablePrompt(item: Automation) {
  if (item.active_config)
    return 'New conversations will use this version. Active conversations will continue with their original version.'
  return 'A matching comment or DM will start a conversation. Each person can have one active conversation at a time on this profile.'
}

function removalLabel(item: Automation | Tenant) {
  if ('draft_config' in item) return 'Archive'
  return 'Delete'
}

function revisionLabel(item: Automation) {
  if (item.approved_at) return 'Approved'
  return 'Saved'
}

function dialogTitle(dialog: Dialog) {
  if (dialog.type === 'enable') return 'Enable automation?'
  if (dialog.type === 'disable') return 'Disable automation?'
  if (dialog.type === 'remove') {
    if ('draft_config' in dialog.item) return 'Archive automation?'
    return 'Delete profile?'
  }
  if (dialog.item) return 'Edit profile'
  return 'New profile'
}

function firstKeyword(config: Automation['draft_config']) {
  const [first] = config.steps
  if (first?.kind === 'trigger') return first.keyword
}

function contentTag(preview?: Preview) {
  if (preview) return 'div'
  return 'main'
}

function currentPage(active: boolean) {
  if (active) return 'page' as const
}

function deletionIssue(tenant: Tenant, automations: Automation[]) {
  if (tenant.test) return 'Test profiles cannot be deleted.'
  if (automations.some((a) => a.tenant_id === tenant.tenant_id)) return 'Profiles with automations cannot be deleted.'
}

export function Console({ initial, preview }: { initial?: ConsoleData; preview?: Preview }) {
  if (!initial) return null
  return <Workspace initial={initial} preview={preview} />
}

function Workspace({ initial, preview }: { initial: ConsoleData; preview?: Preview }) {
  const shell = useRef<HTMLDivElement>(null)
  const Content = contentTag(preview)
  const [data, setData] = useState(initial)
  const [examples, setExamples] = useState<ConversationEntry[]>([])
  function recordExample(test: TestConversation) {
    setExamples((previous) => [{ ...test, test: true }, ...previous.filter((t) => t.session_id !== test.session_id)])
  }
  const [active, setActive] = useState(initial.tenants[0]?.tenant_id)
  const tenant = data.tenants.find((t) => t.tenant_id === active) ?? data.tenants[0]
  const [page, setPage] = useState<Page>(function initialPage() {
    if (preview?.page) return preview.page
    if (tenant) return 'Automations'
    return 'Profiles'
  })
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
    setExamples([])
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
        if (item) return go('Editor', item)
        go('Automations')
      }
      if (change.type === 'removeTenant') {
        if (active === change.tenant_id) setActive(result.tenants[0]?.tenant_id)
        go('Profiles')
      }
    } catch (e) {
      setError(saveError(e))
    } finally {
      setBusy(false)
    }
  }

  const newProfile = () => open({ type: 'tenant' })
  const back = () => go('Automations')

  return (
    <>
      <div className="shell" ref={shell}>
        <Sidebar
          hidden={!!preview?.page}
          tenant={tenant}
          tenants={data.tenants}
          page={page}
          go={go}
          switchProfile={switchProfile}
          newProfile={newProfile}
        />
        <Content key={version} className="console-body">
          <BackToAutomations page={page} back={back} />
          <SaveAlert error={error} hidden={!!dialog} />
          <ProfilesPage page={page} data={data} switchProfile={switchProfile} open={open} newProfile={newProfile} />
          <Conversations visible={page === 'Conversations'} tenant={tenant} examples={preview && examples} />
          <Editor
            example={preview && recordExample}
            visible={page === 'Editor'}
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
          <AutomationsPage page={page} tenant={tenant} automations={automations} busy={busy} go={go} open={open} />
        </Content>
      </div>
      <ConsoleDialog
        dialog={dialog}
        tenant={tenant}
        automations={automations}
        busy={busy}
        close={() => open()}
        save={save}
        error={error}
      />
    </>
  )
}

function Empty({
  count,
  title,
  text,
  action,
  click,
}: {
  count: number
  title: string
  text: string
  action: string
  click: () => void
}) {
  if (count > 0) return null

  return (
    <section className="empty">
      <WorkflowPreview index={0} />
      <h2>{title}</h2>
      <p>{text}</p>
      <CreateButton label={action} onClick={click} />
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
  go: Navigate
  busy: boolean
  toggle: (item: Automation, enabled: boolean) => void
  remove: (item: Automation) => void
}) {
  const [filter, setFilter] = useState('All')
  const [query, setQuery] = useState('')
  if (!items.length) return null
  const matches = (a: Automation, key: string) => {
    if (key === 'Archived') return a.archived_at
    return !a.archived_at && (key === 'All' || !!a.enabled_at === (key === 'Enabled'))
  }
  const visible = items.filter(
    (a) =>
      matches(a, filter) &&
      [a.draft_config.name, firstKeyword(a.draft_config) ?? ''].some((v) =>
        v.toLowerCase().includes(query.trim().toLowerCase()),
      ),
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
      <NoMatches
        count={visible.length}
        clear={() => {
          setQuery('')
          setFilter('All')
        }}
      />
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
                          <li key={j}>{stepSummary(step)}</li>
                        ))}
                      </ol>
                    ))}
                  </details>
                </div>
              </article>
            )
          const invalid = workflowIssue(a.draft_config.steps)
          const canEnable = !!a.approved_at && !invalid
          const previous = previousConfig(a)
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
                    v{a.revision} · {revisionLabel(a)}
                  </span>
                  <PreviousVersion config={previous} title={previous && firstKeyword(previous)}>
                    Previous version enabled
                  </PreviousVersion>
                </div>
                <footer>
                  <button type="button" className="test" title={invalid} onClick={() => go('Editor', a)}>
                    {reviewLabel(a, invalid)}
                  </button>
                  <Toggle
                    visible={!!a.enabled_at || canEnable}
                    name={a.draft_config.name}
                    enabled={!!a.enabled_at}
                    busy={busy}
                    change={() => toggle(a, !a.enabled_at)}
                  />
                  <EnableEdits previous={previous} canEnable={canEnable} enable={() => toggle(a, true)} />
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

function reviewLabel(item: Automation, issue?: string) {
  if (issue) return 'Fix workflow'
  if (item.approved_at) return 'Preview'
  return 'Test automation'
}

function EnableEdits({
  previous,
  canEnable,
  enable,
}: {
  previous?: Automation['active_config']
  canEnable: boolean
  enable: () => void
}) {
  if (!previous || !canEnable) return null
  return (
    <button type="button" className="test" onClick={enable}>
      Enable edits
    </button>
  )
}

function ProfileSelect({
  tenant,
  tenants,
  switchProfile,
  newProfile,
}: {
  tenant?: Tenant
  tenants: Tenant[]
  switchProfile: (id: string) => void
  newProfile: () => void
}) {
  if (!tenant) return null

  return (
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
        onChange={(e) => {
          if (e.target.value === 'new') return newProfile()
          return switchProfile(e.target.value)
        }}
      >
        {tenants.map((t) => (
          <option key={t.tenant_id} value={t.tenant_id}>
            {t.name} · @{t.handle}
            {t.test && ' · Test'}
          </option>
        ))}
        <option value="new">+ Create profile</option>
      </select>
    </div>
  )
}

function Sidebar({
  hidden,
  tenant,
  tenants,
  page,
  go,
  switchProfile,
  newProfile,
}: {
  hidden: boolean
  tenant?: Tenant
  tenants: Tenant[]
  page: Page
  go: Navigate
  switchProfile: (id: string) => void
  newProfile: () => void
}) {
  if (hidden) return null

  return (
    <aside className="sidebar">
      <Logo />
      <ProfileSelect tenant={tenant} tenants={tenants} switchProfile={switchProfile} newProfile={newProfile} />
      <nav aria-label="Workspace">
        <span className="eyebrow">Workspace</span>
        <button
          type="button"
          disabled={!tenant}
          aria-current={currentPage(page === 'Automations' || page === 'Editor')}
          onClick={() => go('Automations')}
        >
          <Icon name="flow" />
          Automations
        </button>
        <button
          type="button"
          disabled={!tenant}
          aria-current={currentPage(page === 'Conversations')}
          onClick={() => go('Conversations')}
        >
          <Icon name="list" />
          Conversations
        </button>
        <button type="button" aria-current={currentPage(page === 'Profiles')} onClick={() => go('Profiles')}>
          <Icon name="profiles" />
          Profiles
        </button>
        <a href="/presentation.html">
          <Icon name="play" />
          Presentation
        </a>
        <a href="/design-system.html">
          <Icon name="grid" />
          Design system
        </a>
      </nav>
      <div className="sandbox">
        <Icon name="flask" />
        <div>
          <b>Instagram sandbox</b>
          <small>Test messages stay here. Nothing is sent to Instagram.</small>
        </div>
      </div>
    </aside>
  )
}

function BackToAutomations({ page, back }: { page: Page; back: () => void }) {
  if (page !== 'Editor') return null

  return (
    <button type="button" className="back" onClick={back}>
      <Icon name="back" size={16} />
      Automations
    </button>
  )
}

function CreateButton({ visible = true, label, onClick }: { visible?: boolean; label: string; onClick: () => void }) {
  if (!visible) return null

  return (
    <button type="button" className="button primary" onClick={onClick}>
      <Icon name="plus" />
      {label}
    </button>
  )
}

function ProfileList({
  data,
  switchProfile,
  open,
}: {
  data: ConsoleData
  switchProfile: (id: string) => void
  open: OpenDialog
}) {
  if (!data.tenants.length) return null

  return (
    <div className="profiles">
      {data.tenants.map((t) => {
        const reason = deletionIssue(t, data.automations)
        return (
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
              disabled={!!reason}
              title={reason ?? 'Delete profile'}
              aria-label={`Delete ${t.name}`}
              onClick={() => open({ type: 'remove', item: t })}
            >
              <Icon name="trash" />
            </button>
          </section>
        )
      })}
    </div>
  )
}

function ProfilesPage({
  page,
  data,
  switchProfile,
  open,
  newProfile,
}: {
  page: Page
  data: ConsoleData
  switchProfile: (id: string) => void
  open: OpenDialog
  newProfile: () => void
}) {
  if (page !== 'Profiles') return null

  return (
    <>
      <header className="page-heading">
        <div>
          <h1>Profiles</h1>
          <p>Manage Instagram profiles and their automations.</p>
        </div>
        <CreateButton visible={data.tenants.length > 0} label="New profile" onClick={newProfile} />
      </header>
      <ProfileList data={data} switchProfile={switchProfile} open={open} />
      <Empty
        count={data.tenants.length}
        title="Create your first profile"
        text="Try the walkthrough with @mia as the profile. In the sandbox, choose Change to play as @leo."
        action="Create profile"
        click={newProfile}
      />
    </>
  )
}

function AutomationsPage({
  page,
  tenant,
  automations,
  busy,
  go,
  open,
}: {
  page: Page
  tenant: Tenant
  automations: Automation[]
  busy: boolean
  go: Navigate
  open: OpenDialog
}) {
  if (page !== 'Automations') return null

  return (
    <>
      <header className="page-heading">
        <div>
          <h1>Automations</h1>
          <p>
            A conversation starts when a comment or DM matches an automation for <b>@{tenant.handle}</b>. Follow-up
            replies stay in that conversation.
            {tenant.test && ' This test profile simulates deliveries without contacting Meta.'}
          </p>
        </div>
        <CreateButton visible={automations.length > 0} label="New automation" onClick={() => go('Editor')} />
      </header>
      <Library
        items={automations}
        go={go}
        busy={busy}
        toggle={(item, enabled) => {
          if (enabled) return open({ type: 'enable', item })
          open({ type: 'disable', item })
        }}
        remove={(item) => open({ type: 'remove', item })}
      />
      <Empty
        count={automations.length}
        title="No automations yet"
        text="Choose what starts a conversation, add replies, then save to test it."
        action="New automation"
        click={() => go('Editor')}
      />
    </>
  )
}

function NoMatches({ count, clear }: { count: number; clear: () => void }) {
  if (count > 0) return null

  return (
    <div className="empty">
      <h2>No matches</h2>
      <button type="button" className="button" onClick={clear}>
        Clear filters
      </button>
    </div>
  )
}

type PromptProps = {
  dialog: Dialog
  busy: boolean
  close: () => void
  save: (change: Change) => void
}

function toggleChange(item: Automation, enabled: boolean): Change {
  return { type: 'toggle', id: item.id, tenant_id: item.tenant_id, revision: item.revision, enabled }
}

function EnablePrompt({
  dialog,
  automations,
  tenant,
  busy,
  close,
  save,
}: PromptProps & { automations: Automation[]; tenant: Tenant }) {
  if (dialog.type !== 'enable') return null
  const review = dialog.item
  return (
    <div className="stack">
      <p>
        <strong>
          {review.draft_config.name} · v{review.revision}
        </strong>
      </p>
      <p>{enablePrompt(review)}</p>
      <ConflictNotice items={automations} tenant={tenant} id={review.id} trigger={review.draft_config.steps[0]} />
      <footer>
        <button type="button" className="button" onClick={close}>
          Later
        </button>
        <button
          type="button"
          className="button primary"
          disabled={busy}
          onClick={() => save(toggleChange(review, true))}
        >
          Enable v{review.revision}
        </button>
      </footer>
    </div>
  )
}

function DisablePrompt({ dialog, busy, close, save }: PromptProps) {
  if (dialog.type !== 'disable') return null
  const disabling = dialog.item
  return (
    <div className="stack">
      <p>
        Disabling <strong>{disabling.draft_config.name}</strong> ends its active conversations. Enabling it again won’t
        reopen them.
      </p>
      <footer>
        <button type="button" className="button" onClick={close}>
          Cancel
        </button>
        <button
          type="button"
          className="button danger"
          disabled={busy}
          onClick={() => save(toggleChange(disabling, false))}
        >
          Disable
        </button>
      </footer>
    </div>
  )
}

function RemovalWarning({ item }: { item: Automation | Tenant }) {
  if ('draft_config' in item)
    return (
      <p>
        Archiving <strong>{item.draft_config.name}</strong> ends its active conversations. The automation stays in
        Archived as a read-only record.
      </p>
    )
  return (
    <p>
      This permanently deletes the profile <strong>{item.name}</strong>.
    </p>
  )
}

function RemovePrompt({ dialog, busy, close, save }: PromptProps) {
  if (dialog.type !== 'remove') return null
  const removed = dialog.item
  return (
    <div className="stack">
      <RemovalWarning item={removed} />
      <footer>
        <button type="button" className="button" onClick={close}>
          Cancel
        </button>
        <button
          type="button"
          className="button danger"
          disabled={busy}
          onClick={() => {
            const { tenant_id } = removed
            if ('draft_config' in removed)
              return save({ type: 'archiveAutomation', id: removed.id, tenant_id, revision: removed.revision })
            return save({ type: 'removeTenant', tenant_id })
          }}
        >
          {removalLabel(removed)}
        </button>
      </footer>
    </div>
  )
}

export function SaveAlert({ error, hidden }: { error: string; hidden?: boolean }) {
  if (hidden || !error) return null
  return (
    <div className="error" role="alert">
      {error}
    </div>
  )
}

function ProfilePrompt({ dialog, busy, close, save }: PromptProps) {
  if (dialog.type !== 'tenant') return null
  return (
    <ProfileForm
      tenant={dialog.item}
      busy={busy}
      close={close}
      save={(name, handle) => save({ type: 'tenant', name, handle, tenant_id: dialog.item?.tenant_id })}
    />
  )
}

function ConsoleDialog({
  dialog,
  tenant,
  automations,
  error,
  ...actions
}: Omit<PromptProps, 'dialog'> & {
  dialog?: Dialog
  tenant: Tenant
  automations: Automation[]
  error: string
}) {
  if (!dialog) return null
  const prompt = { dialog, ...actions }
  return (
    <Modal title={dialogTitle(dialog)} close={actions.close}>
      <SaveAlert error={error} />
      <ProfilePrompt {...prompt} />
      <EnablePrompt {...prompt} tenant={tenant} automations={automations} />
      <DisablePrompt {...prompt} />
      <RemovePrompt {...prompt} />
    </Modal>
  )
}
