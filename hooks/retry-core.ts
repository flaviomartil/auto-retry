import type { RetryCause } from '../types'

export type Verdict =
  | { kind: 'retry'; cause: RetryCause }
  | { kind: 'stop'; reason: string }
  | { kind: 'ignore' }

export type FailureInput = {
  kind?: string | null
  details?: string | null
  turnReason?: string | null
}

export type UsageWindow = { kind: string; percentUsed: number; resetsAt?: string }

export type PlanInput = {
  now: number
  cause: RetryCause
  attempt: number
  jitter: number
  hintMs: number | null
  resetAt: number | null
  windowName: string | null
  modelScope: string | null
  maxWaitMs: number
  maxAttempts: number
  zone: string
  startedAt: number
}

export type Plan =
  | { kind: 'wait'; dueAt: number; waitMs: number; untilAt: number | null; source: 'backoff' | 'slow' | 'reset' }
  | { kind: 'stop'; reason: string }

export const BASE_BACKOFF_MS = 2000
export const BACKOFF_CAP_MS = 10_000
export const RETRY_AFTER_MAX_MS = 15 * 60_000
export const RESET_MARGIN_MS = 30_000
export const UNKNOWN_ATTEMPTS = 3
export const SLOW_RETRY_MS = 60_000
export const NEAR_FULL_PERCENT = 99
export const DEFAULT_MAX_WAIT_MINUTES = 360
export const DEFAULT_MAX_ATTEMPTS = 10
export const RESET_SETTLE_MS = 120_000
export const SETTLE_GRACE_MS = 20_000
export const GROUP_MS = 5000
export const DUE_FLOOR_MS = 1500
export const PAIR_MS = 1500
export const BUTTON_CELLS = 12
const DAY_MS = 86_400_000

const RETRY_KINDS: readonly string[] = ['rate_limit', 'overloaded', 'server_error']

const STOP_TEXT: Readonly<Record<string, string>> = {
  authentication_failed: 'Login failed. Run /login to sign in again.',
  oauth_org_not_allowed: 'This login is not allowed for the organization.',
  account_on_hold: 'The account is on hold. Check it on claude.ai.',
  verification_required: 'The account needs verification before it can be used.',
  billing_error: 'Billing error. Check the plan or the credits.',
  invalid_request: 'The API rejected the request as invalid.',
  model_not_found: 'The model was not found. Pick another model with /model.',
  max_output_tokens: 'The reply hit the output-token limit.',
  cloud_credential_error: 'The cloud credentials failed. Check the provider login.',
}

const LOCAL_COMMANDS: ReadonlySet<string> = new Set([
  'retry',
  'usage',
  'context',
  'cost',
  'stats',
  'status',
  'help',
  'config',
  'doctor',
  'model',
  'memory',
  'login',
  'logout',
  'exit',
  'quit',
  'theme',
  'mcp',
  'agents',
  'permissions',
  'hooks',
  'ide',
  'bug',
  'version',
  'statusline',
  'vim',
  'plugin',
  'plugins',
  'keybindings',
  'tasks',
  'todos',
  'release-notes',
])

const NETWORK_ERROR = /connection (?:error|refused|reset|closed|lost)|fetch failed|network|socket hang up|timed? ?out|offline|\bE(?:CONNRESET|CONNREFUSED|NOTFOUND|TIMEDOUT|AI_AGAIN|PIPE|HOSTUNREACH|NETUNREACH)\b/i
const CONTEXT_OVERFLOW = /prompt is too long|context (?:window|length)[^.\r\n]{0,80}(?:exceed|overflow|too long)|too many tokens|maximum context/i
const ANSI_ESCAPE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]{0,256}(?:\x07|\x1b\\)|[@-Z\\-_])/g
const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f]+/g
const SECRET_ECHO = /\bBearer [A-Za-z0-9._~+/=-]{8,}|\bsk-[A-Za-z0-9_-]{10,}/gi

export function classifyFailure(input: FailureInput): Verdict {
  const turnReason = input.turnReason ?? null
  if (turnReason === 'aborted') return { kind: 'ignore' }
  if (turnReason === 'refusal') return { kind: 'stop', reason: 'The model refused this request.' }
  if (turnReason === 'answer') return { kind: 'ignore' }
  const kind = input.kind ?? null
  const details = input.details ?? ''
  if (kind !== null && STOP_TEXT[kind] !== undefined) return { kind: 'stop', reason: STOP_TEXT[kind] }
  if (CONTEXT_OVERFLOW.test(details)) {
    return { kind: 'stop', reason: 'The conversation is too long for the context window. Compact it or start a new one.' }
  }
  if (kind === null) return { kind: 'retry', cause: causeFromText(details) }
  if (RETRY_KINDS.includes(kind)) return { kind: 'retry', cause: kind as RetryCause }
  return { kind: 'retry', cause: NETWORK_ERROR.test(details) ? 'network' : 'unknown' }
}

export function causeFromText(details: string): RetryCause {
  if (/overloaded/i.test(details)) return 'overloaded'
  if (/rate.?limit|hit your .{0,40}limit|usage limit|too many requests|\b429\b/i.test(details)) return 'rate_limit'
  if (/server error|internal error|service unavailable|\b50[234]\b/i.test(details)) return 'server_error'
  if (NETWORK_ERROR.test(details)) return 'network'
  return 'unknown'
}

export function kindFromText(details: string): string | null {
  const found = /error type (\w+)/i.exec(details)
  return found === null ? null : (found[1] ?? '').toLowerCase()
}

export function causeLabel(cause: string, status: number | null): string {
  const base = cause === 'rate_limit'
    ? 'Too many requests'
    : cause === 'overloaded'
      ? 'The API is overloaded'
      : cause === 'server_error'
        ? 'The API had a server error'
        : cause === 'network'
          ? 'The connection failed'
          : 'The API returned an error'
  return status === null ? base : `${base} (HTTP ${status})`
}

export function causeShort(cause: string): string {
  if (cause === 'rate_limit') return 'Too many requests'
  if (cause === 'overloaded') return 'API overloaded'
  if (cause === 'server_error') return 'Server error'
  if (cause === 'network') return 'No connection'
  if (cause === 'demo') return 'Demo'
  return 'Unknown error'
}

export function causeNoun(cause: string): string {
  if (cause === 'rate_limit') return 'too many requests'
  if (cause === 'overloaded') return 'the API being overloaded'
  if (cause === 'server_error') return 'a server error'
  if (cause === 'network') return 'a connection failure'
  return 'an unknown API error'
}

export function windowLabel(name: string | null): string {
  if (name === 'five_hour') return '5-hour usage limit'
  if (name === 'seven_day') return 'weekly usage limit'
  if (name === 'spend_limit') return 'spend limit'
  return 'usage limit'
}

export function reasonNoun(cause: string, windowName: string | null, untilAt: number | null): string {
  return untilAt !== null ? windowLabel(windowName) : causeNoun(cause)
}

export function backoffMs(attempt: number, jitter: number, hintMs: number | null): number {
  const n = Number.isFinite(attempt) ? Math.max(1, Math.floor(attempt)) : 1
  const raw = Math.min(BASE_BACKOFF_MS * 2 ** (n - 1), BACKOFF_CAP_MS)
  const unit = Number.isFinite(jitter) ? Math.min(1, Math.max(0, jitter)) : 0.5
  const jittered = Math.round(raw * (0.8 + 0.4 * unit))
  if (hintMs === null || !Number.isFinite(hintMs)) return jittered
  return Math.max(jittered, Math.min(Math.max(0, hintMs), RETRY_AFTER_MAX_MS))
}

export function retryAfterHintMs(details: string): number | null {
  const found = /retry[- ]after\D{0,12}(\d+(?:\.\d+)?)\s{0,4}(ms|milliseconds?|s|secs?|seconds?)?/i.exec(details)
  if (found === null) return null
  const value = Number(found[1])
  if (!Number.isFinite(value) || value < 0) return null
  const ms = found[2] !== undefined && /^(ms$|milli)/i.test(found[2]) ? value : value * 1000
  return Number.isFinite(ms) ? ms : null
}

export function windowOf(text: string): string | null {
  if (/5-hour|five.hour/i.test(text)) return 'five_hour'
  if (/weekly|7-day|seven.day|\bweek\b/i.test(text)) return 'seven_day'
  if (/spend/i.test(text)) return 'spend_limit'
  return null
}

export function modelScopeOf(text: string): string | null {
  const found = /\b(opus|sonnet|haiku|fable)\s+(?:weekly\s+|daily\s+|5-hour\s+)?limit\b/i.exec(text)
  return found === null ? null : (found[1] ?? '').toLowerCase()
}

export function exhaustedWindowReset(windows: readonly UsageWindow[], name: string | null, now: number, minPercent = 100): number | null {
  let best: number | null = null
  for (const w of windows) {
    if (w.resetsAt === undefined) continue
    if (name !== null && w.kind !== name) continue
    if (name === null && w.percentUsed < minPercent) continue
    const at = Date.parse(w.resetsAt)
    if (!Number.isFinite(at) || at <= now - RESET_SETTLE_MS) continue
    if (best === null || at < best) best = at
  }
  return best
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

type Parts = { y: number; mo: number; d: number; h: number; mi: number; s: number }

export function isValidZone(zone: string): boolean {
  if (zone === '' || zone.length > 64) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone })
    return true
  } catch {
    return false
  }
}

export function partsIn(utc: number, zone: string): Parts {
  const safeZone = isValidZone(zone) ? zone : 'UTC'
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: safeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
  const found: Record<string, string> = {}
  for (const part of formatter.formatToParts(new Date(utc))) found[part.type] = part.value
  return {
    y: Number(found['year']),
    mo: Number(found['month']),
    d: Number(found['day']),
    h: Number(found['hour']) % 24,
    mi: Number(found['minute']),
    s: Number(found['second']),
  }
}

export function offsetMs(utc: number, zone: string): number {
  const p = partsIn(utc, zone)
  const local = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s)
  return local - Math.floor(utc / 1000) * 1000
}

export function zonedToUtc(y: number, mo: number, d: number, h: number, mi: number, zone: string): number {
  const guess = Date.UTC(y, mo - 1, d, h, mi)
  const first = guess - offsetMs(guess, zone)
  return guess - offsetMs(first, zone)
}

export function parseReset(text: string, now: number, fallbackZone: string): { at: number; zone: string } | null {
  const found = /resets?\s{1,8}(?:([A-Za-z]{3,9})\s{1,8}(\d{1,2}),?\s{1,8})?(\d{1,2})(?::(\d{2}))?\s{0,4}(am|pm)?(?:\s{0,4}\(([^)\r\n]{1,64})\))?/i.exec(text)
  if (found === null) return null
  const monthName = found[1]
  const day = found[2] === undefined ? null : Number(found[2])
  let hour = Number(found[3])
  const minute = found[4] === undefined ? 0 : Number(found[4])
  const meridiem = found[5]?.toLowerCase() ?? null
  const rawZone = found[6]?.trim()
  if (rawZone !== undefined && !isValidZone(rawZone)) return null
  const zone = rawZone ?? (isValidZone(fallbackZone) ? fallbackZone : 'UTC')
  if (meridiem !== null) {
    if (hour < 1 || hour > 12) return null
    hour = (hour % 12) + (meridiem === 'pm' ? 12 : 0)
  }
  if (hour > 23 || minute > 59) return null
  const monthIndex = monthName === undefined ? -1 : MONTHS.indexOf(monthName.slice(0, 3).toLowerCase())
  if (monthName !== undefined && (monthIndex < 0 || day === null || day < 1 || day > 31)) return null
  const today = partsIn(now, zone)
  if (monthIndex >= 0 && day !== null) {
    let year = today.y
    let at = zonedToUtc(year, monthIndex + 1, day, hour, minute, zone)
    if (at < now - DAY_MS * 1.5) {
      year = today.y + 1
      at = zonedToUtc(year, monthIndex + 1, day, hour, minute, zone)
    }
    const check = new Date(Date.UTC(year, monthIndex, day))
    if (check.getUTCMonth() !== monthIndex || check.getUTCDate() !== day) return null
    return { at, zone }
  }
  const at = zonedToUtc(today.y, today.mo, today.d, hour, minute, zone)
  if (at >= now - RESET_SETTLE_MS) return { at, zone }
  const tomorrow = new Date(Date.UTC(today.y, today.mo - 1, today.d + 1))
  return {
    at: zonedToUtc(tomorrow.getUTCFullYear(), tomorrow.getUTCMonth() + 1, tomorrow.getUTCDate(), hour, minute, zone),
    zone,
  }
}

export function countdown(ms: number): string {
  const safe = Number.isFinite(ms) ? ms : 0
  const total = Math.max(0, Math.ceil(safe / 1000))
  const days = Math.floor(total / 86400)
  const hours = Math.floor((total % 86400) / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m`
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, '0')}s`
  return `${seconds}s`
}

export function whenLabel(at: number, now: number, zone: string): string {
  const p = partsIn(at, zone)
  const n = partsIn(now, zone)
  const meridiem = p.h >= 12 ? 'pm' : 'am'
  const h12 = p.h % 12 === 0 ? 12 : p.h % 12
  const time = `${h12}${p.mi === 0 ? '' : `:${String(p.mi).padStart(2, '0')}`}${meridiem}`
  if (p.y === n.y && p.mo === n.mo && p.d === n.d) return time
  return `${MONTH_NAMES[p.mo - 1] ?? ''} ${p.d}, ${time}`
}

export function planWait(input: PlanInput): Plan {
  if (input.resetAt !== null && input.resetAt > input.now) {
    const dueAt = input.resetAt + RESET_MARGIN_MS
    const waitMs = dueAt - input.now
    if (waitMs > input.maxWaitMs) {
      const when = whenLabel(input.resetAt, input.now, input.zone)
      const scope = input.modelScope === null
        ? ''
        : ` Only ${capitalize(input.modelScope)} is limited: switch model with /model to continue now.`
      return { kind: 'stop', reason: `${capitalize(windowLabel(input.windowName))} reached. It resets ${when}, later than auto-retry waits (${waitLimitText(input.maxWaitMs)}).${scope}` }
    }
    return { kind: 'wait', dueAt, waitMs, untilAt: input.resetAt, source: 'reset' }
  }
  if (input.cause === 'unknown' && input.attempt > UNKNOWN_ATTEMPTS) {
    return { kind: 'stop', reason: `The API failed with an unknown error ${UNKNOWN_ATTEMPTS} times in a row.` }
  }
  if (input.attempt > input.maxAttempts) {
    const slowMs = Math.max(SLOW_RETRY_MS, backoffMs(input.attempt, input.jitter, input.hintMs))
    if (input.now + slowMs - input.startedAt > input.maxWaitMs) {
      return { kind: 'stop', reason: `Still failing after ${input.attempt - 1} attempts over ${waitLimitText(input.maxWaitMs)}.` }
    }
    return { kind: 'wait', dueAt: input.now + slowMs, waitMs: slowMs, untilAt: null, source: 'slow' }
  }
  const waitMs = backoffMs(input.attempt, input.jitter, input.hintMs)
  return { kind: 'wait', dueAt: input.now + waitMs, waitMs, untilAt: null, source: 'backoff' }
}

export function cappedPush<T>(list: readonly T[], item: T, cap: number): T[] {
  const next = [...list, item]
  return next.length > cap ? next.slice(next.length - cap) : next
}

export function cappedRecord<T>(record: Readonly<Record<string, T>>, cap: number, keep?: string): Record<string, T> {
  const entries = Object.entries(record)
  if (entries.length <= cap) return { ...record }
  const out: Record<string, T> = {}
  const kept = keep !== undefined && Object.prototype.hasOwnProperty.call(record, keep) ? record[keep] : undefined
  const limit = kept !== undefined ? Math.max(0, cap - 1) : cap
  const tail = entries.filter(([key]) => key !== keep).slice(-limit)
  if (kept !== undefined && keep !== undefined) out[keep] = kept
  for (const [key, value] of tail) out[key] = value
  return out
}

export function sanitizeLabel(text: string, max = 120): string {
  return text.replace(ANSI_ESCAPE, '').replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
}

export function sanitizeId(text: string, max = 80): string {
  return text.replace(ANSI_ESCAPE, '').replace(CONTROL_CHARS, '').replace(/\s+/g, '').slice(0, max)
}

export function capitalize(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`
}

export function waitLimitText(ms: number): string {
  const minutes = Math.round(ms / 60_000)
  if (minutes >= 60 && minutes % 60 === 0) {
    const hours = minutes / 60
    return hours === 1 ? "1 hour" : `${hours} hours`
  }
  return `${minutes} minutes`
}

export function attemptText(attempt: number, of: number): string {
  if (attempt < 1) return ""
  return of > 0 ? `attempt ${attempt} of ${of}` : `attempt ${attempt}`
}

const LEADING_KIND = /^(?:rate_limit|overloaded|server_error|unknown|billing_error|authentication_failed|oauth_org_not_allowed|account_on_hold|verification_required|invalid_request|model_not_found|max_output_tokens|cloud_credential_error)\s+/

export function cleanMessage(details: string): string {
  const cut = (details.split(' (error type')[0] ?? '').slice(0, 4096)
  return cut
    .replace(ANSI_ESCAPE, '')
    .replace(CONTROL_CHARS, ' ')
    .replace(/\s+/g, ' ')
    .replace(/,?\s?request id \S+/gi, '')
    .replace(SECRET_ECHO, '[redacted]')
    .replace(LEADING_KIND, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export function fitText(text: string, width: number): string {
  if (text.length <= width) return text
  if (width <= 1) return text.slice(0, Math.max(0, width))
  return `${text.slice(0, width - 1)}…`
}

export function summaryLine(attempts: number, waitedMs: number): string {
  const word = attempts === 1 ? 'attempt' : 'attempts'
  return `Back after ${attempts} ${word}, waited ${countdown(waitedMs)}`
}

export function statusOf(text: string): number | null {
  const found = /HTTP\s*(\d{3})/i.exec(text) ?? /\b(429|500|502|503|504|529)\b/.exec(text)
  return found === null ? null : Number(found[1])
}

export function localZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
}

export function fixedClock(ms: number): string {
  const safe = Number.isFinite(ms) ? ms : 0
  const total = Math.min(99 * 3600 + 59 * 60 + 59, Math.max(0, Math.ceil(safe / 1000)))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const two = (n: number): string => String(n).padStart(2, '0')
  return `${two(hours)}:${two(minutes)}:${two(seconds)}`
}

export function percentText(fraction: number): string {
  const safe = Number.isFinite(fraction) ? fraction : 0
  return `${String(Math.round(Math.min(1, Math.max(0, safe)) * 100)).padStart(3, ' ')}%`
}

export function barText(fraction: number, width: number): string {
  const safe = Number.isFinite(fraction) ? fraction : 0
  const filled = Math.round(Math.min(1, Math.max(0, safe)) * width)
  return `${'━'.repeat(filled)}${'─'.repeat(width - filled)}`
}

export function clockTime(at: number, zone: string): string {
  const p = partsIn(at, zone)
  const two = (n: number): string => String(n).padStart(2, '0')
  return `${two(p.h)}:${two(p.mi)}:${two(p.s)}`
}

export function parseAgentFailure(text: string): { label: string; details: string } | null {
  const found = /^\s*Agent "([^"\r\n]{1,200})" failed:\s*([\s\S]*)/.exec(text)
  if (found === null) return null
  return { label: found[1] ?? '', details: found[2] ?? '' }
}

export function loopOf(agentId: string | null): string {
  return agentId === null ? 'main' : `agent:${agentId}`
}

export function agentIdOf(loop: string): string | null {
  return loop.startsWith('agent:') ? loop.slice('agent:'.length) : null
}

export function loopsResumedBy(resumed: Readonly<Record<string, string>>, turnId: string): string[] {
  return Object.keys(resumed).filter(loop => resumed[loop] === turnId)
}

export function isLocalCommand(name: string): boolean {
  return LOCAL_COMMANDS.has(name)
}
