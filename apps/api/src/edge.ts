import { log, type Settings } from '@blotato/contracts/settings'
import { type Env, withDatabase } from '@blotato/database/connection'
import { api } from './http.ts'

type Bindings = Env &
  Settings & {
    CONSOLE_HOST?: string
    CONSOLE_ALIAS?: string
    CONSOLE_DB?: Env['DB']
    CONSOLE_DATABASE_URL?: string
    JOBS: { fetch: (url: string, init: RequestInit) => Promise<Response> }
  }
export default {
  async fetch(request: Request, env: Bindings, ctx: { waitUntil: (work: Promise<unknown>) => void }) {
    const host = new URL(request.url).hostname
    return api.fetch(request, {
      settings: env,
      withDatabase: (run) => withDatabase(env, run),
      withConsole: (run) => withDatabase({ DB: env.CONSOLE_DB, DATABASE_URL: env.CONSOLE_DATABASE_URL }, run),
      consoleAllowed: host === env.CONSOLE_HOST || host === env.CONSOLE_ALIAS,
      drain: (id) => env.JOBS.fetch(`https://internal/test-tenants/${id}/drain`, { method: 'POST' }),
      wake() {
        ctx.waitUntil(
          env.JOBS.fetch('https://internal/drain', { method: 'POST' })
            .then((response) => {
              if (!response.ok) log('jobs.wakeup_failed')
            })
            .catch(() => log('jobs.wakeup_failed')),
        )
      },
    })
  },
}
