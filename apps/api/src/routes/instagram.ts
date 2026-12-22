import { log } from '@bloatato/contracts/settings'
import { Hono } from 'hono'
import type { ApiEnv } from '../http.ts'
import { readWrite } from '../middleware.ts'
import { receiveWebhook } from '../webhook.ts'

type InstagramEnv = ApiEnv & {
  Variables: { instagram: { appSecret: string; verifyToken: string } }
}

export const instagramRoutes = new Hono<InstagramEnv>()
instagramRoutes.use('/', readWrite, async (c, next) => {
  const { INSTAGRAM_APP_SECRET: appSecret, INSTAGRAM_VERIFY_TOKEN: verifyToken } = c.env.settings
  if (!appSecret || !verifyToken) {
    log('instagram.disabled')
    return c.notFound()
  }
  c.set('instagram', { appSecret, verifyToken })
  return next()
})

instagramRoutes.get('/', (c) => {
  const params = c.req.query()
  const challenge = params['hub.challenge']
  if (challenge && params['hub.mode'] === 'subscribe' && params['hub.verify_token'] === c.var.instagram.verifyToken)
    return new Response(challenge)
  return c.body(null, 403)
})

instagramRoutes.post('/', (c) => receiveWebhook(c.req.raw, c.var.instagram.appSecret, c.env.withDatabase, c.env.wake))
