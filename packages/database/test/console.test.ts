import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { InputError, type Step, type Trigger } from '@bloatato/contracts'
import { conflicts, newAutomation } from '@bloatato/domain/review'
import { simulate } from '@bloatato/domain/simulation'
import { dm, incoming, legacy, link, reply, trigger, wait } from '@bloatato/testing/pricing'
import { PGlite } from '@electric-sql/pglite'
import { sql } from 'kysely'
import { afterAll, expect, test } from 'vitest'
import { commit, readConsole } from '../src/database.ts'
import { readConfig } from '../src/legacy.ts'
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

const variants: [string, Step[]][] = [
  ['public reply', [trigger, reply]],
  ['private reply', [trigger, dm]],
  ['private then public reply', [trigger, dm, reply]],
  ['incoming DM', [incoming, dm, link]],
]

const event = {
  type: 'comment.received' as const,
  occurredAt: 1700000000000,
  accountId: 'shop',
  contactId: 'mia',
  eventId: 'c',
  mediaId: 'post',
  text: 'pricing',
}
const message = {
  type: 'dm.received' as const,
  get occurredAt() {
    return Date.now()
  },
  accountId: 'shop',
  contactId: 'mia',
  eventId: 'm',
  text: 'mia@example.org',
}

test.concurrent('preserves automation state and comment and DM deduplication across the event_id upgrade', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.upgradeEventIds()

  expect(env.getEnabledAt()).toEqual(expect.any(String))
  expect(env.getUpgradedAutomations()).toMatchObject([
    { tenant_id: env.getTenantId(), enabled_at: env.getEnabledAt(), draft_config },
  ])
  expect(env.getInteractions()).toEqual([
    { event_type: event.type, event_id: event.eventId },
    { event_type: message.type, event_id: event.eventId },
  ])
  expect(env.getDuplicateComment()).toEqual([])
  expect(env.getRecipient()).toEqual({ comment_id: event.eventId })
  expect(env.getResumedStep()).toEqual(dm)
  expect(env.getDuplicateMessage()).toEqual([])
  expect(env.getReply()).toMatchObject([{ id: env.getRun().id, event_id: event.eventId, step_index: 4 }])
})

test.concurrent('prevents profile deletion from removing automations', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.deleteProfile()

  expect(env.getEditedName()).toBe('Renamed')
  expect(env.getDeletionError()).toMatchObject({ message: expect.stringContaining('cannot be deleted') })
  expect(env.getProfileExists()).toBe(true)
  expect(env.getAutomationExists()).toBe(true)
  expect(env.getOtherAutomationExists()).toBe(true)
})

test.concurrent('requires a completed simulation and approval before enabling each revision', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.publishRevisions()

  expect(env.getDraft()).toMatchObject({ archived_at: null, enabled_at: null, approved_at: null })
  expect(env.getForeignEnable()).toMatchObject({ message: expect.stringContaining('Automation no longer exists') })
  expect(env.getPrematureEnable()).toMatchObject({ message: expect.stringContaining('Approve') })
  expect(env.getUnmatchedInput()).toMatchObject({ message: expect.stringContaining('test conversation') })
  expect(env.getInvalidEmail()).toMatchObject({ message: expect.stringContaining('test conversation') })
  expect(env.getExtraEmail()).toMatchObject({ message: expect.stringContaining('test conversation') })
  expect(env.getMultipleRuns()).toMatchObject({ message: expect.stringContaining('one test conversation') })
  expect(env.getReviewed()).toMatchObject({
    approved_at: expect.any(String),
    enabled_at: null,
  })
  expect(env.getFirstActivation()).toEqual(expect.any(String))
  expect(env.getRepeatedActivation()).toBe(env.getOriginalDate())
  expect(env.getEdited()).toMatchObject({
    enabled_at: env.getOriginalDate(),
    active_config: draft_config,
    revision: 2,
    approved_at: null,
    draft_config: { steps: env.getSteps() },
  })
  expect(env.getStaleApproval()).toMatchObject({ message: expect.stringContaining('changed') })
  expect(env.getUnapprovedRevision()).toMatchObject({ message: expect.stringContaining('Approve') })
  expect(env.getApprovedActivation()).toBe(env.getOriginalDate())
  expect(env.getReplacement()).toMatchObject({
    active_config: env.getReplacement().draft_config,
    active_revision: 2,
    approved_at: expect.any(String),
    enabled_at: expect.any(String),
  })
  expect(env.getReplacementDate()).not.toBe(env.getOriginalDate())
  expect(env.getDisabled()).toMatchObject({
    enabled_at: null,
    last_enabled_at: env.getReplacement().enabled_at,
  })
  expect(env.getRemoveError()).toBeInstanceOf(InputError)
  expect(env.getStaleArchive()).toMatchObject({ message: expect.stringContaining('changed') })
  expect(env.getForeignArchive()).toMatchObject({ message: expect.stringContaining('no longer exists') })
  expect(env.getArchived()).toMatchObject({
    archived_at: expect.any(String),
    enabled_at: null,
  })
  expect(env.getArchivedEnable()).toMatchObject({ message: expect.stringContaining('read-only') })
})

test.concurrent('warns about overlapping triggers and actual test matches within a tenant', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.compareTriggers()

  expect(env.getExact()).toHaveLength(1)
  expect(env.getPrefix()).toHaveLength(1)
  expect(env.getLonger()).toHaveLength(1)
  expect(env.getUnrelated()).toHaveLength(0)
  expect(env.getMatchingInput()).toHaveLength(1)
  expect(env.getSelf()).toHaveLength(0)
  expect(env.getOtherChannel()).toHaveLength(0)
})

test.concurrent('competing edits preserve the enabled sequence and reject the stale writer', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.raceEdits()

  expect(env.getAcceptedEdits()).toHaveLength(1)
  expect(env.getStaleWriter()).toBeInstanceOf(InputError)
  expect(env.getSaved()).toMatchObject({
    active_config: draft_config,
    enabled_at: expect.any(String),
    approved_at: null,
    revision: 3,
  })
  expect(env.getConflicts()).toEqual([{ name: draft_config.name, keyword: trigger.keyword, enabled: true }])
})

test.concurrent('rejects duplicate handles and unsafe links', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.submitUnsafeValues()

  expect(env.getDuplicateHandle()).toMatchObject({ message: expect.stringContaining('already has a profile') })
  expect(env.getUnsafeLink()).toThrow('link')
})

test.concurrent('simulation ignores a missed keyword, waits on an invalid email and returns the link for a valid email', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  env.simulateReplies()

  expect(env.getMissed()).toEqual({ stage: 'unmatched' })
  expect(env.getInvalid()).toEqual({
    stage: 'waiting',
    actions: [reply, dm],
    stepIndex: 3,
    replyIndex: 0,
  })
  expect(env.getCompleted()).toMatchObject({
    stage: 'complete',
    actions: [reply, dm, link],
  })
})

test.concurrent('saving typed steps for a legacy automation keeps its active version and clears approval', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.saveLegacyWorkflow()

  expect(env.getActivation()).toBe(activation)
  expect(env.getLegacyConfig()).toEqual(draft_config)
  expect(env.getStored()).toMatchObject({
    tenant_id: env.getLegacyTenantId(),
    id: env.getAutomationId(),
    enabled_at: new Date(activation),
    draft_config,
    active_config: legacy,
    approved_at: null,
  })
})
for (const [name, steps] of variants) {
  test.concurrent(`runs ${name} without requiring an email`, async () => {
    const env = new TestEnv()
    await env.setupTenant()

    await env.runWorkflow({ steps })

    expect(env.getSavedSteps()).toEqual(steps)
    expect(env.getSimulation()).toEqual({
      stage: 'complete',
      actions: steps.slice(1),
    })
  })
}

test.concurrent('DM rules filter simulation inputs and require matching follow-up replies for approval', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.filterMessages()

  expect(env.getInvalidStages()).toEqual(Array(5).fill('unmatched'))
  expect(env.getValidStage()).toBe('complete')
  expect(env.getEntryConflicts()).toEqual([])
  expect(env.getMissingKeyword()).toEqual({
    stage: 'waiting',
    stepIndex: 2,
    actions: [dm],
    replyIndex: 0,
  })
  expect(env.getWaiting()).toEqual({
    stage: 'waiting',
    stepIndex: 4,
    actions: [dm, link],
    replyIndex: 1,
  })
  expect(env.getIncompleteApproval()).toMatchObject({ message: expect.stringContaining('test conversation') })
  expect(env.getCompletedSimulation()).toEqual({ stage: 'complete', actions: [dm, link, dm] })
  expect(env.getApprovalDate()).toEqual(expect.any(String))
})

test.concurrent('converts legacy linear graphs, including their active versions, to flat typed steps', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.convertLinearGraph()

  expect(env.getConvertedDraft()).toEqual({
    name: 'Pricing',
    cover: 1,
    maxConversationsPerPerson: null,
    replyDays: 7,
    steps: [trigger, reply, dm, wait, link],
  })
  expect(env.getActive()).toEqual(env.getConvertedDraft())
  expect(env.getSavedGraph()).toEqual(env.getConvertedDraft())
})

test.concurrent('preserves older branches for repair and blocks implicit approval or activation', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.repairBranches()

  expect(env.getCreationErrors()).toEqual(Array(2).fill(expect.any(InputError)))
  expect(env.getBranches()).toEqual(
    Array(2).fill([
      [trigger, reply],
      [trigger, dm],
    ]),
  )
  expect(env.getApprovalErrors()).toEqual(Array(2).fill(expect.any(InputError)))
  expect(env.getEnableErrors()).toEqual(Array(2).fill(expect.any(InputError)))
  expect(env.getRepaired()).toMatchObject(
    Array(2).fill({ revision: 2, approved_at: null, draft_config: { steps: [trigger, dm] } }),
  )
})

test.concurrent('rejects invalid ordering, mixed step shapes, incompatible tasks and legacy connections', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.submitInvalidWorkflows()

  expect(env.getWorkflowErrors()).toEqual(Array(19).fill(expect.any(InputError)))
  expect(env.getConnectionErrors()).toEqual(Array(3).fill(expect.any(InputError)))
})

test.concurrent('rejects malformed API payloads without changing a saved workflow', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.submitMalformedPayloads()

  expect(env.getErrors()).toEqual(Array(7).fill(expect.any(InputError)))
  expect(env.getUnchanged()).toMatchObject({
    ...env.getKey(),
    draft_config,
    approved_at: null,
  })
})

test.concurrent('requires actions on the entry trigger and every DM reply before saving, approving or enabling', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.omitRequiredActions()

  expect(env.getCreateErrors()).toEqual(
    Array(2).fill(expect.objectContaining({ message: expect.stringContaining('at least one action') })),
  )
  expect(env.getUpdateErrors()).toEqual(
    Array(2).fill(expect.objectContaining({ message: expect.stringContaining('at least one action') })),
  )
  expect(env.getIncompleteApprovals()).toEqual(
    Array(2).fill(expect.objectContaining({ message: expect.stringContaining('at least one action') })),
  )
  expect(env.getIncompleteActivations()).toEqual(
    Array(2).fill(expect.objectContaining({ message: expect.stringContaining('at least one action') })),
  )
  expect(env.getOriginalAutomation()).toMatchObject({ ...env.getOriginalKey(), draft_config })
})

test.concurrent('rejects invalid profile fields, automation fields and missing records', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.submitInvalidFields()

  expect(env.getHandleErrors()).toEqual(
    Array(6).fill(expect.objectContaining({ message: expect.stringContaining('handle') })),
  )
  expect(env.getNameError()).toMatchObject({ message: expect.stringContaining('Profile name') })
  expect(env.getFieldErrors()).toEqual(Array(12).fill(expect.any(InputError)))
  expect(env.getMissingId()).toMatchObject({ message: expect.stringContaining('Missing automation ID') })
  expect(env.getMissingProfiles()).toEqual(
    Array(3).fill(expect.objectContaining({ message: expect.stringContaining('Profile no longer exists') })),
  )
})

test.concurrent('unmatched events do not prevent removal of a profile without automations', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.removeUnmatchedProfile()

  expect(env.getUnmatched()).toEqual([])
  expect(env.getOrphanedInteractions()).toEqual([])
})

test.concurrent('TRG-14 a public reply can wait for a DM, then a second comment owns both of its responses', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.continueWithComment()

  expect(env.getWrongKeyword()).toMatchObject({
    stage: 'waiting',
    stepIndex: 4,
  })
  expect(env.getCorrectKeyword()).toMatchObject({ stage: 'complete' })
  expect(env.getCommentRecipient()).toEqual({ comment_id: event.eventId })
  expect(env.getDmRecipient()).toEqual({ id: message.contactId })
  expect(env.getWrongComment()).toEqual([])
  expect(env.getStaleComment()).toEqual([])
  expect(env.getContinued()).toMatchObject({
    id: env.getInitialConversation().id,
    event_id: event.eventId,
    last_comment_id: env.getFollowUp().eventId,
  })
  expect(env.getRepeatedFollowUp()).toEqual([])
  expect(env.getTimeline()).toEqual([
    { event_id: 'c', conversation_id: env.getInitialConversation().id, step_index: 0, outcome: 'matched' },
    { event_id: 'm', conversation_id: env.getInitialConversation().id, step_index: 2, outcome: 'matched' },
    {
      event_id: 'second-comment',
      conversation_id: env.getInitialConversation().id,
      step_index: 4,
      outcome: 'matched',
    },
    { event_id: 'stale', conversation_id: null, step_index: null, outcome: 'ignored' },
    { event_id: 'wrong', conversation_id: env.getInitialConversation().id, step_index: 4, outcome: 'unmatched' },
  ])
  expect(env.getPublicRecipient()).toEqual({ comment_id: env.getFollowUp().eventId })
  expect(env.getPrivateRecipient()).toEqual({ comment_id: env.getFollowUp().eventId })
  expect(env.getGuideCompletion()).toMatchObject({ status: 'completed' })
})

test.concurrent('a person can start another conversation when the per-person limit is omitted', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.setupAutomationWithoutLimit()

  await env.completeConversations({ contactId: 'mia', count: 3 })

  expect(env.getConversationLimit()).toBeNull()
  expect(await env.getCompletedConversations({ contactId: 'mia' })).toHaveLength(3)
})

test.concurrent('conversations are sequential and a denied interaction stays consumed', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.competeForConversation()

  expect(env.getStarted()).toHaveLength(1)
  expect(env.getContestedEvents()).toHaveLength(2)
  expect(env.getDenied()).toMatchObject({
    contact_id: event.contactId,
    conversation_id: env.getOriginalConversation().id,
    outcome: 'denied',
    denied_reason: 'conversation_active',
  })
  expect(env.getConcurrentInsert()).toMatchObject({ constraint: 'one_active_conversation' })
  expect(env.getReplay()).toEqual([])
  expect(env.getNext()).toHaveLength(1)
})

test.concurrent('only the earliest enabled match can start, even if its limit is exhausted', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.competeForTrigger()

  expect(env.getFirstMatch()).toMatchObject([{ automation_id: env.getFirst().id }])
  expect(env.getSecondMatch()).toEqual([])
  expect(env.getDenial()).toEqual({ denied_reason: 'conversation_limit', conversation_id: null, outcome: 'denied' })
  expect(env.getExhaustedMatch()).toMatchObject([{ automation_id: env.getFirst().id }])
  expect(env.getFreshMatch()).toMatchObject([{ automation_id: env.getLater().id }])
})

test.concurrent('a conversation counts once across retries, cancellations and revisions until the limit is cleared', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.reviseConversationLimit()

  expect(env.getBusy()).toEqual([])
  expect(env.getSecond()).toHaveLength(1)
  expect(env.getStarts()).toEqual([0, 1])
})

test.concurrent('one immutable action per pending step, with no duplicate claims, completions or conversation replay', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.raceActions()

  expect(env.getRewriteError()).toMatchObject({ message: expect.stringContaining('rewrite') })
  expect(env.getPrematureClaim()).toBeUndefined()
  expect(env.getForeignClaim()).toBeUndefined()
  expect(env.getClaims()).toHaveLength(1)
  expect(env.getCompletions()).toHaveLength(1)
  expect(env.getPrompt()).toMatchObject({ step: dm, recipient: { comment_id: 'c' }, attempts: 1 })
  expect(env.getRetry()).toMatchObject({ step: dm, recipient: { comment_id: 'c' }, attempts: 2 })
  expect(env.getEarlyReply()).toMatchObject({ message: expect.stringContaining('Defer') })
  expect(env.getStaleReceipt()).toBeUndefined()
  expect(env.getConfirmed()).toMatchObject({ status: 'waiting', step_index: 3 })
  expect(env.getResumed()).toMatchObject({ id: env.getRaceActionsRun().id, step_index: 4 })
  expect(env.getLast()).toMatchObject({ step: link, recipient: { id: 'mia' } })
  expect(env.getLinkCompletion()).toMatchObject({ status: 'completed', step_index: 5 })
  expect(env.getReplayError()).toMatchObject({ message: expect.stringContaining('replay') })
  expect(env.getReplayedComment()).toEqual([])
  expect(env.getReplayedReply()).toEqual([])
  expect(env.getRepeatedClaim()).toBeUndefined()
  expect(env.getActions()).toHaveLength(3)
})

test.concurrent('a pending reply owns the DM, even when invalid, duplicated or also matching an entry trigger', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.routePendingReply()

  expect(env.getCompetingComment()).toEqual([])
  expect(env.getRoutePendingReplyInvalidEmail()).toEqual([])
  expect(env.getUnrelatedReply()).toEqual([])
  expect(env.getPending()).toEqual(env.getWaitingConversation())
  expect(env.getAccepted()).toMatchObject([{ id: env.getWaitingConversation().id, step_index: 3 }])
  expect(env.getDuplicate()).toEqual([])
  expect(env.getBusyReply()).toEqual([])
  expect(env.getRepeatedComment()).toEqual([])
  expect(env.getHistory()).toHaveLength(6)
  expect(env.getSerializedHistory()).not.toContain(message.text)
  expect(env.getFreshConversation()).toMatchObject([{ automation_id: env.getDirect().id }])
})

test.concurrent('waits expire permanently and a later input cannot restart the conversation', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.expireWait()

  expect(env.getWindow()).toBeCloseTo(7 * 86400000, -4)
  expect(env.getLateReply()).toEqual([])
  expect(env.getExpireWaitReplay()).toEqual([])
  expect(env.getExpired()).toEqual({
    status: 'expired',
  })
})

test.concurrent('only confirmed transient failures retry, at most three times on the same action', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.retryFailures()

  expect(env.getAttempts()).toEqual([1, 2, 3, 4, 1, 1])
  expect(env.getTimestamps()).toEqual(Array(6).fill(expect.any(Date)))
  expect(env.getOriginalTimestamps()).toEqual(Array(6).fill(true))
  expect(env.getFirstRetries()).toEqual(Array(3).fill(null))
  expect(env.getLaterRetries()).toEqual(Array(3).fill(expect.any(Date)))
  expect(env.getStatuses()).toEqual(['running', 'running', 'running', 'failed', 'failed', 'running'])
  expect(env.getLateReceipts()).toEqual(Array(6).fill(undefined))
  expect(env.getFurtherClaims()).toEqual(Array(3).fill(undefined))
  expect(env.getReplays()).toEqual(Array(3).fill([]))
  expect(env.getRecords()).toMatchObject([
    [{ attempts: 4, status: 'failed' }],
    [{ attempts: 1, status: 'failed' }],
    [{ attempts: 1, status: 'unknown' }],
  ])
})

for (const [operation, change, newRuns] of [
  ['disable', { type: 'toggle', enabled: false }, 1],
  ['archive', { type: 'archiveAutomation' }, 0],
] as const) {
  function archiveOnly(value: unknown) {
    if (operation === 'archive') return [value]
    return []
  }
  test.concurrent(`${operation} stops pending, in-flight and waiting conversations and prevents replay`, async () => {
    const env = new TestEnv()
    await env.setupTenant()

    await env.stopAutomation({ operation, change })

    expect(env.getSending()).toBeDefined()
    expect(env.getDisabledStarts()).toEqual([])
    expect(env.getArchiveConflicts()).toEqual(archiveOnly([]))
    expect(env.getEditError()).toEqual(
      archiveOnly(expect.objectContaining({ message: expect.stringContaining('read-only') })),
    )
    expect(env.getEnableError()).toEqual(
      archiveOnly(expect.objectContaining({ message: expect.stringContaining('read-only') })),
    )
    expect(env.getRemovalError()).toEqual(
      archiveOnly(expect.objectContaining({ message: expect.stringContaining('cannot be deleted') })),
    )
    expect(env.getDeleteError()).toEqual(
      archiveOnly(expect.objectContaining({ message: expect.stringContaining('Archive') })),
    )
    expect(env.getCancelledReplay()).toEqual([])
    expect(env.getDisabledReplay()).toEqual([])
    expect(env.getCancelledReply()).toEqual([])
    expect(env.getPendingClaim()).toBeUndefined()
    expect(env.getLateReceipt()).toBeUndefined()
    expect(env.getConversations()).toHaveLength(3)
    expect(env.getCancelled()).toBe(true)
    expect(env.getWaitingStep()).toBe(2)
    expect(env.getFreshStarts()).toHaveLength(newRuns)
  })
}

test.concurrent('routes verified accounts independently of handles and prevents reassignment', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.reassignAccount()

  expect(env.getUnlinked()).toMatchObject({ message: expect.stringContaining('not linked') })
  expect(env.getInvalidUpdates()).toEqual(Array(2).fill(expect.objectContaining({ code: '23514' })))
  expect(env.getReassignment()).toMatchObject({ message: expect.stringContaining('already linked') })
  expect(env.getCrossProfile()).toMatchObject({ code: '23505' })
  expect(env.getRouted()).toMatchObject([{ tenant_id: env.getLinkedTenantId() }])
})

test.concurrent('schema enforces ownership, a single wait, lifecycle constraints and delivery bounds', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.violateConstraints()

  expect(env.getDuplicateWait()).toMatchObject({
    code: '23505',
    constraint: 'one_active_conversation',
  })
  expect(env.getMissingOrigin()).toMatchObject({ code: '23503', constraint: 'originating_interaction' })
  expect(env.getInvalidInteraction()).toMatchObject({ code: '23514' })
  expect(env.getForeignAutomation()).toMatchObject({ code: '23503', constraint: 'conversation_automation' })
  expect(env.getInvalidConversations()).toEqual(Array(4).fill(expect.objectContaining({ code: '23514' })))
  expect(env.getInvalidActions()).toEqual(Array(5).fill(expect.objectContaining({ code: '23514' })))
  expect(env.getInvalidDeliveries()).toEqual(Array(7).fill(expect.objectContaining({ code: '23514' })))
  expect(env.getInvalidArchive()).toMatchObject({ code: '23514' })
  expect(env.getStatus()).toBe('waiting')
  expect(env.getTables()).toEqual([
    'actions',
    'automations',
    'conversations',
    'dead_letters',
    'interactions',
    'sandbox_events',
    'sandbox_results',
    'sandbox_sessions',
    'tenants',
  ])
  expect(env.getAuditColumns()).toEqual(Array(9).fill(expect.arrayContaining(['created_at', 'updated_at'])))
  expect(env.getObsoleteColumns()).toEqual([])
  expect(env.getIndexes()).toEqual(
    expect.arrayContaining(['one_active_conversation', 'conversation_expiration', 'active_automation_conversations']),
  )
})

test.concurrent('expiration closes in-flight work without guessing delivery or accepting late receipts', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.expireInFlight()

  expect(env.getClosed()).toMatchObject({
    created_at: env.getExpireInFlightRun().created_at,
    status: 'expired',
    finished_at: expect.any(Date),
    expires_at: null,
  })
  expect(env.getClosedAt()).toBeGreaterThan(env.getExpireInFlightRun().created_at.getTime())
  expect(env.getDelivery()).toEqual({ status: 'unknown' })
  expect(env.getExpiredReceipt()).toBeUndefined()
  expect(env.getNextClaim()).toBeUndefined()
})

test.concurrent('upgrades boolean flags, active drafts and legacy waits without replaying deliveries', async () => {
  const env = new TestEnv()

  await env.upgradeLegacyWaits()

  expect(env.getAutomations()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: env.getLegacyAutomationId(),
        active_config: draft_config,
        enabled_at: activation,
        approved_at: null,
      }),
      expect.objectContaining({
        enabled_at: null,
        approved_at: expect.any(String),
        archived_at: null,
        last_enabled_at: activation,
      }),
      expect.objectContaining({ enabled_at: null, archived_at: expect.any(String) }),
    ]),
  )
  expect(env.getRaw()).toEqual([])
  expect(env.getCancelledWaits()).toHaveLength(2)
  expect(env.getMigratedStatuses()).toEqual(['running', 'cancelled'])
  expect(env.getDuplicateClaim()).toBeUndefined()
  expect(env.getUnverifiedReply()).toMatchObject({ message: expect.stringContaining('Missing legacy prompt receipt') })
  expect(env.getVerifiedReply()).toMatchObject([{ id: env.getLegacyWait().id, step_index: 4 }])
  expect(env.getLegacyReplay()).toEqual([])
  expect(env.getCompetingStarts()).toEqual([])
  expect(env.getFresh()).toMatchObject([{ steps: draft_config.steps }])
  expect(env.getLegacyRemovalError()).toMatchObject({
    message: expect.stringContaining('cannot be deleted'),
  })
})

test.concurrent('a delayed DM cannot answer a newer prompt or start an overlapping automation', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.deliverDelayedReply()

  expect(env.getDelayed()).toEqual([])
  expect(env.getDelayedThread()).toEqual([])
  expect(env.getInvalidReply()).toMatchObject({ message: expect.stringContaining('Invalid DM') })
  expect(env.getDelayedInteractions()).toHaveLength(3)
  expect(env.getOldInteraction()).toMatchObject({
    event_type: 'dm.received',
    occurred_at: new Date(env.getOld().occurredAt),
  })
  expect(env.getReplayedMessage()).toEqual([])
  expect(env.getCurrent()).toMatchObject([{ id: env.getOriginalPrompt().id, step_index: 3 }])
})

test.concurrent('ENA-09 replacing a version preserves open conversations until disabling cancels both versions', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.replaceVersion()

  expect(env.getQuestion()).toEqual({ ...dm, text: 'Which email should we use?' })
  expect(env.getVersions()).toMatchObject([env.getMia(), { automation_revision: 2, status: 'waiting' }])
  expect(env.getVersionStatuses()).toEqual(['cancelled', 'cancelled'])
  expect(env.getOldReply()).toEqual([])
  expect(env.getNewReply()).toEqual([])
})

test.concurrent('active revisions remain authoritative through edits, activation and archiving', async () => {
  const env = new TestEnv()
  await env.setupTenant()

  await env.editActiveRevision()

  expect(env.getEditedRevision()).toMatchObject({
    revision: 2,
    active_revision: 1,
    active_config: { steps: [trigger, reply] },
    draft_config: env.getNewDraft(),
  })
  expect(env.getFirstConversation()).toMatchObject({ automation_revision: 1, steps: [trigger, reply] })
  expect(env.getPrematureReplacement()).toMatchObject([{ automation_revision: 2, steps: env.getNewDraft().steps }])
  expect(env.getClaim()).toMatchObject({ step: reply, accountId: `account-${env.getProfileId()}` })
  expect(env.getArchivedRevision()).toMatchObject({
    active_config: null,
    active_revision: null,
    enabled_at: null,
    archived_at: expect.any(String),
  })
})

test.concurrent('a conflicting old account blocks the entire upgrade, then a verified mapping preserves DM history', async () => {
  const env = new TestEnv()

  await env.repairAccount()

  expect(env.getConflict()).toMatchObject({ message: expect.stringContaining('conflicting Instagram account') })
  expect(env.getOldAccount()).toEqual([{ account_id: 'shop' }])
  expect(env.getRepairAccountReplay()).toEqual([])
  expect(env.getResumedConversation()).toMatchObject({
    automation_revision: 1,
    event_type: 'dm.received',
    step_index: 1,
    contact_id: 'mia',
  })
  expect(env.getMigratedActions()).toMatchObject({
    status: 'pending',
    attempted_at: null,
    retried_at: new Date(activation),
  })
  expect(env.getRepairAccountClaim()).toMatchObject({
    attempts: 3,
    accountId: 'shop',
    attempted_at: null,
  })
})

class TestEnv {
  private tenant!: Awaited<ReturnType<typeof newTenant>>
  async setupTenant() {
    this.tenant = await newTenant()
  }
  private upgradeEventIdsResult!: Awaited<ReturnType<typeof upgradeEventIds>>
  async upgradeEventIds() {
    this.upgradeEventIdsResult = await upgradeEventIds(this.tenant)
  }
  getTenantId = () => this.upgradeEventIdsResult.tenantId
  getRun = () => this.upgradeEventIdsResult.run
  getEnabledAt = () => this.upgradeEventIdsResult.enabledAt
  getUpgradedAutomations = () => this.upgradeEventIdsResult.upgradedAutomations
  getInteractions = () => this.upgradeEventIdsResult.interactions
  getDuplicateComment = () => this.upgradeEventIdsResult.duplicateComment
  getRecipient = () => this.upgradeEventIdsResult.recipient
  getResumedStep = () => this.upgradeEventIdsResult.resumedStep
  getDuplicateMessage = () => this.upgradeEventIdsResult.duplicateMessage
  getReply = () => this.upgradeEventIdsResult.reply

  private deleteProfileResult!: Awaited<ReturnType<typeof deleteProfile>>
  async deleteProfile() {
    this.deleteProfileResult = await deleteProfile(this.tenant)
  }
  getEditedName = () => this.deleteProfileResult.editedName
  getDeletionError = () => this.deleteProfileResult.deletionError
  getProfileExists = () => this.deleteProfileResult.profileExists
  getAutomationExists = () => this.deleteProfileResult.automationExists
  getOtherAutomationExists = () => this.deleteProfileResult.otherAutomationExists

  private publishRevisionsResult!: Awaited<ReturnType<typeof publishRevisions>>
  async publishRevisions() {
    this.publishRevisionsResult = await publishRevisions(this.tenant)
  }
  getOriginalDate = () => this.publishRevisionsResult.originalDate
  getSteps = () => this.publishRevisionsResult.steps
  getDraft = () => this.publishRevisionsResult.draft
  getForeignEnable = () => this.publishRevisionsResult.foreignEnable
  getPrematureEnable = () => this.publishRevisionsResult.prematureEnable
  getUnmatchedInput = () => this.publishRevisionsResult.unmatchedInput
  getInvalidEmail = () => this.publishRevisionsResult.invalidEmail
  getExtraEmail = () => this.publishRevisionsResult.extraEmail
  getMultipleRuns = () => this.publishRevisionsResult.multipleRuns
  getReviewed = () => this.publishRevisionsResult.reviewed
  getFirstActivation = () => this.publishRevisionsResult.firstActivation
  getRepeatedActivation = () => this.publishRevisionsResult.repeatedActivation
  getEdited = () => this.publishRevisionsResult.edited
  getStaleApproval = () => this.publishRevisionsResult.staleApproval
  getUnapprovedRevision = () => this.publishRevisionsResult.unapprovedRevision
  getApprovedActivation = () => this.publishRevisionsResult.approvedActivation
  getReplacement = () => this.publishRevisionsResult.replacement
  getReplacementDate = () => this.publishRevisionsResult.replacementDate
  getDisabled = () => this.publishRevisionsResult.disabled
  getRemoveError = () => this.publishRevisionsResult.removeError
  getStaleArchive = () => this.publishRevisionsResult.staleArchive
  getForeignArchive = () => this.publishRevisionsResult.foreignArchive
  getArchived = () => this.publishRevisionsResult.archived
  getArchivedEnable = () => this.publishRevisionsResult.archivedEnable

  private compareTriggersResult!: Awaited<ReturnType<typeof compareTriggers>>
  async compareTriggers() {
    this.compareTriggersResult = await compareTriggers(this.tenant)
  }
  getExact = () => this.compareTriggersResult.exact
  getPrefix = () => this.compareTriggersResult.prefix
  getLonger = () => this.compareTriggersResult.longer
  getUnrelated = () => this.compareTriggersResult.unrelated
  getMatchingInput = () => this.compareTriggersResult.matchingInput
  getSelf = () => this.compareTriggersResult.self
  getOtherChannel = () => this.compareTriggersResult.otherChannel

  private raceEditsResult!: Awaited<ReturnType<typeof raceEdits>>
  async raceEdits() {
    this.raceEditsResult = await raceEdits(this.tenant)
  }
  getAcceptedEdits = () => this.raceEditsResult.acceptedEdits
  getStaleWriter = () => this.raceEditsResult.staleWriter
  getSaved = () => this.raceEditsResult.saved
  getConflicts = () => this.raceEditsResult.conflicts

  private submitUnsafeValuesResult!: Awaited<ReturnType<typeof submitUnsafeValues>>
  async submitUnsafeValues() {
    this.submitUnsafeValuesResult = await submitUnsafeValues(this.tenant)
  }
  getDuplicateHandle = () => this.submitUnsafeValuesResult.duplicateHandle
  getUnsafeLink = () => this.submitUnsafeValuesResult.unsafeLink

  private simulateRepliesResult!: ReturnType<typeof simulateReplies>
  simulateReplies() {
    this.simulateRepliesResult = simulateReplies(this.tenant)
  }
  getMissed = () => this.simulateRepliesResult.missed
  getInvalid = () => this.simulateRepliesResult.invalid
  getCompleted = () => this.simulateRepliesResult.completed

  private saveLegacyWorkflowResult!: Awaited<ReturnType<typeof saveLegacyWorkflow>>
  async saveLegacyWorkflow() {
    this.saveLegacyWorkflowResult = await saveLegacyWorkflow(this.tenant)
  }
  getLegacyTenantId = () => this.saveLegacyWorkflowResult.tenantId
  getAutomationId = () => this.saveLegacyWorkflowResult.automationId
  getActivation = () => this.saveLegacyWorkflowResult.activation
  getLegacyConfig = () => this.saveLegacyWorkflowResult.legacyConfig
  getStored = () => this.saveLegacyWorkflowResult.stored

  private runWorkflowResult!: Awaited<ReturnType<typeof runWorkflow>>
  async runWorkflow(options: { steps: Step[] }) {
    this.runWorkflowResult = await runWorkflow(this.tenant, options)
  }
  getSavedSteps = () => this.runWorkflowResult.savedSteps
  getSimulation = () => this.runWorkflowResult.simulation

  private filterMessagesResult!: Awaited<ReturnType<typeof filterMessages>>
  async filterMessages() {
    this.filterMessagesResult = await filterMessages(this.tenant)
  }
  getInvalidStages = () => this.filterMessagesResult.invalidStages
  getValidStage = () => this.filterMessagesResult.validStage
  getEntryConflicts = () => this.filterMessagesResult.conflicts
  getMissingKeyword = () => this.filterMessagesResult.missingKeyword
  getWaiting = () => this.filterMessagesResult.waiting
  getIncompleteApproval = () => this.filterMessagesResult.incompleteApproval
  getCompletedSimulation = () => this.filterMessagesResult.completed
  getApprovalDate = () => this.filterMessagesResult.approvalDate

  private convertLinearGraphResult!: Awaited<ReturnType<typeof convertLinearGraph>>
  async convertLinearGraph() {
    this.convertLinearGraphResult = await convertLinearGraph(this.tenant)
  }
  getConvertedDraft = () => this.convertLinearGraphResult.draft
  getActive = () => this.convertLinearGraphResult.active
  getSavedGraph = () => this.convertLinearGraphResult.saved

  private repairBranchesResult!: Awaited<ReturnType<typeof repairBranches>>
  async repairBranches() {
    this.repairBranchesResult = await repairBranches(this.tenant)
  }
  getCreationErrors = () => this.repairBranchesResult.creationErrors
  getBranches = () => this.repairBranchesResult.branches
  getApprovalErrors = () => this.repairBranchesResult.approvalErrors
  getEnableErrors = () => this.repairBranchesResult.enableErrors
  getRepaired = () => this.repairBranchesResult.repaired

  private submitInvalidWorkflowsResult!: Awaited<ReturnType<typeof submitInvalidWorkflows>>
  async submitInvalidWorkflows() {
    this.submitInvalidWorkflowsResult = await submitInvalidWorkflows(this.tenant)
  }
  getWorkflowErrors = () => this.submitInvalidWorkflowsResult.workflowErrors
  getConnectionErrors = () => this.submitInvalidWorkflowsResult.connectionErrors

  private submitMalformedPayloadsResult!: Awaited<ReturnType<typeof submitMalformedPayloads>>
  async submitMalformedPayloads() {
    this.submitMalformedPayloadsResult = await submitMalformedPayloads(this.tenant)
  }
  getKey = () => this.submitMalformedPayloadsResult.key
  getErrors = () => this.submitMalformedPayloadsResult.errors
  getUnchanged = () => this.submitMalformedPayloadsResult.unchanged

  private omitRequiredActionsResult!: Awaited<ReturnType<typeof omitRequiredActions>>
  async omitRequiredActions() {
    this.omitRequiredActionsResult = await omitRequiredActions(this.tenant)
  }
  getOriginalKey = () => this.omitRequiredActionsResult.key
  getCreateErrors = () => this.omitRequiredActionsResult.createErrors
  getUpdateErrors = () => this.omitRequiredActionsResult.updateErrors
  getIncompleteApprovals = () => this.omitRequiredActionsResult.approvalErrors
  getIncompleteActivations = () => this.omitRequiredActionsResult.enableErrors
  getOriginalAutomation = () => this.omitRequiredActionsResult.unchanged

  private submitInvalidFieldsResult!: Awaited<ReturnType<typeof submitInvalidFields>>
  async submitInvalidFields() {
    this.submitInvalidFieldsResult = await submitInvalidFields(this.tenant)
  }
  getHandleErrors = () => this.submitInvalidFieldsResult.handleErrors
  getNameError = () => this.submitInvalidFieldsResult.nameError
  getFieldErrors = () => this.submitInvalidFieldsResult.fieldErrors
  getMissingId = () => this.submitInvalidFieldsResult.missingId
  getMissingProfiles = () => this.submitInvalidFieldsResult.missingProfiles

  private removeUnmatchedProfileResult!: Awaited<ReturnType<typeof removeUnmatchedProfile>>
  async removeUnmatchedProfile() {
    this.removeUnmatchedProfileResult = await removeUnmatchedProfile(this.tenant)
  }
  getUnmatched = () => this.removeUnmatchedProfileResult.unmatched
  getOrphanedInteractions = () => this.removeUnmatchedProfileResult.interactions

  private continueWithCommentResult!: Awaited<ReturnType<typeof continueWithComment>>
  async continueWithComment() {
    this.continueWithCommentResult = await continueWithComment(this.tenant)
  }
  getInitialConversation = () => this.continueWithCommentResult.run
  getFollowUp = () => this.continueWithCommentResult.followUp
  getWrongKeyword = () => this.continueWithCommentResult.wrongKeyword
  getCorrectKeyword = () => this.continueWithCommentResult.correctKeyword
  getCommentRecipient = () => this.continueWithCommentResult.commentRecipient
  getDmRecipient = () => this.continueWithCommentResult.dmRecipient
  getWrongComment = () => this.continueWithCommentResult.wrongComment
  getStaleComment = () => this.continueWithCommentResult.staleComment
  getContinued = () => this.continueWithCommentResult.continued
  getRepeatedFollowUp = () => this.continueWithCommentResult.duplicateComment
  getTimeline = () => this.continueWithCommentResult.timeline
  getPublicRecipient = () => this.continueWithCommentResult.publicRecipient
  getPrivateRecipient = () => this.continueWithCommentResult.privateRecipient
  getGuideCompletion = () => this.continueWithCommentResult.completed

  private conversationLimit?: number | null
  async setupAutomationWithoutLimit() {
    const { tenant_id } = this.tenant
    const { name, cover } = draft_config
    const saved = await commit(db, {
      type: 'automation',
      tenant_id,
      draft_config: { name, cover, steps: [trigger, reply] },
    })
    const key = { tenant_id, id: saved.automationId!, revision: 1 }
    this.conversationLimit = saved.automations.find((a) => a.id === key.id)?.draft_config.maxConversationsPerPerson
    await commit(db, { ...key, type: 'approve', runs: [{ input: 'pricing', replies: [] }] })
    await commit(db, { ...key, type: 'toggle', enabled: true })
  }
  async completeConversations({ contactId, count }: { contactId: string; count: number }) {
    for (let i = 0; i < count; i++) {
      const [started] = await receive(this.tenant.tenant_id, { ...event, contactId, eventId: String(i) })
      if (!started) break
      const claim = await claimAction(db, actionKey(started))
      await finishAction(db, claim!, { resultId: crypto.randomUUID() })
    }
  }
  getConversationLimit = () => this.conversationLimit
  getCompletedConversations({ contactId }: { contactId: string }) {
    return db
      .selectFrom('conversations')
      .select('id')
      .where('tenant_id', '=', this.tenant.tenant_id)
      .where('contact_id', '=', contactId)
      .where('status', '=', 'completed')
      .execute()
  }

  private competeForConversationResult!: Awaited<ReturnType<typeof competeForConversation>>
  async competeForConversation() {
    this.competeForConversationResult = await competeForConversation(this.tenant)
  }
  getOriginalConversation = () => this.competeForConversationResult.run
  getStarted = () => this.competeForConversationResult.started
  getContestedEvents = () => this.competeForConversationResult.interactions
  getDenied = () => this.competeForConversationResult.denied
  getConcurrentInsert = () => this.competeForConversationResult.concurrentInsert
  getReplay = () => this.competeForConversationResult.replay
  getNext = () => this.competeForConversationResult.next

  private competeForTriggerResult!: Awaited<ReturnType<typeof competeForTrigger>>
  async competeForTrigger() {
    this.competeForTriggerResult = await competeForTrigger(this.tenant)
  }
  getFirst = () => this.competeForTriggerResult.first
  getLater = () => this.competeForTriggerResult.later
  getFirstMatch = () => this.competeForTriggerResult.firstMatch
  getSecondMatch = () => this.competeForTriggerResult.secondMatch
  getDenial = () => this.competeForTriggerResult.denial
  getExhaustedMatch = () => this.competeForTriggerResult.exhaustedMatch
  getFreshMatch = () => this.competeForTriggerResult.freshMatch

  private reviseConversationLimitResult!: Awaited<ReturnType<typeof reviseConversationLimit>>
  async reviseConversationLimit() {
    this.reviseConversationLimitResult = await reviseConversationLimit(this.tenant)
  }
  getBusy = () => this.reviseConversationLimitResult.busy
  getSecond = () => this.reviseConversationLimitResult.second
  getStarts = () => this.reviseConversationLimitResult.starts

  private raceActionsResult!: Awaited<ReturnType<typeof raceActions>>
  async raceActions() {
    this.raceActionsResult = await raceActions(this.tenant)
  }
  getRaceActionsRun = () => this.raceActionsResult.run
  getRewriteError = () => this.raceActionsResult.rewriteError
  getPrematureClaim = () => this.raceActionsResult.prematureClaim
  getForeignClaim = () => this.raceActionsResult.foreignClaim
  getClaims = () => this.raceActionsResult.claims
  getCompletions = () => this.raceActionsResult.completions
  getPrompt = () => this.raceActionsResult.prompt
  getRetry = () => this.raceActionsResult.retry
  getEarlyReply = () => this.raceActionsResult.earlyReply
  getStaleReceipt = () => this.raceActionsResult.staleReceipt
  getConfirmed = () => this.raceActionsResult.confirmed
  getResumed = () => this.raceActionsResult.resumed
  getLast = () => this.raceActionsResult.last
  getLinkCompletion = () => this.raceActionsResult.completed
  getReplayError = () => this.raceActionsResult.replayError
  getReplayedComment = () => this.raceActionsResult.duplicateComment
  getReplayedReply = () => this.raceActionsResult.duplicateMessage
  getRepeatedClaim = () => this.raceActionsResult.repeatedClaim
  getActions = () => this.raceActionsResult.actions

  private routePendingReplyResult!: Awaited<ReturnType<typeof routePendingReply>>
  async routePendingReply() {
    this.routePendingReplyResult = await routePendingReply(this.tenant)
  }
  getWaitingConversation = () => this.routePendingReplyResult.run
  getDirect = () => this.routePendingReplyResult.direct
  getCompetingComment = () => this.routePendingReplyResult.competingComment
  getRoutePendingReplyInvalidEmail = () => this.routePendingReplyResult.invalidEmail
  getUnrelatedReply = () => this.routePendingReplyResult.unrelatedReply
  getPending = () => this.routePendingReplyResult.pending
  getAccepted = () => this.routePendingReplyResult.accepted
  getDuplicate = () => this.routePendingReplyResult.duplicate
  getBusyReply = () => this.routePendingReplyResult.busy
  getRepeatedComment = () => this.routePendingReplyResult.repeatedComment
  getHistory = () => this.routePendingReplyResult.history
  getSerializedHistory = () => this.routePendingReplyResult.serializedHistory
  getFreshConversation = () => this.routePendingReplyResult.freshConversation

  private expireWaitResult!: Awaited<ReturnType<typeof expireWait>>
  async expireWait() {
    this.expireWaitResult = await expireWait(this.tenant)
  }
  getWindow = () => this.expireWaitResult.window
  getLateReply = () => this.expireWaitResult.lateReply
  getExpireWaitReplay = () => this.expireWaitResult.replay
  getExpired = () => this.expireWaitResult.expired

  private retryFailuresResult!: Awaited<ReturnType<typeof retryFailures>>
  async retryFailures() {
    this.retryFailuresResult = await retryFailures(this.tenant)
  }
  getAttempts = () => this.retryFailuresResult.attempts
  getTimestamps = () => this.retryFailuresResult.timestamps
  getOriginalTimestamps = () => this.retryFailuresResult.originalTimestamps
  getFirstRetries = () => this.retryFailuresResult.firstRetries
  getLaterRetries = () => this.retryFailuresResult.laterRetries
  getStatuses = () => this.retryFailuresResult.statuses
  getLateReceipts = () => this.retryFailuresResult.lateReceipts
  getFurtherClaims = () => this.retryFailuresResult.furtherClaims
  getReplays = () => this.retryFailuresResult.replays
  getRecords = () => this.retryFailuresResult.records

  private stopAutomationResult!: Awaited<ReturnType<typeof stopAutomation>>
  async stopAutomation(options: {
    operation: 'disable' | 'archive'
    change: { type: 'toggle'; enabled: false } | { type: 'archiveAutomation' }
  }) {
    this.stopAutomationResult = await stopAutomation(this.tenant, options)
  }
  getSending = () => this.stopAutomationResult.sending
  getDisabledStarts = () => this.stopAutomationResult.disabled
  getArchiveConflicts = () => this.stopAutomationResult.archiveConflicts
  getEditError = () => this.stopAutomationResult.editError
  getEnableError = () => this.stopAutomationResult.enableError
  getRemovalError = () => this.stopAutomationResult.removalError
  getDeleteError = () => this.stopAutomationResult.deleteError
  getCancelledReplay = () => this.stopAutomationResult.replay
  getDisabledReplay = () => this.stopAutomationResult.disabledReplay
  getCancelledReply = () => this.stopAutomationResult.lateReply
  getPendingClaim = () => this.stopAutomationResult.pendingClaim
  getLateReceipt = () => this.stopAutomationResult.lateReceipt
  getConversations = () => this.stopAutomationResult.conversations
  getCancelled = () => this.stopAutomationResult.cancelled
  getWaitingStep = () => this.stopAutomationResult.waitingStep
  getFreshStarts = () => this.stopAutomationResult.freshStarts

  private reassignAccountResult!: Awaited<ReturnType<typeof reassignAccount>>
  async reassignAccount() {
    this.reassignAccountResult = await reassignAccount(this.tenant)
  }
  getLinkedTenantId = () => this.reassignAccountResult.tenantId
  getUnlinked = () => this.reassignAccountResult.unlinked
  getInvalidUpdates = () => this.reassignAccountResult.invalidUpdates
  getReassignment = () => this.reassignAccountResult.reassignment
  getCrossProfile = () => this.reassignAccountResult.crossProfile
  getRouted = () => this.reassignAccountResult.routed

  private violateConstraintsResult!: Awaited<ReturnType<typeof violateConstraints>>
  async violateConstraints() {
    this.violateConstraintsResult = await violateConstraints(this.tenant)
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

  private expireInFlightResult!: Awaited<ReturnType<typeof expireInFlight>>
  async expireInFlight() {
    this.expireInFlightResult = await expireInFlight(this.tenant)
  }
  getExpireInFlightRun = () => this.expireInFlightResult.run
  getClosed = () => this.expireInFlightResult.closed
  getClosedAt = () => this.expireInFlightResult.closedAt
  getDelivery = () => this.expireInFlightResult.delivery
  getExpiredReceipt = () => this.expireInFlightResult.lateReceipt
  getNextClaim = () => this.expireInFlightResult.nextClaim

  private upgradeLegacyWaitsResult!: Awaited<ReturnType<typeof upgradeLegacyWaits>>
  async upgradeLegacyWaits() {
    this.upgradeLegacyWaitsResult = await upgradeLegacyWaits()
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

  private deliverDelayedReplyResult!: Awaited<ReturnType<typeof deliverDelayedReply>>
  async deliverDelayedReply() {
    this.deliverDelayedReplyResult = await deliverDelayedReply(this.tenant)
  }
  getOld = () => this.deliverDelayedReplyResult.old
  getOriginalPrompt = () => this.deliverDelayedReplyResult.run
  getDelayed = () => this.deliverDelayedReplyResult.delayed
  getDelayedThread = () => this.deliverDelayedReplyResult.delayedThread
  getInvalidReply = () => this.deliverDelayedReplyResult.invalidReply
  getDelayedInteractions = () => this.deliverDelayedReplyResult.interactions
  getOldInteraction = () => this.deliverDelayedReplyResult.oldInteraction
  getReplayedMessage = () => this.deliverDelayedReplyResult.duplicate
  getCurrent = () => this.deliverDelayedReplyResult.current

  private replaceVersionResult!: Awaited<ReturnType<typeof replaceVersion>>
  async replaceVersion() {
    this.replaceVersionResult = await replaceVersion(this.tenant)
  }
  getMia = () => this.replaceVersionResult.mia
  getQuestion = () => this.replaceVersionResult.question
  getVersions = () => this.replaceVersionResult.versions
  getVersionStatuses = () => this.replaceVersionResult.statuses
  getOldReply = () => this.replaceVersionResult.oldReply
  getNewReply = () => this.replaceVersionResult.newReply

  private editActiveRevisionResult!: Awaited<ReturnType<typeof editActiveRevision>>
  async editActiveRevision() {
    this.editActiveRevisionResult = await editActiveRevision(this.tenant)
  }
  getNewDraft = () => this.editActiveRevisionResult.draft
  getProfileId = () => this.editActiveRevisionResult.tenantId
  getEditedRevision = () => this.editActiveRevisionResult.edited
  getFirstConversation = () => this.editActiveRevisionResult.first
  getPrematureReplacement = () => this.editActiveRevisionResult.prematureReplacement
  getClaim = () => this.editActiveRevisionResult.claim
  getArchivedRevision = () => this.editActiveRevisionResult.archived

  private repairAccountResult!: Awaited<ReturnType<typeof repairAccount>>
  async repairAccount() {
    this.repairAccountResult = await repairAccount()
  }
  getConflict = () => this.repairAccountResult.conflict
  getOldAccount = () => this.repairAccountResult.oldAccount
  getRepairAccountReplay = () => this.repairAccountResult.replay
  getResumedConversation = () => this.repairAccountResult.resumed
  getMigratedActions = () => this.repairAccountResult.actions
  getRepairAccountClaim = () => this.repairAccountResult.claim
}

async function newTenant() {
  const handle = `shop_${crypto.randomUUID().slice(0, 8)}`
  const { tenant_id } = await commit(db, { type: 'tenant', name: 'Shop', handle })
  await linkInstagramAccount(db, tenant_id, `account-${tenant_id}`)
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

async function upgradeEventIds(tenant: TestTenant) {
  const directory = await mkdtemp(join(tmpdir(), 'bloatato-test-'))
  let disk = await openConsole(directory)
  try {
    const { tenant_id } = await commit(disk, { type: 'tenant', name: tenant.name, handle: tenant.handle })
    const { automationId } = await commit(disk, { type: 'automation', tenant_id, draft_config })
    const key = { tenant_id, id: automationId!, revision: 1 }
    await commit(disk, { ...key, type: 'approve', input: 'pricing', email: 'a@example.org' })
    const active = await commit(disk, { ...key, type: 'toggle', enabled: true })
    const { enabled_at } = active.automations[0]

    await linkInstagramAccount(disk, tenant_id, 'shop')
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

async function deleteProfile(tenant: TestTenant) {
  const { tenant_id } = tenant
  const other = await newTenant()
  for (const t of [tenant, other]) await commit(db, { type: 'automation', tenant_id: t.tenant_id, draft_config })
  const edited = await commit(db, { ...tenant, type: 'tenant', name: 'Renamed' })
  const editedName = edited.tenants.find((t) => t.tenant_id === tenant_id)?.name
  const deletionError = await rejection(commit(db, { type: 'removeTenant', tenant_id }))
  const result = await readConsole(db)
  const profileExists = result.tenants.some((t) => t.tenant_id === tenant_id)
  const automationExists = result.automations.some((a) => a.tenant_id === tenant_id)
  const otherAutomationExists = result.automations.some((a) => a.tenant_id === other.tenant_id)

  return { editedName, deletionError, profileExists, automationExists, otherAutomationExists }
}

async function publishRevisions(tenant: TestTenant) {
  const { tenant_id } = tenant
  const result = await commit(db, { type: 'automation', tenant_id, draft_config })
  const row = result.automations.find((a) => a.tenant_id === tenant_id)!

  const { id, revision } = row
  const enable = { type: 'toggle', id, tenant_id, revision, enabled: true } as const
  const approve = { type: 'approve' as const, id, tenant_id, revision, input: 'Pricing', emails: ['a@example.org'] }
  const foreignEnable = await rejection(commit(db, { ...enable, tenant_id: (await newTenant()).tenant_id }))
  const prematureEnable = await rejection(commit(db, enable))
  const unmatchedInput = await rejection(commit(db, { ...approve, input: 'hi' }))
  const invalidEmail = await rejection(commit(db, { ...approve, emails: ['invalid'] }))
  const extraEmail = await rejection(commit(db, { ...approve, emails: ['a@example.org', 'b@example.org'] }))
  const multipleRuns = await rejection(commit(db, { ...approve, runs: [approve, approve] }))
  const reviewed = await commit(db, approve)
  const observedReviewed = reviewed.automations.find((a) => a.id === id)
  const first = await commit(db, enable)
  const firstActivation = first.automations.find((a) => a.id === id)?.enabled_at
  const originalDate = '2024-05-18T11:30:00.000Z'
  await db
    .updateTable('automations')
    .set({ enabled_at: originalDate })
    .where('tenant_id', '=', tenant_id)
    .where('id', '=', id)
    .execute()
  const repeated = await commit(db, enable)
  const repeatedActivation = repeated.automations.find((a) => a.id === id)?.enabled_at
  const steps = [{ ...trigger, keyword: 'info' }, dm]
  await commit(db, { type: 'automation', id, tenant_id, revision, draft_config: { ...draft_config, steps } })
  const edited = (await readConsole(db)).automations.find((a) => a.id === id)
  const staleApproval = await rejection(commit(db, approve))
  const unapprovedRevision = await rejection(commit(db, { ...enable, revision: 2 }))
  const approved = await commit(db, { ...approve, revision: 2, input: 'info', emails: undefined })
  const approvedActivation = approved.automations.find((a) => a.id === id)?.enabled_at
  const active = await commit(db, { ...enable, revision: 2 })
  const replacement = active.automations.find((a) => a.id === id)!

  const replacementDate = replacement.enabled_at
  const off = await commit(db, { ...enable, revision: 2, enabled: false })
  const disabled = off.automations.find((a) => a.id === id)
  const removeError = await rejection(commit(db, { type: 'removeAutomation', id, tenant_id, revision: 2 }))
  const remove = { type: 'archiveAutomation' as const, id, tenant_id, revision: 2 }
  const staleArchive = await rejection(commit(db, { ...remove, revision: 1 }))
  const foreignArchive = await rejection(commit(db, { ...remove, tenant_id: (await newTenant()).tenant_id }))
  const removed = await commit(db, remove)
  const archived = removed.automations.find((a) => a.id === id)
  const archivedEnable = await rejection(commit(db, { ...enable, revision: 2 }))

  return {
    originalDate,
    steps,
    draft: row,
    foreignEnable,
    prematureEnable,
    unmatchedInput,
    invalidEmail,
    extraEmail,
    multipleRuns,
    reviewed: observedReviewed,
    firstActivation,
    repeatedActivation,
    edited,
    staleApproval,
    unapprovedRevision,
    approvedActivation,
    replacement,
    replacementDate,
    disabled,
    removeError,
    staleArchive,
    foreignArchive,
    archived,
    archivedEnable,
  }
}

async function compareTriggers(tenant: TestTenant) {
  const item = newAutomation(tenant.tenant_id, draft_config)
  const other = newAutomation((await newTenant()).tenant_id, draft_config)
  const check = (keyword: string, input?: string) =>
    conflicts([item, other], tenant.tenant_id, undefined, { ...trigger, keyword }, input)
  const exact = check('PRICING')
  const prefix = check('pric')
  const longer = check('Pricing guide')
  const unrelated = check('guide')
  const matchingInput = check('guide', 'Pricing guide')
  const self = conflicts([item], tenant.tenant_id, item.id, trigger)
  const otherChannel = conflicts([item], tenant.tenant_id, undefined, incoming)

  return { exact, prefix, longer, unrelated, matchingInput, self, otherChannel }
}

async function raceEdits(tenant: TestTenant) {
  const { tenant_id } = tenant
  const created = await commit(db, { type: 'automation', tenant_id, draft_config })
  const id = created.automationId!
  await commit(db, { type: 'approve', tenant_id, id, revision: 1, input: 'pricing', emails: ['a@example.org'] })
  await commit(db, { type: 'toggle', tenant_id, id, revision: 1, enabled: true })
  const edit = (keyword: string, revision: number) =>
    commit(db, { type: 'automation', tenant_id, id, revision, draft_config: readConfig({ ...legacy, keyword }) })
  const results = await Promise.allSettled([edit('new', 1), edit('another', 1)])
  const acceptedEdits = results.filter((r) => r.status === 'fulfilled')
  const staleWriter = results.find((r) => r.status === 'rejected')?.reason
  const state = await edit('guide', 2)
  const item = state.automations.find((a) => a.id === id)!

  const observedConflicts = conflicts([item], tenant_id, undefined, trigger)

  return { acceptedEdits, staleWriter, saved: item, conflicts: observedConflicts }
}

async function submitUnsafeValues(tenant: TestTenant) {
  const duplicateHandle = await rejection(
    commit(db, { type: 'tenant', handle: `@${tenant.handle.toUpperCase()}`, name: 'Other' }),
  )
  const unsafeLink = () => readConfig({ ...legacy, link: 'javascript:alert(1)' })

  return { duplicateHandle, unsafeLink }
}

function simulateReplies(tenant: TestTenant) {
  const missed = simulate(tenant, draft_config.steps, 'hi')
  const invalid = simulate(tenant, draft_config.steps, 'PRICING please', ['oops'])
  const completed = simulate(tenant, draft_config.steps, 'PRICING please', ['test@example.com'])

  return { missed, invalid, completed }
}

async function saveLegacyWorkflow(tenant: TestTenant) {
  const { tenant_id } = tenant
  const id = crypto.randomUUID()
  await db
    .insertInto('automations')
    .values({
      tenant_id,
      id,
      enabled_at: activation,
      draft_config: legacy,
      revision: 1,
      approved_at: activation,
      active_config: legacy,
      active_revision: 1,
    })
    .execute()
  const saved = (await readConsole(db)).automations.find((a) => a.id === id)!
  const observedActivation = saved.enabled_at
  const legacyConfig = saved.draft_config
  await commit(db, { type: 'automation', tenant_id, id, revision: 1, draft_config: saved.draft_config })
  const stored = await db.selectFrom('automations').selectAll().where('tenant_id', '=', tenant_id).executeTakeFirst()

  return { tenantId: tenant_id, automationId: id, activation: observedActivation, legacyConfig, stored }
}

async function runWorkflow(tenant: TestTenant, { steps }: { steps: Step[] }) {
  const state = await commit(db, {
    type: 'automation',
    tenant_id: tenant.tenant_id,
    draft_config: { ...draft_config, steps },
  })
  const saved = state.automations.find((a) => a.tenant_id === tenant.tenant_id)!
  const savedSteps = saved.draft_config.steps
  const simulation = simulate(tenant, saved.draft_config.steps, 'PRICING')

  return { savedSteps, simulation }
}

async function filterMessages(tenant: TestTenant) {
  const invalidStages = []

  const message = 'My email is mia+test@example.org, thanks!'
  for (const invalid of [
    'No address',
    'a..b@example.com',
    'a@-example.org',
    'a@ex_ample.org',
    'a@example.org@email.com',
  ]) {
    invalidStages.push(simulate(tenant, [wait, dm], invalid).stage)
  }
  const validStage = simulate(tenant, [wait, dm], message).stage
  const steps = [trigger, dm, { ...wait, keyword: 'guide' }, link, incoming, dm]
  const { tenant_id } = tenant
  const saved = await commit(db, { type: 'automation', tenant_id, draft_config: { ...draft_config, steps } })
  const observedConflicts = conflicts(saved.automations, tenant_id, undefined, incoming)
  const missingKeyword = simulate(tenant, steps, 'pricing', [message, 'yes'])
  const replies = [`guide ${message}`]
  const observedWaiting = simulate(tenant, steps, 'pricing', replies)
  const approve = {
    type: 'approve',
    tenant_id,
    id: saved.automationId,
    revision: 1,
    runs: [{ input: 'pricing', replies }],
  }
  const incompleteApproval = await rejection(commit(db, approve))
  replies.push('Yes please!')
  const completed = simulate(tenant, steps, 'pricing', replies)
  const result = await commit(db, approve)
  const approvalDate = result.automations.find((a) => a.id === saved.automationId)?.approved_at

  return {
    invalidStages,
    validStage,
    conflicts: observedConflicts,
    missingKeyword,
    waiting: observedWaiting,
    incompleteApproval,
    completed,
    approvalDate,
  }
}

async function convertLinearGraph(tenant: TestTenant) {
  const { tenant_id } = tenant
  const oldTrigger = { event: 'comment.received' as const, keyword: 'pricing' }
  const fixed = {
    name: 'Pricing',
    cover: 1,
    nodes: {
      trigger: oldTrigger,
      send_comment: { after: 'trigger', text: legacy.reply },
      send_dm: { after: 'send_comment', text: legacy.prompt },
      wait_email: { after: 'send_dm' },
      send_link: { after: 'wait_email', text: legacy.followUp, link: legacy.link },
    },
  }
  const graph = {
    name: 'Pricing',
    cover: 1,
    flows: [
      {
        trigger: oldTrigger,
        actions: [
          { id: 'a', after: 'trigger', type: 'send_comment' as const, text: reply.text },
          { id: 'b', after: 'a', type: 'send_dm' as const, text: dm.text, reply: { id: 'r', containsEmail: true } },
          { id: 'c', after: 'r', type: 'send_dm' as const, text: link.text },
        ],
      },
    ],
  }
  await db
    .insertInto('automations')
    .values({
      tenant_id,
      id: crypto.randomUUID(),
      enabled_at: activation,
      draft_config: graph,
      revision: 2,
      approved_at: null,
      active_config: fixed,
      active_revision: 1,
    })
    .execute()
  const row = (await readConsole(db)).automations.find((a) => a.tenant_id === tenant_id)!
  const draft = row.draft_config
  const active = row.active_config
  const saved = await commit(db, { type: 'automation', tenant_id, draft_config: graph })
  const observedSaved = saved.automations.find((a) => a.id === saved.automationId)?.draft_config

  return { draft, active, saved: observedSaved }
}

async function repairBranches(tenant: TestTenant) {
  const creationErrors = []
  const branches = []
  const approvalErrors = []
  const enableErrors = []
  const repaired = []

  const { tenant_id } = tenant
  const start = { event: 'comment.received' as const, keyword: 'pricing' }
  const publicReply = { id: 'a', after: 'trigger', type: 'send_comment' as const, text: reply.text }
  const prompt = { id: 'b', after: 'trigger', type: 'send_dm' as const, text: dm.text }
  for (const flows of [
    [{ trigger: start, actions: [publicReply, prompt] }],
    [
      { trigger: start, actions: [publicReply] },
      { trigger: start, actions: [prompt] },
    ],
  ]) {
    const old = { name: 'Pricing', cover: 1, flows }
    creationErrors.push(await rejection(commit(db, { type: 'automation', tenant_id, draft_config: old })))
    const key = { tenant_id, id: crypto.randomUUID(), revision: 1 }
    await db
      .insertInto('automations')
      .values({
        ...key,
        draft_config: old,
        approved_at: activation,
        enabled_at: activation,
        active_config: old,
        active_revision: 1,
      })
      .execute()
    const off = await commit(db, { ...key, type: 'toggle', enabled: false })
    const stored = off.automations.find((a) => a.id === key.id)!
    branches.push(stored.draft_config.repair)
    approvalErrors.push(await rejection(commit(db, { ...key, type: 'approve', input: 'pricing' })))
    enableErrors.push(await rejection(commit(db, { ...key, type: 'toggle', enabled: true })))
    const saved = await commit(db, {
      ...key,
      type: 'automation',
      draft_config: { ...draft_config, steps: stored.draft_config.repair![1] },
    })
    repaired.push(saved.automations.find((a) => a.id === key.id))
  }

  return { creationErrors, branches, approvalErrors, enableErrors, repaired }
}

async function submitInvalidWorkflows(tenant: TestTenant) {
  const workflowErrors = []
  const connectionErrors = []

  for (const steps of [
    [],
    [reply],
    [trigger],
    [trigger, wait, dm],
    [trigger, reply, wait, trigger, dm],
    [trigger, dm, trigger, dm, link],
    [incoming, reply],
    [trigger, dm, dm],
    [trigger, dm, reply, dm],
    [trigger, dm, wait],
    [{ ...trigger, containsEmail: true }, reply],
    [trigger, { ...reply, kind: 'trigger' }],
    [trigger, { kind: 'action', type: 'dm.received', text: 'Hello' }],
    [trigger, { ...dm, type: 'spam' }],
    [trigger, { ...dm, text: ' ' }],
    [trigger, { ...dm, text: 'x'.repeat(2550) }],
    [trigger, { ...dm, after: 'trigger' }],
    [trigger, { ...dm, reply: wait }],
    [trigger, { type: 'dm.send', text: 'Hello' }],
  ]) {
    workflowErrors.push(
      await rejection(
        commit(db, { type: 'automation', tenant_id: tenant.tenant_id, draft_config: { ...draft_config, steps } }),
      ),
    )
  }
  const action = { type: 'send_dm', id: 'a', after: 'trigger', text: 'Hi' }
  for (const actions of [[action, action], [{ ...action, after: 'a' }], [{ ...action, after: 'missing' }]]) {
    const nodes = { trigger: { event: 'message.received' }, actions }
    connectionErrors.push(
      await rejection(
        commit(db, { type: 'automation', tenant_id: tenant.tenant_id, draft_config: { name: 'Old', cover: 1, nodes } }),
      ),
    )
  }

  return { workflowErrors, connectionErrors }
}

async function submitMalformedPayloads(tenant: TestTenant) {
  const errors = []

  const { tenant_id } = tenant
  const saved = await commit(db, { type: 'automation', tenant_id, draft_config })
  const key = { tenant_id, id: saved.automationId, revision: 1 }
  for (const payload of [
    null,
    {},
    { ...key, type: 'toggle', enabled: 'false' },
    { ...key, type: 'removeAutomation', revision: undefined },
    { ...key, type: 'approve', runs: [{ input: 'pricing', replies: 'mia@example.org' }] },
    { ...key, type: 'automation', draft_config: { ...draft_config, steps: [trigger, null] } },
    {
      ...key,
      type: 'automation',
      draft_config: { ...draft_config, steps: [trigger, { ...reply, text: 'x'.repeat(501) }] },
    },
  ])
    errors.push(await rejection(commit(db, payload)))
  const unchanged = (await readConsole(db)).automations.find((a) => a.id === key.id)

  return { key, errors, unchanged }
}

async function omitRequiredActions(tenant: TestTenant) {
  const createErrors = []
  const updateErrors = []
  const approvalErrors = []
  const enableErrors = []

  const { tenant_id } = tenant
  const saved = await commit(db, { type: 'automation', tenant_id, draft_config })
  const key = { tenant_id, id: saved.automationId!, revision: 1 }
  for (const steps of [[trigger], [trigger, reply, dm, wait]]) {
    const incomplete = { ...draft_config, steps }
    const create = { type: 'automation' as const, tenant_id, draft_config: incomplete }
    createErrors.push(await rejection(commit(db, create)))
    updateErrors.push(await rejection(commit(db, { ...create, ...key })))

    const stored = { ...key, id: crypto.randomUUID() }
    await db
      .insertInto('automations')
      .values({
        ...stored,
        draft_config: incomplete,
        approved_at: activation,
        enabled_at: null,
        active_config: null,
        active_revision: null,
      })
      .execute()
    approvalErrors.push(await rejection(commit(db, { ...stored, type: 'approve', input: 'pricing' })))
    enableErrors.push(await rejection(commit(db, { ...stored, type: 'toggle', enabled: true })))
  }
  const unchanged = (await readConsole(db)).automations.find((a) => a.id === key.id)

  return { key, createErrors, updateErrors, approvalErrors, enableErrors, unchanged }
}

async function submitInvalidFields(tenant: TestTenant) {
  const handleErrors = []
  const fieldErrors = []
  const missingProfiles = []

  const { tenant_id } = tenant
  const profile = { ...tenant, type: 'tenant' as const }
  for (const handle of ['.', 'a..b', '.abc', 'name.', 'a b', 'a'.repeat(31)]) {
    handleErrors.push(await rejection(commit(db, { ...profile, handle })))
  }
  const nameError = await rejection(commit(db, { ...profile, name: '  ' }))
  const create = { type: 'automation' as const, tenant_id, draft_config }
  for (const fields of [
    { name: ' ' },
    { name: 'a'.repeat(81) },
    { name: 'foo\0bar' },
    { cover: -1 },
    { replyDays: 0 },
    { replyDays: 366 },
    { replyDays: 1.5 },
    { maxConversationsPerPerson: 0 },
    { maxConversationsPerPerson: -1 },
    { maxConversationsPerPerson: 1.5 },
    { maxConversationsPerPerson: '1' },
    { steps: [{ ...trigger, keyword: ' ' }, reply] },
  ]) {
    fieldErrors.push(await rejection(commit(db, { ...create, draft_config: { ...draft_config, ...fields } })))
  }
  const missingId = await rejection(commit(db, { ...create, revision: 1 }))
  const remove = { type: 'removeTenant' as const, tenant_id }
  await commit(db, remove)
  for (const change of [remove, profile, create]) missingProfiles.push(await rejection(commit(db, change)))

  return { handleErrors, nameError, fieldErrors, missingId, missingProfiles }
}

async function removeUnmatchedProfile(tenant: TestTenant) {
  const { tenant_id } = tenant
  const unmatched = await receive(tenant_id, event)
  await commit(db, { type: 'removeTenant', tenant_id })
  const observedInteractions = await db
    .selectFrom('interactions')
    .selectAll()
    .where('tenant_id', '=', tenant_id)
    .execute()

  return { unmatched, interactions: observedInteractions }
}

async function continueWithComment(tenant: TestTenant) {
  const { tenant_id } = tenant
  const next: Trigger = { ...trigger, keyword: 'guide' }
  const sequence = [
    trigger,
    { ...reply, text: 'DM your email' },
    wait,
    { ...dm, text: 'Comment guide for your link' },
    next,
    reply,
    link,
  ]
  const wrongKeyword = simulate(tenant, sequence, 'pricing', [message.text, 'wrong'])
  const correctKeyword = simulate(tenant, sequence, 'pricing', [message.text, 'guide'])
  await enable(tenant_id, sequence)
  const [run] = await receive(tenant_id, event)
  const first = (await claimAction(db, actionKey(run)))!
  const commentRecipient = first.recipient
  await finishAction(db, first, { resultId: 'public' })
  const [resumed] = await receive(tenant_id, message)
  const second = (await claimAction(db, actionKey(resumed)))!
  const dmRecipient = second.recipient
  await finishAction(db, second, { resultId: 'private' })
  const followUp = { ...event, eventId: 'second-comment', text: 'Guide please', occurredAt: Date.now() }
  const wrongComment = await receive(tenant_id, { ...followUp, eventId: 'wrong', text: 'unrelated' })
  const staleComment = await receive(tenant_id, { ...followUp, eventId: 'stale', occurredAt: event.occurredAt })
  const [continued] = await receive(tenant_id, followUp)

  const duplicateComment = await receive(tenant_id, followUp)
  const timeline = await db
    .selectFrom('interactions')
    .select(['event_id', 'conversation_id', 'step_index', 'outcome'])
    .where('tenant_id', '=', tenant_id)
    .orderBy('event_id')
    .execute()

  const third = (await claimAction(db, actionKey(continued)))!
  const publicRecipient = third.recipient
  const sent = (await finishAction(db, third, { resultId: 'next-public' }))!
  const final = (await claimAction(db, actionKey(sent)))!
  const privateRecipient = final.recipient
  const observedCompleted = await finishAction(db, final, { resultId: 'guide' })

  return {
    run,
    followUp,
    wrongKeyword,
    correctKeyword,
    commentRecipient,
    dmRecipient,
    wrongComment,
    staleComment,
    continued,
    duplicateComment,
    timeline,
    publicRecipient,
    privateRecipient,
    completed: observedCompleted,
  }
}

async function competeForConversation(tenant: TestTenant) {
  const { tenant_id } = tenant
  await enable(tenant_id, [trigger, reply])
  const inputs = [event, { ...event, eventId: 'concurrent' }]
  const started = (await Promise.all(inputs.map((input) => receive(tenant_id, input)))).flat()

  const [run] = started
  const denied = inputs.find((input) => input.eventId !== run.event_id)!
  const history = await db.selectFrom('interactions').selectAll().where('tenant_id', '=', tenant_id).execute()

  const observedDenied = history.find((row) => row.event_id === denied.eventId)
  const concurrentInsert = await rejection(
    db
      .insertInto('conversations')
      .values({ ...run, id: crypto.randomUUID(), event_id: denied.eventId })
      .execute(),
  )
  await finishAction(db, (await claimAction(db, actionKey(run)))!, { resultId: 'sent' })
  const replay = await receive(tenant_id, denied)
  const next = await receive(tenant_id, { ...event, eventId: 'again' })

  return { run, started, interactions: history, denied: observedDenied, concurrentInsert, replay, next }
}

async function competeForTrigger(tenant: TestTenant) {
  const { tenant_id } = tenant
  const later = await enable(tenant_id, [trigger, dm])
  const first = await enable(tenant_id, [trigger, reply], 1)
  await db.updateTable('automations').set({ enabled_at: activation }).where('id', '=', first.id).execute()
  const runs = await receive(tenant_id, event)

  await finishAction(db, (await claimAction(db, actionKey(runs[0])))!, { resultId: 'sent' })
  const secondMatch = await receive(tenant_id, { ...event, eventId: 'again' })
  const denial = await db
    .selectFrom('interactions')
    .select(['denied_reason', 'conversation_id', 'outcome'])
    .where('tenant_id', '=', tenant_id)
    .where('event_id', '=', 'again')
    .executeTakeFirst()
  const exhaustedMatch = await receive(tenant_id, { ...event, eventId: 'another', contactId: 'leo' })
  await commit(db, { ...first, type: 'toggle', enabled: false })
  const freshMatch = await receive(tenant_id, { ...event, eventId: 'fresh' })

  return { first, later, firstMatch: runs, secondMatch, denial, exhaustedMatch, freshMatch }
}

async function reviseConversationLimit(tenant: TestTenant) {
  const starts = []

  const { tenant_id } = tenant
  const steps = [trigger, reply]
  const key = await enable(tenant_id, steps, 2)
  const [run] = await receive(tenant_id, event)
  const observedBusy = await receive(tenant_id, { ...event, eventId: 'busy' })
  for (const error of ['transient', 'permanent'] as const) {
    await finishAction(db, (await claimAction(db, actionKey(run)))!, { error })
  }
  const observedSecond = await receive(tenant_id, { ...event, eventId: 'second' })
  await commit(db, { ...key, type: 'toggle', enabled: false })
  for (const [revision, maxConversationsPerPerson] of [
    [2, 2],
    [3, null],
  ] as const) {
    await commit(db, {
      ...key,
      revision: revision - 1,
      type: 'automation',
      draft_config: { ...draft_config, steps, maxConversationsPerPerson },
    })
    await commit(db, { ...key, revision, type: 'approve', input: 'pricing' })
    await commit(db, { ...key, revision, type: 'toggle', enabled: true })
    starts.push((await receive(tenant_id, { ...event, eventId: `revision-${revision}` })).length)
  }

  return { busy: observedBusy, second: observedSecond, starts }
}

async function raceActions(tenant: TestTenant) {
  const { tenant_id } = tenant
  const key = await enable(tenant_id)
  const [run] = await receive(tenant_id, event)
  const first = actionKey(run)
  const rewriteError = await rejection(
    db
      .updateTable('conversations')
      .set({ steps: [trigger, link] })
      .where('id', '=', run.id)
      .execute(),
  )
  const prematureClaim = await claimAction(db, { ...first, step_index: 2 })
  const foreignClaim = await claimAction(db, { ...first, tenant_id: crypto.randomUUID() })
  const claims = (await Promise.all([claimAction(db, first), claimAction(db, first)])).filter(Boolean)

  const complete = () => finishAction(db, claims[0]!, { resultId: 'public' })
  const results = (await Promise.all([complete(), complete()])).filter(Boolean)

  const second = actionKey(results[0]!)
  await commit(db, { ...key, type: 'automation', draft_config: { ...draft_config, steps: [trigger, link] } })
  const prompt = (await claimAction(db, second))!

  await finishAction(db, prompt, { error: 'transient' })
  const retry = (await claimAction(db, second))!

  const earlyReply = await rejection(receive(tenant_id, message))
  const staleReceipt = await finishAction(db, prompt, { resultId: 'stale' })
  const confirmed = await finishAction(db, retry, { resultId: 'private' })
  const [resumed] = await receive(tenant_id, { ...message, replyTo: 'private' })

  const last = (await claimAction(db, actionKey(resumed)))!

  const observedCompleted = await finishAction(db, last, { resultId: 'link' })
  const replayError = await rejection(
    db.updateTable('conversations').set({ status: 'running', step_index: 1 }).where('id', '=', run.id).execute(),
  )
  const duplicateComment = await receive(tenant_id, event)
  const duplicateMessage = await receive(tenant_id, message)
  const repeatedClaim = await claimAction(db, first)
  const observedActions = await db.selectFrom('actions').selectAll().where('tenant_id', '=', tenant_id).execute()

  return {
    run,
    rewriteError,
    prematureClaim,
    foreignClaim,
    claims,
    completions: results,
    prompt,
    retry,
    earlyReply,
    staleReceipt,
    confirmed,
    resumed,
    last,
    completed: observedCompleted,
    replayError,
    duplicateComment,
    duplicateMessage,
    repeatedClaim,
    actions: observedActions,
  }
}

async function routePendingReply(tenant: TestTenant) {
  const { tenant_id } = tenant
  await enable(tenant_id, [trigger, dm, wait, link])
  const direct = await enable(tenant_id, [incoming, dm])
  const run = await waitForReply(tenant_id)
  const other = { ...event, eventId: 'other' }
  const competingComment = await receive(tenant_id, other)
  const invalidEmail = await receive(tenant_id, { ...message, eventId: 'invalid', text: 'not email' })
  const unrelatedReply = await receive(tenant_id, { ...message, eventId: 'unrelated', replyTo: 'different' })
  const pending = await db.selectFrom('conversations').selectAll().where('id', '=', run.id).executeTakeFirst()
  const delivered = await Promise.all([receive(tenant_id, message), receive(tenant_id, message)])
  const accepted = delivered.flat()
  const duplicate = await receive(tenant_id, message)
  const observedBusy = await receive(tenant_id, { ...message, eventId: 'busy' })
  const last = (await claimAction(db, actionKey(delivered.flat()[0])))!
  await finishAction(db, last, { resultId: 'link' })
  const repeatedComment = await receive(tenant_id, other)
  const history = await db.selectFrom('interactions').selectAll().where('tenant_id', '=', tenant_id).execute()

  const serializedHistory = JSON.stringify(history)
  const freshConversation = await receive(tenant_id, { ...message, eventId: 'fresh' })

  return {
    run,
    direct,
    competingComment,
    invalidEmail,
    unrelatedReply,
    pending,
    accepted,
    duplicate,
    busy: observedBusy,
    repeatedComment,
    history,
    serializedHistory,
    freshConversation,
  }
}

async function expireWait(tenant: TestTenant) {
  const { tenant_id } = tenant
  await enable(tenant_id, [trigger, dm, wait, link])
  const run = await waitForReply(tenant_id)
  const window = run.expires_at!.getTime() - Date.now()
  await db
    .updateTable('conversations')
    .set({ expires_at: new Date(0) })
    .where('id', '=', run.id)
    .execute()
  const lateReply = await receive(tenant_id, message)
  const replay = await receive(tenant_id, event)
  const observedExpired = await db
    .selectFrom('conversations')
    .select('status')
    .where('id', '=', run.id)
    .executeTakeFirst()

  return { window, lateReply, replay, expired: observedExpired }
}

async function retryFailures(tenant: TestTenant) {
  const attempts = []
  const timestamps = []
  const originalTimestamps = []
  const firstRetries = []
  const laterRetries = []
  const statuses = []
  const lateReceipts = []
  const furtherClaims = []
  const replays = []
  const records = []

  const { tenant_id } = tenant
  await enable(tenant_id, [trigger, reply])
  for (const [error, limit] of [
    ['transient', 4, 'failed'],
    ['permanent', 1, 'failed'],
    ['unknown', 1, 'unknown'],
  ] as const) {
    const [run] = await receive(tenant_id, { ...event, eventId: error })
    const key = actionKey(run)
    let firstAttempt: Date | null = null
    for (let i = 1; i <= limit; i++) {
      const claim = (await claimAction(db, key))!
      attempts.push(claim.attempts)
      timestamps.push(claim.attempted_at)
      firstAttempt ??= claim.attempted_at
      originalTimestamps.push(claim.attempted_at!.getTime() === firstAttempt!.getTime())
      if (i === 1) firstRetries.push(claim.retried_at)
      if (i > 1) laterRetries.push(claim.retried_at)
      const result = await finishAction(db, claim, { error })
      statuses.push(result?.status)
      lateReceipts.push(await finishAction(db, claim, { resultId: 'late' }))
    }
    furtherClaims.push(await claimAction(db, key))
    replays.push(await receive(tenant_id, { ...event, eventId: error }))
    const savedRecords = await db.selectFrom('actions').selectAll().where('conversation_id', '=', run.id).execute()
    records.push(savedRecords)
  }

  return {
    attempts,
    timestamps,
    originalTimestamps,
    firstRetries,
    laterRetries,
    statuses,
    lateReceipts,
    furtherClaims,
    replays,
    records,
  }
}

async function stopAutomation(
  tenant: TestTenant,
  {
    operation,
    change,
  }: { operation: 'disable' | 'archive'; change: { type: 'toggle'; enabled: false } | { type: 'archiveAutomation' } },
) {
  const archiveConflicts = []
  const editError = []
  const enableError = []
  const removalError = []
  const deleteError = []

  const { tenant_id } = tenant
  const key = await enable(tenant_id, [trigger, dm, wait, link])
  const waiting = await waitForReply(tenant_id)
  const [pending] = await receive(tenant_id, { ...event, eventId: 'pending', contactId: 'jay' })
  const [active] = await receive(tenant_id, { ...event, eventId: 'active', contactId: 'leo' })
  const sending = (await claimAction(db, actionKey(active)))!

  const result = await commit(db, { ...key, ...change })
  const observedDisabled = await receive(tenant_id, { ...event, eventId: 'disabled' })
  if (operation === 'disable') {
    await commit(db, { ...key, type: 'toggle', enabled: true })
  }
  if (operation === 'archive') {
    archiveConflicts.push(conflicts(result.automations, tenant_id, undefined, trigger))
    editError.push(await rejection(commit(db, { ...key, type: 'automation', draft_config })))
    enableError.push(await rejection(commit(db, { ...key, type: 'toggle', enabled: true })))
    removalError.push(await rejection(commit(db, { type: 'removeTenant', tenant_id })))
    deleteError.push(await rejection(db.deleteFrom('automations').where('id', '=', key.id).execute()))
  }
  const replay = await receive(tenant_id, event)
  const disabledReplay = await receive(tenant_id, { ...event, eventId: 'disabled' })
  const lateReply = await receive(tenant_id, message)
  const pendingClaim = await claimAction(db, actionKey(pending))
  const lateReceipt = await finishAction(db, sending, { resultId: 'late' })
  const runs = await db.selectFrom('conversations').selectAll().where('tenant_id', '=', tenant_id).execute()

  const observedCancelled = runs.every((r) => r.status === 'cancelled' && !r.expires_at)
  const waitingStep = runs.find((r) => r.id === waiting.id)?.step_index
  const freshStarts = await receive(tenant_id, { ...event, eventId: 'new' })

  return {
    sending,
    disabled: observedDisabled,
    archiveConflicts,
    editError,
    enableError,
    removalError,
    deleteError,
    replay,
    disabledReplay,
    lateReply,
    pendingClaim,
    lateReceipt,
    conversations: runs,
    cancelled: observedCancelled,
    waitingStep,
    freshStarts,
  }
}

async function reassignAccount(tenant: TestTenant) {
  const invalidUpdates = []

  const { tenant_id } = tenant
  await enable(tenant_id)
  const observedUnlinked = await rejection(receiveEvent(db, event))
  for (const instagram_account_id of ['other-account', null]) {
    invalidUpdates.push(
      await rejection(
        db.updateTable('tenants').set({ instagram_account_id }).where('tenant_id', '=', tenant_id).execute(),
      ),
    )
  }
  const reassignment = await rejection(linkInstagramAccount(db, tenant_id, 'another'))
  const { tenant_id: other } = await commit(db, { type: 'tenant', handle: 'unlinked', name: 'Other' })
  const crossProfile = await rejection(linkInstagramAccount(db, other, `account-${tenant_id}`))
  await commit(db, { type: 'tenant', tenant_id, name: 'Changed', handle: 'new_handle' })
  const routed = await receive(tenant_id, event)

  return { tenantId: tenant_id, unlinked: observedUnlinked, invalidUpdates, reassignment, crossProfile, routed }
}

async function violateConstraints(tenant: TestTenant) {
  const invalidConversations = []
  const invalidActions = []
  const invalidDeliveries = []
  const timestamps = []
  const obsoleteColumns = []

  const { tenant_id } = tenant
  const key = await enable(tenant_id, [trigger, dm, wait, link])
  const run = await waitForReply(tenant_id)
  const copy = { ...run, id: crypto.randomUUID(), event_id: 'another' }
  const duplicateWait = await rejection(db.insertInto('conversations').values(copy).execute())
  const missingOrigin = await rejection(
    db
      .insertInto('conversations')
      .values({ ...copy, contact_id: 'other' })
      .execute(),
  )
  const invalidInteraction = await rejection(
    db
      .insertInto('interactions')
      .values({ tenant_id, event_id: 'bad', event_type: sql<never>`'message.received'`, occurred_at: null })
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
    { step_index: 3 },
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
    step_index: 3,
    status: 'pending' as const,
    attempts: 0,
    result_id: null,
  }
  for (const invalid of [
    { step_index: 0 },
    { step_index: 2 },
    { step_index: 99 },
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
    db.updateTable('automations').set({ archived_at: activation }).where('id', '=', key.id).execute(),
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

async function expireInFlight(tenant: TestTenant) {
  const { tenant_id } = tenant
  await enable(tenant_id, [trigger, dm, wait, link])
  const [run] = await receive(tenant_id, event)
  const claim = (await claimAction(db, actionKey(run)))!
  await db
    .updateTable('conversations')
    .set({ expires_at: new Date(0) })
    .where('id', '=', run.id)
    .execute()
  await expireWaits(db, tenant_id)
  const closed = await db.selectFrom('conversations').selectAll().where('id', '=', run.id).executeTakeFirstOrThrow()

  const closedAt = closed.updated_at.getTime()
  const delivery = await db
    .selectFrom('actions')
    .select('status')
    .where('conversation_id', '=', run.id)
    .executeTakeFirst()
  const lateReceipt = await finishAction(db, claim, { resultId: 'late' })
  const nextClaim = await claimAction(db, actionKey(run))

  return { run, closed, closedAt, delivery, lateReceipt, nextClaim }
}

async function upgradeLegacyWaits() {
  const directory = await mkdtemp(join(tmpdir(), 'bloatato-upgrade-'))
  const tenant_id = crypto.randomUUID(),
    id = crypto.randomUUID()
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
      select $1,gen_random_uuid(),$2,'shop',sender,'comment.received',ext,$3,position
      from (values ('mia','c',3),('leo','one',3),('leo','two',3),('jay','send',1),('jay','extra',1)) x(sender,ext,position)`,
      [tenant_id, id, JSON.stringify(draft_config.steps)],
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
    const observedCancelled = runs.filter((r) => r.contact_id === 'leo' && r.status === 'cancelled')
    const jay = runs.filter((r) => r.contact_id === 'jay').sort((a, b) => a.id.localeCompare(b.id))
    const statuses = jay.map((r) => r.status)
    const duplicateClaim = await claimAction(disk, actionKey(jay[0]))
    const waiting = runs.find((r) => r.contact_id === 'mia')!
    const explicit = { ...message, replyTo: 'verified' }
    const unverifiedReply = await rejection(receiveEvent(disk, explicit))
    await restorePromptReceipt(disk, { ...actionKey(waiting), step_index: 2 }, 'verified')
    const verifiedReply = await receiveEvent(disk, explicit)
    const replay = await receiveEvent(disk, event)
    const observedBusy = await receiveEvent(disk, { ...event, eventId: 'busy' })
    const observedFresh = await receiveEvent(disk, { ...event, eventId: 'fresh', contactId: 'leo' })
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

async function deliverDelayedReply(tenant: TestTenant) {
  const { tenant_id } = tenant
  await enable(tenant_id, [trigger, dm, wait, link])
  await enable(tenant_id, [incoming, dm])
  const run = await waitForReply(tenant_id)
  const old = { ...message, occurredAt: Date.now() - 60000 }
  const delayed = await receive(tenant_id, old)
  const delayedThread = await receive(tenant_id, { ...old, replyTo: 'prompt', eventId: 'old-thread' })
  const invalidReply = await rejection(receive(tenant_id, { ...message, replyTo: ' ', eventId: 'bad' }))
  const rows = await db.selectFrom('interactions').selectAll().where('tenant_id', '=', tenant_id).execute()

  const oldInteraction = rows.find((r) => r.event_id === old.eventId)
  const duplicate = await receive(tenant_id, message)
  const observedCurrent = await receive(tenant_id, { ...message, eventId: 'current' })

  return {
    old,
    run,
    delayed,
    delayedThread,
    invalidReply,
    interactions: rows,
    oldInteraction,
    duplicate,
    current: observedCurrent,
  }
}

async function replaceVersion(tenant: TestTenant) {
  const { tenant_id } = tenant
  const first = await enable(tenant_id, [trigger, { ...dm, text: "What's your email?" }, wait, link])
  const mia = await waitForReply(tenant_id)
  const question = { ...dm, text: 'Which email should we use?' }
  await commit(db, {
    ...first,
    type: 'automation',
    draft_config: { ...draft_config, steps: [trigger, question, wait, link] },
  })
  const next = { ...first, revision: 2 }
  await commit(db, { ...next, type: 'approve', runs: [{ input: 'pricing', replies: [message.text] }] })
  await commit(db, { ...next, type: 'toggle', enabled: true })
  const [leo] = await receive(tenant_id, { ...event, eventId: 'leo-comment', contactId: 'leo' })
  const prompt = (await claimAction(db, actionKey(leo)))!
  const observedQuestion = prompt.step
  await finishAction(db, prompt, { resultId: 'leo-prompt' })

  const runs = db
    .selectFrom('conversations')
    .selectAll()
    .where('tenant_id', '=', tenant_id)
    .orderBy('automation_revision')
  const versions = await runs.execute()
  await commit(db, { ...next, type: 'toggle', enabled: false })
  const statuses = (await runs.execute()).map((run) => run.status)
  const oldReply = await receive(tenant_id, message)
  const newReply = await receive(tenant_id, {
    ...message,
    eventId: 'leo-dm',
    contactId: 'leo',
    text: 'leo@example.org',
  })

  return { mia, question: observedQuestion, versions, statuses, oldReply, newReply }
}

async function editActiveRevision(tenant: TestTenant) {
  const { tenant_id } = tenant
  const key = await enable(tenant_id, [trigger, reply])
  const draft = { ...draft_config, steps: [trigger, dm] }
  const edit = await commit(db, { ...key, type: 'automation', draft_config: draft })
  const edited = edit.automations.find((a) => a.id === key.id)
  const [first] = await receive(tenant_id, event)

  const next = { ...key, revision: 2 }
  await commit(db, { ...next, type: 'approve', input: 'pricing' })
  await commit(db, { ...next, type: 'toggle', enabled: true })
  const prematureReplacement = await receive(tenant_id, { ...event, eventId: 'replacement', contactId: 'leo' })
  const claim = await claimAction(db, actionKey(first))
  await commit(db, { ...next, type: 'automation', draft_config })
  const archived = await commit(db, { ...key, revision: 3, type: 'archiveAutomation' })
  const observedArchived = archived.automations.find((a) => a.id === key.id)

  return { draft, tenantId: tenant_id, edited, first, prematureReplacement, claim, archived: observedArchived }
}

async function repairAccount() {
  const directory = await mkdtemp(join(tmpdir(), 'bloatato-accounts-'))
  const tenant_id = crypto.randomUUID(),
    id = crypto.randomUUID()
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
    values ($1,'shop','message.received','m')`,
    [tenant_id],
  )
  await old.query(
    `insert into conversations(tenant_id,id,automation_id,account_id,sender_id,event_type,event_id,steps,cursor,status)
    values ($1,$2,$2,'shop','mia','message.received','m',$3,1,'running')`,
    [tenant_id, id, JSON.stringify([incoming, dm])],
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
  await repair.exec("update tenants set instagram_account_id='shop'")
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
async function enable(tenant_id: string, steps = draft_config.steps, maxConversationsPerPerson: number | null = null) {
  const { automationId } = await commit(db, {
    type: 'automation',
    tenant_id,
    draft_config: { ...draft_config, steps, maxConversationsPerPerson },
  })
  const key = { tenant_id, id: automationId!, revision: 1 }
  const replies = steps
    .slice(1)
    .filter((s) => s.kind === 'trigger')
    .map((s) => {
      if (s.type === 'comment.received') return s.keyword
      return message.text
    })
  await commit(db, { ...key, type: 'approve', runs: [{ input: 'pricing', replies }] })
  await commit(db, { ...key, type: 'toggle', enabled: true })
  return key
}

async function waitForReply(tenant_id: string) {
  const [run] = await receive(tenant_id, event)
  const claim = (await claimAction(db, actionKey(run)))!
  const waiting = await finishAction(db, claim, { resultId: 'prompt' })
  if (waiting?.status !== 'waiting' || waiting.step_index !== 2 || !(waiting.expires_at instanceof Date))
    throw new Error('Expected an active wait at step 2 with a deadline')
  return waiting
}
