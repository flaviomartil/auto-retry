import { expect, test } from 'claude-code/testing'

import {
  BACKOFF_CAP_MS,
  RETRY_AFTER_MAX_MS,
  agentIdOf,
  backoffMs,
  barText,
  cappedRecord,
  causeFromText,
  causeLabel,
  cleanMessage,
  classifyFailure,
  clockTime,
  countdown,
  fixedClock,
  kindFromText,
  loopOf,
  loopsResumedBy,
  percentText,
  exhaustedWindowReset,
  modelScopeOf,
  parseAgentFailure,
  parseReset,
  planWait,
  reasonNoun,
  retryAfterHintMs,
  sanitizeLabel,
  statusOf,
  summaryLine,
  whenLabel,
  windowOf,
} from './retry-core'
import { headlineOf, paneModel, rowLines, statusLineOf } from './retry-view'

const SAO_PAULO = 'America/Sao_Paulo'
const NOW = Date.UTC(2026, 11, 5, 10, 0)

test('every stop kind is never retried', () => {
  const fatal = [
    'authentication_failed',
    'oauth_org_not_allowed',
    'account_on_hold',
    'verification_required',
    'billing_error',
    'invalid_request',
    'model_not_found',
    'max_output_tokens',
    'cloud_credential_error',
  ]
  for (const kind of fatal) {
    expect(classifyFailure({ kind, details: '' }).kind).toBe('stop')
  }
})

test('the three transient kinds are retried with their own cause', () => {
  expect(classifyFailure({ kind: 'rate_limit', details: '' })).toEqual({ kind: 'retry', cause: 'rate_limit' })
  expect(classifyFailure({ kind: 'overloaded', details: '' })).toEqual({ kind: 'retry', cause: 'overloaded' })
  expect(classifyFailure({ kind: 'server_error', details: '' })).toEqual({ kind: 'retry', cause: 'server_error' })
})

test('unknown is retried, and a kind the list does not know is treated as unknown', () => {
  expect(classifyFailure({ kind: 'unknown', details: '' })).toEqual({ kind: 'retry', cause: 'unknown' })
  expect(classifyFailure({ kind: 'something_new', details: '' })).toEqual({ kind: 'retry', cause: 'unknown' })
})

test('a user interrupt, an answer and a refusal are not retried', () => {
  expect(classifyFailure({ turnReason: 'aborted' }).kind).toBe('ignore')
  expect(classifyFailure({ turnReason: 'answer' }).kind).toBe('ignore')
  expect(classifyFailure({ turnReason: 'refusal' }).kind).toBe('stop')
})

test('a context overflow stops and is not retried', () => {
  expect(classifyFailure({ kind: 'invalid_request', details: 'prompt is too long: 220000 tokens' }).kind).toBe('stop')
  expect(classifyFailure({ kind: null, details: 'context window exceeded' }).kind).toBe('stop')
})

test('a turn error without a kind is classified from its text', () => {
  expect(causeFromText('Overloaded, try later')).toBe('overloaded')
  expect(causeFromText("You've hit your 5-hour limit")).toBe('rate_limit')
  expect(causeFromText('HTTP 503 from the gateway')).toBe('server_error')
  expect(causeFromText('something odd')).toBe('unknown')
  expect(classifyFailure({ kind: null, details: 'Overloaded' })).toEqual({ kind: 'retry', cause: 'overloaded' })
})

test('the backoff doubles from 2 s and stops at the 10 s cap, with jitter from x0.8 to x1.2', () => {
  const plain = [1, 2, 3, 4, 5, 6].map(attempt => backoffMs(attempt, 0.5, null))
  expect(plain).toEqual([2000, 4000, 8000, 10000, 10000, 10000])
  expect([1, 2, 3, 4].map(attempt => backoffMs(attempt, 0, null))).toEqual([1600, 3200, 6400, 8000])
  expect([1, 2, 3, 4].map(attempt => backoffMs(attempt, 1, null))).toEqual([2400, 4800, 9600, 12000])
  expect(BACKOFF_CAP_MS).toBe(10000)
})

test('a retry-after hint can lengthen a gap but never shorten it, and is capped at 15 minutes', () => {
  expect(backoffMs(1, 0.5, 60_000)).toBe(60_000)
  expect(backoffMs(1, 0.5, 1_000)).toBe(2000)
  expect(backoffMs(1, 0.5, 99 * 3_600_000)).toBe(RETRY_AFTER_MAX_MS)
})

test('the retry-after hint is read in seconds or milliseconds', () => {
  expect(retryAfterHintMs('Retry-After: 30')).toBe(30_000)
  expect(retryAfterHintMs('retry after 1500 ms')).toBe(1500)
  expect(retryAfterHintMs('no hint here')).toBe(null)
})

test('the 9:20am fixture is read as the next occurrence of that clock time in its zone', () => {
  const found = parseReset("You've hit your 5-hour limit · resets 9:20am (America/Sao_Paulo) (error type rate_limit, HTTP 429)", NOW, 'UTC')
  expect(found?.at).toBe(Date.UTC(2026, 11, 5, 12, 20))
  expect(found?.zone).toBe(SAO_PAULO)
})

test('the Dec 5, 2:19pm fixture keeps its date', () => {
  expect(parseReset('resets Dec 5, 2:19pm (America/Sao_Paulo)', NOW, 'UTC')?.at).toBe(Date.UTC(2026, 11, 5, 17, 19))
})

test('the Dec 10, 2am fixture keeps its date and an hour without minutes', () => {
  expect(parseReset('resets Dec 10, 2am (America/Sao_Paulo)', NOW, 'UTC')?.at).toBe(Date.UTC(2026, 11, 10, 5, 0))
})

test('a clock time that already passed today means tomorrow, and a zone-less time uses the fallback zone', () => {
  expect(parseReset('resets 6am (America/Sao_Paulo)', NOW, 'UTC')?.at).toBe(Date.UTC(2026, 11, 6, 9, 0))
  expect(parseReset('resets 9:20am', NOW, SAO_PAULO)?.at).toBe(Date.UTC(2026, 11, 5, 12, 20))
  expect(parseReset('no reset words here', NOW, SAO_PAULO)).toBe(null)
})

test('window and model names are read from the message', () => {
  expect(windowOf("You've hit your 5-hour limit")).toBe('five_hour')
  expect(windowOf("You've hit your weekly limit")).toBe('seven_day')
  expect(modelScopeOf("You've hit your Opus weekly limit")).toBe('opus')
  expect(modelScopeOf("You've hit your 5-hour limit")).toBe(null)
})

test('an exhausted usage window gives its reset; a window below 100 does not', () => {
  const windows = [{ kind: 'five_hour', percentUsed: 100, resetsAt: '2026-12-05T12:20:00Z' }]
  expect(exhaustedWindowReset(windows, null, NOW)).toBe(Date.UTC(2026, 11, 5, 12, 20))
  expect(exhaustedWindowReset([{ kind: 'five_hour', percentUsed: 60, resetsAt: '2026-12-05T12:20:00Z' }], null, NOW)).toBe(null)
  expect(exhaustedWindowReset(windows, 'seven_day', NOW)).toBe(null)
  const nearly = [{ kind: 'five_hour', percentUsed: 99.4, resetsAt: '2026-12-05T12:20:00Z' }]
  expect(exhaustedWindowReset(nearly, null, NOW)).toBe(null)
  expect(exhaustedWindowReset(nearly, null, NOW, 99)).toBe(Date.UTC(2026, 11, 5, 12, 20))
})

test('a reset inside the ceiling is waited for, with the margin', () => {
  const plan = planWait({
    now: NOW,
    cause: 'rate_limit',
    attempt: 1,
    jitter: 0.5,
    hintMs: null,
    resetAt: NOW + 3_600_000,
    windowName: 'five_hour',
    modelScope: null,
    maxWaitMs: 6 * 3_600_000,
    maxAttempts: 10,
    zone: SAO_PAULO,
    startedAt: NOW,
  })
  expect(plan).toEqual({ kind: 'wait', dueAt: NOW + 3_600_000 + 30_000, waitMs: 3_630_000, untilAt: NOW + 3_600_000, source: 'reset' })
})

test('a reset beyond the ceiling stops and says when, and names the model switch for one model', () => {
  const plan = planWait({
    now: NOW,
    cause: 'rate_limit',
    attempt: 1,
    jitter: 0.5,
    hintMs: null,
    resetAt: NOW + 5 * 86_400_000,
    windowName: 'seven_day',
    modelScope: 'opus',
    maxWaitMs: 6 * 3_600_000,
    maxAttempts: 10,
    zone: SAO_PAULO,
    startedAt: NOW,
  })
  expect(plan.kind).toBe('stop')
  if (plan.kind === 'stop') {
    expect(plan.reason.includes('later than auto-retry waits (6 hours)')).toBe(true)
    expect(plan.reason.includes('switch model with /model')).toBe(true)
  }
})

test('short backoff stops at the attempt ceiling and unknown errors stop after three', () => {
  const base = { now: NOW, jitter: 0.5, hintMs: null, resetAt: null, windowName: null, modelScope: null, maxWaitMs: 6 * 3_600_000, maxAttempts: 10, zone: SAO_PAULO, startedAt: NOW }
  expect(planWait({ ...base, cause: 'overloaded', attempt: 2 })).toEqual({ kind: 'wait', dueAt: NOW + 4000, waitMs: 4000, untilAt: null, source: 'backoff' })
  expect(planWait({ ...base, cause: 'overloaded', attempt: 11 })).toEqual({ kind: 'wait', dueAt: NOW + 60_000, waitMs: 60_000, untilAt: null, source: 'slow' })
  expect(planWait({ ...base, cause: 'network', attempt: 40 }).kind).toBe('wait')
  const late = planWait({ ...base, cause: 'network', attempt: 40, startedAt: NOW - 6 * 3_600_000 })
  expect(late.kind).toBe('stop')
  if (late.kind === 'stop') expect(late.reason).toBe('Still failing after 39 attempts over 6 hours.')
  expect(planWait({ ...base, cause: 'unknown', attempt: 3 }).kind).toBe('wait')
  expect(planWait({ ...base, cause: 'unknown', attempt: 4 }).kind).toBe('stop')
})

test('countdown and when labels keep the same shape as the clock runs', () => {
  expect(countdown(0)).toBe('0s')
  expect(countdown(65_000)).toBe('1m 05s')
  expect(countdown(3_900_000)).toBe('1h 05m')
  expect(countdown(2 * 86_400_000 + 3_600_000)).toBe('2d 1h')
  expect(whenLabel(Date.UTC(2026, 11, 5, 12, 20), NOW, SAO_PAULO)).toBe('9:20am')
  expect(whenLabel(Date.UTC(2026, 11, 10, 5, 0), NOW, SAO_PAULO)).toBe('Dec 10, 2am')
  expect(summaryLine(3, 130_000)).toBe('Back after 3 attempts, waited 2m 10s')
})

test('the big countdown is always hh:mm:ss and the percent is four cells', () => {
  expect(fixedClock(65_000)).toBe('00:01:05')
  expect(fixedClock(3_905_000)).toBe('01:05:05')
  expect(fixedClock(0)).toBe('00:00:00')
  expect(fixedClock(-5)).toBe('00:00:00')
  expect(percentText(0.5)).toBe(' 50%')
  expect(percentText(1.4)).toBe('100%')
  expect(barText(0.5, 6)).toBe('━━━───')
})

test('a model scope is only a scoped limit phrase, never the request trailer', () => {
  expect(modelScopeOf("You've hit your weekly limit · resets Dec 10, 2am (America/Sao_Paulo) (error type rate_limit, HTTP 429, model sent to the API: claude-haiku-5-5)")).toBe(null)
  expect(modelScopeOf("You've hit your Haiku limit")).toBe('haiku')
})

test('the error type and the agent label are read from a task notice', () => {
  const notice = 'Agent "Phase 2 design system" failed: Agent terminated early due to an API error: You\'ve hit your 5-hour limit · resets 9:20am (America/Sao_Paulo) (error type rate_limit, HTTP 429, request id req_011ExampleRequestId0000, model sent to the API: claude-haiku-5-5)'
  expect(parseAgentFailure(notice)?.label).toBe('Phase 2 design system')
  expect(kindFromText(parseAgentFailure(notice)?.details ?? '')).toBe('rate_limit')
  expect(parseAgentFailure('Something else')).toBe(null)
  expect(kindFromText('no type here')).toBe(null)
})

test('loops are main or the agent id, and the cause is plain words', () => {
  expect(loopOf(null)).toBe('main')
  expect(loopOf('a1')).toBe('agent:a1')
  expect(agentIdOf('agent:a1')).toBe('a1')
  expect(agentIdOf('main')).toBe(null)
  expect(causeLabel('rate_limit', 429)).toBe('Too many requests (HTTP 429)')
  expect(causeLabel('overloaded', null)).toBe('The API is overloaded')
  expect(reasonNoun('rate_limit', 'five_hour', NOW)).toBe('5-hour usage limit')
  expect(reasonNoun('overloaded', null, null)).toBe('the API being overloaded')
})

test('the row keeps its width as the countdown moves and names the window and the reset', () => {
  const wait = {
    loop: 'main',
    agentId: null,
    label: 'Main conversation',
    token: 't',
    entryId: 't',
    armedAt: NOW,
    dueAt: NOW + 3_600_000 + 30_000,
    waitMs: 3_630_000,
    cause: 'rate_limit' as const,
    kind: 'rate_limit',
    status: 429,
    message: '',
    windowName: 'five_hour',
    untilAt: Date.UTC(2026, 11, 5, 12, 20),
    modelScope: null,
    attempt: 1,
    of: 0,
    zone: SAO_PAULO,
    startedAt: NOW,
    restart: false,
    agents: [],
  }
  const first = rowLines({ waits: [wait], demo: null, now: NOW, columns: 120 })
  const second = rowLines({ waits: [wait], demo: null, now: NOW + 1000, columns: 120 })
  expect(first[0]?.startsWith('5-hour usage limit reached · back at 9:20am')).toBe(true)
  expect(first[0]?.includes('01:00:30')).toBe(true)
  expect(second[0]?.includes('01:00:29')).toBe(true)
  expect(first[0]?.length).toBe(second[0]?.length)
  expect(rowLines({ waits: [wait], demo: null, now: NOW, columns: 60 }).length).toBe(2)
  expect(headlineOf(wait, NOW)).toBe('5-hour usage limit reached · back at 9:20am')
  expect(statusLineOf({ waits: [wait], demo: null, now: NOW })).toBe('auto-retry · 5-hour usage limit reached · back at 9:20am · 01:00:30')
})

test('the pane model names the cause, the attempt and the timeline states', () => {
  const model = paneModel({
    waits: [],
    demo: null,
    now: NOW,
    isOn: true,
    timeline: [
      { id: 'a', at: NOW, loop: 'main', label: 'Main conversation', cause: 'API overloaded', attempt: 2, of: 10, waitMs: 4000, state: 'superseded', outcome: 'superseded: the conversation answered' },
    ],
    zone: SAO_PAULO,
    startedAt: NOW,
  })
  expect(model.isWaiting).toBe(false)
  expect(model.entries[0]?.color).toBe('subtle')
  expect(model.entries[0]?.text.includes('attempt 2 of 10')).toBe(true)
  expect(model.entries[0]?.text.split('  ')[0]?.slice(2).length).toBe(8)
})

test('the HTTP status is read from the details when it is there', () => {
  expect(statusOf('(error type rate_limit, HTTP 429, request id req_011x)')).toBe(429)
  expect(statusOf('no status')).toBe(null)
})

test('a turn abort names only the loop whose resumed turn it is', () => {
  const resumed = { main: 'r1', 'agent:a1': 'a1-t9', 'agent:a2': 'pending' }
  expect(loopsResumedBy(resumed, 'r1')).toEqual(['main'])
  expect(loopsResumedBy(resumed, 'm1')).toEqual([])
  expect(loopsResumedBy(resumed, 'a1-t9')).toEqual(['agent:a1'])
})

test('the pane message drops the internal kind, the request id and the model trailer', () => {
  expect(cleanMessage("rate_limit You've hit your 5-hour limit · resets 9:20am (America/Sao_Paulo) (error type rate_limit, HTTP 429, request id req_abc, model sent to the API: claude-haiku-5-5)")).toBe("You've hit your 5-hour limit · resets 9:20am (America/Sao_Paulo)")
})

test('a long subagent row splits or fits, and every line stays inside the columns left of the button', () => {
  const wait = {
    loop: 'agent:a1',
    agentId: 'a1',
    label: 'Phase 2 design system',
    token: 't',
    entryId: 't',
    armedAt: NOW,
    dueAt: NOW + 3_630_000,
    waitMs: 3_630_000,
    cause: 'rate_limit' as const,
    kind: 'rate_limit',
    status: 429,
    message: '',
    windowName: 'five_hour',
    untilAt: Date.UTC(2026, 11, 5, 12, 20),
    modelScope: null,
    attempt: 1,
    of: 0,
    zone: SAO_PAULO,
    startedAt: NOW,
    restart: false,
    agents: [],
  }
  for (const columns of [60, 100, 120]) {
    const lines = rowLines({ waits: [wait, { ...wait, loop: 'agent:a2', agentId: 'a2' }], demo: null, now: NOW, columns })
    expect(lines.length >= 1).toBe(true)
    for (const line of lines) expect(line.length <= columns - 12).toBe(true)
  }
  expect(rowLines({ waits: [wait], demo: null, now: NOW, columns: 100 })[0]?.startsWith('Subagent Phase 2 design system')).toBe(true)
})

test('parseReset rejects invalid timezones, bad meridiem hours and impossible dates without throwing', () => {
  expect(parseReset('resets 9:20am (not a zone)', NOW, 'UTC')).toBe(null)
  expect(parseReset('resets 25pm (UTC)', NOW, 'UTC')).toBe(null)
  expect(parseReset('resets 0am (UTC)', NOW, 'UTC')).toBe(null)
  expect(parseReset('resets Feb 30, 2am (UTC)', NOW, 'UTC')).toBe(null)
  expect(whenLabel(NOW, NOW, 'not a zone')).toBe('10am')
  expect(clockTime(NOW, 'not a zone')).toBe('10:00:00')
})

test('adversarial regex inputs stay fast and retryAfterHintMs rejects Infinity overflow', () => {
  const t0 = performance.now()
  expect(classifyFailure({ kind: null, details: 'context window '.repeat(4000) }).kind).toBe('retry')
  expect(cleanMessage(`,${' '.repeat(40000)}x`)).toBe(',')
  expect(performance.now() - t0 < 250).toBe(true)
  expect(retryAfterHintMs(`retry-after 1${'0'.repeat(306)}`)).toBe(null)
})

test('cleanMessage strips ANSI escapes, control chars and echoed auth credentials', () => {
  const auth = `${'Bear'}er ${'a'.repeat(16)}`
  const key = `${'s'}k-${'x'.repeat(16)}`
  const raw = `\x1b[31mrate_limit\x1b[0m failed\r\nwith ${auth} and ${key}`
  expect(cleanMessage(raw)).toBe('failed with [redacted] and [redacted]')
  expect(sanitizeLabel('Design\n\x1b[31mpass\x1b[0m\t1')).toBe('Design pass 1')
})

test('parseAgentFailure ignores embedded text and multi-line labels', () => {
  expect(parseAgentFailure('Log output:\nAgent "Exploit" failed: Overloaded')).toBe(null)
  expect(parseAgentFailure('Agent "line1\nline2" failed: Overloaded')).toBe(null)
  expect(parseAgentFailure(`Agent "${'a'.repeat(201)}" failed: Overloaded`)).toBe(null)
})

test('cappedRecord bounds entries while preserving the kept key', () => {
  const input: Record<string, number> = { main: 0, a: 1, b: 2, c: 3, d: 4 }
  expect(cappedRecord(input, 3, 'main')).toEqual({ main: 0, c: 3, d: 4 })
})

test('a dropped connection is its own cause, whatever kind the failure carries', () => {
  expect(causeFromText('Connection error.')).toBe('network')
  expect(causeFromText('TypeError: fetch failed (ECONNRESET)')).toBe('network')
  expect(causeFromText('Request timed out')).toBe('network')
  expect(causeFromText('HTTP 429 too many requests, connection closed')).toBe('rate_limit')
  expect(classifyFailure({ kind: 'unknown', details: 'getaddrinfo ENOTFOUND api.anthropic.com' })).toEqual({ kind: 'retry', cause: 'network' })
  expect(classifyFailure({ kind: 'unknown', details: 'something odd' })).toEqual({ kind: 'retry', cause: 'unknown' })
})
