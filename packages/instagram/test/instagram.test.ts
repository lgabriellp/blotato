import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import { createFakeGraph } from '../src/fake-instagram.ts'
import { instagramEvents, instagramGraph } from '../src/instagram.ts'
import { graphStore } from './graph.ts'

const db = graphStore()
const link = 'https://example.org/pricing'

beforeAll(() => {
  vi.stubGlobal('fetch', () => {
    throw new Error('Network disabled in tests')
  })
})

afterAll(() => vi.unstubAllGlobals())

test.concurrent('uses the comment ID for both replies, then the sender ID for the link', async () => {
  const env = new TestEnv()
  env.setupTenant()

  await env.replyToComment()

  expect(env.getComment()).toEqual({
    type: 'comment.received',
    accountId: 'shop',
    contactId: 'customer',
    eventId: 'comment',
    occurredAt: 1700000000000,
    mediaId: 'post',
    text: 'pricing',
  })
  expect(env.getEvents()).toEqual([
    {
      type: 'dm.received',
      accountId: 'shop',
      contactId: 'customer',
      eventId: 'incoming',
      occurredAt: 1700000000111,
      text: 'a@example.org',
      replyTo: env.getPrompt().messageId,
    },
  ])
  expect(env.getReplyId()).toBe(String(env.getRows()[0].id))
  expect(env.getPrompt()).toEqual({ messageId: String(env.getRows()[1].id), recipientId: 'customer' })
  expect(env.getSent()).toEqual({ messageId: String(env.getRows()[2].id), recipientId: 'customer' })
  expect(env.getRequests()).toEqual([
    { path: '/v27.0/comment/replies', body: { message: 'Sent you a DM!' } },
    { path: '/v27.0/shop/messages', body: { recipient: { comment_id: 'comment' }, message: { text: 'Email?' } } },
    { path: '/v27.0/shop/messages', body: { recipient: { id: 'customer' }, message: { text: link } } },
  ])
})

test.concurrent('surfaces a rejected duplicate private reply without treating it as success', async () => {
  const env = new TestEnv()
  env.setupTenant()

  await env.repeatPrivateReply()

  expect(env.getDuplicateError()).toMatchObject({
    status: 400,
    code: 10,
  })
  expect(await env.getDeliveries()).toHaveLength(1)
})

test.concurrent('isolates replies to the same comment across tenants', async () => {
  const env = new TestEnv()
  env.setupTenant()

  await env.replyAcrossTenants()

  expect(await env.getDeliveries()).toMatchObject([{ body: { message: { text: 'first' } } }])
  expect(env.getOtherDeliveries()).toMatchObject([{ body: { message: { text: 'second' } } }])
})

test.concurrent('does not retry a send after losing the response', async () => {
  const env = new TestEnv()
  env.setupTenant()

  await env.loseResponse()

  expect(env.getConnectionError()).toMatchObject({ message: expect.stringContaining('Connection lost') })
  expect(await env.getDeliveries()).toHaveLength(1)
})

test.concurrent('preserves a rate limit response even without a Graph error body', async () => {
  const env = new TestEnv()
  env.setupTenant()

  await env.sendWhileLimited({ status: 429 })

  expect(env.getRateLimit()).toMatchObject({ status: 429 })
  expect(await env.getDeliveries()).toHaveLength(0)
})

test.concurrent('rejects incomplete receipts even if the HTTP status indicates success', async () => {
  const env = new TestEnv()
  env.setupTenant()

  await env.receiveIncompleteReceipts()

  expect(env.getMessageError()).toMatchObject({ message: expect.stringContaining('Invalid Instagram message receipt') })
  expect(env.getCommentError()).toMatchObject({ message: expect.stringContaining('Invalid Instagram comment receipt') })
})

test.concurrent('ignores echoes, deletions, non-text messages and misrouted DMs in a batch', () => {
  const env = new TestEnv()

  env.parseBatch()

  expect(env.getParseBatchEvents()).toEqual([
    {
      type: 'dm.received',
      accountId: 'shop',
      contactId: 'customer',
      eventId: 'm1',
      occurredAt: 1700000000222,
      text: 'hello',
    },
  ])
  expect(env.getInvalidWebhook()).toThrow('Invalid Instagram webhook')
  expect(env.getInvalidBatch()).toThrow('Invalid Instagram webhook batch')
})

test.concurrent('keeps stable event IDs on redelivery and separates identical comments', () => {
  const env = new TestEnv()

  env.redeliverComments()

  expect(env.getIdentities()).toEqual([
    ['shop', '1'],
    ['shop', '2'],
    ['another', '4'],
  ])
  expect(env.getRedelivery()).toEqual(env.getOriginalEvents())
})

class TestEnv {
  getDeliveries() {
    return this.tenant.deliveries()
  }
  private tenant!: Awaited<ReturnType<typeof createTenant>>
  setupTenant() {
    this.tenant = createTenant()
  }
  private replyToCommentResult!: Awaited<ReturnType<typeof replyToComment>>
  async replyToComment() {
    this.replyToCommentResult = await replyToComment(this.tenant)
  }
  getRows = () => this.replyToCommentResult.rows
  getComment = () => this.replyToCommentResult.comment
  getEvents = () => this.replyToCommentResult.events
  getReplyId = () => this.replyToCommentResult.replyId
  getPrompt = () => this.replyToCommentResult.prompt
  getSent = () => this.replyToCommentResult.sent
  getRequests = () => this.replyToCommentResult.requests

  private repeatPrivateReplyResult!: Awaited<ReturnType<typeof repeatPrivateReply>>
  async repeatPrivateReply() {
    this.repeatPrivateReplyResult = await repeatPrivateReply(this.tenant)
  }
  getDuplicateError = () => this.repeatPrivateReplyResult.duplicateError

  private replyAcrossTenantsResult!: Awaited<ReturnType<typeof replyAcrossTenants>>
  async replyAcrossTenants() {
    this.replyAcrossTenantsResult = await replyAcrossTenants(this.tenant)
  }
  getOtherDeliveries = () => this.replyAcrossTenantsResult.otherDeliveries

  private loseResponseResult!: Awaited<ReturnType<typeof loseResponse>>
  async loseResponse() {
    this.loseResponseResult = await loseResponse(this.tenant)
  }
  getConnectionError = () => this.loseResponseResult.connectionError

  private sendWhileLimitedResult!: Awaited<ReturnType<typeof sendWhileLimited>>
  async sendWhileLimited({ status }: { status: number }) {
    this.sendWhileLimitedResult = await sendWhileLimited(status)
  }
  getRateLimit = () => this.sendWhileLimitedResult.rateLimit

  private receiveIncompleteReceiptsResult!: Awaited<ReturnType<typeof receiveIncompleteReceipts>>
  async receiveIncompleteReceipts() {
    this.receiveIncompleteReceiptsResult = await receiveIncompleteReceipts(this.tenant)
  }
  getMessageError = () => this.receiveIncompleteReceiptsResult.messageError
  getCommentError = () => this.receiveIncompleteReceiptsResult.commentError

  private parseBatchResult!: ReturnType<typeof parseBatch>
  parseBatch() {
    this.parseBatchResult = parseBatch()
  }
  getParseBatchEvents = () => this.parseBatchResult.events
  getInvalidWebhook = () => this.parseBatchResult.invalidWebhook
  getInvalidBatch = () => this.parseBatchResult.invalidBatch

  private redeliverCommentsResult!: ReturnType<typeof redeliverComments>
  redeliverComments() {
    this.redeliverCommentsResult = redeliverComments()
  }
  getOriginalEvents = () => this.redeliverCommentsResult.events
  getIdentities = () => this.redeliverCommentsResult.identities
  getRedelivery = () => this.redeliverCommentsResult.redelivery
}

function createTenant() {
  const { request, deliveries } = createFakeGraph(db, randomUUID(), 'customer')
  return { request, deliveries, client: instagramGraph('shop', 'test-token', request) }
}

async function rejection(operation: Promise<unknown>) {
  try {
    await operation
  } catch (error) {
    if (error instanceof Error) return error
    throw error
  }
  throw new Error('Expected the operation to reject')
}

async function replyToComment(tenant: Awaited<ReturnType<typeof createTenant>>) {
  const { client, deliveries } = tenant
  const [comment] = instagramEvents({
    object: 'instagram',
    entry: [
      {
        id: 'shop',
        time: 1700000000,
        changes: [
          {
            field: 'comments',
            value: { id: 'comment', from: { id: 'customer' }, media: { id: 'post' }, text: 'pricing' },
          },
        ],
      },
    ],
  })

  const replyId = await client.replyToComment(comment.eventId, 'Sent you a DM!')
  const prompt = await client.sendPrivateReply(comment.eventId, 'Email?')

  const events = instagramEvents({
    object: 'instagram',
    entry: [
      {
        id: 'shop',
        messaging: [
          {
            timestamp: 1700000000111,
            sender: { id: prompt.recipientId },
            recipient: { id: 'shop' },
            message: { mid: 'incoming', text: 'a@example.org', reply_to: { mid: prompt.messageId } },
          },
        ],
      },
    ],
  })

  const sent = await client.sendMessage(events[0].contactId, link)
  const rows = await deliveries()

  const requests = rows.map(({ path, body }) => ({ path, body }))

  return { rows, comment, events, replyId, prompt, sent, requests }
}

async function repeatPrivateReply(tenant: Awaited<ReturnType<typeof createTenant>>) {
  const { client } = tenant
  await client.sendPrivateReply('comment', 'Email?')
  const duplicateError = await rejection(client.sendPrivateReply('comment', 'Email?'))

  return { duplicateError }
}

async function replyAcrossTenants(tenant: Awaited<ReturnType<typeof createTenant>>) {
  const other = createTenant()
  await Promise.all([
    tenant.client.sendPrivateReply('comment', 'first'),
    other.client.sendPrivateReply('comment', 'second'),
  ])
  const otherDeliveries = await other.deliveries()

  return { otherDeliveries }
}

async function loseResponse(tenant: Awaited<ReturnType<typeof createTenant>>) {
  const disconnected = instagramGraph('shop', 'test-token', async (...args) => {
    await tenant.request(...args)
    throw new Error('Connection lost')
  })
  const connectionError = await rejection(disconnected.sendMessage('customer', link))

  return { connectionError }
}

async function sendWhileLimited(status: number) {
  const limited = instagramGraph('shop', 'test-token', async () => new Response('', { status }))
  const rateLimit = await rejection(limited.sendMessage('customer', link))

  return { rateLimit }
}

async function receiveIncompleteReceipts(tenant: Awaited<ReturnType<typeof createTenant>>) {
  const malformed = instagramGraph('shop', 'test-token', async (...args) => {
    await tenant.request(...args)
    return Response.json({})
  })
  const messageError = await rejection(malformed.sendMessage('customer', link))
  const commentError = await rejection(malformed.replyToComment('comment', 'reply'))

  return { messageError, commentError }
}

function parseBatch() {
  const dm = { timestamp: 1700000000222, sender: { id: 'customer' }, recipient: { id: 'shop' } }
  const message = { mid: 'm1', text: 'hello' }
  const events = instagramEvents({
    object: 'instagram',
    entry: [
      {
        id: 'shop',
        messaging: [
          { ...dm, message: { ...message, is_echo: true } },
          { ...dm, message: { ...message, is_deleted: true } },
          { ...dm, message: { mid: 'm2', attachments: [] } },
          { ...dm, message, recipient: { id: 'elsewhere' } },
          { ...dm, timestamp: undefined, message },
          { ...dm, timestamp: 'invalid', message },
          { ...dm, message: { ...message, reply_to: { mid: 123 } } },
          { ...dm, message: { ...message, reply_to: { mid: ' ' } } },
          { ...dm, message: { ...message, reply_to: null } },
          { ...dm, message },
        ],
      },
    ],
  })
  const invalidWebhook = () => instagramEvents({ object: 'page', entry: [] })
  const invalidBatch = () => instagramEvents({ object: 'instagram', entry: [{ id: 'shop', changes: {} }] })

  return { events, invalidWebhook, invalidBatch }
}

function redeliverComments() {
  const change = (id: string, sender = 'customer') => ({
    field: 'comments',
    value: { id, from: { id: sender }, media: { id: 'post' }, text: 'pricing' },
  })
  const payload = {
    object: 'instagram',
    entry: [
      { id: 'shop', changes: [change('1'), change('2'), change('3', 'shop')] },
      { id: 'another', changes: [change('4')] },
    ],
  }
  const events = instagramEvents(payload)
  const identities = events.map((e) => [e.accountId, e.eventId])
  const redelivery = instagramEvents(payload)

  return { events, identities, redelivery }
}
