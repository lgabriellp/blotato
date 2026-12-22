import type { Action, Step, Tenant } from '@bloatato/contracts'
import { instagramEvents } from '@bloatato/instagram/webhooks'
import { advance } from './conversation.ts'

export function simulate(tenant: Pick<Tenant, 'tenant_id'>, steps: Step[], input: string, replies: string[] = []) {
  const id = tenant.tenant_id
  const from = { id: 'preview-customer' }
  const inputs = [input, ...replies]
  let received = 0
  const actions: Action[] = []
  for (const [index, step] of steps.entries()) {
    if (step.kind === 'action') {
      const receipt = { type: step.type, resultId: `preview-${index}` }
      if (advance(steps, index, receipt) === index) throw new Error('Invalid simulated delivery.')
      actions.push(step)
      continue
    }
    const text = inputs[received]
    const eventId = `preview-${index}`
    function entry() {
      if (step.type === 'comment.received')
        return {
          id,
          changes: [{ field: 'comments', value: { id: eventId, from, media: { id: 'preview-post' }, text } }],
        }
      return {
        id,
        messaging: [{ sender: from, recipient: { id }, timestamp: Date.now(), message: { mid: eventId, text } }],
      }
    }
    const [event] = instagramEvents({ object: 'instagram', entry: [entry()] })
    if (!event || advance(steps, index, event) === index) {
      if (!index) return { stage: 'unmatched' } as const
      return { stage: 'waiting', stepIndex: index, actions, replyIndex: received - 1 } as const
    }
    received++
  }
  return { stage: 'complete', actions } as const
}
