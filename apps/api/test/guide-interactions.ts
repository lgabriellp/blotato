import { type EventId, random } from '@bloatato/testing/random'

export function openingComment({ commentId = random.eventId() }: { commentId?: EventId } = {}) {
  return [{ comment: commentId }] as const
}
export function throughPrompt({ commentId = random.eventId() }: { commentId?: EventId } = {}) {
  return [...openingComment({ commentId }), 'deliver'] as const
}
export function throughEmailDm() {
  return [...throughPrompt(), { dm: random.email() }] as const
}
