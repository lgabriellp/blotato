import { random } from '@bloatato/testing/random'
import { expect, test } from 'vitest'
import { historyFixture, TestEnv } from './history.test-env.ts'

test.concurrent('reads the original comment thread, follows cursors and ignores unrelated replies', async () => {
  const env = new TestEnv()
  const { accountId, contactId, comment, reply } = historyFixture()
  const cursor = random.token()
  const replyPages = [
    {
      data: [
        { ...reply, id: random.eventId(), text: 'Sent' },
        { ...reply, id: random.eventId(), from: { id: random.accountId() } },
        { ...reply, id: random.eventId(), timestamp: '2026-05-05T11:59:59Z' },
        { ...reply, id: random.eventId(), timestamp: '2026-05-05T12:01:01Z' },
      ],
      paging: { next: 'https://example.org/ignore', cursors: { after: cursor } },
    },
    { data: [reply] },
  ]

  env.setupHistory({ accountId, contactId, responses: replyPages })

  await env.lookup({ delivery: comment })

  expect(env.getResults()).toEqual([{ status: 'matched', resultId: reply.id }])
  expect(env.getPaths()).toEqual([`/v27.0/${comment.commentId}/replies`, `/v27.0/${comment.commentId}/replies`])
  expect(env.getParameter({ request: 1, name: 'after' })).toBe(cursor)
  expect(await env.getDeliveries()).toEqual([])
})

test.concurrent('refuses indistinguishable comment replies and an incomplete thread', async () => {
  const env = new TestEnv()
  const { accountId, contactId, comment, reply } = historyFixture()
  env.setupHistory({
    accountId,
    contactId,
    responses: [
      { data: [reply, { ...reply, id: random.eventId() }] },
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
  { label: 'match', change: () => ({}), status: 'matched' },
  { label: 'wrong message ID', change: () => ({ id: random.eventId() }), status: 'incomplete' },
  { label: 'wrong sender', change: (contactId: string) => ({ from: { id: contactId } }), status: 'not_found' },
  {
    label: 'wrong recipient',
    change: () => ({ to: { data: [{ id: random.contactId() }] } }),
    status: 'not_found',
  },
  { label: 'different text', change: () => ({ message: random.text() }), status: 'not_found' },
])(
  'uses the contact conversation and verifies outbound sender, recipient, text and message ID ($label)',
  async ({ change, status }) => {
    const env = new TestEnv()
    const { accountId, contactId, conversation, messages, outgoing, prompt } = historyFixture()
    env.setupHistory({
      accountId,
      contactId,
      responses: [conversation, messages, { ...outgoing, ...change(contactId) }],
    })

    await env.lookup({ delivery: prompt })

    const expected = { status, ...(status === 'matched' && { resultId: outgoing.id }) }
    expect(env.getResults()).toEqual([expected])
    expect(env.getPaths()).toEqual(['/v27.0/me/conversations', `/v27.0/${messages.id}`, `/v27.0/${outgoing.id}`])
    expect(env.getParameter({ request: 0, name: 'user_id' })).toBe(contactId)
    expect(await env.getDeliveries()).toEqual([])
  },
)

test.concurrent('does not infer delivery when the DM window is truncated or multiple DMs match', async () => {
  const env = new TestEnv()
  const { accountId, contactId, conversation, messages, outgoing, prompt } = historyFixture()
  const duplicate = { ...outgoing, id: random.eventId() }
  const messagePages = [
    conversation,
    { id: messages.id, messages: { ...messages.messages, paging: { next: 'more' } } },
    conversation,
    { id: messages.id, messages: { data: [outgoing, duplicate] } },
    outgoing,
    duplicate,
  ]

  env.setupHistory({ accountId, contactId, responses: messagePages })

  await env.lookup({ delivery: prompt })
  await env.lookup({ delivery: prompt })

  expect(env.getResults()).toEqual([{ status: 'incomplete' }, { status: 'ambiguous' }])
  expect(await env.getDeliveries()).toEqual([])
})
