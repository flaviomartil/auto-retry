export type RetryCause = 'rate_limit' | 'overloaded' | 'server_error' | 'network' | 'unknown'

export type RetryWait = {
  loop: string
  agentId: string | null
  label: string
  token: string
  entryId: string
  armedAt: number
  dueAt: number
  waitMs: number
  cause: RetryCause
  kind: string
  status: number | null
  message: string
  windowName: string | null
  untilAt: number | null
  modelScope: string | null
  attempt: number
  of: number
  zone: string
  restart: boolean
  agents: RetryWait[]
}

export type RetryIncident = {
  loop: string
  label: string
  startedAt: number
  attempts: number
  waitedMs: number
  resends: number
}

export type RetryDeferred = {
  loop: string
  turnId: string | null
  at: number
}

export type RetryEntryState =
  | 'waiting'
  | 'resumed'
  | 'cancelled'
  | 'gave_up'
  | 'superseded'
  | 'not_sent'

export type RetryEntry = {
  id: string
  at: number
  loop: string
  label: string
  cause: string
  attempt: number
  of: number
  waitMs: number
  state: RetryEntryState
  outcome: string
}

export type RetryDemo = {
  id: string
  entryId: string
  armedAt: number
  dueAt: number
}

declare module 'claude-code' {
  interface PluginState {
    'auto-retry': {
      waits: Shaped<Record<string, RetryWait>>
      incidents: Shaped<Record<string, RetryIncident>>
      deferred: Shaped<Record<string, RetryDeferred>>
      handled: Shaped<string[]>
      recent: Shaped<Record<string, number>>
      turns: Shaped<Record<string, string>>
      resumed: Shaped<Record<string, string>>
      timeline: Shaped<RetryEntry[]>
      demo: Shaped<RetryDemo | null>
      isOn: Shaped<boolean>
    }
  }
}
