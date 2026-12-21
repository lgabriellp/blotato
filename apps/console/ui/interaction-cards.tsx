import { type Automation, missingAction, type Step, type Tenant } from '@bloatato/contracts'
import { removeStep } from '@bloatato/domain/interactions'
import { useRef, useState } from 'react'
import { ConflictNotice } from './forms'
import { StepInspector } from './step-inspector'
import { WorkflowCanvas } from './workflow-canvas'

export function InteractionCards({
  repairing,
  sequence,
  cover,
  change,
  tenant,
  items,
  id,
  issue,
  onChoosing,
}: {
  repairing?: boolean
  sequence: Step[]
  cover: number
  change: (sequence: Step[]) => void
  tenant: Tenant
  items: Automation[]
  id?: string
  issue?: string
  onChoosing?: (choosing: boolean) => void
}) {
  const [selected, setSelected] = useState(0)
  const [adding, setAdding] = useState(false)
  const pickerRef = useRef<HTMLSelectElement>(null)
  if (repairing) return null

  function select(index: number, add?: 'action' | 'trigger') {
    setSelected(index)
    setAdding(add === 'action')
    onChoosing?.(!!add)
    if (selected === index && (index === sequence.length || (adding && add))) pickerRef.current?.focus()
  }

  const addingTrigger = sequence.length > 0 && selected === sequence.length
  const first = sequence[0]

  return (
    <div className="builder">
      <WorkflowCanvas
        sequence={sequence}
        selected={selected}
        adding={adding}
        issue={issue}
        cover={cover}
        select={(index) => {
          if (index === sequence.length) return select(index, 'trigger')
          select(index)
        }}
        addAction={(source) => select(source, 'action')}
        addTrigger={() => select(sequence.length, 'trigger')}
        remove={(from) => {
          change(removeStep(sequence, from))
          select(Math.max(0, from - 1))
        }}
      />
      <StepInspector
        pickerRef={pickerRef}
        sequence={sequence}
        cover={cover}
        selected={selected}
        adding={adding}
        change={(steps) => {
          onChoosing?.(false)
          change(steps)
        }}
        select={select}
        autoFocus
      >
        {(adding || addingTrigger) && (
          <button
            type="button"
            className="button"
            onClick={() => {
              if (addingTrigger) return select(selected - 1)
              select(selected)
            }}
          >
            Cancel
          </button>
        )}
        {!adding && !addingTrigger && first && issue && issue !== missingAction && (
          <div className="wait" role="status">
            {issue}
          </div>
        )}
        <ConflictNotice items={items} tenant={tenant} id={id} trigger={first} />
      </StepInspector>
    </div>
  )
}
