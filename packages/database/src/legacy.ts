import { type ConfigInput, defaults, InputError, type LoadedConfig, type Step } from '@bloatato/contracts'
import { z } from 'zod'

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)
const connection = { id, after: id }
type Message = { text: string; after?: string }
const trigger = z.object({
  event: z.enum(['comment.received', 'dm.received', 'message.received']),
  keyword: z.string().optional(),
  containsEmail: z.boolean().optional(),
})
const flow = z.object({
  trigger,
  actions: z.array(
    z.discriminatedUnion('type', [
      z.strictObject({ ...connection, type: z.literal('send_comment'), text: z.string() }),
      z.object({
        ...connection,
        type: z.literal('send_dm'),
        text: z.string(),
        reply: z.object({ id, containsEmail: z.boolean() }).optional(),
      }),
      z.object({ ...connection, type: z.literal('wait_email') }),
      z.object({ ...connection, type: z.literal('send_link'), text: z.string(), link: z.string() }),
    ]),
  ),
})
type Flow = z.infer<typeof flow>
type Fixed = {
  trigger: Flow['trigger']
  send_comment?: Message
  send_dm?: Message
  wait_email?: { after: string }
  send_link?: { text: string; link: string; after?: string }
}
type OldConfig = { name: string; cover: number } & (
  | { flows: Flow[] }
  | { nodes: Flow | Fixed }
  | { keyword: string; reply: string; prompt: string; followUp: string; link: string }
)
export type StoredConfig = ConfigInput | OldConfig

function dmParent(nodes: Fixed) {
  if (nodes.send_comment && nodes.send_dm?.after !== 'trigger') return 'reply'
  return 'trigger'
}

function asFlow(nodes: Fixed): Flow {
  const actions: Flow['actions'] = []
  if (nodes.send_comment)
    actions.push({ id: 'reply', after: 'trigger', type: 'send_comment', text: nodes.send_comment.text })
  if (nodes.send_dm) {
    actions.push({
      id: 'dm',
      after: dmParent(nodes),
      type: 'send_dm',
      text: nodes.send_dm.text,
    })
  }
  if (nodes.wait_email) actions.push({ id: 'email', after: 'dm', type: 'wait_email' })
  if (nodes.send_link)
    actions.push({
      id: 'link',
      after: 'email',
      type: 'send_link',
      text: nodes.send_link.text,
      link: nodes.send_link.link,
    })
  return { trigger: nodes.trigger, actions }
}

// Keep separate paths for manual repair. Combining branches changes which sends wait for a reply.
function paths({ trigger, actions }: Flow): Step[][] {
  const { event, ...filters } = trigger
  const eventTypes = {
    'comment.received': 'comment.received',
    'dm.received': 'dm.received',
    'message.received': 'dm.received',
  } as const
  const start: Step = { kind: 'trigger', type: eventTypes[event], ...filters }
  const parents = new Map<string, { step: Step; after: string }>()
  const leaves = new Set(['trigger'])
  function add(id: string, after: string, step: Step) {
    if (id === 'trigger' || parents.has(id) || (after !== 'trigger' && !parents.has(after))) {
      throw new InputError('Invalid legacy step connection.')
    }
    parents.set(id, { step, after })
    leaves.delete(after)
    leaves.add(id)
  }
  for (const a of actions) {
    if (a.type === 'wait_email') {
      add(a.id, a.after, { kind: 'trigger', type: 'dm.received', containsEmail: true })
      continue
    }
    if (a.type === 'send_link') {
      if (!URL.canParse(a.link) || !['http:', 'https:'].includes(new URL(a.link).protocol))
        throw new InputError('Invalid legacy link.')
      add(a.id, a.after, { kind: 'action', type: 'dm.send', text: `${a.text}\n${a.link}` })
      continue
    }
    if (a.type === 'send_comment') {
      add(a.id, a.after, { kind: 'action', type: 'comment.send', text: a.text })
      continue
    }
    add(a.id, a.after, { kind: 'action', type: 'dm.send', text: a.text })
    if (a.reply) add(a.reply.id, a.id, { kind: 'trigger', type: 'dm.received', containsEmail: a.reply.containsEmail })
  }
  return Array.from(leaves, (id) => {
    const sequence: Step[] = []
    while (id !== 'trigger') {
      const parent = parents.get(id)
      if (!parent) throw new InputError('Missing legacy step.')
      const { step, after } = parent
      sequence.push(step)
      id = after
    }
    return [start, ...sequence.reverse()]
  })
}

function legacyFlows(config: OldConfig): Flow[] {
  if ('flows' in config) return config.flows
  if ('nodes' in config) {
    if ('actions' in config.nodes) return [config.nodes]
    return [asFlow(config.nodes)]
  }
  return [
    asFlow({
      trigger: { event: 'comment.received', keyword: config.keyword },
      send_comment: { text: config.reply },
      send_dm: { text: config.prompt },
      wait_email: { after: 'send_dm' },
      send_link: { text: config.followUp, link: config.link },
    }),
  ]
}

export function readConfig(config: StoredConfig): LoadedConfig {
  if ('steps' in config)
    return {
      ...config,
      replyDays: config.replyDays ?? defaults.replyDays,
      maxConversationsPerPerson: config.maxConversationsPerPerson ?? defaults.maxConversationsPerPerson,
    }
  const { name, cover } = config
  const sequences = legacyFlows(config).flatMap(paths)
  if (sequences.length > 1) return { ...defaults, name, cover, steps: [], repair: sequences }
  return { ...defaults, name, cover, steps: sequences[0] ?? [] }
}

const oldInput = z.union([
  z.strictObject({
    name: z.string(),
    cover: z.number(),
    flows: z.array(flow).length(1, 'Keep one When card per automation.'),
  }),
  z.strictObject({ name: z.string(), cover: z.number(), nodes: flow }),
])

function draftConfig(input: object) {
  if ('draft_config' in input) return input.draft_config
  if ('config' in input) return input.config
}

export function upgradeInput(input: unknown) {
  if (!input || typeof input !== 'object' || !('type' in input) || input.type !== 'automation') return input
  const draft = draftConfig(input)
  if (!draft || typeof draft !== 'object' || 'steps' in draft) return { ...input, draft_config: draft }
  const old = oldInput.safeParse(draft)
  if (!old.success) throw new InputError(old.error.issues[0].message)
  const config = readConfig(old.data)
  if (config.repair) throw new InputError('Each step can have only one next step.')
  return { ...input, draft_config: config }
}
