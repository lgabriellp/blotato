import { random } from '@blotato/testing/random'
import { expect, test } from 'vitest'
import { TestEnv } from './edge.test-env.ts'

test('the console records only the usage event name without calling the private API', async () => {
  const env = new TestEnv()
  await env.post({ path: '/api/usage/presentation.opened' })
  expect(env.getStatus()).toBe(204)
  expect(env.getUsage()).toEqual([{ blobs: ['presentation.opened'] }])
  expect(env.getRequests()).toHaveLength(0)
})

test('the console rejects cross-origin usage events, unknown names and extra data', async () => {
  const env = new TestEnv()
  const path = '/api/usage/console.opened'
  await env.post({ path, origin: 'https://other.example.org' })
  expect(env.getStatus()).toBe(403)
  await env.post({ path: '/api/usage/unknown' })
  expect(env.getStatus()).toBe(400)
  await env.post({ path: `${path}?extra=true` })
  expect(env.getStatus()).toBe(400)
  await env.post({ path, body: { extra: true } })
  expect(env.getStatus()).toBe(400)
  expect(env.getUsage()).toEqual([])
})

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
