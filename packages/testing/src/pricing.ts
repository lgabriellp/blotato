import type { Action, Step, Trigger } from '@bloatato/contracts'
import { type Keyword, random } from './random.ts'
export const legacy = {
  name: 'Pricing',
  cover: 1,
  keyword: 'pricing',
  reply: 'Sent you a DM!',
  prompt: 'Your email?',
  followUp: 'Thanks!',
  link: 'https://example.org/pricing',
}
export const trigger: Trigger = { kind: 'trigger', type: 'comment.received', keyword: 'pricing' }
export const reply: Action = { kind: 'action', type: 'comment.send', text: legacy.reply }
export const dm: Action = { kind: 'action', type: 'dm.send', text: legacy.prompt }
export const wait: Trigger = { kind: 'trigger', type: 'dm.received', containsEmail: true }
export const link: Action = { kind: 'action', type: 'dm.send', text: `${legacy.followUp}\n${legacy.link}` }
export const incoming: Trigger = { kind: 'trigger', type: 'dm.received' }

export function pricingEvents() {
  const contact = { accountId: random.accountId(), contactId: random.contactId() }
  const event = {
    type: 'comment.received' as const,
    occurredAt: 1700000000000,
    ...contact,
    eventId: random.eventId(),
    mediaId: random.id(),
    text: legacy.keyword,
  }
  const message = {
    type: 'dm.received' as const,
    get occurredAt() {
      return Date.now()
    },
    ...contact,
    eventId: random.eventId(),
    text: random.email(),
  }

  return { event, message }
}

export function defineSteps<T extends Record<string, Step>>(definition: T & { completed?: never }) {
  const names = [...Object.keys(definition), 'completed']
  const stepNames = Object.fromEntries(names.map((name, index) => [name, index])) as Record<
    keyof T | 'completed',
    number
  >
  return { steps: Object.values<Step>(definition), stepNames }
}

export const emailRequest = defineSteps({
  receiveComment: trigger,
  askForEmailDm: dm,
  waitForEmailDm: wait,
  sendLinkDm: link,
})
export const repeatedRequest = defineSteps({
  receiveComment: trigger,
  askForEmailDm: dm,
  waitForEmailDm: wait,
  askAgainDm: dm,
  waitForSecondEmailDm: wait,
  sendLinkDm: link,
})
export const billingRequest = defineSteps({
  receiveComment: trigger,
  askForEmailDm: dm,
  waitForEmailDm: wait,
  askForConfirmationDm: { ...dm, text: 'Confirm email' },
  waitForConfirmationDm: wait,
  askForBillingEmailDm: { ...dm, text: 'Billing email?' },
  waitForBillingEmailDm: wait,
  sendLinkDm: link,
})

export function keywordAutomation({ steps, keyword = random.keyword() }: { steps: Step[]; keyword?: Keyword }) {
  const [opening, ...responses] = steps
  const replies = responses.filter((step) => step.kind === 'trigger').map(() => random.email())
  return { keyword, steps: [{ ...opening, keyword }, ...responses], approval: { input: keyword, replies } }
}
export const question = "What's your email?"
export const guide = 'https://example.org/pricing'
export const publicText = 'Sent you a DM!'
export const publicReply = defineSteps({ receiveComment: trigger, replyToComment: reply })
export const privateReply = defineSteps({ receiveComment: trigger, sendDm: dm })
export const publicAndPrivateReply = defineSteps({ receiveComment: trigger, replyToComment: reply, askForEmailDm: dm })
const guideSteps = {
  askForEmailDm: { ...dm, text: question },
  waitForEmailDm: wait,
  sendGuideDm: { ...link, text: guide },
}
export const privateGuide = defineSteps({ receiveComment: trigger, ...guideSteps })
export const guideFlow = defineSteps({ receiveComment: trigger, replyToComment: reply, ...guideSteps })
