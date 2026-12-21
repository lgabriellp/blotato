import type { Action, Trigger } from '@bloatato/contracts'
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
