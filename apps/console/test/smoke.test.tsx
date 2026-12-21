import { createHash, randomBytes } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { migratePostgres } from '@bloatato/database/migrate'
import { connect } from '@bloatato/database/postgres'
import { pendingJobs, publish } from '@bloatato/database/queue'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test, vi } from 'vitest'
import api from '../../api/src/edge.ts'
import { migrationSession } from '../../api/test/migration.ts'
import worker from '../../worker/src/edge.ts'
import Layout, { metadata } from '../app/layout'
import Page from '../app/page'
import consoleEdge from '../edge'

vi.mock('@bloatato/database/postgres', () => ({ connect: vi.fn() }))
vi.mock('node:timers/promises', { spy: true })

test('release smoke checks reach the console, API and worker and wait for delayed jobs', async () => {
  const { db, pglite, query } = migrationSession()
  const host = 'console.example.org'
  const token = randomBytes(32).toString('hex')
  const DB = { connectionString: 'offline' }
  const env = {
    DB,
    CONSOLE_HOST: host,
    SMOKE_TOKEN_HASH: createHash('sha256').update(token).digest('hex'),
    JOBS: { fetch: (url: string, init: RequestInit) => worker.fetch(new Request(url, init), { DB }) },
  }
  const API = { fetch: (request: Request) => api.fetch(request, env, { waitUntil: vi.fn() }) }
  try {
    await migratePostgres(query)
    const { tenant_id, instagram_account_id } = await db
      .selectFrom('tenants')
      .selectAll()
      .where('test', '=', true)
      .executeTakeFirstOrThrow()
    if (!instagram_account_id) throw new Error('Missing test account')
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
        await pglite.query("update pgmq.q_inbox set vt = now() where message->>'tenant_id' = $1", [tenant_id])
      })
    const requests: string[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const request = new Request(url, init)
      const { hostname, pathname } = new URL(url)
      if (hostname !== host) return new Response(null, { status: 400 })
      if (pathname !== '/') {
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

    await import('../../../scripts/smoke.mjs')
    const drain = `POST /api/test-tenants/${tenant_id}/drain`
    expect(requests).toEqual(['GET /', 'GET /api/health 200', 'GET /api/console 200', `${drain} 202`, `${drain} 200`])
    expect(await pendingJobs(db, tenant_id)).toBe(0)
    expect(await db.selectFrom('interactions').select('event_id').where('tenant_id', '=', tenant_id).execute()).toEqual(
      [{ event_id: 'smoke' }],
    )
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    await db.destroy()
  }
})
