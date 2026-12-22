import {
  type Action,
  type Automation,
  handlePattern,
  type Sample,
  type Tenant,
  type Trigger,
} from '@bloatato/contracts'
import { hasEmail } from '@bloatato/domain/execution'
import { simulate } from '@bloatato/domain/simulation'
import { Fragment, type Ref, useEffect, useRef, useState } from 'react'
import { Icon, triggerSummary, WorkflowPreview } from './art'
import { Avatar, ConflictNotice } from './forms'

function replyPrompt(post: boolean, containsEmail: boolean) {
  if (post)
    return {
      waiting: 'a new comment',
      field: 'Instagram comment',
      placeholder: 'Write a comment…',
      button: 'Use sample comment',
      sample: 'Yes, please!',
      noun: 'comment',
    }
  if (containsEmail)
    return {
      waiting: 'a DM containing an email address',
      field: 'DM reply',
      placeholder: 'Include an email address',
      button: 'Use sample email',
      sample: 'mia@example.com',
      noun: 'reply',
    }
  return {
    waiting: 'your DM',
    field: 'DM reply',
    placeholder: 'Write a reply…',
    button: 'Use sample reply',
    sample: 'Yes, please!',
    noun: 'reply',
  }
}

export function Conversation({
  tenant,
  items,
  item,
  approve,
  busy,
}: {
  tenant: Tenant
  items: Automation[]
  item: Automation
  busy: boolean
  approve: (item: Automation, runs: Sample[]) => void
}) {
  const { draft_config: config } = item
  const [trigger] = config.steps
  if (trigger.kind !== 'trigger') throw new Error('Missing entry trigger.')
  const { keyword = '', type: event, containsEmail: needsEmail } = trigger
  const initial = {
    input: [keyword, needsEmail && !hasEmail(keyword) && 'mia@example.com'].filter(Boolean).join(' ') || 'Hello!',
    replies: [],
  }
  const [user, setUser] = useState('mia.chen')
  const [sample, setSample] = useState<Sample>(initial)
  const [step, setStep] = useState(0)
  const [furthest, setFurthest] = useState(0)
  const [error, setError] = useState('')
  let replyCount = 0
  const screens = config.steps.map((s, i) => {
    if (s.kind === 'action') return { type: s.type, action: s }
    if (i) return { type: s.type, replyIndex: replyCount++ }
    return { type: s.type }
  })
  const { action, replyIndex } = screens[step]
  const current = config.steps[step]
  const containsEmail = current.kind === 'trigger' && current.containsEmail
  const replyKeyword = current.kind === 'trigger' && current.keyword
  const comment = event === 'comment.received'
  const { input, replies } = sample
  const last = step === screens.length - 1
  const post = current.type === 'comment.received' || current.type === 'comment.send'
  const prompt = replyPrompt(post, !!containsEmail)
  function replyText(index: number | undefined, fallback: string) {
    if (index === undefined) return fallback
    return replies[index] ?? ''
  }
  const response = replyText(replyIndex, '')
  function dmLabel(index: number) {
    if (index === 0) return 'Message'
    return 'DM reply'
  }
  function currentStep(index: number) {
    if (index === step) return 'step' as const
  }
  const feed = useRef<HTMLDivElement>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: Recenter when the active step or message height changes.
  useEffect(() => {
    const container = feed.current
    const current = container?.querySelector<HTMLElement>('[aria-current="step"]')
    if (container && current) {
      container.scrollTop = current.offsetTop - Math.max(12, (container.clientHeight - current.offsetHeight) / 2)
    }
  }, [step, response, input])
  function dmTitle() {
    if (config.steps[step - 1]?.type === 'dm.send') return 'Reply to the DM'
    return 'Send a DM'
  }
  const title = {
    'comment.received': 'Leave a comment',
    'dm.received': dmTitle(),
    'comment.send': 'See the public reply',
    'dm.send': 'See the DM',
  }[current.type]
  const history = screens.slice(0, step + 1)
  function reply(value: string) {
    if (replyIndex === undefined) return
    const next = [...replies]
    next[replyIndex] = value
    revise({ input, replies: next })
  }
  function go(index: number) {
    setError('')
    setStep(index)
  }
  function revise(sample?: Sample) {
    if (sample) setSample(sample)
    setFurthest(step)
    setError('')
  }
  function next() {
    const output = simulate(tenant, config.steps.slice(0, step + 1), input, replies)
    if (step === 0 && output.stage === 'unmatched') {
      if (needsEmail && !hasEmail(input)) return setError('No trigger. Include a valid email address.')
      if (keyword) return setError(`No trigger. Include “${keyword}” and try again.`)
      return setError('Enter a message.')
    }
    if (output.stage === 'waiting' && output.replyIndex === replyIndex) {
      if (replyKeyword && !response.toLowerCase().includes(replyKeyword.toLowerCase()))
        return setError(`Include “${replyKeyword}” in the ${prompt.noun}.`)
      if (containsEmail) return setError('Still waiting. Enter a valid email address to continue.')
      return setError('Enter a DM to continue.')
    }
    if (!last) {
      setFurthest(Math.max(furthest, step + 1))
      go(step + 1)
    }
  }
  function reset() {
    setFurthest(0)
    setUser('mia.chen')
    setStep(0)
    setSample(initial)
    setError('')
  }

  return (
    <div className="conversation">
      <form
        className="panel stack"
        onSubmit={(e) => {
          e.preventDefault()
          next()
        }}
      >
        <div className="card-heading">
          <span className="eyebrow">
            Step {step + 1} of {screens.length}
          </span>
          <button type="button" className="test" onClick={reset}>
            <Icon name="reset" size={15} />
            Start over
          </button>
        </div>
        <ol className="steps" aria-label="Simulation progress">
          {screens.map(({ type }, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: The saved workflow fixes the position of each simulation step.
            <li key={i}>
              <button type="button" aria-current={currentStep(i)} disabled={busy || i > furthest} onClick={() => go(i)}>
                {
                  {
                    'comment.received': 'Comment',
                    'dm.received': dmLabel(i),
                    'comment.send': 'Reply',
                    'dm.send': 'DM',
                  }[type]
                }
              </button>
            </li>
          ))}
        </ol>
        <h2>{title}</h2>
        <EntryFields step={step} user={user} setUser={setUser} sample={sample} trigger={trigger} revise={revise} />
        <ActionNotice action={action} handle={tenant.handle} />
        <ReplyFields
          replyIndex={replyIndex}
          tenant={tenant}
          prompt={prompt}
          replyKeyword={replyKeyword}
          response={response}
          reply={reply}
        />
        <ConflictNotice items={items} tenant={tenant} id={item.id} trigger={trigger} input={input} />
        <SimulationError error={error} />
        <footer>
          <button type="button" className="button" disabled={busy || step === 0} onClick={() => go(step - 1)}>
            <Icon name="back" size={16} />
            Back
          </button>
          <NextButton last={last} />
          <ApproveButton last={last} busy={busy} approve={() => approve(item, [sample])} />
        </footer>
      </form>
      <div className="preview">
        <div className="phone" aria-live="polite">
          <header>
            <Avatar tenant={tenant} />
            <b>{tenant.handle}</b>
            <Icon name="instagram" size={22} />
          </header>
          <PostPreview
            post={post}
            config={config}
            feed={feed}
            comment={comment}
            tenant={tenant}
            keyword={keyword}
            history={history}
            user={user}
            input={input}
            replyText={replyText}
            currentStep={currentStep}
          />
          <ChatPreview
            post={post}
            feed={feed}
            comment={comment}
            input={input}
            replies={replies}
            history={history}
            currentStep={currentStep}
          />
        </div>
      </div>
    </div>
  )
}

const entryLabels = { 'comment.received': 'Instagram comment', 'dm.received': 'Instagram DM' }
function EntryFields({
  step,
  user,
  setUser,
  sample,
  trigger,
  revise,
}: {
  step: number
  user: string
  setUser: (user: string) => void
  sample: Sample
  trigger: Trigger
  revise: (sample?: Sample) => void
}) {
  if (step !== 0) return null
  const { input, replies } = sample
  return (
    <>
      <label>
        Follower username
        <input
          value={user}
          required
          maxLength={30}
          pattern={handlePattern}
          title="Use letters, numbers, underscores and single dots between words."
          onChange={(e) => {
            setUser(e.target.value.replace(/^@/, ''))
            revise()
          }}
        />
      </label>
      <label>
        {entryLabels[trigger.type]}
        <textarea
          required
          rows={3}
          maxLength={500}
          value={input}
          onChange={(e) => revise({ input: e.target.value, replies })}
        />
      </label>
      <small>{triggerSummary(trigger)}</small>
    </>
  )
}

function ReplyFields({
  replyIndex,
  tenant,
  prompt,
  replyKeyword,
  response,
  reply,
}: {
  replyIndex?: number
  tenant: Tenant
  prompt: ReturnType<typeof replyPrompt>
  replyKeyword?: string | false
  response: string
  reply: (text: string) => void
}) {
  if (replyIndex === undefined) return null
  return (
    <>
      <p>
        @{tenant.handle} is waiting for {prompt.waiting}.
      </p>
      <KeywordHint replyKeyword={replyKeyword} noun={prompt.noun} />
      <label>
        {prompt.field}
        <input
          required
          autoComplete="off"
          type="text"
          value={response}
          placeholder={prompt.placeholder}
          maxLength={500}
          onChange={(e) => reply(e.target.value)}
        />
      </label>
      <button
        className="text-link"
        type="button"
        onClick={() => reply([replyKeyword, prompt.sample].filter(Boolean).join(' '))}
      >
        {prompt.button}
      </button>
    </>
  )
}

function NextButton({ last }: { last: boolean }) {
  if (last) return null
  return (
    <button type="submit" className="button primary">
      Next
      <Icon name="right" size={16} />
    </button>
  )
}

function PostCaption({ comment, tenant, keyword }: { comment: boolean; tenant: Tenant; keyword: string }) {
  if (!comment) return null
  return (
    <p>
      <b>{tenant.handle}</b> Comment “{keyword}” for more details!
    </p>
  )
}

type Screen = { type: Trigger['type'] | Action['type']; action?: Action; replyIndex?: number }

function PostMessage({
  type,
  action,
  text,
  user,
  tenant,
  current,
}: Screen & { text: string; user: string; tenant: Tenant; current?: 'step' }) {
  if (type === 'comment.received') {
    if (!text) return null
    return (
      <p className="comment" aria-current={current}>
        <b>{user || 'follower'}</b> {text}
      </p>
    )
  }
  if (action?.type !== 'comment.send') return null
  return (
    <p className="replied" aria-current={current}>
      <b>{tenant.handle}</b> {action.text}
    </p>
  )
}

function DirectMessage({ action, current }: { action?: Action; current?: 'step' }) {
  if (action?.type !== 'dm.send') return null
  return (
    <div className="bubble" aria-current={current}>
      {action.text.split(/(https?:\/\/[^\s]+)/gi).map((part, i) => {
        // biome-ignore lint/suspicious/noArrayIndexKey: A single message may repeat the same link.
        if (i % 2) return <span key={i}>{part}</span>
        return part
      })}
    </div>
  )
}

function PostPreview({
  post,
  config,
  feed,
  comment,
  tenant,
  keyword,
  history,
  user,
  input,
  replyText,
  currentStep,
}: {
  post: boolean
  config: Automation['draft_config']
  feed: Ref<HTMLDivElement>
  comment: boolean
  tenant: Tenant
  keyword: string
  history: Screen[]
  user: string
  input: string
  replyText: (index: number | undefined, fallback: string) => string
  currentStep: (index: number) => 'step' | undefined
}) {
  if (!post) return null
  return (
    <>
      <WorkflowPreview index={config.cover} sequence={config.steps} />
      <div className="post-body" ref={feed}>
        <div className="actions">
          <Icon name="heart" size={22} />
          <Icon name="comment" size={22} />
          <Icon name="send" size={22} />
          <Icon name="bookmark" size={22} />
        </div>
        <PostCaption comment={comment} tenant={tenant} keyword={keyword} />
        {history.map(({ type, action, replyIndex }, i) => (
          <PostMessage
            // biome-ignore lint/suspicious/noArrayIndexKey: The workflow fixes each step's position.
            key={i}
            type={type}
            action={action}
            text={replyText(replyIndex, input)}
            user={user}
            tenant={tenant}
            current={currentStep(i)}
          />
        ))}
      </div>
    </>
  )
}

function ChatPreview({
  post,
  feed,
  comment,
  input,
  replies,
  history,
  currentStep,
}: {
  post: boolean
  feed: Ref<HTMLDivElement>
  comment: boolean
  input: string
  replies: string[]
  history: Screen[]
  currentStep: (index: number) => 'step' | undefined
}) {
  if (post) return null
  function replyText(index?: number) {
    if (index === undefined) return
    return replies[index] || undefined
  }
  return (
    <div className="chat" ref={feed}>
      <small>Today · Direct messages</small>
      <SentBubble visible={!comment} text={input} current={currentStep(0)} />
      {history.map(({ type, action, replyIndex }, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: The saved workflow fixes the position of each simulation step.
        <Fragment key={i}>
          <DirectMessage action={action} current={currentStep(i)} />
          <SentBubble visible={type === 'dm.received'} text={replyText(replyIndex)} current={currentStep(i)} />
        </Fragment>
      ))}
    </div>
  )
}

function ActionNotice({ action, handle }: { action?: Action; handle: string }) {
  if (!action) return null
  if (action.type === 'comment.send') return <p>@{handle} replied to your comment.</p>
  return <p>@{handle} sent you a private message.</p>
}

function SimulationError({ error }: { error: string }) {
  if (!error) return null
  return (
    <div role="alert" className="error">
      {error}
    </div>
  )
}

function ApproveButton({ last, busy, approve }: { last: boolean; busy: boolean; approve: () => void }) {
  if (!last) return null
  return (
    <button type="button" className="button primary" disabled={busy} onClick={approve}>
      Approve
    </button>
  )
}

function KeywordHint({ replyKeyword, noun }: { replyKeyword?: string | false; noun: string }) {
  if (!replyKeyword) return null
  return (
    <small>
      Include “{replyKeyword}” in the {noun}.
    </small>
  )
}

function SentBubble({ visible, text, current }: { visible: boolean; text?: string; current?: 'step' }) {
  if (!visible || text === undefined) return null
  return (
    <div className="bubble sent" aria-current={current}>
      {text}
    </div>
  )
}
