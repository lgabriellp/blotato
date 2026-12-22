import { usageEvents } from './ui/usage.ts'

const usagePath = '/api/usage/'

type Env = {
  API: { fetch(request: Request): Promise<Response> }
  USAGE: { writeDataPoint(point: { blobs: string[] }): void }
}

function recordUsage(request: Request, url: URL, env: Env) {
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } })
  if (request.headers.get('Origin') !== url.origin) return new Response(null, { status: 403 })
  const event = usageEvents.find((name) => usagePath + name === url.pathname)
  if (!event || url.search || (request.body && request.headers.get('Content-Length') !== '0'))
    return new Response(null, { status: 400 })
  env.USAGE.writeDataPoint({ blobs: [event] })
  return new Response(null, { status: 204 })
}

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url)
    if (url.pathname.startsWith(usagePath)) return recordUsage(request, url, env)
    if (!url.pathname.startsWith('/api/')) return new Response(null, { status: 404 })
    // Preserve the public hostname, verification query and signed webhook body.
    return env.API.fetch(request)
  },
}
