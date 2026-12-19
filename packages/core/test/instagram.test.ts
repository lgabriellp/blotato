import { randomUUID } from 'node:crypto'
import { afterAll, test as base, beforeAll, expect, vi } from 'vitest'
import { instagramEvents, instagramGraph } from '../src/instagram.ts'
import { createFakeGraph, createGraphDatabase } from './fake-instagram.ts'

const db = await createGraphDatabase()
const link = 'https://example.org/pricing'

function createTenant() {
  const { request, deliveries } = createFakeGraph(db, randomUUID(), 'customer')
  return { request, deliveries, client: instagramGraph('shop', 'test-token', request) }
}

const test = base.extend('tenant', { auto: true }, () => createTenant()).concurrent

beforeAll(() => {
  vi.stubGlobal('fetch', () => {
    throw new Error('Network disabled in tests')
  })
})

afterAll(async () => {
  vi.unstubAllGlobals()
  await db.destroy()
})

test('uses the comment ID for both replies, then the sender ID for the link', async ({ tenant }) => {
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
  expect(comment).toEqual({
    type: 'comment.received',
    accountId: 'shop',
    contactId: 'customer',
    eventId: 'comment',
    occurredAt: 1700000000000,
    mediaId: 'post',
    text: 'pricing',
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
  expect(events).toEqual([
    {
      type: 'dm.received',
      accountId: 'shop',
      contactId: 'customer',
      eventId: 'incoming',
      occurredAt: 1700000000111,
      text: 'a@example.org',
      replyTo: prompt.messageId,
    },
  ])
  const sent = await client.sendMessage(events[0].contactId, link)
  const rows = await deliveries()
  expect(replyId).toBe(String(rows[0].id))
  expect(prompt).toEqual({ messageId: String(rows[1].id), recipientId: 'customer' })
  expect(sent).toEqual({ messageId: String(rows[2].id), recipientId: 'customer' })
  expect(rows.map(({ path, body }) => ({ path, body }))).toEqual([
    { path: '/v27.0/comment/replies', body: { message: 'Sent you a DM!' } },
    { path: '/v27.0/shop/messages', body: { recipient: { comment_id: 'comment' }, message: { text: 'Email?' } } },
    { path: '/v27.0/shop/messages', body: { recipient: { id: 'customer' }, message: { text: link } } },
  ])
})

test('surfaces a rejected duplicate private reply without treating it as success', async ({ tenant }) => {
  const { client } = tenant
  await client.sendPrivateReply('comment', 'Email?')
  await expect(client.sendPrivateReply('comment', 'Email?')).rejects.toMatchObject({
    status: 400,
    code: 10,
  })
  expect(await tenant.deliveries()).toHaveLength(1)
})

test('isolates replies to the same comment across tenants', async ({ tenant }) => {
  const other = createTenant()
  await Promise.all([
    tenant.client.sendPrivateReply('comment', 'first'),
    other.client.sendPrivateReply('comment', 'second'),
  ])
  expect(await tenant.deliveries()).toMatchObject([{ body: { message: { text: 'first' } } }])
  expect(await other.deliveries()).toMatchObject([{ body: { message: { text: 'second' } } }])
})

test('does not retry a send after losing the response', async ({ tenant }) => {
  const disconnected = instagramGraph('shop', 'test-token', async (...args) => {
    await tenant.request(...args)
    throw new Error('Connection lost')
  })
  await expect(disconnected.sendMessage('customer', link)).rejects.toThrow('Connection lost')
  expect(await tenant.deliveries()).toHaveLength(1)
})

test('preserves a rate limit response even without a Graph error body', async ({ tenant }) => {
  const limited = instagramGraph('shop', 'test-token', async () => new Response('', { status: 429 }))
  await expect(limited.sendMessage('customer', link)).rejects.toMatchObject({ status: 429 })
  expect(await tenant.deliveries()).toHaveLength(0)
})

test('rejects incomplete receipts even if the HTTP status indicates success', async ({ tenant }) => {
  const malformed = instagramGraph('shop', 'test-token', async (...args) => {
    await tenant.request(...args)
    return Response.json({})
  })
  await expect(malformed.sendMessage('customer', link)).rejects.toThrow('Invalid Instagram message receipt')
  await expect(malformed.replyToComment('comment', 'reply')).rejects.toThrow('Invalid Instagram comment receipt')
})

test('ignores echoes, deletions, non-text messages and misrouted DMs in a batch', () => {
  const dm = { timestamp: 1700000000222, sender: { id: 'customer' }, recipient: { id: 'shop' } }
  const message = { mid: 'm1', text: 'hello' }
  expect(
    instagramEvents({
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
    }),
  ).toEqual([
    {
      type: 'dm.received',
      accountId: 'shop',
      contactId: 'customer',
      eventId: 'm1',
      occurredAt: 1700000000222,
      text: 'hello',
    },
  ])
  expect(() => instagramEvents({ object: 'page', entry: [] })).toThrow('Invalid Instagram webhook')
  expect(() => instagramEvents({ object: 'instagram', entry: [{ id: 'shop', changes: {} }] })).toThrow(
    'Invalid Instagram webhook batch',
  )
})

test('keeps stable event IDs on redelivery and separates identical comments', () => {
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
  expect(events.map((e) => [e.accountId, e.eventId])).toEqual([
    ['shop', '1'],
    ['shop', '2'],
    ['another', '4'],
  ])
  expect(instagramEvents(payload)).toEqual(events)
})
