import { once } from 'node:events'
import { commit, readConsole } from '@bloatato/database'
import { actions, conversations, interactions, smokeSession } from '@bloatato/database/fixtures'
import { sandboxTenant } from '@bloatato/database/sandbox'
import { drainTestTenant } from '@bloatato/worker/jobs'
import { serve } from '@hono/node-server'
import { expect, test } from 'vitest'
import { api, type WithDatabase } from '../src/http.ts'

test('sandbox HTTP requests run the saved revision in isolation and keep a separate history per conversation', async () => {
  const env = new TestEnv()

  await env.previewSavedRevision()

  expect(env.getHistoryStatuses()).toEqual(Array(5).fill(200))
  expect(env.getInvalidFilters()).toEqual(Array(3).fill(400))
  expect(env.getStaleRevision()).toBe(400)
  expect(env.getWrongStep()).toBe(400)
  expect(env.getMissedComment()).toMatchObject({
    index: 0,
    test: { session_id: env.getSessionId(), conversation_id: null },
  })
  expect(env.getOpeningAttempts()).toMatchObject(Array(2).fill({ index: 3 }))
  expect(env.getInvalidEmail()).toMatchObject({ index: 3 })
  expect(env.getAcceptedEmail()).toMatchObject({ index: 5 })
  expect(env.getFreshSession()).toMatchObject({ index: 3 })
  expect(env.getRecent()).toHaveLength(2)
  expect(env.getLatest()).toMatchObject({ status: 'waiting', next: { containsEmail: true } })
  expect(env.getLatestKeyword()).toBe('pricing')
  expect(env.getForeignHistory()).toEqual([])
  expect(env.getSelected()).toHaveLength(1)
  expect(env.getConversationId()).toBeTruthy()
  expect(env.getConversationId()).not.toBe(env.getSessionId())
  expect(env.getByConversation()).toEqual(env.getSelected())
  expect(env.getForeignConversation()).toEqual([])
  expect(env.getSelectedSession()).toMatchObject({
    automation_id: env.getAutomationId(),
    name: 'Pricing',
    status: 'completed',
    username: 'mia.chen',
    events: [
      { status: 'unmatched' },
      { status: 'matched' },
      { type: 'comment.send', status: 'accepted', reply: 'Sent!' },
      { type: 'dm.send', status: 'accepted' },
      { status: 'unmatched' },
      { status: 'matched' },
      { type: 'dm.send', status: 'accepted' },
    ],
  })
  expect(env.getSerializedHistory()).not.toContain('mia@example.org')
  expect(env.getAutomations()).toMatchObject([{ id: env.getAutomationId(), approved_at: null, enabled_at: null }])
  expect(env.getSandboxInteractions()).toHaveLength(5)
  expect(env.getSaved()).toHaveLength(2)
  expect(env.getSaved()).toContainEqual(expect.objectContaining({ id: env.getConversationId() }))
  expect(env.getSandboxActions()).toHaveLength(5)
  expect(env.getLiveInteractions()).toEqual([])
  expect(env.getApprovals()).toEqual(Array(2).fill(true))
  expect(env.getEnabledFlags()).toEqual([false, true])
  expect(env.getPreviews()).toMatchObject(Array(2).fill({ index: 3 }))
  expect(env.getCompletions()).toMatchObject(Array(2).fill({ test: { status: 'completed' } }))
  expect(env.getConsoleAfterPreview()).toEqual(env.getBeforePreviews())
  expect(env.getLiveConversations()).toEqual([])
  expect(env.getLiveActions()).toEqual([])
})

class TestEnv {
  private previewSavedRevisionResult!: Awaited<ReturnType<typeof previewSavedRevision>>
  async previewSavedRevision() {
    this.previewSavedRevisionResult = await previewSavedRevision()
  }
  getSessionId = () => this.previewSavedRevisionResult.sessionId
  getAutomationId = () => this.previewSavedRevisionResult.automationId
  getBeforePreviews = () => this.previewSavedRevisionResult.beforePreviews
  getHistoryStatuses = () => this.previewSavedRevisionResult.historyStatuses
  getInvalidFilters = () => this.previewSavedRevisionResult.invalidFilters
  getStaleRevision = () => this.previewSavedRevisionResult.staleRevision
  getWrongStep = () => this.previewSavedRevisionResult.wrongStep
  getMissedComment = () => this.previewSavedRevisionResult.missedComment
  getOpeningAttempts = () => this.previewSavedRevisionResult.openingAttempts
  getInvalidEmail = () => this.previewSavedRevisionResult.invalidEmail
  getAcceptedEmail = () => this.previewSavedRevisionResult.acceptedEmail
  getFreshSession = () => this.previewSavedRevisionResult.freshSession
  getRecent = () => this.previewSavedRevisionResult.recent
  getLatest = () => this.previewSavedRevisionResult.latest
  getLatestKeyword = () => this.previewSavedRevisionResult.latestKeyword
  getForeignHistory = () => this.previewSavedRevisionResult.foreignHistory
  getSelected = () => this.previewSavedRevisionResult.selected
  getConversationId = () => this.previewSavedRevisionResult.conversationId
  getByConversation = () => this.previewSavedRevisionResult.byConversation
  getForeignConversation = () => this.previewSavedRevisionResult.foreignConversation
  getSelectedSession = () => this.previewSavedRevisionResult.selectedSession
  getSerializedHistory = () => this.previewSavedRevisionResult.serializedHistory
  getAutomations = () => this.previewSavedRevisionResult.automations
  getSandboxInteractions = () => this.previewSavedRevisionResult.sandboxInteractions
  getSaved = () => this.previewSavedRevisionResult.saved
  getSandboxActions = () => this.previewSavedRevisionResult.sandboxActions
  getLiveInteractions = () => this.previewSavedRevisionResult.liveInteractions
  getApprovals = () => this.previewSavedRevisionResult.approvals
  getEnabledFlags = () => this.previewSavedRevisionResult.enabledFlags
  getPreviews = () => this.previewSavedRevisionResult.previews
  getCompletions = () => this.previewSavedRevisionResult.completions
  getConsoleAfterPreview = () => this.previewSavedRevisionResult.consoleAfterPreview
  getLiveConversations = () => this.previewSavedRevisionResult.liveConversations
  getLiveActions = () => this.previewSavedRevisionResult.liveActions
}

async function previewSavedRevision() {
  const historyStatuses: number[] = []
  const invalidFilters = []
  const openingAttempts = []
  const approvals = []
  const enabledFlags = []
  const previews = []
  const completions = []
  const consoleAfterPreview = []
  const beforePreviews = []

  const { db, setRole } = await smokeSession()
  const connect =
    (role: 'api' | 'worker' | 'console'): WithDatabase =>
    async (run) => {
      await setRole(role)
      return run(db)
    }
  const server = serve({
    fetch: (request) =>
      api.fetch(request, {
        consoleAllowed: true,
        settings: {},
        withConsole: connect('console'),
        withDatabase: connect('api'),
        drain: (id) => connect('worker')((db) => drainTestTenant(db, id)),
        wake() {
          throw new Error('Sandbox must never wake live deliveries.')
        },
      }),
    hostname: '127.0.0.1',
    port: 0,
    overrideGlobalObjects: false,
  })
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('No test server')
    const { port } = address
    await setRole('console')
    const { tenant_id } = await commit(db, { type: 'tenant', name: 'Shop', handle: 'testshop' })
    const { automationId } = await commit(db, {
      type: 'automation',
      tenant_id,
      draft_config: {
        name: 'Pricing',
        cover: 0,
        steps: [
          { kind: 'trigger', type: 'comment.received', keyword: 'pricing' },
          { kind: 'action', type: 'comment.send', text: 'Sent!' },
          { kind: 'action', type: 'dm.send', text: 'Email?' },
          { kind: 'trigger', type: 'dm.received', containsEmail: true },
          { kind: 'action', type: 'dm.send', text: 'Thanks!' },
        ],
      },
    })
    const session_id = crypto.randomUUID()
    const base = {
      tenant_id,
      automation_id: automationId,
      revision: 1,
      session_id,
      username: 'mia.chen',
      step_index: 0,
      type: 'comment.received',
      text: 'pricing',
    }
    async function post(overrides: object) {
      return fetch(`http://127.0.0.1:${port}/api/sandbox`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...base, event_id: crypto.randomUUID(), ...overrides }),
      })
    }
    async function history(id: string, filter = '') {
      const res = await fetch(`http://127.0.0.1:${port}/api/sandbox?tenant_id=${id}${filter}`)
      historyStatuses.push(res.status)
      return res.json()
    }
    for (const query of [
      'tenant_id=invalid',
      `tenant_id=${tenant_id}&session_id=invalid`,
      `tenant_id=${tenant_id}&conversation_id=invalid`,
    ]) {
      invalidFilters.push((await fetch(`http://127.0.0.1:${port}/api/sandbox?${query}`)).status)
    }
    const staleRevision = (await post({ revision: 2 })).status
    const wrongStep = (await post({ step_index: 3, type: 'dm.received' })).status
    const missedComment = await (await post({ text: 'hello' })).json()
    const event_id = crypto.randomUUID()
    for (let i = 0; i < 2; i++) openingAttempts.push(await (await post({ event_id })).json())
    const dm = { type: 'dm.received', step_index: 3 }
    const invalidEmail = await (await post({ ...dm, text: 'oops' })).json()
    const acceptedEmail = await (await post({ ...dm, text: 'mia@example.org' })).json()
    const freshSession = await (await post({ session_id: crypto.randomUUID() })).json()
    const recent = await history(tenant_id)

    const latest = recent[0]
    const latestKeyword = recent[0].events[0].rule.keyword
    const foreignHistory = await history(crypto.randomUUID())
    const selected = await history(tenant_id, `&session_id=${session_id}`)

    const { conversation_id } = selected[0]

    const byConversation = await history(tenant_id, `&conversation_id=${conversation_id}`)
    const foreignConversation = await history(crypto.randomUUID(), `&conversation_id=${conversation_id}`)
    const selectedSession = selected[0]
    const serializedHistory = JSON.stringify(selected)
    const observedAutomations = (await readConsole(db)).automations
    await setRole('worker')
    const sandboxInteractions = await interactions(db, sandboxTenant)
    const saved = await conversations(db, sandboxTenant)

    const sandboxActions = await actions(db, sandboxTenant)
    const liveInteractions = await interactions(db, tenant_id)
    await setRole('console')
    const key = { tenant_id, id: automationId, revision: 1 }
    await commit(db, { ...key, type: 'approve', runs: [{ input: 'pricing', replies: ['mia@example.org'] }] })
    for (const enabled of [false, true]) {
      if (enabled) await commit(db, { ...key, type: 'toggle', enabled })
      const before = await readConsole(db)
      beforePreviews.push(before)
      approvals.push(Boolean(before.automations[0].approved_at))
      enabledFlags.push(!!before.automations[0].enabled_at)
      const session_id = crypto.randomUUID()
      previews.push(await (await post({ session_id })).json())
      completions.push(await (await post({ session_id, ...dm, text: 'mia@example.org' })).json())
      consoleAfterPreview.push(await readConsole(db))
    }
    await setRole('worker')
    const liveConversations = await conversations(db, tenant_id)
    const liveActions = await actions(db, tenant_id)

    return {
      sessionId: session_id,
      automationId,
      beforePreviews,
      historyStatuses,
      invalidFilters,
      staleRevision,
      wrongStep,
      missedComment,
      openingAttempts,
      invalidEmail,
      acceptedEmail,
      freshSession,
      recent,
      latest,
      latestKeyword,
      foreignHistory,
      selected,
      conversationId: conversation_id,
      byConversation,
      foreignConversation,
      selectedSession,
      serializedHistory,
      automations: observedAutomations,
      sandboxInteractions,
      saved,
      sandboxActions,
      liveInteractions,
      approvals,
      enabledFlags,
      previews,
      completions,
      consoleAfterPreview,
      liveConversations,
      liveActions,
    }
  } finally {
    server.close()
    await db.destroy()
  }
}
