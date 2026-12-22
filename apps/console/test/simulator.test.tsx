// @vitest-environment happy-dom
import { defineSteps, dm, incoming, link, reply, trigger, wait } from '@blotato/testing/pricing'
import { random } from '@blotato/testing/random'
import { describe, expect, test } from 'vitest'
import { at, TestEnv } from './simulator.test-env.tsx'

const commentFlow = defineSteps({
  receiveComment: trigger,
  publicReply: reply,
  prompt: dm,
  waitForEmailDm: wait,
  sendLinkDm: link,
})
describe('comment → public reply → email DM → link', () => {
  const definition = commentFlow
  const { stepNames } = definition
  test('unmatched comments and DMs stay visible while only matching inputs reach approval', () => {
    const env = new TestEnv()
    const keyword = random.keyword()
    const missed = random.text()
    const matched = `${keyword} please`
    const invalidEmail = random.invalidEmail()
    const email = random.email()
    const steps = definition.steps.map((step) => {
      if (step.type === 'comment.received') return { ...step, keyword }
      return step
    })
    env.setupAutomation({ steps })

    expect(env.getStepIndex()).toBe(stepNames.receiveComment)
    env.sendComment({ text: missed })
    expect(env.getStepIndex()).toBe(stepNames.receiveComment)
    expect(env.getRun()).toMatchObject({ inputs: [], messages: [{ text: missed }], unread: false })

    env.sendComment({ text: matched })
    expect(env.getStepIndex()).toBe(stepNames.waitForEmailDm)
    expect(env.getRun()).toMatchObject({ unread: true })
    expect(env.getResponses()).toEqual([reply, dm])

    env.markRead()
    env.sendDm({ text: invalidEmail })
    expect(env.getStepIndex()).toBe(stepNames.waitForEmailDm)
    expect(env.getRun()).toMatchObject({ inputs: [matched], unread: false })

    env.sendDm({ text: email })
    expect(env.getStepIndex()).toBe(stepNames.completed)
    env.approve()
    expect(env.getTexts()).toEqual([missed, matched, reply.text, dm.text, invalidEmail, email, link.text])
    expect(env.getApprovalReplies()).toEqual([email])
    expect(env.getApproval()).toBeTruthy()
  })
})

describe('DM → comment → email DM → public reply', () => {
  const definition = defineSteps({
    receiveDm: incoming,
    prompt: dm,
    receiveComment: trigger,
    publicReply: reply,
    waitForEmailDm: wait,
    finalReply: reply,
  })
  const { stepNames } = definition
  test('a DM can lead to a new comment and a public response to a later DM', () => {
    const env = new TestEnv()
    const keyword = random.keyword()
    const email = random.email()
    const steps = definition.steps.map((step) => {
      if (step.type === 'comment.received') return { ...step, keyword }
      return step
    })
    env.setupAutomation({ steps })

    expect(env.getStepIndex()).toBe(stepNames.receiveDm)
    env.sendDm({ text: random.text() })
    expect(env.getStepIndex()).toBe(stepNames.receiveComment)
    expect(env.getRun()).toMatchObject({ unread: false })

    env.sendComment({ text: keyword })
    expect(env.getStepIndex()).toBe(stepNames.waitForEmailDm)
    expect(env.getRun()).toMatchObject({ unread: false })

    env.sendDm({ text: email })
    expect(env.getStepIndex()).toBe(stepNames.completed)
    expect(env.getRun()).toMatchObject({ unread: true })
    expect(env.getLastMessage()).toEqual(reply)
  })
})

test('Conversations opens with live conversations and can show and hide labeled tests', () => {
  const env = new TestEnv()
  const username = random.username()
  const events = [
    { at, step: commentFlow.stepNames.receiveComment, type: trigger.type, status: 'matched', rule: trigger },
  ]
  env.setupHistory({ test: false, status: 'completed', next: null, events })
  env.setupHistory({ username, status: 'waiting', next: wait, events })

  env.showHistory()
  expect(env.getConversationTitles()).toEqual([expect.stringContaining('Conversation completed')])
  expect(env.getHtml()).not.toContain(username)

  env.toggleTestConversations()
  expect(env.getConversationTitles()).toEqual([
    expect.stringContaining('Conversation completed'),
    expect.stringContaining(`@${username}`),
  ])
  expect(env.getHtml()).toContain('>Test</span>')

  env.toggleTestConversations()
  expect(env.getConversationTitles()).toHaveLength(1)
})

test('a missed first comment appears when tests are included without starting a conversation', () => {
  const env = new TestEnv()
  const username = random.username()
  env.setupHistory({
    username,
    status: 'new',
    started: false,
    next: trigger,
    events: [
      { at, step: commentFlow.stepNames.receiveComment, type: trigger.type, status: 'unmatched', rule: trigger },
    ],
  })

  env.showHistory()
  env.toggleTestConversations()

  expect(env.getHtml()).toContain('<small>No conversation started</small>')
  expect(env.getOptions()).not.toContain(username)
  expect(env.getHtml()).toContain('Comment didn’t match')
})

test('history can show only tests that started a conversation or only those that did not', () => {
  const env = new TestEnv()
  const comment = { at, step: commentFlow.stepNames.receiveComment, type: trigger.type, rule: trigger }
  env.setupHistory({ status: 'new', started: false, next: trigger, events: [{ ...comment, status: 'unmatched' }] })
  env.setupHistory({ status: 'running', next: null, events: [{ ...comment, status: 'matched' }] })

  env.showHistory()
  env.toggleTestConversations()

  expect(env.getHtml()).toContain('Conversation started?')
  expect(env.getMatches({ conversation: 'not-started' })).toEqual([env.getSession()])
  expect(env.getMatches({ conversation: 'started' })).toEqual([env.getSession({ index: 1 })])
})

test('a late DM leaves an expired conversation out of the waiting list', () => {
  const env = new TestEnv()
  const { stepNames } = defineSteps({ receiveDm: incoming, prompt: dm, waitForEmailDm: wait, sendLinkDm: link })
  env.setupHistory({
    status: 'expired',
    next: null,
    events: [
      { at, step: stepNames.receiveDm, type: incoming.type, status: 'matched', rule: incoming },
      { at: '2026-05-12T15:20:02Z', step: stepNames.prompt, type: dm.type, status: 'accepted', reply: dm.text },
      { at: '2026-05-21T15:20:03Z', step: stepNames.waitForEmailDm, type: wait.type, status: 'unmatched', rule: wait },
    ],
  })

  env.showHistory()
  env.toggleTestConversations()

  expect(env.getHtml()).toContain('Conversation expired')
  expect(env.getMatches({ status: 'expired' })).toEqual([env.getSession()])
  expect(env.getMatches({ status: 'waiting' })).toEqual([])
})

test('the timeline explains which rules matched, the automatic reply, and what to try next', () => {
  const env = new TestEnv()
  const username = random.username()
  env.setupHistory({
    username,
    status: 'waiting',
    next: wait,
    events: [
      { at, step: commentFlow.stepNames.receiveComment, type: trigger.type, status: 'matched', rule: trigger },
      { at, step: commentFlow.stepNames.publicReply, type: reply.type, status: 'accepted', reply: reply.text },
      { at, step: commentFlow.stepNames.waitForEmailDm, type: wait.type, status: 'unmatched', rule: wait },
    ],
  })

  env.showHistory()
  env.toggleTestConversations()

  expect(env.getHtml()).toContain('All automations')
  expect(env.getHtml()).toContain('All statuses')
  expect(env.getHtml()).toContain('Show only this conversation')
  expect(env.getHtml()).toContain(`Pricing · v1 · @${username}`)
  expect(env.getHtml()).toContain('Comment contained “pricing” and started the conversation')
  expect(env.getHtml()).toContain(reply.text)
  expect(env.getHtml()).toContain('DM didn’t match. Expected an email address.')
  expect(env.getHtml()).toContain('Still waiting for a DM with an email address')
})

test('history filters use the automation identity and distinguish processing, waiting and completed tests', () => {
  const env = new TestEnv()
  env.setupHistory({
    status: 'waiting',
    next: wait,
    events: [{ at, step: commentFlow.stepNames.receiveComment, type: trigger.type, status: 'matched', rule: trigger }],
  })
  env.setupOtherSessions()

  env.showHistory()
  env.toggleTestConversations()

  expect(env.getHtml()).toContain('<small>Processing</small>')
  expect(env.getMatches({ status: 'waiting', selected: true })).toEqual([env.getSession()])
  expect(env.getMatches({ status: 'waiting' })).toEqual([env.getSession(), env.getSession({ index: 2 })])
  expect(env.getMatches({ status: 'completed', selected: true })).toEqual([env.getSession({ index: 1 })])
  expect(env.getMatches({ status: 'new' })).toEqual([])
  expect(env.getMatches({ status: 'running' })).toEqual([env.getSession({ index: 3 })])
  expect(env.getMatches({ status: 'running', conversation: 'started' })).toEqual([])
})
