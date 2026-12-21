import { defaults, type Step, type TestConversation } from '@bloatato/contracts'
import { newAutomation, updateAutomation } from '@bloatato/domain/review'
import { dm, incoming, link, reply, trigger, wait } from '@bloatato/testing/pricing'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test } from 'vitest'
import { Conversation, emptyRun, sendMessage } from '../ui/simulator'
import { ConversationProgress, filterTests, TestHistory } from '../ui/test-history'

const tenant = { tenant_id: crypto.randomUUID(), handle: 'shop', name: 'Shop', test: true }

const at = '2026-05-12T15:20:01Z'

test.each([
  { entry: trigger, field: 'Instagram comment' },
  { entry: incoming, field: 'Instagram DM' },
])('the sandbox opens on the entry channel with an empty composer inside the phone ($field)', ({ entry, field }) => {
  const env = new TestEnv()
  env.setupAutomation({ steps: [entry, dm] })

  env.openSandbox()

  expect(env.getPhone()).toContain(`aria-label="${field}"`)
  expect(env.getHtml()).not.toContain('Approve')
  expect(env.getHtml()).not.toContain('Next')
  expect(env.getHtml()).not.toContain(dm.text)
})

test('unmatched attempts stay visible while only successful messages reach approval', () => {
  const env = new TestEnv()
  env.setupAutomation({ steps: [trigger, reply, dm, wait, link] })

  env.send({ text: 'hello' })
  env.send({ text: 'Pricing please' })
  env.markRead()
  env.send({ text: 'missing email' })
  env.send({ text: 'mia@example.com' })
  env.approve()

  expect(env.getRun({ turn: 0 })).toMatchObject({ index: 0, inputs: [], messages: [{ text: 'hello' }], unread: false })
  expect(env.getRun({ turn: 1 })).toMatchObject({ index: 3, unread: true })
  expect(env.getResponses({ turn: 1 })).toEqual([reply, dm])
  expect(env.getRun({ turn: 2 })).toMatchObject({ index: 3, inputs: ['Pricing please'], unread: false })
  expect(env.getRun()).toMatchObject({ index: 5 })
  expect(env.getTexts()).toEqual([
    'hello',
    'Pricing please',
    reply.text,
    dm.text,
    'missing email',
    'mia@example.com',
    link.text,
  ])
  expect(env.getReplies()).toEqual(['mia@example.com'])
  expect(env.getApproval()).toBeTruthy()
})

test('a DM can lead to a new comment and a public response to a later DM', () => {
  const env = new TestEnv()
  env.setupAutomation({ steps: [incoming, dm, trigger, reply, wait, reply] })

  env.send({ text: 'Hi' })
  env.send({ text: 'pricing' })
  env.send({ text: 'mia@example.com' })

  expect(env.getRun({ turn: 0 })).toMatchObject({ index: 2, unread: false })
  expect(env.getRun({ turn: 1 })).toMatchObject({ index: 4, unread: false })
  expect(env.getRun()).toMatchObject({ index: 6, unread: true })
  expect(env.getLastMessage()).toEqual(reply)
})

test('a missed first comment appears in test history without starting a conversation', () => {
  const env = new TestEnv()
  env.setupHistory({
    status: 'new',
    started: false,
    next: trigger,
    events: [{ at, step: 0, type: trigger.type, status: 'unmatched', rule: trigger }],
  })

  env.showHistory()

  expect(env.getHtml()).toContain('<small>No conversation started</small>')
  expect(env.getOptions()).not.toContain('mia.chen')
  expect(env.getHtml()).toContain('Comment didn’t match')
})

test('a late DM leaves an expired conversation out of the waiting list', () => {
  const env = new TestEnv()
  env.setupHistory({
    status: 'expired',
    next: null,
    events: [
      { at, step: 0, type: incoming.type, status: 'matched', rule: incoming },
      { at: '2026-05-12T15:20:02Z', step: 1, type: dm.type, status: 'accepted', reply: dm.text },
      { at: '2026-05-21T15:20:03Z', step: 2, type: wait.type, status: 'unmatched', rule: wait },
    ],
  })

  env.showProgress()

  expect(env.getHtml()).toContain('Conversation expired')
  expect(env.getHtml()).not.toMatch(/waiting for/i)
  expect(env.getMatches({ status: 'expired' })).toEqual([env.getSession()])
  expect(env.getMatches({ status: 'waiting' })).toEqual([])
})

test('test history explains which rules matched, the automatic reply, and what to try next', () => {
  const env = new TestEnv()
  env.setupHistory({
    status: 'waiting',
    next: wait,
    events: [
      { at, step: 0, type: trigger.type, status: 'matched', rule: trigger },
      { at, step: 1, type: reply.type, status: 'accepted', reply: reply.text },
      { at, step: 3, type: wait.type, status: 'unmatched', rule: wait },
    ],
  })

  env.showHistory()

  expect(env.getHtml()).toContain('All automations')
  expect(env.getHtml()).toContain('All statuses')
  expect(env.getHtml()).toContain('Show only this conversation')
  expect(env.getHtml()).toContain('Pricing · v1 · @mia.chen')
  expect(env.getHtml()).toContain('Comment contained “pricing” and started the conversation')
  expect(env.getHtml()).toContain(reply.text)
  expect(env.getHtml()).toContain('DM didn’t match. Expected an email address.')
  expect(env.getHtml()).toContain('Still waiting for a DM with an email address')
})

test('history filters use the automation identity and distinguish processing, waiting and completed tests', () => {
  const env = new TestEnv()
  env.setupHistory({
    status: 'waiting',
    next: wait,
    events: [{ at, step: 0, type: trigger.type, status: 'matched', rule: trigger }],
  })
  env.setupOtherSessions()

  env.showProgress()

  expect(env.getMatches({ status: 'waiting', selected: true })).toEqual([env.getSession()])
  expect(env.getMatches({ status: 'waiting' })).toEqual([env.getSession(), env.getSession({ index: 2 })])
  expect(env.getMatches({ status: 'completed', selected: true })).toEqual([env.getSession({ index: 1 })])
  expect(env.getMatches({ status: 'new' })).toEqual([])
  expect(env.getMatches({ status: 'running' })).toEqual([env.getSession({ index: 3 })])
  expect(env.getHtml()).toContain('Conversation started. Waiting for a DM with an email address')
})

class TestEnv {
  private item!: ReturnType<typeof newAutomation>
  private readonly runs: (typeof emptyRun)[] = []
  private approvedAt: string | null = null
  private read = false
  private html = ''
  private readonly history: TestConversation[] = []
  setupAutomation({ steps }: { steps: Step[] }) {
    this.item = newAutomation(tenant.tenant_id, { ...defaults, name: 'Pricing', steps })
  }
  openSandbox() {
    const item = this.item
    this.html = renderToStaticMarkup(
      <Conversation tenant={tenant} items={[item]} item={item} approve={() => {}} busy={false} />,
    )
  }
  send({ text }: { text: string }) {
    let previous = this.runs.at(-1) ?? emptyRun
    if (this.read) previous = { ...previous, unread: false }
    this.runs.push(sendMessage(this.item, previous, text))
    this.read = false
  }
  markRead() {
    this.read = true
  }
  approve() {
    const [input, ...replies] = this.getRun().inputs
    this.approvedAt = updateAutomation(this.item, {
      type: 'approve',
      tenant_id: tenant.tenant_id,
      id: this.item.id,
      revision: this.item.revision,
      runs: [{ input, replies }],
    }).approved_at
  }
  getRun({ turn }: { turn?: number } = {}) {
    const run = this.runs.at(turn ?? -1)
    if (!run) throw new Error('Missing simulator turn')
    return run
  }
  getReplies() {
    return this.getRun().inputs.slice(1)
  }
  getResponses({ turn }: { turn: number }) {
    return this.runs[turn].messages.slice(2)
  }
  getTexts() {
    return this.getRun().messages.map((m) => m.text)
  }
  getLastMessage() {
    return this.getRun().messages.at(-1)
  }
  getApproval() {
    return this.approvedAt
  }
  getPhone() {
    return this.html.split('class="phone"')[1]
  }
  getHtml() {
    return this.html
  }
  getOptions() {
    return this.html.split('</select>')[0]
  }
  setupHistory({
    status,
    next,
    events,
    started = true,
  }: {
    status: string
    next: TestConversation['next']
    events: TestConversation['events']
    started?: boolean
  }) {
    let conversation_id: string | null = null
    if (started) conversation_id = crypto.randomUUID()
    this.history.push({
      automation_id: crypto.randomUUID(),
      session_id: crypto.randomUUID(),
      conversation_id,
      name: 'Pricing',
      revision: 1,
      username: 'mia.chen',
      status,
      next,
      events,
    })
  }
  setupOtherSessions() {
    const [started] = this.history
    this.history.push(
      { ...started, status: 'completed', next: null, revision: 2 },
      { ...started, automation_id: crypto.randomUUID() },
      { ...started, status: 'new', conversation_id: null, events: [{ ...started.events[0], status: 'queued' }] },
    )
  }
  showHistory() {
    this.html = renderToStaticMarkup(<TestHistory visible tenant={tenant} examples={this.history} />)
  }
  showProgress() {
    this.html = renderToStaticMarkup(<ConversationProgress test={this.history[0]} />)
  }
  getMatches({ status, selected = false }: { status: string; selected?: boolean }) {
    let automation = ''
    if (selected) automation = this.history[0].automation_id
    return filterTests(this.history, automation, status)
  }
  getSession({ index = 0 }: { index?: number } = {}) {
    return this.history[index]
  }
}
