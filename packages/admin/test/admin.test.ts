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
    expect(await admin('link', tenant_id, accountId)).toEqual({ tenant_id, instagram_account_id: accountId })
    await expect(admin('link', other, accountId)).rejects.toThrow('already linked')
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
    expect(await admin('dead-letters', tenant_id)).toMatchObject([
      { ...action, attempts: 4, reason: 'transient_retries_exhausted' },
    ])
    await expect(admin('resolve', other, run.id, '1')).rejects.toThrow('No matching unresolved')
    expect(await admin('resolve', tenant_id, run.id, '1')).toMatchObject({ ...action, resolved_at: expect.any(String) })
    db = await openConsole(dir)
    expect(await actions(db, tenant_id)).toMatchObject([{ status: 'failed', attempts: 4 }])
    expect(await conversations(db, tenant_id)).toMatchObject([{ status: 'failed' }])
  } finally {
    await db.destroy()
    await rm(dir, { recursive: true, force: true })
  }
})
