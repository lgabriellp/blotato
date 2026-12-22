import {
  type Automation,
  automationName,
  type Config,
  conversationLimit,
  defaults,
  type LoadedConfig,
  replyWindow,
  type Sample,
  type Step,
  type Tenant,
  type TestConversation,
  workflowColors,
  workflowIssue,
} from '@bloatato/contracts'
import { useId, useState } from 'react'
import { Icon, stepSummary, steps, triggerSummary } from './art'
import { activationLabel, FieldError, PreviousVersion, previousConfig } from './forms'
import { InteractionCards } from './interaction-cards'
import { Conversation } from './simulator'

function activationDetails(enabled: boolean) {
  if (enabled) return { className: 'enabled', dateLabel: 'Since' }
  return { className: undefined, dateLabel: 'Last enabled' }
}

export function ActivationStatus({ item }: { item?: Automation }) {
  const date = item?.enabled_at ?? item?.last_enabled_at
  const enabled = !!item?.enabled_at
  const { className, dateLabel } = activationDetails(enabled)
  return (
    <div className="activation">
      <strong className={className}>{activationLabel(enabled)}</strong>
      <PreviousVersion config={previousConfig(item)}>Previous version</PreviousVersion>
      <ActivationDate date={date} dateLabel={dateLabel} />
    </div>
  )
}

type EditorProps = {
  example?: (test: TestConversation) => void
  tenant: Tenant
  items: Automation[]
  automation?: Automation
  startEditing: boolean
  approve: (item: Automation, runs: Sample[]) => void
  save: (config: Config) => void
  cancel: () => void
  busy: boolean
}

export function Editor({ visible = true, ...props }: EditorProps & { visible?: boolean }) {
  const { automation, startEditing, cancel } = props
  const [editing, setEditing] = useState(startEditing)
  if (!visible) return null

  const canReview = !!automation && !workflowIssue(automation.draft_config.steps)
  const reviewing = canReview && !editing
  function cancelDraft() {
    if (canReview) return setEditing(false)
    cancel()
  }

  return (
    <>
      <DraftEditor {...props} reviewing={reviewing} cancel={cancelDraft} />
      <WorkflowReview {...props} reviewing={reviewing} edit={() => setEditing(true)} />
    </>
  )
}

function WorkflowReview({
  example,
  reviewing,
  automation,
  tenant,
  items,
  busy,
  approve,
  cancel,
  edit,
}: EditorProps & { reviewing: boolean; edit: () => void }) {
  if (!reviewing || !automation) return null
  return (
    <section className="preview-card" aria-label="Workflow preview">
      <SavedHeader automation={automation} tenant={tenant} busy={busy} close={cancel} edit={edit} />
      <Conversation example={example} tenant={tenant} items={items} item={automation} approve={approve} busy={busy} />
    </section>
  )
}

export function SavedHeader({
  automation,
  tenant,
  busy,
  close,
  edit,
}: {
  automation: Automation
  tenant: Tenant
  busy: boolean
  close: () => void
  edit: () => void
}) {
  const { draft_config: config, revision } = automation
  return (
    <header className="page-heading">
      <div>
        <span className="eyebrow">
          Instagram sandbox · v{revision} · @{tenant.handle}
        </span>
        <h1>{config.name}</h1>
        <SavedTrigger config={config} />
        <ActivationStatus item={automation} />
      </div>
      <div className="actions">
        <button type="button" className="button" onClick={close}>
          Close
        </button>
        <button type="button" className="button" disabled={busy} onClick={edit}>
          <Icon name="edit" />
          Edit
        </button>
      </div>
    </header>
  )
}

function DraftEditor({ reviewing, ...props }: EditorProps & { reviewing: boolean }) {
  if (reviewing) return null
  return <DraftForm {...props} />
}

function DraftForm({ automation, items, tenant, save, cancel, busy }: EditorProps) {
  const [draft, setDraft] = useState<LoadedConfig>(automation?.draft_config ?? defaults)
  const [choosingStep, setChoosingStep] = useState(false)
  const saved = automation?.draft_config === draft
  const { cover, steps: sequence, repair } = draft
  const issue = workflowIssue(sequence)
  function saveDisabled() {
    if (busy || choosingStep) return true
    if (saved || issue) return true
    if (!automationName.safeParse(draft.name).success) return true
    if (!conversationLimit.safeParse(draft.maxConversationsPerPerson).success) return true
    return !replyWindow.safeParse(draft.replyDays).success
  }

  function selectPath(steps: Step[]) {
    setDraft({
      name: draft.name,
      cover,
      replyDays: draft.replyDays,
      maxConversationsPerPerson: draft.maxConversationsPerPerson,
      steps,
    })
  }
  return (
    <>
      <EditorHeader
        automation={automation}
        cover={cover}
        saved={saved}
        disabled={saveDisabled()}
        cancel={cancel}
        save={() => save(draft)}
      />
      <AutomationDetails draft={draft} change={setDraft} />
      <RepairPanel paths={repair} onSelect={selectPath} />
      <InteractionCards
        repairing={!!repair}
        sequence={sequence}
        cover={cover}
        tenant={tenant}
        items={items}
        id={automation?.id}
        issue={issue}
        onChoosing={setChoosingStep}
        change={(steps) => setDraft({ ...draft, steps })}
      />
    </>
  )
}

function editorTitle(automation?: Automation) {
  if (automation) return 'Edit automation'
  return 'New automation'
}

function cancelLabel(saved: boolean) {
  if (saved) return 'Close'
  return 'Cancel'
}

export function EditorHeader({
  automation,
  cover,
  saved,
  disabled,
  cancel,
  save,
}: {
  automation?: Automation
  cover: number
  saved: boolean
  disabled: boolean
  cancel: () => void
  save: () => void
}) {
  const { background, color } = workflowColors[cover]
  return (
    <header className="page-heading editor-heading" style={{ background }}>
      <div>
        <h1 style={{ color }}>{editorTitle(automation)}</h1>
        <ActivationStatus item={automation} />
      </div>
      <div className="actions">
        <button type="button" className="button" onClick={cancel}>
          {cancelLabel(saved)}
        </button>
        <button type="button" className="button primary" disabled={disabled} onClick={save}>
          Save
        </button>
      </div>
    </header>
  )
}

function replyWindowValue(days: number) {
  if (Number.isNaN(days)) return ''
  return days
}

export function AutomationDetails({ draft, change }: { draft: Config; change: (config: Config) => void }) {
  const { cover } = draft
  const [touched, setTouched] = useState(false)
  const colorLabel = useId()
  const limitId = useId()
  const invalid = (touched || !!draft.name) && !automationName.safeParse(draft.name).success
  const invalidWindow = !replyWindow.safeParse(draft.replyDays).success
  const invalidLimit = !conversationLimit.safeParse(draft.maxConversationsPerPerson).success
  return (
    <div className="editor-tools">
      <label>
        Automation name
        <input
          // biome-ignore lint/a11y/noAutofocus: The name is the first field when the editor opens.
          autoFocus
          required
          maxLength={80}
          value={draft.name}
          placeholder="Enter an automation name"
          aria-invalid={invalid}
          onBlur={() => setTouched(true)}
          onChange={(e) => change({ ...draft, name: e.target.value })}
        />
        <FieldError invalid={invalid}>Enter an automation name.</FieldError>
      </label>
      <div className="conversation-limit">
        <label htmlFor={limitId}>Max conversations per person</label>
        <button
          type="button"
          className="text-link"
          disabled={draft.maxConversationsPerPerson === null}
          onClick={() => change({ ...draft, maxConversationsPerPerson: null })}
        >
          Set to unlimited
        </button>
        <input
          id={limitId}
          aria-describedby={`${limitId}-hint`}
          type="number"
          min={1}
          step={1}
          value={draft.maxConversationsPerPerson ?? ''}
          placeholder="Unlimited"
          aria-invalid={invalidLimit}
          onChange={({ target }) => {
            if (target.value === '') return change({ ...draft, maxConversationsPerPerson: null })
            change({ ...draft, maxConversationsPerPerson: target.valueAsNumber })
          }}
        />
        <small id={`${limitId}-hint`}>
          A matching comment or DM starts one conversation. Follow-up replies stay in that conversation. The limit
          applies across all versions. Tests don’t count. Leave blank for unlimited conversations.
        </small>
        <FieldError invalid={invalidLimit}>Use a positive whole number or leave blank.</FieldError>
      </div>
      <label>
        Days to wait for a reply
        <input
          type="number"
          min={1}
          max={365}
          required
          step={1}
          value={replyWindowValue(draft.replyDays)}
          aria-invalid={invalidWindow}
          onChange={(e) => change({ ...draft, replyDays: e.target.valueAsNumber })}
        />
        <small>
          If the person doesn’t reply within this time, the conversation expires. The timer resets for each question.
        </small>
        <FieldError invalid={invalidWindow} role="alert">
          Enter 1–365 whole days.
        </FieldError>
      </label>
      <div className="color-field">
        <span id={colorLabel}>Color</span>
        <fieldset className="color-picker" aria-labelledby={colorLabel}>
          {workflowColors.map(({ name, background, color }, i) => (
            <button
              key={name}
              type="button"
              style={{ background, color }}
              aria-label={name}
              title={name}
              aria-pressed={cover === i}
              onClick={() => {
                if (cover !== i) change({ ...draft, cover: i })
              }}
            >
              <Icon visible={cover === i} name="check" />
            </button>
          ))}
        </fieldset>
      </div>
    </div>
  )
}

function ActivationDate({ date, dateLabel }: { date?: string | null; dateLabel: string }) {
  if (!date) return null

  return (
    <span>
      {dateLabel} <time dateTime={date}>{new Date(date).toLocaleDateString('en-US', { dateStyle: 'medium' })}</time>
    </span>
  )
}

function SavedTrigger({ config }: { config: LoadedConfig }) {
  const [trigger] = config.steps
  if (trigger?.kind !== 'trigger') return null
  return (
    <div className="trigger">
      <Icon name={steps[trigger.type][1]} size={15} />
      <span>
        {triggerSummary(trigger)} · {config.maxConversationsPerPerson ?? 'Unlimited'} conversation
        {config.maxConversationsPerPerson !== 1 && 's'} per person
        {config.steps.slice(1).some((s) => s.kind === 'trigger') && ` · ${config.replyDays}-day wait for each reply`}
      </span>
    </div>
  )
}

function RepairPanel({ paths, onSelect }: { paths?: Step[][]; onSelect: (path: Step[]) => void }) {
  if (!paths) return null

  return (
    <div className="panel stack repair">
      <h2>Choose one sequence to keep</h2>
      <p>
        This older workflow has multiple paths. Saving will replace them with your selection. Use a separate automation
        for each independent trigger.
      </p>
      {paths.map((path, i) => (
        <button
          type="button"
          // biome-ignore lint/suspicious/noArrayIndexKey: Legacy paths stay in their original order until one is selected.
          key={i}
          className="button"
          onClick={() => onSelect(path)}
        >
          {path.map(stepSummary).join(' → ')}
        </button>
      ))}
    </div>
  )
}
