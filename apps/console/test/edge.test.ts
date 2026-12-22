import { random } from '@bloatato/testing/random'
import { expect, test } from 'vitest'
import { TestEnv } from './edge.test-env.ts'

test('the console forwards API requests unchanged and keeps job dispatch private', async () => {
  const env = new TestEnv()

  await env.setupDatabase()
  await env.post({ path: '/drain' })
  expect(env.getStatus()).toBe(404)
  expect(env.getRequests()).toHaveLength(0)
  const handle = random.username()
  const request = await env.post({ path: '/api/console', body: { type: 'tenant', name: 'Shop', handle } })
  expect(env.getForwardedRequest()).toBe(request)
  expect(await env.getResponse()).toMatchObject({ tenants: [{ handle }] })
})
