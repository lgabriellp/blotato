import { fileURLToPath } from 'node:url'
import { log, type Settings } from '@bloatato/contracts/settings'
import { database } from '@bloatato/database/local'
import { drainTestTenant, runJobs } from '@bloatato/worker/jobs'
import { startRecovery } from '@bloatato/worker/recovery'
import { serve } from '@hono/node-server'
import { api, type WithDatabase } from './http.ts'

function localDatabase() {
  return database(process.env.DATABASE_URL, process.env.PGLITE_DIR)
}

export function localApi(get = localDatabase, settings = process.env as Settings) {
  const withDatabase: WithDatabase = async (run) => run(await get())
  return (request: Request) =>
    api.fetch(request, {
      settings,
      withDatabase,
      withConsole: withDatabase,
      consoleAllowed: true,
      drain: (id) => withDatabase((db) => drainTestTenant(db, id)),
      wake() {
        // Let Node write the acknowledgement before draining the durable inbox.
        setImmediate(() => {
          withDatabase((db) => runJobs(db, settings, false)).catch(() => log('jobs.wakeup_failed'))
        })
      },
    })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.API_PORT ?? 3001)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid API_PORT')
  serve({ fetch: localApi(), hostname: '127.0.0.1', port, overrideGlobalObjects: false }, () => {
    log('api.listening', { status: `http://127.0.0.1:${port}` })
    if (process.env.INSTAGRAM_TOKENS || process.env.INSTAGRAM_HISTORY_TOKENS)
      startRecovery(localDatabase, process.env as Settings)
  })
}
