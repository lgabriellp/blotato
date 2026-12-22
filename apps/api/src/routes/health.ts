import { Hono } from 'hono'
import type { ApiEnv } from '../http.ts'
import { allowMethods } from '../middleware.ts'
import { ready } from '../request.ts'

export const healthRoutes = new Hono<ApiEnv>()
healthRoutes.use('/', allowMethods('GET'))
healthRoutes.get('/', async (c) => {
  const headers = { 'Cache-Control': 'no-store' }
  if (await ready(c.env.withDatabase)) return Response.json({ status: 'ok' }, { headers })
  return Response.json({ status: 'unavailable' }, { status: 503, headers })
})
