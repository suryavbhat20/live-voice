/**
 * Text handling for spoken replies: turning the model's streamed markdown
 * into plain sentences, one at a time, as the text arrives.
 *
 * Pure functions and one small state machine; nothing here touches `$`, so
 * the test file imports it directly.
 */

const ABBREVIATIONS = new Set([
  'e.g', 'i.e', 'etc', 'vs', 'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st',
  'no', 'inc', 'ltd', 'co', 'approx', 'dept', 'fig', 'al', 'cf', 'p', 'pp',
])

/**
 * Cuts the complete sentences off the front of `text`: everything up to a
 * sentence end that is followed by whitespace. The remainder may still be
 * growing, so it stays.
 */
export function cutSentences(text: string): { done: string[]; rest: string } {
  const done: string[] = []
  let start = 0
  const boundary = /[.!?]+["')\]]*(?=\s)/g
  let match: RegExpExecArray | null
  while ((match = boundary.exec(text)) !== null) {
    const end = match.index + match[0].length
    const before = text.slice(start, match.index)
    // A decimal point or a version number: 3.5 or v2.1
    if (/\d$/.test(before) && /^\.\d/.test(text.slice(match.index))) continue
    // A known abbreviation: e.g. or Dr.
    const lastWord = before.match(/([A-Za-z][A-Za-z.]*)$/)?.[1]?.toLowerCase().replace(/\.$/, '')
    if (lastWord !== undefined && ABBREVIATIONS.has(lastWord) && match[0] === '.') continue
    // A single capital letter: an initial, as in J. Smith
    if (/\b[A-Z]$/.test(before) && match[0] === '.') continue
    done.push(text.slice(start, end))
    start = end
  }
  return { done, rest: text.slice(start) }
}

/**
 * Turns one segment of markdown into text a synthesizer reads well: no
 * fences, headers, emphasis marks, links, tables or list bullets.
 */
export function toSpeakable(segment: string): string {
  let text = segment
  text = text.replace(/```[\s\S]*?```/g, ' code omitted. ')
  text = text.replace(/`([^`\n]*)`/g, '$1')
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, '')
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  text = text.replace(/https?:\/\/\S+/g, 'link')
  text = text.replace(/<[^>\n]+>/g, '')
  text = text.replace(/^\s{0,3}#{1,6}\s+/gm, '')
  text = text.replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
  text = text.replace(/^\s*>\s?/gm, '')
  text = text.replace(/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/gm, '')
  text = text.replace(/\|/g, ', ')
  text = text.replace(/(\*\*|__)(.*?)\1/g, '$2')
  text = text.replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,;:!?]|$)/g, '$1$2')
  text = text.replace(/~~(.*?)~~/g, '$1')
  text = text.replace(/[ \t]+/g, ' ')
  text = text.replace(/\s*\n\s*/g, ' ')
  return text.trim()
}

/**
 * A streaming sentence splitter: `push` the text as it arrives and get back
 * the sentences that are complete; `flush` returns what is left at the end.
 *
 * Fenced code is dropped and announced once. A sentence shorter than
 * `minChars` is held and joined with the next so the synthesizer is not
 * handed fragments like "Yes." on their own.
 */
export class Sentencer {
  private buffer = ''
  private inFence = false
  private held = ''

  constructor(private readonly minChars = 16) {}

  push(text: string): string[] {
    this.buffer += text
    const raw: string[] = []
    let newline: number
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline)
      this.buffer = this.buffer.slice(newline + 1)
      raw.push(...this.completeLine(line))
    }
    if (!this.inFence) {
      const { done, rest } = cutSentences(this.buffer)
      this.buffer = rest
      raw.push(...done)
    }
    return this.emit(raw)
  }

  flush(): string[] {
    const raw: string[] = []
    if (this.buffer.trim() !== '') raw.push(...this.completeLine(this.buffer))
    this.buffer = ''
    const out = this.emit(raw)
    if (this.held !== '') {
      out.push(this.held)
      this.held = ''
    }
    return out
  }

  private completeLine(line: string): string[] {
    if (/^\s{0,3}(```|~~~)/.test(line)) {
      this.inFence = !this.inFence
      return this.inFence ? ['Code omitted.'] : []
    }
    if (this.inFence) return []
    const { done, rest } = cutSentences(line + ' ')
    if (rest.trim() !== '') done.push(rest)
    return done
  }

  private emit(raw: string[]): string[] {
    const out: string[] = []
    for (const segment of raw) {
      const spoken = toSpeakable(segment)
      if (spoken === '') continue
      const joined = this.held === '' ? spoken : `${this.held} ${spoken}`
      if (joined.length < this.minChars) {
        this.held = joined
        continue
      }
      this.held = ''
      out.push(joined)
    }
    return out
  }
}

const wordsOf = (text: string): string[] => text.toLowerCase().match(/[a-z0-9']+/g) ?? []

/**
 * Tells the person's voice from Claude's own coming back through the
 * speakers: the words of `heard` that do not repeat the `spoken` sentences.
 * Echo repeats Claude's words in Claude's order, so a heard word counts as
 * echo only when it and a neighbour follow each other in what was spoken;
 * a person reusing a few of the same words in their own order stays novel.
 * A single heard word is echo when Claude said it at all.
 */
export function novelWords(heard: string, spoken: readonly string[]): { novel: string[]; total: number } {
  const said = spoken.flatMap(wordsOf)
  const words = wordsOf(heard)
  if (words.length === 1) return { novel: said.includes(words[0] as string) ? [] : words, total: 1 }
  const pairs = new Set(said.slice(1).map((word, i) => `${said[i]} ${word}`))
  const isPair = (i: number): boolean => i >= 0 && i + 1 < words.length && pairs.has(`${words[i]} ${words[i + 1]}`)
  return { novel: words.filter((_word, i) => !isPair(i - 1) && !isPair(i)), total: words.length }
}

