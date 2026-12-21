import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { defaults } from '@bloatato/contracts'
import { commit } from '@bloatato/database'
import { openConsole } from '@bloatato/database/local'
import { migratePostgres } from '@bloatato/database/migrate'
import { claimAction, finishAction, receiveEvent } from '@bloatato/database/runtime'
import { PGlite } from '@electric-sql/pglite'
import { expect, test } from 'vitest'

test.concurrent('a failed admin migration rolls back before a retry and preserves existing profiles', async () => {
  const db = new PGlite()
  const tenant = crypto.randomUUID()
  const query = async <T>(statement: string) => {
    if (statement.startsWith('select')) return db.query<T>(statement)
    await db.exec(statement)
    return { rows: [] }
  }
  try {
    await expect(
      migratePostgres((statement) => query(statement.includes('create table dead_letters') ? 'select 1/0' : statement)),
    ).rejects.toThrow('division by zero')
    expect(
      (await db.query("select to_regclass('public.tenants') as tenants, to_regclass('pgmq.meta') as queues")).rows,
    ).toEqual([{ tenants: null, queues: null }])
    await migratePostgres(query)
    await db.query("insert into tenants(tenant_id,name,handle) values ($1,'North','north')", [tenant])
    await migratePostgres(query)
    expect((await db.query('select tenant_id from tenants')).rows).toEqual([{ tenant_id: tenant }])
  } finally {
    await db.close()
  }
})

test.concurrent('admin links a verified account and resolves only its exhausted failure without replay', {
  timeout: 30000,
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bloatato-admin-'))
  const admin = async (...args: string[]) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--experimental-strip-types', 'admin.mjs', ...args],
      {
        env: { ...process.env, DATABASE_URL: '', PGLITE_DIR: dir },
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
    const action = { tenant_id, execution_id: run.id, step_index: run.step_index }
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
    expect(
      await db.selectFrom('actions').select(['status', 'attempts']).where('tenant_id', '=', tenant_id).execute(),
    ).toEqual([{ status: 'failed', attempts: 4 }])
    expect(await db.selectFrom('executions').select('status').where('tenant_id', '=', tenant_id).execute()).toEqual([
      { status: 'failed' },
    ])
  } finally {
    await db.destroy()
    await rm(dir, { recursive: true, force: true })
  }
})
