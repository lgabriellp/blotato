import { defaults, type Step, type TestConversation } from '@bloatato/contracts'
import { newAutomation, updateAutomation } from '@bloatato/domain/review'
import { dm, incoming, link, reply, trigger, wait } from '@bloatato/testing/pricing'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test } from 'vitest'
import { Conversation, emptyRun, sendMessage } from '../ui/simulator'
import { ConversationProgress, filterTests, TestHistory } from '../ui/test-history'

const tenant = { tenant_id: crypto.randomUUID(), handle: 'shop', name: 'Shop', test: true }
function automation(steps: Step[]) {
  return newAutomation(tenant.tenant_id, { ...defaults, name: 'Pricing', steps })
}

test('the sandbox opens on the entry channel with an empty composer inside the phone', () => {
  for (const [entry, field] of [
    [trigger, 'Instagram comment'],
    [incoming, 'Instagram DM'],
  ] as const) {
    const item = automation([entry, dm])
    const html = renderToStaticMarkup(
      <Conversation tenant={tenant} items={[item]} item={item} approve={() => {}} busy={false} />,
    )
    expect(html.split('class="phone"')[1]).toContain(`aria-label="${field}"`)
    expect(html).not.toContain('Approve')
    expect(html).not.toContain('Next')
    expect(html).not.toContain(dm.text)
  }
})

test('unmatched attempts stay visible while only successful messages reach approval', () => {
  const steps = [trigger, reply, dm, wait, link]
  const item = automation(steps)
  const miss = sendMessage(item, emptyRun, 'hello')
  expect(miss).toMatchObject({ index: 0, inputs: [], messages: [{ text: 'hello' }], unread: false })
  const posted = sendMessage(item, miss, 'Pricing please')
  expect(posted).toMatchObject({ index: 3, unread: true })
  expect(posted.messages.slice(2)).toEqual([reply, dm])
  const retry = sendMessage(item, { ...posted, unread: false }, 'missing email')
  expect(retry).toMatchObject({ index: 3, inputs: ['Pricing please'], unread: false })
  const done = sendMessage(item, retry, 'mia@example.com')
  expect(done.index).toBe(steps.length)
  expect(done.messages.map((m) => m.text)).toEqual([
    'hello',
    'Pricing please',
    reply.text,
    dm.text,
    'missing email',
    'mia@example.com',
    link.text,
  ])
  const [input, ...replies] = done.inputs
  expect(replies).toEqual(['mia@example.com'])
  expect(
    updateAutomation(item, {
      type: 'approve',
      tenant_id: tenant.tenant_id,
      id: item.id,
      revision: item.revision,
      runs: [{ input, replies }],
    }).approved_at,
  ).toBeTruthy()
})

test('a DM can lead to a new comment and a public response to a later DM', () => {
  const item = automation([incoming, dm, trigger, reply, wait, reply])
  const started = sendMessage(item, emptyRun, 'Hi')
  expect(started).toMatchObject({ index: 2, unread: false })
  const posted = sendMessage(item, started, 'pricing')
  expect(posted).toMatchObject({ index: 4, unread: false })
  const done = sendMessage(item, posted, 'mia@example.com')
  expect(done).toMatchObject({ index: 6, unread: true })
  expect(done.messages.at(-1)).toEqual(reply)
})

test('a missed first comment appears in test history without starting a conversation', () => {
  const html = renderToStaticMarkup(
    <TestHistory
      visible
      tenant={tenant}
      examples={[
        {
          automation_id: crypto.randomUUID(),
          session_id: crypto.randomUUID(),
          conversation_id: null,
          name: 'Pricing',
          revision: 1,
          username: 'mia.chen',
          status: 'new',
          next: trigger,
          events: [{ at: '2026-05-12T15:20:01Z', step: 0, type: trigger.type, status: 'unmatched', rule: trigger }],
        },
      ]}
    />,
  )
  expect(html).toContain('<small>No conversation started</small>')
  expect(html.split('</select>')[0]).not.toContain('mia.chen')
  expect(html).toContain('Comment didn’t match')
})

test('test history explains which rules matched, the automatic reply, and what to try next', () => {
  const at = '2026-05-12T15:20:01Z'
  const html = renderToStaticMarkup(
    <TestHistory
      visible
      tenant={tenant}
      examples={[
        {
          automation_id: crypto.randomUUID(),
          session_id: crypto.randomUUID(),
          conversation_id: crypto.randomUUID(),
          name: 'Pricing',
          revision: 1,
          username: 'mia.chen',
          status: 'waiting',
          next: wait,
          events: [
            { at, step: 0, type: trigger.type, status: 'matched', rule: trigger },
            { at, step: 1, type: reply.type, status: 'accepted', reply: reply.text },
            { at, step: 3, type: wait.type, status: 'unmatched', rule: wait },
          ],
        },
      ]}
    />,
  )
  expect(html).toContain('All automations')
  expect(html).toContain('All statuses')
  expect(html).toContain('Show only this conversation')
  expect(html).toContain('Pricing · v1 · @mia.chen')
  expect(html).toContain('Comment contained “pricing” and started the conversation')
  expect(html).toContain(reply.text)
  expect(html).toContain('DM didn’t match. Expected an email address.')
  expect(html).toContain('Still waiting for a DM with an email address')
})

test('history filters use the automation identity and distinguish processing, waiting and completed tests', () => {
  const at = '2026-05-12T15:20:01Z'
  const started: TestConversation = {
    automation_id: crypto.randomUUID(),
    session_id: crypto.randomUUID(),
    conversation_id: crypto.randomUUID(),
    name: 'Pricing',
    revision: 1,
    username: 'mia.chen',
    status: 'waiting',
    next: wait,
    events: [{ at, step: 0, type: trigger.type, status: 'matched', rule: trigger }],
  }
  const completed = { ...started, status: 'completed', next: null, revision: 2 }
  const other = { ...started, automation_id: crypto.randomUUID() }
  const queued = {
    ...started,
    status: 'new',
    conversation_id: null,
    events: [{ ...started.events[0], status: 'queued' }],
  }
  const tests = [started, completed, other, queued]
  expect(filterTests(tests, started.automation_id, 'waiting')).toEqual([started])
  expect(filterTests(tests, '', 'waiting')).toEqual([started, other])
  expect(filterTests(tests, started.automation_id, 'completed')).toEqual([completed])
  expect(filterTests(tests, '', 'new')).toEqual([])
  expect(filterTests(tests, '', 'running')).toEqual([queued])
  expect(renderToStaticMarkup(<ConversationProgress test={started} />)).toContain(
    'Conversation started. Waiting for a DM with an email address',
  )
})
