import type { RetryDemo, RetryEntry, RetryEntryState, RetryWait } from '../types'
import { BUTTON_CELLS, attemptText, barText, capitalize, causeLabel, clockTime, fitText, fixedClock, percentText, whenLabel, windowLabel } from './retry-core'

export type ViewInput = {
  waits: readonly RetryWait[]
  demo: RetryDemo | null
  now: number
}

export type TimelineLine = { text: string; state: RetryEntryState; color: string }

export type PaneModel = {
  isWaiting: boolean
  headline: string
  countdown: string
  progress: number
  progressText: string
  cause: string
  message: string
  resetLine: string
  attemptLine: string
  agentLines: string[]
  entries: TimelineLine[]
}

export function orderWaits(waits: readonly RetryWait[]): RetryWait[] {
  return [...waits].sort((a, b) => {
    if (a.agentId === null && b.agentId !== null) return -1
    if (a.agentId !== null && b.agentId === null) return 1
    return a.dueAt - b.dueAt
  })
}

export function progressOf(w: RetryWait, now: number): number {
  const total = Math.max(1, w.dueAt - w.armedAt)
  return Math.min(1, Math.max(0, (now - w.armedAt) / total))
}

export function demoProgress(d: RetryDemo, now: number): number {
  const total = Math.max(1, d.dueAt - d.armedAt)
  return Math.min(1, Math.max(0, (now - d.armedAt) / total))
}

export function headlineOf(w: RetryWait, now: number): string {
  if (w.untilAt !== null) {
    const scope = w.modelScope === null ? '' : `${capitalize(w.modelScope)} `
    return `${scope}${windowLabel(w.windowName)} reached · back at ${whenLabel(w.untilAt, now, w.zone)}`
  }
  return `${causeLabel(w.cause, null)} · retrying`
}

function joinCells(parts: readonly string[]): string {
  return parts.filter(part => part !== '').join('  ')
}

function fitRow(head: string, tail: string, width: number): string[] {
  if (head.length + 2 + tail.length <= width) return [`${head}  ${tail}`]
  return [fitText(head, width), fitText(tail, width)]
}

export function rowLines(input: ViewInput & { columns: number }): string[] {
  const cols = Number.isFinite(input.columns) ? input.columns : 80
  const available = Math.max(20, cols - BUTTON_CELLS)
  const chosen = orderWaits(input.waits)[0]
  if (chosen !== undefined) {
    const prefix = chosen.agentId === null ? '' : `Subagent ${chosen.label}: `
    const more = input.waits.length > 1 ? ` · ${input.waits.length} waiting` : ''
    const head = `${prefix}${headlineOf(chosen, input.now)}${more}`
    const progress = progressOf(chosen, input.now)
    const tail = joinCells([fixedClock(chosen.dueAt - input.now), barText(progress, 6), percentText(progress), attemptText(chosen.attempt, chosen.of)])
    return fitRow(head, tail, available)
  }
  if (input.demo !== null) {
    const progress = demoProgress(input.demo, input.now)
    const head = 'Demo · nothing is sent to the model'
    const tail = joinCells([fixedClock(input.demo.dueAt - input.now), barText(progress, 6), percentText(progress)])
    return fitRow(head, tail, available)
  }
  return []
}

export function statusLineOf(input: ViewInput): string | undefined {
  const chosen = orderWaits(input.waits)[0]
  if (chosen !== undefined) return `auto-retry · ${headlineOf(chosen, input.now)} · ${fixedClock(chosen.dueAt - input.now)}`
  if (input.demo !== null) return `auto-retry demo · ${fixedClock(input.demo.dueAt - input.now)}`
  return undefined
}

export function summaryOf(input: ViewInput): string {
  if (input.waits.length === 0) {
    return input.demo === null ? '✓ Nothing is waiting. Auto-retry is on.' : `Demo running, back in ${fixedClock(input.demo.dueAt - input.now)}. Nothing is sent.`
  }
  const parts = orderWaits(input.waits).map(w => {
    const who = w.agentId === null ? '' : `Subagent ${w.label}: `
    return `${who}${headlineOf(w, input.now)}, back in ${fixedClock(w.dueAt - input.now)}`
  })
  return `Waiting to retry: ${parts.join('; ')}.`
}

function glyphOf(state: RetryEntryState): string {
  if (state === 'waiting') return '◌'
  if (state === 'resumed') return '✓'
  if (state === 'gave_up') return '✗'
  if (state === 'cancelled') return '⏸'
  if (state === 'superseded') return '↷'
  if (state === 'not_sent') return '!'
  return '○'
}

function colorOf(state: RetryEntryState): string {
  if (state === 'waiting') return 'warning'
  if (state === 'resumed') return 'success'
  if (state === 'gave_up' || state === 'not_sent') return 'error'
  return 'subtle'
}

export function timelineLines(entries: readonly RetryEntry[], zone: string, limit: number): TimelineLine[] {
  return entries.slice(-limit).reverse().map(entry => ({
    state: entry.state,
    color: colorOf(entry.state),
    text: `${glyphOf(entry.state)} ${joinCells([clockTime(entry.at, zone), entry.label, entry.cause, attemptText(entry.attempt, entry.of), entry.outcome])}`,
  }))
}

export function paneModel(input: ViewInput & { isOn: boolean; timeline: readonly RetryEntry[]; zone: string }): PaneModel {
  const entries = timelineLines(input.timeline, input.zone, 6)
  const ordered = orderWaits(input.waits)
  const chosen = ordered[0]
  const agentLines = ordered.filter(w => w.agentId !== null).map(w => `Subagent ${w.label}: ${headlineOf(w, input.now)}, back in ${fixedClock(w.dueAt - input.now)}`)
  if (chosen === undefined) {
    if (input.demo !== null) {
      const progress = demoProgress(input.demo, input.now)
      return {
        isWaiting: true,
        headline: 'Demo: nothing is sent to the model',
        countdown: fixedClock(input.demo.dueAt - input.now),
        progress,
        progressText: percentText(progress),
        cause: 'A simulated wait to show the screen',
        message: '',
        resetLine: '',
        attemptLine: '',
        agentLines: [],
        entries,
      }
    }
    return {
      isWaiting: false,
      headline: input.isOn ? '✓ Nothing is waiting. Auto-retry is on.' : '⏸ Auto-retry is paused. Turn it on with /retry on.',
      countdown: '',
      progress: 0,
      progressText: '',
      cause: '',
      message: '',
      resetLine: '',
      attemptLine: '',
      agentLines: [],
      entries,
    }
  }
  const progress = progressOf(chosen, input.now)
  return {
    isWaiting: true,
    headline: chosen.agentId === null ? 'Waiting to retry' : `Waiting to retry: subagent ${chosen.label}`,
    countdown: fixedClock(chosen.dueAt - input.now),
    progress,
    progressText: percentText(progress),
    cause: chosen.untilAt !== null ? windowLabel(chosen.windowName) : causeLabel(chosen.cause, chosen.status),
    message: chosen.message,
    resetLine: chosen.untilAt !== null ? `Back at ${whenLabel(chosen.untilAt, input.now, chosen.zone)} (${chosen.zone})` : '',
    attemptLine: attemptText(chosen.attempt, chosen.of),
    agentLines,
    entries,
  }
}

