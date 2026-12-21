import { createServer, type IncomingMessage } from 'node:http'
import { arrayBuffer } from 'node:stream/consumers'
import { fileURLToPath } from 'node:url'
import { log, type Settings } from '@bloatato/contracts/settings'
import { database } from '@bloatato/database/local'
import { drainTestTenant, runJobs } from '@bloatato/worker/jobs'
import { startRecovery } from '@bloatato/worker/recovery'
import { handleConsoleRequest, handleTestDrain, health, webhook } from './http.ts'

export async function route(message: IncomingMessage, get = database, env = process.env as Settings) {
  const path = message.url?.split('?', 1)[0]
  const method = message.method
  const headers = new Headers()
  for (let i = 0; i < message.rawHeaders.length; i += 2) {
    headers.append(message.rawHeaders[i], message.rawHeaders[i + 1])
  }
  if (path?.startsWith('/api/test-tenants/'))
    return handleTestDrain(path, method, headers, env, async (id) => drainTestTenant(await get(), id))
  if (path !== '/api/console' && path !== '/api/instagram' && path !== '/api/health')
    return new Response(null, { status: 404 })
  if (method !== 'GET' && (method !== 'POST' || path === '/api/health')) {
    return new Response(null, { status: 405, headers: { Allow: path === '/api/health' ? 'GET' : 'GET, POST' } })
  }
  if (path === '/api/health') return health(get)

  const request = new Request(`http://127.0.0.1${message.url}`, {
    method,
    headers,
    body: method === 'POST' ? await arrayBuffer(message) : undefined,
  })
  if (path === '/api/console') return handleConsoleRequest(request, await get())
  return webhook(request, env, get, () => {
    // The inbox is durable. Let Node write the acknowledgement before draining it.
    setImmediate(() => {
      get()
        .then((db) => runJobs(db, env, false))
        .catch(() => log('jobs.wakeup_failed'))
    })
  })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.API_PORT ?? 3001)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid API_PORT')
  createServer(async (request, response) => {
    try {
      const result = await route(request)
      const bytes = new Uint8Array(await result.arrayBuffer())
      response.writeHead(result.status, Object.fromEntries(result.headers)).end(bytes)
    } catch {
      log('api.request_failed')
      response.writeHead(500).end()
    }
  }).listen(port, '127.0.0.1', () => {
    log('api.listening', { status: `http://127.0.0.1:${port}` })
    if (process.env.INSTAGRAM_TOKENS || process.env.INSTAGRAM_HISTORY_TOKENS) startRecovery()
  })
}
