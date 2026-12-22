// @vitest-environment happy-dom
import { expect, test } from 'vitest'
import { TestEnv } from './navigation.test-env.tsx'

test('the console counts a successful load and excludes the first-visit redirect', async () => {
  const env = new TestEnv()
  await env.visit()
  expect(env.getUsage()).toEqual([])
  await env.visit({ hash: '#console' })
  expect(env.getUsage()).toEqual(['/api/usage/console.opened'])
})

test('the presentation opens once and both pages remain available without a profile', async () => {
  const env = new TestEnv()
  await env.visit()
  expect(env.getRedirect()).toBe('/presentation.html')

  await env.visit()
  expect(env.getRedirect()).toBeUndefined()
  expect(env.getLinks()).toEqual([
    ['Presentation', '/presentation.html'],
    ['Design system', '/design-system.html'],
  ])
})

test('Back to console bypasses the introduction even when storage is unavailable', async () => {
  const env = new TestEnv()
  env.blockStorage()
  await env.visit()
  expect(env.getRedirect()).toBe('/presentation.html')

  await env.visit({ hash: '#console' })
  expect(env.getRedirect()).toBeUndefined()
  expect(env.getLinks()).toHaveLength(2)
})
