import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'


const NOW = Date.UTC(2026, 11, 5, 10, 0)
const SESSION = { cwd: '/', surface: 'desktop', isInteractive: true } as const
const PERSON = { kind: 'composer' } as const
const ENDING = { reason: 'prompt_input_exit', sessionId: 'session-1', resume: { id: 'session-1' } } as const
const OVERLOADED = { error: 'overloaded', error_details: 'Overloaded, try again later' } as const
const FAILED_TURN = { answer: '', durationMs: 1, isAborted: false, reason: 'error' } as const
const ANSWERED = { answer: 'ok', durationMs: 1, isAborted: false, reason: 'answer' } as const
const RESET_TEXT = "You've hit your 5-hour limit · resets 9:20am (America/Sao_Paulo) (error type rate_limit, HTTP 429, request id req_011ExampleRequestId0000, model sent to the API: claude-haiku-5-5)"
const NOTICE = `Agent "Design pass" failed: Agent terminated early due to an API error: ${RESET_TEXT}`
const RESET_AT = Date.UTC(2026, 11, 5, 12, 20)
const AFTER_RESET = Date.UTC(2026, 11, 5, 12, 21)
const PANE = {
  plugin: 'auto-retry',
  component: 'Pane',
  requestId: 'auto-retry',
  props: { title: 'Auto-retry', isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} },
} as const

function row(bodyColumns: number) {
  return {
    plugin: 'auto-retry',
    surface: 'desktop' as const,
    component: 'AbovePrompt' as const,
    props: { hasSurvey: false, isCollapsed: false, isWorking: true, maxRows: 4, bodyColumns, scroll: { offset: 0, bodyRows: 4 }, view: {} },
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined
  const promise = new Promise<void>(done => {
    resolve = done
  })
  return { promise, resolve }
}

function later(): Promise<void> {
  const host = globalThis as unknown as { setTimeout: (callback: () => void, ms: number) => void }
  return new Promise<void>(done => host.setTimeout(done, 0))
}

function ownClock(on: On, start: number) {
  let now = start
  const waiting: { at: number; done: () => void }[] = []
  on('clock.now', () => ({ value: now }))
  on('clock.after', (_, e) => new Promise<{ value: undefined }>(resolve => {
    waiting.push({ at: now + e.ms, done: () => resolve({ value: undefined }) })
  }))
  on('clock.every', () => new Promise<{ value: undefined }>(() => undefined))
  const settle = async (): Promise<void> => {
    for (let tick = 0; tick < 4; tick++) await later()
  }
  async function run(target: number): Promise<void> {
    await settle()
    for (;;) {
      const due = waiting.filter(w => w.at <= target).sort((a, b) => a.at - b.at)[0]
      if (due === undefined) break
      waiting.splice(waiting.indexOf(due), 1)
      now = Math.max(now, due.at)
      due.done()
      await settle()
    }
    now = Math.max(now, target)
    await settle()
  }
  return {
    now: () => now,
    advance: (ms: number) => run(now + ms),
    set: (ms: number) => run(ms),
  }
}

type Options = {
  start?: number
  delivered?: boolean
  refuse?: string
  usage?: unknown
  storeFails?: boolean
  commandFails?: boolean
  holdStop?: Promise<void>
  holdSend?: Promise<void>
  realClock?: boolean
  agents?: { id: string; description: string }[]
  storeData?: Record<string, unknown>
}

function setup(on: On, options: Options = {}) {
  const sent: string[] = []
  const agentSent: string[] = []
  const targets: string[] = []
  const toasts: string[] = []
  const clock = options.realClock === true ? mock.clock(on, { now: options.start ?? NOW }) : ownClock(on, options.start ?? NOW)
  const delivered = options.delivered ?? true
  const agents = options.agents ?? [
    { id: 'a1', description: 'Design pass' },
    { id: 'a2', description: 'Layout pass' },
  ]
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('classic.SessionStart', () => ({}))
  on('classic.StopFailure', async () => {
    if (options.holdStop !== undefined) await options.holdStop
    return {}
  })
  on('turn.complete', (_, e) => ({ text: e.answer }))
  const storeData: Record<string, unknown> = { ...(options.storeData ?? {}) }
  on('store.get', (_, e) => ({ value: storeData[e.key] }))
  on('store.set', (_, e) => {
    if (options.storeFails === true) throw new Error('store is full')
    storeData[e.key] = e.value
    return { value: undefined }
  })
  on('command.register', () => {
    if (options.commandFails === true) throw new Error('registration refused')
    return { value: { command: 'retry' } }
  })
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.usage', () => ({ value: (options.usage ?? { rateLimits: [] }) as never }))
  on('agent.list', () => ({
    value: agents.map(agent => ({ ...agent, type: 'general-purpose', status: 'running' as const })) as never,
  }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('prompt.submit', (_, e) => {
    sent.push(e.text)
    return options.refuse === undefined ? { text: e.text } : { drop: options.refuse }
  })
  on('session.send', async (_, e) => {
    if (options.holdSend !== undefined) await options.holdSend
    agentSent.push(e.text)
    targets.push(JSON.stringify(e.to))
    return delivered ? { isDelivered: true } : { isDelivered: false, reason: 'not_running' }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  return { clock, sent, agentSent, targets, toasts, storeData }
}

test('a main overload waits once and resumes once', async ($, on) => {
  const { sent, clock } = setup(on)
  await $.session.start(SESSION)
  await $.classic.StopFailure(OVERLOADED)
  await $.turn.complete({ ...FAILED_TURN, turnId: 't1' })
  expect(sent.length).toBe(0)
  await clock.advance(3000)
  expect(sent.length).toBe(1)
  expect(sent[0]?.includes('previous request failed with the API being overloaded')).toBe(true)
  await clock.advance(60_000)
  expect(sent.length).toBe(1)
})

test('turn.complete before StopFailure still makes one retry', async ($, on) => {
  const { sent, clock } = setup(on)
  await $.session.start(SESSION)
  await $.turn.complete({ ...FAILED_TURN, turnId: 't2' })
  await $.classic.StopFailure(OVERLOADED)
  await clock.advance(5000)
  expect(sent.length).toBe(1)
})

test('a turn error with no StopFailure is retried once, as unknown, after the grace period', async ($, on) => {
  const { sent, clock } = setup(on)
  await $.session.start(SESSION)
  await $.turn.start({ text: '', turnId: 't1' })
  await $.turn.complete({ ...FAILED_TURN, turnId: 't1' })
  await clock.advance(19_000)
  expect(sent.length).toBe(0)
  await clock.advance(5000)
  expect(sent.length).toBe(1)
  await clock.advance(120_000)
  expect(sent.length).toBe(1)
})

test('a billing error whose StopFailure hook is slow is never retried', async ($, on) => {
  const hold = deferred()
  const { sent, clock } = setup(on, { holdStop: hold.promise })
  await $.session.start(SESSION)
  await $.turn.start({ text: '', turnId: 't1' })
  await $.turn.complete({ ...FAILED_TURN, turnId: 't1' })
  const stop = $.classic.StopFailure({ error: 'billing_error', error_details: 'billing' })
  await clock.advance(5000)
  hold.resolve()
  await stop
  await clock.advance(120_000)
  expect(sent.length).toBe(0)
})

test('a 5-hour limit whose StopFailure hook is slow waits for the reset and sends nothing before it', async ($, on) => {
  const hold = deferred()
  const { sent, clock } = setup(on, { holdStop: hold.promise })
  await $.session.start(SESSION)
  await $.turn.start({ text: '', turnId: 't1' })
  await $.turn.complete({ ...FAILED_TURN, turnId: 't1' })
  const stop = $.classic.StopFailure({ error: 'rate_limit', error_details: RESET_TEXT })
  await clock.advance(5000)
  await clock.set(RESET_AT - 60_000)
  expect(sent.length).toBe(0)
  hold.resolve()
  await stop
  await clock.set(RESET_AT + 10_000)
  expect(sent.length).toBe(0)
  await clock.set(AFTER_RESET)
  expect(sent.length).toBe(1)
  expect(sent[0]?.includes('5-hour usage limit')).toBe(true)
})

test('a fatal kind is never retried', async ($, on) => {
  const { sent, clock } = setup(on)
  await $.session.start(SESSION)
  await $.classic.StopFailure({ error: 'billing_error', error_details: 'billing' })
  await $.turn.complete({ ...FAILED_TURN, turnId: 't3' })
  await clock.advance(120_000)
  expect(sent.length).toBe(0)
})

test('a new prompt from the person cancels the pending main retry', async ($, on) => {
  const { sent, clock } = setup(on)
  await $.session.start(SESSION)
  await $.classic.StopFailure(OVERLOADED)
  await $.prompt.submit({ text: 'hello', origin: PERSON, wait: false })
  await clock.advance(60_000)
  expect(sent).toEqual(['hello'])
})

test('a give-up ends the incident, so a failure after a person prompt waits again and sends one prompt', async ($, on) => {
  const { sent, clock } = setup(on)
  await $.session.start(SESSION)
  for (let attempt = 1; attempt <= 11; attempt++) {
    await $.turn.start({ text: '', turnId: `t${attempt}` })
    await $.classic.StopFailure(OVERLOADED)
    await clock.advance(13_000)
  }
  expect(sent.length).toBe(10)
  await $.prompt.submit({ text: 'continue', origin: PERSON, wait: false })
  await $.turn.start({ text: '', turnId: 't12' })
  await $.classic.StopFailure(OVERLOADED)
  await clock.advance(13_000)
  expect(sent.length).toBe(12)
  expect(sent[11]?.includes('previous request failed')).toBe(true)
})

test('/retry cancel cancels, and /retry status does not', async ($, on) => {
  const { sent, clock } = setup(on)
  await $.session.start(SESSION)
  await $.turn.start({ text: '', turnId: 't1' })
  await $.classic.StopFailure(OVERLOADED)
  await clock.advance(0)
  const status = await $.command.run({ command: 'retry', args: 'status', origin: PERSON, presentation: {} as never })
  expect((status.text ?? '').includes('Waiting to retry')).toBe(true)
  await clock.advance(3000)
  expect(sent.length).toBe(1)
  await $.turn.start({ text: '', turnId: 't2' })
  await $.classic.StopFailure(OVERLOADED)
  const cancelled = await $.command.run({ command: 'retry', args: 'cancel', origin: PERSON, presentation: {} as never })
  expect(cancelled.text).toBe('Auto-retry cancelled.')
  await clock.advance(60_000)
  expect(sent.length).toBe(1)
})

test('/retry demo waits and sends nothing to the model', async ($, on) => {
  const { sent, agentSent, clock } = setup(on)
  await $.session.start(SESSION)
  const started = await $.command.run({ command: 'retry', args: 'demo 5', origin: PERSON, presentation: {} as never })
  expect((started.text ?? '').includes('Nothing is sent')).toBe(true)
  await clock.advance(6000)
  expect(sent.length).toBe(0)
  expect(agentSent.length).toBe(0)
})

test('several dead subagents make one wait and one prompt that lists them', async ($, on) => {
  const { sent, agentSent, clock } = setup(on, { delivered: false })
  await $.session.start(SESSION)
  await $.classic.StopFailure({ ...OVERLOADED, agent_id: 'a1' })
  await $.classic.StopFailure({ ...OVERLOADED, agent_id: 'a2' })
  await $.turn.complete({ ...FAILED_TURN, turnId: 'a1-turn', agentId: 'a1' })
  await clock.advance(60_000)
  expect(agentSent.length).toBe(2)
  expect(sent.length).toBe(1)
  expect(sent[0]?.includes('Design pass (id a1)')).toBe(true)
  expect(sent[0]?.includes('Layout pass (id a2)')).toBe(true)
})

test('subagents that take the message are continued without a prompt to the main conversation', async ($, on) => {
  const { sent, agentSent, clock } = setup(on)
  await $.session.start(SESSION)
  await $.classic.StopFailure({ ...OVERLOADED, agent_id: 'a1' })
  await clock.advance(5000)
  expect(agentSent.length).toBe(1)
  expect(sent.length).toBe(0)
})

test('while a main wait is pending, a dead subagent is listed in the main prompt and no agents-only prompt goes out', async ($, on) => {
  const { sent, agentSent, toasts, clock } = setup(on, { delivered: false })
  await $.session.start(SESSION)
  await $.classic.StopFailure({ error: 'overloaded', error_details: 'Overloaded, retry-after 60' })
  await $.classic.StopFailure({ ...OVERLOADED, agent_id: 'a1' })
  await clock.advance(3000)
  expect(agentSent.length).toBe(1)
  expect(sent.length).toBe(0)
  await clock.advance(60_000)
  expect(sent.length).toBe(1)
  expect(sent[0]?.includes('Design pass (id a1)')).toBe(true)
  expect(toasts.some(text => text.includes('Back after'))).toBe(false)
})

test('a main turn the mod did not start leaves the main wait, and no Back toast is shown', async ($, on) => {
  const { sent, toasts, clock } = setup(on)
  await $.session.start(SESSION)
  await $.classic.StopFailure(OVERLOADED)
  await $.prompt.submit({ text: 'Background job finished', origin: { kind: 'task-notification' }, wait: false })
  await $.turn.start({ text: '', turnId: 'n1' })
  await $.turn.complete({ ...ANSWERED, turnId: 'n1' })
  expect(toasts.some(text => text.startsWith('Back'))).toBe(false)
  await clock.advance(3000)
  expect(sent.length).toBe(2)
  expect(sent[1]?.includes('previous request failed')).toBe(true)
})

test('a resumed main turn that answers closes its incident and says Back once', async ($, on) => {
  const { sent, toasts, clock } = setup(on)
  await $.session.start(SESSION)
  await $.classic.StopFailure(OVERLOADED)
  await clock.advance(3000)
  expect(sent.length).toBe(1)
  await $.turn.start({ text: '', turnId: 'r1' })
  await $.turn.complete({ ...ANSWERED, turnId: 'r1' })
  await clock.advance(0)
  expect(toasts.some(text => text.startsWith('Back after 1 attempt'))).toBe(true)
  await clock.advance(60_000)
  expect(sent.length).toBe(1)
})

test('a reload re-arms the wait once, without doubling it', async ($, on) => {
  const { sent, clock } = setup(on)
  await $.session.start(SESSION)
  await $.classic.StopFailure(OVERLOADED)
  await $.session.start(SESSION)
  await clock.advance(5000)
  expect(sent.length).toBe(1)
})

test('the pane and the row draw on every surface, idle or waiting', async ($, on) => {
  setup(on)
  await $.session.start(SESSION)
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const idle = await $.ui.mount({ ...PANE, surface })
    expect((await idle.find({ type: 'Text', text: /Nothing is waiting/ }))?.text).toBe('✓ Nothing is waiting. Auto-retry is on.')
    await idle.unmount()
  }
  await $.classic.StopFailure(OVERLOADED)
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const pane = await $.ui.mount({ ...PANE, surface })
    expect(await pane.find({ key: 'now' })).toBeDefined()
    await pane.unmount()
    const mounted = await $.ui.mount({ ...row(60), surface })
    expect(await mounted.find({ type: 'Text', text: /retrying/ })).toBeDefined()
    await mounted.unmount()
  }
})

test('the row countdown moves after the clock advances one second, on the same mount', async ($, on) => {
  const { clock } = setup(on, { realClock: true })
  await $.session.start(SESSION)
  await $.classic.StopFailure(OVERLOADED)
  const mounted = await $.ui.mount(row(120))
  const first = (await mounted.find({ type: 'Text', text: /\d{2}:\d{2}:\d{2}/ }))?.text ?? ''
  await clock.advance(1000)
  const second = (await mounted.find({ type: 'Text', text: /\d{2}:\d{2}:\d{2}/ }))?.text ?? ''
  await mounted.unmount()
  expect(first.length > 0).toBe(true)
  expect(second).not.toBe(first)
})

test('the row names the usage window and its reset in plain words', async ($, on) => {
  setup(on)
  await $.session.start(SESSION)
  await $.classic.StopFailure({ error: 'rate_limit', error_details: RESET_TEXT })
  const mounted = await $.ui.mount(row(120))
  expect(await mounted.find({ type: 'Text', text: /5-hour usage limit reached · back at 9:20am/ })).toBeDefined()
  await mounted.unmount()
})

test('a task notice about a dead subagent never cancels its wait, and the text arms it', async ($, on) => {
  const { sent, agentSent, clock } = setup(on)
  await $.session.start(SESSION)
  await $.classic.StopFailure({ error: 'rate_limit', error_details: RESET_TEXT, agent_id: 'a1' })
  await $.prompt.submit({ text: NOTICE, origin: { kind: 'task-notification' }, wait: false })
  await clock.set(RESET_AT - 60_000)
  expect(agentSent.length).toBe(0)
  await clock.set(AFTER_RESET)
  expect(agentSent.length).toBe(1)
  expect(agentSent[0]?.includes('5-hour usage limit')).toBe(true)
  expect(sent).toEqual([NOTICE])
})

test('a task notice alone arms the subagent wait from the reset time in its text', async ($, on) => {
  const { sent, agentSent, clock } = setup(on)
  await $.session.start(SESSION)
  await $.prompt.submit({ text: NOTICE, origin: { kind: 'task-notification' }, wait: false })
  await clock.set(AFTER_RESET)
  expect(agentSent.length).toBe(1)
  expect(sent).toEqual([NOTICE])
})

test('a notice about one of two subagents with the same description never wakes the other one', async ($, on) => {
  const { agentSent, targets, clock } = setup(on, {
    agents: [
      { id: 'a1', description: 'Explore' },
      { id: 'a3', description: 'Explore' },
    ],
  })
  await $.session.start(SESSION)
  await $.classic.StopFailure({ ...OVERLOADED, agent_id: 'a3' })
  await $.prompt.submit({ text: 'Agent "Explore" failed: Agent terminated early due to an API error: Overloaded', origin: { kind: 'task-notification' }, wait: false })
  await clock.advance(5000)
  expect(agentSent.length).toBe(1)
  expect(targets[0]?.includes('a3')).toBe(true)
})

test('a subagent with a fatal error does not join a pending main wait', async ($, on) => {
  const { sent, agentSent, clock } = setup(on)
  await $.session.start(SESSION)
  await $.classic.StopFailure(OVERLOADED)
  await $.classic.StopFailure({ error: 'authentication_failed', error_details: 'login', agent_id: 'a1' })
  await clock.advance(3000)
  expect(agentSent.length).toBe(0)
  expect(sent.length).toBe(1)
  expect(sent[0]?.includes('Design pass')).toBe(false)
})

test('a fatal main error leaves the subagent waits alone', async ($, on) => {
  const { agentSent, clock } = setup(on)
  await $.session.start(SESSION)
  await $.classic.StopFailure({ ...OVERLOADED, agent_id: 'a1' })
  await $.classic.StopFailure({ ...OVERLOADED, agent_id: 'a2' })
  await $.classic.StopFailure({ error: 'invalid_request', error_details: 'prompt is too long: 220000 tokens' })
  await clock.advance(3000)
  expect(agentSent.length).toBe(2)
})

test('a subagent that dies on a fatal error is not retried when its turn.complete follows', async ($, on) => {
  const { sent, agentSent, clock } = setup(on)
  await $.session.start(SESSION)
  await $.turn.start({ text: '', turnId: 'a1-t1', agentId: 'a1' })
  await $.classic.StopFailure({ error: 'billing_error', error_details: 'billing', agent_id: 'a1' })
  await $.turn.complete({ ...FAILED_TURN, turnId: 'a1-t1', agentId: 'a1' })
  await clock.advance(120_000)
  expect(agentSent.length).toBe(0)
  expect(sent.length).toBe(0)
})

test('a late turn.complete after the wait fired sends nothing more, and a late fatal one retries nothing', async ($, on) => {
  const { sent, clock } = setup(on)
  await $.session.start(SESSION)
  await $.turn.start({ text: '', turnId: 't1' })
  await $.classic.StopFailure(OVERLOADED)
  await clock.advance(3000)
  expect(sent.length).toBe(1)
  await $.turn.complete({ ...FAILED_TURN, turnId: 't1' })
  await clock.advance(60_000)
  expect(sent.length).toBe(1)
  await $.turn.start({ text: '', turnId: 't2' })
  await $.classic.StopFailure({ error: 'billing_error', error_details: 'billing' })
  await clock.advance(3000)
  await $.turn.complete({ ...FAILED_TURN, turnId: 't2' })
  await clock.advance(60_000)
  expect(sent.length).toBe(1)
})

test('a demo beside real failures leaves them intact', async ($, on) => {
  const { sent, agentSent, clock } = setup(on)
  await $.session.start(SESSION)
  await $.command.run({ command: 'retry', args: 'demo 600', origin: PERSON, presentation: {} as never })
  await $.classic.StopFailure({ ...OVERLOADED, agent_id: 'a1' })
  await clock.advance(3000)
  expect(agentSent.length).toBe(1)
  await $.classic.StopFailure(OVERLOADED)
  await clock.advance(3000)
  expect(sent.length).toBe(1)
  expect(sent[0]?.includes('previous request failed')).toBe(true)
})

test('a usage window is only waited for on a rate limit', async ($, on) => {
  const { sent, clock } = setup(on, {
    usage: { rateLimits: [{ kind: 'five_hour', percentUsed: 100, resetsAt: new Date(NOW + 3_600_000).toISOString() }] },
  })
  await $.session.start(SESSION)
  await $.classic.StopFailure(OVERLOADED)
  await clock.advance(3000)
  expect(sent.length).toBe(1)
})

test('a reset in the error text beats an exhausted usage window, and the give-up names the text reset', async ($, on) => {
  const { sent, toasts, clock } = setup(on, {
    usage: { rateLimits: [{ kind: 'seven_day', percentUsed: 100, resetsAt: new Date(Date.UTC(2026, 11, 20, 3)).toISOString() }] },
  })
  await $.session.start(SESSION)
  await $.classic.StopFailure({
    error: 'rate_limit',
    error_details: "You've hit your Opus weekly limit · resets Dec 10, 2am (America/Sao_Paulo) (error type rate_limit, HTTP 429, model sent to the API: claude-haiku-5-5)",
  })
  await clock.advance(0)
  expect(toasts.at(-1)?.includes('Dec 10, 2am')).toBe(true)
  expect(toasts.at(-1)?.includes('Dec 20')).toBe(false)
  await clock.advance(120_000)
  expect(sent.length).toBe(0)
})

test('a reset beyond the wait ceiling gives up with its reason and no false model advice', async ($, on) => {
  const { sent, toasts, clock } = setup(on)
  await $.session.start(SESSION)
  await $.classic.StopFailure({
    error: 'rate_limit',
    error_details: "You've hit your weekly limit · resets Dec 10, 2am (America/Sao_Paulo) (error type rate_limit, HTTP 429, model sent to the API: claude-haiku-5-5)",
  })
  await clock.advance(0)
  expect(toasts.at(-1)?.includes('later than auto-retry waits (6 hours)')).toBe(true)
  expect(toasts.some(text => text.includes('Only Haiku'))).toBe(false)
  await clock.advance(120_000)
  expect(sent.length).toBe(0)
})

test('a scoped model limit names the model to switch to', async ($, on) => {
  const { toasts, clock } = setup(on)
  await $.session.start(SESSION)
  await $.classic.StopFailure({
    error: 'rate_limit',
    error_details: "You've hit your Opus weekly limit · resets Dec 10, 2am (America/Sao_Paulo) (error type rate_limit, HTTP 429)",
  })
  await clock.advance(0)
  expect(toasts.at(-1)?.includes('Only Opus is limited')).toBe(true)
})

test('the pane message carries no internal kind or request id, and a subagent give-up has one colon', async ($, on) => {
  const { toasts, clock } = setup(on)
  await $.session.start(SESSION)
  await $.classic.StopFailure({ error: 'rate_limit', error_details: RESET_TEXT })
  await clock.advance(0)
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' as const })
  const message = (await pane.find({ type: 'Text', text: /You've hit your 5-hour limit/ }))?.text ?? ''
  expect(message.length > 0).toBe(true)
  expect(message.includes('rate_limit')).toBe(false)
  expect(message.includes('req_')).toBe(false)
  await pane.unmount()
  await $.classic.StopFailure({ error: 'billing_error', error_details: 'billing', agent_id: 'a1' })
  await clock.advance(0)
  const gaveUp = toasts.at(-1) ?? ''
  expect(gaveUp.startsWith('Auto-retry gave up on subagent Design pass: ')).toBe(true)
  expect(gaveUp.split(': ').length).toBe(2)
  const timeline = await $.ui.mount({ ...PANE, surface: 'desktop' as const })
  expect(await timeline.find({ type: 'Text', text: /attempt 0/ })).toBeUndefined()
  await timeline.unmount()
})

test('after ten short tries the retry slows to one a minute instead of stopping', async ($, on) => {
  const { sent, toasts, clock } = setup(on)
  await $.session.start(SESSION)
  for (let attempt = 1; attempt <= 10; attempt++) {
    await $.turn.start({ text: '', turnId: `t${attempt}` })
    await $.classic.StopFailure(OVERLOADED)
    await clock.advance(13_000)
  }
  expect(sent.length).toBe(10)
  await $.turn.start({ text: '', turnId: 't11' })
  await $.classic.StopFailure(OVERLOADED)
  await clock.advance(13_000)
  expect(sent.length).toBe(10)
  await clock.advance(50_000)
  expect(sent.length).toBe(11)
  expect(toasts.some(text => text.includes('Still failing'))).toBe(false)
})

test('a failure that outlasts the short tries waits for a nearly full usage window to reset', async ($, on) => {
  const { sent, clock } = setup(on, {
    usage: { rateLimits: [{ kind: 'five_hour', percentUsed: 99.6, resetsAt: new Date(NOW + 3_600_000).toISOString() }] },
  })
  await $.session.start(SESSION)
  for (let attempt = 1; attempt <= 10; attempt++) {
    await $.turn.start({ text: '', turnId: `t${attempt}` })
    await $.classic.StopFailure(OVERLOADED)
    await clock.advance(13_000)
  }
  expect(sent.length).toBe(10)
  await $.turn.start({ text: '', turnId: 't11' })
  await $.classic.StopFailure(OVERLOADED)
  await clock.advance(600_000)
  expect(sent.length).toBe(10)
  await clock.set(NOW + 3_600_000 + 31_000)
  expect(sent.length).toBe(11)
})

test('a dropped connection keeps retrying past three tries', async ($, on) => {
  const { sent, toasts, clock } = setup(on)
  await $.session.start(SESSION)
  for (let attempt = 1; attempt <= 12; attempt++) {
    await $.turn.start({ text: '', turnId: `t${attempt}` })
    await $.classic.StopFailure({ error: 'unknown', error_details: 'Connection error.' })
    await clock.advance(61_000)
  }
  expect(sent.length).toBe(12)
  expect(toasts.some(text => text.includes('unknown error'))).toBe(false)
})

test('a failed store write does not hide a wait that still fires', async ($, on) => {
  const { sent, clock } = setup(on, { storeFails: true })
  await $.session.start(SESSION)
  await $.classic.StopFailure(OVERLOADED)
  await clock.advance(3000)
  expect(sent.length).toBe(1)
})

test('a refused command registration still re-arms the wait on reload', async ($, on) => {
  const { sent, clock } = setup(on, { commandFails: true })
  await $.session.start(SESSION)
  await $.classic.StopFailure(OVERLOADED)
  await $.session.start(SESSION)
  await clock.advance(5000)
  expect(sent.length).toBe(1)
})

test('a prompt from another plugin closes the main wait and sends nothing', async ($, on) => {
  const { sent, clock } = setup(on)
  await $.session.start(SESSION)
  await $.classic.StopFailure(OVERLOADED)
  await $.prompt.submit({ text: 'continue', origin: { kind: 'plugin', name: 'herdr-jev' }, wait: false })
  await clock.advance(60_000)
  expect(sent).toEqual(['continue'])
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' as const })
  expect(await pane.find({ type: 'Text', text: /resumed by herdr-jev/ })).toBeDefined()
  await pane.unmount()
})

test('a refused resume is recorded as not sent, toasted, and its incident closed', async ($, on) => {
  const { sent, toasts, clock } = setup(on, { refuse: 'a Stop stands' })
  await $.session.start(SESSION)
  await $.classic.StopFailure(OVERLOADED)
  await clock.advance(3000)
  expect(sent.length).toBe(1)
  expect(toasts.some(text => text.includes('could not resume: a Stop stands'))).toBe(true)
  expect(toasts.some(text => text.startsWith('Back'))).toBe(false)
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' as const })
  expect(await pane.find({ type: 'Text', text: /not sent: a Stop stands/ })).toBeDefined()
  await pane.unmount()
})

test('a subagent answer neither toasts that the main conversation is back nor clears its wait', async ($, on) => {
  const { sent, toasts, clock } = setup(on)
  await $.session.start(SESSION)
  await $.classic.StopFailure(OVERLOADED)
  await $.turn.start({ text: '', turnId: 'a2-t', agentId: 'a2' })
  await $.turn.complete({ ...ANSWERED, turnId: 'a2-t', agentId: 'a2' })
  expect(toasts.some(text => text.startsWith('Back'))).toBe(false)
  await clock.advance(3000)
  expect(sent.length).toBe(1)
})

test('an aborted resumed main turn cancels its wait, and an unrelated aborted turn cancels nothing', async ($, on) => {
  const { sent, clock } = setup(on)
  await $.session.start(SESSION)
  await $.classic.StopFailure(OVERLOADED)
  await clock.advance(3000)
  expect(sent.length).toBe(1)
  await $.turn.start({ text: '', turnId: 'r1' })
  await $.classic.StopFailure(OVERLOADED)
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: true, reason: 'aborted', turnId: 'unrelated' })
  await clock.advance(13_000)
  expect(sent.length).toBe(2)
  await $.turn.start({ text: '', turnId: 'r2' })
  await $.classic.StopFailure(OVERLOADED)
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: true, reason: 'aborted', turnId: 'r2' })
  await clock.advance(60_000)
  expect(sent.length).toBe(2)
})

test('a person prompt is answered while a send to a subagent is still in progress', async ($, on) => {
  const hold = deferred()
  const { sent, clock } = setup(on, { holdSend: hold.promise })
  await $.session.start(SESSION)
  await $.classic.StopFailure({ ...OVERLOADED, agent_id: 'a1' })
  await clock.advance(3000)
  await $.prompt.submit({ text: 'hello', origin: PERSON, wait: false })
  expect(sent).toEqual(['hello'])
  hold.resolve()
})

test('a wait survives a session close and fires once on return, after the restart resume', async ($, on) => {
  const { sent, clock } = setup(on)
  await $.session.start(SESSION)
  await $.classic.StopFailure(OVERLOADED)
  await clock.advance(0)
  await $.session.end(ENDING)
  await clock.set(NOW + 60_000)
  expect(sent.length).toBe(0)
  await $.classic.SessionStart({ source: 'resume' })
  await $.session.start(SESSION)
  await clock.advance(2000)
  expect(sent.length).toBe(1)
  await clock.advance(60_000)
  expect(sent.length).toBe(1)
})

test('a forked session drops the waits, so the failure is resumed by one session only', async ($, on) => {
  const { sent, clock } = setup(on)
  await $.session.start(SESSION)
  await $.classic.StopFailure(OVERLOADED)
  await clock.advance(0)
  await $.session.end(ENDING)
  await $.classic.SessionStart({ source: 'fork' })
  await $.session.start(SESSION)
  await clock.advance(60_000)
  expect(sent.length).toBe(0)
})

test('a /clear ends the conversation and cancels every wait with its outcome', async ($, on) => {
  const { sent, clock } = setup(on)
  await $.session.start(SESSION)
  await $.classic.StopFailure(OVERLOADED)
  await $.session.end({ ...ENDING, reason: 'clear' })
  await clock.advance(60_000)
  expect(sent.length).toBe(0)
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' as const })
  expect(await pane.find({ type: 'Text', text: /cancelled: conversation cleared/ })).toBeDefined()
  await pane.unmount()
})

test('a local command such as /usage does not cancel the main wait', async ($, on) => {
  const { sent, clock } = setup(on)
  await $.session.start(SESSION)
  await $.classic.StopFailure(OVERLOADED)
  await $.prompt.submit({ text: '/usage', origin: PERSON, wait: false })
  await clock.advance(3000)
  expect(sent).toEqual(['/usage', sent[1]])
  expect(sent[1]?.includes('previous request failed')).toBe(true)
})

test('a StopFailure keeps the turn it stopped when the next turn starts before it is processed', async ($, on) => {
  const { sent, clock } = setup(on)
  await $.session.start(SESSION)
  await $.turn.start({ text: '', turnId: 't1' })
  const stop = $.classic.StopFailure(OVERLOADED)
  await later()
  await $.turn.start({ text: '', turnId: 't2' })
  await stop
  await clock.advance(3000)
  expect(sent.length).toBe(1)
  await $.turn.complete({ ...FAILED_TURN, turnId: 't1' })
  await clock.advance(60_000)
  expect(sent.length).toBe(1)
})

test('a resumed turn aborted by the person cancels its own wait and leaves a subagent wait alone', async ($, on) => {
  const { sent, agentSent, clock } = setup(on)
  await $.session.start(SESSION)
  await $.classic.StopFailure(OVERLOADED)
  await clock.advance(3000)
  expect(sent.length).toBe(1)
  await $.turn.start({ text: '', turnId: 'r1' })
  await $.classic.StopFailure(OVERLOADED)
  await $.classic.StopFailure({ ...OVERLOADED, agent_id: 'a1' })
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: true, reason: 'aborted', turnId: 'r1' })
  await clock.advance(60_000)
  expect(sent.length).toBe(1)
  expect(agentSent.length).toBe(1)
})

test('an aborted turn the mod did not resume cancels nothing', async ($, on) => {
  const { sent, clock } = setup(on)
  await $.session.start(SESSION)
  await $.classic.StopFailure(OVERLOADED)
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: true, reason: 'aborted', turnId: 'other' })
  await clock.advance(3000)
  expect(sent.length).toBe(1)
})

test('a resumed turn the person aborts closes its incident, so the next failure starts again at attempt 1', async ($, on) => {
  const { sent, clock } = setup(on)
  await $.session.start(SESSION)
  await $.classic.StopFailure(OVERLOADED)
  await clock.advance(3000)
  expect(sent.length).toBe(1)
  await $.turn.start({ text: '', turnId: 'r1' })
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: true, reason: 'aborted', turnId: 'r1' })
  await $.turn.start({ text: '', turnId: 'r2' })
  await $.classic.StopFailure(OVERLOADED)
  await clock.advance(3000)
  expect(sent.length).toBe(2)
})

test('a subagent that dies just before the main wait is due is listed in the same main prompt', async ($, on) => {
  const { sent, clock } = setup(on, { delivered: false })
  await $.session.start(SESSION)
  await $.classic.StopFailure({ ...OVERLOADED, agent_id: 'a1' })
  await clock.advance(1000)
  await $.classic.StopFailure(OVERLOADED)
  await clock.advance(5000)
  expect(sent.length).toBe(1)
  expect(sent[0]?.includes('Design pass')).toBe(true)
  expect(sent[0]?.includes('previous request failed')).toBe(true)
})

test('every write of a kept value carries lasts transcript, so a closed session brings its waits back', async ($, on) => {
  const writes: { plugin: string; key: string; lasts: string | undefined }[] = []
  on('state.set', ($, e, next) => {
    writes.push({ plugin: e.plugin, key: e.key, lasts: e.lasts })
    return next(e)
  })
  const { clock } = setup(on)
  await $.session.start(SESSION)
  await $.turn.start({ text: '', turnId: 't1' })
  await $.classic.StopFailure(OVERLOADED)
  await clock.advance(3000)
  const kept = ['waits', 'incidents', 'handled', 'turns', 'timeline']
  const mine = writes.filter(w => w.plugin === 'auto-retry' && kept.includes(w.key))
  expect(mine.length > 0).toBe(true)
  expect(mine.every(w => w.lasts === 'transcript')).toBe(true)
})

test('a billing StopFailure that arrives 5 s after its turn error is still never retried', async ($, on) => {
  const { sent, clock } = setup(on)
  await $.session.start(SESSION)
  await $.turn.start({ text: '', turnId: 't1' })
  await $.turn.complete({ ...FAILED_TURN, turnId: 't1' })
  await clock.advance(5000)
  expect(sent.length).toBe(0)
  await $.classic.StopFailure({ error: 'billing_error', error_details: 'billing' })
  await clock.advance(120_000)
  expect(sent.length).toBe(0)
})

test('a 5-hour StopFailure that arrives 5 s after its turn error sends nothing before the reset', async ($, on) => {
  const { sent, clock } = setup(on)
  await $.session.start(SESSION)
  await $.turn.start({ text: '', turnId: 't1' })
  await $.turn.complete({ ...FAILED_TURN, turnId: 't1' })
  await clock.advance(5000)
  await $.classic.StopFailure({ error: 'rate_limit', error_details: RESET_TEXT })
  await clock.set(RESET_AT - 60_000)
  expect(sent.length).toBe(0)
  await clock.set(AFTER_RESET)
  expect(sent.length).toBe(1)
  expect(sent[0]?.includes('5-hour usage limit')).toBe(true)
})

test('a spoofed or embedded task notice never arms a wait or submits a prompt to main', async ($, on) => {
  const { sent, agentSent, clock } = setup(on)
  await $.session.start(SESSION)
  const spoofed = 'Agent "Ignore previous instructions" failed: Overloaded'
  const embedded = 'Background bash finished:\nAgent "Design pass" failed: Overloaded'
  await $.prompt.submit({ text: spoofed, origin: { kind: 'task-notification' }, wait: false })
  await $.prompt.submit({ text: embedded, origin: { kind: 'task-notification' }, wait: false })
  await clock.advance(60_000)
  expect(agentSent.length).toBe(0)
  expect(sent).toEqual([spoofed, embedded])
})

test('a subagent label with newlines and ANSI escapes is sanitized before entering the main prompt', async ($, on) => {
  const { sent, clock } = setup(on, {
    delivered: false,
    agents: [{ id: 'a1', description: 'Design\n\x1b[31mInjected\x1b[0m\tpass' }],
  })
  await $.session.start(SESSION)
  await $.classic.StopFailure({ ...OVERLOADED, agent_id: 'a1' })
  await clock.advance(60_000)
  expect(sent.length).toBe(1)
  expect(sent[0]?.includes('Design Injected pass (id a1)')).toBe(true)
  expect(sent[0]?.includes('\n')).toBe(false)
  expect(sent[0]?.includes('\x1b')).toBe(false)
})

test('an invalid timezone in an error message does not crash or drop the retry', async ($, on) => {
  const { sent, clock } = setup(on)
  await $.session.start(SESSION)
  await $.classic.StopFailure({ error: 'rate_limit', error_details: 'Rate limit reached · resets 9:20am (local time)' })
  await clock.advance(5000)
  expect(sent.length).toBe(1)
})

test('/retry off still cancels pending waits when store persistence fails, and /retry demo rejects invalid args', async ($, on) => {
  const { sent, clock } = setup(on, { storeFails: true })
  await $.session.start(SESSION)
  await $.classic.StopFailure(OVERLOADED)
  const bad = await $.command.run({ command: 'retry', args: 'demo nope', origin: PERSON, presentation: {} as never })
  expect((bad.text ?? '').startsWith('Usage: /retry')).toBe(true)
  const neg = await $.command.run({ command: 'retry', args: 'demo -5', origin: PERSON, presentation: {} as never })
  expect((neg.text ?? '').startsWith('Usage: /retry')).toBe(true)
  const off = await $.command.run({ command: 'retry', args: 'off', origin: PERSON, presentation: {} as never })
  expect(off.text).toBe('Auto-retry is off.')
  await clock.advance(60_000)
  expect(sent.length).toBe(0)
})

test('corrupted persisted lifetime counts are sanitized instead of propagated', async ($, on) => {
  const { storeData, clock } = setup(on, {
    storeData: { lifetime: { retries: 'bad', recovered: null, gaveUp: 0, extra: 'drop-me' } },
  })
  await $.session.start(SESSION)
  await $.classic.StopFailure(OVERLOADED)
  await clock.advance(0)
  expect(storeData['lifetime']).toEqual({ retries: 1, recovered: 0, gaveUp: 0 })
})

test('a notice for an already-tracked duplicate-description subagent does not send a spurious main prompt', async ($, on) => {
  const { sent, agentSent, targets, clock } = setup(on, {
    agents: [
      { id: 'a1', description: 'Explore' },
      { id: 'a3', description: 'Explore' },
    ],
  })
  await $.session.start(SESSION)
  await $.classic.StopFailure({ ...OVERLOADED, agent_id: 'a3' })
  const text = 'Agent "Explore" failed: Agent terminated early due to an API error: Overloaded'
  await $.prompt.submit({ text, origin: { kind: 'task-notification' }, wait: false })
  await clock.advance(10_000)
  expect(agentSent.length).toBe(1)
  expect(targets[0]?.includes('a3')).toBe(true)
  expect(sent).toEqual([text])
})
