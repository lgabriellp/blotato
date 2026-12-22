import type { Tenant, TestConversation, Trigger } from '@bloatato/contracts'
import { useEffect, useState } from 'react'
import { Icon } from './art'

function requirements(trigger: Trigger) {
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

function testStatus(test: TestConversation) {
  const last = test.events.at(-1)
  if (last && ['requested', 'queued', 'deferred'].includes(last.status)) return 'running'
  return test.status
}

function progress(test: TestConversation) {
  const last = test.events.at(-1)
  if (testStatus(test) === 'running') return statuses.running
  if (!test.conversation_id) return statuses.new
  if (test.next && last?.status === 'unmatched') return `Still waiting for ${waitingFor(test.next)}`
  if (test.next) return `Waiting for ${waitingFor(test.next)}`
  if (test.status === 'completed') return 'Conversation completed'
  if (test.status === 'expired') return 'Conversation expired'
  if (test.status === 'failed') return 'Conversation failed'
  return 'Conversation stopped'
}

export function ConversationProgress({ test }: { test?: TestConversation }) {
  if (!test || test.status === 'completed') return null
  const started = test.conversation_id && test.next && test.events.findLast((event) => event.rule)?.step === 0
  return (
    <small role="status">
      {started && 'Conversation started. '}
      {progress(test)}
    </small>
  )
}

function description(event: TestConversation['events'][number]) {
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
function title(test: TestConversation) {
  return `${test.name} · v${test.revision} · @${test.username} · ${date.format(new Date(test.events[0].at))}`
}

export function TestTimeline({ test }: { test: TestConversation }) {
  return (
    <div className="test-timeline">
      <ol>
        {test.events.map((event, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: Repeated test attempts can have the same timestamp.
          <li key={i} data-status={event.status}>
            <time dateTime={event.at}>{new Date(event.at).toLocaleTimeString()}</time>
            <div>
              {description(event)}
              <TestReply reply={event.reply} />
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
        Try a comment or DM using sample details. Test history saves the username and results. Tests don’t count toward
        conversation limits.
      </small>
    )
  return (
    <details className="current-test">
      <summary>See what happened</summary>
      <TestTimeline test={test} />
    </details>
  )
}

export function TestHistory({
  visible,
  tenant,
  examples,
}: {
  visible: boolean
  tenant?: Tenant
  examples?: TestConversation[]
}) {
  if (!visible || !tenant) return null
  return <History key={tenant.tenant_id} tenant={tenant} examples={examples} />
}

export function filterTests(tests: TestConversation[], automation: string, status: string, conversation: string) {
  return tests.filter((test) => {
    if (automation && test.automation_id !== automation) return false
    if (status && testStatus(test) !== status) return false
    if (conversation === 'started') return !!test.conversation_id
    if (conversation === 'not-started') return !test.conversation_id
    return true
  })
}

function History({ tenant, examples }: { tenant: Tenant; examples?: TestConversation[] }) {
  const [tests, setTests] = useState<TestConversation[] | undefined>(examples)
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
    fetch(`/api/sandbox?tenant_id=${tenant.tenant_id}`, { cache: 'no-store', signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error()
        const data = await response.json()
        if (!controller.signal.aborted) setTests(data)
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    return () => controller.abort()
  }, [tenant.tenant_id, examples, refresh])
  const automations = new Map<string, string>()
  for (const test of tests ?? []) {
    if (!automations.has(test.automation_id)) automations.set(test.automation_id, test.name)
  }
  const filtered = !!automation || !!status || !!conversation || !!selected
  const matches = filterTests(tests ?? [], automation, status, conversation)
  const results = matches.filter((test) => !selected || test.conversation_id === selected)
  return (
    <section className="test-history">
      <header className="page-heading">
        <div>
          <h1>Test history</h1>
          <p>
            Up to 100 recent tests for @{tenant.handle}. Open a timeline to see which messages matched and how the
            automation replied. Nothing was sent to Instagram.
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
            {Object.entries(statuses).map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Conversation started?
          <select
            value={conversation}
            onChange={(e) => {
              setSelected('')
              setConversation(e.target.value)
            }}
          >
            <option value="">All tests</option>
            <option value="started">Yes</option>
            <option value="not-started">No</option>
          </select>
        </label>
        <ConversationFilter id={selected} label="Back to results" select={() => setSelected('')} />
      </div>
      <HistoryStatus failed={failed} loading={!tests} />
      <EmptyHistory count={tests && results.length} filtered={filtered} />
      {results.map((test) => (
        <details key={test.session_id} className="panel" open={results.length === 1}>
          <summary>
            <b>{title(test)}</b>
            <small>{progress(test)}</small>
          </summary>
          <TestTimeline test={test} />
          <ConversationFilter
            id={!selected && test.conversation_id}
            label="Show only this conversation"
            select={setSelected}
          />
        </details>
      ))}
    </section>
  )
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

function TestReply({ reply }: { reply?: string | null }) {
  if (!reply) return null
  return <p>{reply}</p>
}

function HistoryStatus({ failed, loading }: { failed: boolean; loading: boolean }) {
  if (failed) return <p role="alert">Couldn’t load test history. Try refreshing.</p>
  if (loading) return <p role="status">Loading conversations…</p>
  return null
}

function EmptyHistory({ count, filtered }: { count?: number; filtered: boolean }) {
  if (count !== 0) return null
  if (filtered) return <p>No tests match this filter.</p>
  return <p>Open a saved automation and send a test comment or DM to see the results here.</p>
}
