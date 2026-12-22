import { z } from 'zod'
import { type DeliveryLookup, type HistoryResult, lookupDelivery } from './history.ts'

export { type DeliveryLookup, type HistoryResult, sendWindowMs } from './history.ts'
export { type InstagramEvent, instagramEvents } from './webhooks.ts'

const messageReceipt = z.object({ message_id: z.string().min(1), recipient_id: z.string().min(1) })
const commentReceipt = z.object({ id: z.string().min(1) })

export interface MessageReceipt {
  messageId: string
  recipientId: string
}

/** One client per connected professional account. */
export interface InstagramClient {
  readonly accountId: string
  lookupDelivery(lookup: DeliveryLookup): Promise<HistoryResult>
  replyToComment(commentId: string, text: string): Promise<string>
  sendPrivateReply(commentId: string, text: string): Promise<MessageReceipt>
  sendMessage(recipientId: string, text: string): Promise<MessageReceipt>
}

export class InstagramApiError extends Error {
  readonly status: number
  readonly code?: number

  constructor(status: number, code?: number, options?: ErrorOptions) {
    super(`Instagram request failed (HTTP ${status})`, options)
    this.status = status
    this.code = code
  }
}

function requestMethod(body?: object) {
  if (body) return 'POST'
  return 'GET'
}

export function instagramGraph(accountId: string, accessToken: string, request: typeof fetch = fetch): InstagramClient {
  async function graph(path: string, body?: object) {
    const response = await request(`https://graph.instagram.com/v27.0/${path}`, {
      method: requestMethod(body),
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(15_000),
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    })
    if (!response.ok) {
      const error = await response.json().catch((cause) => {
        throw new InstagramApiError(response.status, undefined, { cause })
      })
      throw new InstagramApiError(response.status, z.number().safeParse(error?.error?.code).data)
    }
    return response.json()
  }

  async function send(recipient: { id: string } | { comment_id: string }, text: string) {
    const result = await graph(`${encodeURIComponent(accountId)}/messages`, {
      recipient,
      message: { text },
    })
    const receipt = messageReceipt.safeParse(result)
    if (!receipt.success) throw new Error('Invalid Instagram message receipt')
    return { messageId: receipt.data.message_id, recipientId: receipt.data.recipient_id }
  }

  return {
    accountId,
    lookupDelivery: (lookup) =>
      lookupDelivery((path, params) => graph(`${path}?${new URLSearchParams(params)}`), accountId, lookup),
    async replyToComment(commentId, text) {
      const result = await graph(`${encodeURIComponent(commentId)}/replies`, { message: text })
      const receipt = commentReceipt.safeParse(result)
      if (!receipt.success) throw new Error('Invalid Instagram comment receipt')
      return receipt.data.id
    },
    sendPrivateReply: (commentId, text) => send({ comment_id: commentId }, text),
    sendMessage: (recipientId, text) => send({ id: recipientId }, text),
  }
}
