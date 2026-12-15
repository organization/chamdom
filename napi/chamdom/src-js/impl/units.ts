export interface Length {
  pct: number
  px: number
}

export const ABSOLUTE_LENGTHS: Record<string, number> = {
  px: 1,
  cm: 96 / 2.54,
  mm: 96 / 25.4,
  q: 96 / 101.6,
  in: 96,
  pt: 96 / 72,
  pc: 16,
}

export const ANGLES: Record<string, number> = { deg: 1, rad: 180 / Math.PI, grad: 0.9, turn: 360 }

interface Token {
  kind: string
  value: number
  unit: string
}

function tokenize(text: string): Token[] | null {
  const tokens: Token[] = []
  const pattern = /\s*(?:(calc\()|([()*/+-])|([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(%|[a-z]+)?)/giy
  let index = 0
  while (index < text.length) {
    pattern.lastIndex = index
    const match = pattern.exec(text)
    if (match === null || match[0].length === 0) {
      return text.slice(index).trim() === '' ? tokens : null
    }
    index = pattern.lastIndex
    if (match[1] !== undefined) {
      tokens.push({ kind: '(', value: 0, unit: '' })
    } else if (match[2] !== undefined) {
      tokens.push({ kind: match[2], value: 0, unit: '' })
    } else {
      tokens.push({ kind: 'n', value: Number(match[3]), unit: (match[4] ?? '').toLowerCase() })
    }
  }
  return tokens
}

interface Linear {
  pct: number
  px: number
  scalar: boolean
}

function evaluate(tokens: Token[], units: Record<string, number>): Linear | null {
  let position = 0
  const factor = (): Linear | null => {
    const token = tokens[position++]
    if (token === undefined) {
      return null
    }
    if (token.kind === '(') {
      const value = expression()
      return tokens[position++]?.kind === ')' ? value : null
    }
    if (token.kind === '-') {
      const value = factor()
      return value === null ? null : { pct: -value.pct, px: -value.px, scalar: value.scalar }
    }
    if (token.kind !== 'n') {
      return null
    }
    if (token.unit === '') {
      return { pct: 0, px: token.value, scalar: true }
    }
    if (token.unit === '%') {
      return { pct: token.value, px: 0, scalar: false }
    }
    const scale = units[token.unit]
    return scale === undefined ? null : { pct: 0, px: token.value * scale, scalar: false }
  }
  const term = (): Linear | null => {
    let left = factor()
    while (left !== null && (tokens[position]?.kind === '*' || tokens[position]?.kind === '/')) {
      const operator = tokens[position++].kind
      const right = factor()
      if (right === null || (operator === '/' && !right.scalar) || (!left.scalar && !right.scalar)) {
        return null
      }
      if (operator === '/') {
        left = { pct: left.pct / right.px, px: left.px / right.px, scalar: left.scalar }
      } else if (right.scalar) {
        left = { pct: left.pct * right.px, px: left.px * right.px, scalar: left.scalar }
      } else {
        left = { pct: right.pct * left.px, px: right.px * left.px, scalar: false }
      }
    }
    return left
  }
  const expression = (): Linear | null => {
    let left = term()
    while (left !== null && (tokens[position]?.kind === '+' || tokens[position]?.kind === '-')) {
      const sign = tokens[position++].kind === '+' ? 1 : -1
      const right = term()
      if (right === null || right.scalar !== left.scalar) {
        return null
      }
      left = { pct: left.pct + sign * right.pct, px: left.px + sign * right.px, scalar: left.scalar }
    }
    return left
  }
  const value = expression()
  return value !== null && position === tokens.length ? value : null
}

function linear(text: string, units: Record<string, number>): Linear | null {
  const tokens = tokenize(text.trim())
  return tokens === null || tokens.length === 0 ? null : evaluate(tokens, units)
}

export function parseNumber(text: string): number | null {
  const value = linear(text, ABSOLUTE_LENGTHS)
  return value !== null && value.scalar ? value.px : null
}

export function parseLength(text: string): Length | null {
  const value = linear(text, ABSOLUTE_LENGTHS)
  if (value === null || (value.scalar && value.px !== 0)) {
    return null
  }
  return { pct: value.pct, px: value.px }
}

export function parseDimension(text: string, units: Record<string, number>): number | null {
  const value = linear(text, units)
  return value === null || value.pct !== 0 || (value.scalar && value.px !== 0) ? null : value.px
}
