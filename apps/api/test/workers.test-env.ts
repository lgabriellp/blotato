import { createHash, createHmac } from 'node:crypto'
import { seedProfile } from '@blotato/database/fixtures'
import { openConsole } from '@blotato/database/local'
import { connect } from '@blotato/database/postgres'
import { pendingJobs } from '@blotato/database/queue'
import { random } from '@blotato/testing/random'
import { onTestFinished, vi } from 'vitest'
import api from '../src/edge.ts'

vi.mock('@blotato/database/postgres', () => ({ connect: vi.fn() }))

const connections = new Map<string, Awaited<ReturnType<typeof openConsole>>>()
vi.mocked(connect).mockImplementation((url) => {
  const db = connections.get(url)
  if (!db) throw new Error('Unexpected database connection')
  return db
})

export class TestEnv {
  private connection!: Awaited<ReturnType<typeof openTestConnection>>
  private response!: Response
  private jobs = vi.fn()
  private ctx = { waitUntil: vi.fn() }
  private settings: Parameters<typeof api.fetch>[1] = { JOBS: { fetch: this.jobs } }
  async setupDatabase() {
    this.connection = await openTestConnection()
    onTestFinished(this.connection.destroy)
    this.settings.DB = this.connection.DB
    this.settings.CONSOLE_DB = this.connection.DB
  }
  setupHost({ host, alias }: { host: string; alias?: string }) {
    this.settings.CONSOLE_HOST = host
    this.settings.CONSOLE_ALIAS = alias
  }
  async setupTestProfile({ tenantId, accountId }: { tenantId: string; accountId: string }) {
    await seedProfile(this.connection.db, tenantId, accountId, true)
  }
  setupDrain({ token, response }: { token: string; response: Response }) {
    this.settings.SMOKE_TOKEN_HASH = createHash('sha256').update(token).digest('hex')
    this.jobs.mockResolvedValue(response)
  }
  async request({
    path,
    host = 'example.org',
    method = 'GET',
    body,
    headers,
  }: {
    path: string
    host?: string
    method?: string
    body?: string
    headers?: Record<string, string>
  }) {
    const request = new Request(`https://${host}${path}`, { method, headers, body })
    this.response = await api.fetch(request, this.settings, this.ctx)
  }
  async sendSignedCommentWebhook({
    accountId,
    secret,
    verifyToken,
  }: {
    accountId: string
    secret: string
    verifyToken: string
  }) {
    this.settings.INSTAGRAM_APP_SECRET = secret
    this.settings.INSTAGRAM_VERIFY_TOKEN = verifyToken
    const value = {
      id: random.eventId(),
      from: { id: random.contactId() },
      media: { id: random.id() },
      text: random.text(),
    }
    const body = JSON.stringify({
      object: 'instagram',
      entry: [{ id: accountId, changes: [{ field: 'comments', value }] }],
    })
    const signature = createHmac('sha256', secret).update(body).digest('hex')

    await this.request({
      path: '/api/instagram',
      method: 'POST',
      headers: { 'X-Hub-Signature-256': `sha256=${signature}` },
      body,
    })
  }
  getStatus() {
    return this.response.status
  }
  getAllow() {
    return this.response.headers.get('Allow')
  }
  getDispatches() {
    return this.jobs.mock.calls
  }
  getConnections() {
    return vi.mocked(connect).mock.calls.filter(([url]) => url === this.connection.DB.connectionString)
  }
  getDbConnection() {
    return this.connection.DB.connectionString
  }
  getCloseCount() {
    return this.connection.close.mock.calls.length
  }
  getPendingJobs({ tenantId }: { tenantId: string }) {
    return pendingJobs(this.connection.db, tenantId)
  }
  getBackgroundTasks() {
    return this.ctx.waitUntil.mock.calls.length
  }
  getResponse() {
    return this.response
  }
}

async function openTestConnection() {
  const connectionString = random.id()
  const db = await openConsole()
  const destroy = db.destroy.bind(db)
  const close = vi.spyOn(db, 'destroy').mockResolvedValue()
  connections.set(connectionString, db)
  return {
    DB: { connectionString },
    db,
    close,
    destroy: () => {
      connections.delete(connectionString)
      return destroy()
    },
  }
}
