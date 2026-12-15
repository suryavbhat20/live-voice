import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, TurnStepChunk } from 'claude-code'

import { bandLine, barsOf } from './band'
import { riskOf } from './guard'
import { describeCall, isBareStop, isLiveOff, readSide, sideBrief, sideRules } from './side'
import { Sentencer, cutSentences, novelWords, toSpeakable } from './text'

// The test runner's own timer: the mod's types hold no DOM or Node.
declare function setTimeout(run: (value?: unknown) => void, ms: number): unknown

describe('text', () => {
  test('cuts complete sentences and keeps the growing tail', () => {
    const { done, rest } = cutSentences('One. Two! Three? Four')
    expect(done).toEqual(['One.', ' Two!', ' Three?'])
    expect(rest).toBe(' Four')
  })

  test('does not cut on decimals, abbreviations or initials', () => {
    expect(cutSentences('Version 3.5 is out. Next').done).toEqual(['Version 3.5 is out.'])
    expect(cutSentences('Use a queue, e.g. Redis. Next').done).toEqual(['Use a queue, e.g. Redis.'])
    expect(cutSentences('Ask J. Smith about it. Next').done).toEqual(['Ask J. Smith about it.'])
  })

  test('strips markdown down to spoken text', () => {
    expect(toSpeakable('## Plan\n\n- Use **Redis** for the `cache`.\n- See [docs](https://x.y/z).')).toBe(
      'Plan Use Redis for the cache. See docs.',
    )
    expect(toSpeakable('| a | b |\n|---|---|\n| 1 | 2 |')).toBe(', a , b , , 1 , 2 ,')
    expect(toSpeakable('Run it:\n```sh\nnpm test\n```\nthen stop.')).toBe('Run it: code omitted. then stop.')
  })

  test('streams sentences across chunks, drops code fences, joins fragments', () => {
    const s = new Sentencer(16)
    const out: string[] = []
    out.push(...s.push('Sure. Let me think about '))
    out.push(...s.push('that for a second. Here is the idea:\n```ts\nconst x = 1\n'))
    out.push(...s.push('console.log(x)\n```\nIt prints one. Done'))
    out.push(...s.flush())
    expect(out).toEqual([
      'Sure. Let me think about that for a second.',
      'Here is the idea:',
      'Code omitted. It prints one.',
      'Done',
    ])
  })

  test('finds the words the person added over the echo', () => {
    expect(novelWords('Redis is a good fit.', ['Redis is a good fit for the cache.'])).toEqual({ novel: [], total: 5 })
    expect(novelWords('wait stop that', ['Redis is a good fit.']).novel).toEqual(['wait', 'stop', 'that'])
  })

  test('echo repeats the words in order; a person reusing them does not', () => {
    // A misheard echo still follows Claude's word order.
    expect(novelWords('Reddit is a good fit for cash', ['Redis is a good fit for the cache.']).novel).toEqual([
      'reddit',
      'cash',
    ])
    // The same vocabulary in the person's own order is theirs.
    expect(novelWords('wait is that the right one', ['That is the main one, right?']).novel).toHaveLength(6)
    // Echo that runs from one sentence into the next.
    expect(novelWords('the cache. It keeps', ['Use the cache.', 'It keeps the hot keys.']).novel).toEqual([])
    expect(novelWords('Redis.', ['Should we use Redis?']).novel).toEqual([])
    expect(novelWords('Yes.', ['Should we use Redis?']).novel).toEqual(['yes'])
  })

  test('builds a player argv from a template', () => {
  })
})

describe('guard', () => {
  test('names what a shell command would do that cannot be undone', () => {
    expect(riskOf('Bash', { command: 'rm -rf build' })).toBe('deletes files')
    expect(riskOf('PowerShell', { command: 'Remove-Item -Recurse -Force dist' })).toBe('deletes files')
    expect(riskOf('Bash', { command: 'find . -name "*.log" -delete' })).toBe('deletes files')
    expect(riskOf('Bash', { command: 'cd repo && git push origin main' })).toBe('publishes or throws away git work')
    expect(riskOf('Bash', { command: 'git reset --hard HEAD~1' })).toBe('publishes or throws away git work')
    expect(riskOf('Bash', { command: 'mongosh --eval "db.users.deleteMany({})"' })).toBe('deletes data')
    expect(riskOf('Bash', { command: 'az group delete --name rg1' })).toBe(
      'deletes or publishes something outside this folder',
    )
    expect(riskOf('PowerShell', { command: 'Restart-Computer' })).toBe('shuts this machine down')
  })

  test('lets ordinary work be', () => {
    for (const command of ['git status', 'git commit -m "fix"', 'npm test', 'ls -la', 'git checkout -b feature']) {
      expect(riskOf('Bash', { command })).toBeUndefined()
    }
    expect(riskOf('Edit', { file_path: '/w/a.ts' })).toBeUndefined()
    expect(riskOf('Bash', {})).toBeUndefined()
  })

  test('reads a connector tool by the words of its name', () => {
    expect(riskOf('mcp__gmail__send_message', {})).toBe('deletes or sends something through a connector')
    expect(riskOf('mcp__drive__trash_file', {})).toBe('deletes or sends something through a connector')
    expect(riskOf('mcp__claude-artifacts__delete_artifact', {})).toBe('deletes or sends something through a connector')
    expect(riskOf('mcp__atlassian__getJiraIssue', {})).toBeUndefined()
    expect(riskOf('mcp__mongodb__find', {})).toBeUndefined()
    expect(riskOf('mcp__slack__resend_settings', {})).toBeUndefined()
  })
})

describe('side voice', () => {
  test('reads where the words go from the first word of the reply', () => {
    expect(readSide('SAY\nI am running the tests now.')).toEqual({ route: 'say', text: 'I am running the tests now.' })
    expect(readSide('PASS: Okay, handed over.')).toEqual({ route: 'pass', text: 'Okay, handed over.' })
    expect(readSide(' STOP\n')).toEqual({ route: 'stop', text: '' })
    // No route named: it answered, so it is said. A sentence that opens with the word is no route.
    expect(readSide('The tests are still running.').route).toBe('say')
    expect(readSide('Stop worrying, it is fine.')).toEqual({ route: 'say', text: 'Stop worrying, it is fine.' })
    // The hand-on line with its route word left out still hands the words on.
    expect(readSide('Okay, I will take that up.')).toEqual({ route: 'pass', text: 'Okay, I will take that up.' })
    expect(readSide("Okay, I'll pass that on.").route).toBe('pass')
    expect(readSide('Okay, I will take a break when you do.').route).toBe('say')
  })

  test('knows a bare stop from a sentence that holds the word', () => {
    for (const heard of ['Stop.', 'stop', 'Stop it.', 'Cancel that, please.', 'Stop now!']) {
      expect(isBareStop(heard)).toBe(true)
    }
    for (const heard of ['Do not stop.', 'Stop the old server and start a new one.', 'What stops it?']) {
      expect(isBareStop(heard)).toBe(false)
    }
  })

  test('hears a wish to turn live mode off, and leaves a sentence that only mentions it', () => {
    for (const heard of [
      'Can you turn off the live mode?',
      'Turn live voice off.',
      'Switch off life mode please.',
      'Stop listening.',
      'live mode off',
      // "live" misheard, as it was on 12-14
      'Yeah, turn off my mode.',
      'Turn off voice mode.',
      // Claude's own voice, misheard, in front of the person's words
      "Hi, I'm Kiri, so the microphone keep on playing this instead. I want to try this with John by voice. Be sure to back up. Yeah, turn off my mode.",
    ]) {
      expect(isLiveOff(heard)).toBe(true)
    }
    for (const heard of [
      "Don't turn off live mode.",
      'Turn off the lights.',
      'Turn off dark mode.',
      'I want to try turning off live mode by voice. Be sure to back up first.',
      'What happens to the running task when I turn off the live mode in the middle?',
      'Stop.',
    ]) {
      expect(isLiveOff(heard)).toBe(false)
    }
  })

  test('tells the side voice what was heard and what is running', () => {
    const running = [describeCall({ tool: 'Bash', tool_use_id: 'x', command: 'npm test', description: 'Run the tests' })]
    expect(running).toEqual(['Bash (Run the tests)'])
    expect(describeCall({ tool: 'Read', tool_use_id: 'y', file_path: '/w/a.ts' })).toBe('Read ({"file_path":"/w/a.ts"})')
    const brief = sideBrief({ heard: 'How long will it take?', task: 'run the tests', running, said: '', earlier: [] })
    expect(brief).toContain('"How long will it take?"')
    expect(brief).toContain('request from the user: "run the tests"')
    expect(brief).toContain('running right now: Bash (Run the tests).')
    expect(sideBrief({ heard: 'Hi', task: '', running: [], said: '', earlier: [] })).toContain('running no tool right now')
    // The brief stays a few lines however long the turn's prompt and speech are.
    const long = sideBrief({ heard: 'Hi', task: 'a'.repeat(5000), running: [], said: 'b'.repeat(5000), earlier: [] })
    expect(long.length).toBeLessThan(1800)
    expect(sideRules('Keep it short.')).toContain('Keep it short.')
    // The side voice holds the chat itself, speaks to the person, and hands on what it cannot answer.
    const rules = sideRules('Keep it short.')
    expect(rules).toContain('questions about you or about what you can do')
    expect(rules).toContain('never write "the user"')
    expect(rules).toContain('is PASS, not SAY')
  })
})

describe('band', () => {
  test('says what the microphone is doing, and nothing while off', () => {
    const quiet = { state: 'quiet' as const, bars: barsOf([0, 0, 1]) }
    expect(bandLine(false, 'off', quiet)).toBe(undefined)
    expect(bandLine(true, 'idle', quiet)).toEqual({ text: '🎙 Listening  ▁▁▂', isQuiet: true })
    expect(bandLine(true, 'speaking', quiet)?.text).toBe('🔊 Claude is speaking')
    // Being heard shows even while Claude speaks.
    expect(bandLine(true, 'speaking', { state: 'hearing', bars: barsOf([3, 7, 9]) })?.text).toBe('🎙 Hearing you  ▄██')
    expect(bandLine(true, 'idle', { state: 'transcribing', bars: '' })?.text).toContain('working out your words')
    expect(bandLine(true, 'idle', { state: 'off', bars: '' })?.text).toContain('Microphone is off')
    expect(bandLine(true, 'idle', { state: 'muted', bars: '' })?.text).toBe('🎙 Microphone is muted')
    // Claude speaking shows even while the microphone is muted.
    expect(bandLine(true, 'speaking', { state: 'muted', bars: '' })?.text).toBe('🔊 Claude is speaking')
  })
})

const ok = {
  exitCode: 0,
  stdout: '',
  stderr: '',
  isStdoutTruncated: false,
  isStderrTruncated: false,
}

const compose = ($: Engine) =>
  $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: ['terminal'], tools: [], outputStyle: null, traits: [] })

const live = ($: Engine, args: string) =>
  $.command.run({ command: 'live', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })

/** Trips through the engine until `isDone`, so the listener's pieces arrive; gives up after 50. */
async function settle($: Engine, isDone: () => boolean) {
  for (let trip = 0; trip < 50 && !isDone(); trip += 1) await live($, 'status')
}

/** Waits on the real clock until `isDone`, for what a long-playing sentence holds up; gives up after 2 s. */
async function until(isDone: () => boolean) {
  for (let trip = 0; trip < 400 && !isDone(); trip += 1) await new Promise(resolve => setTimeout(resolve, 5))
}

/** Reads a step's stream to its end: the chunks, then the result the bottom returned. */
async function drain(stream: AsyncGenerator<TurnStepChunk, unknown>) {
  const kinds: string[] = []
  for (;;) {
    const step = await stream.next()
    if (step.done) return { kinds, result: step.value as { answer?: string } | undefined }
    kinds.push(step.value.kind)
  }
}

/**
 * The host beneath the plugin: curl that always succeeds and records the
 * sentence it was given, a player that exits at once, a listener that hears
 * what the test makes it hear.
 * `spokenAtLeast(n)` resolves once n sentences have reached curl.
 */
function mockHost(on: On, given: { env?: Record<string, string>; stored?: Record<string, unknown> } = {}) {
  const spoken: string[] = []
  const submitted: string[] = []
  const aborted: string[] = []
  const waiters: { n: number; resolve: () => void }[] = []
  const spokenAtLeast = (n: number) =>
    new Promise<void>(resolve => {
      if (spoken.length >= n) resolve()
      else waiters.push({ n, resolve })
    })
  const state = new Map<string, unknown>()
  const versions = new Map<string, number>()
  // The side voice: what it is asked, and what it replies (undefined: no answer).
  const side: { reply: string | undefined; asked: string[]; calls: { model: string; system?: string; hasFrom: boolean }[] } = {
    reply: 'SAY\nStill working.',
    asked: [],
    calls: [],
  }
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }

  mock.env(on, { TMPDIR: '/tmp', ...given.env })
  mock.store(on, given.stored)
  on('model.complete', (_$, e) => {
    side.asked.push(e.prompt)
    side.calls.push({ model: e.model, system: e.system, hasFrom: e.from !== undefined })
    return {
      value:
        side.reply === undefined
          ? { isAnswered: false as const, reason: 'empty-reply' as const, usage }
          : { isAnswered: true as const, text: side.reply, usage },
    }
  })
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('command.register', (_$, e) => ({ value: { command: e.name } }))
  on('state.get', (_$, e) => {
    const key = `${e.plugin}.${e.key}`
    return { value: { value: state.get(key), version: versions.get(key) ?? 0 } }
  })
  on('state.set', (_$, e) => {
    const key = `${e.plugin}.${e.key}`
    state.set(key, e.value)
    const version = (versions.get(key) ?? 0) + 1
    versions.set(key, version)
    return { value: { isSet: true, version } }
  })
  on('ui.status', () => ({ value: undefined }))
  const toasts: string[] = []
  on('ui.toast', (_$, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('prompt.submit', (_$, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  // curl only asks the speech server whether it is up.
  on('process.run', () => ({ value: ok }))
  // The player process: `spoken` is what it was told to fetch, `player.said` what it was told to play.
  // `player.isLong` set: a sentence keeps playing until it is cut, or until this is cleared.
  const textOf = new Map<number, string>()
  const playerLines: string[] = []
  const longPlays = new Set<number>()
  let wakePlayer: (() => void) | undefined
  let isPlayerOpen = false
  let isLong = false
  const playerSays = (message: object) => {
    playerLines.push(JSON.stringify(message) + '\n')
    wakePlayer?.()
  }
  let exitCode: number | undefined
  const player = {
    said: [] as string[],
    cuts: 0,
    starts: 0,
    closes: 0,
    argv: [] as string[],
    /** Set: the next sentence played ends with this error, as when the speech server refuses it. */
    error: undefined as string | undefined,
    /** The player dies on its own, as a crash does. */
    die(code: number) {
      exitCode = code
      isPlayerOpen = false
      wakePlayer?.()
    },
    get isLong() {
      return isLong
    },
    set isLong(value: boolean) {
      isLong = value
      if (value) return
      for (const id of longPlays) playerSays({ type: 'end', id })
      longPlays.clear()
    },
  }
  on('process.open', (_$, e) => {
    isPlayerOpen = true
    exitCode = undefined
    player.starts += 1
    player.argv = [...e.argv]
    return { value: {} }
  })
  on('process.send', (_$, e) => {
    for (const line of e.text.split('\n').filter(one => one !== '')) {
      const told = JSON.parse(line) as { fetch?: number; text?: string; play?: number; stop?: boolean; reset?: boolean }
      if (told.fetch !== undefined) {
        textOf.set(told.fetch, told.text ?? '')
        spoken.push(told.text ?? '')
        for (const waiter of waiters) if (spoken.length >= waiter.n) waiter.resolve()
      } else if (told.play !== undefined) {
        player.said.push(textOf.get(told.play) ?? '?')
        if (player.error !== undefined) {
          playerSays({ type: 'end', id: told.play, error: player.error })
          player.error = undefined
        } else if (isLong) longPlays.add(told.play)
        else playerSays({ type: 'end', id: told.play })
      } else if (told.stop === true || told.reset === true) {
        for (const id of longPlays) {
          player.cuts += 1
          playerSays({ type: 'end', id, cut: true })
        }
        longPlays.clear()
      }
    }
    return { value: undefined }
  })
  on('process.read', async () => {
    while (playerLines.length === 0 && isPlayerOpen) await new Promise<void>(resolve => (wakePlayer = resolve))
    const text = playerLines.shift()
    return { value: text === undefined ? { exit: { code: exitCode ?? 0, signal: null } } : { stream: 'stdout' as const, text } }
  })
  on('process.close', () => {
    player.closes += 1
    isPlayerOpen = false
    wakePlayer?.()
    return { value: undefined }
  })
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  on('turn.abort', (_$, e) => {
    aborted.push(e.turnId)
    return { value: undefined }
  })
  // The listener: `hear(text)` makes it print one transcribed turn, split
  // across two pieces as a pipe may deliver it.
  const lines: string[] = []
  let wake: (() => void) | undefined
  const print = (message: object) => {
    lines.push(JSON.stringify(message) + '\n')
    wake?.()
  }
  const hear = (text: string, times: { start?: number; end?: number } = {}) => print({ type: 'text', text, ...times })
  // `listener.exitCode` set: the listener dies at start with that code, as a
  // native crash does, before it prints anything.
  const listener: { starts: number; exitCode: number | undefined; argv: string[][] } = { starts: 0, exitCode: undefined, argv: [] }
  on('process.spawn', async function* (_$, e) {
    if (e.argv.some(arg => arg.endsWith('listener.py'))) {
      listener.starts += 1
      listener.argv.push([...e.argv])
      if (listener.exitCode !== undefined) return { value: { code: listener.exitCode, signal: null } }
      yield { stream: 'stdout' as const, text: '{"type":"ready"}\n' }
      for (;;) {
        const line = lines.shift()
        if (line === undefined) {
          await new Promise<void>(resolve => (wake = resolve))
          continue
        }
        yield { stream: 'stdout' as const, text: line.slice(0, 5) }
        yield { stream: 'stdout' as const, text: line.slice(5) }
      }
    }
    // The engine raises the player's open and sends here too: nothing to play the part of.
    return { value: { code: 0, signal: null } }
  })
  return { spoken, spokenAtLeast, submitted, aborted, hear, side, print, state, listener, player, toasts }
}

describe('live-voice', () => {
  test('/live on adds the spoken-style section, /live off removes it', async ($, on) => {
    mockHost(on)
    on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'base', scope: 'shared' as const }] }))
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })

    expect((await compose($)).sections.map(s => s.id)).toEqual(['intro'])

    const turnedOn = await live($, 'on')
    expect(turnedOn.text).toContain('Live voice on')
    expect((await compose($)).sections.map(s => s.id)).toEqual(['intro', 'live-voice:spoken'])

    const turnedOff = await live($, 'off')
    expect(turnedOff.text).toBe('Live voice off.')
    expect((await compose($)).sections.map(s => s.id)).toEqual(['intro'])
  })

  test("the row's Mute button turns the microphone off and on again, and live mode stays on", async ($, on) => {
    const { listener, state } = mockHost(on)
    const BAND = {
      plugin: 'live-voice',
      surface: 'desktop',
      component: 'AbovePrompt',
      props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 3, bodyColumns: 80, scroll: { offset: 0, bodyRows: 3 }, view: {} },
    } as const
    const micState = () => (state.get('live-voice.mic') as { state?: string } | undefined)?.state
    await $.session.start({ cwd: '/w', surface: 'desktop', isInteractive: true })
    await live($, 'on')
    await settle($, () => micState() === 'quiet')

    let ui = await $.ui.mount(BAND)
    expect((await ui.find({ type: 'Button' }))?.props.label).toBe('Mute')
    await ui.press({ key: 'mute' })
    await ui.unmount()
    expect(micState()).toBe('muted')
    const muted = (await live($, 'status')).text ?? ''
    expect(muted).toContain('Live voice: on.')
    expect(muted).toContain('Listener: muted')

    ui = await $.ui.mount(BAND)
    expect((await ui.find({ type: 'Text' }))?.text).toBe('🎙 Microphone is muted')
    expect((await ui.find({ type: 'Button' }))?.props.label).toBe('Unmute')
    await ui.press({ key: 'mute' })
    await ui.unmount()
    expect(listener.starts).toBe(2)
    expect((await live($, 'status')).text).toContain('Listener: on')
    await live($, 'off')
    expect(micState()).toBe('off')
  })

  test("the row's Stop button cuts Claude's voice and leaves live mode on", async ($, on) => {
    const { player, state } = mockHost(on)
    const BAND = {
      plugin: 'live-voice',
      surface: 'desktop',
      component: 'AbovePrompt',
      props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 3, bodyColumns: 80, scroll: { offset: 0, bodyRows: 3 }, view: {} },
    } as const
    await $.session.start({ cwd: '/w', surface: 'desktop', isInteractive: true })
    await live($, 'on')
    player.isLong = true
    await live($, 'test')
    await until(() => player.said.length === 1 && state.get('live-voice.status') === 'speaking')
    const ui = await $.ui.mount(BAND)
    expect((await ui.find({ type: 'Button' }))?.props.label).toBe('Stop')
    await ui.press({ key: 'stop' })
    await ui.unmount()
    await until(() => player.cuts === 1)
    expect(player.cuts).toBe(1)
    expect((await live($, 'status')).text).toContain('Live voice: on.')
    await live($, 'off')
  })

  test('the row above the prompt shows when the microphone hears the person', async ($, on) => {
    const { print, state } = mockHost(on)
    const BAND = {
      plugin: 'live-voice',
      component: 'AbovePrompt',
      props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 3, bodyColumns: 80, scroll: { offset: 0, bodyRows: 3 }, view: {} },
    } as const
    const micState = () => (state.get('live-voice.mic') as { state?: string } | undefined)?.state
    const shown = async (surface: 'terminal' | 'desktop') => {
      const ui = await $.ui.mount({ ...BAND, surface })
      const text = (await ui.find({ type: 'Text' }))?.text
      await ui.unmount()
      return text
    }
    await $.session.start({ cwd: '/w', surface: 'desktop', isInteractive: true })
    await live($, 'on')
    await settle($, () => micState() === 'quiet')

    // Two drawings only: the kit waits about 1.5 s on each while the listener's stream is open.
    print({ type: 'mic', state: 'hearing', level: 5 })
    await settle($, () => micState() === 'hearing')
    expect(await shown('desktop')).toBe('🎙 Hearing you  ▆')

    print({ type: 'mic', state: 'transcribing', level: 0 })
    await settle($, () => micState() === 'transcribing')
    expect(await shown('terminal')).toContain('working out your words')

    await live($, 'off')
    expect(micState()).toBe('off')
  })

  test('answers are short until the person picks long, and a change part-way reaches the model as a note', async ($, on) => {
    mockHost(on)
    const session = mock.session(on)
    on('prompt.compose', () => ({ sections: [] }))
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    const notes = () => session.appended().map(row => JSON.stringify(row.message.content))
    const style = async () => (await compose($)).sections.find(s => s.id === 'live-voice:spoken')?.text ?? ''

    expect((await live($, 'on')).text).toContain('Answers are short')
    expect(await style()).toContain('one or two sentences')
    expect(notes().length).toBe(1)

    expect((await live($, 'long')).text).toBe('Live voice answers: long.')
    expect(await style()).toContain('Answer in full')
    expect(notes().at(-1)).toContain('Answer in full')
    expect((await live($, 'status')).text).toContain('Answers: long')

    // Asking again for what is in force tells the model nothing new.
    await live($, 'long')
    expect(notes().length).toBe(2)

    await live($, 'off')
    expect(notes().at(-1)).toContain('Live voice mode is off')

    expect((await live($, 'on short')).text).toContain('Answers are short')
    expect(notes().at(-1)).toContain('one or two sentences')
    expect((await live($, 'loud')).text).toContain('Unknown argument')
  })

  test('speaks the streamed reply sentence by sentence and passes the chunks through', async ($, on) => {
    const { spoken, spokenAtLeast } = mockHost(on)
    on('turn.step', async function* (_$, e) {
      yield { kind: 'text' as const, index: 0, text: 'Hello there, friend. This is ' }
      yield { kind: 'text' as const, index: 0, text: 'a **test** of the voice.\n' }
      yield { kind: 'stop' as const, stopReason: 'end_turn' as const, usage: null }
      return {
        turnId: e.turnId,
        index: e.index,
        answer: 'Hello there, friend. This is a **test** of the voice.',
        toolUses: [],
        stopReason: 'end_turn' as const,
        usage: null,
      }
    })
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    await live($, 'on')

    const { kinds, result } = await drain($.turn.step({ turnId: 't', index: 0, model: 'm', messageCount: 1 }))
    expect(kinds).toEqual(['text', 'text', 'stop'])
    expect(result?.answer).toContain('Hello there')

    await spokenAtLeast(2)
    expect(spoken).toEqual(['Hello there, friend.', 'This is a test of the voice.'])
    await live($, 'off')
  })

  test('sends what the listener heard as a prompt', async ($, on) => {
    const { submitted, hear } = mockHost(on)
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    await live($, 'on')
    hear('What should we build next?')
    await settle($, () => submitted.length > 0)
    expect(submitted).toEqual(['What should we build next?'])
    await live($, 'off')
  })

  test('ignores its own voice coming back through the microphone', async ($, on) => {
    const { submitted, spokenAtLeast, hear } = mockHost(on)
    on('turn.step', async function* (_$, e) {
      yield { kind: 'text' as const, index: 0, text: 'Redis is a good fit for the cache here.\n' }
      return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: null }
    })
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    await live($, 'on')
    await drain($.turn.step({ turnId: 't', index: 0, model: 'm', messageCount: 1 }))
    await spokenAtLeast(1)
    hear('Redis is a good fit for the cache.')
    // A marker line after the echo: once it is submitted, the echo was read first.
    hear('Now something completely different please.')
    await settle($, () => submitted.length > 0)
    expect(submitted).toEqual(['Now something completely different please.'])
    await live($, 'off')
  })

  test('speaking while the turn works gets an answer from the side voice and stops nothing', async ($, on) => {
    const { submitted, aborted, spoken, spokenAtLeast, hear, side } = mockHost(on)
    const session = mock.session(on)
    let finish = (): void => undefined
    // No surface here draws panes, so the exchange is shown as a notice.
    on('ui.open', () => ({ value: { isPlaced: false as const, reason: 'no-surface' } }))
    on('tool.check', () => ({ decision: 'allow' as const }))
    on('tool.call', () => new Promise<{ result: object }>(resolve => (finish = () => resolve({ result: {} }))))
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    await live($, 'on')
    await $.turn.start({ turnId: 't1', text: 'run the tests' })
    const call = $.tool.call({ tool: 'Bash', command: 'npm test', description: 'Run the tests' })
    await live($, 'status')

    side.reply = 'SAY\nI am running the tests now.'
    hear('What are you doing right now?')
    await spokenAtLeast(1)
    expect(spoken).toEqual(['I am running the tests now.'])
    expect(side.asked.length).toBe(1)
    expect(side.asked[0]).toContain('"What are you doing right now?"')
    expect(side.asked[0]).toContain('Bash (Run the tests)')
    expect(side.asked[0]).toContain('request from the user: "run the tests"')
    // A small model with a short brief, not a request over the whole conversation.
    expect(side.calls[0]?.model).toBe('haiku')
    expect(side.calls[0]?.hasFrom).toBe(false)
    expect(side.calls[0]?.system).toContain('SAY')
    // The working side is told what was said beside it, and is not interrupted.
    const notes = () => session.appended().map(row => JSON.stringify(row.message.content))
    await settle($, () => notes().some(note => note.includes('What are you doing right now?')))
    expect(notes().at(-1)).toContain('I am running the tests now.')
    // The person reads the same exchange on screen, in a notice the model never sees.
    await settle($, () => session.appended().some(row => row.message.type === 'system'))
    const shown = session.appended().filter(row => row.message.type === 'system').map(row => JSON.stringify(row.message.content))
    expect(shown.length).toBe(1)
    expect(shown[0]).toContain('You, by voice: What are you doing right now?')
    expect(shown[0]).toContain('Side voice: I am running the tests now.')
    expect(aborted).toEqual([])
    expect(submitted).toEqual([])
    expect((await live($, 'status')).text).toContain('this session: 1')
    finish()
    await call
    await live($, 'off')
  })

  test('the side chat pane shows the asides apart from the main chat', async ($, on) => {
    const { submitted, spokenAtLeast, hear, side, state } = mockHost(on)
    const session = mock.session(on)
    on('ui.open', () => ({ value: { isPlaced: true as const } }))
    on('tool.check', () => ({ decision: 'allow' as const }))
    await $.session.start({ cwd: '/w', surface: 'desktop', isInteractive: true })
    await live($, 'on')
    await $.turn.start({ turnId: 't1', text: 'run the tests' })

    side.reply = 'SAY\nI am running the tests now.'
    hear('What are you doing right now?')
    await spokenAtLeast(1)
    side.reply = 'PASS\nOkay, I have handed that over.'
    hear('Also check the linter please.')
    await spokenAtLeast(2)
    await settle($, () => submitted.length > 0 && state.has('live-voice.sideChat'))

    const ui = await $.ui.mount({
      plugin: 'live-voice',
      component: 'Pane',
      requestId: 'live-voice-side',
      surface: 'desktop',
      props: { title: 'Side chat', isFocused: false, bodyColumns: 40, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} },
    })
    expect((await ui.find({ type: 'Text', text: /What are you doing/ }))?.text).toBe('You: What are you doing right now?')
    expect((await ui.find({ type: 'Text', text: /running the tests now/ }))?.text).toBe('I am running the tests now.')
    expect((await ui.find({ type: 'Text', text: /check the linter/ }))?.text).toBe('You: Also check the linter please.')
    expect((await ui.find({ type: 'Text', text: /Handed/ }))?.text).toBe('Handed to the main chat.')
    await ui.unmount()
    // Nothing of it is written into the main transcript as a notice.
    expect(session.appended().filter(row => row.message.type === 'system')).toEqual([])
    await live($, 'off')
  })

  test('an aside does not cut what Claude has yet to say: its answer goes first and the rest follows', async ($, on) => {
    const { aborted, spoken, spokenAtLeast, hear, side } = mockHost(on)
    on('ui.open', () => ({ value: { isPlaced: true as const } }))
    let release = (): void => undefined
    const gate = new Promise<void>(resolve => (release = resolve))
    on('turn.step', async function* (_$, e) {
      yield { kind: 'text' as const, index: 0, text: 'Here is the first long sentence.\n' }
      await gate
      yield { kind: 'text' as const, index: 0, text: 'This second sentence is still said.\n' }
      return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: null }
    })
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    await live($, 'on')
    await $.turn.start({ turnId: 't', text: 'explain it' })
    const step = drain($.turn.step({ turnId: 't', index: 0, model: 'm', messageCount: 1 }))
    await spokenAtLeast(1)

    side.reply = 'SAY\nI am explaining it now.'
    hear('What are you doing right now?')
    await spokenAtLeast(2)
    release()
    await step
    await spokenAtLeast(3)
    expect(spoken).toEqual(['Here is the first long sentence.', 'I am explaining it now.', 'This second sentence is still said.'])
    expect(aborted).toEqual([])
    await live($, 'off')
  })

  test("the person's voice stops Claude's sentence at once, and a turn with no words in it lets it be said again", async ($, on) => {
    const { print, player } = mockHost(on)
    on('turn.step', async function* (_$, e) {
      yield { kind: 'text' as const, index: 0, text: 'Here is the first long sentence.\nThis second sentence follows it.\n' }
      return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: null }
    })
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    await live($, 'on')
    player.isLong = true
    await $.turn.start({ turnId: 't', text: 'explain it' })
    await drain($.turn.step({ turnId: 't', index: 0, model: 'm', messageCount: 1 }))
    await until(() => player.said.length === 1)

    print({ type: 'voice' })
    await until(() => player.cuts === 1)
    expect(player.cuts).toBe(1)
    // Nothing more is said while the person speaks.
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(player.said).toEqual(['Here is the first long sentence.'])

    // A noise, not words: the cut sentence is said from its start, and no second cut follows in this reply.
    print({ type: 'text', text: '' })
    await until(() => player.said.length === 2)
    print({ type: 'voice' })
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(player.cuts).toBe(1)
    player.isLong = false
    await until(() => player.said.length === 3)
    expect(player.said).toEqual(['Here is the first long sentence.', 'Here is the first long sentence.', 'This second sentence follows it.'])
    await live($, 'off')
  })

  test('words spoken over a sentence while the turn works: the side voice answers first, then the sentence is said again', async ($, on) => {
    const { print, hear, side, player, aborted } = mockHost(on)
    on('ui.open', () => ({ value: { isPlaced: true as const } }))
    on('turn.step', async function* (_$, e) {
      yield { kind: 'text' as const, index: 0, text: 'Here is the first long sentence.\nThis second sentence follows it.\n' }
      return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: null }
    })
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    await live($, 'on')
    player.isLong = true
    await $.turn.start({ turnId: 't', text: 'explain it' })
    await drain($.turn.step({ turnId: 't', index: 0, model: 'm', messageCount: 1 }))
    await until(() => player.said.length === 1)

    print({ type: 'voice' })
    await until(() => player.cuts === 1)
    player.isLong = false
    side.reply = 'SAY\nI am explaining it now.'
    hear('What are you doing right now?')
    await until(() => player.said.length === 4)
    expect(player.said).toEqual([
      'Here is the first long sentence.',
      'I am explaining it now.',
      'Here is the first long sentence.',
      'This second sentence follows it.',
    ])
    expect(player.cuts).toBe(1)
    expect(aborted).toEqual([])
    await live($, 'off')
  })

  test('words spoken over Claude after its turn: the voice is cut at the first sound, and the words start a new turn', async ($, on) => {
    const { print, hear, player, submitted } = mockHost(on)
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    await live($, 'on')
    player.isLong = true
    await live($, 'test')
    await until(() => player.said.length === 1)
    print({ type: 'voice' })
    await until(() => player.cuts === 1)
    expect(player.cuts).toBe(1)
    hear('Wait, I have another question.')
    await until(() => submitted.length === 1)
    expect(submitted[0]).toContain('Wait, I have another question.')
    // The cut sentence is not said again: the person has moved on.
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(player.said.length).toBe(1)
    await live($, 'off')
  })

  test('/live hear cloud needs the address and key in the environment', async ($, on) => {
    const { listener, print } = mockHost(on)
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    await live($, 'on')
    expect(listener.argv[0]?.slice(-2)).toEqual(['--stt', 'local'])
    const refused = await live($, 'hear cloud')
    expect(refused.text).toContain('LIVE_VOICE_STT_URL and LIVE_VOICE_STT_KEY is not set')
    expect(listener.starts).toBe(1)
    expect((await live($, 'status')).text).toContain('local Whisper')
    // The listener says where Whisper runs, and the status repeats it.
    print({ type: 'ready', device: 'gpu' })
    let status = ''
    for (let trip = 0; trip < 50 && !status.includes('graphics card'); trip += 1) status = (await live($, 'status')).text ?? ''
    expect(status).toContain('Listener: on (local Whisper base.en on the graphics card,')
    await live($, 'off')
  })

  test('/live hear cloud restarts the listener on the hosted model, and /live hear local brings Whisper back', async ($, on) => {
    const { listener } = mockHost(on, {
      env: { LIVE_VOICE_STT_URL: 'https://x.openai.azure.com/openai/deployments/d/audio/transcriptions?api-version=1', LIVE_VOICE_STT_KEY: 'k' },
    })
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    await live($, 'on')
    expect((await live($, 'hear cloud')).text).toContain('hosted model')
    expect(listener.starts).toBe(2)
    expect(listener.argv[1]?.slice(-2)).toEqual(['--stt', 'cloud'])
    expect((await live($, 'status')).text).toContain('Listener: on (hosted model')
    // The key is in the environment only, never on the command line.
    expect(listener.argv[1]?.join(' ')).not.toContain('openai.azure.com')
    expect((await live($, 'hear')).text).toContain('a hosted model')
    expect((await live($, 'hear local')).text).toContain('no audio leaves this machine')
    expect(listener.argv[2]?.slice(-2)).toEqual(['--stt', 'local'])
    await live($, 'off')
  })

  test('the choice made with /live hear is kept for the next session, and a listener error is shown', async ($, on) => {
    const { listener, print } = mockHost(on, { stored: { hearing: 'cloud' } })
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    await live($, 'on')
    expect(listener.argv[0]?.slice(-2)).toEqual(['--stt', 'cloud'])
    print({ type: 'error', text: 'cloud transcription failed (HTTP 401: bad key): local Whisper heard this turn' })
    let status = ''
    for (let trip = 0; trip < 50 && !status.includes('HTTP 401'); trip += 1) status = (await live($, 'status')).text ?? ''
    expect(status).toContain('Last error: cloud transcription failed (HTTP 401: bad key)')
    await live($, 'off')
  })

  test('/live side picks the side voice model after a test call, and keeps the old one when it does not answer', async ($, on) => {
    const { spokenAtLeast, hear, side } = mockHost(on)
    on('ui.open', () => ({ value: { isPlaced: true as const } }))
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    await live($, 'on')
    expect((await live($, 'status')).text).toContain('Side voice (haiku')
    expect((await live($, 'side sonnet')).text).toContain('Side voice model: sonnet.')
    expect(side.calls.at(-1)?.model).toBe('sonnet')
    side.reply = undefined
    expect((await live($, 'side nope')).text).toContain('No answer from the model "nope"')
    expect((await live($, 'status')).text).toContain('Side voice (sonnet')

    side.reply = 'SAY\nStill working.'
    await $.turn.start({ turnId: 't1', text: 'run the tests' })
    hear('What are you doing right now?')
    await spokenAtLeast(1)
    expect(side.calls.at(-1)?.model).toBe('sonnet')
    await live($, 'off')
  })

  test('saying "turn off live mode" turns it off, with no model asked and nothing sent', async ($, on) => {
    const { submitted, hear, side, state, listener } = mockHost(on)
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    await live($, 'on')
    expect(state.get('live-voice.enabled')).toBe(true)
    hear('Can you turn off the live mode?')
    await settle($, () => state.get('live-voice.enabled') === false)
    expect(state.get('live-voice.enabled')).toBe(false)
    expect(submitted).toEqual([])
    expect(side.asked).toEqual([])

    // /live on brings the microphone back after a switch-off by voice.
    expect(listener.starts).toBe(1)
    await live($, 'on')
    expect(listener.starts).toBe(2)
    await settle($, () => (state.get('live-voice.mic') as { state: string }).state !== 'off')
    expect((state.get('live-voice.mic') as { state: string }).state).not.toBe('off')
  })

  test('one player serves the whole live session: it fetches the next sentence while one plays, and ends with live mode', async ($, on) => {
    const { player, spoken } = mockHost(on)
    on('turn.step', async function* (_$, e) {
      yield { kind: 'text' as const, index: 0, text: 'Here is the first long sentence.\nThis second sentence follows it.\nAnd a third one ends it.\n' }
      return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: null }
    })
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    await live($, 'on')
    expect(player.starts).toBe(1)
    expect(player.argv.at(-5)).toContain('player/player.py')
    expect(player.argv.slice(-4)).toEqual(['--url', 'http://localhost:8000/tts', '--voice', 'alba'])
    expect((await live($, 'status')).text).toContain('Player: on')

    player.isLong = true
    await $.turn.start({ turnId: 't', text: 'explain it' })
    await drain($.turn.step({ turnId: 't', index: 0, model: 'm', messageCount: 1 }))
    await until(() => player.said.length === 1 && spoken.length === 2)
    // The first is at the speakers; the second is already being fetched, the third not yet.
    expect(player.said).toEqual(['Here is the first long sentence.'])
    expect(spoken).toEqual(['Here is the first long sentence.', 'This second sentence follows it.'])
    player.isLong = false
    await until(() => player.said.length === 3)
    expect(player.said).toEqual(['Here is the first long sentence.', 'This second sentence follows it.', 'And a third one ends it.'])
    expect(player.starts).toBe(1)
    await live($, 'off')
    expect(player.closes).toBe(1)
    expect((await live($, 'status')).text).toContain('Player: off')
  })

  test('a sentence the speech server refuses is skipped with a notice, and the next one is still said', async ($, on) => {
    const { player, toasts } = mockHost(on)
    on('turn.step', async function* (_$, e) {
      yield { kind: 'text' as const, index: 0, text: 'Here is the first long sentence.\nThis second sentence follows it.\n' }
      return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: null }
    })
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    await live($, 'on')
    player.error = 'HTTP Error 500: Internal Server Error'
    await $.turn.start({ turnId: 't', text: 'explain it' })
    await drain($.turn.step({ turnId: 't', index: 0, model: 'm', messageCount: 1 }))
    await until(() => player.said.length === 2)
    await until(() => toasts.some(one => one.includes('synthesis failed')))
    expect(toasts.filter(one => one.includes('synthesis failed'))).toEqual(['live-voice: synthesis failed: HTTP Error 500: Internal Server Error'])
    let status = ''
    for (let trip = 0; trip < 50 && !status.includes('spoken this session: 1'); trip += 1) status = (await live($, 'status')).text ?? ''
    // One of the two was heard.
    expect(status).toContain('spoken this session: 1')
    await live($, 'off')
  })

  test('a player that dies is named in the status, and the next sentence starts a new one', async ($, on) => {
    const { player } = mockHost(on)
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    await live($, 'on')
    player.isLong = true
    await live($, 'test')
    await until(() => player.said.length === 1)
    player.die(3)
    let status = ''
    for (let trip = 0; trip < 50 && !status.includes('the player stopped'); trip += 1) status = (await live($, 'status')).text ?? ''
    expect(status).toContain('Last error: the player stopped (exit code 3)')
    expect(status).toContain('Player: off')
    // The sentence it was playing is over, not waited on for ever.
    for (let trip = 0; trip < 50 && !status.includes('live: idle'); trip += 1) status = (await live($, 'status')).text ?? ''

    player.isLong = false
    await live($, 'test')
    await until(() => player.said.length === 2)
    expect(player.starts).toBe(2)
    expect(player.said.length).toBe(2)
    await live($, 'off')
  })

  test('a listener that dies at start is named with its exit code, and a spoken sentence does not hide it', async ($, on) => {
    const { spokenAtLeast, listener } = mockHost(on)
    const statusWith = async (wanted: string) => {
      let text = ''
      for (let trip = 0; trip < 50 && !text.includes(wanted); trip += 1) text = (await live($, 'status')).text ?? ''
      return text
    }
    listener.exitCode = 10
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    await live($, 'on')
    const died = await statusWith('exit code 10')
    expect(died).toContain('Last error: the listener stopped (exit code 10)')
    expect(died).toContain('Listener: off')

    await live($, 'test')
    await spokenAtLeast(1)
    const spoke = await statusWith('spoken this session: 1')
    expect(spoke).toContain('spoken this session: 1')
    expect(spoke).toContain('Last error: the listener stopped (exit code 10)')

    listener.exitCode = undefined
    await live($, 'on')
    expect(listener.starts).toBe(2)
    expect(await statusWith('Listener: on')).not.toContain('Listener: off')
  })

  test('an instruction spoken while the turn works is handed on to it, and the guard then applies', async ($, on) => {
    const { submitted, aborted, spoken, spokenAtLeast, hear, side } = mockHost(on)
    on('tool.check', () => ({ decision: 'allow' as const }))
    const check = async () => (await $.tool.check({ tool: 'Bash', input: { command: 'rm -rf build' } })).decision
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    await live($, 'on')
    await $.prompt.submit({ text: 'tidy the repo', origin: { kind: 'composer' }, wait: false })
    await $.turn.start({ turnId: 't1', text: 'tidy the repo' })
    expect(await check()).toBe('allow')

    side.reply = 'PASS\nOkay, I have handed that over.'
    hear('Also delete the old build folder.')
    await settle($, () => submitted.length > 1)
    expect(submitted[1]).toContain('Okay, I have handed that over.')
    expect(submitted[1]?.endsWith('\nAlso delete the old build folder.')).toBe(true)
    await spokenAtLeast(1)
    expect(spoken[0]).toBe('Okay, I have handed that over.')
    expect(aborted).toEqual([])
    expect(await check()).toBe('ask')
    await live($, 'off')
  })

  test('the words reach the working side when the side voice has no answer', async ($, on) => {
    const { submitted, aborted, hear, side } = mockHost(on)
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    await live($, 'on')
    await $.turn.start({ turnId: 't1', text: 'plan the release' })
    side.reply = undefined
    hear('Use the staging branch instead.')
    await settle($, () => submitted.length > 0)
    expect(submitted[0]?.endsWith('\nUse the staging branch instead.')).toBe(true)
    expect(aborted).toEqual([])
    await live($, 'off')
  })

  test('the word stop aborts the turn with no model asked', async ($, on) => {
    const { submitted, aborted, hear, side } = mockHost(on)
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    await live($, 'on')
    await $.turn.start({ turnId: 't1', text: 'plan the release' })
    hear('Stop.')
    await settle($, () => submitted.length > 0)
    expect(aborted).toEqual(['t1'])
    expect(side.asked).toEqual([])
    expect(submitted).toEqual(['[The user interrupted you by voice before you said anything aloud.]\nStop.'])
    await live($, 'off')
  })

  test('stopping Claude by hand turns live mode off, and /live on brings it back', async ($, on) => {
    const { listener } = mockHost(on)
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    await live($, 'on')
    await $.turn.start({ turnId: 't1', text: 'plan the release' })
    // The stop button or Esc: the engine ends the turn as aborted.
    await $.turn.complete({ turnId: 't1', answer: '', durationMs: 1, isAborted: true, reason: 'aborted' })
    const status = (await live($, 'status')).text ?? ''
    expect(status).toContain('Live voice: off.')
    expect(status).toContain('Listener: off')
    await live($, 'on')
    expect(listener.starts).toBe(2)
    expect((await live($, 'status')).text).toContain('Live voice: on.')
    await live($, 'off')
  })

  test('a turn the voice stopped, or one that ends with an answer or an error, leaves live mode on', async ($, on) => {
    const { submitted, aborted, hear } = mockHost(on)
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    await live($, 'on')
    await $.turn.start({ turnId: 't1', text: 'plan the release' })
    hear('Stop.')
    await settle($, () => submitted.length > 0)
    expect(aborted).toEqual(['t1'])
    // The engine reports the turn the mod itself aborted.
    await $.turn.complete({ turnId: 't1', answer: '', durationMs: 1, isAborted: true, reason: 'aborted' })
    expect((await live($, 'status')).text).toContain('Live voice: on.')
    await $.turn.start({ turnId: 't2', text: 'Stop.' })
    await $.turn.complete({ turnId: 't2', answer: 'Stopped.', durationMs: 1, isAborted: false, reason: 'answer' })
    await $.turn.start({ turnId: 't3', text: 'go on' })
    await $.turn.complete({ turnId: 't3', answer: '', durationMs: 1, isAborted: false, reason: 'error' })
    // A subagent's stopped turn is not the person stopping Claude.
    await $.turn.start({ turnId: 't4', text: 'go on' })
    await $.turn.complete({ turnId: 's1', agentId: 'a1', answer: '', durationMs: 1, isAborted: true, reason: 'aborted' })
    const status = (await live($, 'status')).text ?? ''
    expect(status).toContain('Live voice: on.')
    expect(status).toContain('Listener: on')
    await live($, 'off')
  })

  test('speech the person cut stays cut for the rest of that step', async ($, on) => {
    const { spoken, spokenAtLeast } = mockHost(on)
    let release = (): void => undefined
    const gate = new Promise<void>(resolve => (release = resolve))
    on('turn.step', async function* (_$, e) {
      if (e.index === 0) {
        yield { kind: 'text' as const, index: 0, text: 'Here is the first long sentence.\n' }
        await gate
        yield { kind: 'text' as const, index: 0, text: 'This second sentence is never said.\n' }
      } else {
        yield { kind: 'text' as const, index: 0, text: 'The next step speaks again.\n' }
      }
      return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: null }
    })
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    await live($, 'on')
    const first = drain($.turn.step({ turnId: 't', index: 0, model: 'm', messageCount: 1 }))
    await spokenAtLeast(1)
    await live($, 'stop')
    release()
    await first
    await drain($.turn.step({ turnId: 't', index: 1, model: 'm', messageCount: 1 }))
    await spokenAtLeast(2)
    expect(spoken).toEqual(['Here is the first long sentence.', 'The next step speaks again.'])
    await live($, 'off')
  })

  test('the turn is aborted when the side voice hears a wish to stop, and what was heard is sent', async ($, on) => {
    const { submitted, aborted, hear, side } = mockHost(on)
    side.reply = 'STOP'
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    await live($, 'on')
    await $.turn.start({ turnId: 't1', text: 'plan the release' })
    hear('Wait, stop, check the tests first.')
    await settle($, () => submitted.length > 0)
    expect(aborted).toEqual(['t1'])
    expect(submitted).toEqual([
      '[The user interrupted you by voice before you said anything aloud.]\nWait, stop, check the tests first.',
    ])
    await live($, 'off')
  })

  test('a short answer after Claude has stopped speaking is sent, not taken for echo', async ($, on) => {
    const { submitted, spokenAtLeast, hear } = mockHost(on)
    on('turn.step', async function* (_$, e) {
      yield { kind: 'text' as const, index: 0, text: 'Should we use Redis or Memcached here?\n' }
      return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: null }
    })
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    await live($, 'on')
    await drain($.turn.step({ turnId: 't', index: 0, model: 'm', messageCount: 1 }))
    await spokenAtLeast(1)
    // Wait for the sentence to finish playing, so its end time is known.
    for (let trip = 0; trip < 50; trip += 1) {
      if ((await live($, 'status')).text?.includes('spoken this session: 1') === true) break
    }
    await live($, 'status')
    const now = Date.now()
    // Heard while the sentence played: its echo.
    hear('Memcached.', { start: now - 200, end: now })
    // Heard five seconds after it ended: the person's answer, though Claude said the word.
    hear('Redis.', { start: now + 5000, end: now + 5600 })
    await settle($, () => submitted.length > 0)
    expect(submitted).toEqual(['Redis.'])
    await live($, 'off')
  })

  test('an interruption aborts the main turn while a subagent runs', async ($, on) => {
    const { submitted, aborted, hear, side } = mockHost(on)
    side.reply = 'STOP'
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    await live($, 'on')
    await $.turn.start({ turnId: 't1', text: 'plan the release' })
    await $.turn.start({ turnId: 's1', text: 'look around', agentId: 'a1' })
    hear('Wait, stop, check the tests first.')
    await settle($, () => submitted.length > 0)
    expect(aborted).toEqual(['t1'])
    await live($, 'off')
  })

  test('a step that cannot be undone waits for a click when the request was spoken', async ($, on) => {
    const { submitted, hear } = mockHost(on)
    on('tool.check', () => ({ decision: 'allow' as const }))
    const check = async (tool: string, input: unknown) => (await $.tool.check({ tool, input })).decision
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    await live($, 'on')

    // A typed request: the guard stays out of it.
    await $.prompt.submit({ text: 'clean the build folder', origin: { kind: 'composer' }, wait: false })
    await $.turn.start({ turnId: 't1', text: 'clean the build folder' })
    expect(await check('Bash', { command: 'rm -rf build' })).toBe('allow')
    await $.turn.complete({ turnId: 't1', answer: '', durationMs: 1, isAborted: false, reason: 'answer' })

    // The same request, spoken.
    hear('Clean the build folder please.')
    await settle($, () => submitted.length > 1)
    await $.turn.start({ turnId: 't2', text: 'Clean the build folder please.' })
    const held = await $.tool.check({ tool: 'Bash', input: { command: 'rm -rf build' } })
    expect(held.decision).toBe('ask')
    expect(held.reason).toContain('deletes files')
    expect(await check('mcp__gmail__send_message', { to: 'a@b.c' })).toBe('ask')
    expect(await check('Bash', { command: 'ls build' })).toBe('allow')
    expect(await check('Edit', { file_path: '/w/a.ts' })).toBe('allow')
    await $.turn.complete({ turnId: 't2', answer: '', durationMs: 1, isAborted: false, reason: 'answer' })

    // Typed again: allowed again.
    await $.prompt.submit({ text: 'yes, delete it', origin: { kind: 'composer' }, wait: false })
    await $.turn.start({ turnId: 't3', text: 'yes, delete it' })
    expect(await check('Bash', { command: 'rm -rf build' })).toBe('allow')
    await live($, 'off')
  })

  test('the guard never loosens a refusal, and says aloud that a step is waiting', async ($, on) => {
    const { submitted, spoken, spokenAtLeast, hear } = mockHost(on)
    on('tool.check', (_$, e) =>
      (e.input as { command?: string }).command?.includes('prod') === true
        ? { decision: 'deny' as const, reason: 'managed rule' }
        : { decision: 'allow' as const },
    )
    on('tool.call', () => ({ result: {} }))
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    await live($, 'on')
    hear('Delete the old build output.')
    await settle($, () => submitted.length > 0)
    await $.turn.start({ turnId: 't1', text: 'Delete the old build output.' })

    const refused = await $.tool.check({ tool: 'Bash', input: { command: 'rm -rf /prod' } })
    expect(refused).toEqual({ decision: 'deny', reason: 'managed rule' })

    await $.tool.call({ tool: 'Bash', command: 'rm -rf build' })
    await spokenAtLeast(1)
    expect(spoken).toEqual(['That step needs your click on screen.'])
    expect((await live($, 'status')).text).toContain('held for a click this session: 1')
    await live($, 'off')
  })

  test('stays silent while off and inside subagents', async ($, on) => {
    const { spoken } = mockHost(on)
    on('turn.step', async function* (_$, e) {
      yield { kind: 'text' as const, index: 0, text: 'Quiet please. Thank you very much.\n' }
      return { turnId: e.turnId, index: e.index, answer: 'Quiet please.', toolUses: [], stopReason: 'end_turn' as const, usage: null }
    })
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })

    await drain($.turn.step({ turnId: 't', index: 0, model: 'm', messageCount: 1 }))
    await live($, 'on')
    await drain($.turn.step({ turnId: 't', index: 1, model: 'm', messageCount: 1, agentId: 'sub' }))
    // Two more trips through the engine: anything the mod had started would have reached the player by now.
    await live($, 'status')
    await live($, 'off')
    expect(spoken).toEqual([])
  })
})
