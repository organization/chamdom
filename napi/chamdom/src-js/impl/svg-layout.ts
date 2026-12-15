import { ELEMENT_NODE, NS_SVG, TEXT_NODE, binding, elementLocalName, namespaceOf } from '../native.ts'
import { getAttributeValue } from './element.ts'
import { hooks } from './hooks.ts'
import { from2D } from './matrix.ts'
import {
  firstChildOf,
  isInclusiveAncestor,
  kindOf,
  lastChildOf,
  nextSiblingOf,
  parentOf,
  previousSiblingOf,
  rootOf,
} from './tree.ts'
import { percentDecode } from './window.ts'

type Affine = [number, number, number, number, number, number]

export interface SvgBox {
  x: number
  y: number
  width: number
  height: number
}

const IDENTITY: Affine = [1, 0, 0, 1, 0, 0]
const XLINK = 'http://www.w3.org/1999/xlink'

const compose = (m: Affine, n: Affine): Affine => [
  m[0] * n[0] + m[2] * n[1],
  m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3],
  m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4],
  m[1] * n[4] + m[3] * n[5] + m[5],
]

const point = (m: Affine, x: number, y: number): [number, number] => [
  m[0] * x + m[2] * y + m[4],
  m[1] * x + m[3] * y + m[5],
]

function inverse(m: Affine): Affine | null {
  const det = m[0] * m[3] - m[1] * m[2]
  if (det === 0) {
    return null
  }
  return [
    m[3] / det,
    -m[1] / det,
    -m[2] / det,
    m[0] / det,
    (m[2] * m[5] - m[3] * m[4]) / det,
    (m[1] * m[4] - m[0] * m[5]) / det,
  ]
}

const translate = (x: number, y: number): Affine => [1, 0, 0, 1, x, y]

function bounds(m: Affine, box: SvgBox): SvgBox {
  const corners = [
    point(m, box.x, box.y),
    point(m, box.x + box.width, box.y),
    point(m, box.x + box.width, box.y + box.height),
    point(m, box.x, box.y + box.height),
  ]
  const xs = corners.map(([x]) => x)
  const ys = corners.map(([, y]) => y)
  const left = Math.min(...xs)
  const top = Math.min(...ys)
  return { x: left, y: top, width: Math.max(...xs) - left, height: Math.max(...ys) - top }
}

function unite(a: SvgBox | null, b: SvgBox | null): SvgBox | null {
  if (a === null || b === null) {
    return a ?? b
  }
  const left = Math.min(a.x, b.x)
  const top = Math.min(a.y, b.y)
  return {
    x: left,
    y: top,
    width: Math.max(a.x + a.width, b.x + b.width) - left,
    height: Math.max(a.y + a.height, b.y + b.height) - top,
  }
}

const isSvg = (id: number): boolean => id !== 0 && kindOf(id) === ELEMENT_NODE && namespaceOf(id) === NS_SVG

const style = (id: number, property: string): string => binding.computedValue(id, property) ?? ''

const NOT_RENDERED = new Set([
  'defs',
  'symbol',
  'clipPath',
  'mask',
  'pattern',
  'marker',
  'linearGradient',
  'radialGradient',
  'filter',
  'title',
  'desc',
  'metadata',
  'style',
  'script',
])

const CONTAINERS = new Set(['g', 'a', 'switch', 'svg'])
const TEXT_CONTENT = new Set(['text', 'tspan', 'textPath', 'a'])

export function outerSvg(id: number): number {
  if (!isSvg(id)) {
    return 0
  }
  let node = id
  for (let parent = parentOf(node); isSvg(parent); parent = parentOf(parent)) {
    if (NOT_RENDERED.has(elementLocalName(parent)) || elementLocalName(parent) === 'foreignObject') {
      return 0
    }
    node = parent
  }
  return node !== id && elementLocalName(node) === 'svg' && style(node, 'display') !== 'none' ? node : 0
}

const UNITS: Record<string, number> = {
  px: 1,
  in: 96,
  cm: 96 / 2.54,
  mm: 96 / 25.4,
  q: 96 / 101.6,
  pt: 96 / 72,
  pc: 16,
}

interface Viewport {
  width: number
  height: number
}

function resolveLength(id: number, value: string, basis: number): number {
  const match = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*([a-z%]*)\s*$/i.exec(value)
  if (match === null) {
    return 0
  }
  const number = Number(match[1])
  const unit = match[2].toLowerCase()
  if (unit === '%') {
    return (number * basis) / 100
  }
  if (unit === 'em' || unit === 'ex' || unit === 'rem') {
    const size = Number.parseFloat(style(id, 'font-size')) || 16
    return number * size * (unit === 'ex' ? 0.5 : 1)
  }
  if (unit === 'vw' || unit === 'vh') {
    const view = hooks.defaultView(rootOf(id)) as { innerWidth: number; innerHeight: number } | null
    return view === null ? 0 : (number * (unit === 'vw' ? view.innerWidth : view.innerHeight)) / 100
  }
  return number * (UNITS[unit === '' ? 'px' : unit] ?? 1)
}

function viewportOf(id: number): Viewport {
  for (let node = parentOf(id); isSvg(node); node = parentOf(node)) {
    if (elementLocalName(node) === 'svg') {
      const view = viewBox(node)
      if (view !== null) {
        return { width: view[2], height: view[3] }
      }
      return svgSize(node)
    }
  }
  return { width: 0, height: 0 }
}

function axisLength(id: number, value: string | null, axis: 'x' | 'y' | 'diagonal'): number {
  if (value === null || value === '' || value === 'auto') {
    return 0
  }
  const view = viewportOf(id)
  const basis =
    axis === 'x' ? view.width : axis === 'y' ? view.height : Math.hypot(view.width, view.height) / Math.SQRT2
  return resolveLength(id, value, basis)
}

const property = (id: number, name: string, axis: 'x' | 'y' | 'diagonal'): number =>
  axisLength(id, style(id, name) || getAttributeValue(id, name), axis)

const attribute = (id: number, name: string, axis: 'x' | 'y' | 'diagonal'): number =>
  axisLength(id, getAttributeValue(id, name), axis)

function viewBox(id: number): [number, number, number, number] | null {
  const values = (getAttributeValue(id, 'viewBox') ?? '')
    .trim()
    .split(/[\s,]+/)
    .map(Number)
  return values.length === 4 && values.every(Number.isFinite) && values[2] > 0 && values[3] > 0
    ? (values as [number, number, number, number])
    : null
}

function svgSize(id: number): Viewport {
  if (outerSvg(id) === 0) {
    const found = metricsOf(id)
    if (found !== null) {
      const [top, right, bottom, left] = found.edges
      return { width: found.width - left - right, height: found.height - top - bottom }
    }
  }
  const width = style(id, 'width')
  const height = style(id, 'height')
  return {
    width: width === 'auto' || width === '' ? axisLength(id, '100%', 'x') : property(id, 'width', 'x'),
    height: height === 'auto' || height === '' ? axisLength(id, '100%', 'y') : property(id, 'height', 'y'),
  }
}

function viewBoxTransform(id: number, size: Viewport): Affine {
  const view = viewBox(id)
  if (view === null) {
    return IDENTITY
  }
  const [x, y, width, height] = view
  const [align = 'xMidYMid', meet = 'meet'] = (getAttributeValue(id, 'preserveAspectRatio') ?? '')
    .trim()
    .split(/\s+/)
    .filter((part) => part !== '')
  let sx = size.width / width
  let sy = size.height / height
  if (align !== 'none') {
    const scale = meet === 'slice' ? Math.max(sx, sy) : Math.min(sx, sy)
    sx = scale
    sy = scale
  }
  const free = (axis: 'x' | 'y'): number => {
    const extra = axis === 'x' ? size.width - width * sx : size.height - height * sy
    const position = align.slice(axis === 'x' ? 1 : 5, axis === 'x' ? 4 : 8)
    return position === 'Mid' ? extra / 2 : position === 'Max' ? extra : 0
  }
  const tx = align === 'none' ? 0 : free('x')
  const ty = align === 'none' ? 0 : free('y')
  return [sx, 0, 0, sy, tx - x * sx, ty - y * sy]
}

interface OuterMetrics {
  x: number
  y: number
  width: number
  height: number
  edges: [number, number, number, number]
}

const outerMetrics = new Float64Array(21)

function metricsOf(id: number): OuterMetrics | null {
  if (!binding.layoutMetrics(id, outerMetrics, undefined)) {
    return null
  }
  const v = outerMetrics
  return {
    x: v[0],
    y: v[1],
    width: v[2],
    height: v[3],
    edges: [v[4] + v[8], v[5] + v[9], v[6] + v[10], v[7] + v[11]],
  }
}

const ANGLES: Record<string, number> = { deg: 1, rad: 180 / Math.PI, grad: 0.9, turn: 360, '': 1 }

function parseTransform(text: string, reference: SvgBox): Affine {
  let matrix = IDENTITY
  for (const [, name, body] of text.matchAll(/([a-zA-Z0-9]+)\s*\(([^)]*)\)/g)) {
    const args = body
      .trim()
      .split(/[\s,]+/)
      .filter((part) => part !== '')
    const length = (index: number, basis: number): number => {
      const value = args[index] ?? '0'
      return value.endsWith('%') ? (Number.parseFloat(value) * basis) / 100 : Number.parseFloat(value) || 0
    }
    const angle = (index: number): number => {
      const match = /^([+-]?[\d.e+-]+)([a-z]*)$/i.exec(args[index] ?? '0')
      return match === null ? 0 : (Number(match[1]) * (ANGLES[match[2].toLowerCase()] ?? 1) * Math.PI) / 180
    }
    let step: Affine = IDENTITY
    switch (name.toLowerCase()) {
      case 'matrix':
        step = args.slice(0, 6).map(Number) as Affine
        break
      case 'matrix3d': {
        const m = args.map(Number)
        step = [m[0], m[1], m[4], m[5], m[12], m[13]]
        break
      }
      case 'translate':
        step = translate(length(0, reference.width), args.length > 1 ? length(1, reference.height) : 0)
        break
      case 'translatex':
        step = translate(length(0, reference.width), 0)
        break
      case 'translatey':
        step = translate(0, length(0, reference.height))
        break
      case 'scale': {
        const x = Number.parseFloat(args[0] ?? '1')
        const y = args.length > 1 ? Number.parseFloat(args[1]) : x
        step = [x, 0, 0, y, 0, 0]
        break
      }
      case 'scalex':
        step = [Number.parseFloat(args[0] ?? '1'), 0, 0, 1, 0, 0]
        break
      case 'scaley':
        step = [1, 0, 0, Number.parseFloat(args[0] ?? '1'), 0, 0]
        break
      case 'rotate': {
        const a = angle(0)
        const rotation: Affine = [Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), 0, 0]
        if (args.length >= 3) {
          const cx = Number(args[1])
          const cy = Number(args[2])
          step = compose(compose(translate(cx, cy), rotation), translate(-cx, -cy))
        } else {
          step = rotation
        }
        break
      }
      case 'skewx':
        step = [1, 0, Math.tan(angle(0)), 1, 0, 0]
        break
      case 'skewy':
        step = [1, Math.tan(angle(0)), 0, 1, 0, 0]
        break
      case 'skew':
        step = [1, Math.tan(angle(1)), Math.tan(angle(0)), 1, 0, 0]
        break
      default:
        break
    }
    if (step.every(Number.isFinite)) {
      matrix = compose(matrix, step)
    }
  }
  return matrix
}

function referenceBox(id: number): SvgBox {
  const box = style(id, 'transform-box')
  if (box === 'fill-box' || box === 'content-box') {
    return bbox(id, false) ?? { x: 0, y: 0, width: 0, height: 0 }
  }
  if (box === 'stroke-box' || box === 'border-box') {
    return bbox(id, true) ?? { x: 0, y: 0, width: 0, height: 0 }
  }
  const view = viewportOf(id)
  return { x: 0, y: 0, width: view.width, height: view.height }
}

function ownTransform(id: number): Affine {
  const css = style(id, 'transform')
  const individual = ['translate', 'rotate', 'scale'].map((name) => style(id, name))
  const hasCss = (css !== '' && css !== 'none') || individual.some((value) => value !== '' && value !== 'none')
  if (!hasCss) {
    const text = getAttributeValue(id, 'transform')
    return text === null ? IDENTITY : parseTransform(text, { x: 0, y: 0, width: 0, height: 0 })
  }
  const reference = referenceBox(id)
  const [originX = '0', originY = '0'] = style(id, 'transform-origin').split(/\s+/)
  const resolve = (value: string, start: number, size: number): number =>
    value.endsWith('%') ? start + (Number.parseFloat(value) * size) / 100 : start + (Number.parseFloat(value) || 0)
  const ox = resolve(originX, reference.x, reference.width)
  const oy = resolve(originY, reference.y, reference.height)
  const [translateValue, rotateValue, scaleValue] = individual
  let matrix = translate(ox, oy)
  if (translateValue !== '' && translateValue !== 'none') {
    matrix = compose(matrix, parseTransform(`translate(${translateValue.split(/\s+/).join(',')})`, reference))
  }
  if (rotateValue !== '' && rotateValue !== 'none' && rotateValue.split(/\s+/).length === 1) {
    matrix = compose(matrix, parseTransform(`rotate(${rotateValue})`, reference))
  }
  if (scaleValue !== '' && scaleValue !== 'none') {
    matrix = compose(matrix, parseTransform(`scale(${scaleValue.split(/\s+/).slice(0, 2).join(',')})`, reference))
  }
  if (css !== '' && css !== 'none') {
    matrix = compose(matrix, parseTransform(css, reference))
  }
  return compose(matrix, translate(-ox, -oy))
}

function contentTransform(id: number): Affine {
  const name = elementLocalName(id)
  if (name === 'svg') {
    return compose(translate(property(id, 'x', 'x'), property(id, 'y', 'y')), viewBoxTransform(id, svgSize(id)))
  }
  if (name === 'use') {
    return translate(property(id, 'x', 'x'), property(id, 'y', 'y'))
  }
  return IDENTITY
}

function userToPage(id: number): Affine | null {
  const outer = outerSvg(id)
  if (outer === 0) {
    return null
  }
  const found = metricsOf(outer)
  if (found === null) {
    return null
  }
  const transform = binding.layoutTransform(outer)
  let matrix: Affine =
    transform.length === 0
      ? IDENTITY
      : [transform[0], transform[1], transform[4], transform[5], transform[12], transform[13]]
  matrix = compose(matrix, translate(found.x + found.edges[3], found.y + found.edges[0]))
  const size = {
    width: found.width - found.edges[1] - found.edges[3],
    height: found.height - found.edges[0] - found.edges[2],
  }
  matrix = compose(matrix, viewBoxTransform(outer, size))
  const chain: number[] = []
  for (let node = id; node !== outer; node = parentOf(node)) {
    chain.unshift(node)
  }
  for (const [index, node] of chain.entries()) {
    matrix = compose(matrix, ownTransform(node))
    if (index < chain.length - 1) {
      matrix = compose(matrix, contentTransform(node))
    }
  }
  return matrix
}

function numbers(text: string | null): number[] {
  return (text ?? '')
    .trim()
    .split(/[\s,]+/)
    .filter((part) => part !== '')
    .map(Number)
    .filter(Number.isFinite)
}

function pointsBox(values: number[]): SvgBox | null {
  let box: SvgBox | null = null
  for (let index = 0; index + 1 < values.length; index += 2) {
    box = unite(box, { x: values[index], y: values[index + 1], width: 0, height: 0 })
  }
  return box
}

function cubicExtrema(p0: number, p1: number, p2: number, p3: number): number[] {
  const a = -p0 + 3 * p1 - 3 * p2 + p3
  const b = 2 * (p0 - 2 * p1 + p2)
  const c = p1 - p0
  const roots: number[] = []
  if (Math.abs(a) < 1e-12) {
    if (Math.abs(b) > 1e-12) {
      roots.push(-c / b)
    }
  } else {
    const discriminant = b * b - 4 * a * c
    if (discriminant >= 0) {
      const root = Math.sqrt(discriminant)
      roots.push((-b + root) / (2 * a), (-b - root) / (2 * a))
    }
  }
  return roots
    .filter((t) => t > 0 && t < 1)
    .map((t) => (1 - t) ** 3 * p0 + 3 * (1 - t) ** 2 * t * p1 + 3 * (1 - t) * t * t * p2 + t ** 3 * p3)
}

function pathBox(d: string): SvgBox | null {
  const tokens = d.match(/[a-zA-Z]|[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/gi) ?? []
  const points: number[] = []
  let x = 0
  let y = 0
  let startX = 0
  let startY = 0
  let command = ''
  let index = 0
  const next = (): number => Number(tokens[index++])
  const add = (px: number, py: number): void => {
    points.push(px, py)
  }
  while (index < tokens.length) {
    if (/[a-z]/i.test(tokens[index])) {
      command = tokens[index++]
      if (command === 'z' || command === 'Z') {
        x = startX
        y = startY
        continue
      }
    }
    if (index >= tokens.length || /[a-z]/i.test(tokens[index])) {
      if (command === '') {
        break
      }
      continue
    }
    const relative = command === command.toLowerCase()
    const ox = relative ? x : 0
    const oy = relative ? y : 0
    switch (command.toUpperCase()) {
      case 'M':
      case 'L':
      case 'T':
        x = ox + next()
        y = oy + next()
        if (command.toUpperCase() === 'M') {
          startX = x
          startY = y
          command = relative ? 'l' : 'L'
        }
        add(x, y)
        break
      case 'H':
        x = ox + next()
        add(x, y)
        break
      case 'V':
        y = oy + next()
        add(x, y)
        break
      case 'C': {
        const [x1, y1, x2, y2, ex, ey] = [ox + next(), oy + next(), ox + next(), oy + next(), ox + next(), oy + next()]
        for (const value of cubicExtrema(x, x1, x2, ex)) {
          add(value, y)
        }
        for (const value of cubicExtrema(y, y1, y2, ey)) {
          add(x, value)
        }
        x = ex
        y = ey
        add(x, y)
        break
      }
      case 'S':
      case 'Q': {
        const [x1, y1, ex, ey] = [ox + next(), oy + next(), ox + next(), oy + next()]
        add((x + 2 * x1 + ex) / 4, (y + 2 * y1 + ey) / 4)
        x = ex
        y = ey
        add(x, y)
        break
      }
      case 'A': {
        const rx = Math.abs(next())
        const ry = Math.abs(next())
        index += 3
        const ex = ox + next()
        const ey = oy + next()
        add((x + ex) / 2 - rx, (y + ey) / 2 - ry)
        add((x + ex) / 2 + rx, (y + ey) / 2 + ry)
        x = ex
        y = ey
        add(x, y)
        break
      }
      default:
        index++
    }
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      break
    }
  }
  return pointsBox(points)
}

interface TextRun {
  element: number
  node: number
  box: SvgBox
  offset: (index: number) => number
}

function collapse(text: string): string {
  return text.replace(/[\n\r]/g, '').replace(/\t/g, ' ')
}

function textRuns(text: number): TextRun[] {
  const runs: TextRun[] = []
  let x = 0
  let y = 0
  let pending = ''
  let previousSpace = true
  const visit = (element: number, start: boolean): void => {
    if (!TEXT_CONTENT.has(elementLocalName(element)) || style(element, 'display') === 'none') {
      return
    }
    const xs = numbers(getAttributeValue(element, 'x'))
    const ys = numbers(getAttributeValue(element, 'y'))
    if (elementLocalName(element) === 'textPath') {
      const reference = referenced(element)
      const box = reference === 0 ? null : pathBox(getAttributeValue(reference, 'd') ?? '')
      if (box !== null) {
        x = box.x
        y = box.y
      }
    }
    if (xs.length > 0) {
      x = xs[0]
    } else if (start) {
      x = 0
    }
    if (ys.length > 0) {
      y = ys[0]
    } else if (start) {
      y = 0
    }
    x += numbers(getAttributeValue(element, 'dx'))[0] ?? 0
    y += numbers(getAttributeValue(element, 'dy'))[0] ?? 0
    const size = Number.parseFloat(style(element, 'font-size')) || 16
    for (let child = firstChildOf(element); child !== 0; child = nextSiblingOf(child)) {
      if (kindOf(child) === TEXT_NODE) {
        const preserve = style(element, 'white-space') === 'pre'
        const leading = previousSpace
        const shape = (raw: string): string => {
          let data = collapse(raw)
          if (!preserve) {
            data = data.replace(/ +/g, ' ')
            if (leading) {
              data = data.replace(/^ /, '')
            }
          }
          return data
        }
        const raw = binding.data(child)
        const data = shape(raw)
        if (data === '') {
          continue
        }
        previousSpace = data.endsWith(' ')
        pending += data
        const width = data.length * size
        const left = x
        runs.push({
          element,
          node: child,
          box: { x, y: y - size * 0.8, width, height: size },
          offset: (index) => left + Math.min(shape(raw.slice(0, index)).length, data.length) * size,
        })
        x += width
      } else if (isSvg(child)) {
        visit(child, false)
      }
    }
  }
  visit(text, true)
  const last = runs.at(-1)
  if (last !== undefined && pending.endsWith(' ')) {
    const size = last.box.height
    last.box = { ...last.box, width: Math.max(0, last.box.width - size) }
  }
  const anchor = style(text, 'text-anchor')
  if (anchor === 'middle' || anchor === 'end') {
    const total = runs.reduce<SvgBox | null>((box, run) => unite(box, run.box), null)
    const shift = total === null ? 0 : anchor === 'middle' ? total.width / 2 : total.width
    for (const run of runs) {
      const { offset } = run
      run.box = { ...run.box, x: run.box.x - shift }
      run.offset = (index) => offset(index) - shift
    }
  }
  return runs
}

export function svgTextRects(node: number, start: number, end: number): SvgLayout[] {
  const text = textElementOf(parentOf(node))
  const matrix = text === 0 || !binding.isBeingRendered(text) ? null : userToPage(text)
  if (matrix === null) {
    return []
  }
  return textRuns(text)
    .filter((run) => run.node === node)
    .map((run) => {
      const left = run.offset(start)
      return {
        box: { x: left, y: run.box.y, width: run.offset(end) - left, height: run.box.height },
        matrix: from2D(...matrix),
      }
    })
}

function textElementOf(id: number): number {
  for (let node = id; isSvg(node); node = parentOf(node)) {
    if (elementLocalName(node) === 'text') {
      return node
    }
  }
  return 0
}

function referenced(id: number): number {
  const href = getAttributeValue(id, 'href') ?? binding.getAttributeNs(id, XLINK, 'href')
  if (href === null || !href.startsWith('#')) {
    return 0
  }
  return binding.elementById(rootOf(id), percentDecode(href.slice(1)))
}

function strokeOutset(id: number): number {
  const stroke = style(id, 'stroke')
  if (stroke === '' || stroke === 'none') {
    return 0
  }
  return Math.max(0, Number.parseFloat(style(id, 'stroke-width')) || 0) / 2
}

function childBox(child: number, stroke: boolean, depth: number, uses: number[], cyclic: Set<number>): SvgBox | null {
  const box = bbox(child, stroke, depth + 1, uses, cyclic)
  return box === null ? null : bounds(ownTransform(child), box)
}

export function bbox(
  id: number,
  stroke: boolean,
  depth = 0,
  uses: number[] = [],
  cyclic = new Set<number>(),
): SvgBox | null {
  if (!isSvg(id) || depth > 64 || style(id, 'display') === 'none') {
    return null
  }
  const name = elementLocalName(id)
  let box: SvgBox | null = null
  switch (name) {
    case 'rect':
    case 'image':
    case 'foreignObject':
      box = {
        x: property(id, 'x', 'x'),
        y: property(id, 'y', 'y'),
        width: property(id, 'width', 'x'),
        height: property(id, 'height', 'y'),
      }
      break
    case 'circle': {
      const r = property(id, 'r', 'diagonal')
      box = { x: property(id, 'cx', 'x') - r, y: property(id, 'cy', 'y') - r, width: 2 * r, height: 2 * r }
      break
    }
    case 'ellipse': {
      const rxValue = style(id, 'rx')
      const ryValue = style(id, 'ry')
      let rx = rxValue === 'auto' ? -1 : property(id, 'rx', 'x')
      let ry = ryValue === 'auto' ? -1 : property(id, 'ry', 'y')
      rx = rx < 0 ? Math.max(ry, 0) : rx
      ry = ry < 0 ? rx : ry
      box = { x: property(id, 'cx', 'x') - rx, y: property(id, 'cy', 'y') - ry, width: 2 * rx, height: 2 * ry }
      break
    }
    case 'line':
      box = pointsBox([
        attribute(id, 'x1', 'x'),
        attribute(id, 'y1', 'y'),
        attribute(id, 'x2', 'x'),
        attribute(id, 'y2', 'y'),
      ])
      break
    case 'polyline':
    case 'polygon':
      box = pointsBox(numbers(getAttributeValue(id, 'points')))
      break
    case 'path':
      box = pathBox(getAttributeValue(id, 'd') ?? '')
      break
    case 'text':
    case 'tspan':
    case 'textPath': {
      const text = textElementOf(id)
      const owner = (element: number): boolean => {
        for (let node = element; node !== 0; node = parentOf(node)) {
          if (node === id) {
            return true
          }
        }
        return false
      }
      for (const run of text === 0 ? [] : textRuns(text)) {
        if (owner(run.element)) {
          box = unite(box, run.box)
        }
      }
      return box
    }
    case 'use': {
      const target = referenced(id)
      if (target === 0 || cyclic.has(id)) {
        return null
      }
      const path = [...uses, id]
      const loop = path.findIndex((use) => isInclusiveAncestor(target, use))
      if (loop !== -1) {
        for (const use of path.slice(loop)) {
          cyclic.add(use)
        }
        return null
      }
      const inner = childBox(target, stroke, depth, path, cyclic)
      return inner === null || cyclic.has(id) ? null : bounds(contentTransform(id), inner)
    }
    default:
      if (CONTAINERS.has(name)) {
        const content = contentTransform(id)
        for (let child = firstChildOf(id); child !== 0; child = nextSiblingOf(child)) {
          if (isSvg(child) && !NOT_RENDERED.has(elementLocalName(child))) {
            const inner = childBox(child, stroke, depth, uses, cyclic)
            box = unite(box, inner === null ? null : bounds(content, inner))
          }
        }
      }
      return box
  }
  if (box !== null && stroke) {
    const outset = strokeOutset(id)
    box = { x: box.x - outset, y: box.y - outset, width: box.width + 2 * outset, height: box.height + 2 * outset }
  }
  return box
}

export interface SvgLayout {
  box: SvgBox
  matrix: number[]
}

export function svgLayout(id: number): SvgLayout | null {
  if (outerSvg(id) === 0 || !binding.isBeingRendered(id)) {
    return null
  }
  const matrix = userToPage(id)
  const box = bbox(id, true)
  if (matrix === null || box === null) {
    return null
  }
  return { box, matrix: from2D(...matrix) }
}

export function svgContentSize(id: number): [number, number] | null {
  if (outerSvg(id) === 0 || !binding.isBeingRendered(id)) {
    return null
  }
  const box = bbox(id, false)
  return box === null ? null : [box.width, box.height]
}

const VISIBLE_ONLY = new Set(['auto', 'visiblepainted', 'visiblefill', 'visiblestroke', 'visible'])
const ANY_FILL = new Set(['visiblefill', 'visible', 'fill', 'all'])
const ANY_STROKE = new Set(['visiblestroke', 'visible', 'stroke', 'all'])
const PAINTED = new Set(['auto', 'visiblepainted', 'painted'])

function painted(id: number, which: 'fill' | 'stroke'): boolean {
  const value = style(id, which)
  return value !== '' && value !== 'none'
}

function localPoint(id: number, x: number, y: number): [number, number] | null {
  const matrix = userToPage(id)
  const inverted = matrix === null ? null : inverse(matrix)
  return inverted === null ? null : point(inverted, x, y)
}

const contains = (box: SvgBox, x: number, y: number): boolean =>
  x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height

function insideShape(id: number, box: SvgBox, x: number, y: number): boolean {
  const name = elementLocalName(id)
  if (name === 'circle' || name === 'ellipse') {
    const rx = box.width / 2
    const ry = box.height / 2
    return rx > 0 && ry > 0 && ((x - box.x - rx) / rx) ** 2 + ((y - box.y - ry) / ry) ** 2 <= 1
  }
  if (name === 'polygon' || name === 'polyline') {
    const values = numbers(getAttributeValue(id, 'points'))
    let inside = false
    for (let i = 0, j = values.length - 2; i + 1 < values.length; j = i, i += 2) {
      if (
        values[i + 1] > y !== values[j + 1] > y &&
        x < ((values[j] - values[i]) * (y - values[i + 1])) / (values[j + 1] - values[i + 1]) + values[i]
      ) {
        inside = !inside
      }
    }
    return inside
  }
  return name !== 'line' && contains(box, x, y)
}

function hitShape(id: number, x: number, y: number): boolean {
  const events = style(id, 'pointer-events').toLowerCase()
  if (events === 'none' || (VISIBLE_ONLY.has(events) && style(id, 'visibility') !== 'visible')) {
    return false
  }
  const local = localPoint(id, x, y)
  const box = bbox(id, false)
  if (local === null || box === null) {
    return false
  }
  const [px, py] = local
  if (events === 'bounding-box') {
    return contains(box, px, py)
  }
  const fill = ANY_FILL.has(events) || (PAINTED.has(events) && painted(id, 'fill'))
  if (fill && insideShape(id, box, px, py)) {
    return true
  }
  const stroke = ANY_STROKE.has(events) || (PAINTED.has(events) && painted(id, 'stroke'))
  const outset = Math.max(0, Number.parseFloat(style(id, 'stroke-width')) || 0) / 2
  const outer = { x: box.x - outset, y: box.y - outset, width: box.width + 2 * outset, height: box.height + 2 * outset }
  const inner = { x: box.x + outset, y: box.y + outset, width: box.width - 2 * outset, height: box.height - 2 * outset }
  return (
    stroke && outset > 0 && contains(outer, px, py) && !(inner.width > 0 && inner.height > 0 && contains(inner, px, py))
  )
}

function hitElement(id: number, x: number, y: number, hits: number[], depth: number): void {
  if (!isSvg(id) || depth > 64 || NOT_RENDERED.has(elementLocalName(id)) || style(id, 'display') === 'none') {
    return
  }
  const name = elementLocalName(id)
  if (name === 'text') {
    const local = localPoint(id, x, y)
    if (local === null || style(id, 'pointer-events') === 'none') {
      return
    }
    for (const run of textRuns(id).reverse()) {
      if (contains(run.box, local[0], local[1]) && !hits.includes(run.element)) {
        hits.push(run.element)
      }
    }
    return
  }
  if (CONTAINERS.has(name)) {
    const local = name === 'svg' ? localPoint(id, x, y) : null
    const clipped =
      local !== null &&
      style(id, 'overflow') !== 'visible' &&
      !contains({ x: property(id, 'x', 'x'), y: property(id, 'y', 'y'), ...svgSize(id) }, local[0], local[1])
    if (!clipped) {
      for (let child = lastChildOf(id); child !== 0; child = previousSiblingOf(child)) {
        hitElement(child, x, y, hits, depth + 1)
      }
    }
    if (style(id, 'pointer-events') === 'bounding-box' && hitShape(id, x, y) && !hits.includes(id)) {
      hits.push(id)
    }
    return
  }
  if (name !== 'use' && hitShape(id, x, y)) {
    hits.push(id)
  }
}

export function svgHits(svg: number, x: number, y: number): number[] {
  const hits: number[] = []
  if (!isSvg(svg) || elementLocalName(svg) !== 'svg' || isSvg(parentOf(svg))) {
    return hits
  }
  for (let child = lastChildOf(svg); child !== 0; child = previousSiblingOf(child)) {
    hitElement(child, x, y, hits, 0)
  }
  return hits
}
