import {
  actionTypes,
  type Change,
  type Config,
  type ConsoleData,
  type ConversationEntry,
  defaults,
  InputError,
  type Tenant,
  triggerEvents,
  validate,
  workflowColors,
  workflowIssue,
} from '@blotato/contracts'
import { newAutomation, updateAutomation } from '@blotato/domain/review'
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Icon, Logo, paths, steps, WorkflowPreview } from './ui/art'
import { Catalog } from './ui/catalog'
import { Console, SaveAlert, saveError } from './ui/console'
import { Conversations } from './ui/conversations'
import { ActivationStatus, AutomationDetails, EditorHeader, SavedHeader } from './ui/editor'
import { Avatar, ConflictNotice, Modal, ProfileForm, Toggle } from './ui/forms'
import { InteractionCards } from './ui/interaction-cards'
import { Conversation, exampleUser } from './ui/simulator'
import { StepInspector } from './ui/step-inspector'

const tenants: ConsoleData['tenants'] = [
  { tenant_id: crypto.randomUUID(), name: 'Mia', handle: 'mia', test: false },
  { tenant_id: crypto.randomUUID(), name: 'Milo Console', handle: 'milo.console', test: false },
  { tenant_id: crypto.randomUUID(), name: 'Forma', handle: 'forma.club', test: true },
]

function emailSteps(subject: string, keyword: string): Config['steps'] {
  return [
    { kind: 'action', type: 'dm.send', text: `Hey! What’s the best email to send the ${subject} to?` },
    { kind: 'trigger', type: 'dm.received', containsEmail: true },
    { kind: 'action', type: 'dm.send', text: `Thanks! Here’s your ${subject}.\nhttps://example.org/${keyword}` },
  ]
}

function guideStep(subject: string, keyword: string): Config['steps'][number] {
  return { kind: 'action', type: 'dm.send', text: `Here’s your ${subject}!\nhttps://example.org/${keyword}` }
}

const examples: Record<string, Pick<Config, 'name' | 'steps'>> = {
  pricing: {
    name: 'Adventure pricing',
    steps: [{ kind: 'action', type: 'comment.send', text: 'Sent you a DM!' }, ...emailSteps('trip pricing', 'pricing')],
  },
  bloom: {
    name: 'Spring giveaway',
    steps: [{ kind: 'action', type: 'comment.send', text: 'You’re entered! Good luck 🌷' }],
  },
  retreat: { name: 'Sunset retreat', steps: emailSteps('retreat itinerary', 'retreat') },
  summer: {
    name: 'Summer launch',
    steps: [
      { kind: 'action', type: 'comment.send', text: 'Check your inbox!' },
      guideStep('summer gift guide', 'summer'),
    ],
  },
  join: { name: 'After hours club', steps: emailSteps('club invitation', 'join') },
  guide: { name: 'Coastal guide', steps: [guideStep('travel guide', 'guide')] },
}

function entryType(keyword: string) {
  if (keyword === 'join') return 'dm.received'
  return 'comment.received'
}

const sample: ConsoleData = {
  tenants,
  automations: Object.entries(examples).map(([keyword, { name, steps }], cover) => {
    const config: Config = {
      ...defaults,
      name,
      cover,
      steps: [{ kind: 'trigger', type: entryType(keyword), keyword }, ...steps],
    }
    const item = newAutomation(tenants[0].tenant_id, config)
    if (cover !== 2) item.approved_at = '2026-05-10T15:00:00.000Z'
    if ([0, 1, 3, 5].includes(cover)) {
      item.active_config = config
      item.active_revision = item.revision
      item.enabled_at = new Date(Date.UTC(2026, 4, 12 + cover, 15)).toISOString()
    }
    return item
  }),
}

async function mockSave(data: ConsoleData, change: Change) {
  const tenant_id = change.tenant_id ?? crypto.randomUUID()
  const { tenants, automations } = data
  if (change.tenant_id && !tenants.some((t) => t.tenant_id === tenant_id))
    throw new InputError('Profile no longer exists.')
  if (change.type === 'tenant') {
    if (tenants.some((t) => t.handle === change.handle && t.tenant_id !== tenant_id)) {
      throw new InputError('That Instagram account already has a profile.')
    }
    const next = {
      tenant_id,
      name: change.name,
      handle: change.handle,
      test: tenants.find((t) => t.tenant_id === tenant_id)?.test ?? false,
    }
    if (!change.tenant_id) return { tenants: [...tenants, next], automations, tenant_id }
    const profiles = tenants.map((t) => {
      if (t.tenant_id === tenant_id) return next
      return t
    })
    return { tenants: profiles, automations, tenant_id }
  }
  if (change.type === 'removeTenant') {
    if (automations.some((a) => a.tenant_id === tenant_id))
      throw new InputError('Profiles with automations cannot be deleted.')
    return { tenants: tenants.filter((t) => t.tenant_id !== tenant_id), automations, tenant_id }
  }
  if (change.type === 'automation' && !change.id) {
    const item = newAutomation(tenant_id, change.draft_config)
    return { tenants, automations: [item, ...automations], tenant_id, automationId: item.id }
  }
  const current = automations.find((a) => a.tenant_id === tenant_id && a.id === change.id)
  if (!current) throw new InputError('Automation no longer exists.')
  return {
    tenants,
    automations: automations.map((a) => {
      if (a === current) return updateAutomation(a, change)
      return a
    }),
    tenant_id,
    automationId: current.id,
  }
}

function SwitchExample() {
  const [enabled, setEnabled] = useState(true)
  return <Toggle enabled={enabled} name="Example status" change={() => setEnabled(!enabled)} />
}

function ProfileExampleDialog({
  open,
  tenant,
  setTenant,
  close,
}: {
  open: boolean
  tenant: Tenant
  setTenant: (tenant: Tenant) => void
  close: () => void
}) {
  const [error, setError] = useState('')
  if (!open) return null

  function dismiss() {
    setError('')
    close()
  }
  async function save(name: string, handle: string) {
    try {
      const result = await mockSave(sample, validate({ type: 'tenant', tenant_id: tenant.tenant_id, name, handle }))
      setTenant(result.tenants[0])
      dismiss()
    } catch (e) {
      setError(saveError(e))
    }
  }

  return (
    <Modal title="Edit profile" close={dismiss}>
      <SaveAlert error={error} />
      <ProfileForm tenant={tenant} busy={false} close={dismiss} save={save} />
    </Modal>
  )
}

function ProfileExample() {
  const [open, setOpen] = useState(false)
  const [tenant, setTenant] = useState(tenants[0])
  return (
    <div className="actions">
      <Avatar tenant={tenant} />
      <strong>{tenant.name}</strong>
      <span className="muted">@{tenant.handle}</span>
      <button type="button" className="button" onClick={() => setOpen(true)}>
        <Icon name="edit" />
        Edit profile
      </button>
      <ProfileExampleDialog open={open} tenant={tenant} setTenant={setTenant} close={() => setOpen(false)} />
    </div>
  )
}

const [pricing, giveaway, retreat] = sample.automations
const saved = { ...pricing, active_revision: null, active_config: null, enabled_at: null, approved_at: null }
const review = { ...sample, automations: [saved, ...sample.automations.slice(1)] }
function InteractionExample() {
  const [sequence, setSequence] = useState(pricing.draft_config.steps)
  return (
    <>
      <WorkflowPreview hideEmpty index={pricing.draft_config.cover} sequence={sequence} />
      <InteractionCards
        sequence={sequence}
        change={setSequence}
        cover={pricing.draft_config.cover}
        issue={workflowIssue(sequence)}
        tenant={tenants[0]}
        items={sample.automations}
        id={pricing.id}
      />
    </>
  )
}

function DetailsExample() {
  const [draft, setDraft] = useState(pricing.draft_config)
  return (
    <>
      <AutomationDetails draft={draft} change={setDraft} />
      <WorkflowPreview index={draft.cover} sequence={draft.steps} />
    </>
  )
}

function InspectorExample({ source, example = pricing }: { source?: number; example?: typeof pricing }) {
  const [sequence, setSequence] = useState(() => {
    if (source === undefined) return example.draft_config.steps.slice(0, 1)
    return example.draft_config.steps
  })
  const [selected, setSelected] = useState(source)
  return (
    <div className="inspector-example">
      <StepInspector
        sequence={sequence}
        cover={example.draft_config.cover}
        selected={selected ?? 0}
        adding={selected === undefined}
        change={setSequence}
        select={setSelected}
      />
      <WorkflowPreview index={example.draft_config.cover} sequence={sequence} />
    </div>
  )
}

const descriptions = {
  'comment.received': 'Starts when a comment on a post contains the keyword.',
  'dm.received':
    'Matches an incoming DM. Turn on Contains email to require an email address, or leave it off to accept any reply. An optional keyword can narrow the starting interaction.',
  'comment.send': 'Posts a public reply to the original comment. Requires a comment interaction.',
  'dm.send': 'Sends a private message, including any links in the text. Choose Add interaction to wait for a reply.',
}
const stepGuide = {
  'Interactions · choose one': triggerEvents.map((type) => [...steps[type], descriptions[type]] as const),
  'Actions · one at a time': actionTypes.map((type) => [...steps[type], descriptions[type]] as const),
  'Editor controls': [
    ['Add interaction', 'plus', 'After any action, wait for a comment or DM from the same person.'],
    [
      'Remove',
      'trash',
      'Use the trash icon beside an action or in a card header. Review the affected follow-ups in the diagram before confirming.',
    ],
    ['Add action', 'plus', 'Add a response to this interaction. Responses run in order from top to bottom.'],
    ['Connection', 'right', 'Points to the next step. Each starting interaction needs its own automation.'],
    ['Selection', 'check', 'Marks the workflow color selected in the editor.'],
  ] as const,
}

const historyExamples: ConversationEntry[] = [
  {
    test: true,
    session_id: crypto.randomUUID(),
    conversation_id: null,
    automation_id: pricing.id,
    name: pricing.draft_config.name,
    revision: 1,
    username: exampleUser,
    status: 'new',
    next: { kind: 'trigger', type: 'comment.received', keyword: 'pricing' },
    events: [
      {
        at: '2026-05-12T15:26:00Z',
        type: 'comment.received',
        status: 'unmatched',
        step: 0,
        rule: { kind: 'trigger', type: 'comment.received', keyword: 'pricing' },
      },
    ],
  },
  {
    session_id: crypto.randomUUID(),
    conversation_id: crypto.randomUUID(),
    automation_id: pricing.id,
    name: pricing.draft_config.name,
    revision: 1,
    test: true,
    username: exampleUser,
    status: 'waiting',
    next: { kind: 'trigger', type: 'dm.received', containsEmail: true },
    events: [
      {
        at: '2026-05-12T15:20:00Z',
        type: 'comment.received',
        status: 'matched',
        step: 0,
        rule: { kind: 'trigger', type: 'comment.received', keyword: 'pricing' },
      },
      { at: '2026-05-12T15:20:01Z', reply: 'Sent you a DM!', type: 'comment.send', status: 'accepted', step: 1 },
      {
        at: '2026-05-12T15:20:02Z',
        reply: 'Hey! What’s the best email to send the trip pricing to?',
        type: 'dm.send',
        status: 'accepted',
        step: 2,
      },
      {
        at: '2026-05-12T15:20:15Z',
        type: 'dm.received',
        status: 'unmatched',
        step: 3,
        rule: { kind: 'trigger', type: 'dm.received', containsEmail: true },
      },
    ],
  },
  {
    test: false,
    session_id: null,
    conversation_id: crypto.randomUUID(),
    automation_id: giveaway.id,
    name: 'Spring giveaway',
    revision: 2,
    username: null,
    status: 'completed',
    next: null,
    events: [
      {
        at: '2026-05-12T15:14:00Z',
        type: 'comment.received',
        status: 'matched',
        step: 0,
        rule: { kind: 'trigger', type: 'comment.received', keyword: 'bloom' },
      },
      {
        at: '2026-05-12T15:14:01Z',
        reply: 'You’re entered! Good luck 🌷',
        type: 'comment.send',
        status: 'accepted',
        step: 1,
      },
    ],
  },
]

const theme = getComputedStyle(document.documentElement)
const groups = {
  'Entry points': [
    {
      name: 'Automations',
      keywords: 'library cards workspace sidebar search filters profile switcher',
      content: <Console initial={sample} preview={{ save: mockSave }} />,
    },
    {
      name: 'Conversations',
      keywords: 'conversation filter activity observability sandbox replies',
      content: <Conversations visible tenant={tenants[0]} examples={historyExamples} />,
    },
    {
      name: 'Profiles',
      keywords: 'profile management list',
      content: <Console initial={sample} preview={{ save: mockSave, page: 'Profiles' }} />,
    },
    {
      name: 'First profile',
      keywords: 'empty create profile onboarding',
      content: <Console initial={{ tenants: [], automations: [] }} preview={{ save: mockSave }} />,
    },
    {
      name: 'Empty state',
      keywords: 'no automations',
      content: <Console initial={{ tenants, automations: [] }} preview={{ save: mockSave, page: 'Automations' }} />,
    },
  ],
  'Workflow screens': [
    {
      name: 'New automation',
      keywords: 'blank draft create automation TriggerPicker choose interaction type When',
      content: <Console initial={sample} preview={{ save: mockSave, page: 'Editor' }} />,
    },
    {
      name: 'Workflow editor',
      keywords:
        'edit automation draft canvas steps interaction new action type send comment send dm dm received contains email links inspector configure',
      content: <Console initial={sample} preview={{ save: mockSave, page: 'Editor', item: pricing, edit: true }} />,
    },
    {
      name: 'Saved workflow',
      keywords: 'simulation simulator preview card conversation instagram sandbox chat phone',
      content: <Console initial={review} preview={{ save: mockSave, page: 'Editor', item: saved }} />,
    },
  ],
  'Edit automation': [
    {
      name: 'Editor header',
      keywords: 'EditorHeader status edit automation close save',
      content: (
        <EditorHeader
          automation={pricing}
          cover={pricing.draft_config.cover}
          saved
          disabled
          cancel={() => document.getElementById('automations')?.scrollIntoView()}
          save={() => document.getElementById('saved-workflow')?.scrollIntoView()}
        />
      ),
    },
    {
      name: 'Automation details',
      reset: true,
      keywords:
        'AutomationDetails name color picker palette max conversations per person limit unlimited days to wait for a reply',
      content: <DetailsExample />,
    },
    {
      name: 'Interaction cards',
      reset: true,
      keywords: 'InteractionCards WorkflowCanvas When card After card interaction actions add remove step',
      content: <InteractionExample />,
    },
    {
      name: 'Comment received',
      reset: true,
      keywords: 'StepInspector TriggerFields When interaction keyword',
      content: <InspectorExample source={0} />,
    },
    {
      name: 'DM received',
      reset: true,
      keywords: 'StepInspector TriggerFields When interaction keyword contains email',
      content: <InspectorExample source={0} example={sample.automations[4]} />,
    },
    {
      name: 'New action',
      reset: true,
      keywords: 'StepInspector ActionFields add action type',
      content: <InspectorExample example={sample.automations[1]} />,
    },
    {
      name: 'Send comment',
      reset: true,
      keywords: 'StepInspector ActionFields public reply',
      content: <InspectorExample source={1} example={sample.automations[1]} />,
    },
    {
      name: 'Send DM',
      reset: true,
      keywords: 'StepInspector ActionFields private message link',
      content: <InspectorExample source={1} example={sample.automations[5]} />,
    },
    {
      name: 'DM reply condition',
      reset: true,
      keywords: 'StepInspector ReplyFields After DM received contains email toggle',
      content: <InspectorExample source={3} />,
    },
  ],
  'Saved workflow components': [
    {
      name: 'Saved header',
      keywords:
        'SavedHeader version handle interaction summary max conversations per person reply timeout activation close edit',
      content: (
        <SavedHeader
          automation={saved}
          tenant={tenants[0]}
          busy={false}
          close={() => document.getElementById('automations')?.scrollIntoView()}
          edit={() => document.getElementById('workflow-editor')?.scrollIntoView()}
        />
      ),
    },
    {
      name: 'Conversation simulator',
      reset: true,
      keywords: 'Conversation simulation sandbox sample reply approve phone instagram post comments chat inbox',
      content: (
        <Conversation
          example={() => {}}
          tenant={tenants[0]}
          items={review.automations}
          item={saved}
          busy={false}
          approve={() => {}}
        />
      ),
    },
  ],
  'Workflow components': [
    {
      name: 'Workflow steps',
      keywords: `icons symbols legend interactions actions ${Object.values(stepGuide)
        .flat()
        .map(([name]) => name)
        .join(' ')}`,
      content: Object.entries(stepGuide).map(([group, entries]) => (
        <section className="step-group" key={group}>
          <h3>{group}</h3>
          <dl className="step-guide">
            {entries.map(([name, icon, description]) => (
              <div key={name}>
                <dt>
                  <span className="node-icon">
                    <Icon name={icon} />
                  </span>
                  {name}
                </dt>
                <dd>{description}</dd>
              </div>
            ))}
          </dl>
        </section>
      )),
    },
    {
      name: 'Workflow preview',
      keywords: 'miniature colors palette',
      content: (
        <div className="palette">
          {workflowColors.map(({ name, background }, i) => (
            <figure key={name}>
              <WorkflowPreview index={i} sequence={sample.automations[i].draft_config.steps} />
              <figcaption>
                {name} <code>{background}</code>
              </figcaption>
            </figure>
          ))}
        </div>
      ),
    },
    {
      name: 'Interaction conflict',
      keywords: 'notice warning',
      content: (
        <ConflictNotice
          items={sample.automations}
          tenant={tenants[0]}
          trigger={{ kind: 'trigger', type: 'comment.received', keyword: 'trip pricing' }}
        />
      ),
    },
    {
      name: 'Activation status',
      keywords: 'enabled disabled date',
      content: (
        <>
          <ActivationStatus item={pricing} />
          <ActivationStatus item={retreat} />
        </>
      ),
    },
  ],
  Controls: [
    { name: 'Profile form', reset: true, keywords: 'modal dialog username', content: <ProfileExample /> },
    {
      name: 'Buttons',
      keywords: 'primary secondary disabled',
      content: (
        <div className="actions">
          <button
            type="button"
            className="button primary"
            onClick={() => document.getElementById('workflow-editor')?.scrollIntoView()}
          >
            <Icon name="flow" />
            Open editor
          </button>
          <button
            type="button"
            className="button"
            onClick={() => document.getElementById('profiles')?.scrollIntoView()}
          >
            View profiles
          </button>
          <button type="button" className="button" disabled>
            Disabled
          </button>
        </div>
      ),
    },
    { name: 'Toggle', reset: true, keywords: 'switch enabled disabled', content: <SwitchExample /> },
    {
      name: 'Text area',
      reset: true,
      keywords: 'textarea message field',
      content: (
        <label>
          Comment reply (required)
          <textarea
            required
            rows={4}
            maxLength={500}
            placeholder="Write a public reply…"
            defaultValue="Sent you a DM!"
          />
        </label>
      ),
    },
    {
      name: 'Text input',
      reset: true,
      keywords: 'field keyword',
      content: (
        <label>
          Comment keyword (required)
          <input required maxLength={60} placeholder="Enter a keyword" />
        </label>
      ),
    },
    {
      name: 'Validation message',
      keywords: 'error alert',
      content: (
        <div className="error" role="alert">
          Still waiting. Enter a valid email address to continue.
        </div>
      ),
    },
    {
      name: 'Avatar',
      content: (
        <div className="actions">
          {tenants.map((t) => (
            <Avatar key={t.tenant_id} tenant={t} />
          ))}
        </div>
      ),
    },
  ],
  Foundations: [
    { name: 'Logo', keywords: 'brand identity', content: <Logo /> },
    {
      name: 'Icons',
      keywords: Object.keys(paths).join(' '),
      content: (
        <div className="icon-grid">
          {(Object.keys(paths) as (keyof typeof paths)[]).map((name) => (
            <span key={name}>
              <Icon name={name} size={21} />
              {name}
            </span>
          ))}
        </div>
      ),
    },
    {
      name: 'Colors',
      keywords: 'swatches palette',
      content: (
        <div className="swatches">
          {['ink', 'muted', 'line', 'cloud', 'lime', 'leaf', 'warning', 'error', 'danger'].map((name) => (
            <span key={name}>
              <i style={{ background: `var(--${name})` }} />
              {name}
              <br />
              {theme.getPropertyValue(`--${name}`).trim()}
            </span>
          ))}
        </div>
      ),
    },
  ],
}

const root = document.getElementById('root')
if (!root) throw new Error('Missing design system root.')
createRoot(root).render(<Catalog groups={groups} />)
