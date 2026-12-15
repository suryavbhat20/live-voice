/**
 * The side voice: what answers the person while the main turn keeps working.
 *
 * It is one small request to a small model, with no tools and no conversation:
 * only a short brief of what the working side is doing. The first word of its
 * reply says where the person's words go: answered here, handed on to the
 * working side, or the work stopped.
 * (The split OpenAI's realtime voice models use: one voice holds the
 * conversation, another model does the work, and the two run independently.)
 */

export type SideRoute = 'say' | 'pass' | 'stop'

/** A stop that needs no judgment: cancelling must not wait on a model. */
export const isBareStop = (heard: string): boolean =>
  /^\W*(stop|cancel)([\s,]+(it|that|this|now|please))*\W*$/i.test(heard)

/**
 * "Turn off live mode", as speech recognition may spell it ("life mode", "my
 * mode"): acted on with no model asked. A long sentence that only mentions it,
 * or says not to, is left.
 */
const OFF_WISH =
  /\b(turn|switch|shut)\s+(off|of)\s+(the\s+|this\s+|your\s+|my\s+)?(li[vf]e|(voice\s+)?mode)\b|\b(turn|switch|shut)\s+(the\s+|this\s+|your\s+|my\s+)?(li[vf]e(\s+(voice|mode|mod))?|(voice\s+)?mode)\s+(off|of)\b|\bli[vf]e\s+(voice|mode|mod)\s+(off|of)\b|\bstop\s+listening\b/i
const wishesOff = (said: string): boolean =>
  said.trim().split(/\s+/).length <= 12 && !/\b(don'?t|do not|never|not)\b/i.test(said) && OFF_WISH.test(said)

/** The last sentence alone counts too: Claude's own voice, misheard, may sit in front of the person's words. */
export const isLiveOff = (heard: string): boolean =>
  wishesOff(heard) || wishesOff(heard.trim().split(/(?<=[.!?])\s+/).pop() ?? '')

/** One tool call under way, in words the side voice can repeat. */
export function describeCall(call: Readonly<Record<string, unknown>>): string {
  const args: Record<string, unknown> = { ...call }
  for (const key of ['tool', 'tool_use_id', 'agentId', 'requestMeta']) delete args[key]
  const hint = typeof args.description === 'string' ? args.description : JSON.stringify(args)
  return `${String(call.tool)} (${hint.slice(0, 160)})`
}

export type SideFacts = {
  /** What the person said, as the listener heard it. */
  heard: string
  /** The request the working side is on, as the turn began with it. */
  task: string
  /** The working side's tool calls under way. */
  running: readonly string[]
  /** What the working side has said aloud this turn. */
  said: string
  /** Side talk earlier in this turn. */
  earlier: readonly string[]
}

/** The side voice's standing rules, its system prompt. `length` is the reply length in force. */
export const sideRules = (length: string): string =>
  [
    'You are the voice of a coding assistant that is in the middle of a task. You talk with the user while it keeps working. Speak as the assistant itself: say "I", never "the assistant", and call the user "you".',
    'You have no tools. You see only the short brief in the message: not the conversation, the code or any result.',
    "The user's words come from speech recognition, so a word may be wrong.",
    'Begin with exactly one of these words, alone on the first line:',
    'SAY: you answer yourself. This is the usual choice. It covers small talk, greetings (also to someone else in the room), thanks, whether you can hear, the user saying what they are about to do, questions about you or about what you can do, and any general question that needs no knowledge of this project. It also covers what the brief answers: what is running now, what was just said. Asking whether the running tool has finished, or what it found, is SAY: tell them it is still running. Words that make no sense are SAY too: ask them to say it again. Then the answer.',
    'PASS: only for words meant for the work: an instruction, a correction or new information for the task, or a question about this project, its code, what a change will do or the reasons for a choice, which the brief does not answer. Then one short neutral line such as "Okay, I will take that up."; promise no outcome and answer nothing yourself.',
    'STOP: the user clearly asks to stop, cancel or drop the work. Then nothing. When unsure it is PASS, never STOP.',
    'Never guess a result, a reason or a fact about the project that the brief does not give. A question about the project or the work whose answer would be "I do not know" or "I will check" is PASS, not SAY.',
    'What follows the first line is read aloud to the user, word for word. Write only what you say to them. Never describe what they said, never explain which word you chose, and never write "the user".',
    'Answer only what was asked, then end. Do not add what the work is doing, or that it is still running, unless they asked about the work.',
    `Plain short sentences, no markdown. ${length}`,
  ].join('\n')

/** A long text held to its opening and its end, where a spoken prompt keeps the person's words. */
const held = (text: string, size: number): string =>
  text.length <= size ? text : `${text.slice(0, size / 2)} ... ${text.slice(-size / 2)}`

/** The side voice's whole view of the work: a few lines, whatever the conversation's length. */
export function sideBrief({ heard, task, running, said, earlier }: SideFacts): string {
  return [
    task === '' ? 'The assistant is working.' : `The assistant is working on this request from the user: "${held(task, 600)}"`,
    running.length > 0
      ? `It is running right now: ${running.join('; ')}.`
      : 'It is running no tool right now: it is thinking or writing.',
    said === '' ? 'It has said nothing aloud this turn.' : `This turn it has said aloud: "${held(said, 800)}"`,
    ...(earlier.length > 0 ? ['Side talk earlier in this turn:', ...earlier.slice(-8)] : []),
    `The user just said aloud: "${heard}"`,
  ].join('\n')
}

/** Splits the side voice's reply into where the words go and what to say aloud. */
export function readSide(reply: string): { route: SideRoute; text: string } {
  const match = /^\s*(SAY|PASS|STOP)\b[\s:.-]*/.exec(reply)
  const word = match?.[1]
  // No route named: it answered, so say it; unless the answer is the line that promises to hand the words on.
  if (match === null || word === undefined) {
    return { route: /^\W*ok(ay)?[,.]? i('ll| will) (take|pass) (that|it|this) (up|on)\b/i.test(reply) ? 'pass' : 'say', text: reply.trim() }
  }
  return { route: word.toLowerCase() as SideRoute, text: reply.slice(match[0].length).trim() }
}

/** The row that tells the working side what was said and answered beside it. */
export const sideNote = (heard: string, answer: string): string =>
  `While you were working, the user said by voice: "${heard}". The live-voice side voice answered aloud: "${answer}". Nothing is asked of you: carry on, and do not answer it again.`

/** The notice the person reads on screen: what was heard and what the side voice said. */
export const sideShown = (heard: string, answer: string): string =>
  `You, by voice: ${heard}\nSide voice: ${answer}`

/** The prompt that hands the person's words to the turn under way. */
export const handedOn = (heard: string, answer: string): string =>
  `[Said by voice while you were working; the side voice told the user: "${answer}". Take this into the work under way, and say one short line when you act on it.]\n${heard}`
