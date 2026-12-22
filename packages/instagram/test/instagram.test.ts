import { random } from '@bloatato/testing/random'
import { expect, test } from 'vitest'
import { TestEnv } from './instagram.test-env.ts'

test.concurrent('uses the comment ID for both replies, then the sender ID for the link', async () => {
  const env = new TestEnv()
  const accountId = random.accountId()
  const contactId = random.contactId()
  const commentId = random.eventId()
  const mediaId = random.id()
  const eventId = random.eventId()
  const keyword = random.keyword()
  const email = random.email()
  env.setupTenant({ accountId, contactId })
  const link = `https://example.org/${random.token()}`
  const reply = random.text()
  const question = random.text()
  env.parseWebhook({
    payload: {
      object: 'instagram',
      entry: [
        {
          id: accountId,
          time: 1700000000,
          changes: [
            {
              field: 'comments',
              value: { id: commentId, from: { id: contactId }, media: { id: mediaId }, text: keyword },
            },
          ],
        },
      ],
    },
  })

  expect(env.getEvents()[0]).toEqual({
    type: 'comment.received',
    accountId: accountId,
    contactId: contactId,
    eventId: commentId,
    occurredAt: 1700000000000,
    mediaId: mediaId,
    text: keyword,
  })
  await env.replyToComment({ commentId, text: reply })
  await env.sendPrivateReply({ commentId, text: question })
  const prompt = env.getReceipt()!
  env.parseWebhook({
    payload: {
      object: 'instagram',
      entry: [
        {
          id: accountId,
          messaging: [
            {
              timestamp: 1700000000111,
              sender: { id: prompt.recipientId },
              recipient: { id: accountId },
              message: { mid: eventId, text: email, reply_to: { mid: prompt.messageId } },
            },
          ],
        },
      ],
    },
  })
  expect(env.getEvents()).toEqual([
    {
      type: 'dm.received',
      accountId: accountId,
      contactId: contactId,
      eventId: eventId,
      occurredAt: 1700000000111,
      text: email,
      replyTo: prompt.messageId,
    },
  ])
  const initial = await env.getDeliveries()
  expect(env.getReplyId()).toBe(String(initial[0].id))
  expect(env.getReceipt()).toEqual({ messageId: String(initial[1].id), recipientId: contactId })
  await env.sendDm({ recipientId: env.getEvents()[0].contactId, text: link })
  const rows = await env.getDeliveries()
  expect(env.getReceipt()).toEqual({ messageId: String(rows[2].id), recipientId: contactId })
  expect(await env.getRequests()).toEqual([
    { path: `/v27.0/${commentId}/replies`, body: { message: reply } },
    {
      path: `/v27.0/${accountId}/messages`,
      body: { recipient: { comment_id: commentId }, message: { text: question } },
    },
    { path: `/v27.0/${accountId}/messages`, body: { recipient: { id: contactId }, message: { text: link } } },
  ])
})

test.concurrent('surfaces a rejected duplicate private reply without treating it as success', async () => {
  const env = new TestEnv()
  env.setupTenant()

  const input = { commentId: random.eventId(), text: random.text() }
  await env.sendPrivateReply(input)
  await env.captureFailure({ operation: env.sendPrivateReply(input) })

  expect(env.getError()).toMatchObject({
    status: 400,
    code: 10,
  })
  expect(await env.getDeliveries()).toHaveLength(1)
})

test.concurrent('isolates replies to the same comment across tenants', async () => {
  const env = new TestEnv()
  const commentId = random.eventId()
  const first = random.text()
  const second = random.text()
  await env.sendPrivateReplies({
    replies: [
      { commentId, text: first },
      { commentId, text: second },
    ],
  })
  expect(await env.getTenantDeliveries({ index: 0 })).toMatchObject([{ body: { message: { text: first } } }])
  expect(await env.getTenantDeliveries({ index: 1 })).toMatchObject([{ body: { message: { text: second } } }])
})

test.concurrent('does not retry a send after losing the response', async () => {
  const env = new TestEnv()
  env.setupTenant()

  env.setupTransport({ disconnect: true })
  await env.captureFailure({ operation: env.sendDm({ recipientId: env.getContactId(), text: random.text() }) })

  expect(env.getError()).toMatchObject({ message: expect.stringContaining('Connection lost') })
  expect(await env.getDeliveries()).toHaveLength(1)
})

test.concurrent('preserves a rate limit response even without a Graph error body', async () => {
  const env = new TestEnv()
  env.setupTenant()

  env.setupTransport({ status: 429 })
  await env.captureFailure({ operation: env.sendDm({ recipientId: env.getContactId(), text: random.text() }) })

  expect(env.getError()).toMatchObject({ status: 429 })
  expect(await env.getDeliveries()).toHaveLength(0)
})

test.concurrent('rejects incomplete receipts even if the HTTP status indicates success', async () => {
  const env = new TestEnv()
  env.setupTenant()

  env.setupTransport({ body: {} })
  await env.captureFailure({ operation: env.sendDm({ recipientId: env.getContactId(), text: random.text() }) })

  expect(env.getError()).toMatchObject({ message: expect.stringContaining('Invalid Instagram message receipt') })
  await env.captureFailure({ operation: env.replyToComment({ commentId: random.eventId(), text: random.text() }) })
  expect(env.getError()).toMatchObject({ message: expect.stringContaining('Invalid Instagram comment receipt') })
})

test.concurrent('ignores echoes, deletions, non-text messages and misrouted DMs in a batch', () => {
  const env = new TestEnv()

  const accountId = random.accountId()
  const contactId = random.contactId()
  const eventId = random.eventId()
  const text = random.text()
  const dm = { timestamp: 1700000000222, sender: { id: contactId }, recipient: { id: accountId } }
  const message = { mid: eventId, text }
  env.parseWebhook({
    payload: {
      object: 'instagram',
      entry: [
        {
          id: accountId,
          messaging: [
            { ...dm, message: { ...message, is_echo: true } },
            { ...dm, message: { ...message, is_deleted: true } },
            { ...dm, message: { mid: random.eventId(), attachments: [] } },
            { ...dm, message, recipient: { id: random.accountId() } },
            { ...dm, timestamp: undefined, message },
            { ...dm, timestamp: 'invalid', message },
            { ...dm, message: { ...message, reply_to: { mid: 123 } } },
            { ...dm, message: { ...message, reply_to: { mid: ' ' } } },
            { ...dm, message: { ...message, reply_to: null } },
            { ...dm, message },
          ],
        },
      ],
    },
  })

  expect(env.getEvents()).toEqual([
    {
      type: 'dm.received',
      accountId: accountId,
      contactId: contactId,
      eventId: eventId,
      occurredAt: 1700000000222,
      text: text,
    },
  ])
  expect(env.getParser({ payload: { object: 'page', entry: [] } })).toThrow('Invalid Instagram webhook')
  expect(env.getParser({ payload: { object: 'instagram', entry: [{ id: accountId, changes: {} }] } })).toThrow(
    'Invalid Instagram webhook batch',
  )
})

test.concurrent('keeps stable event IDs on redelivery and separates identical comments', () => {
  const env = new TestEnv()

  const accountId = random.accountId()
  const otherId = random.accountId()
  const eventIds = [random.eventId(), random.eventId(), random.eventId()]
  const contactId = random.contactId()
  const mediaId = random.id()
  const text = random.text()
  const change = (id: string, sender: string = contactId) => ({
    field: 'comments',
    value: { id, from: { id: sender }, media: { id: mediaId }, text },
  })
  const payload = {
    object: 'instagram',
    entry: [
      { id: accountId, changes: [change(eventIds[0]), change(eventIds[1]), change(random.eventId(), accountId)] },
      { id: otherId, changes: [change(eventIds[2])] },
    ],
  }
  env.parseWebhook({ payload })

  expect(env.getIdentities()).toEqual([
    [accountId, eventIds[0]],
    [accountId, eventIds[1]],
    [otherId, eventIds[2]],
  ])
  const original = env.getEvents()
  env.parseWebhook({ payload })
  expect(env.getEvents()).toEqual(original)
})
