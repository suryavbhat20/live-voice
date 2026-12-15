/**
 * The side chat pane: what the person said while Claude worked, and what the
 * side voice answered, kept apart from the main conversation.
 */
import { atom, read, update } from 'claude-code'
import type { EngineInterface, On } from 'claude-code'

import type { SideTalk } from '../types'

const PANE = 'live-voice-side'
const TITLE = 'Side chat'
// The engine wants a value's reference written in the file that reads it.
// Change the tag when SideTalk's fields change: it declines what an earlier version stored.
const talk = atom({ plugin: 'live-voice', key: 'sideChat' } as const, [], { shape: 'side-chat-1' })

/** Opens the pane. False where no surface draws panes now. */
export async function openSide($: EngineInterface): Promise<boolean> {
  return (await $.ui.open({ id: PANE, title: TITLE })).isPlaced
}

/** Adds one exchange to the side chat and opens its pane. False where no surface draws it. */
export async function showSide($: EngineInterface, one: SideTalk): Promise<boolean> {
  await update($, talk, list => [...list, one].slice(-50))
  return openSide($)
}

export function addSidePane(on: On): void {
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const list = await read($, talk)
    // An exchange takes four rows or more; the newest stay in view.
    const room = Math.max(1, Math.floor(((e.viewport?.rows ?? 24) - 2) / 4))
    return (
      <Box flexDirection="column">
        {list.length === 0 && <Text dimColor>Speak while Claude works: your words and the side voice's answer show here.</Text>}
        {list.slice(-room).map(one => (
          <Box flexDirection="column" marginBottom={1}>
            <Text dimColor>{`You: ${one.heard}`}</Text>
            <Text>{one.answer}</Text>
            {one.route === 'pass' && <Text dimColor>Handed to the main chat.</Text>}
          </Box>
        ))}
      </Box>
    )
  })
}
