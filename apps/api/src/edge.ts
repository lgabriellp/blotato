import { log, type Settings } from '@bloatato/contracts/settings'
import { type Env, withDatabase } from '@bloatato/database/connection'
import { handleConsoleRequest, health, webhook } from './http.ts'

type Bindings = Env &
  Settings & { CONSOLE_HOST?: string; JOBS: { fetch: (url: string, init: RequestInit) => Promise<Response> } }
export default {
  async fetch(request: Request, env: Bindings, ctx: { waitUntil: (work: Promise<unknown>) => void }) {
    const { hostname, pathname: path } = new URL(request.url)
    // Only the hostname protected by Cloudflare Access may reach the admin API.
    if (path === '/api/console' && hostname !== env.CONSOLE_HOST) return new Response(null, { status: 404 })
    if (path === '/api/health')
      return withDatabase(env, (db) => health(async () => db)).catch(() =>
        Response.json({ status: 'unavailable' }, { status: 503 }),
      )
    if (path === '/api/console') return withDatabase(env, (db) => handleConsoleRequest(request, db))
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
