import { log, type Settings } from '@bloatato/contracts/settings'
import { type Env, withDatabase } from '@bloatato/database/connection'
import { handleConsoleRequest, handleTestDrain, health, webhook } from './http.ts'

type Bindings = Env &
  Settings & {
    CONSOLE_HOST?: string
    CONSOLE_DB?: Env['DB']
    CONSOLE_DATABASE_URL?: string
    JOBS: { fetch: (url: string, init: RequestInit) => Promise<Response> }
  }
export default {
  async fetch(request: Request, env: Bindings, ctx: { waitUntil: (work: Promise<unknown>) => void }) {
    const { hostname, pathname: path } = new URL(request.url)
    // The public console and the authenticated smoke route share the configured hostname.
    const testDrain = path.startsWith('/api/test-tenants/')
    if ((path === '/api/console' || testDrain) && hostname !== env.CONSOLE_HOST)
      return new Response(null, { status: 404 })
    if (testDrain)
      return handleTestDrain(path, request.method, request.headers, env, (id) =>
        env.JOBS.fetch(`https://internal/test-tenants/${id}/drain`, { method: 'POST' }),
      )
    if (path === '/api/health')
      return withDatabase(env, (db) => health(async () => db)).catch(() =>
        Response.json({ status: 'unavailable' }, { status: 503 }),
      )
    if (path === '/api/console')
      return withDatabase({ DB: env.CONSOLE_DB, DATABASE_URL: env.CONSOLE_DATABASE_URL }, (db) =>
        handleConsoleRequest(request, db),
      )
    if (path !== '/api/instagram') return new Response(null, { status: 404 })
    return withDatabase(env, (db) =>
      webhook(
        request,
        env,
        async () => db,
        () => {
          ctx.waitUntil(
            env.JOBS.fetch('https://internal/drain', { method: 'POST' })
              .then((response) => {
                if (!response.ok) log('jobs.wakeup_failed')
              })
              .catch(() => log('jobs.wakeup_failed')),
          )
        },
      ),
    )
  },
}
