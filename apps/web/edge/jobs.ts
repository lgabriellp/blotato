import { runJobs, type Settings } from '../lib/jobs'
import { type Env, withDatabase } from './connection'

export default {
  async fetch(request: Request, env: Env & Settings) {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/drain')
      return new Response(null, { status: 404 })
    await withDatabase(env, (db) => runJobs(db, env, false))
    return new Response(null, { status: 204 })
  },
  async scheduled(_event: unknown, env: Env & Settings) {
    await withDatabase(env, (db) => runJobs(db, env, true))
  },
}
