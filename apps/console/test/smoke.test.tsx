import { createHash, randomBytes } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import api from '@bloatato/api/edge'
import { commit } from '@bloatato/database'
import { actions, interactions, makeVisible, smokeSession } from '@bloatato/database/fixtures'
import { connect } from '@bloatato/database/postgres'
import { pendingJobs, publish } from '@bloatato/database/queue'
import { runSmoke } from '@bloatato/qa/smoke'
import { dm, incoming } from '@bloatato/testing/pricing'
import worker from '@bloatato/worker/edge'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test, vi } from 'vitest'
import Layout, { metadata } from '../app/layout'
import Page from '../app/page'
import consoleEdge from '../edge'

vi.mock('@bloatato/database/postgres', () => ({ connect: vi.fn() }))
vi.mock('node:timers/promises', { spy: true })

test('release smoke checks reach the console, API and worker and wait for delayed jobs', async () => {
  const env = new TestEnv()

  await env.runReleaseSmoke()

  expect(env.getInboxError()).toMatchObject({ code: '42501' })
  expect(env.getProfileError()).toMatchObject({ code: '42501' })
  expect(env.getMadeVisible()).toEqual([1])
  expect(env.getConnections()).toEqual(['api', 'console', 'worker', 'worker'])
  expect(env.getRequests()).toEqual([
    'GET /',
    'GET /api/health 200',
    'GET /api/console 200',
    `${env.getDrain()} 202`,
    `${env.getDrain()} 200`,
  ])
  expect(env.getPendingJobs()).toBe(0)
  expect(env.getActions()).toMatchObject([{ status: 'accepted' }])
  expect(env.getInteractions()).toMatchObject([{ event_id: 'smoke' }])
})

class TestEnv {
  private runReleaseSmokeResult!: Awaited<ReturnType<typeof runReleaseSmoke>>
  async runReleaseSmoke() {
    this.runReleaseSmokeResult = await runReleaseSmoke()
  }
  getDrain = () => this.runReleaseSmokeResult.drain
  getInboxError = () => this.runReleaseSmokeResult.inboxError
  getProfileError = () => this.runReleaseSmokeResult.profileError
  getMadeVisible = () => this.runReleaseSmokeResult.madeVisible
  getConnections = () => this.runReleaseSmokeResult.connections
  getRequests = () => this.runReleaseSmokeResult.requests
  getPendingJobs = () => this.runReleaseSmokeResult.pendingJobs
  getActions = () => this.runReleaseSmokeResult.actions
  getInteractions = () => this.runReleaseSmokeResult.interactions
}

function requestRole(pathname: string) {
  if (pathname === '/api/console') return 'console'
  return 'api'
}

async function rejection(operation: Promise<unknown>) {
  try {
    await operation
  } catch (error) {
    if (error instanceof Error) return error
    throw error
  }
  throw new Error('Expected the operation to reject')
}

async function runReleaseSmoke() {
  const madeVisible: number[] = []

  const { db, profile, setRole, readInbox, changeTestFlag } = await smokeSession()
  const host = 'console.example.org'
  const token = randomBytes(32).toString('hex')
  const env = {
    DB: { connectionString: 'api' },
    CONSOLE_DB: { connectionString: 'console' },
    CONSOLE_HOST: host,
    SMOKE_TOKEN_HASH: createHash('sha256').update(token).digest('hex'),
    JOBS: {
      async fetch(url: string, init: RequestInit) {
        await setRole('worker')
        return worker.fetch(new Request(url, init), { DB: { connectionString: 'worker' } })
      },
    },
  }
  const API = { fetch: (request: Request) => api.fetch(request, env, { waitUntil: vi.fn() }) }
  try {
    const { tenant_id, instagram_account_id } = profile
    if (!instagram_account_id) throw new Error('Missing test account')
    await setRole('console')
    const { automationId } = await commit(db, {
      type: 'automation',
      tenant_id,
      draft_config: { name: 'Smoke', cover: 0, steps: [incoming, dm] },
    })
    const key = { tenant_id, id: automationId, revision: 1 }
    await commit(db, { ...key, type: 'approve', input: 'hi' })
    await commit(db, { ...key, type: 'toggle', enabled: true })
    const inboxError = await rejection(readInbox())
    await setRole('api')
    const profileError = await rejection(changeTestFlag())
    await publish(
      db,
      'inbox',
      {
        tenant_id,
        event: {
          type: 'dm.received',
          accountId: instagram_account_id,
          contactId: 'mia',
          eventId: 'smoke',
          text: 'hi',
          occurredAt: Date.now(),
        },
      },
      60,
    )

    // Each Worker closes its own connection. They share one in-memory database here.
    vi.spyOn(db, 'destroy').mockResolvedValue()
    vi.mocked(connect).mockReturnValue(db)
    vi.stubEnv('CONSOLE_HOST', host)
    vi.stubEnv('SMOKE_TOKEN', token)
    vi.mocked(wait)
      .mockRejectedValue(new Error('Unexpected retry'))
      .mockImplementationOnce(async () => {
        madeVisible.push(await makeVisible(db, tenant_id, 'inbox'))
      })
    const requests: string[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const request = new Request(url, init)
      const { hostname, pathname } = new URL(url)
      if (hostname !== host) return new Response(null, { status: 400 })
      if (pathname !== '/') {
        await setRole(requestRole(pathname))
        const response = await consoleEdge.fetch(request, { API })
        requests.push(`${request.method} ${pathname} ${response.status}`)
        return response
      }
      requests.push(`${request.method} /`)
      // Next supplies the page title and static asset tags during export.
      const html = renderToStaticMarkup(
        <Layout>
          <title>{metadata.title}</title>
          <Page />
          <script src="/_next/static/app.js" />
        </Layout>,
      )
      return new Response(html, { headers: { 'content-type': 'text/html' } })
    })

    await runSmoke()
    const connections = vi.mocked(connect).mock.calls.flat()
    const drain = `POST /api/test-tenants/${tenant_id}/drain`

    const observedPendingJobs = await pendingJobs(db, tenant_id)
    const observedActions = await actions(db, tenant_id)
    const observedInteractions = await interactions(db, tenant_id)

    return {
      drain,
      inboxError,
      profileError,
      madeVisible,
      connections,
      requests,
      pendingJobs: observedPendingJobs,
      actions: observedActions,
      interactions: observedInteractions,
    }
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    await db.destroy()
  }
}
