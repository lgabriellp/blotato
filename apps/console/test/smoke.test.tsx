import { dm, incoming } from '@blotato/testing/pricing'
import { random } from '@blotato/testing/random'
import { expect, test } from 'vitest'
import { TestEnv } from './smoke.test-env.tsx'

test('release smoke checks reach the console, API and worker and wait for delayed jobs', async () => {
  const env = new TestEnv()

  const eventId = random.eventId()
  await env.runReleaseSmoke({ eventId, steps: [incoming, dm] })

  expect(env.getInboxError()).toMatchObject({ code: '42501' })
  expect(env.getProfileError()).toMatchObject({ code: '42501' })
  expect(env.getMadeVisible()).toEqual([1])
  expect(env.getConnections()).toEqual(['api', 'console', 'worker', 'worker'])
  expect(env.getRequests()).toEqual([
    'GET /',
    'GET /presentation',
    'GET /full_presentation',
    'GET /design-system',
    'GET /api/health 200',
    'GET /api/console 200',
    `${env.getDrain()} 202`,
    `${env.getDrain()} 200`,
  ])
  expect(env.getPendingJobs()).toBe(0)
  expect(env.getActions()).toMatchObject([{ status: 'accepted' }])
  expect(env.getInteractions()).toMatchObject([{ event_id: eventId }])
})
