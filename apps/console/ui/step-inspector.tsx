import {
  type Action,
  actionFields,
  actionTypes,
  missingAction,
  type Step,
  sequenceIssue,
  type Task,
  type Trigger,
  triggerEvents,
  workflowColors,
} from '@bloatato/contracts'
import { actionPosition } from '@bloatato/domain/interactions'
import type { ReactNode, Ref } from 'react'
import { Icon, stepName, steps, triggerSummary } from './art'

function TriggerPicker({
  visible,
  trigger,
  change,
  ref,
  focus,
}: {
  visible: boolean
  trigger: Trigger | null
  change: (next: Trigger) => void
  ref?: Ref<HTMLSelectElement>
  focus?: boolean
}) {
  if (!visible) return null

  return (
    <label>
      Trigger type
      <select
        ref={ref}
        // biome-ignore lint/a11y/noAutofocus: Focus a follow-up picker after Add trigger.
        autoFocus={focus}
        required
        value={trigger?.type ?? ''}
        onChange={(e) => {
          const type = triggerEvents.find((event) => event === e.target.value)
          if (type) change({ kind: 'trigger', type, keyword: trigger?.keyword ?? '' })
        }}
      >
        {!trigger && (
          <option value="" disabled>
            Select a trigger
          </option>
        )}
        {triggerEvents.map((type) => (
          <option value={type} key={type}>
            {steps[type][0]}
          </option>
        ))}
      </select>
    </label>
  )
}

function toggleLabel(checked: boolean) {
  if (checked) return 'On'
  return 'Off'
}

function keywordHint(trigger: Trigger) {
  if (trigger.type === 'dm.received') return `${triggerSummary(trigger)}.`
  return 'Matches any capitalization.'
}

const keywordLabel = {
  'comment.received': 'Comment keyword (required)',
  'dm.received': 'DM keyword (optional)',
}

function EmailToggle({
  visible,
  checked,
  change,
}: {
  visible: boolean
  checked: boolean
  change: (value: boolean) => void
}) {
  if (!visible) return null

  return (
    <label className="email-toggle">
      Contains email
      <button
        className="toggle"
        type="button"
        role="switch"
        aria-label="Contains email"
        aria-checked={checked}
        onClick={() => change(!checked)}
      >
        <span />
        {toggleLabel(checked)}
      </button>
    </label>
  )
}

export function StepInspector({
  pickerRef,
  sequence,
  cover,
  selected,
  adding,
  change,
  select,
  children,
  autoFocus,
}: {
  pickerRef?: Ref<HTMLSelectElement>
  sequence: Step[]
  cover: number
  selected: number
  adding?: boolean
  change: (sequence: Step[]) => void
  select: (index: number) => void
  children?: ReactNode
  autoFocus?: boolean
}) {
  const step = sequence[selected] ?? null
  function selection() {
    if (adding) return { position: actionPosition(sequence, selected), deleteCount: 0, trigger: null }
    if (step?.kind === 'action') return { position: selected, deleteCount: 1, trigger: null, action: step }
    return { position: selected, deleteCount: 1, trigger: step }
  }
  const { position, deleteCount, trigger, action } = selection()
  const { background, color } = workflowColors[cover]
  function heading() {
    if (adding) return ['New action', 'plus'] as const
    if (step) return steps[step.type]
    if (selected) return ['New trigger', 'flow'] as const
    return ['When', 'flow'] as const
  }
  const [label, icon] = heading()
  function replace(next: Step) {
    const updated = [...sequence]
    updated.splice(position, deleteCount, next)
    return updated
  }
  function update(next: Step) {
    change(replace(next))
    if (adding) select(position)
  }
  function insertionHint() {
    if (adding && position < sequence.length) return stepName(sequence, position)
  }

  return (
    <aside className="inspector stack" aria-label={label}>
      <h2 className="actions">
        <span className="node-icon" style={{ background, color }}>
          <Icon name={icon} />
        </span>
        {label}
      </h2>
      <TriggerPicker
        visible={!adding && !action}
        key={selected}
        focus={autoFocus && selected > 0 && !trigger}
        ref={pickerRef}
        trigger={trigger}
        change={update}
      />
      <TriggerFields trigger={trigger} sequence={sequence} selected={selected} change={update} />
      <ActionFields
        adding={adding}
        action={action}
        autoFocus={autoFocus}
        pickerRef={pickerRef}
        before={insertionHint()}
        issueFor={(next) => sequenceIssue(replace(next))}
        change={update}
      />
      {children}
    </aside>
  )
}

function TriggerFields({
  trigger,
  sequence,
  selected,
  change,
}: {
  trigger: Trigger | null
  sequence: Step[]
  selected: number
  change: (next: Trigger) => void
}) {
  if (!trigger) return null

  return (
    <>
      {selected > 0 && <p>Wait for this follower after {stepName(sequence, selected - 1)}.</p>}
      <EmailToggle
        visible={trigger.type === 'dm.received'}
        checked={!!trigger.containsEmail}
        change={(containsEmail) => change({ ...trigger, containsEmail })}
      />
      <label>
        {keywordLabel[trigger.type]}
        <input
          required={trigger.type === 'comment.received'}
          aria-invalid={trigger.type === 'comment.received' && !trigger.keyword?.trim()}
          maxLength={60}
          value={trigger.keyword ?? ''}
          placeholder="Enter a keyword"
          onChange={(e) => change({ ...trigger, keyword: e.target.value })}
        />
      </label>
      <small>
        {keywordHint(trigger)}
        {selected === 0 && ' Create a separate automation for each independent trigger.'}
      </small>
    </>
  )
}

function ActionText({
  action,
  autoFocus,
  change,
}: {
  action?: Action
  autoFocus?: boolean
  change: (next: Action) => void
}) {
  if (!action) return null

  return (
    <label>
      {actionFields[action.type].label} (required)
      <textarea
        required
        // biome-ignore lint/a11y/noAutofocus: Continue typing immediately after choosing the new action type.
        autoFocus={autoFocus && !action.text}
        aria-invalid={!action.text.trim()}
        rows={4}
        maxLength={actionFields[action.type].limit}
        value={action.text}
        placeholder={
          { 'dm.send': 'Write a message or paste a link…', 'comment.send': 'Write a public reply…' }[action.type]
        }
        onChange={(e) => change({ ...action, text: e.target.value })}
      />
    </label>
  )
}

function ActionFields({
  adding,
  action,
  autoFocus,
  pickerRef,
  before,
  issueFor,
  change,
}: {
  adding?: boolean
  action?: Action
  autoFocus?: boolean
  pickerRef?: Ref<HTMLSelectElement>
  before?: string
  issueFor: (next: Action) => string | undefined
  change: (next: Action) => void
}) {
  if (!adding && !action) return null

  function actionIssue(type: Task) {
    if (type === action?.type) return
    const issue = issueFor(asAction(type))
    if (issue !== missingAction) return issue
  }
  function asAction(type: Task): Action {
    return { kind: 'action', type, text: action?.text ?? '' }
  }

  return (
    <>
      <label>
        Action type
        <select
          ref={pickerRef}
          key={String(!action)}
          required
          // biome-ignore lint/a11y/noAutofocus: Focus the picker after Add action.
          autoFocus={autoFocus && !action}
          value={action?.type ?? ''}
          onChange={(e) => change(asAction(e.target.value as Task))}
        >
          {!action && (
            <option value="" disabled>
              Select an action
            </option>
          )}
          {actionTypes.map((type) => {
            const reason = actionIssue(type)
            return (
              <option key={type} value={type} disabled={!!reason} title={reason}>
                {steps[type][0]}
              </option>
            )
          })}
        </select>
      </label>
      {before && <small>Runs before {before} to keep the next trigger in place.</small>}
      <ActionText action={action} autoFocus={autoFocus} change={change} />
    </>
  )
}
