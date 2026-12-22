import { conversationsQuery } from '@blotato/contracts'
import { commit, readConsole } from '@blotato/database'
import { conversationHistory } from '@blotato/database/conversations'
import { Hono } from 'hono'
import type { ApiEnv } from '../http.ts'
import { allowMethods, consoleOnly, readWrite } from '../middleware.ts'
import { readJson } from '../request.ts'

export const conversationRoutes = new Hono<ApiEnv>()
conversationRoutes.use('/', consoleOnly, allowMethods('GET'))
conversationRoutes.get('/', async (c) => {
  const query = conversationsQuery.safeParse(c.req.query())
  if (!query.success) return c.body(null, 400)
  const { tenant_id, include_tests } = query.data
  const items = await c.env.withConsole((db) => conversationHistory(db, tenant_id, include_tests === 'true'))
  return c.json(items, 200, { 'Cache-Control': 'no-store' })
})

export const consoleRoutes = new Hono<ApiEnv>()
consoleRoutes.use('/', consoleOnly, readWrite)
consoleRoutes.get('/', async (c) => {
  return c.json(await c.env.withConsole(readConsole), 200, { 'Cache-Control': 'no-store' })
})
consoleRoutes.post('/', async (c) => {
  if (c.req.header('content-type')?.split(';')[0] !== 'application/json')
    return c.json({ error: 'Expected JSON.' }, 415)
  const change = readJson(await c.req.text(), 'Expected valid JSON.')
  return c.json(await c.env.withConsole((db) => commit(db, change)))
})
