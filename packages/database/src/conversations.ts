import type { ConversationEntry } from '@blotato/contracts'
import { sql } from 'kysely'
import type { Database } from './database.ts'
import { sandboxTenant, testHistory } from './sandbox.ts'

export async function conversationHistory(db: Database, tenant: string, includeTests: boolean) {
  const { rows } = await sql<ConversationEntry>`
    with recent as (
      select c.*, t.test, a.draft_config->>'name' as name
      from conversations c
      join tenants t on t.tenant_id=c.tenant_id
      join automations a on a.tenant_id=c.tenant_id and a.id=c.automation_id
      where c.tenant_id=${tenant} and c.tenant_id<>${sandboxTenant}
        and c.sandbox_session_id is null and (not t.test or ${includeTests})
      order by c.created_at desc, c.id limit 100
    )
    select c.id as conversation_id, c.automation_id, c.name, c.automation_revision as revision,
      c.status, c.test, null::text as username, null::uuid as session_id,
      case when c.status='waiting' then c.steps->c.step_index end as next,
      (select jsonb_agg(event order by event.at, event.step) from (
        -- The opening is stored on the conversation even when older interactions were not linked.
        select c.created_at as at, c.event_type as type, 0 as step, c.steps->0 as rule,
          null::text as reply, 'matched' as status
        union all
        select i.created_at, i.event_type, i.step_index, c.steps->i.step_index, null, i.outcome
        from interactions i
        where i.tenant_id=c.tenant_id and i.conversation_id=c.id and i.step_index is distinct from 0
        union all
        select a.created_at, c.steps->a.step_index->>'type', a.step_index, null,
          c.steps->a.step_index->>'text', a.status
        from actions a where a.tenant_id=c.tenant_id and a.conversation_id=c.id
      ) event) as events
    from recent c order by c.created_at desc, c.id
  `.execute(db)
  if (!includeTests) return rows
  const tests = await testHistory(db, tenant)
  rows.push(...tests.map((test) => ({ ...test, test: true })))
  return rows.sort((a, b) => Date.parse(b.events[0].at) - Date.parse(a.events[0].at))
}
