import type { Settings } from '@bloatato/contracts/settings'
import { type Env, withDatabase } from '@bloatato/database/connection'
import { drainTestTenant, runJobs } from './jobs.ts'

export default {
  async fetch(request: Request, env: Env & Settings) {
    if (request.method !== 'POST') return new Response(null, { status: 404 })
    const path = new URL(request.url).pathname
    const tenant = /^\/test-tenants\/([^/]+)\/drain$/.exec(path)?.[1]
    if (tenant) return withDatabase(env, (db) => drainTestTenant(db, tenant))
    if (path !== '/drain') return new Response(null, { status: 404 })
    await withDatabase(env, (db) => runJobs(db, env, false))
    return new Response(null, { status: 204 })
  },
  async scheduled(_event: unknown, env: Env & Settings) {
    await withDatabase(env, (db) => runJobs(db, env, true))
  },
}
