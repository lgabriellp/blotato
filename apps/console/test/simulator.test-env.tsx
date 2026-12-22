import { defaults, type Step, type TestConversation } from '@bloatato/contracts'
import { newAutomation, updateAutomation } from '@bloatato/domain/review'
import { random, type Username } from '@bloatato/testing/random'
import { renderToStaticMarkup } from 'react-dom/server'
import { emptyRun, sendMessage } from '../ui/simulator'
import { ConversationProgress, filterTests, TestHistory } from '../ui/test-history'

function createTenant() {
  return { tenant_id: random.id(), handle: random.username(), name: 'Shop', test: true }
}

const at = '2026-05-12T15:20:01Z'

export class TestEnv {
  private item!: ReturnType<typeof newAutomation>
  private run = emptyRun
  private approvedAt: string | null = null
  private read = false
  private html = ''
  private readonly history: TestConversation[] = []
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
    username = random.username(),
  }: {
    status: string
    next: TestConversation['next']
    events: TestConversation['events']
    started?: boolean
    username?: Username
  }) {
    let conversation_id: string | null = null
    if (started) conversation_id = random.id()
    this.history.push({
      automation_id: random.id(),
      session_id: random.id(),
      conversation_id,
      name: 'Pricing',
      revision: 1,
      username,
      status,
      next,
      events,
    })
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
    this.html = renderToStaticMarkup(<TestHistory visible tenant={createTenant()} examples={this.history} />)
  }
  showProgress() {
    this.html = renderToStaticMarkup(<ConversationProgress test={this.history[0]} />)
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
    return filterTests(this.history, automation, status, conversation)
  }
  getSession({ index = 0 }: { index?: number } = {}) {
    return this.history[index]
  }
}
export { at }
