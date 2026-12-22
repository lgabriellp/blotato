import type { Action, Step } from '@bloatato/contracts'
import type { InstagramEvent } from '@bloatato/instagram/webhooks'
import { z } from 'zod'

const email = z.email()
export function hasEmail(message: string) {
  const candidates = message.match(/[\w.%+@'-]+@[\w.@-]+/g)
  return candidates?.some((value) => email.safeParse(value.replace(/\.$/, '')).success) ?? false
}

export type Outcome = InstagramEvent | { type: Action['type']; resultId: string }

// The stepIndex identifies the only pending step. At steps.length the conversation is complete.
export function advance(steps: Step[], stepIndex: number, outcome: Outcome) {
  const pending = steps[stepIndex]
  if (!pending) return stepIndex
  if (pending.kind === 'action') {
    if (outcome.type === pending.type && 'resultId' in outcome && outcome.resultId.trim()) return stepIndex + 1
    return stepIndex
  }
  if (!('text' in outcome)) return stepIndex
  if (
    outcome.type !== pending.type ||
    !outcome.text.trim() ||
    !outcome.text.toLowerCase().includes(pending.keyword?.toLowerCase() ?? '') ||
    (pending.containsEmail && !hasEmail(outcome.text))
  )
    return stepIndex
  return stepIndex + 1
}
