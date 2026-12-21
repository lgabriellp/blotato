import { expect, test } from 'vitest'
import { createFakeGraph } from '../src/fake-instagram.ts'
import { instagramGraph } from '../src/instagram.ts'
import { graphStore } from './graph.ts'

const db = graphStore()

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

const conversation = { data: [{ id: 'thread' }] }
const messages = { id: 'thread', messages: { data: [{ id: 'dm1', created_time: attemptedAt.getTime() - 567 }] } }
const replyPages = [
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
]
const messagePages = [
  conversation,
  { id: 'thread', messages: { ...messages.messages, paging: { next: 'more' } } },
  conversation,
  { id: 'thread', messages: { data: [outgoing, { ...outgoing, id: 'dm2' }] } },
  outgoing,
  { ...outgoing, id: 'dm2' },
]

test.concurrent('reads the original comment thread, follows cursors and ignores unrelated replies', async () => {
  const env = new TestEnv()
  env.setupHistory({ responses: replyPages })

  await env.lookup({ delivery: comment })

  expect(env.getResults()).toEqual([{ status: 'matched', resultId: 'match' }])
  expect(env.getPaths()).toEqual(['/v27.0/parent/replies', '/v27.0/parent/replies'])
  expect(env.getParameter({ request: 1, name: 'after' })).toBe('second')
  expect(await env.getDeliveries()).toEqual([])
})

test.concurrent('refuses indistinguishable comment replies and an incomplete thread', async () => {
  const env = new TestEnv()
  env.setupHistory({
    responses: [
      { data: [reply, { ...reply, id: 'duplicate' }] },
      { data: [reply], paging: { next: 'more' } },
      { data: [] },
    ],
  })

  await env.lookup({ delivery: comment })
  await env.lookup({ delivery: comment })
  await env.lookup({ delivery: comment })

  expect(env.getResults()).toEqual([{ status: 'ambiguous' }, { status: 'incomplete' }, { status: 'not_found' }])
  expect(await env.getDeliveries()).toEqual([])
})

test.concurrent.each([
  { label: 'match', message: outgoing, expected: { status: 'matched', resultId: outgoing.id } },
  { label: 'wrong message ID', message: { ...outgoing, id: 'dm2' }, expected: { status: 'incomplete' } },
  { label: 'wrong sender', message: { ...outgoing, from: { id: 'contact' } }, expected: { status: 'not_found' } },
  {
    label: 'wrong recipient',
    message: { ...outgoing, to: { data: [{ id: 'someone' }] } },
    expected: { status: 'not_found' },
  },
  { label: 'different text', message: { ...outgoing, message: 'Hi' }, expected: { status: 'not_found' } },
])(
  'uses the contact conversation and verifies outbound sender, recipient, text and message ID ($label)',
  async ({ message, expected }) => {
    const env = new TestEnv()
    env.setupHistory({ responses: [conversation, messages, message] })

    await env.lookup({ delivery: prompt })

    expect(env.getResults()).toEqual([expected])
    expect(env.getPaths()).toEqual(['/v27.0/me/conversations', '/v27.0/thread', '/v27.0/dm1'])
    expect(env.getParameter({ request: 0, name: 'user_id' })).toBe('contact')
    expect(await env.getDeliveries()).toEqual([])
  },
)

test.concurrent('does not infer delivery when the DM window is truncated or multiple DMs match', async () => {
  const env = new TestEnv()
  env.setupHistory({ responses: messagePages })

  await env.lookup({ delivery: prompt })
  await env.lookup({ delivery: prompt })

  expect(env.getResults()).toEqual([{ status: 'incomplete' }, { status: 'ambiguous' }])
  expect(await env.getDeliveries()).toEqual([])
})

class TestEnv {
  private readonly graph = createFakeGraph(db, crypto.randomUUID(), 'contact')
  private readonly requests: URL[] = []
  private readonly responses: unknown[] = []
  private readonly client = instagramGraph('shop', 'test-token', async (input, init) => {
    const req = new Request(input, init)
    const url = new URL(req.url)
    if (req.method === 'POST') return this.graph.request(req)
    if (
      req.method !== 'GET' ||
      url.origin !== 'https://graph.instagram.com' ||
      req.headers.get('authorization') !== 'Bearer test-token'
    )
      throw new Error('Unexpected Graph history request')
    this.requests.push(url)
    return Response.json(this.responses.shift())
  })
  private readonly results: Awaited<ReturnType<typeof this.client.lookupDelivery>>[] = []
  setupHistory({ responses }: { responses: unknown[] }) {
    this.responses.push(...responses)
  }
  async lookup({ delivery }: { delivery: typeof comment | typeof prompt }) {
    this.results.push(await this.client.lookupDelivery(delivery))
  }
  getResults() {
    return this.results
  }
  getPaths() {
    return this.requests.map((url) => url.pathname)
  }
  getParameter({ request, name }: { request: number; name: string }) {
    return this.requests[request].searchParams.get(name)
  }
  getDeliveries() {
    return this.graph.deliveries()
  }
}
