import type { Step } from '@bloatato/contracts'

export function interactionGroups(sequence: Pick<Step, 'kind'>[]) {
  const groups: { source: number; actions: number[] }[] = []
  sequence.forEach((step, index) => {
    if (step.kind === 'trigger') {
      groups.push({ source: index, actions: [] })
      return
    }
    groups.at(-1)?.actions.push(index)
  })
  return groups
}

// The action that opens a reply wait owns the following groups. Other actions are siblings.
export function removeStep(sequence: Step[], index: number) {
  if (sequence[index].kind === 'trigger' || sequence[index + 1]?.kind === 'trigger') return sequence.slice(0, index)
  return sequence.filter((_, i) => i !== index)
}

// Keep the wait immediately after the action that prompted it.
export function actionPosition(sequence: Step[], source: number) {
  const wait = sequence.findIndex((step, index) => index > source && step.kind === 'trigger')
  if (wait < 0) return sequence.length
  return wait - 1
}
