import type { EngineInterface, PluginOptions, Timer } from 'claude-code'
import { atom, read, update } from 'claude-code'

import type { RetryCause, RetryDemo, RetryEntry, RetryEntryState, RetryIncident, RetryWait } from '../types'
import {
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_MAX_WAIT_MINUTES,
  DUE_FLOOR_MS,
  GROUP_MS,
  PAIR_MS,
  SETTLE_GRACE_MS,
  UNKNOWN_ATTEMPTS,
  agentIdOf,
  cappedPush,
  cappedRecord,
  causeShort,
  classifyFailure,
  cleanMessage,
  exhaustedWindowReset,
  NEAR_FULL_PERCENT,
  kindFromText,
  localZone,
  loopOf,
  loopsResumedBy,
  modelScopeOf,
  parseAgentFailure,
  parseReset,
  planWait,
  reasonNoun,
  retryAfterHintMs,
  sanitizeId,
  sanitizeLabel,
  statusOf,
  summaryLine,
  windowLabel,
  windowOf,
} from './retry-core'
import type { ViewInput } from './retry-view'
import { orderWaits, statusLineOf, summaryOf } from './retry-view'

export const PLUGIN = 'auto-retry'
export const PANE = 'auto-retry'
const HANDLED_CAP = 200
const MAP_CAP = 200
const AGENT_FOLD_CAP = 100
const TIMELINE_CAP = 12
const PERSON_TURN_CAP = 20
const MAX_WAIT_MINUTES_CAP = 14 * 24 * 60
const MAX_ATTEMPTS_CAP = 100
const MAX_TIMER_MS = 2_147_000_000
const RECENT_TTL_MS = PAIR_MS * 10
const PREFS_KEY = 'prefs'
const LIFETIME_KEY = 'lifetime'
const MAIN = 'main'

const waits = atom({ plugin: 'auto-retry', key: 'waits' } as const, {} as Record<string, RetryWait>, { shape: 'retry-waits-4' })
const incidents = atom({ plugin: 'auto-retry', key: 'incidents' } as const, {} as Record<string, RetryIncident>, { shape: 'retry-incidents-4' })
const deferred = atom({ plugin: 'auto-retry', key: 'deferred' } as const, {} as Record<string, { loop: string; turnId: string | null; at: number }>, { shape: 'retry-deferred-4' })
const handled = atom({ plugin: 'auto-retry', key: 'handled' } as const, [] as string[], { shape: 'retry-handled-4' })
const recent = atom({ plugin: 'auto-retry', key: 'recent' } as const, {} as Record<string, number>, { shape: 'retry-recent-4' })
const turns = atom({ plugin: 'auto-retry', key: 'turns' } as const, {} as Record<string, string>, { shape: 'retry-turns-4' })
const resumed = atom({ plugin: 'auto-retry', key: 'resumed' } as const, {} as Record<string, string>, { shape: 'retry-resumed-4' })
const timeline = atom({ plugin: 'auto-retry', key: 'timeline' } as const, [] as RetryEntry[], { shape: 'retry-timeline-4' })
const demo = atom({ plugin: 'auto-retry', key: 'demo' } as const, null as RetryDemo | null, { shape: 'retry-demo-4' })
const isOn = atom({ plugin: 'auto-retry', key: 'isOn' } as const, true, { shape: 'retry-on-4' })

type Lifetime = { retries: number; recovered: number; gaveUp: number }

export type Failure = {
  loop: string
  label: string | null
  turnId: string | null
  kind: string | null
  details: string
  turnReason: string | null
  source: 'stop' | 'turn' | 'settle' | 'notice'
}

let settings: PluginOptions = {}
let chain: Promise<unknown> = Promise.resolve()
let interruptSeq = 0
let pendingPersonTurn = false
const personTurns: string[] = []
let timer: Timer | null = null
let ticker: Timer | null = null
let demoTimer: Timer | null = null
const settleTimers = new Map<string, Timer>()
const liveTurns = new Map<string, string>()

export function bindOptions(options: PluginOptions): void {
  settings = options
}

function ceilings(): { maxWaitMs: number; maxAttempts: number } {
  const o = settings
  const minutes = typeof o.maxWaitMinutes === 'number' && Number.isFinite(o.maxWaitMinutes) && o.maxWaitMinutes > 0
    ? Math.min(o.maxWaitMinutes, MAX_WAIT_MINUTES_CAP)
    : DEFAULT_MAX_WAIT_MINUTES
  const attempts = typeof o.maxAttempts === 'number' && Number.isFinite(o.maxAttempts) && o.maxAttempts >= 1
    ? Math.min(Math.floor(o.maxAttempts), MAX_ATTEMPTS_CAP)
    : DEFAULT_MAX_ATTEMPTS
  return { maxWaitMs: minutes * 60_000, maxAttempts: attempts }
}

function serial<T>(task: () => Promise<T>): Promise<T> {
  const run = chain.then(task, task)
  chain = run.catch(() => undefined)
  return run
}

function omitKeys<T>(record: Record<string, T>, keys: readonly string[]): Record<string, T> {
  const out: Record<string, T> = {}
  for (const [key, value] of Object.entries(record)) {
    if (!keys.includes(key)) out[key] = value
  }
  return out
}

function interrupted(seq: number): boolean {
  return seq !== interruptSeq
}

function isFiniteCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function isLifetime(value: unknown): value is Lifetime {
  if (typeof value !== 'object' || value === null) return false
  const rec = value as Record<string, unknown>
  return isFiniteCount(rec['retries']) && isFiniteCount(rec['recovered']) && isFiniteCount(rec['gaveUp'])
}

async function bump($: EngineInterface, field: keyof Lifetime): Promise<void> {
  try {
    const raw: unknown = await $.store.get(LIFETIME_KEY)
    const base: Lifetime = isLifetime(raw)
      ? { retries: raw.retries, recovered: raw.recovered, gaveUp: raw.gaveUp }
      : { retries: 0, recovered: 0, gaveUp: 0 }
    await $.store.set(LIFETIME_KEY, { ...base, [field]: base[field] + 1 })
  } catch {
    return
  }
}

function isPrefs(value: unknown): value is { isOn: boolean } {
  return typeof value === 'object' && value !== null && 'isOn' in value && typeof value.isOn === 'boolean'
}

async function loadPrefs($: EngineInterface): Promise<void> {
  try {
    const raw: unknown = await $.store.get(PREFS_KEY)
    await update($, isOn, () => (isPrefs(raw) ? raw.isOn : true))
  } catch {
    return
  }
}

async function usageWindows($: EngineInterface): Promise<{ kind: string; percentUsed: number; resetsAt?: string }[]> {
  try {
    const usage = await $.session.usage()
    return usage.rateLimits
  } catch {
    return []
  }
}

async function listAgents($: EngineInterface) {
  try {
    return await $.agent.list()
  } catch {
    return []
  }
}

async function labelOf($: EngineInterface, loop: string): Promise<string> {
  const id = agentIdOf(loop)
  if (id === null) return 'Main conversation'
  const hit = (await listAgents($)).find(agent => agent.id === id)
  return sanitizeLabel(hit?.description ?? id) || sanitizeId(id) || 'subagent'
}

function giveUpToast(loop: string, label: string, reason: string): string {
  return loop === MAIN ? `Auto-retry gave up: ${reason}` : `Auto-retry gave up on subagent ${label}: ${reason}`
}

function backSummary(loop: string, label: string, inc: RetryIncident): string {
  const text = summaryLine(inc.attempts, inc.waitedMs)
  return loop === MAIN ? text : `Subagent ${label}: ${text}`
}

function clearTimers(): void {
  timer?.cancel()
  timer = null
  ticker?.cancel()
  ticker = null
  demoTimer?.cancel()
  demoTimer = null
  for (const pending of settleTimers.values()) pending.cancel()
  settleTimers.clear()
}

function stopTicker(): void {
  ticker?.cancel()
  ticker = null
}

function startTicker($: EngineInterface): void {
  if (ticker !== null) return
  ticker = $.clock.every(1000, () => {
    void tick($).catch(() => undefined)
  })
}

async function allWaits($: EngineInterface): Promise<RetryWait[]> {
  return Object.values(await read($, waits)).flatMap(w => [w, ...w.agents])
}

async function viewInput($: EngineInterface): Promise<ViewInput> {
  return {
    waits: await allWaits($),
    demo: await read($, demo),
    now: await $.clock.now(),
  }
}

async function refreshStatus($: EngineInterface): Promise<void> {
  $.ui.status(statusLineOf(await viewInput($)))
}

async function tick($: EngineInterface): Promise<void> {
  const view = await viewInput($)
  if (view.waits.length === 0 && view.demo === null) {
    stopTicker()
    $.ui.status(undefined)
    return
  }
  $.ui.invalidate('ui.render')
  $.ui.status(statusLineOf(view))
}

async function arm($: EngineInterface): Promise<void> {
  timer?.cancel()
  timer = null
  const pending = Object.values(await read($, waits)).filter(w => Number.isFinite(w.dueAt))
  if (pending.length === 0) {
    if ((await read($, demo)) === null) stopTicker()
    return
  }
  const now = await $.clock.now()
  const dueAt = Math.min(...pending.map(w => w.dueAt))
  const delay = Math.min(MAX_TIMER_MS, Math.max(DUE_FLOOR_MS, dueAt - now))
  timer = $.clock.after(delay, () => {
    timer = null
    void fire($, false).catch(() => undefined)
  })
  startTicker($)
}

function armSettle($: EngineInterface, loop: string, ms: number): void {
  settleTimers.get(loop)?.cancel()
  settleTimers.set(loop, $.clock.after(ms, () => {
    settleTimers.delete(loop)
    void settle($, loop).catch(() => undefined)
  }))
}

function clearSettle(loop: string): void {
  settleTimers.get(loop)?.cancel()
  settleTimers.delete(loop)
}

async function pushEntry($: EngineInterface, entry: RetryEntry): Promise<void> {
  await update($, timeline, list => cappedPush(list, entry, TIMELINE_CAP), { lasts: 'transcript' })
}

async function setEntry($: EngineInterface, id: string, patch: { state: RetryEntryState; outcome: string; waitMs?: number }): Promise<void> {
  await update($, timeline, list => list.map(entry => (entry.id === id ? { ...entry, ...patch } : entry)), { lasts: 'transcript' })
}

function mergeAgents(existing: readonly RetryWait[], added: readonly RetryWait[]): RetryWait[] {
  const seen = new Set(existing.map(a => a.loop))
  const merged = [...existing]
  for (const agent of added) {
    if (seen.has(agent.loop)) continue
    seen.add(agent.loop)
    merged.push({ ...agent, agents: [] })
  }
  return merged.slice(-AGENT_FOLD_CAP)
}

function listLine(list: readonly RetryWait[]): string {
  return list.map(w => {
    const label = sanitizeLabel(w.label) || 'subagent'
    if (w.agentId === null) return label
    const id = sanitizeId(w.agentId)
    return id === '' ? label : `${label} (id ${id})`
  }).join('; ')
}

function resumeText(w: RetryWait): string {
  return `The previous request failed with ${reasonNoun(w.cause, w.windowName, w.untilAt)}. The wait is over, so continue exactly where you stopped, without redoing the steps already finished.`
}

function agentsOnlyText(list: readonly RetryWait[]): string {
  return `These subagents stopped on a request error that has now passed and did not take a message: ${listLine(list)}. Resume each one that has an id with SendMessage, do not start new agents, then report back.`
}

function restartedAgentsText(list: readonly RetryWait[]): string {
  return `The session restarted while these subagents were stopped on a request error: ${listLine(list)}. They did not survive the restart, so check what each one finished, start a new agent only for the work still missing, then continue where you stopped.`
}

function mainText(main: RetryWait): string {
  const parts: string[] = []
  if (!main.restart) parts.push(resumeText(main))
  const live = main.agents.filter(agent => !agent.restart)
  const folded = main.agents.filter(agent => agent.restart)
  if (live.length > 0) parts.push(agentsOnlyText(live))
  if (folded.length > 0) parts.push(restartedAgentsText(folded))
  return parts.join(' ')
}

async function submitMain($: EngineInterface, text: string): Promise<string | null> {
  try {
    const result: unknown = await $.prompt.submit({ text })
    if (typeof result === 'object' && result !== null && 'drop' in result && typeof result.drop === 'string') {
      return result.drop === '' ? 'refused' : result.drop
    }
    return null
  } catch (error) {
    return error instanceof Error && error.message !== '' ? error.message : 'the send failed'
  }
}

async function sendTo($: EngineInterface, agentId: string, text: string): Promise<boolean> {
  try {
    const result: unknown = await $.session.send({ to: { agentId }, text })
    return typeof result === 'object' && result !== null && 'isDelivered' in result && result.isDelivered === true
  } catch {
    return false
  }
}

async function markNotSent($: EngineInterface, affected: readonly RetryWait[], reason: string): Promise<void> {
  const safeReason = sanitizeLabel(reason, 200) || 'refused'
  for (const w of affected) {
    await setEntry($, w.entryId, { state: 'not_sent', outcome: `not sent: ${safeReason}` })
    await update($, incidents, cur => omitKeys(cur, [w.loop]), { lasts: 'transcript' })
  }
  $.ui.toast(`Auto-retry could not resume: ${safeReason}`, { timeoutMs: 15000 })
}

async function credit($: EngineInterface, w: RetryWait, now: number, outcome: string): Promise<void> {
  const waited = Math.max(0, now - w.armedAt)
  await update($, incidents, cur => {
    const inc = cur[w.loop]
    return inc === undefined ? cur : { ...cur, [w.loop]: { ...inc, waitedMs: inc.waitedMs + waited, resends: inc.resends + 1 } }
  }, { lasts: 'transcript' })
  await setEntry($, w.entryId, { state: 'resumed', outcome, waitMs: waited })
}

async function releaseAgents($: EngineInterface, agents: readonly RetryWait[], now: number): Promise<void> {
  if (agents.length === 0) return
  const back: Record<string, RetryWait> = {}
  for (const agent of agents) back[agent.loop] = { ...agent, agents: [], dueAt: now, restart: false }
  await update($, waits, cur => ({ ...cur, ...back }), { lasts: 'transcript' })
  for (const agent of agents) await setEntry($, agent.entryId, { state: 'waiting', outcome: 'waiting again' })
}

async function closeMain($: EngineInterface, main: RetryWait, state: RetryEntryState, outcome: string, now: number): Promise<void> {
  await update($, waits, cur => omitKeys(cur, [MAIN]), { lasts: 'transcript' })
  await setEntry($, main.entryId, { state, outcome })
  await releaseAgents($, main.agents, now)
  await update($, incidents, cur => omitKeys(cur, [MAIN]), { lasts: 'transcript' })
}

async function deliverAgent($: EngineInterface, seq: number, w: RetryWait, now: number): Promise<'sent' | 'refused' | 'skip'> {
  if (w.agentId === null) return 'refused'
  const live = (await read($, waits))[w.loop]
  if (live === undefined || live.token !== w.token) return 'skip'
  await update($, resumed, cur => cappedRecord({ ...cur, [w.loop]: 'pending' }, MAP_CAP, MAIN), { lasts: 'transcript' })
  if (interrupted(seq)) {
    await update($, resumed, cur => omitKeys(cur, [w.loop]), { lasts: 'transcript' })
    return 'skip'
  }
  const delivered = await sendTo($, w.agentId, resumeText(w))
  if (!delivered) {
    await update($, resumed, cur => omitKeys(cur, [w.loop]), { lasts: 'transcript' })
    return 'refused'
  }
  await update($, waits, cur => omitKeys(cur, [w.loop]), { lasts: 'transcript' })
  await credit($, w, now, 'continued by message')
  return 'sent'
}

async function fireMain($: EngineInterface, seq: number, main: RetryWait, now: number): Promise<void> {
  await update($, resumed, cur => cappedRecord({ ...cur, [MAIN]: 'pending' }, MAP_CAP, MAIN), { lasts: 'transcript' })
  if (interrupted(seq)) {
    await update($, resumed, cur => omitKeys(cur, [MAIN]), { lasts: 'transcript' })
    return
  }
  const refusal = await submitMain($, mainText(main))
  if (refusal !== null) {
    await update($, resumed, cur => omitKeys(cur, [MAIN]), { lasts: 'transcript' })
    await update($, waits, cur => omitKeys(cur, [MAIN]), { lasts: 'transcript' })
    await markNotSent($, [main, ...main.agents], refusal)
    return
  }
  await update($, waits, cur => omitKeys(cur, [MAIN]), { lasts: 'transcript' })
  await credit($, main, now, 'resumed')
  for (const agent of main.agents) await credit($, agent, now, 'listed in the main prompt')
}

async function runFire($: EngineInterface, seq: number, force: boolean): Promise<void> {
  timer = null
  if (!(await read($, isOn))) return
  const now = await $.clock.now()
  const limit = force ? Number.POSITIVE_INFINITY : now + GROUP_MS
  const all = await read($, waits)
  const main = all[MAIN]
  const mainDue = main !== undefined && main.dueAt <= limit
  const agentDue = Object.values(all).filter(w => w.loop !== MAIN && w.dueAt <= limit)
  if (!mainDue && agentDue.length === 0) {
    await arm($)
    await refreshStatus($)
    return
  }
  const dead: RetryWait[] = []
  for (const w of agentDue) {
    if (interrupted(seq)) return
    const outcome = await deliverAgent($, seq, w, now)
    if (outcome === 'refused') dead.push(w)
  }
  if (interrupted(seq)) return
  const held = (await read($, waits))[MAIN]
  if (held !== undefined) {
    if (dead.length > 0) {
      await update($, waits, cur => {
        const current = cur[MAIN]
        if (current === undefined) return cur
        return { ...omitKeys(cur, dead.map(w => w.loop)), [MAIN]: { ...current, agents: mergeAgents(current.agents, dead) } }
      }, { lasts: 'transcript' })
      for (const w of dead) await setEntry($, w.entryId, { state: 'waiting', outcome: 'listed in the main prompt' })
    }
    const fresh = (await read($, waits))[MAIN]
    if (fresh !== undefined && (force || fresh.dueAt <= limit)) {
      if (interrupted(seq)) return
      await fireMain($, seq, fresh, now)
    }
  } else if (dead.length > 0) {
    if (interrupted(seq)) return
    const refusal = await submitMain($, agentsOnlyText(dead))
    await update($, waits, cur => omitKeys(cur, dead.map(w => w.loop)), { lasts: 'transcript' })
    if (refusal !== null) {
      await markNotSent($, dead, refusal)
    } else {
      for (const w of dead) await credit($, w, now, 'listed in a prompt to the main conversation')
    }
  }
  await arm($)
  await refreshStatus($)
}

function fire($: EngineInterface, force: boolean): Promise<void> {
  const seq = interruptSeq
  return serial(() => runFire($, seq, force))
}

async function giveUp($: EngineInterface, loop: string, label: string, reason: string, causeText: string, attempts: number): Promise<void> {
  const now = await $.clock.now()
  const w = (await read($, waits))[loop]
  if (w !== undefined) {
    await update($, waits, cur => omitKeys(cur, [loop]), { lasts: 'transcript' })
    await setEntry($, w.entryId, { state: 'gave_up', outcome: `gave up: ${reason}` })
    await releaseAgents($, w.agents, now)
  } else {
    await pushEntry($, {
      id: `gave-${now}-${loop}`,
      at: now,
      loop,
      label,
      cause: causeText,
      attempt: attempts,
      of: 0,
      waitMs: 0,
      state: 'gave_up',
      outcome: `gave up: ${reason}`,
    })
  }
  await update($, incidents, cur => omitKeys(cur, [loop]), { lasts: 'transcript' })
  await update($, resumed, cur => omitKeys(cur, [loop]), { lasts: 'transcript' })
  await arm($)
  await refreshStatus($)
  $.ui.toast(giveUpToast(loop, label, reason), { timeoutMs: 15000 })
  await bump($, 'gaveUp')
}

async function planFor($: EngineInterface, f: Failure, cause: RetryCause, label: string): Promise<void> {
  const { maxWaitMs, maxAttempts } = ceilings()
  const now = await $.clock.now()
  const prior = (await read($, incidents))[f.loop]
  const incident: RetryIncident = prior ?? { loop: f.loop, label, startedAt: now, attempts: 0, waitedMs: 0, resends: 0 }
  const attempt = incident.attempts + 1
  const windowName = windowOf(f.details)
  const parsed = parseReset(f.details, now, localZone())
  const isLastResort = attempt > maxAttempts
  let resetAt: number | null = cause === 'rate_limit' ? (parsed?.at ?? null) : null
  if (resetAt === null && cause !== 'network' && (cause === 'rate_limit' || isLastResort)) {
    const windows = await usageWindows($)
    if (cause === 'rate_limit') resetAt = exhaustedWindowReset(windows, windowName, now) ?? exhaustedWindowReset(windows, null, now)
    if (resetAt === null && isLastResort) resetAt = exhaustedWindowReset(windows, null, now, NEAR_FULL_PERCENT)
  }
  const zone = parsed?.zone ?? localZone()
  const modelScope = modelScopeOf(f.details)
  const plan = planWait({
    now,
    cause,
    attempt,
    jitter: Math.random(),
    hintMs: retryAfterHintMs(f.details),
    resetAt,
    windowName,
    modelScope,
    maxWaitMs,
    maxAttempts,
    zone,
    startedAt: incident.startedAt,
  })
  if (plan.kind === 'stop') {
    await giveUp($, f.loop, label, plan.reason, causeShort(cause), incident.attempts)
    return
  }
  const token = `${now}-${Math.random().toString(36).slice(2, 10)}`
  const of = plan.source !== 'backoff' ? 0 : cause === 'unknown' ? UNKNOWN_ATTEMPTS : maxAttempts
  const wait: RetryWait = {
    loop: f.loop,
    agentId: agentIdOf(f.loop),
    label,
    token,
    entryId: token,
    armedAt: now,
    dueAt: plan.dueAt,
    waitMs: plan.waitMs,
    cause,
    kind: f.kind ?? cause,
    status: statusOf(f.details),
    message: cleanMessage(f.details).slice(0, 240),
    windowName,
    untilAt: plan.untilAt,
    modelScope,
    attempt,
    of,
    zone,
    restart: false,
    agents: [],
  }
  const hadWaits = Object.keys(await read($, waits)).length > 0
  await update($, waits, cur => ({ ...cur, [f.loop]: wait }), { lasts: 'transcript' })
  await arm($)
  await update($, incidents, cur => ({ ...cur, [f.loop]: { ...incident, label, attempts: attempt } }), { lasts: 'transcript' })
  await pushEntry($, {
    id: token,
    at: now,
    loop: f.loop,
    label,
    cause: plan.untilAt !== null ? windowLabel(windowName) : causeShort(cause),
    attempt,
    of,
    waitMs: plan.waitMs,
    state: 'waiting',
    outcome: 'waiting',
  })
  if (!hadWaits) void $.ui.open({ id: PANE, title: 'Auto-retry' }).catch(() => undefined)
  await refreshStatus($)
  await bump($, 'retries')
}

async function markHandled($: EngineInterface, key: string): Promise<void> {
  await update($, handled, list => cappedPush(list, key, HANDLED_CAP), { lasts: 'transcript' })
}

async function runFailure($: EngineInterface, f: Failure): Promise<void> {
  if (!(await read($, isOn))) return
  const now = await $.clock.now()
  const turnId = f.turnId ?? (await read($, turns))[f.loop] ?? null
  const key = turnId === null ? null : `${f.loop}|${turnId}`
  if (key !== null && (await read($, handled)).includes(key)) return
  const last = (await read($, recent))[f.loop]
  const paired = last !== undefined && now - last < PAIR_MS
  if (key === null && paired) return
  if (f.source === 'turn' && f.kind === null && f.turnReason === 'error') {
    if (paired) {
      if (key !== null) await markHandled($, key)
      return
    }
    const known = (await read($, deferred))[f.loop]
    if (known !== undefined && known.turnId === turnId) return
    await update($, deferred, cur => cappedRecord({ ...cur, [f.loop]: { loop: f.loop, turnId, at: now } }, MAP_CAP, MAIN), { lasts: 'transcript' })
    armSettle($, f.loop, SETTLE_GRACE_MS)
    return
  }
  if (key !== null) await markHandled($, key)
  await update($, recent, cur => {
    const pruned: Record<string, number> = {}
    for (const [k, at] of Object.entries(cur)) {
      if (now - at < RECENT_TTL_MS) pruned[k] = at
    }
    pruned[f.loop] = now
    return cappedRecord(pruned, MAP_CAP, MAIN)
  }, { lasts: 'transcript' })
  await update($, deferred, cur => omitKeys(cur, [f.loop]), { lasts: 'transcript' })
  clearSettle(f.loop)
  const label = f.label !== null ? (sanitizeLabel(f.label) || 'subagent') : (await labelOf($, f.loop))
  const verdict = classifyFailure({ kind: f.kind, details: f.details, turnReason: f.turnReason })
  if (verdict.kind === 'ignore') return
  if (verdict.kind === 'stop') {
    await giveUp($, f.loop, label, verdict.reason, 'Stopped', (await read($, incidents))[f.loop]?.attempts ?? 0)
    return
  }
  if ((await read($, waits))[f.loop] !== undefined) return
  await planFor($, f, verdict.cause, label)
}

async function runSettle($: EngineInterface, loop: string): Promise<void> {
  const d = (await read($, deferred))[loop]
  if (d === undefined) return
  await runFailure($, { loop, label: null, turnId: d.turnId, kind: null, details: '', turnReason: 'error', source: 'settle' })
}

function settle($: EngineInterface, loop: string): Promise<void> {
  return serial(() => runSettle($, loop))
}

async function dropHeldAgent($: EngineInterface, loop: string): Promise<void> {
  const main = (await read($, waits))[MAIN]
  if (main === undefined) return
  const held = main.agents.find(agent => agent.loop === loop)
  if (held === undefined) return
  await update($, waits, cur => {
    const current = cur[MAIN]
    return current === undefined ? cur : { ...cur, [MAIN]: { ...current, agents: current.agents.filter(agent => agent.loop !== loop) } }
  }, { lasts: 'transcript' })
  await setEntry($, held.entryId, { state: 'superseded', outcome: 'superseded: the subagent answered' })
}

async function runAnswer($: EngineInterface, loop: string, turnId: string): Promise<void> {
  const now = await $.clock.now()
  clearSettle(loop)
  await update($, deferred, cur => omitKeys(cur, [loop]), { lasts: 'transcript' })
  const resumedBy = (await read($, resumed))[loop] === turnId
  if (loop === MAIN) {
    const main = (await read($, waits))[MAIN]
    const fromPerson = personTurns.includes(turnId)
    if (main !== undefined && !resumedBy && !fromPerson) return
    if (main !== undefined) await closeMain($, main, 'superseded', 'superseded: the conversation answered', now)
  } else {
    const own = (await read($, waits))[loop]
    if (own !== undefined) {
      await update($, waits, cur => omitKeys(cur, [loop]), { lasts: 'transcript' })
      await setEntry($, own.entryId, { state: 'superseded', outcome: 'superseded: the subagent answered' })
    }
    await dropHeldAgent($, loop)
  }
  if (resumedBy) await update($, resumed, cur => omitKeys(cur, [loop]), { lasts: 'transcript' })
  const inc = (await read($, incidents))[loop]
  if (inc !== undefined) {
    await update($, incidents, cur => omitKeys(cur, [loop]), { lasts: 'transcript' })
    if (inc.resends > 0) {
      $.ui.toast(backSummary(loop, inc.label, inc), { timeoutMs: 8000 })
      await bump($, 'recovered')
    }
  }
  await arm($)
  await refreshStatus($)
}

async function runCancelAll($: EngineInterface, outcome: string, notify: boolean): Promise<number> {
  let count = 0
  for (const w of Object.values(await read($, waits))) {
    await setEntry($, w.entryId, { state: 'cancelled', outcome })
    count += 1
    for (const agent of w.agents) {
      await setEntry($, agent.entryId, { state: 'cancelled', outcome })
      count += 1
    }
  }
  await update($, waits, () => ({}), { lasts: 'transcript' })
  await update($, incidents, () => ({}), { lasts: 'transcript' })
  await update($, deferred, () => ({}), { lasts: 'transcript' })
  await update($, resumed, () => ({}), { lasts: 'transcript' })
  await update($, recent, () => ({}), { lasts: 'transcript' })
  for (const pending of settleTimers.values()) pending.cancel()
  settleTimers.clear()
  if ((await read($, demo)) !== null) {
    demoTimer?.cancel()
    demoTimer = null
    await update($, demo, () => null)
    count += 1
  }
  await arm($)
  await refreshStatus($)
  if (notify && count > 0) $.ui.toast('Auto-retry cancelled.', { timeoutMs: 6000 })
  return count
}

async function runPerson($: EngineInterface): Promise<void> {
  const now = await $.clock.now()
  const main = (await read($, waits))[MAIN]
  if (main !== undefined) await closeMain($, main, 'cancelled', 'a new prompt took over', now)
  await update($, incidents, cur => omitKeys(cur, [MAIN]), { lasts: 'transcript' })
  await arm($)
  await refreshStatus($)
}

async function runOtherPlugin($: EngineInterface, name: string): Promise<void> {
  const now = await $.clock.now()
  const main = (await read($, waits))[MAIN]
  if (main === undefined) return
  const safeName = sanitizeLabel(name, 80) || 'another plugin'
  await closeMain($, main, 'superseded', `resumed by ${safeName}`, now)
  await arm($)
  await refreshStatus($)
}

async function runAborted($: EngineInterface, turnId: string): Promise<void> {
  const loops = loopsResumedBy(await read($, resumed), turnId)
  if (loops.length === 0) return
  const now = await $.clock.now()
  for (const loop of loops) {
    const w = (await read($, waits))[loop]
    if (w !== undefined) {
      await update($, waits, cur => omitKeys(cur, [loop]), { lasts: 'transcript' })
      await setEntry($, w.entryId, { state: 'cancelled', outcome: 'interrupted' })
      await releaseAgents($, w.agents, now)
    }
    await update($, incidents, cur => omitKeys(cur, [loop]), { lasts: 'transcript' })
    await update($, resumed, cur => omitKeys(cur, [loop]), { lasts: 'transcript' })
  }
  await arm($)
  await refreshStatus($)
}

async function runNotice($: EngineInterface, text: string): Promise<void> {
  const parsed = parseAgentFailure(text)
  if (parsed === null) return
  const kind = kindFromText(parsed.details)
  if (classifyFailure({ kind, details: parsed.details, turnReason: null }).kind !== 'retry') return
  const candidates = (await listAgents($)).filter(agent => agent.description === parsed.label)
  if (candidates.length === 0) return
  const now = await $.clock.now()
  const turnMap = await read($, turns)
  const seen = await read($, handled)
  const currentWaits = await read($, waits)
  const currentIncidents = await read($, incidents)
  const recentMap = await read($, recent)
  const failedAgent = candidates.find(agent => {
    const candidateLoop = loopOf(agent.id)
    const last = recentMap[candidateLoop]
    return (
      currentWaits[candidateLoop] !== undefined ||
      currentIncidents[candidateLoop] !== undefined ||
      seen.includes(`${candidateLoop}|${turnMap[candidateLoop] ?? ''}`) ||
      (last !== undefined && now - last < PAIR_MS)
    )
  })
  const picked = failedAgent ?? (candidates.length === 1 ? candidates[0] : undefined)
  const safeLabel = sanitizeLabel(parsed.label)
  if (safeLabel === '') return
  const loop = picked === undefined ? `named:${safeLabel}` : loopOf(picked.id)
  if (currentWaits[loop] !== undefined) return
  if (currentIncidents[loop] !== undefined) return
  await runFailure($, { loop, label: safeLabel, turnId: null, kind, details: parsed.details, turnReason: null, source: 'notice' })
}

async function runStartDemo($: EngineInterface, seconds: number): Promise<void> {
  const safeSeconds = Number.isFinite(seconds) ? Math.min(600, Math.max(1, Math.floor(seconds))) : 10
  const now = await $.clock.now()
  demoTimer?.cancel()
  const id = `demo-${now}`
  await update($, demo, () => ({ id, entryId: id, armedAt: now, dueAt: now + safeSeconds * 1000 }))
  demoTimer = $.clock.after(safeSeconds * 1000, () => {
    demoTimer = null
    void endDemo($, id).catch(() => undefined)
  })
  startTicker($)
  await refreshStatus($)
}

async function runEndDemo($: EngineInterface, id: string): Promise<void> {
  const d = await read($, demo)
  if (d === null || d.id !== id) return
  demoTimer?.cancel()
  demoTimer = null
  await update($, demo, () => null)
  await arm($)
  await refreshStatus($)
  $.ui.toast('Demo finished. Nothing was sent to the model.', { timeoutMs: 8000 })
}

function endDemo($: EngineInterface, id: string): Promise<void> {
  return serial(() => runEndDemo($, id))
}

async function runRetryNow($: EngineInterface, seq: number): Promise<string> {
  if (Object.keys(await read($, waits)).length > 0) {
    await runFire($, seq, true)
    return 'Retrying now.'
  }
  if ((await read($, demo)) !== null) {
    demoTimer?.cancel()
    demoTimer = null
    await update($, demo, () => null)
    await arm($)
    await refreshStatus($)
    return 'Demo finished. Nothing was sent.'
  }
  return 'Nothing is waiting.'
}

async function runSetOn($: EngineInterface, value: boolean): Promise<void> {
  await update($, isOn, () => value)
  try {
    await $.store.set(PREFS_KEY, { isOn: value })
  } catch {
    // Preference write is best-effort; still apply runtime state changes.
  }
  if (!value) await runCancelAll($, 'turned off', false)
  await arm($)
  await refreshStatus($)
}

async function runRestore($: EngineInterface, source: string): Promise<void> {
  if (source === 'fork') {
    await runCancelAll($, 'cancelled: this session was forked', false)
    return
  }
  if (source !== 'resume' && source !== 'startup') return
  const now = await $.clock.now()
  const all = await read($, waits)
  const subs = Object.values(all).filter(w => w.loop !== MAIN)
  const first = subs[0]
  if (first === undefined) return
  for (const sub of subs) await setEntry($, sub.entryId, { state: 'waiting', outcome: 'listed in the main prompt after the restart' })
  const restarted = subs.map(sub => ({ ...sub, agents: [], restart: true }))
  const existing = all[MAIN]
  const base: RetryWait = existing ?? {
    loop: MAIN,
    agentId: null,
    label: 'Main conversation',
    token: `restart-${now}-${Math.random().toString(36).slice(2, 10)}`,
    entryId: `restart-${now}`,
    armedAt: now,
    dueAt: Math.max(now, Math.min(...subs.map(sub => sub.dueAt))),
    waitMs: 0,
    cause: first.cause,
    kind: first.kind,
    status: null,
    message: '',
    windowName: first.windowName,
    untilAt: null,
    modelScope: null,
    attempt: 0,
    of: 0,
    zone: first.zone,
    restart: true,
    agents: [],
  }
  if (existing === undefined) {
    await pushEntry($, {
      id: base.entryId,
      at: now,
      loop: MAIN,
      label: 'Main conversation',
      cause: causeShort(first.cause),
      attempt: 0,
      of: 0,
      waitMs: 0,
      state: 'waiting',
      outcome: 'restored after the restart',
    })
  }
  const remaining = omitKeys(all, subs.map(sub => sub.loop))
  await update($, waits, () => ({ ...remaining, [MAIN]: { ...base, agents: mergeAgents(base.agents, restarted) } }), { lasts: 'transcript' })
  await update($, incidents, cur => omitKeys(cur, subs.map(sub => sub.loop)), { lasts: 'transcript' })
  await arm($)
  await refreshStatus($)
}

async function runResume($: EngineInterface): Promise<void> {
  clearTimers()
  await loadPrefs($)
  await update($, demo, () => null)
  const now = await $.clock.now()
  for (const d of Object.values(await read($, deferred))) {
    const delay = Number.isFinite(d.at) ? Math.min(SETTLE_GRACE_MS, Math.max(0, d.at + SETTLE_GRACE_MS - now)) : 0
    armSettle($, d.loop, delay)
  }
  await arm($)
  await refreshStatus($)
}

export function failed($: EngineInterface, f: Failure): Promise<void> {
  return serial(() => runFailure($, f))
}

export async function recordStop($: EngineInterface, input: { agentId: string | null; kind: string; details: string }): Promise<void> {
  const loop = loopOf(input.agentId)
  await failed($, { loop, label: null, turnId: liveTurns.get(loop) ?? null, kind: input.kind, details: input.details, turnReason: null, source: 'stop' })
}

export function answered($: EngineInterface, loop: string, turnId: string): Promise<void> {
  return serial(() => runAnswer($, loop, turnId))
}

export function aborted($: EngineInterface, turnId: string): Promise<void> {
  return serial(() => runAborted($, turnId))
}

export function markInterrupt(startsTurn: boolean): void {
  interruptSeq += 1
  if (startsTurn) pendingPersonTurn = true
}

export function personPrompt($: EngineInterface): Promise<void> {
  return serial(() => runPerson($))
}

export function otherPluginPrompt($: EngineInterface, name: string): Promise<void> {
  return serial(() => runOtherPlugin($, name))
}

export function notice($: EngineInterface, text: string): Promise<void> {
  return serial(() => runNotice($, text))
}

export function restored($: EngineInterface, source: string): Promise<void> {
  return serial(() => runRestore($, source))
}

export function clearedConversation($: EngineInterface): Promise<void> {
  return serial(() => runCancelAll($, 'cancelled: conversation cleared', false).then(() => undefined))
}

export function sessionEnded($: EngineInterface, reason: string): Promise<void> {
  liveTurns.clear()
  personTurns.length = 0
  pendingPersonTurn = false
  if (reason === 'clear') return clearedConversation($)
  clearTimers()
  return Promise.resolve()
}

export function setOn($: EngineInterface, value: boolean): Promise<void> {
  return serial(() => runSetOn($, value))
}

export function cancelAll($: EngineInterface, outcome: string, notify: boolean): Promise<number> {
  return serial(() => runCancelAll($, outcome, notify))
}

export function retryNow($: EngineInterface): Promise<string> {
  const seq = interruptSeq
  return serial(() => runRetryNow($, seq))
}

export function startDemo($: EngineInterface, seconds: number): Promise<void> {
  return serial(() => runStartDemo($, seconds))
}

export async function turnStarted($: EngineInterface, agentId: string | null, turnId: string): Promise<void> {
  const loop = loopOf(agentId)
  liveTurns.set(loop, turnId)
  if (liveTurns.size > MAP_CAP) {
    for (const key of liveTurns.keys()) {
      if (key !== MAIN) {
        liveTurns.delete(key)
        if (liveTurns.size <= MAP_CAP) break
      }
    }
  }
  await update($, turns, cur => cappedRecord({ ...cur, [loop]: turnId }, MAP_CAP, MAIN), { lasts: 'transcript' })
  if (loop === MAIN && pendingPersonTurn) {
    pendingPersonTurn = false
    personTurns.push(turnId)
    if (personTurns.length > PERSON_TURN_CAP) personTurns.shift()
  }
  if ((await read($, resumed))[loop] === 'pending') {
    await update($, resumed, cur => cappedRecord({ ...cur, [loop]: turnId }, MAP_CAP, MAIN), { lasts: 'transcript' })
  }
}

export function resume($: EngineInterface): Promise<void> {
  return serial(() => runResume($))
}

export async function statusText($: EngineInterface): Promise<string> {
  if (!(await read($, isOn))) return 'Auto-retry is paused. Turn it on with /retry on.'
  return summaryOf(await viewInput($))
}

export async function command($: EngineInterface, args: string): Promise<string> {
  const rawArgs = typeof args === 'string' ? args : ''
  const parts = rawArgs.trim().split(/\s+/)
  const head = parts[0] ?? ''
  const verb = head === '' ? 'status' : head.toLowerCase()
  if (verb === 'cancel') {
    const count = await cancelAll($, 'cancelled by you', true)
    return count > 0 ? 'Auto-retry cancelled.' : 'Nothing is waiting.'
  }
  if (verb === 'now') return retryNow($)
  if (verb === 'off') {
    await setOn($, false)
    return 'Auto-retry is off.'
  }
  if (verb === 'on') {
    await setOn($, true)
    return 'Auto-retry is on.'
  }
  if (verb === 'status') return statusText($)
  if (verb === 'open') {
    await $.ui.open({ id: PANE, title: 'Auto-retry' })
    return 'Auto-retry pane opened.'
  }
  if (verb === 'demo') {
    const arg = parts[1]
    if (arg !== undefined && !/^\d+(?:\.\d+)?$/.test(arg)) {
      return 'Usage: /retry [status | cancel | now | on | off | open | demo [seconds]]'
    }
    const raw = arg === undefined ? 10 : Number(arg)
    if (!Number.isFinite(raw) || raw < 1) {
      return 'Usage: /retry [status | cancel | now | on | off | open | demo [seconds]]'
    }
    const seconds = Math.min(600, Math.floor(raw))
    await startDemo($, seconds)
    return `Demo wait of ${seconds}s started. Nothing is sent to the model.`
  }
  return 'Usage: /retry [status | cancel | now | on | off | open | demo [seconds]]'
}

export async function snapshot($: EngineInterface): Promise<{
  waits: RetryWait[]
  demo: RetryDemo | null
  isOn: boolean
  timeline: RetryEntry[]
  now: number
  zone: string
}> {
  const now = await $.clock.now()
  const list = orderWaits(await allWaits($))
  return {
    waits: list,
    demo: await read($, demo),
    isOn: await read($, isOn),
    timeline: await read($, timeline),
    now,
    zone: list[0]?.zone ?? localZone(),
  }
}
