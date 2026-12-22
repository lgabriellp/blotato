import type { MiddlewareHandler } from 'hono'
import type { ApiEnv } from './http.ts'

export const consoleOnly: MiddlewareHandler<ApiEnv> = async (c, next) => {
  if (c.env.consoleAllowed) return next()
  return c.notFound()
}

export function allowMethods(...methods: string[]): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    // Hono routes HEAD to GET, but our API rejects unlisted methods.
    if (methods.includes(c.req.method)) return next()
    return c.body(null, 405, { Allow: methods.join(', ') })
  }
}

export const readWrite = allowMethods('GET', 'POST')
