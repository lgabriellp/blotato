import { z } from 'zod'

const id = z.string().min(1).regex(/^\S+$/)
const milliseconds = z.int().positive().max(8640000000000000)
const fields = { accountId: id, contactId: id, eventId: id, text: z.string() }
export const instagramEvent = z.discriminatedUnion('type', [
  z.object({ ...fields, type: z.literal('comment.received'), mediaId: id, occurredAt: milliseconds.nullable() }),
  z.object({ ...fields, type: z.literal('dm.received'), replyTo: id.optional(), occurredAt: milliseconds }),
])
export type InstagramEvent = z.infer<typeof instagramEvent>

const timestamp = milliseconds.transform((value) => {
  if (value < 1e11) return value * 1000
  return value
})
const actor = z.object({ id })
const batch = z.array(z.unknown(), 'Invalid Instagram webhook batch').nullish()
const webhook = z.object({
  object: z.literal('instagram'),
  entry: z.array(
    z.object({
      id: z.string('Missing Instagram account ID').min(1, 'Missing Instagram account ID'),
      time: timestamp.optional().catch(undefined),
      changes: batch,
      messaging: batch,
    }),
  ),
})
const comment = z.object({
  field: z.literal('comments'),
  value: z.object({ id, timestamp: timestamp.optional(), from: actor, media: actor, text: z.string() }),
})
const dm = z.object({
  sender: actor,
  recipient: actor,
  timestamp,
  message: z.object({
    mid: id,
    text: z.string(),
    is_echo: z.boolean().nullish(),
    is_deleted: z.boolean().nullish(),
    reply_to: z.object({ mid: id }).optional(),
  }),
})

export class InvalidWebhook extends Error {}

/** Normalize supported text events after the HTTP layer verifies the signature. */
export function instagramEvents(payload: unknown): InstagramEvent[] {
  const result = webhook.safeParse(payload, { error: () => 'Invalid Instagram webhook' })
  if (!result.success) throw new InvalidWebhook(result.error.issues[0].message, { cause: result.error })
  const events: InstagramEvent[] = []
  for (const { id: accountId, time, changes, messaging } of result.data.entry) {
    for (const change of changes ?? []) {
      const value = comment.safeParse(change).data?.value
      if (!value || value.from.id === accountId) continue
      events.push({
        type: 'comment.received',
        accountId,
        contactId: value.from.id,
        eventId: value.id,
        occurredAt: value.timestamp ?? time ?? null,
        mediaId: value.media.id,
        text: value.text,
      })
    }

    for (const item of messaging ?? []) {
      const data = dm.safeParse(item).data
      if (!data || data.sender.id === accountId || data.recipient.id !== accountId) continue
      const { mid, text, is_echo, is_deleted, reply_to } = data.message
      if (is_echo || is_deleted) continue
      events.push({
        type: 'dm.received',
        accountId,
        contactId: data.sender.id,
        eventId: mid,
        occurredAt: data.timestamp,
        text,
        ...(reply_to && { replyTo: reply_to.mid }),
      })
    }
  }
  return events
}
