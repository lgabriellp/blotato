import { type ContactId, type EventId, random } from '@bloatato/testing/random'
import { afterAll, beforeAll, vi } from 'vitest'
import { createFakeGraph } from '../src/fake-instagram.ts'
import { instagramEvents, instagramGraph } from '../src/instagram.ts'
import { graphStore } from './graph.ts'

const db = graphStore()

beforeAll(() => {
  vi.stubGlobal('fetch', () => {
    throw new Error('Network disabled in tests')
  })
})

afterAll(() => vi.unstubAllGlobals())

type Account = { accountId: string; contactId: ContactId }

export class TestEnv {
  private tenant!: ReturnType<typeof createTenant>
  private events: ReturnType<typeof instagramEvents> = []
  private error: unknown
  private receipt?: Awaited<ReturnType<ReturnType<typeof instagramGraph>['sendMessage']>>
  private replyId?: string
  setupTenant(account?: Account) {
    this.tenant = createTenant(account)
  }
  setupTransport({ status, disconnect = false, body }: { status?: number; disconnect?: boolean; body?: object }) {
    const { request, accountId } = this.tenant
    this.tenant.client = instagramGraph(accountId, 'test-token', async (...args) => {
      if (status) return new Response('', { status })
      const response = await request(...args)
      if (disconnect) throw new Error('Connection lost')
      if (body) return Response.json(body)
      return response
    })
  }
  parseWebhook({ payload }: { payload: unknown }) {
    this.events = instagramEvents(payload)
  }
  async replyToComment({ commentId, text }: { commentId: EventId; text: string }) {
    this.replyId = await this.tenant.client.replyToComment(commentId, text)
  }
  async sendPrivateReply({ commentId, text }: { commentId: EventId; text: string }) {
    this.receipt = await this.tenant.client.sendPrivateReply(commentId, text)
    return this.receipt
  }
  async sendDm({ text, recipientId }: { text: string; recipientId: string }) {
    this.receipt = await this.tenant.client.sendMessage(recipientId, text)
  }
  async captureFailure({ operation }: { operation: Promise<unknown> }) {
    this.error = undefined
    try {
      await operation
    } catch (error) {
      this.error = error
    }
  }
  getContactId() {
    return this.tenant.contactId
  }
  getReceipt() {
    return this.receipt
  }
  getReplyId() {
    return this.replyId
  }
  getEvents() {
    return this.events
  }
  getIdentities() {
    return this.events.map((e) => [e.accountId, e.eventId])
  }
  getDeliveries() {
    return this.tenant.deliveries()
  }
  async getRequests() {
    return (await this.getDeliveries()).map(({ path, body }) => ({ path, body }))
  }
  getError() {
    return this.error
  }
  async sendPrivateReplies({ replies }: { replies: { commentId: EventId; text: string }[] }) {
    this.tenants = replies.map(() => createTenant())
    await Promise.all(
      this.tenants.map(({ client }, i) => client.sendPrivateReply(replies[i].commentId, replies[i].text)),
    )
  }
  private tenants: ReturnType<typeof createTenant>[] = []
  getTenantDeliveries({ index }: { index: number }) {
    return this.tenants[index].deliveries()
  }
  getParser({ payload }: { payload: unknown }) {
    return () => instagramEvents(payload)
  }
}
function createTenant(
  { accountId, contactId }: Account = { accountId: random.accountId(), contactId: random.contactId() },
) {
  const { request, deliveries } = createFakeGraph(db, random.id(), contactId)
  return { accountId, contactId, request, deliveries, client: instagramGraph(accountId, 'test-token', request) }
}
