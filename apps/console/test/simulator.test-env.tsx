import { type ConversationEntry, defaults, type Step } from '@blotato/contracts'
import { newAutomation, updateAutomation } from '@blotato/domain/review'
import { random, type Username } from '@blotato/testing/random'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { onTestFinished } from 'vitest'
import { Conversations, filterConversations } from '../ui/conversations'
import { emptyRun, sendMessage } from '../ui/simulator'

function createTenant() {
  return { tenant_id: random.id(), handle: random.username(), name: 'Shop', test: false }
}

const at = '2026-05-12T15:20:01Z'

export class TestEnv {
  private item!: ReturnType<typeof newAutomation>
  private run = emptyRun
  private approvedAt: string | null = null
  private read = false
  private readonly container = document.createElement('div')
  private readonly history: ConversationEntry[] = []
  setupAutomation({ steps }: { steps: Step[] }) {
    this.item = newAutomation(random.id(), { ...defaults, name: 'Pricing', steps })
  }
  sendComment({ text }: { text: string }) {
    this.send({ channel: 'comment.received', text })
  }
  sendDm({ text }: { text: string }) {
    this.send({ channel: 'dm.received', text })
  }
  private send({ channel, text }: { channel: 'comment.received' | 'dm.received'; text: string }) {
    let previous = this.run
    const pending = this.item.draft_config.steps[previous.index]
    if (pending?.type !== channel)
      throw new Error(`Cannot send ${channel} at step ${previous.index} (${pending?.type})`)
    if (this.read) previous = { ...previous, unread: false }
    this.run = sendMessage(this.item, previous, text)
    this.read = false
  }
  markRead() {
    this.read = true
  }
  approve() {
    const [input, ...replies] = this.getRun().inputs
    this.approvedAt = updateAutomation(this.item, {
      type: 'approve',
      tenant_id: this.item.tenant_id,
      id: this.item.id,
      revision: this.item.revision,
      runs: [{ input, replies }],
    }).approved_at
  }
  getStepIndex() {
    return this.run.index
  }
  getRun() {
    return this.run
  }
  getApprovalReplies() {
    return this.getRun().inputs.slice(1)
  }
  getResponses() {
    return this.run.messages.slice(2)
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
  getHtml() {
    return this.container.innerHTML
  }
  getOptions() {
    return this.getHtml().split('</select>')[0]
  }
  setupHistory({
    status,
    next,
    events,
    started = true,
    test = true,
    username = random.username(),
  }: {
    status: string
    next: ConversationEntry['next']
    events: ConversationEntry['events']
    test?: boolean
    started?: boolean
    username?: Username
  }) {
    let conversation_id: string | null = null
    if (started) conversation_id = random.id()
    const entry: ConversationEntry = {
      test,
      automation_id: random.id(),
      session_id: random.id(),
      conversation_id,
      name: 'Pricing',
      revision: 1,
      username,
      status,
      next,
      events,
    }
    if (!test) {
      entry.session_id = null
      entry.username = null
    }
    this.history.push(entry)
  }
  setupOtherSessions() {
    const [started] = this.history
    this.history.push(
      {
        ...started,
        session_id: random.id(),
        username: random.username(),
        conversation_id: random.id(),
        status: 'completed',
        next: null,
        revision: 2,
      },
      {
        ...started,
        session_id: random.id(),
        username: random.username(),
        conversation_id: random.id(),
        automation_id: random.id(),
      },
      {
        ...started,
        session_id: random.id(),
        username: random.username(),
        status: 'new',
        conversation_id: null,
        events: [{ ...started.events[0], status: 'queued' }],
      },
    )
  }
  showHistory() {
    const root = createRoot(this.container)
    onTestFinished(() => root.unmount())
    flushSync(() => root.render(<Conversations visible tenant={createTenant()} examples={this.history} />))
  }
  toggleTestConversations() {
    const checkbox = this.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    flushSync(() => checkbox.click())
  }
  getConversationTitles() {
    return [...this.container.querySelectorAll('summary')].map((row) => row.textContent)
  }
  getMatches({
    status = '',
    selected = false,
    conversation = '',
  }: {
    status?: string
    selected?: boolean
    conversation?: '' | 'started' | 'not-started'
  }) {
    let automation = ''
    if (selected) automation = this.history[0].automation_id
    return filterConversations(this.history, automation, status, conversation)
  }
  getSession({ index = 0 }: { index?: number } = {}) {
    return this.history[index]
  }
}
export { at }
