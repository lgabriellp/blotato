import { afterAll, test as base, expect } from 'vitest'
import { instagramGraph } from '../src/instagram.ts'

import { createFakeGraph, createGraphDatabase } from './fake-instagram.ts'

const db = await createGraphDatabase()
afterAll(() => db.destroy())

const attemptedAt = new Date('2026-05-05T12:00:00.567Z')
const timestamp = '2026-05-05T12:00:00+0000'
const comment = { type: 'comment.send', commentId: 'parent', text: 'Sent!', attemptedAt } as const
const prompt = { type: 'dm.send', contactId: 'contact', text: 'Your email?', attemptedAt } as const
const reply = { id: 'match', from: { id: 'shop' }, text: comment.text, timestamp }
const outgoing = {
  id: 'dm1',
  from: { id: 'shop' },
  to: { data: [{ id: 'contact' }] },
  message: prompt.text,
  created_time: timestamp,
}

const test = base.extend('history', ({ onTestFinished }) => {
  const graph = createFakeGraph(db, crypto.randomUUID(), 'contact')
  onTestFinished(async () => {
    expect(await graph.deliveries()).toEqual([])
  })
  return (responses: unknown[]) => {
    const requests: URL[] = []
    const client = instagramGraph('shop', 'test-token', async (input, init) => {
      const req = new Request(input, init)
      const url = new URL(req.url)
      if (req.method === 'POST') return graph.request(req)
      expect(req.method).toBe('GET')
      expect(url.origin).toBe('https://graph.instagram.com')
      expect(req.headers.get('authorization')).toBe('Bearer test-token')
      requests.push(url)
      return Response.json(responses.shift())
    })
    return { client, requests }
  }
}).concurrent

test('reads the original comment thread, follows cursors and ignores unrelated replies', async ({ history }) => {
  const { client, requests } = history([
    {
      data: [
        { ...reply, id: 'manual', text: 'Sent' },
        { ...reply, id: 'other', from: { id: 'other' } },
        { ...reply, id: 'old', timestamp: '2026-05-05T11:59:59Z' },
        { ...reply, id: 'late', timestamp: '2026-05-05T12:01:01Z' },
      ],
      paging: { next: 'https://example.org/ignore', cursors: { after: 'second' } },
    },
    { data: [reply] },
  ])
  expect(await client.lookupDelivery(comment)).toEqual({ status: 'matched', resultId: 'match' })
  expect(requests.map((url) => url.pathname)).toEqual(['/v27.0/parent/replies', '/v27.0/parent/replies'])
  expect(requests[1].searchParams.get('after')).toBe('second')
})

test('refuses indistinguishable comment replies and an incomplete thread', async ({ history }) => {
  const { client } = history([
    { data: [reply, { ...reply, id: 'duplicate' }] },
    { data: [reply], paging: { next: 'more' } },
    { data: [] },
  ])
  expect(await client.lookupDelivery(comment)).toEqual({ status: 'ambiguous' })
  expect(await client.lookupDelivery(comment)).toEqual({ status: 'incomplete' })
  expect(await client.lookupDelivery(comment)).toEqual({ status: 'not_found' })
})

const conversation = { data: [{ id: 'thread' }] }
const messages = { id: 'thread', messages: { data: [{ id: 'dm1', created_time: attemptedAt.getTime() - 567 }] } }

test('uses the contact conversation and verifies outbound sender, recipient, text and message ID', async ({
  history,
}) => {
  const { client, requests } = history([conversation, messages, outgoing])
  expect(await client.lookupDelivery(prompt)).toEqual({ status: 'matched', resultId: outgoing.id })
  expect(requests.map((url) => url.pathname)).toEqual(['/v27.0/me/conversations', '/v27.0/thread', '/v27.0/dm1'])
  expect(requests[0].searchParams.get('user_id')).toBe('contact')
  for (const other of [{ from: { id: 'contact' } }, { to: { data: [{ id: 'someone' }] } }, { message: 'Hi' }]) {
    const lookup = history([conversation, messages, { ...outgoing, ...other }])
    expect(await lookup.client.lookupDelivery(prompt)).toEqual({ status: 'not_found' })
  }
})

test('does not infer delivery when the DM window is truncated or multiple DMs match', async ({ history }) => {
  const { client } = history([
    conversation,
    { id: 'thread', messages: { ...messages.messages, paging: { next: 'more' } } },
    conversation,
    { id: 'thread', messages: { data: [outgoing, { ...outgoing, id: 'dm2' }] } },
    outgoing,
    { ...outgoing, id: 'dm2' },
  ])
  expect(await client.lookupDelivery(prompt)).toEqual({ status: 'incomplete' })
  expect(await client.lookupDelivery(prompt)).toEqual({ status: 'ambiguous' })
})
