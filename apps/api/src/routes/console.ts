import { commit, readConsole } from '@bloatato/database'
import { Hono } from 'hono'
import type { ApiEnv } from '../http.ts'
import { consoleOnly, readWrite } from '../middleware.ts'
import { readJson } from '../request.ts'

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
