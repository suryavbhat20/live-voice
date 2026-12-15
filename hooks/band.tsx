/**
 * The row above the prompt: whether live voice hears the person right now.
 *
 * The listener reports the microphone's level a few times a second; the row
 * shows it as a small meter, and says when a turn is being heard, when its
 * words are being worked out, and when Claude is speaking. Two buttons sit
 * beside it: Mute turns the microphone off while Claude keeps speaking, and
 * Stop, shown while Claude speaks, cuts its voice.
 */
import { read } from 'claude-code'
import type { On } from 'claude-code'

import type { LiveMic, LiveStatus } from '../types'

// The engine wants a value's reference written in the file that reads it.
const ENABLED = { plugin: 'live-voice', key: 'enabled' } as const
const STATUS = { plugin: 'live-voice', key: 'status' } as const
const MIC = { plugin: 'live-voice', key: 'mic' } as const

const STEPS = '▁▂▃▄▅▆▇█'

/** The meter's bars for the last levels heard, each a step from 0 to 7. */
export const barsOf = (levels: readonly number[]): string =>
  levels.map(level => STEPS[Math.max(0, Math.min(7, Math.round(level)))]).join('')

/** What the row says; undefined while live voice is off. */
export function bandLine(isOn: boolean, status: LiveStatus, mic: LiveMic): { text: string; isQuiet: boolean } | undefined {
  if (!isOn) return undefined
  if (mic.state === 'hearing') return { text: `🎙 Hearing you  ${mic.bars}`, isQuiet: false }
  if (mic.state === 'transcribing') return { text: '🎙 Got it, working out your words', isQuiet: false }
  if (status === 'speaking') return { text: '🔊 Claude is speaking', isQuiet: false }
  if (mic.state === 'muted') return { text: '🎙 Microphone is muted', isQuiet: true }
  if (mic.state === 'starting') return { text: '🎙 Microphone is starting', isQuiet: true }
  if (mic.state === 'off') return { text: '🎙 Microphone is off: /live on starts it', isQuiet: true }
  return { text: `🎙 Listening  ${mic.bars}`, isQuiet: true }
}

/** What the row's buttons do; the speaker lives in the module that adds the row. */
export type BandActions = { setMuted: (isMuted: boolean) => void; stopSpeech: () => void }

export function addBand(on: On, actions: BandActions): void {
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const status = (await read($, STATUS)) ?? 'off'
    const mic = (await read($, MIC)) ?? { state: 'off', bars: '' }
    const line = bandLine((await read($, ENABLED)) === true, status, mic)
    if (line === undefined || e.props.hasSurvey) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    const isMuted = mic.state === 'muted'
    return (
      <Box gap={2}>
        <Text dimColor={line.isQuiet}>{line.text}</Text>
        {status === 'speaking' && <Button key="stop" label="Stop" onPress={() => actions.stopSpeech()} />}
        {mic.state !== 'off' && <Button key="mute" label={isMuted ? 'Unmute' : 'Mute'} onPress={() => actions.setMuted(!isMuted)} />}
      </Box>
    )
  })
}
