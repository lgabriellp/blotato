import { createHash, createHmac } from 'node:crypto'
import { once } from 'node:events'
import { interactions, seedProfile } from '@bloatato/database/fixtures'
import { openConsole } from '@bloatato/database/local'
import { pendingJobs, publish } from '@bloatato/database/queue'
import { linkInstagramAccount } from '@bloatato/database/runtime'
import { type EventId, random } from '@bloatato/testing/random'
import { serve } from '@hono/node-server'
import { onTestFinished, vi } from 'vitest'
import { localApi } from '../src/server.ts'

type Settings = NonNullable<Parameters<typeof localApi>[1]>
export class TestEnv {
  private db!: Awaited<ReturnType<typeof openConsole>>
  private response!: Response
  private connection = vi.fn(async () => this.db)
  private api!: ReturnType<typeof localApi>
  private port?: number
  setupDatabaseFailure({ error }: { error: Error }) {
    this.connection.mockRejectedValue(error)
    this.api = localApi(this.connection, {})
  }
  async setupDatabase({ settings }: { settings: Settings }) {
    this.db = await openConsole()
    onTestFinished(() => this.db.destroy())
    this.api = localApi(this.connection, settings)
  }
  async setupServer() {
    const server = serve({ fetch: this.api, hostname: '127.0.0.1', port: 0, overrideGlobalObjects: false })
    onTestFinished(() => {
      server.close()
    })
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing API port')
    this.port = address.port
  }
  async setupProfile({ tenantId, accountId, test }: { tenantId: string; accountId: string; test: boolean }) {
    await seedProfile(this.db, tenantId, accountId, test)
  }
  async enqueueComment({ tenantId, accountId }: { tenantId: string; accountId: string }) {
    await publish(this.db, 'inbox', {
      tenant_id: tenantId,
      event: {
        accountId,
        type: 'comment.received',
        eventId: random.eventId(),
        mediaId: random.id(),
        contactId: random.contactId(),
        occurredAt: Date.now(),
        text: random.text(),
      },
    })
  }
  async linkAccount({ tenantId, accountId }: { tenantId: string; accountId: string }) {
    await linkInstagramAccount(this.db, tenantId, accountId)
  }
  async drain({ tenantId, token }: { tenantId: string; token: string }) {
    await this.request({
      path: `/api/test-tenants/${tenantId}/drain`,
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    })
  }
  async request({
    path,
    method = 'GET',
    headers,
    body,
  }: {
    path: string
    method?: string
    headers?: Record<string, string>
    body?: string
  }) {
    const bytes = Buffer.from(body ?? '')
    const split = bytes.indexOf('☕') + 1
    const init = {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body:
        body &&
        new ReadableStream({
          start(controller) {
            if (split) controller.enqueue(bytes.subarray(0, split))
            controller.enqueue(bytes.subarray(split))
            controller.close()
          },
        }),
      duplex: 'half',
    }

    if (this.port) {
      this.response = await fetch(`http://127.0.0.1:${this.port}${path}`, init)
      return
    }
    this.response = await this.api(new Request(`http://localhost${path}`, init))
  }
  getDatabaseCalls() {
    return this.connection.mock.calls.length
  }
  getStatus() {
    return this.response.status
  }
  getAllowedMethods() {
    return this.response.headers.get('allow')
  }
  getText() {
    return this.response.clone().text()
  }
  getJson() {
    return this.response.clone().json()
  }
  getPendingJobs({ tenantId }: { tenantId: string }) {
    return pendingJobs(this.db, tenantId)
  }
  getInteractions({ tenantId }: { tenantId: string }) {
    return vi.waitUntil(async () => {
      const rows = await interactions(this.db, tenantId)
      if (rows.length) return rows
    })
  }
}
export function tokenHash(token: string) {
  return createHash('sha256').update(token).digest('hex')
}
export function signedComment({ eventId, account, secret }: { eventId: EventId; account: string; secret: string }) {
  const value = {
    id: eventId,
    from: { id: random.contactId() },
    media: { id: random.id() },
    text: `${random.text()} ☕`,
  }
  const body = JSON.stringify(
    { object: 'instagram', entry: [{ id: account, changes: [{ field: 'comments', value }] }] },
    null,
    2,
  )
  const signature = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`

  return { path: '/api/instagram', method: 'POST', headers: { 'X-Hub-Signature-256': signature }, body }
}
