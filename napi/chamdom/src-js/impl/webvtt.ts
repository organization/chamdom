import { binding } from '../native.ts'

export interface CueSettings {
  vertical: string
  snapToLines: boolean
  line: number | 'auto'
  lineAlign: string
  position: number | 'auto'
  positionAlign: string
  size: number
  align: string
}

export interface ParsedCue extends CueSettings {
  id: string
  startTime: number
  endTime: number
  text: string
}

export const defaultSettings = (): CueSettings => ({
  vertical: '',
  snapToLines: true,
  line: 'auto',
  lineAlign: 'start',
  position: 'auto',
  positionAlign: 'auto',
  size: 100,
  align: 'center',
})

const isDigit = (c: string | undefined): boolean => c !== undefined && c >= '0' && c <= '9'
const WHITESPACE = new Set([' ', '\t', '\n', '\f', '\r'])

class Cursor {
  position = 0
  readonly input: string

  constructor(input: string) {
    this.input = input
  }

  peek(): string | undefined {
    return this.input[this.position]
  }

  collect(predicate: (c: string) => boolean): string {
    const start = this.position
    while (this.position < this.input.length && predicate(this.input[this.position])) {
      this.position++
    }
    return this.input.slice(start, this.position)
  }

  skipWhitespace(): void {
    this.collect((c) => WHITESPACE.has(c))
  }
}

export function collectTimestamp(cursor: Cursor): number | null {
  let hours = false
  if (!isDigit(cursor.peek())) {
    return null
  }
  let digits = cursor.collect(isDigit)
  let value1 = Number(digits)
  if (digits.length !== 2 || value1 > 59) {
    hours = true
  }
  if (cursor.peek() !== ':') {
    return null
  }
  cursor.position++
  if (!isDigit(cursor.peek())) {
    return null
  }
  digits = cursor.collect(isDigit)
  if (digits.length !== 2) {
    return null
  }
  let value2 = Number(digits)
  let value3: number
  if (hours || cursor.peek() === ':') {
    if (cursor.peek() !== ':') {
      return null
    }
    cursor.position++
    if (!isDigit(cursor.peek())) {
      return null
    }
    digits = cursor.collect(isDigit)
    if (digits.length !== 2) {
      return null
    }
    value3 = Number(digits)
  } else {
    value3 = value2
    value2 = value1
    value1 = 0
  }
  if (cursor.peek() !== '.') {
    return null
  }
  cursor.position++
  if (!isDigit(cursor.peek())) {
    return null
  }
  digits = cursor.collect(isDigit)
  if (digits.length !== 3) {
    return null
  }
  if (value2 > 59 || value3 > 59) {
    return null
  }
  return value1 * 3600 + value2 * 60 + value3 + Number(digits) / 1000
}

function percentage(value: string): number | null {
  if (!/^\d+(?:\.\d+)?%$/.test(value)) {
    return null
  }
  const number = Number.parseFloat(value.slice(0, -1))
  return number < 0 || number > 100 ? null : number
}

function linePosition(value: string): number | null {
  if (!/\d/.test(value)) {
    return null
  }
  if (value.endsWith('%')) {
    return percentage(value)
  }
  if (!/^-?(?:\d+|\d+\.\d+)$/.test(value)) {
    return null
  }
  return Number.parseFloat(value)
}

function splitPair(value: string): [string, string | null] {
  const comma = value.indexOf(',')
  return comma === -1 ? [value, null] : [value.slice(0, comma), value.slice(comma + 1)]
}

export function parseSettings(input: string, cue: CueSettings): void {
  for (const setting of input.split(/[ \t\n\f\r]+/)) {
    const colon = setting.indexOf(':')
    if (colon <= 0 || colon === setting.length - 1) {
      continue
    }
    const name = setting.slice(0, colon)
    const value = setting.slice(colon + 1)
    switch (name) {
      case 'vertical':
        if (value === 'rl' || value === 'lr') {
          cue.vertical = value
        }
        break
      case 'line': {
        const [position, align] = splitPair(value)
        const number = linePosition(position)
        if (number === null || (align !== null && !['start', 'center', 'end'].includes(align))) {
          break
        }
        if (align !== null) {
          cue.lineAlign = align
        }
        cue.line = number
        cue.snapToLines = !position.endsWith('%')
        break
      }
      case 'position': {
        const [position, align] = splitPair(value)
        const number = percentage(position)
        if (number === null || (align !== null && !['line-left', 'center', 'line-right'].includes(align))) {
          break
        }
        if (align !== null) {
          cue.positionAlign = align
        }
        cue.position = number
        break
      }
      case 'size': {
        const number = percentage(value)
        if (number !== null) {
          cue.size = number
        }
        break
      }
      case 'align':
        if (['start', 'center', 'end', 'left', 'right'].includes(value)) {
          cue.align = value
        }
        break
    }
  }
}

function timingsAndSettings(line: string, cue: ParsedCue): boolean {
  const cursor = new Cursor(line)
  cursor.skipWhitespace()
  const start = collectTimestamp(cursor)
  if (start === null) {
    return false
  }
  cursor.skipWhitespace()
  if (line.slice(cursor.position, cursor.position + 3) !== '-->') {
    return false
  }
  cursor.position += 3
  cursor.skipWhitespace()
  const end = collectTimestamp(cursor)
  if (end === null) {
    return false
  }
  cue.startTime = start
  cue.endTime = end
  parseSettings(line.slice(cursor.position), cue)
  return true
}

interface Parser {
  cursor: Cursor
  seenCue: boolean
}

function collectBlock(parser: Parser, inHeader: boolean): ParsedCue | null {
  const { cursor } = parser
  let lineCount = 0
  let previous = cursor.position
  let buffer = ''
  let seenEOF = false
  let seenArrow = false
  let cue: ParsedCue | null = null
  for (;;) {
    const line = cursor.collect((c) => c !== '\n')
    lineCount++
    if (cursor.position >= cursor.input.length) {
      seenEOF = true
    } else {
      cursor.position++
    }
    if (line.includes('-->')) {
      if (!inHeader && (lineCount === 1 || (lineCount === 2 && !seenArrow))) {
        seenArrow = true
        previous = cursor.position
        const created: ParsedCue = { id: buffer, startTime: 0, endTime: 0, text: '', ...defaultSettings() }
        if (timingsAndSettings(line, created)) {
          cue = created
          buffer = ''
          parser.seenCue = true
        } else {
          cue = null
        }
      } else {
        cursor.position = previous
        break
      }
    } else if (line === '') {
      break
    } else {
      if (!inHeader && lineCount === 2 && !parser.seenCue && /^(?:STYLE|REGION)[ \t]*$/.test(buffer)) {
        buffer = ''
      }
      if (buffer !== '') {
        buffer += '\n'
      }
      buffer += line
      previous = cursor.position
    }
    if (seenEOF) {
      break
    }
  }
  if (cue !== null) {
    cue.text = buffer
  }
  return cue
}

export function parseWebVTT(source: string): ParsedCue[] | null {
  const input = source.replaceAll('\0', '�').replace(/\r\n?/g, '\n')
  if (
    input.length < 6 ||
    !input.startsWith('WEBVTT') ||
    (input.length > 6 && input[6] !== ' ' && input[6] !== '\t' && input[6] !== '\n')
  ) {
    return null
  }
  const cursor = new Cursor(input)
  const parser: Parser = { cursor, seenCue: false }
  const cues: ParsedCue[] = []
  cursor.collect((c) => c !== '\n')
  if (cursor.position >= input.length) {
    return cues
  }
  cursor.position++
  if (cursor.position >= input.length) {
    return cues
  }
  if (cursor.peek() !== '\n') {
    collectBlock(parser, true)
  } else {
    cursor.position++
  }
  cursor.collect((c) => c === '\n')
  while (cursor.position < input.length) {
    const block = collectBlock(parser, false)
    if (block !== null) {
      cues.push(block)
    }
    cursor.collect((c) => c === '\n')
  }
  return cues
}

type Token =
  | { type: 'string'; value: string }
  | { type: 'start'; name: string; classes: string[]; annotation: string | null }
  | { type: 'end'; name: string }
  | { type: 'timestamp'; value: string }

function characterReference(cursor: Cursor, allowed: string | null): string | null {
  const next = cursor.input[cursor.position + 1]
  if (next === undefined || next === allowed || /[\t\n\f <&]/.test(next)) {
    return null
  }
  const reference = binding.characterReference(cursor.input.slice(cursor.position + 1, cursor.position + 41))
  if (reference === null || reference === undefined) {
    return null
  }
  cursor.position += reference.length
  return reference.value
}

function nextToken(cursor: Cursor): Token {
  let state = 'data'
  let result = ''
  let buffer = ''
  const classes: string[] = []
  const annotation = (): string => buffer.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '').replace(/[\t\n\f\r ]+/g, ' ')
  for (;;) {
    const c = cursor.peek()
    switch (state) {
      case 'data':
        if (c === '&') {
          const decoded = characterReference(cursor, null)
          result += decoded ?? '&'
        } else if (c === '<') {
          if (result === '') {
            state = 'tag'
          } else {
            return { type: 'string', value: result }
          }
        } else if (c === undefined) {
          return { type: 'string', value: result }
        } else {
          result += c
        }
        break
      case 'tag':
        if (c === '\t' || c === '\n' || c === '\f' || c === ' ') {
          state = 'annotation'
        } else if (c === '.') {
          state = 'class'
        } else if (c === '/') {
          state = 'end'
        } else if (isDigit(c)) {
          buffer = c!
          state = 'timestamp'
        } else if (c === '>' || c === undefined) {
          if (c === '>') {
            cursor.position++
          }
          return { type: 'start', name: '', classes: [], annotation: null }
        } else {
          result = c
          state = 'start'
        }
        break
      case 'start':
        if (c === '\t' || c === '\f' || c === ' ') {
          state = 'annotation'
        } else if (c === '\n') {
          buffer = c
          state = 'annotation'
        } else if (c === '.') {
          state = 'class'
        } else if (c === '>' || c === undefined) {
          if (c === '>') {
            cursor.position++
          }
          return { type: 'start', name: result, classes: [], annotation: null }
        } else {
          result += c
        }
        break
      case 'class':
        if (c === '\t' || c === '\f' || c === ' ') {
          classes.push(buffer)
          buffer = ''
          state = 'annotation'
        } else if (c === '\n') {
          classes.push(buffer)
          buffer = c
          state = 'annotation'
        } else if (c === '.') {
          classes.push(buffer)
          buffer = ''
        } else if (c === '>' || c === undefined) {
          if (c === '>') {
            cursor.position++
          }
          classes.push(buffer)
          return { type: 'start', name: result, classes, annotation: null }
        } else {
          buffer += c
        }
        break
      case 'annotation':
        if (c === '&') {
          buffer += characterReference(cursor, '>') ?? '&'
        } else if (c === '>' || c === undefined) {
          if (c === '>') {
            cursor.position++
          }
          return { type: 'start', name: result, classes, annotation: annotation() }
        } else {
          buffer += c
        }
        break
      case 'end':
        if (c === '>' || c === undefined) {
          if (c === '>') {
            cursor.position++
          }
          return { type: 'end', name: result }
        }
        result += c
        break
      case 'timestamp':
        if (c === '>' || c === undefined) {
          if (c === '>') {
            cursor.position++
          }
          return { type: 'timestamp', value: buffer }
        }
        buffer += c
        break
    }
    cursor.position++
  }
}

interface CueNode {
  kind: string
  classes: string[]
  annotation: string
  language: string | null
  children: (CueNode | string | number)[]
  parent: CueNode | null
}

const INTERNAL = new Set(['c', 'i', 'b', 'u', 'ruby', 'rt', 'v', 'lang'])

export function parseCueText(text: string): CueNode {
  const cursor = new Cursor(text)
  const root: CueNode = { kind: '', classes: [], annotation: '', language: null, children: [], parent: null }
  let current = root
  const languages: string[] = []
  while (cursor.position < text.length) {
    const token = nextToken(cursor)
    if (token.type === 'string') {
      current.children.push(token.value)
    } else if (token.type === 'start') {
      if (!INTERNAL.has(token.name) || (token.name === 'rt' && current.kind !== 'ruby')) {
        continue
      }
      if (token.name === 'lang') {
        languages.push(token.annotation ?? '')
      }
      const node: CueNode = {
        kind: token.name,
        classes: token.classes.filter((name) => name !== ''),
        annotation: token.annotation ?? '',
        language: languages.at(-1) ?? null,
        children: [],
        parent: current,
      }
      current.children.push(node)
      current = node
    } else if (token.type === 'end') {
      if (token.name === current.kind && token.name !== 'lang' && current.parent !== null) {
        current = current.parent
      } else if (token.name === 'lang' && current.kind === 'lang') {
        current = current.parent!
        languages.pop()
      } else if (token.name === 'ruby' && current.kind === 'rt') {
        current = current.parent!.parent!
      }
    } else {
      const inner = new Cursor(token.value)
      const time = collectTimestamp(inner)
      if (time !== null && inner.position === token.value.length) {
        current.children.push(time)
      }
    }
  }
  return root
}

const pad = (value: number, length: number): string => String(value).padStart(length, '0')

function serializeTimestamp(time: number): string {
  const milliseconds = Math.round(time * 1000)
  const hours = Math.floor(milliseconds / 3600000)
  const minutes = Math.floor(milliseconds / 60000) % 60
  const seconds = Math.floor(milliseconds / 1000) % 60
  return `${pad(hours, 2)}:${pad(minutes, 2)}:${pad(seconds, 2)}.${pad(milliseconds % 1000, 3)}`
}

const ELEMENTS: Record<string, string> = {
  c: 'span',
  v: 'span',
  lang: 'span',
  i: 'i',
  b: 'b',
  u: 'u',
  ruby: 'ruby',
  rt: 'rt',
}

export function cueFragment(document: number, text: string): number {
  const fragment = binding.createDocumentFragment(document)
  const build = (parent: number, node: CueNode): void => {
    for (const child of node.children) {
      if (typeof child === 'string') {
        binding.insertBefore(parent, binding.createText(document, child), 0)
      } else if (typeof child === 'number') {
        binding.insertBefore(
          parent,
          binding.createProcessingInstruction(document, 'timestamp', serializeTimestamp(child)),
          0,
        )
      } else {
        const element = binding.createElement(document, ELEMENTS[child.kind])
        if (child.classes.length > 0) {
          binding.setAttribute(element, 'class', child.classes.join(' '))
        }
        if (child.kind === 'v') {
          binding.setAttribute(element, 'title', child.annotation)
        } else if (child.kind === 'lang') {
          binding.setAttribute(element, 'lang', child.language ?? '')
        }
        binding.insertBefore(parent, element, 0)
        build(element, child)
      }
    }
  }
  const root = parseCueText(text)
  if (root.children.length === 0) {
    root.children.push('')
  }
  build(fragment, root)
  return fragment
}
