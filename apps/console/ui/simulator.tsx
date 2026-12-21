import { type Automation, handlePattern, type Sample, type Tenant } from '@bloatato/contracts'
import { hasEmail } from '@bloatato/domain/execution'
import { simulate } from '@bloatato/domain/simulation'
import { Fragment, useEffect, useRef, useState } from 'react'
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
  let response = ''
  if (replyIndex !== undefined) response = replies[replyIndex] ?? ''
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
  let dmTitle = 'Send a DM'
  if (config.steps[step - 1]?.type === 'dm.send') dmTitle = 'Reply to the DM'
  const title = {
    'comment.received': 'Leave a comment',
    'dm.received': dmTitle,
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
        {step === 0 && (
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
              {comment && 'Instagram comment'}
              {!comment && 'Instagram DM'}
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
        )}
        {action?.type === 'comment.send' && <p>@{tenant.handle} replied to your comment.</p>}
        {replyIndex !== undefined && (
          <>
            <p>
              @{tenant.handle} is waiting for {prompt.waiting}.
            </p>
            {replyKeyword && (
              <small>
                Include “{replyKeyword}” in the {prompt.noun}.
              </small>
            )}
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
        )}
        {step > 0 && !post && replyIndex === undefined && <p>@{tenant.handle} sent you a private message.</p>}
        <ConflictNotice items={items} tenant={tenant} id={item.id} trigger={trigger} input={input} />
        {error && (
          <div role="alert" className="error">
            {error}
          </div>
        )}
        <footer>
          <button type="button" className="button" disabled={busy || step === 0} onClick={() => go(step - 1)}>
            <Icon name="back" size={16} />
            Back
          </button>
          {!last && (
            <button type="submit" className="button primary">
              Next
              <Icon name="right" size={16} />
            </button>
          )}
          {last && (
            <button type="button" className="button primary" disabled={busy} onClick={() => approve(item, [sample])}>
              Approve
            </button>
          )}
        </footer>
      </form>
      <div className="preview">
        <div className="phone" aria-live="polite">
          <header>
            <Avatar tenant={tenant} />
            <b>{tenant.handle}</b>
            <Icon name="instagram" size={22} />
          </header>
          {post && (
            <>
              <WorkflowPreview index={config.cover} sequence={config.steps} />
              <div className="post-body" ref={feed}>
                <div className="actions">
                  <Icon name="heart" size={22} />
                  <Icon name="comment" size={22} />
                  <Icon name="send" size={22} />
                  <Icon name="bookmark" size={22} />
                </div>
                {comment && (
                  <p>
                    <b>{tenant.handle}</b> Comment “{keyword}” for more details!
                  </p>
                )}
                {history.map(({ type, action, replyIndex }, i) => {
                  if (type === 'comment.received') {
                    let text = input
                    if (replyIndex !== undefined) text = replies[replyIndex]
                    return (
                      text && (
                        <p className="comment" key={`comment-${replyIndex ?? 'initial'}`} aria-current={currentStep(i)}>
                          <b>{user || 'follower'}</b> {text}
                        </p>
                      )
                    )
                  }
                  return (
                    action?.type === 'comment.send' && (
                      // biome-ignore lint/suspicious/noArrayIndexKey: The saved workflow fixes the position of each simulation step.
                      <p className="replied" key={i} aria-current={currentStep(i)}>
                        <b>{tenant.handle}</b> {action.text}
                      </p>
                    )
                  )
                })}
              </div>
            </>
          )}
          {!post && (
            <div className="chat" ref={feed}>
              <small>Today · Direct messages</small>
              {!comment && (
                <div className="bubble sent" aria-current={currentStep(0)}>
                  {input}
                </div>
              )}
              {history.map(({ type, action, replyIndex }, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: The saved workflow fixes the position of each simulation step.
                <Fragment key={i}>
                  {action?.type === 'dm.send' && (
                    <div className="bubble" aria-current={currentStep(i)}>
                      {action.text.split(/(https?:\/\/[^\s]+)/gi).map((part, i) => {
                        // biome-ignore lint/suspicious/noArrayIndexKey: A single message may repeat the same link.
                        if (i % 2) return <span key={i}>{part}</span>
                        return part
                      })}
                    </div>
                  )}
                  {type === 'dm.received' && replyIndex !== undefined && replies[replyIndex] && (
                    <div className="bubble sent" aria-current={currentStep(i)}>
                      {replies[replyIndex]}
                    </div>
                  )}
                </Fragment>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
