import { missingAction, type Step, workflowColors } from '@bloatato/contracts'
import { interactionGroups, removeStep } from '@bloatato/domain/interactions'
import { useState } from 'react'
import { Icon, stepName, steps, triggerSummary } from './art'

export function WorkflowCanvas({
  sequence,
  selected,
  adding,
  issue,
  cover,
  select,
  addAction,
  addTrigger,
  remove,
}: {
  sequence: Step[]
  selected: number
  adding: boolean
  issue?: string
  cover: number
  select: (index: number) => void
  addAction: (source: number) => void
  addTrigger: () => void
  remove: (index: number) => void
}) {
  const [pending, setPending] = useState<{ sequence: Step[]; source: number; target: number }>()
  const { background, color } = workflowColors[cover]
  const groups = interactionGroups(sequence)
  const pickingTrigger = selected === sequence.length
  if (pickingTrigger) groups.push({ source: sequence.length, actions: [] })
  function node(index: number) {
    const step = sequence[index] ?? null
    let summary = ''
    if (step?.kind === 'trigger') summary = triggerSummary(step)
    if (step?.kind === 'action') summary = step.text.trim() || 'Write a message'
    return (
      <button
        type="button"
        className="node"
        onClick={() => {
          setPending(undefined)
          select(index)
        }}
        aria-pressed={!adding && selected === index}
      >
        <span className="node-icon" style={{ background, color }}>
          {step && <Icon name={steps[step.type][1]} />}
          {!step && <Icon name="flow" />}
        </span>
        <span>
          <strong>
            {step && stepName(sequence, index)}
            {!step && 'Select a trigger'}
          </strong>
          {step && <small>{summary}</small>}
        </span>
      </button>
    )
  }

  return (
    <section className="preview graph" aria-label="Workflow canvas">
      <div className="flow-group">
        {groups.map(({ source, actions }) => {
          const trigger = sequence[source] ?? null
          let kind = 'When'
          if (source > 0) kind = 'After'
          const label = trigger && stepName(sequence, source)
          let target: number | undefined
          if (pending?.sequence === sequence && pending.source === source) target = pending.target
          const card = target === source
          let name = `${kind} card`
          let later = 0
          if (target !== undefined) {
            if (!card) name = stepName(sequence, target)
            later = sequence.length - removeStep(sequence, target).length - 1
          }
          const lastGroup = !pickingTrigger && actions.at(-1) === sequence.length - 1
          const ready = !adding && !pickingTrigger && !issue
          const canAddAction = ready || (!pickingTrigger && issue === missingAction && !actions.length)
          let addTitle = 'Complete the current steps first'
          if (ready) addTitle = 'Wait for a comment or DM from this follower'
          function actionButton() {
            if (adding && selected === source)
              return (
                <button type="button" className="node" aria-pressed="true" onClick={() => addAction(source)}>
                  <span className="node-icon" style={{ background, color }}>
                    <Icon name="plus" />
                  </span>
                  <span>
                    <strong>New action</strong>
                    <small>Select an action</small>
                  </span>
                </button>
              )
            return (
              <button
                type="button"
                className="add-action"
                disabled={!canAddAction}
                onClick={() => {
                  setPending(undefined)
                  addAction(source)
                }}
              >
                <Icon name="plus" size={16} />
                Add action
              </button>
            )
          }
          return (
            <section
              key={source}
              className="interaction"
              data-empty={(trigger && !actions.length && !(adding && selected === source)) || undefined}
              aria-label={[kind, label].filter(Boolean).join(' ')}
            >
              <div className="source">
                <div className="card-heading">
                  <span className="eyebrow">{kind}</span>
                  {trigger && (
                    <button
                      type="button"
                      className="icon remove"
                      aria-label={`Remove ${kind} card for ${label}`}
                      title={`Remove ${kind} card`}
                      onClick={() => setPending({ sequence, source, target: source })}
                    >
                      <Icon name="trash" size={15} />
                    </button>
                  )}
                </div>
                {node(source)}
              </div>
              <div className="responses">
                <span className="eyebrow">Actions</span>
                {actions.map((index) => (
                  <div className="response" key={index}>
                    {node(index)}
                    <button
                      type="button"
                      className="icon remove"
                      title="Remove action"
                      aria-label={`Remove action ${stepName(sequence, index)}`}
                      onClick={() => setPending({ sequence, source, target: index })}
                    >
                      <Icon name="trash" size={15} />
                    </button>
                  </div>
                ))}
                {!lastGroup && actionButton()}
              </div>
              {lastGroup && (
                <div className="interaction-tools">
                  <button
                    type="button"
                    className="add-trigger"
                    disabled={!ready}
                    title={addTitle}
                    onClick={() => {
                      setPending(undefined)
                      addTrigger()
                    }}
                  >
                    <Icon name="plus" size={16} />
                    Add trigger
                  </button>
                  <div className="action-slot">{actionButton()}</div>
                </div>
              )}
              {trigger && target !== undefined && (
                <fieldset
                  className="remove-confirm"
                  aria-label={`Remove ${name}?`}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') setPending(undefined)
                  }}
                >
                  <div>
                    <strong>Remove {name}?</strong>
                    {card && source > 0 && <p>{stepName(sequence, source - 1)} will stay in the workflow.</p>}
                    {!card && actions.length === 1 && <p>This trigger will need another action before you can save.</p>}
                    {later > 0 && (
                      <p>
                        This also removes {later} following step{later !== 1 && 's'}.
                      </p>
                    )}
                  </div>
                  <div className="actions">
                    {/* biome-ignore lint/a11y/noAutofocus: Focus the safe option when confirming removal. */}
                    <button type="button" className="button" autoFocus onClick={() => setPending(undefined)}>
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="button danger"
                      onClick={() => {
                        setPending(undefined)
                        remove(target)
                      }}
                    >
                      Remove
                    </button>
                  </div>
                </fieldset>
              )}
            </section>
          )
        })}
      </div>
    </section>
  )
}
