import { onTestFinished } from 'vitest'
import { migrationSession } from '../src/fixtures.ts'
import { migratePostgres } from '../src/migrate.ts'

export class TestEnv {
  private session!: ReturnType<typeof migrationSession>
  private error: unknown
  setupDatabase() {
    this.session = migrationSession()
    onTestFinished(() => this.session.pglite.close())
  }
  async migrateWithFailure({ statement }: { statement: string }) {
    const { query } = this.session
    try {
      await migratePostgres((sql) => {
        if (sql.includes(statement)) return query('select 1/0')
        return query(sql)
      })
    } catch (error) {
      this.error = error
    }
  }
  getMigrationError() {
    return this.error
  }
  async getTables() {
    return (
      await this.session.pglite.query(
        "select to_regclass('public.tenants') as tenants, to_regclass('pgmq.meta') as queues",
      )
    ).rows
  }
  migrate() {
    return migratePostgres(this.session.query)
  }
  async insertProfile({ tenantId, handle }: { tenantId: string; handle: string }) {
    await this.session.pglite.query("insert into tenants(tenant_id,name,handle) values ($1,'North',$2)", [
      tenantId,
      handle,
    ])
  }
  async getProfiles() {
    return (await this.session.pglite.query('select tenant_id, test from tenants order by test, tenant_id')).rows
  }
}
