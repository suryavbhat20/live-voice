/** What the speaker is doing now, as the status line shows it. */
export type LiveStatus = 'off' | 'idle' | 'speaking'

/** What the microphone is doing, and its last levels as a meter, for the row above the prompt. */
export type LiveMic = { state: 'off' | 'muted' | 'starting' | 'quiet' | 'hearing' | 'transcribing'; bars: string }

/** How much Claude says in a reply while live mode is on. */
export type LiveDetail = 'short' | 'long'

/** One spoken aside while Claude worked: what was heard, what the side voice said, where the words went. */
export type SideTalk = { heard: string; answer: string; route: 'say' | 'pass' }

declare module 'claude-code' {
  interface PluginState {
    'live-voice': {
      /** Whether replies are spoken aloud; survives a hot reload of the module. */
      enabled: boolean
      /** The speaker's state for the status line and a future pane. */
      status: LiveStatus
      /** The reply length the person picked; unset means short. */
      detail: LiveDetail
      /** What the model was last told in this conversation: the length in force, or that live mode is off. */
      told: LiveDetail | 'off'
      mic: LiveMic
      /** The side voice's model as picked with /live side in this session; unset means the option's. */
      side: string
      /** This session's spoken asides, for the side chat pane. */
      sideChat: Shaped<SideTalk[]>
    }
  }
}
