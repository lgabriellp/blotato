import { missingAction, type Step, workflowColors } from '@blotato/contracts'
import { interactionGroups, removeStep } from '@blotato/domain/interactions'
import { type ReactNode, useState } from 'react'
import { Icon, stepName, steps, triggerSummary } from './art'

function nodeIcon(step: Step | null) {
  if (step) return steps[step.type][1]
  return 'flow'
}

function NodeSummary({ step }: { step: Step | null }) {
  if (!step) return null
  if (step.kind === 'trigger') return <small>{triggerSummary(step)}</small>
  return <small>{step.text.trim() || 'Write a message'}</small>
}

function cardKind(source: number) {
  if (source > 0) return 'After'
  return 'When'
}

function conversationHint(source: number) {
  if (source > 0) return 'Continues the conversation'
  return 'Starts a conversation'
}

function triggerTitle(ready: boolean) {
  if (ready) return 'Continue this conversation when the same person comments or sends a DM'
  return 'Complete the current steps first'
}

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
  function selectNode(index: number) {
    setPending(undefined)
    select(index)
  }
  const groups = interactionGroups(sequence)
  const pickingTrigger = selected === sequence.length
  const ready = !adding && !pickingTrigger && !issue
  if (pickingTrigger) groups.push({ source: sequence.length, actions: [] })
  function removal(source: number, kind: string) {
    if (pending?.sequence !== sequence || pending.source !== source) return
    const { target } = pending
    const later = sequence.length - removeStep(sequence, target).length - 1
    if (target === source) return { target, later, card: true, name: `${kind} card` }
    return { target, later, card: false, name: stepName(sequence, target) }
  }

  return (
    <section className="preview graph" aria-label="Workflow canvas">
      <div className="flow-group">
        {groups.map(({ source, actions }) => {
          const trigger = sequence[source] ?? null
          const kind = cardKind(source)
          const label = trigger && stepName(sequence, source)
          const confirmation = removal(source, kind)
          const lastGroup = !pickingTrigger && actions.at(-1) === sequence.length - 1
          const needsAction = issue === missingAction && !actions.length
          const canAddAction = ready || (!pickingTrigger && needsAction)
          const actionProps = {
            cover,
            adding: adding && selected === source,
            disabled: !canAddAction,
            onClick() {
              if (!adding || selected !== source) setPending(undefined)
              addAction(source)
            },
          }
          const empty = !!trigger && !actions.length
          const showEmpty = empty && !actionProps.adding
          return (
            <section
              key={source}
              className="interaction"
              data-empty={showEmpty || undefined}
              aria-label={[kind, label].filter(Boolean).join(' ')}
            >
              <div className="source">
                <div className="card-heading">
                  <div className="phase">
                    <span className="eyebrow">{kind}</span>
                    <small>{conversationHint(source)}</small>
                  </div>
                  <RemoveTrigger
                    title={`Remove ${kind} card`}
                    label={label}
                    onClick={() => setPending({ sequence, source, target: source })}
                  />
                </div>
                <WorkflowNode
                  sequence={sequence}
                  index={source}
                  cover={cover}
                  selected={!adding && selected === source}
                  select={selectNode}
                />
              </div>
              <div className="responses">
                <div className="phase">
                  <span className="eyebrow">Then</span>
                  <small>The automation replies</small>
                </div>
                {actions.map((index) => (
                  <div className="response" key={index}>
                    <WorkflowNode
                      sequence={sequence}
                      index={index}
                      cover={cover}
                      selected={!adding && selected === index}
                      select={selectNode}
                    />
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
                <AddAction {...actionProps} visible={!lastGroup} />
              </div>
              <InteractionTools
                lastGroup={lastGroup}
                ready={ready}
                addTrigger={() => {
                  setPending(undefined)
                  addTrigger()
                }}
              >
                <AddAction {...actionProps} />
              </InteractionTools>
              <ConfirmRemoval
                sequence={sequence}
                source={source}
                confirmation={confirmation}
                singleAction={actions.length === 1}
                close={() => setPending(undefined)}
                remove={remove}
              />
            </section>
          )
        })}
        <ConversationEnd visible={ready && sequence.at(-1)?.kind === 'action'} />
      </div>
    </section>
  )
}

function ConversationEnd({ visible }: { visible: boolean }) {
  if (!visible) return null
  return (
    <div className="conversation-end">
      <Icon name="check" size={15} />
      <span className="eyebrow">End</span>
      Conversation completed
    </div>
  )
}

function RemoveTrigger({ title, label, onClick }: { title: string; label?: string | null; onClick: () => void }) {
  if (!label) return null

  return (
    <button type="button" className="icon remove" aria-label={`${title} for ${label}`} title={title} onClick={onClick}>
      <Icon name="trash" size={15} />
    </button>
  )
}

function InteractionTools({
  lastGroup,
  ready,
  addTrigger,
  children,
}: {
  lastGroup: boolean
  ready: boolean
  addTrigger: () => void
  children: ReactNode
}) {
  if (!lastGroup) return null

  return (
    <div className="interaction-tools">
      <button type="button" className="add-trigger" disabled={!ready} title={triggerTitle(ready)} onClick={addTrigger}>
        <Icon name="plus" size={16} />
        Add interaction
      </button>
      <div className="action-slot">{children}</div>
    </div>
  )
}

function ConfirmRemoval({
  sequence,
  source,
  confirmation,
  singleAction,
  close,
  remove,
}: {
  sequence: Step[]
  source: number
  confirmation?: { name: string; card: boolean; later: number; target: number }
  singleAction: boolean
  close: () => void
  remove: (index: number) => void
}) {
  if (!confirmation || !sequence[source]) return null

  return (
    <fieldset
      className="remove-confirm"
      aria-label={`Remove ${confirmation.name}?`}
      onKeyDown={(e) => {
        if (e.key === 'Escape') close()
      }}
    >
      <div>
        <strong>Remove {confirmation.name}?</strong>
        <RemovalHint card={confirmation.card} sequence={sequence} source={source} singleAction={singleAction} />
        <FollowingSteps count={confirmation.later} />
      </div>
      <div className="actions">
        {/* biome-ignore lint/a11y/noAutofocus: Focus the safe option when confirming removal. */}
        <button type="button" className="button" autoFocus onClick={close}>
          Cancel
        </button>
        <button
          type="button"
          className="button danger"
          onClick={() => {
            close()
            remove(confirmation.target)
          }}
        >
          Remove
        </button>
      </div>
    </fieldset>
  )
}

function WorkflowNode({
  sequence,
  index,
  cover,
  selected,
  select,
}: {
  sequence: Step[]
  index: number
  cover: number
  selected: boolean
  select: (index: number) => void
}) {
  const { background, color } = workflowColors[cover]
  const step = sequence[index] ?? null
  return (
    <button type="button" className="node" onClick={() => select(index)} aria-pressed={selected}>
      <span className="node-icon" style={{ background, color }}>
        <Icon name={nodeIcon(step)} />
      </span>
      <span>
        <strong>
          {step && stepName(sequence, index)}
          {!step && 'Select an interaction'}
        </strong>
        <NodeSummary step={step} />
      </span>
    </button>
  )
}

function AddAction({
  visible = true,
  cover,
  adding,
  disabled,
  onClick,
}: {
  visible?: boolean
  cover: number
  adding: boolean
  disabled: boolean
  onClick: () => void
}) {
  if (!visible) return null

  const { background, color } = workflowColors[cover]
  if (adding)
    return (
      <button type="button" className="node" aria-pressed="true" onClick={onClick}>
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
    <button type="button" className="add-action" disabled={disabled} onClick={onClick}>
      <Icon name="plus" size={16} />
      Add action
    </button>
  )
}

function RemovalHint({
  card,
  sequence,
  source,
  singleAction,
}: {
  card: boolean
  sequence: Step[]
  source: number
  singleAction: boolean
}) {
  if (card && source > 0) return <p>{stepName(sequence, source - 1)} will stay in the workflow.</p>
  if (!card && singleAction) return <p>Add another action to this interaction before saving.</p>
  return null
}

function FollowingSteps({ count }: { count: number }) {
  if (count <= 0) return null
  return (
    <p>
      This also removes {count} following step{count !== 1 && 's'}.
    </p>
  )
}
