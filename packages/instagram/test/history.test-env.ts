import { type ContactId, random } from '@bloatato/testing/random'
import { createFakeGraph } from '../src/fake-instagram.ts'
import { instagramGraph } from '../src/instagram.ts'
import { graphStore } from './graph.ts'

const db = graphStore()

export function historyFixture() {
  const contactId = random.contactId()
  const accountId = random.accountId()
  const attemptedAt = new Date('2026-05-05T12:00:00.567Z')
  const timestamp = '2026-05-05T12:00:00+0000'
  const comment = { type: 'comment.send', commentId: random.eventId(), text: 'Sent!', attemptedAt } as const
  const prompt = { type: 'dm.send', contactId, text: 'Your email?', attemptedAt } as const
  const reply = { id: random.eventId(), from: { id: accountId }, text: comment.text, timestamp }
  const threadId = random.id()
  const outgoing = {
    id: random.eventId(),
    from: { id: accountId },
    to: { data: [{ id: contactId }] },
    message: prompt.text,
    created_time: timestamp,
  }

  const conversation = { data: [{ id: threadId }] }
  const messages = {
    id: threadId,
    messages: { data: [{ id: outgoing.id, created_time: attemptedAt.getTime() - 567 }] },
  }

  return { comment, conversation, messages, outgoing, prompt, reply, contactId, accountId }
}
type History = ReturnType<typeof historyFixture>
export class TestEnv {
  private graph!: ReturnType<typeof createFakeGraph>
  private readonly requests: URL[] = []
  private readonly responses: unknown[] = []
  private client!: ReturnType<typeof instagramGraph>
  setupHistory({ responses, accountId, contactId }: { responses: unknown[]; accountId: string; contactId: ContactId }) {
    this.responses.push(...responses)
    this.graph = createFakeGraph(db, random.id(), contactId)
    this.client = instagramGraph(accountId, 'test-token', async (input, init) => {
      const req = new Request(input, init)
      const url = new URL(req.url)
      if (req.method === 'POST') return this.graph.request(req)
      if (
        req.method !== 'GET' ||
        url.origin !== 'https://graph.instagram.com' ||
        req.headers.get('authorization') !== 'Bearer test-token'
      )
        throw new Error('Unexpected Graph history request')
      this.requests.push(url)
      return Response.json(this.responses.shift())
    })
  }
  private readonly results: Awaited<ReturnType<typeof this.client.lookupDelivery>>[] = []

  async lookup({ delivery }: { delivery: History['comment'] | History['prompt'] }) {
    this.results.push(await this.client.lookupDelivery(delivery))
  }
  getResults() {
    return this.results
  }
  getPaths() {
    return this.requests.map((url) => url.pathname)
  }
  getParameter({ request, name }: { request: number; name: string }) {
    return this.requests[request].searchParams.get(name)
  }
  getDeliveries() {
    return this.graph.deliveries()
  }
}
