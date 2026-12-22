import {
  type Action,
  type Automation,
  handlePattern,
  type Sample,
  type SandboxMessage,
  type Step,
  type Tenant,
  type TestConversation,
  type Trigger,
  workflowColors,
} from '@blotato/contracts'
import { simulate } from '@blotato/domain/simulation'
import { type Ref, useEffect, useId, useRef, useState } from 'react'
import { Icon, WorkflowPreview } from './art'
import { CurrentTest, requirements } from './conversations'
import { Avatar, ConflictNotice, FieldError } from './forms'
import { track } from './usage'

type Run = {
  index: number
  inputs: string[]
  messages: (Action | { type: Trigger['type']; text: string })[]
  unread: boolean
}

export const emptyRun: Run = { index: 0, inputs: [], messages: [], unread: false }

export const exampleUser = 'leo'

function guestUsername() {
  return `guest_${crypto.randomUUID().slice(0, 8)}`
}

function onPost({ type }: { type: Trigger['type'] | Action['type'] }) {
  return type === 'comment.received' || type === 'comment.send'
}

function exampleIndex(item: Automation, run: Run, text: string) {
  const [input, ...replies] = [...run.inputs, text.trim()]
  const result = simulate(item, item.draft_config.steps, input, replies)
  if (result.stage === 'unmatched') return 0
  return result.stepIndex ?? item.draft_config.steps.length
}

export function sendMessage(item: Automation, run: Run, text: string, index = exampleIndex(item, run, text)): Run {
  const { steps } = item.draft_config
  const pending = steps[run.index]
  if (pending?.kind !== 'trigger' || !text.trim()) return run
  const messages = [...run.messages, { type: pending.type, text }]
  if (index === run.index) return { ...run, messages }
  const inputs = [...run.inputs, text.trim()]
  const responses = steps.slice(run.index + 1, index).filter((step) => step.kind === 'action')
  const unread = run.unread || responses.some((action) => onPost(action) !== onPost(pending))
  return { index, inputs, messages: [...messages, ...responses], unread }
}

function instruction(trigger: Trigger, post: boolean) {
  if (post !== onPost(trigger)) {
    if (post) return 'Open your DMs to continue.'
    return 'Open the post to leave a comment.'
  }
  const needs = requirements(trigger)
  if (post) return `Leave a comment with ${needs}.`
  if (needs) return `Send a DM with ${needs}.`
  return 'Send any DM to continue.'
}

function previewHint(test: TestConversation | undefined, next: Step | undefined, post: boolean, approved: boolean) {
  if (test?.status === 'expired')
    return (
      <>
        <strong>Conversation expired</strong>Start over to try again.
      </>
    )
  if (!next)
    return (
      <>
        <strong>
          <Icon name="check" size={16} /> Conversation completed
        </strong>
        {approved && 'Start over to try another test.'}
        {!approved && 'Happy with the replies? Approve this version. You can enable it separately.'}
      </>
    )
  if (next.kind !== 'trigger') return null
  let feedback = ''
  if (test?.conversation_id && test.events.findLast((event) => event.rule)?.step === 0)
    feedback = 'Conversation started.'
  if (post === onPost(next) && test?.events.at(-1)?.status === 'unmatched') feedback = 'That didn’t match.'
  return (
    <>
      <strong>{feedback}</strong>
      {instruction(next, post)}
    </>
  )
}

function threadNames(unread: boolean) {
  if (unread) return { dm: 'New direct message', post: 'New public reply' }
  return { dm: 'Direct messages', post: 'Post' }
}

function thread(post: boolean, unread: boolean) {
  const names = threadNames(unread)
  if (post)
    return {
      field: 'Instagram comment',
      placeholder: 'Add a comment…',
      submit: 'Post',
      submitting: 'Posting…',
      other: names.dm,
    }
  return {
    field: 'Instagram DM',
    placeholder: 'Message…',
    submit: 'Send',
    submitting: 'Sending…',
    other: names.post,
  }
}

async function submit(message: SandboxMessage): Promise<{ index: number | null; test: TestConversation }> {
  const response = await fetch('/api/sandbox', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(message),
  })
  if (!response.ok)
    throw new Error((await response.json().catch(() => null))?.error ?? 'Couldn’t finish this test. Try sending again.')
  return response.json()
}

function exampleTest(
  item: Automation,
  request: SandboxMessage,
  index: number,
  previous?: TestConversation,
): TestConversation {
  const { steps, name } = item.draft_config
  const events = [...(previous?.events ?? [])]
  const at = new Date().toISOString()
  const matched = index > request.step_index
  function status() {
    if (index === steps.length) return 'completed'
    if (index) return 'waiting'
    return 'new'
  }
  const rule = steps[request.step_index]
  if (rule.kind !== 'trigger') throw new Error('Start a new test.')
  function outcome() {
    if (matched) return 'matched'
    return 'unmatched'
  }
  events.push({ at, step: request.step_index, type: request.type, status: outcome(), rule })
  for (let step = request.step_index + 1; step < index; step++) {
    const action = steps[step]
    if (action.kind === 'action') events.push({ at, step, type: action.type, status: 'accepted', reply: action.text })
  }
  function nextTrigger() {
    const step = steps[index]
    if (step?.kind === 'trigger') return step
    return null
  }
  let conversation_id = previous?.conversation_id ?? null
  if (matched && !conversation_id) conversation_id = crypto.randomUUID()
  return {
    automation_id: request.automation_id,
    session_id: request.session_id,
    conversation_id,
    name,
    revision: item.revision,
    username: request.username,
    status: status(),
    events,
    next: nextTrigger(),
  }
}

export function Conversation({
  example,
  tenant,
  items,
  item,
  approve,
  busy,
}: {
  example?: (test: TestConversation) => void
  tenant: Tenant
  items: Automation[]
  item: Automation
  busy: boolean
  approve: (item: Automation, runs: Sample[]) => void
}) {
  const { steps, cover } = item.draft_config
  const [trigger] = steps
  if (trigger.kind !== 'trigger') throw new Error('Missing starting interaction.')
  const startsOnPost = onPost(trigger)
  const [post, setPost] = useState(startsOnPost)
  const [user, setUser] = useState<string>(() => {
    if (example) return exampleUser
    return guestUsername()
  })
  const [editing, setEditing] = useState(false)
  const [run, setRun] = useState(emptyRun)
  const [draft, setDraft] = useState('')
  const [test, setTest] = useState<TestConversation>()
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState<SandboxMessage>()
  const feed = useRef<HTMLDivElement>(null)
  const hintId = useId()
  const [input, ...replies] = run.inputs
  const next = steps[run.index]
  const expired = test?.status === 'expired'
  const approved = !!item.approved_at
  const pending = !expired && next?.kind === 'trigger' && post === onPost(next)
  const waiting = !expired && !!next && !pending
  const restartHere = expired || (!next && approved)
  const showHint = !sending && !busy && !editing && !error
  const { background, color } = workflowColors[cover]
  const labels = thread(post, run.unread)
  const comments = run.messages.filter(onPost)
  const dms = run.messages.filter((message) => !onPost(message))
  const disabled = busy || editing
  function canSwitch() {
    if (sending) return false
    if (waiting) return true
    if (post) return dms.length > 0
    return comments.length > 0
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: Follow new messages and the selected thread.
  useEffect(() => {
    const container = feed.current
    if (container) container.scrollTop = container.scrollHeight
  }, [run.messages, post])

  async function send() {
    if (!pending || !draft.trim()) return
    if (sending || disabled) return
    setSending(true)
    setError('')
    const message = retry ?? {
      tenant_id: item.tenant_id,
      automation_id: item.id,
      revision: item.revision,
      session_id: test?.session_id ?? crypto.randomUUID(),
      event_id: crypto.randomUUID(),
      username: user,
      step_index: run.index,
      type: next.type,
      text: draft,
    }
    try {
      if (example) {
        const next = sendMessage(item, run, draft)
        const current = exampleTest(item, message, next.index, test)
        setRun(next)
        setTest(current)
        example(current)
      }
      if (!example) {
        setRetry(message)
        const result = await submit(message)
        setRun(sendMessage(item, run, message.text, result.index ?? run.index))
        if (!test) track('sandbox.started')
        setTest(result.test)
        setRetry(undefined)
      }
      setDraft('')
    } catch (e) {
      if (e instanceof TypeError) return setError('Couldn’t connect. Send again to retry, or start a new test.')
      if (e instanceof Error) setError(e.message)
    } finally {
      setSending(false)
    }
  }

  function restart(username: string) {
    setUser(username)
    setRetry(undefined)
    setTest(undefined)
    setError('')
    setPost(startsOnPost)
    setRun(emptyRun)
    setDraft('')
    setEditing(false)
  }

  const restartButton = (
    <button type="button" className="test" disabled={busy || sending} onClick={() => restart(guestUsername())}>
      <Icon name="reset" size={15} />
      Start over
    </button>
  )
  const threadLink = (
    <ThreadLink
      canSwitch={canSwitch()}
      post={post}
      unread={run.unread}
      label={labels.other}
      open={() => {
        setPost(!post)
        setRun({ ...run, unread: false })
      }}
    />
  )
  return (
    <div className="preview conversation">
      <div className="phone">
        <header>
          <Avatar tenant={tenant} />
          <b>@{tenant.handle}</b>
          {!restartHere && restartButton}
          <Icon name="instagram" size={22} />
        </header>
        <PostThread
          post={post}
          tenant={tenant}
          user={user}
          cover={cover}
          steps={steps}
          comments={comments}
          feed={feed}
        />
        <DirectMessages post={post} tenant={tenant} dms={dms} feed={feed} />
        <div className="phone-controls">
          {!waiting && threadLink}
          <div className="preview-action">
            <div id={hintId} role="status" className="preview-hint" style={{ background, color }}>
              {showHint && previewHint(test, next, post, approved)}
            </div>
            {waiting && threadLink}
            <MessageComposer
              pending={pending}
              hintId={hintId}
              labels={labels}
              draft={draft}
              setDraft={setDraft}
              disabled={disabled}
              sending={sending}
              locked={!!retry || sending}
              send={send}
            />
            {restartHere && restartButton}
            <Approval
              visible={!next && !approved}
              disabled={disabled}
              approve={() => approve(item, [{ input, replies }])}
            />
          </div>
          <FieldError invalid={!!error} role="alert">
            {error}
          </FieldError>
          <ConflictNotice items={items} tenant={tenant} id={item.id} trigger={trigger} input={input ?? draft} />
        </div>
        <footer>
          <TestUser editing={editing} user={user} busy={busy || sending} edit={() => setEditing(true)} />
          <EditTestUser editing={editing} user={user} cancel={() => setEditing(false)} save={restart} />
        </footer>
        <CurrentTest test={test} />
      </div>
    </div>
  )
}

function PostCaption({ tenant, postTrigger }: { tenant: Tenant; postTrigger?: Step }) {
  if (postTrigger?.kind !== 'trigger') return null

  return (
    <p>
      <b>@{tenant.handle}</b> Comment “{postTrigger.keyword}” for more details!
    </p>
  )
}

function PostThread({
  post,
  tenant,
  user,
  cover,
  steps,
  comments,
  feed,
}: {
  post: boolean
  tenant: Tenant
  user: string
  cover: number
  steps: Step[]
  comments: Run['messages']
  feed: Ref<HTMLDivElement>
}) {
  if (!post) return null

  const postTrigger = steps.find((step) => step.type === 'comment.received')
  function commentDetails(type: Trigger['type'] | Action['type']) {
    if (type === 'comment.received') return { className: 'comment', author: user || tenant.handle }
    return { className: 'replied', author: tenant.handle }
  }

  return (
    <>
      <WorkflowPreview index={cover} sequence={steps} />
      <div className="post-body" ref={feed} role="log" aria-label="Post comments">
        <div className="actions">
          <Icon name="heart" size={22} />
          <Icon name="comment" size={22} />
          <Icon name="send" size={22} />
          <Icon name="bookmark" size={22} />
        </div>
        <PostCaption tenant={tenant} postTrigger={postTrigger} />
        {comments.map(({ type, text }, i) => {
          const { className, author } = commentDetails(type)
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: Messages are append-only until restart.
            <p className={className} key={i}>
              <b>@{author}</b> {text}
            </p>
          )
        })}
      </div>
    </>
  )
}

function ChatProfile({ count, tenant }: { count: number; tenant: Tenant }) {
  if (count > 0) return null

  return (
    <div className="chat-profile">
      <Avatar tenant={tenant} />
      <b>{tenant.name}</b>
      <small>@{tenant.handle}</small>
    </div>
  )
}

function DirectMessages({
  post,
  tenant,
  dms,
  feed,
}: {
  post: boolean
  tenant: Tenant
  dms: Run['messages']
  feed: Ref<HTMLDivElement>
}) {
  if (post) return null

  return (
    <div className="chat" ref={feed} role="log" aria-label="Direct messages">
      <small>Today · Direct messages</small>
      <ChatProfile count={dms.length} tenant={tenant} />
      {dms.map(({ type, text }, i) => {
        if (type === 'dm.received')
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: Messages are append-only until restart.
            <div className="bubble sent" key={i}>
              {text}
            </div>
          )
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: Messages are append-only until restart.
          <div className="bubble" key={i}>
            {text.split(/(https?:\/\/[^\s]+)/gi).map((part, i) => {
              // biome-ignore lint/suspicious/noArrayIndexKey: A single message may repeat the same link.
              if (i % 2) return <span key={i}>{part}</span>
              return part
            })}
          </div>
        )
      })}
    </div>
  )
}

function ThreadLink({
  canSwitch,
  post,
  unread,
  label,
  open,
}: {
  canSwitch: boolean
  post: boolean
  unread: boolean
  label: string
  open: () => void
}) {
  if (!canSwitch) return null

  function icon() {
    if (post) return 'send'
    return 'comment'
  }
  return (
    <button type="button" className="thread-link" data-unread={unread || undefined} onClick={open}>
      <Icon name={icon()} />
      <b aria-live="polite">{label}</b>
      <span>
        Open <Icon name="right" size={15} />
      </span>
    </button>
  )
}

function MessageComposer({
  pending,
  locked,
  sending,
  hintId,
  labels,
  draft,
  setDraft,
  disabled,
  send,
}: {
  pending: boolean
  locked: boolean
  sending: boolean
  hintId: string
  labels: ReturnType<typeof thread>
  draft: string
  setDraft: (draft: string) => void
  disabled: boolean
  send: () => void
}) {
  const composer = useRef<HTMLInputElement>(null)
  if (!pending) return null
  const submitDisabled = disabled || sending || !draft.trim()

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        send()
        composer.current?.focus()
      }}
    >
      <div className="composer">
        <input
          ref={composer}
          readOnly={locked}
          required
          maxLength={500}
          autoComplete="off"
          value={draft}
          aria-label={labels.field}
          aria-describedby={hintId}
          placeholder={labels.placeholder}
          onChange={(e) => setDraft(e.target.value)}
        />
        <button type="submit" aria-busy={sending} disabled={submitDisabled}>
          {sending && labels.submitting}
          {!sending && labels.submit}
        </button>
      </div>
    </form>
  )
}

function Approval({ visible, disabled, approve }: { visible: boolean; disabled: boolean; approve: () => void }) {
  if (!visible) return null
  return (
    <button type="button" className="button primary" disabled={disabled} onClick={approve}>
      Approve this version
    </button>
  )
}

function TestUser({ editing, user, busy, edit }: { editing: boolean; user: string; busy: boolean; edit: () => void }) {
  if (editing) return null

  return (
    <>
      <span>
        You’re playing as <b>@{user}</b>
      </span>
      <button className="text-link" type="button" disabled={busy} onClick={edit}>
        Change
      </button>
    </>
  )
}

function EditTestUser({
  editing,
  user,
  cancel,
  save,
}: {
  editing: boolean
  user: string
  cancel: () => void
  save: (name: string) => void
}) {
  if (!editing) return null

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        save(String(new FormData(e.currentTarget).get('user')).replace(/^@/, ''))
      }}
    >
      <input
        name="user"
        aria-label="Test username"
        placeholder={`@${exampleUser}`}
        defaultValue={user}
        required
        maxLength={31}
        pattern={`@?(?=.{1,30}$)${handlePattern}`}
        title="Use up to 30 letters, numbers, underscores and single dots between words."
      />
      <button type="submit">Start as this user</button>
      <button type="button" aria-label="Cancel" onClick={cancel}>
        <Icon name="close" />
      </button>
    </form>
  )
}
