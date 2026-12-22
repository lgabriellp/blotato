import { type Step, type Trigger, workflowColors } from '@bloatato/contracts'
import { interactionGroups } from '@bloatato/domain/interactions'

export const paths = {
  plus: 'M12 5v14M5 12h14',
  edit: 'M14 6l4 4M4 20l4.3-1 12-12a2.8 2.8 0 0 0-4-4l-12 12Z',
  play: 'M6 4.8q0-1.7 1.6-.9l12 7.2q1.4.9 0 1.8l-12 7.2q-1.6.8-1.6-.9Z',
  flow: 'M4 3h6v6H4zM14 15h6v6h-6zM7 9v5a4 4 0 0 0 4 4h3M14 5h6M17 2v6',
  profiles:
    'M14 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0M2 21v-2a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v2M17 3a4 4 0 0 1 0 8M19 14a5 5 0 0 1 3 5v2',
  copy: 'M10 8h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2ZM16 5V4a1 1 0 0 0-1-1H5a2 2 0 0 0-2 2v10a1 1 0 0 0 1 1h1',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0M15 15l6 6',
  back: 'M21 12H3m7-7-7 7 7 7',
  right: 'M3 12h18m-7-7 7 7-7 7',
  down: 'M6 9l6 6 6-6',
  switch: 'M7 9l5-5 5 5M7 15l5 5 5-5',
  check: 'M4 12l5 5L20 6',
  close: 'M6 6l12 12M18 6 6 18',
  archive: 'M3 4h18v5H3zM5 9v11h14V9M10 13h4',
  trash: 'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7',
  reset: 'M3 4v6h6M3 10a9 9 0 1 1 1.5 7',
  instagram: 'M8 2h8q6 0 6 6v8q0 6-6 6H8q-6 0-6-6V8q0-6 6-6M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0M17.5 6.5h.1',
  comment: 'M21 11.6a9 9 0 0 1-13 8L3 21l1.4-5A9 9 0 1 1 21 11.6Z',
  inbox: 'M12 3v10m-4-4 4 4 4-4M7 5H5l-3 10v4a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-4L19 5h-2M2 15h6l2 3h4l2-3h6',
  reply: 'M10 5L3 12l7 7v-4c5 0 8 1 11 5 0-8-4-11-11-11Z',
  email: 'M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4.5 8.4',
  send: 'M21 3 3 10l8 3 3 8 7-18ZM11 13 21 3',
  heart: 'M12 21 3 12Q-1 5 6 3q4-1 6 3 2-4 6-3 7 2 3 9Z',
  bookmark: 'M5 3h14v18l-7-5-7 5Z',
  link: 'M10 14l4-4m-5 1 5-6a4.2 4.2 0 0 1 6 6l-3 3m-2-1-5 6a4.2 4.2 0 0 1-6-6l3-3',
  box: 'M3 7l9-5 9 5v10l-9 5-9-5ZM3 7l9 5 9-5M12 12v10M8 5l9 5',
  flask: 'M9 3h6M10 3v6l-7 11q0 1 2 1h14q2 0 2-1L14 9V3M7 14h10',
  grid: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  list: 'M4 6h.5M9 6h11M4 12h.5M9 12h11M4 18h.5M9 18h11',
}
export function Icon({
  visible = true,
  name,
  size = 18,
}: {
  visible?: boolean
  name: keyof typeof paths
  size?: number
}) {
  if (!visible) return null

  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  )
}

export function Logo() {
  return (
    <span className="brand">
      <svg aria-hidden="true" width="38" height="40" viewBox="0 0 46 46">
        <g stroke="#20221e" strokeWidth="2.4" strokeLinejoin="round" strokeLinecap="round">
          <path fill="#a9dd6c" d="M24 13Q13 14 14 3q11 0 10 10M24 13Q26 1 38 4q-3 10-14 9Z" />
          <path fill="#ffca62" d="M25 10C12 8 15 17 7 22-4 33 6 44 21 43c11 0 23-3 21-15Q39 11 25 10Z" />
          <path d="M16 25v3m13-4v3m-10 4q4 5 8-1" fill="none" />
        </g>
        <path d="M10 31h3m17-1h3" stroke="#ec8348" strokeWidth="3" strokeLinecap="round" />
      </svg>
      bloatato
    </span>
  )
}

export const steps = {
  'comment.received': ['Comment received', 'comment'],
  'dm.received': ['DM received', 'inbox'],
  'comment.send': ['Send comment', 'reply'],
  'dm.send': ['Send DM', 'send'],
} as const

export function stepName(sequence: Step[], index: number) {
  const step = sequence[index]
  const label = steps[step.type][0]
  if (index === 0) return label
  if (step.kind === 'trigger') return `${label} · after ${index}`
  return `${label} · ${index + 1}`
}

export function stepSummary(step: Step) {
  if (step.kind === 'trigger') return triggerSummary(step)
  return `${steps[step.type][0]} “${step.text}”`
}

export function triggerSummary(trigger: Trigger) {
  const conditions = [trigger.keyword && `“${trigger.keyword}”`, trigger.containsEmail && 'an email address'].filter(
    Boolean,
  )
  if (!conditions.length) {
    if (trigger.type === 'dm.received') return 'Any incoming DM'
    return 'Enter a keyword'
  }
  const label = { 'comment.received': 'Comment', 'dm.received': 'DM' }[trigger.type]
  return `${label} contains ${conditions.join(' and ')}`
}

const example = [
  { kind: 'trigger', type: 'comment.received' },
  { kind: 'action', type: 'comment.send' },
  { kind: 'action', type: 'dm.send' },
  { kind: 'trigger', type: 'dm.received' },
  { kind: 'action', type: 'dm.send' },
] as const

export function WorkflowPreview({
  hideEmpty,
  index,
  sequence,
}: {
  hideEmpty?: boolean
  index: number
  sequence?: Step[]
}) {
  if (hideEmpty && !sequence?.length) return null

  const { background, color } = workflowColors[index]
  const nodes = sequence ?? [...example]
  const groups = interactionGroups(nodes)
  const width = Math.max(256, groups.length * 132)
  const height = Math.max(100, ...groups.map(({ actions }) => actions.length * 46 + 8))
  function symbol(i: number, x: number, y: number) {
    return (
      <g transform={`translate(${x} ${y})`}>
        <rect x="-18" y="-18" width="36" height="36" rx="10" fill="white" fillOpacity=".75" />
        <g transform="translate(-10 -10)">
          <Icon name={steps[nodes[i].type][1]} size={20} />
        </g>
      </g>
    )
  }
  return (
    <span
      className="workflow"
      style={{ background, color }}
      role="img"
      aria-label={nodes.map(({ type }) => steps[type][0]).join(', ') || 'Empty workflow'}
    >
      <svg aria-hidden="true" viewBox={`0 0 ${width} ${height}`}>
        {groups.map(({ source, actions }, group) => (
          <g key={source} transform={`translate(${width / 2 + (group - groups.length / 2) * 132 + 33} ${height / 2})`}>
            {symbol(source, 0, 0)}
            {actions.map((action, row) => {
              const y = (row - (actions.length - 1) / 2) * 46
              return (
                <g key={action}>
                  <path d={`M18 0H33V${y}H47m-4 -4 4 4 -4 4`} stroke="currentColor" fill="none" strokeWidth="1.7" />
                  {symbol(action, 66, y)}
                  <NextGroupArrow lastRow={row === actions.length - 1} hasNext={group < groups.length - 1} y={y} />
                </g>
              )
            })}
          </g>
        ))}
      </svg>
    </span>
  )
}

function NextGroupArrow({ lastRow, hasNext, y }: { lastRow: boolean; hasNext: boolean; y: number }) {
  if (!lastRow || !hasNext) return null
  return <path d={`M84 ${y}H99V0H113m-4 -4 4 4 -4 4`} stroke="currentColor" fill="none" strokeWidth="1.7" />
}
