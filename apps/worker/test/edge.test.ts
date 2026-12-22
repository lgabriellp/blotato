import { random } from '@bloatato/testing/random'
import { expect, test } from 'vitest'
import { TestEnv } from './edge.test-env.ts'

test('private dispatch and the scheduled sweep both drain committed inbox events', async () => {
  const env = new TestEnv()

  const eventId = random.eventId()
  await env.setupTenant()
  await env.enqueueDm({ eventId })
  await env.dispatch({ method: 'GET' })
  expect(env.getStatus()).toBe(404)
  expect(env.getConnections()).toBe(0)
  await env.dispatch({ method: 'POST' })
  expect(env.getStatus()).toBe(204)
  expect(await env.getInteractions()).toMatchObject([{ event_id: eventId }])
  await env.enqueueDm()
  await env.sweep()
  expect(env.getError()).toBeUndefined()
  expect(await env.getInteractions()).toHaveLength(2)
  expect(env.getCloses()).toBe(2)
  await env.sweep({ tokens: '{' })
  expect(env.getError()).toBeInstanceOf(SyntaxError)
  expect(env.getCloses()).toBe(3)
})
