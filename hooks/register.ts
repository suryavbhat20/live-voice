/**
 * live-voice: a hands-free spoken conversation. It speaks Claude's replies
 * aloud through a local Pocket TTS server, sentence by sentence as they
 * stream, and a listener process (local Whisper) sends what the person says
 * as the next prompt; speaking over Claude stops it and its running turn.
 *
 * `/live on` turns it on, `/live off` turns it off, `/live stop` cuts the
 * current speech, `/live test` speaks one sentence, `/live status` says what
 * is going on. Typing a new prompt stops the speech; stopping Claude's turn
 * (the stop button or Esc) turns live mode off.
 *
 * Pipeline: a `turn.step` hook watches the model's text chunks, a Sentencer
 * cuts them into plain sentences, and a speaker built in `session.start`
 * hands each sentence to a player process that stays open for the whole live
 * session (`player/player.py`). The player fetches the sentence from Pocket TTS
 * and plays it while it arrives, and fetches the next one while the current
 * one plays.
 *
 * Speech recognition mishears, so in a turn that began with a spoken request
 * a `tool.check` hook holds any step that cannot be undone for a click.
 */
import type { Register } from 'claude-code'

import type { LiveDetail, LiveMic, LiveStatus } from '../types'
import { addBand, barsOf } from './band'
import { riskOf } from './guard'
import { describeCall, handedOn, isBareStop, isLiveOff, readSide, sideBrief, sideNote, sideRules, sideShown } from './side'
import { addSidePane, openSide, showSide } from './sidepane'
import type { SideRoute } from './side'
import { Sentencer, novelWords } from './text'

const ENABLED = { plugin: 'live-voice', key: 'enabled' } as const
const STATUS = { plugin: 'live-voice', key: 'status' } as const
const DETAIL = { plugin: 'live-voice', key: 'detail' } as const
const TOLD = { plugin: 'live-voice', key: 'told' } as const
const MIC = { plugin: 'live-voice', key: 'mic' } as const
const SIDE = { plugin: 'live-voice', key: 'side' } as const

const LENGTH: Record<LiveDetail, string> = {
  short: 'Keep replies very short: one or two sentences, and more only when the user asks for detail.',
  long: 'Answer in full when the user asks for information: as many short sentences as it takes, the main point first.',
}

const STYLE_OFF = 'Live voice mode is off: the user is reading again. Write as you normally would.'

const spokenStyle = (detail: LiveDetail): string => [
  'Live voice mode is on: the user is listening, not reading. Each sentence of',
  'your visible reply is read aloud by a text-to-speech engine as soon as it is',
  'complete, in a spoken brainstorming conversation.',
  'Write the way you would talk: short plain sentences, everyday words, one',
  'idea at a time. No markdown at all: no headers, bullet lists, tables, bold,',
  'emojis or links. No code blocks unless the user explicitly asks for code;',
  'describe code in words instead. Say numbers, symbols, file names and',
  'abbreviations the way you would say them out loud.',
  LENGTH[detail],
  'Ask one question at a time when you need something.',
  'Tools are still fine; say in a short sentence what you are about to do.',
  "The user's messages come from speech recognition and may have misheard",
  'words; read them generously and ask when something is unclear.',
  'A step that deletes, sends or publishes something waits for the user to',
  'click on screen when the request was spoken: say so, and do not retry it.',
].join(' ')

/** How long after a sentence ends the microphone may still hear its echo. */
const ECHO_TAIL_MS = 1000
/** How long a spoken sentence is kept: the listener reports a turn seconds after hearing it. */
const SPOKEN_KEPT_MS = 60000
/** How many of the microphone's last levels the meter shows. */
const METER_WIDTH = 12

/** One line the listener prints. */
type ListenerMessage = { type?: string; text?: string; start?: number; end?: number; state?: string; level?: number; device?: string }

/** What turns the microphone's audio into words: Whisper on this machine, or a hosted model. */
type Hearing = 'local' | 'cloud'

const asString =(value: unknown, fallback: string): string =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback

/** What the hooks ask of the speaker the `session.start` hook builds. */
/** A sentence the player is fetching or has fetched, by its number there. */
type Prepared = { text: string; id: number }
/** How a sentence's playing ended: to its end, cut, or not at all. */
type Played = { cut?: boolean; error?: string }

type Speaker = {
  enqueue: (sentence: string) => void
  cancel: () => void
  /** Changes each time speech is cut, so a reply being streamed can tell it was. */
  mark: () => number
  setTurn: (turnId: string | undefined, text?: string) => void
  currentTurn: () => string | undefined
  setEnabled: (isOn: boolean) => Promise<void>
  /** The row's Mute button: the microphone goes off and Claude keeps speaking. */
  setMuted: (isMuted: boolean) => void
  /** Which model hears the microphone; `setHearing` answers what is missing for it, if anything. */
  hearing: () => Hearing
  setHearing: (wanted: Hearing) => Promise<string | undefined>
  tellModel: () => Promise<void>
  serverIsUp: () => Promise<boolean>
  describe: (isOn: boolean, detail: LiveDetail, side: string) => string
}

export const register: Register = (on, options) => {
  const ttsUrl = asString(options.ttsUrl, 'http://localhost:8000/tts')
  const voice = asString(options.voice, 'alba')
  const whisperModel = asString(options.whisperModel, 'base.en')
  const sideModel = asString(options.sideModel, 'haiku')
  const transcriber: Hearing = options.transcriber === 'cloud' ? 'cloud' : 'local'
  const startOn = options.startOn === true
  const minChars = typeof options.minChars === 'number' ? options.minChars : 16
  const healthUrl = `${ttsUrl.replace(/\/tts\/?$/, '')}/health`

  addSidePane(on)

  let speaker: Speaker | undefined
  addBand(on, { setMuted: isMuted => speaker?.setMuted(isMuted), stopSpeech: () => speaker?.cancel() })
  // Whether the next main turn, and the running one, began with a spoken request.
  let isNextTurnSpoken = false
  let isTurnSpoken = false
  let heldCount = 0
  let lastHeld: string | undefined
  // The main conversation's tool calls under way, for the side voice to name.
  const running = new Set<{ what: string }>()

  on('session.start', async ($, e, next) => {
    // The speaker's own state. A hot reload starts it over; the on/off switch
    // lives in `$.state` and survives.
    let queue: string[] = []
    // The side voice's sentences: said before the working side's waiting ones.
    let urgent: (string | Prepared)[] = []
    let generation = 0
    let isRunning = false
    // The running main turn, which an interruption aborts.
    let turnId: string | undefined
    // What this turn has said aloud so far, for the interruption note.
    let heardThisTurn: string[] = []
    // Sentences sent to the speakers lately and when each played, to recognise their echo.
    let recentSpoken: { text: string; from: number; to: number }[] = []
    // The sentence at the speakers now, by its number at the player.
    let playing: number | undefined
    // The person's voice, heard over Claude's: speech waits from its first
    // loud sound until the listener says what the words were.
    let hold: { over: Promise<void>; end: () => void; didCut: boolean } | undefined
    // A cut that turned out to hold no words: no more of them in this run of speech.
    let isHoldOff = false
    // /live hear, kept across sessions; unset means the option's.
    const kept = await $.store.get('hearing').catch(() => undefined)
    let hearing: Hearing = kept === 'local' || kept === 'cloud' ? kept : transcriber
    let listener: ReturnType<typeof $.process.spawn> | undefined
    // The row's Mute button stopped the listener; live mode is still on.
    let isMuted = false
    // Where the listener says local Whisper runs, for /live status.
    let whisperOn = ''
    let lastError = ''
    // The player: one process for the whole live session. It fetches each
    // sentence from the speech server and plays it while it arrives, on a sound
    // device it keeps open. (A player started per sentence spent two seconds
    // before any sound: its own start, then the sound device's.)
    type PlayerToken = Awaited<ReturnType<typeof $.process.open>>['token']
    let playerOpening: Promise<PlayerToken | undefined> | undefined
    // What the player is told goes out in the order it was said.
    let playerSends: Promise<unknown> = Promise.resolve()
    let sentenceSeq = 0
    const ended = new Map<number, (how: Played) => void>()
    let spokenCount = 0
    // Side talk of the running turn, which the conversation may not hold yet.
    let sideLog: string[] = []
    let sideCount = 0
    // The request the running turn began with, for the side voice's brief.
    let task = ''
    // The microphone's last levels, for the meter above the prompt.
    let levels: number[] = []

    const isEnabled = async (): Promise<boolean> => (await $.state.get(ENABLED)).value === true

    const setTurn = (id: string | undefined, text = ''): void => {
      turnId = id
      if (id !== undefined) {
        heardThisTurn = []
        sideLog = []
        task = text
      }
    }

    const setStatus = async (status: LiveStatus): Promise<void> => {
      await $.state.set(STATUS, status).catch(() => undefined)
      $.ui.status(
        status === 'off' ? undefined : status === 'speaking' ? '🔊 live: speaking' : '🎙 live',
      )
    }

    const setMic = (state: LiveMic['state']): void => {
      levels = []
      void $.state.set(MIC, { state, bars: '' }).catch(() => undefined)
    }

    const onMic = (message: ListenerMessage): void => {
      levels = [...levels, typeof message.level === 'number' ? message.level : 0].slice(-METER_WIDTH)
      const state = message.state === 'hearing' || message.state === 'transcribing' ? message.state : 'quiet'
      void $.state.set(MIC, { state, bars: barsOf(levels) }).catch(() => undefined)
    }

    const cancel = (): void => {
      generation += 1
      queue = []
      urgent = []
      void tellPlayer({ reset: true })
      releaseSpeech(true)
    }

    /** The listener heard the person's voice, loud and clear: stop talking at once. */
    const holdSpeech = (): void => {
      if (hold !== undefined || isHoldOff) return
      let end = (): void => undefined
      const over = new Promise<void>(resolve => {
        end = resolve
      })
      hold = { over, end, didCut: playing !== undefined }
      if (playing !== undefined) void tellPlayer({ stop: true })
    }

    /** The turn that held the speech is over: `isPerson` says whether it had the person's words in it. */
    const releaseSpeech = (isPerson: boolean): void => {
      const ended = hold
      hold = undefined
      if (ended === undefined) return
      if (ended.didCut && !isPerson) isHoldOff = true
      ended.end()
    }
    const holding = (): typeof hold => hold

    // The system prompt a conversation was sent stays as sent, so a change made
    // part-way (on, off, another reply length) reaches the model as a note.
    const tellModel = async (): Promise<void> => {
      const wanted = (await isEnabled()) ? ((await $.state.get(DETAIL)).value ?? 'short') : 'off'
      if (((await $.state.get(TOLD)).value ?? 'off') === wanted) return
      await $.state.set(TOLD, wanted)
      const text = wanted === 'off' ? STYLE_OFF : spokenStyle(wanted)
      await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } }).catch(() => undefined)
    }

    const setEnabled = async (isOn: boolean): Promise<void> => {
      isMuted = false
      await $.state.set(ENABLED, isOn)
      if (!isOn) cancel()
      await setStatus(isOn ? 'idle' : 'off')
      if (isOn) {
        startListening()
        startPlayer()
      } else {
        stopListening()
        stopPlayer()
      }
      await tellModel()
    }

    /** Asks the side voice where the person's words go while the main turn works. */
    const askSide = async (heard: string, said: string): Promise<{ route: SideRoute; text: string }> => {
      const detail = (await $.state.get(DETAIL)).value ?? 'short'
      const reply = await $.model
        .complete({
          // A small model and a few lines: reading the whole conversation for each
          // spoken aside cost its length in tokens, and seconds of waiting.
          model: (await $.state.get(SIDE)).value ?? sideModel,
          system: sideRules(LENGTH[detail]),
          prompt: sideBrief({ heard, task, running: [...running].map(call => call.what), said, earlier: sideLog }),
          effort: 'low',
          timeoutMs: 8000,
        })
        .catch(() => undefined)
      // No answer: the words still reach the working side, and nothing is stopped.
      if (reply === undefined || !reply.isAnswered) return { route: 'pass', text: 'Okay.' }
      return readSide(reply.text)
    }

    const onListenerLine = async (message: ListenerMessage): Promise<void> => {
      if (message.type === 'ready') {
        whisperOn = message.device === 'gpu' ? ' on the graphics card' : message.device === 'cpu' ? ' on the processor' : ''
        $.ui.toast('live-voice: listening. Just talk.')
        setMic('quiet')
      }
      if (message.type !== 'text' || typeof message.text !== 'string') return
      let isPerson = false
      try {
        // An empty text ends a turn that held speech and had no words in it.
        isPerson = message.text !== '' && (await onHeard(message.text, message))
      } finally {
        releaseSpeech(isPerson)
      }
    }

    /** Acts on one spoken turn; false when it was not the person speaking to Claude. */
    const onHeard = async (heard: string, message: ListenerMessage): Promise<boolean> => {
      const now = Date.now()
      const start = typeof message.start === 'number' ? message.start : now
      const end = typeof message.end === 'number' ? message.end : now
      recentSpoken = recentSpoken.filter(entry => now - entry.to < SPOKEN_KEPT_MS)
      // Only a sentence that played while this was heard can be its echo.
      const playing = recentSpoken.filter(entry => end > entry.from && start < entry.to + ECHO_TAIL_MS)
      const { novel, total } = novelWords(heard, playing.map(entry => entry.text))
      // "Stop" alone is acted on, even over Claude's voice, unless Claude was saying it.
      const isStop = isBareStop(heard) && novel.length === total
      // Mostly words Claude was saying: its own voice from the speakers.
      if (playing.length > 0 && !isStop && novel.length < Math.max(2, total * 0.4)) return false
      // Turning live mode off by voice asks no model and stops no work.
      if (isLiveOff(heard)) {
        await setEnabled(false)
        $.ui.toast('live-voice: off, as you asked by voice. /live on starts it again.')
        return true
      }
      const isClaudesTurn = turnId !== undefined || isRunning
      if (!isClaudesTurn) {
        isNextTurnSpoken = true
        releaseSpeech(true)
        await $.prompt.submit({ text: heard })
        return true
      }
      // An interruption: a cough or one stray word is not enough.
      if (novel.length < 2 && !isStop) return false
      const said = heardThisTurn.join(' ')
      // The work goes on unless the person asks for it to stop: a side voice
      // answers them, and hands on what is meant for the working side. What the
      // working side has yet to say aloud is kept: the aside goes ahead of it.
      if (turnId !== undefined && !isStop) {
        const side = await askSide(heard, said)
        if (side.route !== 'stop') {
          const sentencer = new Sentencer(minChars)
          for (const sentence of [...sentencer.push(side.text), ...sentencer.flush()]) enqueueFirst(sentence)
          // The answer is said first, then the sentence the person spoke over, from its start.
          releaseSpeech(true)
          sideLog.push(`User: ${heard}`, `You: ${side.text}`)
          sideCount += 1
          // The exchange shows in the side chat pane; where no surface draws panes,
          // as a notice in the transcript. The model reads neither.
          const shown = sideShown(heard, side.text)
          void showSide($, { heard, answer: side.text, route: side.route })
            .catch(() => false)
            .then(isPlaced =>
              isPlaced ? undefined : $.session.append({ message: { type: 'system', content: [{ type: 'text', text: shown }] } }),
            )
            .catch(() => undefined)
          if (side.route === 'pass') {
            // Spoken words now steer this turn, so the safety guard applies to it.
            isNextTurnSpoken = true
            isTurnSpoken = true
            void $.prompt.submit({ text: handedOn(heard, side.text), wait: false }).catch(() => undefined)
          } else {
            const text = sideNote(heard, side.text)
            await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } }).catch(() => undefined)
          }
          return true
        }
      }
      cancel()
      const interrupted = turnId
      turnId = undefined
      if (interrupted !== undefined) await $.turn.abort({ turnId: interrupted }).catch(() => undefined)
      const note =
        said === ''
          ? '[The user interrupted you by voice before you said anything aloud.]'
          : `[The user interrupted you by voice. They had heard you say: "${said}"]`
      isNextTurnSpoken = true
      await $.prompt.submit({ text: `${note}\n${heard}` })
      return true
    }

    /** Starts the microphone listener (local Whisper) for as long as live mode is on. */
    const startListening = (): void => {
      if (listener !== undefined) return
      const child = $.process.spawn({
        argv: [
          'uv', 'run', '-q', '--script', `${$.plugin.root}/listener/listener.py`, '--model', whisperModel, '--stt', hearing,
        ],
      })
      listener = child
      setMic('starting')
      void (async () => {
        let pending = ''
        let stderrTail = ''
        // What was heard is handled in order; the meter does not wait behind it.
        let heard: Promise<void> = Promise.resolve()
        let exitCode: number | null | undefined
        try {
          const pieces = child[Symbol.asyncIterator]()
          for (;;) {
            const step = await pieces.next()
            if (step.done) {
              exitCode = step.value?.code
              break
            }
            const piece = step.value
            if (piece.stream === 'stderr') {
              stderrTail = (stderrTail + piece.text).slice(-400)
              continue
            }
            pending += piece.text
            let newline: number
            while ((newline = pending.indexOf('\n')) >= 0) {
              const line = pending.slice(0, newline).trim()
              pending = pending.slice(newline + 1)
              if (line === '') continue
              let message: ListenerMessage
              try {
                message = JSON.parse(line)
              } catch {
                continue
              }
              if (message.type === 'mic') onMic(message)
              else if (message.type === 'voice') holdSpeech()
              else if (message.type === 'error' && typeof message.text === 'string') {
                lastError = message.text
                $.ui.toast(`live-voice: ${lastError}`)
              } else heard = heard.then(() => onListenerLine(message)).catch(() => undefined)
            }
          }
        } catch (error) {
          stderrTail = error instanceof Error ? error.message : String(error)
        } finally {
          // No turn's end will come from this listener to free held speech.
          releaseSpeech(true)
          if (listener === child) {
            // It ended on its own, not by /live off.
            listener = undefined
            setMic('off')
            // A native crash leaves no message, only its exit code.
            const reason = stderrTail.trim().split('\n').pop() ?? ''
            const how = reason !== '' ? `: ${reason}` : exitCode == null ? '' : ` (exit code ${exitCode})`
            lastError = `the listener stopped${how}`
            try {
              $.ui.toast(`live-voice: ${lastError}. /live on starts it again.`)
            } catch {
              // the session is ending
            }
          }
        }
      })()
    }

    const stopListening = (): void => {
      const child = listener
      listener = undefined
      setMic('off')
      void child?.return(undefined as never).catch(() => undefined)
    }

    const setMuted = (wanted: boolean): void => {
      if (wanted === isMuted) return
      isMuted = wanted
      if (!wanted) return startListening()
      stopListening()
      setMic('muted')
    }

    const serverIsUp = async (): Promise<boolean> => {
      const ran = await $.process
        .run(['curl', '-sS', '--fail', '--max-time', '3', healthUrl], { timeoutMs: 5000 })
        .catch(() => undefined)
      return ran?.exitCode === 0
    }

    const tellPlayer = (message: Record<string, unknown>): Promise<boolean> => {
      const opening = playerOpening
      const sent = playerSends
        .then(async () => {
          const token = await opening
          if (token === undefined) return false
          await $.process.send({ token, text: `${JSON.stringify(message)}\n` })
          return true
        })
        .catch(() => false)
      playerSends = sent
      return sent
    }

    const onPlayerLine = (line: string): void => {
      let message: { type?: string; id?: number; cut?: boolean; error?: string }
      try {
        message = JSON.parse(line)
      } catch {
        return
      }
      if (message.type !== 'end' || typeof message.id !== 'number') return
      const end = ended.get(message.id)
      ended.delete(message.id)
      end?.(typeof message.error === 'string' ? { error: message.error } : message.cut === true ? { cut: true } : {})
    }

    /** Starts the player for as long as live mode is on. */
    const startPlayer = (): void => {
      if (playerOpening !== undefined) return
      const opening = $.process
        .open({
          argv: ['uv', 'run', '-q', '--script', `${$.plugin.root}/player/player.py`, '--url', ttsUrl, '--voice', voice],
        })
        .then(opened => opened.token)
        .catch((error: unknown) => {
          lastError = `the player did not start: ${error instanceof Error ? error.message : String(error)}`
          return undefined
        })
      playerOpening = opening
      void (async () => {
        const token = await opening
        let stderrTail = ''
        let exitCode: number | null | undefined
        try {
          let pending = ''
          while (token !== undefined) {
            const piece = await $.process.read({ token })
            if ('exit' in piece) {
              exitCode = piece.exit.code
              break
            }
            if (!('text' in piece)) continue
            if (piece.stream === 'stderr') {
              stderrTail = (stderrTail + piece.text).slice(-400)
              continue
            }
            pending += piece.text
            const lines = pending.split('\n')
            pending = lines.pop() ?? ''
            for (const line of lines) onPlayerLine(line)
          }
        } catch (error) {
          stderrTail = error instanceof Error ? error.message : String(error)
        } finally {
          const wasOurs = playerOpening === opening
          if (wasOurs) playerOpening = undefined
          if (wasOurs && token !== undefined) {
            // It ended on its own, not by /live off.
            const reason = stderrTail.trim().split('\n').pop() ?? ''
            const how = reason !== '' ? `: ${reason}` : exitCode == null ? '' : ` (exit code ${exitCode})`
            lastError = `the player stopped${how}`
            try {
              $.ui.toast(`live-voice: ${lastError}`)
            } catch {
              // the session is ending
            }
          }
          // Nothing more comes from this player: no sentence waits on it.
          const waiting = [...ended.values()]
          ended.clear()
          for (const end of waiting) end({ error: lastError })
        }
      })()
    }

    const stopPlayer = (): void => {
      const opening = playerOpening
      playerOpening = undefined
      void opening?.then(token => (token === undefined ? undefined : $.process.close({ token }))).catch(() => undefined)
    }

    /** Has the player start fetching a sentence; nothing is played yet. */
    const synthesize = (text: string): Prepared => {
      // Live mode started it; this starts it again after it died.
      startPlayer()
      sentenceSeq += 1
      void tellPlayer({ fetch: sentenceSeq, text })
      return { text, id: sentenceSeq }
    }

    /** Plays a fetched sentence, as far as it has arrived, to its end or until it is cut. */
    const play = async (id: number): Promise<Played> => {
      playing = id
      try {
        return await new Promise<Played>(resolve => {
          ended.set(id, resolve)
          void tellPlayer({ play: id }).then(isSent => {
            if (!isSent && ended.delete(id)) resolve({ error: lastError !== '' ? lastError : 'the player is not running' })
          })
        })
      } finally {
        playing = undefined
      }
    }

    const work = async (): Promise<void> => {
      isRunning = true
      await setStatus('speaking')
      try {
        let ahead: Prepared | undefined
        // A sentence of the working side that the person spoke over: said again from its start.
        let resume: Prepared | undefined
        for (;;) {
          const generationHere = generation
          const isUrgent = urgent.length > 0
          let current: Prepared | undefined
          if (isUrgent) {
            const first = urgent.shift() as string | Prepared
            current = typeof first === 'string' ? synthesize(first) : first
          } else if (resume !== undefined) {
            current = resume
            resume = undefined
          } else {
            // A sentence fetched ahead waits its turn behind the side voice.
            current = ahead ?? (queue.length > 0 ? synthesize(queue.shift() as string) : undefined)
            ahead = undefined
          }
          if (current === undefined) break
          const { text, id } = current
          if (ahead === undefined && urgent.length === 0 && queue.length > 0) ahead = synthesize(queue.shift() as string)
          let wasCut = false
          if (holding() === undefined) {
            heardThisTurn.push(text)
            const spoken = { text, from: Date.now(), to: Number.POSITIVE_INFINITY }
            recentSpoken.push(spoken)
            const how = await play(id)
            spoken.to = Date.now()
            if (generationHere !== generation) break
            if (how.error !== undefined) {
              heardThisTurn.pop()
              lastError = how.error
              $.ui.toast(`live-voice: synthesis failed: ${lastError}`)
              continue
            }
            if (how.cut !== true) spokenCount += 1
            // Said to its end, unless the person's voice cut it.
            if (holding()?.didCut !== true) continue
            wasCut = true
          }
          // The person is speaking: this sentence waits until they have been
          // heard out, and is then said from its start.
          await holding()?.over
          if (generationHere !== generation) break
          if (wasCut) heardThisTurn.pop()
          if (isUrgent) urgent.unshift(current)
          else resume = current
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
        $.ui.toast(`live-voice: ${lastError}`)
        queue = []
      } finally {
        isRunning = false
        if (queue.length > 0 || urgent.length > 0) void work().catch(() => undefined)
        else {
          isHoldOff = false
          // The session may be ending under us: a refused call here is fine.
          try {
            await setStatus((await isEnabled()) ? 'idle' : 'off')
          } catch {
            // nothing to do
          }
        }
      }
    }

    const enqueue = (sentence: string): void => {
      queue.push(sentence)
      if (!isRunning) void work().catch(() => undefined)
    }

    const enqueueFirst = (sentence: string): void => {
      urgent.push(sentence)
      if (!isRunning) void work().catch(() => undefined)
    }

    const describe = (isOn: boolean, detail: LiveDetail, side: string): string => {
      const lines = [
        isOn ? 'Live voice: on.' : 'Live voice: off.',
        `Answers: ${detail} (/live short or /live long changes it)`,
        `TTS endpoint: ${ttsUrl} (voice ${voice})`,
        `Player: ${playerOpening === undefined ? 'off' : 'on (plays each sentence while it arrives)'}`,
        `Listener: ${isMuted ? 'muted (the Unmute button starts it)' : listener === undefined ? 'off' : hearing === 'cloud' ? 'on (hosted model, /live hear local changes it)' : `on (local Whisper ${whisperModel}${whisperOn}, /live hear cloud changes it)`}`,
        `Sentences spoken this session: ${spokenCount}${queue.length > 0 ? `, ${queue.length} waiting` : ''}`,
        `Voice safety guard: steps held for a click this session: ${heldCount}`,
        `Side voice (${side}, /live side <model> changes it): spoke up while Claude worked, this session: ${sideCount}`,
      ]
      if (lastError !== '') lines.push(`Last error: ${lastError}`)
      return lines.join('\n')
    }

    const setHearing = async (wanted: Hearing): Promise<string | undefined> => {
      if (wanted === 'cloud') {
        const missing = [
          (await $.env.get('LIVE_VOICE_STT_URL')) === undefined ? 'LIVE_VOICE_STT_URL' : '',
          (await $.env.get('LIVE_VOICE_STT_KEY')) === undefined ? 'LIVE_VOICE_STT_KEY' : '',
        ].filter(name => name !== '')
        if (missing.length > 0) return missing.join(' and ')
      }
      hearing = wanted
      await $.store.set('hearing', wanted)
      if (listener !== undefined) {
        stopListening()
        startListening()
      }
      return undefined
    }

    speaker = {
      enqueue, cancel, mark: () => generation, setTurn, currentTurn: () => turnId, setEnabled, setMuted,
      hearing: () => hearing, setHearing, tellModel, serverIsUp, describe,
    }

    await $.command.register({
      name: 'live',
      description: 'Speak replies aloud through a local Pocket TTS server (spoken brainstorming)',
      argumentHint: '[on|off|stop|status|test|short|long|side <model>|hear local|hear cloud]',
      immediate: true,
    })
    const { value } = await $.state.get(ENABLED)
    if (value ?? startOn) {
      await setEnabled(true)
      void serverIsUp().then(isUp => {
        if (!isUp) $.ui.toast(`live-voice: Pocket TTS is not answering at ${healthUrl}. Run: pocket-tts serve`)
      })
    }
    return next(e)
  })

  on('command.run', { command: 'live' }, async ($, e) => {
    if (speaker === undefined) return { text: 'Live voice is not ready yet: the session is still starting.' }
    const words = e.args.trim().toLowerCase().split(/\s+/)
    const sideNow = (await $.state.get(SIDE)).value ?? sideModel
    // `/live side` opens the side chat; `/live side sonnet` also picks the side voice's model.
    if (words[0] === 'side') {
      const name = e.args.trim().split(/\s+/)[1]
      if (name !== undefined) {
        // A name the session cannot use would leave every aside unanswered: try it once.
        const tried = await $.model.complete({ model: name, prompt: 'Reply with the word OK.', effort: 'low', timeoutMs: 15000 }).catch(() => undefined)
        if (tried === undefined || !tried.isAnswered) {
          return { text: `No answer from the model "${name}"${tried === undefined ? '' : ` (${tried.reason})`}. The side voice stays on ${sideNow}.` }
        }
        await $.state.set(SIDE, name)
      }
      const isPlaced = await openSide($).catch(() => false)
      return {
        text: `Side voice model: ${name ?? sideNow}. It answers what you say while Claude works; the work itself stays on the session's model.${isPlaced ? ' The side chat pane is open.' : ''}`,
      }
    }
    // `/live hear cloud` sends what the microphone hears to a hosted model; `/live hear local` keeps it on this machine.
    if (words[0] === 'hear') {
      const wanted = words[1]
      if (wanted !== 'local' && wanted !== 'cloud') {
        return { text: `The microphone is heard by ${speaker.hearing() === 'cloud' ? 'a hosted model' : 'local Whisper'}. /live hear cloud or /live hear local changes it.` }
      }
      const missing = await speaker.setHearing(wanted)
      if (missing !== undefined) {
        return {
          text: `${missing} is not set, so the microphone stays on local Whisper. Set LIVE_VOICE_STT_URL to the model's audio/transcriptions address and LIVE_VOICE_STT_KEY to its key as your own environment variables, restart Claude, and run /live hear cloud again. The README has the commands.`,
        }
      }
      return {
        text: wanted === 'cloud'
          ? 'The microphone is now heard by the hosted model at LIVE_VOICE_STT_URL: each thing you say is sent there. Local Whisper takes over for a turn the service fails on.'
          : 'The microphone is now heard by local Whisper: no audio leaves this machine.',
      }
    }
    // The reply length, alone (`/live long`) or beside another word (`/live on long`).
    const picked = words.find((word): word is LiveDetail => word === 'short' || word === 'long')
    if (picked !== undefined) await $.state.set(DETAIL, picked)
    const detail = picked ?? (await $.state.get(DETAIL)).value ?? 'short'
    const arg = words.filter(word => word !== picked).join(' ')
    const wasOn = (await $.state.get(ENABLED)).value === true
    if (picked !== undefined && arg === '') {
      await speaker.tellModel()
      return { text: `Live voice answers: ${picked}.` }
    }
    switch (arg) {
      case 'off':
        await speaker.setEnabled(false)
        return { text: 'Live voice off.' }
      case 'stop':
        speaker.cancel()
        return { text: 'Stopped speaking.' }
      case 'status':
        return { text: speaker.describe(wasOn, detail, sideNow) }
      case 'test': {
        if (!wasOn) await speaker.setEnabled(true)
        speaker.enqueue('Live voice is working. This is Claude, speaking through Pocket TTS.')
        return { text: 'Speaking a test sentence.' }
      }
      case '':
      case 'on':
      case 'toggle': {
        const turnOn = arg === 'on' ? true : !wasOn
        await speaker.setEnabled(turnOn)
        if (!turnOn) return { text: 'Live voice off.' }
        const isUp = await speaker.serverIsUp()
        const health = isUp
          ? `Pocket TTS is up at ${ttsUrl}.`
          : `Pocket TTS is not answering at ${healthUrl}. Start it in another terminal: pocket-tts serve`
        return {
          text: `Live voice on. Replies will be read aloud sentence by sentence, and the microphone is listening: just talk, and a pause sends what you said. ${health}\nAnswers are ${detail}: /live short or /live long changes that. What you say while Claude works is answered by ${sideNow}: /live side <model> changes that. Saying "turn off live mode" turns it off. Stopping Claude (the stop button or Esc) turns live mode off.`,
        }
      }
      default:
        return { text: `Unknown argument "${e.args.trim()}". Use /live on, off, stop, status, test, short, long, side <model> or hear local|cloud.` }
    }
  })

  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    if ((await $.state.get(ENABLED)).value !== true) return composed
    const text = spokenStyle((await $.state.get(DETAIL)).value ?? 'short')
    return { sections: [...composed.sections, { id: 'live-voice:spoken', text, scope: 'session' }] }
  })

  on('prompt.submit', async ($, e, next) => {
    // The person's own prompt: the turn it starts is theirs, not a spoken one.
    if (e.origin.kind === 'composer' || e.origin.kind === 'bridge' || e.origin.kind === 'sdk') {
      isNextTurnSpoken = false
    }
    // Words handed on to the turn under way cut nothing: the side voice is still speaking.
    const isHandedOn = e.origin.kind === 'plugin' && e.origin.name === 'live-voice' && !e.wait
    if (!isHandedOn && (await $.state.get(ENABLED)).value === true) speaker?.cancel()
    return next(e)
  })

  on('tool.call', async (_$, e, next) => {
    if (e.agentId !== undefined) return next(e)
    const call = { what: describeCall(e) }
    running.add(call)
    try {
      return await next(e)
    } finally {
      running.delete(call)
    }
  })

  on('turn.start', async (_$, e, next) => {
    // A subagent's turn is not the one an interruption aborts.
    if (e.agentId !== undefined) return next(e)
    isTurnSpoken = isNextTurnSpoken
    speaker?.setTurn(e.turnId, e.text)
    return next(e)
  })

  // The voice safety guard. It only tightens: the engine's own refusal stands.
  on('tool.check', async ($, e, next) => {
    const verdict = await next(e)
    if (!isTurnSpoken || verdict.decision === 'deny' || e.isReadOnly === true) return verdict
    const risk = riskOf(e.tool, e.input)
    if (risk === undefined) return verdict
    if (e.tool_use_id !== lastHeld) {
      lastHeld = e.tool_use_id
      heldCount += 1
      if ((await $.state.get(ENABLED)).value === true) speaker?.enqueue('That step needs your click on screen.')
    }
    return {
      decision: 'ask',
      reason: `live-voice: this call ${risk}, and it came from a spoken request that may have been misheard.`,
    }
  }).catch((_$, e, next) =>
    isTurnSpoken ? { decision: 'deny', reason: 'live-voice: its voice safety guard failed.' } : next(e),
  )

  on('turn.step', async function* ($, e, next) {
    const isOn = (await $.state.get(ENABLED)).value === true
    if (e.agentId !== undefined || !isOn || speaker === undefined) return yield* next(e)
    const { enqueue, mark } = speaker
    // Speech cut part-way (the person spoke, or stopped it) stays cut for the rest of this step.
    const startedAt = mark()
    const say = (sentence: string): void => {
      if (mark() === startedAt) enqueue(sentence)
    }
    const sentencer = new Sentencer(minChars)
    let block = -1
    const stream = next(e)
    for await (const chunk of stream) {
      if (chunk.kind === 'text') {
        if (chunk.index !== block) {
          for (const sentence of sentencer.flush()) say(sentence)
          block = chunk.index
        }
        for (const sentence of sentencer.push(chunk.text)) say(sentence)
      }
      yield chunk
    }
    for (const sentence of sentencer.flush()) say(sentence)
    return await stream.result
  })

  on('turn.complete', async ($, e, next) => {
    // A subagent's turn, or one a voice interruption already replaced.
    if (e.agentId !== undefined || speaker?.currentTurn() !== e.turnId) return next(e)
    if (e.reason === 'aborted' || e.reason === 'error') speaker?.cancel()
    speaker?.setTurn(undefined)
    // The person stopped Claude themself (the stop button or Esc): live mode goes off with it.
    if (e.reason === 'aborted' && (await $.state.get(ENABLED)).value === true) {
      await speaker?.setEnabled(false)
      $.ui.toast('live-voice: off, as you stopped Claude. /live on starts it again.')
    }
    return next(e)
  })

  on('session.end', async (_$, e, next) => {
    speaker?.cancel()
    return next(e)
  })
}
