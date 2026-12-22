import type { ConfigInput, Sample } from '@bloatato/contracts'
import { type ContactId, random } from '@bloatato/testing/random'
import { sql } from 'kysely'
import { afterAll } from 'vitest'
import { commit, readConsole } from '../src/database.ts'
import { openConsole } from '../src/local.ts'
import { claimAction, finishAction, linkInstagramAccount, receiveEvent } from '../src/runtime.ts'

const db = await openConsole()
afterAll(() => db.destroy())

type Edit = { id?: string; revision?: number; config: ConfigInput }
type Input = { contactId: ContactId; text: string }
export class TestEnv {
  private tenant_id!: string
  private error: unknown
  private received: Awaited<ReturnType<typeof receiveEvent>> = []
  private result: Awaited<ReturnType<typeof finishAction>>
  private delivery: Awaited<ReturnType<typeof claimAction>>
  async setupTenant() {
    const { tenant_id } = await commit(db, { type: 'tenant', name: 'North', handle: random.username() })
    await linkInstagramAccount(db, tenant_id, tenant_id)
    this.tenant_id = tenant_id
  }
  async saveAutomation({ id, revision, config }: Edit) {
    const saved = await commit(db, {
      type: 'automation',
      tenant_id: this.tenant_id,
      id,
      revision,
      draft_config: config,
    })
    return saved.automationId!
  }
  async setupAutomation({ approval, ...edit }: Edit & { approval: Sample }) {
    const id = await this.saveAutomation(edit)
    const key = { tenant_id: this.tenant_id, id, revision: (edit.revision ?? 0) + 1 }
    await commit(db, { ...key, type: 'approve', runs: [approval] })
    await commit(db, { ...key, type: 'toggle', enabled: true })
    return id
  }
  async setupLegacyConfig({ id, config }: { id: string; config: ConfigInput }) {
    await db
      .updateTable('automations')
      .set({ draft_config: config })
      .where('tenant_id', '=', this.tenant_id)
      .where('id', '=', id)
      .execute()
  }
  async tryEdit({ id, revision, config, replyDays }: Edit & { replyDays: unknown }) {
    await this.attempt(
      commit(db, {
        type: 'automation',
        tenant_id: this.tenant_id,
        id,
        revision,
        draft_config: { ...config, replyDays },
      }),
    )
  }
  async tryRewrite({ id, days }: { id: string; days: number }) {
    await this.attempt(
      db
        .updateTable('conversations')
        .set({ reply_days: days })
        .where('tenant_id', '=', this.tenant_id)
        .where('id', '=', id)
        .execute(),
    )
  }
  private async attempt(operation: Promise<unknown>) {
    this.error = undefined
    try {
      await operation
    } catch (error) {
      this.error = error
    }
  }
  getError() {
    return this.error
  }
  async getAutomation({ id }: { id: string }) {
    return (await readConsole(db)).automations.find((a) => a.id === id)!
  }
  async receiveComment({ contactId = random.contactId(), text }: { contactId?: ContactId; text: string }) {
    this.received = await receiveEvent(db, {
      type: 'comment.received',
      eventId: random.eventId(),
      mediaId: random.id(),
      accountId: this.tenant_id,
      contactId,
      occurredAt: Date.now(),
      text,
    })
    return this.received[0]
  }
  async receiveDm({ contactId, text }: Input) {
    this.received = await receiveEvent(db, {
      type: 'dm.received',
      eventId: random.eventId(),
      accountId: this.tenant_id,
      contactId,
      occurredAt: Date.now(),
      text,
    })
    return this.received[0]
  }
  getReceived() {
    return this.received
  }
  async deliverDm({ run }: { run: { id: string; step_index: number } }) {
    this.delivery = await claimAction(db, {
      tenant_id: this.tenant_id,
      conversation_id: run.id,
      step_index: run.step_index,
    })
    this.result = await finishAction(db, this.delivery!, { resultId: random.id() })
    return this.result!
  }
  getDeliveredDm() {
    return this.delivery?.step
  }
  getResult() {
    return this.result
  }
  getWindowMs() {
    return this.result!.expires_at!.getTime() - this.result!.updated_at.getTime()
  }
  getConversation({ id }: { id: string }) {
    return db
      .selectFrom('conversations')
      .selectAll()
      .where('tenant_id', '=', this.tenant_id)
      .where('id', '=', id)
      .executeTakeFirst()
  }
  async advanceDeadlines({ days }: { days: number }) {
    await db
      .updateTable('conversations')
      .set({ expires_at: sql<Date>`expires_at - ${days} * interval '1 day'` })
      .where('tenant_id', '=', this.tenant_id)
      .execute()
  }
}
