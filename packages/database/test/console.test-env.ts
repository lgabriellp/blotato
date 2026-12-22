import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Sample, Step, Trigger } from '@bloatato/contracts'
import { conflicts, newAutomation } from '@bloatato/domain/review'
import { simulate } from '@bloatato/domain/simulation'
import { dm, incoming, legacy, type pricingEvents } from '@bloatato/testing/pricing'
import { type ContactId, type EventId, random } from '@bloatato/testing/random'
import { PGlite } from '@electric-sql/pglite'
import { sql } from 'kysely'
import { afterAll } from 'vitest'
import { commit, readConsole } from '../src/database.ts'
import { readConfig, type StoredConfig } from '../src/legacy.ts'
import { openConsole } from '../src/local.ts'
import {
  claimAction,
  expireWaits,
  finishAction,
  linkInstagramAccount,
  receiveEvent,
  restorePromptReceipt,
} from '../src/runtime.ts'
import { schema } from '../src/schema.ts'

const db = await openConsole()
afterAll(() => db.destroy())

const draft_config = readConfig(legacy)
const activation = '2024-05-18T11:30:00.000Z'
type TestTenant = Awaited<ReturnType<typeof newTenant>>

type Events = ReturnType<typeof pricingEvents>
export class TestEnv {
  private tenant!: Awaited<ReturnType<typeof newTenant>>
  async setupTenant() {
    this.tenant = await newTenant()
  }
  private upgradeEventIdsResult!: Awaited<ReturnType<typeof upgradeEventIds>>
  async upgradeEventIds(events: Events) {
    this.upgradeEventIdsResult = await upgradeEventIds(this.tenant, events)
  }
  getTenantId = () => this.upgradeEventIdsResult.tenantId
  getRun = () => this.upgradeEventIdsResult.run
  getEnabledAt = () => this.upgradeEventIdsResult.enabledAt
  getUpgradedAutomations = () => this.upgradeEventIdsResult.upgradedAutomations
  getUpgradedInteractions = () => this.upgradeEventIdsResult.interactions
  getDuplicateComment = () => this.upgradeEventIdsResult.duplicateComment
  getRecipient = () => this.upgradeEventIdsResult.recipient
  getResumedStep = () => this.upgradeEventIdsResult.resumedStep
  getDuplicateMessage = () => this.upgradeEventIdsResult.duplicateMessage
  getReply = () => this.upgradeEventIdsResult.reply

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
  tryReadConfig({ config }: { config: StoredConfig }) {
    this.error = undefined
    try {
      readConfig(config)
    } catch (error) {
      this.error = error
    }
  }
  async setupStoredAutomation({
    id,
    revision,
    draft,
    active,
    approvedAt,
  }: {
    id: string
    revision: number
    draft: StoredConfig
    active: StoredConfig | null
    approvedAt: string | null
  }) {
    let activationState: { enabled_at: string | null; active_revision: number | null } = {
      enabled_at: null,
      active_revision: null,
    }
    if (active) activationState = { enabled_at: activation, active_revision: 1 }
    await db
      .insertInto('automations')
      .values({
        tenant_id: this.tenant.tenant_id,
        id,
        revision,
        draft_config: draft,
        active_config: active,
        approved_at: approvedAt,
        ...activationState,
      })
      .execute()
  }
  getStoredRow({ id }: { id: string }) {
    return db.selectFrom('automations').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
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

  private upgradeLegacyWaitsResult!: Awaited<ReturnType<typeof upgradeLegacyWaits>>
  async upgradeLegacyWaits(options: Parameters<typeof upgradeLegacyWaits>[0]) {
    this.upgradeLegacyWaitsResult = await upgradeLegacyWaits(options)
  }
  getLegacyAutomationId = () => this.upgradeLegacyWaitsResult.automationId
  getLegacyWait = () => this.upgradeLegacyWaitsResult.waiting
  getAutomations = () => this.upgradeLegacyWaitsResult.automations
  getRaw = () => this.upgradeLegacyWaitsResult.raw
  getCancelledWaits = () => this.upgradeLegacyWaitsResult.cancelled
  getMigratedStatuses = () => this.upgradeLegacyWaitsResult.statuses
  getDuplicateClaim = () => this.upgradeLegacyWaitsResult.duplicateClaim
  getUnverifiedReply = () => this.upgradeLegacyWaitsResult.unverifiedReply
  getVerifiedReply = () => this.upgradeLegacyWaitsResult.verifiedReply
  getLegacyReplay = () => this.upgradeLegacyWaitsResult.replay
  getCompetingStarts = () => this.upgradeLegacyWaitsResult.busy
  getFresh = () => this.upgradeLegacyWaitsResult.fresh
  getLegacyRemovalError = () => this.upgradeLegacyWaitsResult.removalError

  private repairAccountResult!: Awaited<ReturnType<typeof repairAccount>>
  async repairAccount(events: Events) {
    this.repairAccountResult = await repairAccount(events)
  }
  getConflict = () => this.repairAccountResult.conflict
  getOldAccount = () => this.repairAccountResult.oldAccount
  getRepairAccountReplay = () => this.repairAccountResult.replay
  getResumedConversation = () => this.repairAccountResult.resumed
  getMigratedActions = () => this.repairAccountResult.actions
  getRepairAccountClaim = () => this.repairAccountResult.claim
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

async function upgradeEventIds(tenant: TestTenant, { event, message }: Events) {
  const directory = await mkdtemp(join(tmpdir(), 'bloatato-test-'))
  let disk = await openConsole(directory)
  try {
    const { tenant_id } = await commit(disk, { type: 'tenant', name: tenant.name, handle: tenant.handle })
    const { automationId } = await commit(disk, { type: 'automation', tenant_id, draft_config })
    const key = { tenant_id, id: automationId!, revision: 1 }
    await commit(disk, { ...key, type: 'approve', input: legacy.keyword, email: random.email() })
    const active = await commit(disk, { ...key, type: 'toggle', enabled: true })
    const { enabled_at } = active.automations[0]

    await linkInstagramAccount(disk, tenant_id, event.accountId)
    const [run] = await receiveEvent(disk, event)
    const sameIdDM = { ...message, eventId: event.eventId }
    await receiveEvent(disk, sameIdDM)
    await sql`alter table conversations rename column event_id to external_id`.execute(disk)
    await sql`alter table interactions rename column event_id to external_id`.execute(disk)
    await sql`create or replace function guard_conversation() returns trigger language plpgsql as $guard$
      begin
        if new.external_id <> old.external_id then raise exception 'Cannot rewrite'; end if;
        return new;
      end
    $guard$`.execute(disk)
    await disk.destroy()
    disk = await openConsole(directory)
    const state = await readConsole(disk)
    const upgradedAutomations = state.automations
    const observedInteractions = await disk
      .selectFrom('interactions')
      .select(['event_type', 'event_id'])
      .orderBy('event_type')
      .execute()
    const duplicateComment = await receiveEvent(disk, event)
    const claim = await claimAction(disk, actionKey(run))
    const observedRecipient = claim?.recipient
    const resumed = await finishAction(disk, claim!, { resultId: 'ok' })
    const resumedStep = resumed?.steps[resumed.step_index]
    const prompt = await claimAction(disk, actionKey(resumed!))
    await finishAction(disk, prompt!, { resultId: 'prompt' })
    const duplicateMessage = await receiveEvent(disk, sameIdDM)
    const reply = await receiveEvent(disk, message)

    return {
      tenantId: tenant_id,
      run,
      enabledAt: enabled_at,
      upgradedAutomations,
      interactions: observedInteractions,
      duplicateComment,
      recipient: observedRecipient,
      resumedStep,
      duplicateMessage,
      reply,
    }
  } finally {
    await disk.destroy()
    await rm(directory, { recursive: true, force: true })
  }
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
  for (const table of tables.rows) timestamps.push(table.columns)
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

async function upgradeLegacyWaits({ event, message, prompt }: Events & { prompt: number }) {
  const previousContact = random.contactId()
  const directory = await mkdtemp(join(tmpdir(), 'bloatato-upgrade-'))
  const tenant_id = random.id(),
    id = random.id()
  const old = new PGlite(directory)
  try {
    await old.exec(`
      create table tenants (tenant_id uuid primary key, name text, handle text unique);
      create table automations (tenant_id uuid references tenants on delete cascade, id uuid, config jsonb,
        enabled boolean, approved boolean, archived boolean, previous jsonb, enabled_at timestamptz,
        primary key (tenant_id,id));
      create table conversations (tenant_id uuid references tenants, id uuid, automation_id uuid,
        account_id text, sender_id text, event_type text, external_id text, steps jsonb, cursor integer,
        primary key (tenant_id,id), unique(tenant_id,automation_id,account_id,event_type,external_id));
    `)
    await old.query("insert into tenants values ($1, 'Shop', 'shop')", [tenant_id])
    await old.query(
      `insert into automations values
      ($1,$2,$3,true,false,false,$4,$5),($1,gen_random_uuid(),$4,false,true,false,null,$5),
      ($1,gen_random_uuid(),$4,false,true,true,null,$5)`,
      [
        tenant_id,
        id,
        JSON.stringify({ ...draft_config, steps: [incoming, dm] }),
        JSON.stringify(draft_config),
        activation,
      ],
    )
    await old.query(
      `insert into conversations
      select $1,gen_random_uuid(),$2,$4,sender,'comment.received',ext,$3,position
      from (values ($5::text,$6::text,3),($7::text,'one',3),($7::text,'two',3),('jay','send',1),('jay','extra',1)) x(sender,ext,position)`,
      [
        tenant_id,
        id,
        JSON.stringify(draft_config.steps),
        event.accountId,
        event.contactId,
        event.eventId,
        previousContact,
      ],
    )
  } finally {
    await old.close()
  }
  const disk = await openConsole(directory)
  try {
    const { automations } = await readConsole(disk)

    const raw = await disk.selectFrom('automations').selectAll().executeTakeFirstOrThrow()
    const observedRaw = Object.keys(raw).filter((name) =>
      ['enabled', 'archived', 'approved', 'previous'].includes(name),
    )
    const runs = await disk.selectFrom('conversations').selectAll().execute()
    const observedCancelled = runs.filter((r) => r.contact_id === previousContact && r.status === 'cancelled')
    const jay = runs.filter((r) => r.contact_id === 'jay').sort((a, b) => a.id.localeCompare(b.id))
    const statuses = jay.map((r) => r.status)
    const duplicateClaim = await claimAction(disk, actionKey(jay[0]))
    const waiting = runs.find((r) => r.contact_id === event.contactId)!
    const explicit = { ...message, replyTo: 'verified' }
    const unverifiedReply = await rejection(receiveEvent(disk, explicit))
    await restorePromptReceipt(disk, { ...actionKey(waiting), step_index: prompt }, 'verified')
    const verifiedReply = await receiveEvent(disk, explicit)
    const replay = await receiveEvent(disk, event)
    const observedBusy = await receiveEvent(disk, { ...event, eventId: random.eventId() })
    const observedFresh = await receiveEvent(disk, { ...event, eventId: random.eventId(), contactId: previousContact })
    const removalError = await rejection(commit(disk, { type: 'removeTenant', tenant_id }))

    return {
      automationId: id,
      waiting,
      automations,
      raw: observedRaw,
      cancelled: observedCancelled,
      statuses,
      duplicateClaim,
      unverifiedReply,
      verifiedReply,
      replay,
      busy: observedBusy,
      fresh: observedFresh,
      removalError,
    }
  } finally {
    await disk.destroy()
    await rm(directory, { recursive: true, force: true })
  }
}

async function repairAccount({ message }: Events) {
  const directory = await mkdtemp(join(tmpdir(), 'bloatato-accounts-'))
  const tenant_id = random.id(),
    id = random.id()
  const old = new PGlite(directory)
  await old.exec(schema)
  await old.query("insert into tenants(tenant_id,name,handle,instagram_account_id) values ($1,'Shop','shop','wrong')", [
    tenant_id,
  ])
  await old.query(
    `insert into automations (tenant_id,id,config,enabled_at,approved_at)
    values ($1,$2,$3,now(),now())`,
    [tenant_id, id, JSON.stringify({ ...draft_config, steps: [incoming, dm] })],
  )
  await old.query(
    `insert into interactions(tenant_id,account_id,event_type,event_id)
    values ($1,$2,'message.received',$3)`,
    [tenant_id, message.accountId, message.eventId],
  )
  await old.query(
    `insert into conversations(tenant_id,id,automation_id,account_id,sender_id,event_type,event_id,steps,cursor,status)
    values ($1,$2,$2,$4,$5,'message.received',$6,$3,1,'running')`,
    [tenant_id, id, JSON.stringify([incoming, dm]), message.accountId, message.contactId, message.eventId],
  )
  await old.query(
    `insert into actions(tenant_id,conversation_id,step_index,state,attempts,last_attempt_at,retried_at)
    values ($1,$2,1,'pending',2,$3,$3)`,
    [tenant_id, id, activation],
  )
  await old.close()
  const conflict = await rejection(openConsole(directory))
  const repair = new PGlite(directory)
  const oldAccount = (await repair.query('select account_id from interactions')).rows
  await repair.query('update tenants set instagram_account_id=$1', [message.accountId])
  await repair.close()
  const disk = await openConsole(directory)
  try {
    const replay = await receiveEvent(disk, message)
    const run = await disk.selectFrom('conversations').selectAll().executeTakeFirstOrThrow()

    const observedActions = await disk.selectFrom('actions').selectAll().executeTakeFirst()
    const claim = await claimAction(disk, actionKey(run))

    return { conflict, oldAccount, replay, resumed: run, actions: observedActions, claim }
  } finally {
    await disk.destroy()
    await rm(directory, { recursive: true, force: true })
  }
}

function receive(tenant_id: string, input: Parameters<typeof receiveEvent>[1]) {
  return receiveEvent(db, { ...input, accountId: `account-${tenant_id}` })
}

function actionKey(run: { tenant_id: string; id: string; step_index: number }) {
  return { tenant_id: run.tenant_id, conversation_id: run.id, step_index: run.step_index }
}

export { activation, draft_config }
