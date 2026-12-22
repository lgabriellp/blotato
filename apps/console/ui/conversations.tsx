import type { ConversationEntry, Tenant, TestConversation, Trigger } from '@blotato/contracts'
import { useEffect, useState } from 'react'
import { Icon } from './art'

export function requirements(trigger: Trigger) {
  return [trigger.keyword && `“${trigger.keyword}”`, trigger.containsEmail && 'an email address']
    .filter(Boolean)
    .join(' and ')
}

function waitingFor(trigger: Trigger) {
  const needs = requirements(trigger)
  const channel = { 'comment.received': 'a comment', 'dm.received': 'a DM' }[trigger.type]
  if (!needs.length) return channel
  return `${channel} with ${needs}`
}

const statuses = {
  new: 'No conversation started',
  running: 'Processing',
  waiting: 'Waiting for a reply',
  completed: 'Completed',
  expired: 'Expired',
  failed: 'Failed',
  cancelled: 'Stopped',
}

function conversationStatus(entry: ConversationEntry) {
  const last = entry.events.at(-1)
  if (last && ['requested', 'queued', 'deferred'].includes(last.status)) return 'running'
  return entry.status
}

function progress(entry: ConversationEntry) {
  const last = entry.events.at(-1)
  if (conversationStatus(entry) === 'running') return statuses.running
  if (!entry.conversation_id) return statuses.new
  if (entry.next && last?.status === 'unmatched') return `Still waiting for ${waitingFor(entry.next)}`
  if (entry.next) return `Waiting for ${waitingFor(entry.next)}`
  if (entry.status === 'completed') return 'Conversation completed'
  if (entry.status === 'expired') return 'Conversation expired'
  if (entry.status === 'failed') return 'Conversation failed'
  return 'Conversation stopped'
}

function description(event: ConversationEntry['events'][number]) {
  const { type, status } = event
  if (type === 'comment.received' || type === 'dm.received') {
    const label = { 'comment.received': 'Comment', 'dm.received': 'DM' }[type]
    const rule = event.rule && requirements(event.rule)
    if (status === 'matched' && event.step === 0 && rule)
      return `${label} contained ${rule} and started the conversation`
    if (status === 'matched' && event.step === 0) return `${label} started the conversation`
    if (status === 'matched' && rule) return `${label} contained ${rule}`
    if (status === 'matched') return `${label} matched the rule`
    if (status === 'unmatched' && rule) return `${label} didn’t match. Expected ${rule}.`
    if (status === 'unmatched') return `${label} didn’t match the rule`
    if (status === 'ignored') return `${label} arrived too late for this step`
    if (status === 'denied') return `${label} couldn’t start a new conversation`
    if (status === 'deferred') return `${label} is waiting for the previous message to send`
    if (status === 'queued') return `${label} is being processed`
    return `${label} hasn’t reached the automation yet`
  }
  const label = { 'comment.send': 'Public reply', 'dm.send': 'DM' }[type]
  if (status === 'accepted') return `${label} sent`
  if (status === 'pending' || status === 'sending') return `${label} pending`
  return `${label} couldn’t be confirmed`
}

const date = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  second: '2-digit',
})
function title(entry: ConversationEntry) {
  const parts = [entry.name]
  if (entry.revision) parts.push(`v${entry.revision}`)
  if (entry.username) parts.push(`@${entry.username}`)
  parts.push(date.format(new Date(entry.events[0].at)))
  return parts.join(' · ')
}

function ConversationTimeline({ events }: { events: ConversationEntry['events'] }) {
  return (
    <div className="test-timeline">
      <ol>
        {events.map((event, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: Repeated attempts can have the same timestamp.
          <li key={i} data-status={event.status}>
            <time dateTime={event.at}>{new Date(event.at).toLocaleTimeString()}</time>
            <div>
              {description(event)}
              <Reply reply={event.reply} />
            </div>
          </li>
        ))}
      </ol>
    </div>
  )
}

export function CurrentTest({ test }: { test?: TestConversation }) {
  if (!test)
    return (
      <small className="test-note">
        Your comments and DMs stay in the sandbox. To see saved tests, open Conversations and select Include test
        conversations. Tests don’t count toward conversation limits.
      </small>
    )
  return (
    <details className="current-test">
      <summary>See what happened</summary>
      <ConversationTimeline events={test.events} />
    </details>
  )
}

export function Conversations({
  visible,
  tenant,
  examples,
}: {
  visible: boolean
  tenant?: Tenant
  examples?: ConversationEntry[]
}) {
  if (!visible || !tenant) return null
  return <History key={tenant.tenant_id} tenant={tenant} examples={examples} />
}

export function filterConversations(
  entries: ConversationEntry[],
  automation: string,
  status: string,
  conversation: string,
) {
  return entries.filter((entry) => {
    if (automation && entry.automation_id !== automation) return false
    if (status && conversationStatus(entry) !== status) return false
    if (conversation === 'started') return !!entry.conversation_id
    if (conversation === 'not-started') return !entry.conversation_id
    return true
  })
}

function History({ tenant, examples }: { tenant: Tenant; examples?: ConversationEntry[] }) {
  const [entries, setEntries] = useState<ConversationEntry[]>()
  const [includeTests, setIncludeTests] = useState(false)
  const [failed, setFailed] = useState(false)
  const [selected, setSelected] = useState('')
  const [automation, setAutomation] = useState('')
  const [status, setStatus] = useState('')
  const [conversation, setConversation] = useState('')
  const [refresh, setRefresh] = useState(0)
  // biome-ignore lint/correctness/useExhaustiveDependencies: Refresh explicitly reloads persisted conversations.
  useEffect(() => {
    if (examples) return
    const controller = new AbortController()
    setFailed(false)
    const query = new URLSearchParams({ tenant_id: tenant.tenant_id })
    if (includeTests) query.set('include_tests', 'true')
    fetch(`/api/conversations?${query}`, { cache: 'no-store', signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error()
        const data = await response.json()
        if (!controller.signal.aborted) setEntries(data)
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    return () => controller.abort()
  }, [tenant.tenant_id, examples, refresh, includeTests])
  const visible = (examples ?? entries)?.filter((entry) => includeTests || !entry.test)
  const automations = new Map<string, string>()
  for (const entry of visible ?? []) {
    if (!automations.has(entry.automation_id)) automations.set(entry.automation_id, entry.name)
  }
  const filtered = !!automation || !!status || !!conversation || !!selected
  const matches = filterConversations(visible ?? [], automation, status, conversation)
  const results = matches.filter((entry) => !selected || entry.conversation_id === selected)
  return (
    <section className="conversations">
      <header className="page-heading">
        <div>
          <h1>Conversations</h1>
          <p>
            Recent conversations for @{tenant.handle}. Open a conversation to see what triggered it and how the
            automation replied.
          </p>
        </div>
        <button type="button" className="button" onClick={() => setRefresh(refresh + 1)}>
          <Icon name="reset" />
          Refresh
        </button>
      </header>
      <div className="history-filters">
        <label>
          Automation
          <select
            value={automation}
            onChange={(e) => {
              setSelected('')
              setAutomation(e.target.value)
            }}
          >
            <option value="">All automations</option>
            {Array.from(automations, ([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Status
          <select
            value={status}
            onChange={(e) => {
              setSelected('')
              setStatus(e.target.value)
            }}
          >
            <option value="">All statuses</option>
            {Object.entries(statuses)
              .filter(([id]) => includeTests || id !== 'new')
              .map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
          </select>
        </label>
        <label hidden={!includeTests}>
          Conversation started?
          <select
            value={conversation}
            onChange={(e) => {
              setSelected('')
              setConversation(e.target.value)
            }}
          >
            <option value="">All</option>
            <option value="started">Yes</option>
            <option value="not-started">No</option>
          </select>
        </label>
        <label className="include-tests">
          <input
            type="checkbox"
            checked={includeTests}
            onChange={(e) => {
              setIncludeTests(e.target.checked)
              setSelected('')
              setConversation('')
              if (status === 'new') setStatus('')
              if (!e.target.checked && !visible?.some((entry) => !entry.test && entry.automation_id === automation))
                setAutomation('')
              setEntries(undefined)
            }}
          />
          Include test conversations
        </label>
        <ConversationFilter id={selected} label="Back to results" select={() => setSelected('')} />
      </div>
      <HistoryStatus failed={failed} loading={!visible} />
      <EmptyHistory count={visible && results.length} filtered={filtered} includeTests={includeTests} />
      {results.map((entry) => (
        <details key={entry.session_id ?? entry.conversation_id} className="panel" open={results.length === 1}>
          <summary>
            <TestBadge test={entry.test} />
            <b>{title(entry)}</b>
            <small>{progress(entry)}</small>
          </summary>
          <ConversationTimeline events={entry.events} />
          <ConversationFilter
            id={!selected && entry.conversation_id}
            label="Show only this conversation"
            select={setSelected}
          />
        </details>
      ))}
    </section>
  )
}

function TestBadge({ test }: { test: boolean }) {
  if (!test) return null
  return <span className="test-badge">Test</span>
}

function ConversationFilter({
  id,
  label,
  select,
}: {
  id: string | null | false
  label: string
  select: (id: string) => void
}) {
  if (!id) return null
  return (
    <button type="button" className="text-link" onClick={() => select(id)}>
      {label}
    </button>
  )
}

function Reply({ reply }: { reply?: string | null }) {
  if (!reply) return null
  return <p>{reply}</p>
}

function HistoryStatus({ failed, loading }: { failed: boolean; loading: boolean }) {
  if (failed) return <p role="alert">Couldn’t load conversations. Try refreshing.</p>
  if (loading) return <p role="status">Loading conversations…</p>
  return null
}

function EmptyHistory({ count, filtered, includeTests }: { count?: number; filtered: boolean; includeTests: boolean }) {
  if (count !== 0) return null
  if (filtered) return <p>No conversations match these filters.</p>
  if (includeTests) return <p>No conversations or tests yet. Preview a saved automation to try it out.</p>
  return <p>No live conversations yet. Select “Include test conversations” to see your previews.</p>
}
