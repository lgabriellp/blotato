import {
  actionTypes,
  dmTextLimit,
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
  trigger,
  change,
  ref,
  focus,
}: {
  trigger: Trigger | null
  change: (next: Trigger) => void
  ref?: Ref<HTMLSelectElement>
  focus?: boolean
}) {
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

function EmailToggle({ checked, change }: { checked: boolean; change: (value: boolean) => void }) {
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
        {checked ? 'On' : 'Off'}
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
  const trigger = !adding && step?.kind === 'trigger' ? step : null
  const action = !adding && step?.kind === 'action' ? step : undefined
  const { background, color } = workflowColors[cover]
  const [label, icon] = adding
    ? (['New action', 'plus'] as const)
    : step
      ? steps[step.type]
      : ([selected ? 'New trigger' : 'When', 'flow'] as const)

  const position = adding ? actionPosition(sequence, selected) : selected
  function replace(next: Step) {
    const updated = [...sequence]
    updated.splice(position, adding ? 0 : 1, next)
    return updated
  }
  function asAction(type: Task): Step {
    return { kind: 'action', type, text: action?.text ?? '' }
  }

  return (
    <aside className="inspector stack" aria-label={label}>
      <h2 className="actions">
        <span className="node-icon" style={{ background, color }}>
          <Icon name={icon} />
        </span>
        {label}
      </h2>
      {!adding && !action && (
        <TriggerPicker
          key={selected}
          focus={autoFocus && selected > 0 && !trigger}
          ref={pickerRef}
          trigger={trigger}
          change={(next) => change(replace(next))}
        />
      )}
      {trigger && (
        <>
          {selected > 0 && <p>Wait for this follower after {stepName(sequence, selected - 1)}.</p>}
          {trigger.type === 'dm.received' && (
            <EmailToggle
              checked={!!trigger.containsEmail}
              change={(containsEmail) => change(replace({ ...trigger, containsEmail }))}
            />
          )}
          <label>
            {trigger.type === 'comment.received' ? 'Comment keyword (required)' : 'DM keyword (optional)'}
            <input
              required={trigger.type === 'comment.received'}
              aria-invalid={trigger.type === 'comment.received' && !trigger.keyword?.trim()}
              maxLength={60}
              value={trigger.keyword ?? ''}
              placeholder="Enter a keyword"
              onChange={(e) => change(replace({ ...trigger, keyword: e.target.value }))}
            />
          </label>
          <small>
            {trigger.type === 'dm.received' ? `${triggerSummary(trigger)}.` : 'Matches any capitalization.'}
            {selected === 0 && ' Create a separate automation for each independent trigger.'}
          </small>
        </>
      )}
      {(adding || action) && (
        <>
          <label>
            Action type
            <select
              ref={pickerRef}
              key={String(adding)}
              required
              // biome-ignore lint/a11y/noAutofocus: Focus the picker after Add action.
              autoFocus={autoFocus && adding}
              value={action?.type ?? ''}
              onChange={(e) => {
                change(replace(asAction(e.target.value as Task)))
                if (adding) select(position)
              }}
            >
              {!action && (
                <option value="" disabled>
                  Select an action
                </option>
              )}
              {actionTypes.map((type) => {
                const issue = type === action?.type ? undefined : sequenceIssue(replace(asAction(type)))
                const reason = issue === missingAction ? undefined : issue
                return (
                  <option key={type} value={type} disabled={!!reason} title={reason}>
                    {steps[type][0]}
                  </option>
                )
              })}
            </select>
          </label>
          {!action && position < sequence.length && (
            <small>Runs before {stepName(sequence, position)} to keep the next trigger in place.</small>
          )}
          {action && (
            <label>
              {action.type === 'comment.send' ? 'Comment reply (required)' : 'Private message (required)'}
              <textarea
                required
                // biome-ignore lint/a11y/noAutofocus: Continue typing immediately after choosing the new action type.
                autoFocus={autoFocus && !action.text}
                aria-invalid={!action.text.trim()}
                rows={4}
                maxLength={action.type === 'dm.send' ? dmTextLimit : 500}
                value={action.text}
                placeholder={action.type === 'dm.send' ? 'Write a message or paste a link…' : 'Write a public reply…'}
                onChange={(e) => change(replace({ ...action, text: e.target.value }))}
              />
            </label>
          )}
        </>
      )}
      {children}
    </aside>
  )
}
