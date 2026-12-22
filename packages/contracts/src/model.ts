import { z } from 'zod'

export type Tenant = { tenant_id: string; name: string; handle: string; readonly test: boolean }
// Older DMs stored up to 500 characters of text and a separate 2048-character URL.
export const dmTextLimit = 500 + 1 + 2048
export const triggerEvents = ['comment.received', 'dm.received'] as const
export const actionTypes = ['comment.send', 'dm.send'] as const
export type Task = (typeof actionTypes)[number]
export type Trigger = z.infer<typeof triggerSchema>
export type Action = z.infer<typeof actionSchema>
export type Step = Trigger | Action
export type ConfigInput = z.input<typeof configSchema>
export type Config = z.infer<typeof configSchema>
export type LoadedConfig = Config & { repair?: Step[][] }

export type Automation = {
  tenant_id: string
  id: string
  draft_config: LoadedConfig
  revision: number
  enabled_at: string | null
  approved_at: string | null
  archived_at: string | null
  last_enabled_at: string | null
  active_revision: number | null
  active_config: LoadedConfig | null
}
export type ConsoleData = { tenants: Tenant[]; automations: Automation[] }

export const workflowColors = [
  { name: 'Sage', background: '#DDEBD8', color: '#355E3B' },
  { name: 'Lavender', background: '#E8E1F7', color: '#62469B' },
  { name: 'Apricot', background: '#FBE3D2', color: '#A65328' },
  { name: 'Sky', background: '#DCECF8', color: '#32678B' },
  { name: 'Butter', background: '#FAEDBF', color: '#836817' },
  { name: 'Rose', background: '#F7DFE7', color: '#984667' },
] as const

const defaultReplyDays = 7
export const defaults: Config = {
  name: '',
  cover: 0,
  maxConversationsPerPerson: null,
  replyDays: defaultReplyDays,
  steps: [],
}

export type Sample = z.infer<typeof sampleSchema>
export type Change = z.infer<typeof changeSchema>

export class InputError extends Error {}

export const missingAction = 'Each trigger requires at least one action.'

export const handlePattern = '[A-Za-z0-9_]+(?:\\.[A-Za-z0-9_]+)*'

function text(label: string, max = 500) {
  const error = `${label} must contain 1–${max} characters.`
  return z
    .string({ error })
    .trim()
    .min(1, error)
    .max(max, error)
    .refine((s) => !s.includes('\0'), error)
}

export const automationName = text('Automation name', 80)
export const replyWindow = z.int().min(1).max(365)
export const conversationLimit = z.int().positive().nullable()
const handle = text('Instagram handle', 31)
  .transform((s) => s.replace(/^@/, '').toLowerCase())
  .pipe(
    z
      .string()
      .max(30, 'Use a valid Instagram handle.')
      .regex(new RegExp(`^${handlePattern}$`), 'Use a valid Instagram handle.'),
  )
const triggerSchema = z
  .strictObject({
    kind: z.literal('trigger'),
    type: z.enum(triggerEvents, 'Choose a trigger.'),
    keyword: z
      .string()
      .trim()
      .max(60, 'Keyword cannot exceed 60 characters.')
      .refine((s) => !s.includes('\0'), 'Invalid keyword.')
      .optional(),
    containsEmail: z.boolean().optional(),
  })
  .superRefine((trigger, ctx) => {
    if (trigger.type === 'comment.received') {
      if (!trigger.keyword) ctx.addIssue({ code: 'custom', message: 'Enter a comment keyword.', path: ['keyword'] })
      if (trigger.containsEmail !== undefined)
        ctx.addIssue({ code: 'custom', message: 'Contains email requires a DM trigger.', path: ['containsEmail'] })
    }
  })

export const actionFields = {
  'comment.send': { label: 'Comment reply', limit: 500 },
  'dm.send': { label: 'Private message', limit: dmTextLimit },
} as const

const actionSchema = z
  .strictObject({
    kind: z.literal('action'),
    type: z.enum(actionTypes, 'Unknown workflow task.'),
    text: z
      .string()
      .trim()
      .refine((s) => !s.includes('\0'), 'Invalid message.'),
  })
  .superRefine((action, ctx) => {
    const { label, limit } = actionFields[action.type]
    if (!action.text) ctx.addIssue({ code: 'custom', message: `${label} is required.`, path: ['text'] })
    if (action.text.length > limit)
      ctx.addIssue({ code: 'custom', message: `${label} cannot exceed ${limit} characters.`, path: ['text'] })
  })

export function sequenceIssue(steps: Step[]) {
  if (steps[0]?.kind !== 'trigger') return 'Start the automation with a When trigger.'
  let hasComment = false
  let privateReplySent = false
  let replyingToComment = false
  for (const [i, step] of steps.entries()) {
    if (step.kind === 'trigger') {
      if (steps[i + 1]?.kind !== 'action') return missingAction
      replyingToComment = step.type === 'comment.received'
      if (replyingToComment) hasComment = true
      privateReplySent = false
      continue
    }
    if (step.type === 'comment.send') {
      if (!hasComment) return 'Requires a comment trigger.'
      continue
    }
    if (replyingToComment) {
      if (privateReplySent) return 'Only one private reply per comment. Add another DM after DM received.'
      privateReplySent = true
    }
  }
}

const stepsSchema = z.array(z.discriminatedUnion('kind', [triggerSchema, actionSchema])).superRefine((steps, ctx) => {
  const message = sequenceIssue(steps)
  if (message) ctx.addIssue({ code: 'custom', message })
})
const configSchema = z.strictObject({
  name: automationName,
  maxConversationsPerPerson: conversationLimit.default(null),
  replyDays: replyWindow.default(defaultReplyDays),
  cover: z.int().min(0, 'Choose a workflow color.').lt(workflowColors.length, 'Choose a workflow color.'),
  steps: stepsSchema,
})
const sampleSchema = z.object({ input: text('Test message'), replies: z.array(text('Reply')) })
export const entityId = z.guid('Invalid ID.')
const revision = z.int().positive('Invalid revision.')
const key = { tenant_id: entityId, id: entityId, revision }

export const testTenantId = z.uuid()
export const conversationsQuery = z.strictObject({
  tenant_id: entityId.toLowerCase(),
  include_tests: z.enum(['true', 'false']).optional(),
})
export const sandboxHistoryQuery = z.object({
  tenant_id: entityId,
  session_id: z.uuid().optional(),
  conversation_id: z.uuid().optional(),
})

export const sandboxMessage = z.strictObject({
  tenant_id: entityId.toLowerCase(),
  automation_id: entityId.toLowerCase(),
  revision,
  session_id: z.uuid().toLowerCase(),
  event_id: z.uuid().toLowerCase(),
  username: handle,
  step_index: z.int().nonnegative(),
  type: z.enum(triggerEvents),
  text: text('Test message'),
})
export type SandboxMessage = z.infer<typeof sandboxMessage>
export type ConversationEntry = {
  automation_id: string
  test: boolean
  session_id: string | null
  conversation_id: string | null
  name: string
  revision: number | null
  username: string | null
  status: string
  next: Trigger | null
  events: {
    at: string
    type: Step['type']
    status: string
    step: number | null
    rule?: Trigger | null
    reply?: string | null
  }[]
}
export type TestConversation = Omit<ConversationEntry, 'test'> & {
  session_id: string
  revision: number
  username: string
}

const changeSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('tenant'), tenant_id: entityId.optional(), name: text('Profile name', 60), handle }),
  z.object({ type: z.literal('removeTenant'), tenant_id: entityId }),
  z.object({ type: z.literal('archiveAutomation'), ...key }),
  z.object({ type: z.literal('toggle'), ...key, enabled: z.boolean('Invalid status.') }),
  z
    .object({
      type: z.literal('automation'),
      tenant_id: entityId,
      id: entityId.optional(),
      revision: revision.optional(),
      draft_config: configSchema,
    })
    .refine((c) => !!c.id === !!c.revision, 'Missing automation ID or revision.'),
  z.object({
    type: z.literal('approve'),
    ...key,
    runs: z
      .array(
        z.preprocess((run) => {
          if (run && typeof run === 'object' && 'emails' in run && !('replies' in run))
            return { ...run, replies: run.emails }
          return run
        }, sampleSchema),
      )
      .length(1, 'Complete one test conversation for this automation.'),
  }),
])

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (!result.success) throw new InputError(result.error.issues[0].message)
  return result.data
}

export function workflowIssue(steps: Step[]) {
  return stepsSchema.safeParse(steps).error?.issues[0].message
}

export function validateConfig(config: Config) {
  return parse(configSchema, config)
}

function legacyInput(change: object) {
  if ('input' in change) return change.input
}

function legacyReplies(change: object) {
  if ('emails' in change && change.emails !== undefined) return change.emails
  if ('email' in change) return [change.email]
  return []
}

export function validate(change: unknown): Change {
  // Accept the original single-run approval payload from older clients.
  if (change && typeof change === 'object' && 'type' in change && change.type === 'approve' && !('runs' in change)) {
    const input = legacyInput(change)
    const replies = legacyReplies(change)
    return parse(changeSchema, { ...change, runs: [{ input, replies }] })
  }
  return parse(changeSchema, change)
}
