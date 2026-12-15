import { IFACE } from '../generated/ids.ts'
import { typeError } from '../errors.ts'
import { ELEMENT_NODE, binding } from '../native.ts'
import { EventTargetStateImpl, StateImpl } from '../objects.ts'
import { Platform, create } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { nodeId, ownerDocumentOf, retain, wrap } from '../wrap.ts'
import { isScrollContainer, metrics, scrollPort, scrollingElementOf } from './geometry.ts'
import { hooks } from './hooks.ts'
import { onRealmReleased } from './release.ts'
import { documentElementOf } from './node.ts'
import { TimelineImpl, type TimelineState, timelineState } from './rendering.ts'
import { firstChildOf, isShadowRootId, kindOf, nextSiblingOf, parentOf } from './tree.ts'
import { numericParts, unitValue } from './typed-om.ts'

export interface Length {
  pct: number
  px: number
}

export type Inset = Length | 'auto'

export type RangeSpec = 'normal' | { name: string | null; offset: Length }

interface Snapshot {
  offset: number
  start: number
  end: number
  ranges: Map<string, [number, number]>
}

export interface ProgressState {
  realm: Realm
  view: boolean
  source: number
  subject: number
  axis: string
  inset: [Inset, Inset]
  scroller: string
  owner: number
  declared: number
  name: string
  resolved: number
  snapshot: Snapshot | null
  taken: boolean
  keep: (object | undefined)[]
}

const RANGE_NAMES = new Set(['cover', 'contain', 'entry', 'exit', 'entry-crossing', 'exit-crossing', 'scroll'])
const AXES = new Set(['block', 'inline', 'x', 'y'])
const ABSOLUTE: Record<string, number> = {
  px: 1,
  cm: 96 / 2.54,
  mm: 96 / 25.4,
  q: 96 / 101.6,
  in: 96,
  pt: 96 / 72,
  pc: 16,
}

const timelines = new Map<Realm, Set<WeakRef<object>>>()
const cssTimelines = new WeakMap<object, Map<string, object>>()
let nextKey = 0x80000000

onRealmReleased((R) => timelines.delete(R))

const flatParent = (id: number): number => {
  const parent = parentOf(id)
  return parent !== 0 && isShadowRootId(parent) ? hooks.shadowHost(parent) : parent
}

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

function evaluate(tokens: Token[]): Linear | null {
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
    const scale = ABSOLUTE[token.unit]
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

export function parseNumber(text: string): number | null {
  const tokens = tokenize(text.trim())
  const value = tokens === null || tokens.length === 0 ? null : evaluate(tokens)
  return value !== null && value.scalar ? value.px : null
}

export function parseLength(text: string): Length | null {
  const tokens = tokenize(text.trim())
  if (tokens === null || tokens.length === 0) {
    return null
  }
  const value = evaluate(tokens)
  if (value === null) {
    return null
  }
  if (value.scalar) {
    return value.px === 0 ? { pct: 0, px: 0 } : null
  }
  return { pct: value.pct, px: value.px }
}

export function parseRange(text: string, end: boolean): RangeSpec | null {
  const trimmed = text.trim()
  if (trimmed === 'normal') {
    return 'normal'
  }
  const match = /^([a-z-]+)(?:\s+(.*))?$/i.exec(trimmed)
  if (match !== null && RANGE_NAMES.has(match[1].toLowerCase())) {
    const offset = match[2] === undefined ? { pct: end ? 100 : 0, px: 0 } : parseLength(match[2])
    return offset === null ? null : { name: match[1].toLowerCase(), offset }
  }
  const offset = parseLength(trimmed)
  return offset === null ? null : { name: null, offset }
}

function lengthOf(value: unknown): Length | null {
  const parts = numericParts(value)
  if (parts === null) {
    return null
  }
  if (parts.unit === 'percent') {
    return { pct: parts.value, px: 0 }
  }
  const scale = ABSOLUTE[parts.unit]
  return scale === undefined ? null : { pct: 0, px: parts.value * scale }
}

export function rangeFrom(R: Realm, value: unknown, end: boolean): RangeSpec {
  if (value === undefined || value === 'normal') {
    return 'normal'
  }
  if (typeof value === 'string') {
    const parsed = parseRange(value, end)
    if (parsed === null) {
      throw typeError(R, `'${value}' is not a valid animation range.`)
    }
    return parsed
  }
  const length = lengthOf(value)
  if (length !== null) {
    return { name: null, offset: length }
  }
  if (value !== null && typeof value === 'object' && numericParts(value) === null) {
    const record = value as { rangeName?: unknown; offset?: unknown }
    if (record.rangeName !== undefined && record.rangeName !== null) {
      const name = String(record.rangeName)
      if (!RANGE_NAMES.has(name)) {
        throw typeError(R, `'${name}' is not a valid timeline range name.`)
      }
      const offset = record.offset === undefined ? { pct: end ? 100 : 0, px: 0 } : lengthOf(record.offset)
      if (offset !== null) {
        return { name, offset }
      }
    } else if (record.offset !== undefined) {
      const offset = lengthOf(record.offset)
      if (offset !== null) {
        return { name: null, offset }
      }
    }
  }
  throw typeError(R, 'The animation range is not valid.')
}

const lengthValue = (R: Realm, length: Length): object =>
  length.px !== 0 && length.pct === 0 ? unitValue(R, length.px, 'px') : unitValue(R, length.pct, 'percent')

export function rangeValue(R: Realm, range: RangeSpec): unknown {
  if (range === 'normal') {
    return 'normal'
  }
  return Object.assign(new R.intrinsics.Object(), { rangeName: range.name, offset: lengthValue(R, range.offset) })
}

function physicalAxis(source: number, axis: string): 0 | 1 {
  if (axis === 'x') {
    return 0
  }
  if (axis === 'y') {
    return 1
  }
  const vertical = !(binding.computedValue(source, 'writing-mode') ?? 'horizontal-tb').startsWith('horizontal')
  return (axis === 'block') === vertical ? 0 : 1
}

function nearestScroller(element: number): number {
  for (let node = binding.containingBlock(element); node !== 0; node = binding.containingBlock(node)) {
    if (isScrollContainer(node)) {
      return node
    }
  }
  const document = ownerDocumentOf(element)
  return scrollingElementOf(document) || documentElementOf(document)
}

const listItem = (text: string | null, index: number): string => {
  const items = (text ?? '').split(/,\s*/)
  return items[index % items.length] ?? ''
}

function insetsFrom(text: string): [Inset, Inset] {
  const parts = text
    .trim()
    .split(/\s+/)
    .map((part): Inset => (part === 'auto' ? 'auto' : (parseLength(part) ?? 'auto')))
  return [parts[0] ?? 'auto', parts[1] ?? parts[0] ?? 'auto']
}

function declaredNames(element: number, property: string): string[] {
  const value = binding.computedValue(element, property)
  return value === null || value === 'none' ? [] : value.split(/,\s*/)
}

function refreshDeclared(state: ProgressState): void {
  const element = state.declared
  if (state.view) {
    const index = declaredNames(element, 'view-timeline-name').indexOf(state.name)
    state.subject = element
    state.axis = listItem(binding.computedValue(element, 'view-timeline-axis'), Math.max(index, 0))
    state.inset = insetsFrom(listItem(binding.computedValue(element, 'view-timeline-inset'), Math.max(index, 0)))
  } else {
    const index = declaredNames(element, 'scroll-timeline-name').indexOf(state.name)
    state.source = element
    state.axis = listItem(binding.computedValue(element, 'scroll-timeline-axis'), Math.max(index, 0))
  }
}

export function sourceOf(state: ProgressState): number {
  if (state.declared !== 0) {
    refreshDeclared(state)
  }
  if (state.view) {
    return state.subject === 0 || !binding.isBeingRendered(state.subject) ? 0 : nearestScroller(state.subject)
  }
  if (state.owner !== 0) {
    if (state.scroller === 'self') {
      return state.owner
    }
    const document = ownerDocumentOf(state.owner)
    if (state.scroller === 'root') {
      return scrollingElementOf(document) || documentElementOf(document)
    }
    return nearestScroller(state.owner)
  }
  return state.source
}

function resolveInset(inset: Inset, source: number, side: string, client: number): number {
  if (inset === 'auto') {
    const padding = binding.computedValue(source, `scroll-padding-${side}`) ?? 'auto'
    const length = padding === 'auto' ? null : parseLength(padding)
    return length === null ? 0 : (length.pct / 100) * client + length.px
  }
  return (inset.pct / 100) * client + inset.px
}

const detached = (state: ProgressState): boolean => {
  const R = state.realm
  return (
    (R.window !== undefined && EventTargetStateImpl.state(R.window).closed) ||
    [state.owner, state.subject, state.declared, state.source].some(
      (node) => node !== 0 && (kindOf(node) !== ELEMENT_NODE || ownerDocumentOf(node) !== R.document),
    )
  )
}

function takeSnapshot(state: ProgressState): Snapshot | null {
  if (detached(state)) {
    state.resolved = 0
    return null
  }
  const source = sourceOf(state)
  state.resolved = source
  if (source === 0 || kindOf(source) !== ELEMENT_NODE || !binding.isBeingRendered(source)) {
    return null
  }
  const port = scrollPort(source)
  if (port === null) {
    return null
  }
  if (!AXES.has(state.axis)) {
    state.axis = 'block'
  }
  const axis = physicalAxis(source, state.axis)
  const max = port.max[axis]
  const offset = port.offset[axis]
  if (!state.view) {
    return max > 0
      ? { offset, start: 0, end: max, ranges: new Map([...RANGE_NAMES].map((name) => [name, [0, max]])) }
      : null
  }
  const box = metrics(state.subject)
  if (box === null) {
    return null
  }
  const size = axis === 0 ? box.width : box.height
  const edge = axis === 0 ? box.x : box.y
  const position = port.fromEnd[axis] ? port.origin[axis + 2] - (edge + size) : edge - port.origin[axis]
  const client = port.client[axis]
  const sides = axis === 0 ? ['left', 'right'] : ['top', 'bottom']
  const [startSide, endSide] = port.fromEnd[axis] ? [sides[1], sides[0]] : sides
  const start = resolveInset(state.inset[0], source, startSide, client)
  const end = resolveInset(state.inset[1], source, endSide, client)
  const coverStart = position - client + end
  const coverEnd = position + size - start
  const crossingEntry = position + size - client + end
  const crossingExit = position - start
  const containStart = Math.min(crossingEntry, crossingExit)
  const containEnd = Math.max(crossingEntry, crossingExit)
  if (!(coverEnd > coverStart)) {
    return null
  }
  return {
    offset,
    start: coverStart,
    end: coverEnd,
    ranges: new Map([
      ['cover', [coverStart, coverEnd]],
      ['contain', [containStart, containEnd]],
      ['entry', [coverStart, containStart]],
      ['exit', [containEnd, coverEnd]],
      ['entry-crossing', [coverStart, crossingEntry]],
      ['exit-crossing', [crossingExit, coverEnd]],
      ['scroll', [0, max]],
    ]),
  }
}

export function refreshTimeline(timeline: TimelineState): void {
  const state = timeline.progress!
  state.snapshot = takeSnapshot(state)
  state.taken = true
  binding.setTimelineTime(timeline.key, progressTime(timeline) ?? Number.NaN)
}

function snapshotOf(timeline: TimelineState): Snapshot | null {
  const state = timeline.progress!
  if (!state.taken) {
    refreshTimeline(timeline)
  }
  return state.snapshot
}

export function progressTime(timeline: TimelineState): number | null {
  const state = timeline.progress!
  if (!state.taken) {
    refreshTimeline(timeline)
    return progressTime(timeline)
  }
  const snapshot = state.snapshot
  return snapshot === null ? null : ((snapshot.offset - snapshot.start) / (snapshot.end - snapshot.start)) * 100
}

export function resolveRange(timeline: TimelineState, range: RangeSpec, end: boolean, strict = false): number | null {
  if (range === 'normal') {
    return end ? 100 : 0
  }
  const snapshot = snapshotOf(timeline)
  if (snapshot === null) {
    return null
  }
  const named = range.name === null ? undefined : snapshot.ranges.get(range.name)
  if (named === undefined && range.name !== null && strict) {
    return null
  }
  const [from, to] = named ?? [snapshot.start, snapshot.end]
  const offset = from + (range.offset.pct / 100) * (to - from) + range.offset.px
  return ((offset - snapshot.start) / (snapshot.end - snapshot.start)) * 100
}

export function updateProgressTimelines(R: Realm): void {
  const set = timelines.get(R)
  if (set === undefined) {
    return
  }
  for (const reference of set) {
    const timeline = reference.deref()
    if (timeline === undefined) {
      set.delete(reference)
    } else {
      refreshTimeline(timelineState(timeline))
    }
  }
}

function newProgressTimeline(
  R: Realm,
  iface: number,
  progress: Omit<ProgressState, 'realm' | 'snapshot' | 'taken' | 'resolved' | 'keep'>,
  newTarget?: Function,
): object {
  const state: TimelineState = {
    document: R.document,
    origin: 0,
    key: nextKey++,
    progress: {
      ...progress,
      realm: R,
      snapshot: null,
      taken: false,
      resolved: 0,
      keep: [progress.source, progress.subject, progress.owner, progress.declared]
        .filter((id) => id !== 0)
        .map((id) => retain(id)),
    },
  }
  const timeline = create(R, iface, TimelineImpl, [state], newTarget)
  let set = timelines.get(R)
  if (set === undefined) {
    set = new Set()
    timelines.set(R, set)
  }
  set.add(new WeakRef(timeline))
  return timeline
}

const BLANK = {
  view: false,
  source: 0,
  subject: 0,
  axis: 'block',
  inset: ['auto', 'auto'] as [Inset, Inset],
  scroller: 'nearest',
  owner: 0,
  declared: 0,
  name: '',
}

function cached(key: object, id: string, make: () => object): object {
  let map = cssTimelines.get(key)
  if (map === undefined) {
    map = new Map()
    cssTimelines.set(key, map)
  }
  let timeline = map.get(id)
  if (timeline === undefined) {
    timeline = make()
    map.set(id, timeline)
  }
  return timeline
}

function declares(element: number, name: string): 'scroll' | 'view' | null {
  if (declaredNames(element, 'scroll-timeline-name').includes(name)) {
    return 'scroll'
  }
  return declaredNames(element, 'view-timeline-name').includes(name) ? 'view' : null
}

function scopes(element: number, name: string): boolean {
  const value = binding.computedValue(element, 'timeline-scope') ?? 'none'
  return value === 'all' || (value !== 'none' && value.split(/,\s*/).includes(name))
}

function lastDeclaring(root: number, name: string): [number, 'scroll' | 'view'] | null {
  let found: [number, 'scroll' | 'view'] | null = null
  const stack = [root]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (kindOf(node) === ELEMENT_NODE) {
      if (node !== root && scopes(node, name)) {
        continue
      }
      const kind = declares(node, name)
      if (kind !== null) {
        found = [node, kind]
      }
    }
    const children: number[] = []
    for (let child = firstChildOf(node); child !== 0; child = nextSiblingOf(child)) {
      children.push(child)
    }
    stack.push(...children.reverse())
  }
  return found
}

export function unresolvedTimeline(R: Realm): object {
  return cached(wrap(R.document)!, 'unresolved', () => newProgressTimeline(R, IFACE.ScrollTimeline, { ...BLANK }))
}

function namedTimeline(R: Realm, owner: number, name: string): object {
  let scope = 0
  let found: [number, 'scroll' | 'view'] | null = null
  for (let node = owner; node !== 0 && kindOf(node) === ELEMENT_NODE; node = flatParent(node)) {
    const own = declares(node, name)
    if (own !== null) {
      found = [node, own]
      break
    }
    if (scopes(node, name)) {
      scope = node
      break
    }
  }
  found ??= lastDeclaring(scope === 0 ? ownerDocumentOf(owner) : scope, name)
  if (found === null) {
    return unresolvedTimeline(R)
  }
  const [element, kind] = found
  return cached(wrap(element)!, `${kind}:${name}`, () =>
    newProgressTimeline(R, kind === 'view' ? IFACE.ViewTimeline : IFACE.ScrollTimeline, {
      ...BLANK,
      view: kind === 'view',
      declared: element,
      name,
    }),
  )
}

export function cssTimeline(R: Realm, owner: number, spec: string): object | null | undefined {
  if (spec === 'auto') {
    return undefined
  }
  if (spec === 'none') {
    return null
  }
  const scroll = /^scroll\((.*)\)$/.exec(spec)
  if (scroll !== null) {
    const words = scroll[1].trim().split(/\s+/)
    const scroller = words.find((word) => word === 'root' || word === 'self') ?? 'nearest'
    const axis = words.find((word) => AXES.has(word)) ?? 'block'
    return cached(wrap(owner)!, `scroll:${scroller}:${axis}`, () =>
      newProgressTimeline(R, IFACE.ScrollTimeline, { ...BLANK, view: false, scroller, axis, owner }),
    )
  }
  const view = /^view\((.*)\)$/.exec(spec)
  if (view !== null) {
    const words = view[1]
      .trim()
      .split(/\s+/)
      .filter((word) => word !== '')
    const axis = words.find((word) => AXES.has(word)) ?? 'block'
    const inset = insetsFrom(words.filter((word) => !AXES.has(word)).join(' ') || 'auto')
    return cached(wrap(owner)!, `view:${axis}:${view[1]}`, () =>
      newProgressTimeline(R, IFACE.ViewTimeline, { ...BLANK, view: true, subject: owner, axis, inset }),
    )
  }
  return namedTimeline(R, owner, spec)
}

const progressOf = (self: Platform): ProgressState => StateImpl.state(self as TimelineImpl).progress!

function insetFrom(R: Realm, value: unknown): [Inset, Inset] {
  if (typeof value === 'string') {
    const parts = value.trim().split(/\s+/)
    if (parts.length > 2) {
      throw typeError(R, `'${value}' is not a valid view timeline inset.`)
    }
    const insets = parts.map((part): Inset => {
      const length = part === 'auto' ? 'auto' : parseLength(part)
      if (length === null) {
        throw typeError(R, `'${value}' is not a valid view timeline inset.`)
      }
      return length
    })
    return [insets[0], insets[1] ?? insets[0]]
  }
  const items = [...(value as Iterable<unknown>)]
  if (items.length === 0 || items.length > 2) {
    throw typeError(R, 'A view timeline inset takes one or two values.')
  }
  const insets = items.map((item): Inset => {
    const length = lengthOf(item)
    if (length !== null) {
      return length
    }
    if (String(item) === 'auto') {
      return 'auto'
    }
    throw typeError(R, 'A view timeline inset must be a length, a percentage or auto.')
  })
  return [insets[0], insets[1] ?? insets[0]]
}

const ScrollTimeline = {
  construct(R: Realm, newTarget: Function, options: { source?: object | null; axis?: string } = {}): object {
    const source =
      options.source === undefined
        ? scrollingElementOf(R.document)
        : options.source === null
          ? 0
          : nodeId(options.source)
    return newProgressTimeline(
      R,
      IFACE.ScrollTimeline,
      { ...BLANK, view: false, source, axis: options.axis ?? 'block' },
      newTarget,
    )
  },
  get_source(_: Realm, self: Platform): object | null {
    const state = progressOf(self)
    if (detached(state)) {
      return null
    }
    const source = state.view || state.owner !== 0 || state.declared !== 0 ? sourceOf(state) : state.source
    return source === 0 ? null : wrap(source)
  },
  get_axis(_: Realm, self: Platform): string {
    const state = progressOf(self)
    if (state.declared !== 0 && !detached(state)) {
      refreshDeclared(state)
    }
    return state.axis
  },
}

function coverOffset(R: Realm, self: Platform, index: 0 | 1): object {
  const timeline = StateImpl.state(self as TimelineImpl)
  const snapshot = snapshotOf(timeline)
  return unitValue(R, snapshot === null ? 0 : index === 0 ? snapshot.start : snapshot.end, 'px')
}

const ViewTimeline = {
  construct(R: Realm, newTarget: Function, options: { subject: object; axis?: string; inset?: unknown }): object {
    const inset = insetFrom(R, options.inset ?? 'auto')
    return newProgressTimeline(
      R,
      IFACE.ViewTimeline,
      { ...BLANK, view: true, subject: nodeId(options.subject), axis: options.axis ?? 'block', inset },
      newTarget,
    )
  },
  get_subject(_: Realm, self: Platform): object | null {
    const state = progressOf(self)
    if (detached(state)) {
      return null
    }
    if (state.declared !== 0) {
      refreshDeclared(state)
    }
    return wrap(state.subject)
  },
  get_startOffset: (R: Realm, self: Platform) => coverOffset(R, self, 0),
  get_endOffset: (R: Realm, self: Platform) => coverOffset(R, self, 1),
}

export const scrollTimelineImplementations: Record<string, Record<string, unknown>> = {
  ScrollTimeline,
  ViewTimeline,
}

export const isProgressTimeline = (timeline: object | null): boolean =>
  timeline !== null && timelineState(timeline).progress !== null
