import { type EventId, random } from '@bloatato/testing/random'

export function throughPublicReply({ commentId = random.eventId() }: { commentId?: EventId } = {}) {
  return [{ comment: commentId }, 'deliver'] as const
}
export function throughPrompt({ commentId = random.eventId() }: { commentId?: EventId } = {}) {
  return [...throughPublicReply({ commentId }), 'deliver'] as const
}
export function throughEmailDm() {
  return [...throughPrompt(), { dm: random.email() }] as const
}
