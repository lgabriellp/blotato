import {
  type Automation,
  type Change,
  type Config,
  InputError,
  type Trigger,
  validateConfig,
} from '@bloatato/contracts'
import { simulate } from './simulation.ts'

export function newAutomation(tenant_id: string, config: Config): Automation {
  return {
    tenant_id,
    id: crypto.randomUUID(),
    draft_config: config,
    revision: 1,
    active_revision: null,
    approved_at: null,
    archived_at: null,
    enabled_at: null,
    last_enabled_at: null,
    active_config: null,
  }
}

function archiveDate(type: 'archiveAutomation' | 'toggle') {
  if (type === 'archiveAutomation') return new Date().toISOString()
  return null
}

export function updateAutomation(
  item: Automation,
  change: Extract<Change, { type: 'automation' | 'approve' | 'toggle' | 'archiveAutomation' }>,
): Automation {
  if (change.revision !== item.revision)
    throw new InputError('This draft has changed. Reload and review the latest version.')
  if (item.archived_at) throw new InputError('Archived automations are read-only.')
  if (change.type === 'archiveAutomation' || (change.type === 'toggle' && !change.enabled)) {
    return {
      ...item,
      enabled_at: null,
      last_enabled_at: item.enabled_at ?? item.last_enabled_at,
      archived_at: archiveDate(change.type),
      active_config: null,
      active_revision: null,
    }
  }
  if (change.type === 'automation') {
    return { ...item, draft_config: change.draft_config, revision: item.revision + 1, approved_at: null }
  }
  validateConfig(item.draft_config)
  if (change.type === 'approve') {
    const [{ input, replies }] = change.runs
    const { steps } = item.draft_config
    if (
      replies.length !== steps.slice(1).filter((s) => s.kind === 'trigger').length ||
      simulate(item, steps, input, replies).stage !== 'complete'
    ) {
      throw new InputError('Complete a test conversation before approving this version.')
    }
    return { ...item, approved_at: item.approved_at ?? new Date().toISOString() }
  }
  if (!item.approved_at) throw new InputError('Approve this version before enabling it.')
  if (item.active_revision === item.revision) return item
  return {
    ...item,
    enabled_at: new Date().toISOString(),
    active_config: item.draft_config,
    active_revision: item.revision,
    last_enabled_at: null,
  }
}

function triggerLabel(trigger: Trigger) {
  if (trigger.keyword) return trigger.keyword
  if (trigger.containsEmail) return 'Contains email'
  return 'Any DM'
}

export function conflicts(
  items: Automation[],
  tenant_id: string,
  id: string | undefined,
  trigger: Trigger,
  input?: string,
) {
  const keyword = trigger.keyword?.trim().toLowerCase() ?? ''
  if (!keyword && trigger.type === 'comment.received') return []
  return items.flatMap((item) => {
    if (item.archived_at || item.tenant_id !== tenant_id || item.id === id) return []
    const versions = [{ config: item.draft_config, enabled: item.active_revision === item.revision }]
    if (item.active_config && item.active_revision !== item.revision)
      versions.unshift({ config: item.active_config, enabled: true })
    return versions.flatMap(({ config, enabled }) =>
      (config.repair ?? [config.steps]).flatMap(([first]) => {
        if (first?.kind !== 'trigger' || !overlaps(first, trigger, input)) return []
        return [{ name: config.name, keyword: triggerLabel(first), enabled }]
      }),
    )
  })
}

export function overlaps(a: Trigger, b: Trigger, input?: string) {
  const word = a.keyword?.trim().toLowerCase() ?? ''
  const other = b.keyword?.trim().toLowerCase() ?? ''
  if (a.type !== b.type) return false
  if (!word || !other) return a.type === 'dm.received'
  return word.includes(other) || other.includes(word) || !!input?.toLowerCase().includes(word)
}
