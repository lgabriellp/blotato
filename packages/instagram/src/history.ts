import { z } from 'zod'

export type DeliveryLookup = { text: string; attemptedAt: Date } & (
  | { type: 'comment.send'; commentId: string }
  | { type: 'dm.send'; contactId: string }
)

export type HistoryResult =
  | { status: 'matched'; resultId: string }
  | { status: 'not_found' | 'ambiguous' | 'incomplete' }

type Get = (path: string, params: Record<string, string>) => Promise<unknown>
const id = z.string().regex(/^\S+$/)
const actor = z.object({ id })
function milliseconds(value: string | number) {
  const n = Number(value)
  if (!Number.isFinite(n)) return Date.parse(String(value))
  if (n < 1e11) return n * 1000
  return n
}

const time = z.union([z.number(), z.string()]).transform((value, ctx) => {
  const ms = milliseconds(value)
  if (Number.isSafeInteger(ms) && ms > 0) return ms
  ctx.addIssue({ code: 'custom', message: 'Invalid history timestamp' })
  return z.NEVER
})
const paging = z
  .object({
    next: z.string().optional(),
    cursors: z.object({ after: z.string().optional() }).optional(),
  })
  .optional()
const replies = z.object({
  data: z.array(z.object({ id, from: actor, timestamp: time, text: z.string() })),
  paging,
})
const conversations = z.object({ data: z.array(actor), paging })
const thread = z.object({
  id,
  messages: z.object({ data: z.array(z.object({ id, created_time: time })), paging }),
})
const message = z.object({
  id,
  created_time: time,
  from: actor,
  to: z.object({ data: z.array(actor) }),
  message: z.string().optional(),
})

// Graph timestamps can be rounded down to the start of the second.
export const sendWindowMs = 60_000

export async function lookupDelivery(get: Get, accountId: string, lookup: DeliveryLookup): Promise<HistoryResult> {
  const start = Math.floor(lookup.attemptedAt.getTime() / 1000) * 1000
  const inWindow = (ms: number) => ms >= start && ms <= lookup.attemptedAt.getTime() + sendWindowMs
  const matches = new Set<string>()
  if (lookup.type === 'comment.send') {
    const params: Record<string, string> = { fields: 'id,from,text,timestamp', limit: '100' }
    for (let page = 0; ; page++) {
      const result = replies.parse(await get(`${encodeURIComponent(lookup.commentId)}/replies`, params))
      for (const row of result.data) {
        if (row.from.id === accountId && row.text === lookup.text && inWindow(row.timestamp)) matches.add(row.id)
      }
      if (!result.paging?.next || matches.size > 1) break
      // Rebuild the request on the trusted host. Never forward a token to a paging URL.
      const after = result.paging.cursors?.after
      if (!after || after === params.after || page >= 9) return { status: 'incomplete' }
      params.after = after
    }
  }
  if (lookup.type === 'dm.send') {
    const list = conversations.parse(
      await get('me/conversations', { platform: 'instagram', user_id: lookup.contactId }),
    )
    if (list.paging?.next || list.data.length > 1) return { status: 'incomplete' }
    if (!list.data.length) return { status: 'not_found' }
    const conversationId = list.data[0].id
    const result = thread.parse(await get(encodeURIComponent(conversationId), { fields: 'messages.limit(20)' }))
    if (result.id !== conversationId) return { status: 'incomplete' }
    const { data, paging } = result.messages
    // Instagram only exposes details for the most recent 20 messages.
    const recent = data.slice(0, 20)
    if ((paging?.next || data.length > 20) && !recent.some((row) => row.created_time < start)) {
      return { status: 'incomplete' }
    }
    for (const entry of recent) {
      if (!inWindow(entry.created_time)) continue
      const row = message.parse(await get(encodeURIComponent(entry.id), { fields: 'id,created_time,from,to,message' }))
      if (row.id !== entry.id || !inWindow(row.created_time)) return { status: 'incomplete' }
      if (row.from.id !== accountId || row.to.data.length !== 1 || row.to.data[0].id !== lookup.contactId) continue
      if (row.message === undefined) return { status: 'incomplete' }
      if (row.message === lookup.text) matches.add(row.id)
      if (matches.size > 1) break
    }
  }
  if (matches.size > 1) return { status: 'ambiguous' }
  const [resultId] = matches
  if (resultId) return { status: 'matched', resultId }
  return { status: 'not_found' }
}
