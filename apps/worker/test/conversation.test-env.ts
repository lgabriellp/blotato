import type { Sample, Step } from '@bloatato/contracts'
import { commit } from '@bloatato/database'
import { conversations, expireConversations, seedProfile } from '@bloatato/database/fixtures'
import { createGraphDatabase } from '@bloatato/database/graph-fixture'
import { openConsole } from '@bloatato/database/local'
import { enqueueEvents, pendingJobs } from '@bloatato/database/queue'
import { expireWaits } from '@bloatato/database/runtime'
import { type InstagramEvent, instagramGraph } from '@bloatato/instagram'
import { createFakeGraph } from '@bloatato/instagram/testing'
import { random } from '@bloatato/testing/random'
import { afterAll } from 'vitest'
import { processInbox, processOutbox } from '../src/jobs.ts'

const db = await openConsole()
const instagram = await createGraphDatabase()
afterAll(() => db.destroy())
afterAll(() => instagram.destroy())

type Subject = { automation: Awaited<ReturnType<TestEnv['setupAutomation']>> }
type Interaction = { comment: string } | { dm: string }

export class TestEnv {
  async setupAutomation({ steps, approval }: { steps: Step[]; approval: Sample }) {
    const tenantId = random.id()
    const accountId = random.accountId()
    const contactId = random.contactId()
    await seedProfile(db, tenantId, accountId, false)
    const saved = await commit(db, {
      type: 'automation',
      tenant_id: tenantId,
      draft_config: { name: random.text(), cover: 0, steps },
    })
    const key = { tenant_id: tenantId, id: saved.automationId!, revision: 1 }
    await commit(db, { ...key, type: 'approve', runs: [approval] })
    await commit(db, { ...key, type: 'toggle', enabled: true })
    const graph = createFakeGraph(instagram, tenantId, contactId, { accountId })
    return { tenantId, accountId, contactId, graph }
  }

  async receiveComment({ automation, text }: Subject & { text: string }) {
    const { accountId, contactId } = automation
    const event = {
      type: 'comment.received' as const,
      accountId,
      contactId,
      eventId: random.eventId(),
      mediaId: random.id(),
      text,
      occurredAt: Date.now(),
    }
    await this.processInteraction({ automation, event })
    return event
  }

  async receiveDm({ automation, text }: Subject & { text: string }) {
    const { accountId, contactId } = automation
    const event = {
      type: 'dm.received' as const,
      accountId,
      contactId,
      eventId: random.eventId(),
      text,
      occurredAt: Date.now(),
    }
    await this.processInteraction({ automation, event })
    return event
  }

  private indexes: (number | undefined)[] = []

  async performInteractions({ automation, interactions }: Subject & { interactions: readonly Interaction[] }) {
    const receive = (interaction: Interaction) => {
      if ('comment' in interaction) return this.receiveComment({ automation, text: interaction.comment })
      return this.receiveDm({ automation, text: interaction.dm })
    }
    this.indexes = []
    for (const interaction of interactions) {
      await receive(interaction)
      this.indexes.push(await this.getStepIndex({ automation }))
    }
  }

  getStepIndexes() {
    return this.indexes
  }

  async expireConversations({ automation }: Subject) {
    await expireConversations(db, automation.tenantId)
    await expireWaits(db, automation.tenantId)
  }

  async redeliverComment({
    automation,
    comment,
  }: Subject & { comment: Extract<InstagramEvent, { type: 'comment.received' }> }) {
    await this.processInteraction({ automation, event: comment })
  }

  async redeliverDm({ automation, dm }: Subject & { dm: Extract<InstagramEvent, { type: 'dm.received' }> }) {
    await this.processInteraction({ automation, event: dm })
  }

  private async processInteraction({ automation, event }: Subject & { event: InstagramEvent }) {
    const { tenantId, graph } = automation
    const client = instagramGraph(event.accountId, 'test-token', graph.request)
    if ((await enqueueEvents(db, [event])) !== 1) throw new Error('Expected one queued interaction')
    if (!(await processInbox(db, tenantId))) throw new Error('Missing incoming interaction')
    while (await processOutbox(db, () => client, tenantId)) {
      // Each confirmed delivery can schedule the next automatic response.
    }
    if (await pendingJobs(db, tenantId)) throw new Error('Interaction left unfinished work')
  }

  async getStepIndex({ automation, openedBy }: Subject & { openedBy?: InstagramEvent }) {
    const rows = await conversations(db, automation.tenantId)
    if (openedBy) return rows.find((row) => row.event_id === openedBy.eventId)?.step_index
    if (rows.length > 1) throw new Error('Specify which interaction opened the conversation')
    return rows[0]?.step_index
  }

  async getConversationIds({ automation }: Subject) {
    return (await conversations(db, automation.tenantId)).map((row) => row.id).toSorted()
  }

  async getSentDms({ automation }: Subject) {
    const deliveries = await automation.graph.deliveries()
    return deliveries.filter((row) => row.path.endsWith('/messages')).map((row) => row.body.message)
  }

  async getPublicReplies({ automation }: Subject) {
    const deliveries = await automation.graph.deliveries()
    return deliveries.filter((row) => row.path.endsWith('/replies')).map((row) => row.body.message)
  }
}
