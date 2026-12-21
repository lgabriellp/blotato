import { once } from 'node:events'
import { commit, readConsole } from '@bloatato/database'
import { actions, conversations, interactions, smokeSession } from '@bloatato/database/fixtures'
import { sandboxTenant } from '@bloatato/database/sandbox'
import { drainTestTenant } from '@bloatato/worker/jobs'
import { serve } from '@hono/node-server'
import { expect, test } from 'vitest'
import { api, type WithDatabase } from '../src/http.ts'

test('sandbox HTTP requests run the saved revision in isolation and keep a separate history per conversation', async () => {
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
      expect(res.status).toBe(200)
      return res.json()
    }
    expect((await post({ revision: 2 })).status).toBe(400)
    expect((await post({ step_index: 3, type: 'dm.received' })).status).toBe(400)
    expect(await (await post({ text: 'hello' })).json()).toMatchObject({
      index: 0,
      test: { session_id, conversation_id: null },
    })
    const event_id = crypto.randomUUID()
    for (let i = 0; i < 2; i++) expect(await (await post({ event_id })).json()).toMatchObject({ index: 3 })
    const dm = { type: 'dm.received', step_index: 3 }
    expect(await (await post({ ...dm, text: 'oops' })).json()).toMatchObject({ index: 3 })
    expect(await (await post({ ...dm, text: 'mia@example.org' })).json()).toMatchObject({ index: 5 })
    expect(await (await post({ session_id: crypto.randomUUID() })).json()).toMatchObject({ index: 3 })
    const recent = await history(tenant_id)
    expect(recent).toHaveLength(2)
    expect(recent[0]).toMatchObject({ status: 'waiting', next: { containsEmail: true } })
    expect(recent[0].events[0].rule.keyword).toBe('pricing')
    expect(await history(crypto.randomUUID())).toEqual([])
    const selected = await history(tenant_id, `&session_id=${session_id}`)
    expect(selected).toHaveLength(1)
    const { conversation_id } = selected[0]
    expect(conversation_id).toBeTruthy()
    expect(conversation_id).not.toBe(session_id)
    expect(await history(tenant_id, `&conversation_id=${conversation_id}`)).toEqual(selected)
    expect(await history(crypto.randomUUID(), `&conversation_id=${conversation_id}`)).toEqual([])
    expect(selected[0]).toMatchObject({
      automation_id: automationId,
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
    expect(JSON.stringify(selected)).not.toContain('mia@example.org')
    expect((await readConsole(db)).automations).toMatchObject([
      { id: automationId, approved_at: null, enabled_at: null },
    ])
    await setRole('worker')
    expect(await interactions(db, sandboxTenant)).toHaveLength(5)
    const saved = await conversations(db, sandboxTenant)
    expect(saved).toHaveLength(2)
    expect(saved).toContainEqual(expect.objectContaining({ id: conversation_id }))
    expect(await actions(db, sandboxTenant)).toHaveLength(5)
    expect(await interactions(db, tenant_id)).toEqual([])
    await setRole('console')
    const key = { tenant_id, id: automationId, revision: 1 }
    await commit(db, { ...key, type: 'approve', runs: [{ input: 'pricing', replies: ['mia@example.org'] }] })
    for (const enabled of [false, true]) {
      if (enabled) await commit(db, { ...key, type: 'toggle', enabled })
      const before = await readConsole(db)
      expect(before.automations[0].approved_at).toBeTruthy()
      expect(!!before.automations[0].enabled_at).toBe(enabled)
      const session_id = crypto.randomUUID()
      expect(await (await post({ session_id })).json()).toMatchObject({ index: 3 })
      expect(await (await post({ session_id, ...dm, text: 'mia@example.org' })).json()).toMatchObject({
        test: { status: 'completed' },
      })
      expect(await readConsole(db)).toEqual(before)
    }
    await setRole('worker')
    expect(await conversations(db, tenant_id)).toEqual([])
    expect(await actions(db, tenant_id)).toEqual([])
  } finally {
    server.close()
    await db.destroy()
  }
})
