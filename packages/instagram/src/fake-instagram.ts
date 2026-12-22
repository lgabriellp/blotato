import { expect } from 'vitest'

type Delivery = { id: number; path: string; body: Record<string, unknown> }
type Store = {
  deliveries(tenant: string): Promise<Delivery[]>
  record(tenant: string, path: string, body: Delivery['body']): Promise<{ id: number } | undefined>
}

export function createFakeGraph(
  db: Store,
  tenantId: string,
  commenterId: string,
  { accountId = 'shop', sentAt = new Date() } = {},
) {
  const deliveries = () => db.deliveries(tenantId)

  function recipientId(recipient: { id?: string; comment_id?: string }) {
    if (recipient.comment_id) return commenterId
    return recipient.id
  }

  // One follower and a fixed delivery time per scenario. Read only accepted POSTs.
  async function history({ pathname, searchParams }: URL) {
    const rows = await deliveries()
    const from = { id: accountId }
    if (pathname.endsWith('/replies')) {
      const data = rows
        .filter((row) => row.path === pathname)
        .map(({ id, body }) => ({ id: String(id), from, text: body.message, timestamp: sentAt }))
      return Response.json({ data })
    }
    const messages = rows
      .filter((row) => row.path === `/v27.0/${accountId}/messages`)
      .map(({ id, body }) => {
        const recipient = body.recipient as { id?: string; comment_id?: string }
        const to = { data: [{ id: recipientId(recipient) }] }
        return { id: String(id), created_time: sentAt, from, to, message: (body.message as { text: string }).text }
      })
      .filter((row) => row.to.data[0].id === commenterId)
      .reverse()
    if (pathname === '/v27.0/me/conversations') {
      const found = messages.length && searchParams.get('user_id') === commenterId
      if (!found) return Response.json({ data: [] })
      return Response.json({ data: [{ id: 'thread' }] })
    }
    if (pathname === '/v27.0/thread') {
      const data = messages.map(({ id, created_time }) => ({ id, created_time }))
      return Response.json({ id: 'thread', messages: { data } })
    }
    const message = messages.find(({ id }) => pathname === `/v27.0/${id}`)
    if (message) return Response.json(message)
    return new Response(null, { status: 404 })
  }

  const request: typeof fetch = async (input, init) => {
    const req = new Request(input, init)
    expect(req.headers.get('authorization')).toBe('Bearer test-token')
    expect(req.headers.get('content-type')).toBe('application/json')
    const url = new URL(req.url)
    const { origin, pathname } = url
    expect(origin).toBe('https://graph.instagram.com')
    if (req.method === 'GET') return history(url)
    expect(req.method).toBe('POST')
    const body = await req.json()
    const delivery = await db.record(tenantId, pathname, body)
    if (!delivery) return Response.json({ error: { code: 10 } }, { status: 400 })
    const id = String(delivery.id)
    if (pathname.endsWith('/replies')) return Response.json({ id })
    return Response.json({ message_id: id, recipient_id: body.recipient.id ?? commenterId })
  }

  return { request, deliveries }
}
