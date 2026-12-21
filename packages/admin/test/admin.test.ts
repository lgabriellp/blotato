import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { defaults } from '@bloatato/contracts'
import { commit } from '@bloatato/database'
import { actions, conversations } from '@bloatato/database/fixtures'
import { openConsole } from '@bloatato/database/local'
import { claimAction, finishAction, receiveEvent } from '@bloatato/database/runtime'
import { expect, test } from 'vitest'

test.concurrent('admin links a verified account and resolves only its exhausted failure without replay', {
  timeout: 30000,
}, async () => {
  const env = new TestEnv()

  await env.resolveDeadLetter()

  expect(env.getLinked()).toEqual({ tenant_id: env.getTenantId(), instagram_account_id: env.getAccountId() })
  expect(env.getDuplicateLink()).toMatchObject({ message: expect.stringContaining('already linked') })
  expect(env.getDeadLetters()).toMatchObject([
    { ...env.getAction(), attempts: 4, reason: 'transient_retries_exhausted' },
  ])
  expect(env.getForeignResolution()).toMatchObject({ message: expect.stringContaining('No matching unresolved') })
  expect(env.getResolution()).toMatchObject({ ...env.getAction(), resolved_at: expect.any(String) })
  expect(env.getActions()).toMatchObject([{ status: 'failed', attempts: 4 }])
  expect(env.getConversations()).toMatchObject([{ status: 'failed' }])
})

class TestEnv {
  private resolveDeadLetterResult!: Awaited<ReturnType<typeof resolveDeadLetter>>
  async resolveDeadLetter() {
    this.resolveDeadLetterResult = await resolveDeadLetter()
  }
  getAction = () => this.resolveDeadLetterResult.action
  getTenantId = () => this.resolveDeadLetterResult.tenantId
  getAccountId = () => this.resolveDeadLetterResult.accountId
  getLinked = () => this.resolveDeadLetterResult.linked
  getDuplicateLink = () => this.resolveDeadLetterResult.duplicateLink
  getDeadLetters = () => this.resolveDeadLetterResult.deadLetters
  getForeignResolution = () => this.resolveDeadLetterResult.foreignResolution
  getResolution = () => this.resolveDeadLetterResult.resolution
  getActions = () => this.resolveDeadLetterResult.actions
  getConversations = () => this.resolveDeadLetterResult.conversations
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

async function resolveDeadLetter() {
  const dir = await mkdtemp(join(tmpdir(), 'bloatato-admin-'))
  const admin = async (...args: string[]) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--experimental-strip-types', 'src/admin.mjs', ...args],
      {
        env: { PGLITE_DIR: dir },
      },
    )
    return JSON.parse(stdout)
  }
  let db = await openConsole(dir)
  try {
    const { tenant_id } = await commit(db, { type: 'tenant', name: 'North', handle: 'north' })
    const { tenant_id: other } = await commit(db, { type: 'tenant', name: 'South', handle: 'south' })
    await db.destroy()
    const accountId = '17841400000000001'
    const observedLinked = await admin('link', tenant_id, accountId)
    const duplicateLink = await rejection(admin('link', other, accountId))
    db = await openConsole(dir)
    const draft_config = {
      ...defaults,
      name: 'Pricing',
      steps: [
        { kind: 'trigger', type: 'comment.received', keyword: 'pricing' },
        { kind: 'action', type: 'comment.send', text: 'Thanks!' },
      ],
    }
    const { automationId } = await commit(db, { type: 'automation', tenant_id, draft_config })
    const key = { tenant_id, id: automationId, revision: 1 }
    await commit(db, { ...key, type: 'approve', input: 'pricing' })
    await commit(db, { ...key, type: 'toggle', enabled: true })
    const [run] = await receiveEvent(db, {
      type: 'comment.received',
      accountId,
      contactId: 'mia',
      eventId: 'comment',
      mediaId: 'post',
      text: 'pricing',
      occurredAt: Date.now(),
    })
    const action = { tenant_id, conversation_id: run.id, step_index: run.step_index }
    for (let i = 0; i < 4; i++) {
      const claim = await claimAction(db, action)
      await finishAction(db, claim!, { error: 'transient' })
    }
    await db.destroy()
    const deadLetters = await admin('dead-letters', tenant_id)
    const foreignResolution = await rejection(admin('resolve', other, run.id, '1'))
    const resolution = await admin('resolve', tenant_id, run.id, '1')
    db = await openConsole(dir)
    const observedActions = await actions(db, tenant_id)
    const observedConversations = await conversations(db, tenant_id)

    return {
      action,
      tenantId: tenant_id,
      accountId,
      linked: observedLinked,
      duplicateLink,
      deadLetters,
      foreignResolution,
      resolution,
      actions: observedActions,
      conversations: observedConversations,
    }
  } finally {
    await db.destroy()
    await rm(dir, { recursive: true, force: true })
  }
}
