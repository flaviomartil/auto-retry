import type { Register } from 'claude-code'

import { isLocalCommand, localZone, loopOf } from './retry-core'
import {
  PANE,
  PLUGIN,
  aborted,
  answered,
  bindOptions,
  cancelAll,
  command,
  failed,
  markInterrupt,
  notice,
  otherPluginPrompt,
  personPrompt,
  recordStop,
  resume,
  restored,
  retryNow,
  sessionEnded,
  setOn,
  snapshot,
  turnStarted,
} from './retry-runtime'
import { paneModel, rowLines } from './retry-view'

function commandNameOf(text: string, commandName: string | undefined): string | undefined {
  if (commandName !== undefined) return commandName
  const trimmed = text.trimStart()
  if (!trimmed.startsWith('/')) return undefined
  return trimmed.slice(1).split(/\s+/)[0]
}

function startsModelTurn(text: string, commandName: string | undefined): boolean {
  const name = commandNameOf(text, commandName)
  if (name === undefined) return true
  return name !== 'clear' && !isLocalCommand(name)
}

export const register: Register = (on, options) => {
  bindOptions(options)

  on('session.start', async ($, e, next) => {
    await resume($).catch(() => undefined)
    await $.command.register({
      name: 'retry',
      description: 'Auto-retry: status, cancel, now, on, off, open, demo [seconds]',
    }).catch(() => undefined)

    return next(e)
  }).catch(($, e, next) => next(e))

  on('classic.SessionStart', async ($, e, next) => {
    void restored($, e.source).catch(() => undefined)

    return next(e)
  }).catch(($, e, next) => next(e))

  on('session.end', async ($, e, next) => {
    void sessionEnded($, e.reason).catch(() => undefined)

    return next(e)
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'retry' }, async ($, e) => {
    const text = await command($, e.args).catch(() => 'Auto-retry could not run that command.')

    return { text }
  }).catch(($, e, next) => next(e))

  on('turn.start', async ($, e, next) => {
    await turnStarted($, e.agentId ?? null, e.turnId).catch(() => undefined)

    return next(e)
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    const loop = loopOf(e.agentId ?? null)
    if (e.reason === 'error') {
      void failed($, { loop, label: null, turnId: e.turnId, kind: null, details: '', turnReason: 'error', source: 'turn' }).catch(() => undefined)
    } else if (e.reason === 'refusal') {
      void failed($, { loop, label: null, turnId: e.turnId, kind: null, details: '', turnReason: 'refusal', source: 'turn' }).catch(() => undefined)
    } else if (e.reason === 'answer') {
      void answered($, loop, e.turnId).catch(() => undefined)
    } else if (e.reason === 'aborted') {
      void aborted($, e.turnId).catch(() => undefined)
    }

    return next(e)
  }).catch(($, e, next) => next(e))

  on('classic.StopFailure', async ($, e, next) => {
    void recordStop($, {
      agentId: e.agent_id ?? null,
      kind: e.error,
      details: e.error_details ?? e.error,
    }).catch(() => undefined)

    return next(e)
  }).catch(($, e, next) => next(e))

  on('turn.abort', async ($, e, next) => {
    void aborted($, e.turnId).catch(() => undefined)

    return next(e)
  }).catch(($, e, next) => next(e))

  on('prompt.submit', async ($, e, next) => {
    const origin = e.origin
    if (origin.kind === 'plugin') {
      if (origin.name !== PLUGIN) {
        markInterrupt(false)
        void otherPluginPrompt($, origin.name).catch(() => undefined)
      }
    } else if (origin.kind === 'task-notification') {
      void notice($, e.text).catch(() => undefined)
    } else if (e.isMeta !== true && (origin.kind === 'composer' || origin.kind === 'bridge' || origin.kind === 'sdk')) {
      if (startsModelTurn(e.text, e.command?.name)) {
        markInterrupt(true)
        void personPrompt($).catch(() => undefined)
      }
    }

    return next(e)
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const snap = await snapshot($)
    if (snap.waits.length === 0 && snap.demo === null) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    const lines = rowLines({ waits: snap.waits, demo: snap.demo, now: snap.now, columns: e.props.bodyColumns })
    const cancel = <Button key="cancel" label="Cancel" onPress={() => void cancelAll($, 'cancelled by you', true)} />

    if (lines.length === 1) {
      return (
        <Box flexDirection="row">
          <Text bold>{lines[0] ?? ''}</Text>
          {cancel}
        </Box>
      )
    }
    return (
      <Box flexDirection="column">
        {lines.map((line, index) => <Text key={`row-${index}`} bold={index === 0}>{line}</Text>)}
        <Box flexDirection="row">{cancel}</Box>
      </Box>
    )
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Progress, Text } = $.ui.resolve(e)
    const snap = await snapshot($)
    const model = paneModel({
      waits: snap.waits,
      demo: snap.demo,
      now: snap.now,
      isOn: snap.isOn,
      timeline: snap.timeline,
      zone: snap.waits[0]?.zone ?? localZone(),
    })

    return (
      <Box flexDirection="column">
        <Text bold>{model.headline}</Text>
        {model.isWaiting && <Text bold>{model.countdown}</Text>}
        {model.isWaiting && <Progress label="next try" value={model.progress} max={1} valueText={model.progressText} />}
        {model.cause !== '' && <Text>{`Cause: ${model.cause}`}</Text>}
        {model.message !== '' && <Text dimColor>{model.message}</Text>}
        {model.resetLine !== '' && <Text>{model.resetLine}</Text>}
        {model.agentLines.map((line, index) => <Text key={`agent-${index}`}>{line}</Text>)}
        {model.attemptLine !== '' && <Text dimColor>{model.attemptLine}</Text>}
        {model.entries.map((entry, index) => (
          <Text key={`entry-${index}`} color={entry.color} dimColor={entry.state === 'cancelled' || entry.state === 'superseded'}>
            {entry.text}
          </Text>
        ))}
        <Box flexDirection="row">
          {model.isWaiting && <Button key="now" label="Retry now" onPress={() => void retryNow($)} />}
          {model.isWaiting && <Button key="cancel" label="Cancel" onPress={() => void cancelAll($, 'cancelled by you', true)} />}
          <Button key="pause" label={snap.isOn ? 'Pause auto-retry' : 'Resume auto-retry'} onPress={() => void setOn($, !snap.isOn)} />
        </Box>
      </Box>
    )
  }).catch(($, e, next) => next(e))
}
