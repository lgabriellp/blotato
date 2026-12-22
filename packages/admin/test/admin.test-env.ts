import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { defaults, type Sample, type Step } from '@blotato/contracts'
import { commit } from '@blotato/database'
import { actions, conversations } from '@blotato/database/fixtures'
import { openConsole } from '@blotato/database/local'
import { claimAction, finishAction, receiveEvent } from '@blotato/database/runtime'
import { random } from '@blotato/testing/random'
import { onTestFinished } from 'vitest'

export class TestEnv {
  private dir!: string
  private db?: Awaited<ReturnType<typeof openConsole>>
  private output: unknown
  private error: unknown
  async setupDatabase() {
    this.dir = await mkdtemp(join(tmpdir(), 'blotato-admin-'))
    onTestFinished(async () => {
      await this.db?.destroy()
      await rm(this.dir, { recursive: true, force: true })
    })
    this.db = await openConsole(this.dir)
  }
  async createTenant() {
    return (await commit(this.db!, { type: 'tenant', name: random.text(), handle: random.username() })).tenant_id
  }
  async runAdmin({ args }: { args: string[] }) {
    await this.db?.destroy()
    this.db = undefined
    this.error = undefined
    this.output = undefined
    try {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        ['--experimental-strip-types', 'src/admin.ts', ...args],
        { env: { PGLITE_DIR: this.dir } },
      )
      this.output = JSON.parse(stdout)
    } catch (error) {
      this.error = error
    }
  }
  getOutput() {
    if (this.error) throw this.error
    return this.output
  }
  getError() {
    return this.error
  }
  async openDatabase() {
    this.db = await openConsole(this.dir)
  }
  async setupAutomation({ tenantId, steps, approval }: { tenantId: string; steps: Step[]; approval: Sample }) {
    const tenant_id = tenantId
    const { automationId } = await commit(this.db!, {
      type: 'automation',
      tenant_id,
      draft_config: { ...defaults, name: random.text(), steps },
    })
    const key = { tenant_id, id: automationId, revision: 1 }
    await commit(this.db!, { ...key, type: 'approve', runs: [approval] })
    await commit(this.db!, { ...key, type: 'toggle', enabled: true })
  }
  async receiveComment({ accountId, text }: { accountId: string; text: string }) {
    const [run] = await receiveEvent(this.db!, {
      type: 'comment.received',
      accountId,
      contactId: random.contactId(),
      eventId: random.eventId(),
      mediaId: random.id(),
      text,
      occurredAt: Date.now(),
    })
    return { tenant_id: run.tenant_id, conversation_id: run.id, step_index: run.step_index }
  }
  async failDelivery({
    action,
    error,
  }: {
    action: Parameters<typeof claimAction>[1]
    error: 'transient' | 'permanent'
  }) {
    const claim = await claimAction(this.db!, action)
    await finishAction(this.db!, claim!, { error })
  }
  getActions({ tenantId }: { tenantId: string }) {
    return actions(this.db!, tenantId)
  }
  getConversations({ tenantId }: { tenantId: string }) {
    return conversations(this.db!, tenantId)
  }
}
