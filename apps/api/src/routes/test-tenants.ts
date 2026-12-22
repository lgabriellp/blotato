import { Buffer } from 'node:buffer'
import { createHash, timingSafeEqual } from 'node:crypto'
import { testTenantId } from '@bloatato/contracts'
import { Hono } from 'hono'
import type { ApiEnv } from '../http.ts'
import { consoleOnly } from '../middleware.ts'

export const testTenantRoutes = new Hono<ApiEnv>()
const drainPath = '/:id/drain'
testTenantRoutes.use(drainPath, consoleOnly, async (c, next) => {
  const tenant = testTenantId.safeParse(c.req.param('id'))
  const hash = c.env.settings.SMOKE_TOKEN_HASH
  if (!tenant.success || !hash || !/^[0-9a-f]{64}$/i.test(hash)) return c.notFound()
  if (c.req.method !== 'POST') return c.body(null, 405, { Allow: 'POST' })
  const token = /^Bearer ([^\s,]+)$/i.exec(c.req.header('authorization') ?? '')?.[1]
  if (!token || !timingSafeEqual(createHash('sha256').update(token).digest(), Buffer.from(hash, 'hex')))
    return c.body(null, 401, { 'WWW-Authenticate': 'Bearer' })
  return next()
})
testTenantRoutes.post(drainPath, (c) => c.env.drain(c.req.param('id')))
