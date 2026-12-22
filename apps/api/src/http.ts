import { InputError } from '@blotato/contracts'
import { log, type Settings } from '@blotato/contracts/settings'
import type { Database } from '@blotato/database'
import { Hono } from 'hono'
import { consoleRoutes, conversationRoutes } from './routes/console.ts'
import { healthRoutes } from './routes/health.ts'
import { instagramRoutes } from './routes/instagram.ts'
import { sandboxRoutes } from './routes/sandbox.ts'
import { testTenantRoutes } from './routes/test-tenants.ts'

export type WithDatabase = <T>(run: (db: Database) => Promise<T>) => Promise<T>
type Bindings = {
  settings: Settings
  withDatabase: WithDatabase
  withConsole: WithDatabase
  consoleAllowed: boolean
  drain: (tenantId: string) => Promise<Response>
  wake: () => void
}

export type ApiEnv = { Bindings: Bindings }

export const api = new Hono<ApiEnv>().basePath('/api')
api.notFound((c) => c.body(null, 404))
api.onError((error, c) => {
  if (error instanceof InputError) return c.json({ error: error.message }, 400)
  log('api.request_failed', { status: error.name })
  return c.body(null, 500)
})

api.route('/health', healthRoutes)
api.route('/instagram', instagramRoutes)
api.route('/sandbox', sandboxRoutes)
api.route('/console', consoleRoutes)
api.route('/conversations', conversationRoutes)
api.route('/test-tenants', testTenantRoutes)
