import type { Config, Sample, Step, Trigger } from '@blotato/contracts'
import { conflicts, newAutomation } from '@blotato/domain/review'
import { simulate } from '@blotato/domain/simulation'
import { pricingConfig as draft_config, type pricingEvents } from '@blotato/testing/pricing'
import { type ContactId, type EventId, random } from '@blotato/testing/random'
import { sql } from 'kysely'
import { afterAll } from 'vitest'
import { commit, readConsole } from '../src/database.ts'
import { openConsole } from '../src/local.ts'
import { claimAction, expireWaits, finishAction, linkInstagramAccount, receiveEvent } from '../src/runtime.ts'

const db = await openConsole()
afterAll(() => db.destroy())

const activation = '2024-05-18T11:30:00.000Z'
type TestTenant = Awaited<ReturnType<typeof newTenant>>

type Events = ReturnType<typeof pricingEvents>
export class TestEnv {
  private tenant!: Awaited<ReturnType<typeof newTenant>>
  async setupTenant() {
    this.tenant = await newTenant()
  }
  async getStoredProfile({ tenantId }: { tenantId: string }) {
    return (await readConsole(db)).tenants.find((t) => t.tenant_id === tenantId)
  }
  async getProfileAutomations({ tenantId }: { tenantId: string }) {
    return (await readConsole(db)).automations.filter((a) => a.tenant_id === tenantId)
  }
  private writes: PromiseSettledResult<Awaited<ReturnType<typeof commit>>>[] = []
  async applyConcurrently({ changes }: { changes: object[] }) {
    this.writes = await Promise.allSettled(
      changes.map((change) => commit(db, { tenant_id: this.tenant.tenant_id, ...change })),
    )
  }
  getAcceptedEdits() {
    return this.writes.filter((row) => row.status === 'fulfilled')
  }
  getStaleWriter() {
    return this.writes.find((row) => row.status === 'rejected')?.reason
  }
  async tryPayload({ payload }: { payload: unknown }) {
    this.error = await rejection(commit(db, payload))
  }
  async setupStoredAutomation({ id, draft, approvedAt }: { id: string; draft: Config; approvedAt: string }) {
    await db
      .insertInto('automations')
      .values({
        ...newAutomation(this.tenant.tenant_id, draft),
        id,
        approved_at: approvedAt,
      })
      .execute()
  }
  getTimeline() {
    return db
      .selectFrom('interactions')
      .select(['event_id', 'conversation_id', 'step_index', 'outcome'])
      .where('tenant_id', '=', this.tenant.tenant_id)
      .orderBy('event_id')
      .execute()
  }
  getProfile() {
    return this.tenant
  }
  async createProfile({ linked = true }: { linked?: boolean } = {}) {
    return newTenant(linked)
  }
  private saved!: Awaited<ReturnType<typeof commit>>
  private error: unknown
  async applyChange({ change }: { change: object }) {
    this.saved = await commit(db, { tenant_id: this.tenant.tenant_id, ...change })
    return this.saved
  }
  async tryChange({ change }: { change: object }) {
    this.error = await rejection(this.applyChange({ change }))
  }
  getError() {
    return this.error
  }
  getAutomation({ id }: { id: string }) {
    return this.saved.automations.find((a) => a.id === id)!
  }
  async getStoredAutomation({ id }: { id: string }) {
    return (await readConsole(db)).automations.find((a) => a.id === id)!
  }
  async setEnabledAt({ id, at }: { id: string; at: string }) {
    await db
      .updateTable('automations')
      .set({ enabled_at: at })
      .where('tenant_id', '=', this.tenant.tenant_id)
      .where('id', '=', id)
      .execute()
  }
  async setupAutomation({
    steps,
    approval,
    maxConversationsPerPerson,
  }: {
    steps: Step[]
    approval: Sample
    maxConversationsPerPerson?: number | null
  }) {
    const tenant_id = this.tenant.tenant_id
    const saved = await commit(db, {
      type: 'automation',
      tenant_id,
      draft_config: { name: draft_config.name, cover: draft_config.cover, steps, maxConversationsPerPerson },
    })
    const key = { tenant_id, id: saved.automationId!, revision: 1 }
    await commit(db, { ...key, type: 'approve', runs: [approval] })
    await commit(db, { ...key, type: 'toggle', enabled: true })
    return key
  }
  private simulated!: ReturnType<typeof simulate>
  simulate({ steps, input, replies = [] }: { steps: Step[]; input: string; replies?: string[] }) {
    this.simulated = simulate(this.tenant, steps, input, replies)
  }
  getSimulation() {
    return this.simulated
  }
  private matches!: ReturnType<typeof conflicts>
  checkConflicts({
    items,
    rule,
    exclude,
    input,
  }: {
    items: ReturnType<typeof newAutomation>[]
    rule: Trigger
    exclude?: string
    input?: string
  }) {
    this.matches = conflicts(items, this.tenant.tenant_id, exclude, rule, input)
  }
  getMatches() {
    return this.matches
  }
  createDraft({ tenantId, steps }: { tenantId: string; steps: Step[] }) {
    return newAutomation(tenantId, { ...draft_config, steps })
  }
  private received: Awaited<ReturnType<typeof receive>> = []
  async receiveComment({ comment }: { comment: Events['event'] }) {
    this.received = await receive(this.tenant.tenant_id, comment)
    return this.received[0]
  }
  async receiveComments({ comments }: { comments: Events['event'][] }) {
    this.received = (await Promise.all(comments.map((comment) => receive(this.tenant.tenant_id, comment)))).flat()
  }
  async receiveDm({
    dm,
    copies = 1,
  }: {
    dm: Omit<Events['message'], 'text'> & { text: string; replyTo?: string }
    copies?: number
  }) {
    this.received = (await Promise.all(Array.from({ length: copies }, () => receive(this.tenant.tenant_id, dm)))).flat()
    return this.received[0]
  }
  async tryDm({ dm }: { dm: Omit<Events['message'], 'text'> & { text: string; replyTo?: string } }) {
    this.error = await rejection(this.receiveDm({ dm }))
  }
  getReceived() {
    return this.received
  }

  private claims: NonNullable<Awaited<ReturnType<typeof claimAction>>>[] = []
  private results: NonNullable<Awaited<ReturnType<typeof finishAction>>>[] = []
  async claimDelivery({ run, copies = 1 }: { run: Parameters<typeof actionKey>[0]; copies?: number }) {
    const claims = await Promise.all(Array.from({ length: copies }, () => claimAction(db, actionKey(run))))
    this.claims = claims.filter((claim) => claim !== undefined)
    return this.claims[0]
  }
  getClaims() {
    return this.claims
  }
  getClaim() {
    return this.claims[0]
  }
  async finishDelivery({
    claim,
    result,
    copies = 1,
  }: {
    claim: NonNullable<Awaited<ReturnType<typeof claimAction>>>
    result: Parameters<typeof finishAction>[2]
    copies?: number
  }) {
    const results = await Promise.all(Array.from({ length: copies }, () => finishAction(db, claim, result)))
    this.results = results.filter((row) => row !== undefined)
    return this.results[0]
  }
  getResults() {
    return this.results
  }
  getResult() {
    return this.results[0]
  }
  getConversation({ id }: { id: string }) {
    return db.selectFrom('conversations').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
  }
  async getUpdatedAt({ id }: { id: string }) {
    return (await this.getConversation({ id })).updated_at.getTime()
  }
  getDeliveries({ id }: { id: string }) {
    return db.selectFrom('actions').selectAll().where('conversation_id', '=', id).execute()
  }
  getInteractions() {
    return db.selectFrom('interactions').selectAll().where('tenant_id', '=', this.tenant.tenant_id).execute()
  }
  async getInteraction({ eventId }: { eventId: EventId }) {
    return (await this.getInteractions()).find((r) => r.event_id === eventId)
  }
  async getSerializedHistory() {
    return JSON.stringify(await this.getInteractions())
  }
  async getStepIndex({ id }: { id: string }) {
    return (await this.getConversation({ id })).step_index
  }
  async getRemainingTime({ id }: { id: string }) {
    return (await this.getConversation({ id })).expires_at!.getTime() - Date.now()
  }
  async expireConversation({ id }: { id: string }) {
    await db
      .updateTable('conversations')
      .set({ expires_at: new Date(0) })
      .where('id', '=', id)
      .execute()
  }
  async tryInsertConversation({
    run,
    eventId,
  }: {
    run: Awaited<ReturnType<typeof receive>>[number]
    eventId: EventId
  }) {
    this.error = await rejection(
      db
        .insertInto('conversations')
        .values({ ...run, id: random.id(), event_id: eventId })
        .execute(),
    )
  }
  getCompletedConversations({ contactId }: { contactId: ContactId }) {
    return db
      .selectFrom('conversations')
      .select('id')
      .where('tenant_id', '=', this.tenant.tenant_id)
      .where('contact_id', '=', contactId)
      .where('status', '=', 'completed')
      .execute()
  }

  getConversations() {
    return db
      .selectFrom('conversations')
      .selectAll()
      .where('tenant_id', '=', this.tenant.tenant_id)
      .orderBy('automation_revision')
      .execute()
  }
  async tryDeleteAutomation({ id }: { id: string }) {
    this.error = await rejection(db.deleteFrom('automations').where('id', '=', id).execute())
  }
  async tryUpdateConversation({
    id,
    change,
  }: {
    id: string
    change: { steps: Step[] } | { status: 'running'; step_index: number }
  }) {
    this.error = await rejection(db.updateTable('conversations').set(change).where('id', '=', id).execute())
  }
  async expireWaits() {
    await expireWaits(db, this.tenant.tenant_id)
  }

  async tryReceiveComment({ comment }: { comment: Events['event'] }) {
    this.error = await rejection(receiveEvent(db, comment))
  }
  async trySetAccount({ accountId }: { accountId: string | null }) {
    this.error = await rejection(
      db
        .updateTable('tenants')
        .set({ instagram_account_id: accountId })
        .where('tenant_id', '=', this.tenant.tenant_id)
        .execute(),
    )
  }
  async tryLinkAccount({ tenantId, accountId }: { tenantId: string; accountId: string }) {
    this.error = await rejection(linkInstagramAccount(db, tenantId, accountId))
  }
  private violateConstraintsResult!: Awaited<ReturnType<typeof violateConstraints>>
  async violateConstraints(options: Parameters<typeof violateConstraints>[1]) {
    this.violateConstraintsResult = await violateConstraints(this.tenant, options)
  }
  getDuplicateWait = () => this.violateConstraintsResult.duplicateWait
  getMissingOrigin = () => this.violateConstraintsResult.missingOrigin
  getInvalidInteraction = () => this.violateConstraintsResult.invalidInteraction
  getForeignAutomation = () => this.violateConstraintsResult.foreignAutomation
  getInvalidConversations = () => this.violateConstraintsResult.invalidConversations
  getInvalidActions = () => this.violateConstraintsResult.invalidActions
  getInvalidDeliveries = () => this.violateConstraintsResult.invalidDeliveries
  getInvalidArchive = () => this.violateConstraintsResult.invalidArchive
  getStatus = () => this.violateConstraintsResult.status
  getTables = () => this.violateConstraintsResult.tables
  getAuditColumns = () => this.violateConstraintsResult.timestamps
  getObsoleteColumns = () => this.violateConstraintsResult.obsoleteColumns
  getIndexes = () => this.violateConstraintsResult.indexes
}

async function newTenant(linked = true) {
  const handle = random.username()
  const { tenant_id } = await commit(db, { type: 'tenant', name: 'Shop', handle })
  if (linked) await linkInstagramAccount(db, tenant_id, `account-${tenant_id}`)
  return { tenant_id, name: 'Shop', handle }
}

async function rejection(operation: Promise<unknown>) {
  try {
    await operation
  } catch (error) {
    if (error instanceof Error) return error
    throw error
  }
  throw new Error('Expected the operation to reject')
}

async function violateConstraints(
  tenant: TestTenant,
  {
    id,
    run,
    stepNames,
  }: {
    id: string
    run: NonNullable<Awaited<ReturnType<typeof finishAction>>>
    stepNames: { receiveComment: number; waitForEmailDm: number; sendLinkDm: number; completed: number }
  },
) {
  const invalidConversations = []
  const invalidActions = []
  const invalidDeliveries = []
  const timestamps = []
  const obsoleteColumns = []

  const { tenant_id } = tenant
  const copy = { ...run, id: random.id(), event_id: random.eventId() }
  const duplicateWait = await rejection(db.insertInto('conversations').values(copy).execute())
  const missingOrigin = await rejection(
    db
      .insertInto('conversations')
      .values({ ...copy, contact_id: random.contactId() })
      .execute(),
  )
  const invalidInteraction = await rejection(
    db
      .insertInto('interactions')
      .values({ tenant_id, event_id: random.eventId(), event_type: sql<never>`'message.received'`, occurred_at: null })
      .execute(),
  )
  const other = await newTenant()
  const foreignAutomation = await rejection(
    db
      .insertInto('conversations')
      .values({ ...copy, tenant_id: other.tenant_id })
      .execute(),
  )
  for (const change of [
    { expires_at: null },
    { step_index: stepNames.sendLinkDm },
    { status: 'completed' as const },
    { status: sql<never>`'bad'` },
  ]) {
    invalidConversations.push(
      await rejection(db.updateTable('conversations').set(change).where('id', '=', run.id).execute()),
    )
  }
  for (const change of [
    { attempts: -1 },
    { attempts: 5 },
    { step_index: -1 },
    { status: sql<never>`'bad'` },
    { result_id: ' ' },
  ]) {
    invalidActions.push(
      await rejection(db.updateTable('actions').set(change).where('conversation_id', '=', run.id).execute()),
    )
  }
  const delivery = {
    tenant_id,
    conversation_id: run.id,
    step_index: stepNames.sendLinkDm,
    status: 'pending' as const,
    attempts: 0,
    result_id: null,
  }
  for (const invalid of [
    { step_index: stepNames.receiveComment },
    { step_index: stepNames.waitForEmailDm },
    { step_index: stepNames.completed },
    { attempts: 4 },
    { result_id: 'impossible' },
    { status: 'sending' as const },
    { status: 'accepted' as const, result_id: 'impossible' },
  ]) {
    invalidDeliveries.push(
      await rejection(
        db
          .insertInto('actions')
          .values({ ...delivery, ...invalid })
          .execute(),
      ),
    )
  }
  const invalidArchive = await rejection(
    db.updateTable('automations').set({ archived_at: activation }).where('id', '=', id).execute(),
  )
  const result = await db.selectFrom('conversations').selectAll().where('id', '=', run.id).executeTakeFirstOrThrow()
  const observedStatus = result.status
  const tables = await sql<{
    table_name: string
    columns: string[]
  }>`select table_name, array_agg(column_name::text) as columns
    from information_schema.columns where table_schema='public' group by table_name order by table_name`.execute(db)
  const observedTables = tables.rows.map((t) => t.table_name)
  for (const table of tables.rows) {
    if (!table.table_name.startsWith('kysely_')) timestamps.push(table.columns)
  }
  for (const { columns } of tables.rows) {
    for (const obsolete of [
      'account_id',
      'sender_id',
      'config',
      'last_attempt_at',
      'receipt',
      'cursor',
      'wait_until',
      'state',
    ]) {
      if (columns.includes(obsolete)) obsoleteColumns.push(obsolete)
    }
  }
  const indexes = await sql<{
    indexname: string
  }>`select indexname from pg_indexes where tablename='conversations'`.execute(db)
  const observedIndexes = indexes.rows.map((r) => r.indexname)

  return {
    duplicateWait,
    missingOrigin,
    invalidInteraction,
    foreignAutomation,
    invalidConversations,
    invalidActions,
    invalidDeliveries,
    invalidArchive,
    status: observedStatus,
    tables: observedTables,
    timestamps,
    obsoleteColumns,
    indexes: observedIndexes,
  }
}

function receive(tenant_id: string, input: Parameters<typeof receiveEvent>[1]) {
  return receiveEvent(db, { ...input, accountId: `account-${tenant_id}` })
}

function actionKey(run: { tenant_id: string; id: string; step_index: number }) {
  return { tenant_id: run.tenant_id, conversation_id: run.id, step_index: run.step_index }
}

export { activation }
