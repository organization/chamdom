import { END, IFACE } from '../generated/ids.ts'
import { domException } from '../errors.ts'
import {
  DOCUMENT_NODE,
  ELEMENT_NODE,
  NS_HTML,
  TEXT_NODE,
  binding,
  elementLocalName,
  isConnected,
  namespaceOf,
} from '../native.ts'
import { NodeImpl, StateImpl } from '../objects.ts'
import { Platform, create } from '../platform.ts'
import { serializableInterfaces } from '../structured-clone.ts'
import type { Realm } from '../realm.ts'
import { nodeId, ownerDocumentOf, peekWrapper, wrap } from '../wrap.ts'
import { blockingDialog } from './dialog.ts'
import { bodyOf, sameOriginDomain } from './document.ts'
import { getAttributeValue } from './element.ts'
import { frameOf, isInert } from './focus.ts'
import { isEditingHost } from './html.ts'
import { inTopLayer, topLayerPosition } from './popover.ts'
import { hooks } from './hooks.ts'
import { imageMapAreaAt } from './image.ts'
import { eventState, retarget } from './events.ts'
import { createPoint, invert, multiply, pointValues, translation } from './matrix.ts'
import { documentElementOf, idOfSelf } from './node.ts'
import { syncStates } from './states.ts'
import { type SvgLayout, outerSvg, svgHits, svgLayout, svgTextRects } from './svg-layout.ts'
import { loadImports } from './style.ts'
import { cancelFrame, forgetScrollEnd, noteScroll, requestFrame } from './rendering.ts'
import { onNodesFreed } from './release.ts'
import { percentDecode, scrolled } from './window.ts'
import { following, indexOf, isShadowRootId, kindOf, parentOf, rootOf } from './tree.ts'
import { RangeImpl, collapsedRange, comparePoints, nodeLength } from './range.ts'
import { isOpaqueRange, opaqueRangeText, textEntryValue } from './opaque-range.ts'

export interface RectState {
  x: number
  y: number
  width: number
  height: number
}

class RectImpl extends StateImpl<RectState> {}
class RectListImpl extends StateImpl<{ rects: object[] }> {}

const rectState = (self: Platform): RectState => StateImpl.state(self as RectImpl)

export function rect(
  R: Realm,
  x: number,
  y: number,
  width: number,
  height: number,
  iface: number = IFACE.DOMRect,
): object {
  return create(R, iface, RectImpl, [{ x, y, width, height }])
}

const unrestricted = (value: unknown): number => (value === undefined ? 0 : Number(value))

const rectReadOnly = (iface: number) => ({
  construct: (R: Realm, newTarget: Function, x?: number, y?: number, width?: number, height?: number) =>
    create(
      R,
      iface,
      RectImpl,
      [{ x: unrestricted(x), y: unrestricted(y), width: unrestricted(width), height: unrestricted(height) }],
      newTarget,
    ),
  static_fromRect: (R: Realm, other: Partial<RectState> = {}) =>
    rect(R, unrestricted(other.x), unrestricted(other.y), unrestricted(other.width), unrestricted(other.height), iface),
  get_x: (_: Realm, self: Platform) => rectState(self).x,
  get_y: (_: Realm, self: Platform) => rectState(self).y,
  get_width: (_: Realm, self: Platform) => rectState(self).width,
  get_height: (_: Realm, self: Platform) => rectState(self).height,
  get_top: (_: Realm, self: Platform) => Math.min(rectState(self).y, rectState(self).y + rectState(self).height),
  get_right: (_: Realm, self: Platform) => Math.max(rectState(self).x, rectState(self).x + rectState(self).width),
  get_bottom: (_: Realm, self: Platform) => Math.max(rectState(self).y, rectState(self).y + rectState(self).height),
  get_left: (_: Realm, self: Platform) => Math.min(rectState(self).x, rectState(self).x + rectState(self).width),
})

const DOMRect = {
  ...rectReadOnly(IFACE.DOMRect),
  set_x: (_: Realm, self: Platform, value: number) => void (rectState(self).x = value),
  set_y: (_: Realm, self: Platform, value: number) => void (rectState(self).y = value),
  set_width: (_: Realm, self: Platform, value: number) => void (rectState(self).width = value),
  set_height: (_: Realm, self: Platform, value: number) => void (rectState(self).height = value),
}

const listState = (self: Platform) => StateImpl.state(self as RectListImpl)

const DOMRectList = {
  get_length: (_: Realm, self: Platform) => listState(self).rects.length,
  item: (_: Realm, self: Platform, index: number) => listState(self).rects[index] ?? null,
  indexedGetter: (_: Realm, self: Platform, index: number) => listState(self).rects[index] ?? null,
}

interface Viewport {
  innerWidth: number
  innerHeight: number
  scrollX: number
  scrollY: number
}

const NO_VIEWPORT: Viewport = { innerWidth: 0, innerHeight: 0, scrollX: 0, scrollY: 0 }

const viewport = (document: number): Viewport => (hooks.defaultView(document) as Viewport | null) ?? NO_VIEWPORT

export interface Metrics {
  x: number
  y: number
  width: number
  height: number
  border: [number, number, number, number]
  padding: [number, number, number, number]
  margin: [number, number, number, number]
  scrollWidth: number
  scrollHeight: number
  scrollFromEnd: [boolean, boolean]
  inline: boolean
}

const metricsBuffer = new Float64Array(21)

export function metrics(id: number, pseudo?: string): Metrics | null {
  syncStates(id)
  loadImports(id)
  const values = metricsBuffer
  if (!binding.layoutMetrics(id, values, pseudo)) {
    return null
  }
  return {
    x: values[0],
    y: values[1],
    width: values[2],
    height: values[3],
    border: [values[4], values[5], values[6], values[7]],
    padding: [values[8], values[9], values[10], values[11]],
    margin: [values[12], values[13], values[14], values[15]],
    scrollWidth: values[16],
    scrollHeight: values[17],
    scrollFromEnd: [values[18] === 1, values[19] === 1],
    inline: values[20] === 1,
  }
}

const isHTML = (id: number, name: string): boolean =>
  kindOf(id) === ELEMENT_NODE && namespaceOf(id) === NS_HTML && elementLocalName(id) === name

const quirks = (document: number): boolean => binding.quirksMode(document) === 2

const overflows = (id: number): string[] =>
  ['overflow-x', 'overflow-y'].map((property) => binding.computedValue(id, property) ?? 'visible')

function potentiallyScrollable(body: number): boolean {
  const parent = parentOf(body)
  return (
    metrics(body) !== null &&
    kindOf(parent) === ELEMENT_NODE &&
    overflows(parent).some((value) => value !== 'visible') &&
    overflows(body).some((value) => value !== 'visible' && value !== 'clip')
  )
}

function scrollingElement(document: number): number {
  if (!quirks(document)) {
    return documentElementOf(document)
  }
  const body = bodyOf(document)
  return body !== 0 && !potentiallyScrollable(body) ? body : 0
}

const isViewportElement = (id: number): boolean => id === scrollingElement(ownerDocumentOf(id))

function clientRects(id: number): number[] {
  syncStates(id)
  return binding.layoutClientRects(id)
}

const flatParent = (id: number): number => {
  const parent = parentOf(id)
  return parent !== 0 && isShadowRootId(parent) ? hooks.shadowHost(parent) : parent
}

const storedScroll = (id: number): { top: number; left: number } | undefined => {
  const wrapper = peekWrapper(id)
  const target = wrapper === undefined ? undefined : Platform.unwrap(wrapper)
  return target === undefined || target === null
    ? undefined
    : (NodeImpl.extra(target as NodeImpl).scroll as { top: number; left: number } | undefined)
}

export function scrollShift(id: number): { x: number; y: number } {
  const shift = { x: 0, y: 0 }
  let fixed = false
  for (let node = kindOf(id) === ELEMENT_NODE ? id : flatParent(id); node !== 0 && kindOf(node) === ELEMENT_NODE;) {
    const container = binding.containingBlock(node)
    if (container === 0) {
      fixed = position(node) === 'fixed'
      break
    }
    const scroll = storedScroll(container)
    if (scroll !== undefined) {
      shift.x += scroll.left
      shift.y += scroll.top
    }
    node = container
  }
  if (!fixed) {
    const view = viewport(ownerDocumentOf(id))
    shift.x += view.scrollX
    shift.y += view.scrollY
  }
  return shift
}

const apply = (matrix: number[], x: number, y: number): [number, number] => {
  const w = matrix[3] * x + matrix[7] * y + matrix[15]
  return [(matrix[0] * x + matrix[4] * y + matrix[12]) / w, (matrix[1] * x + matrix[5] * y + matrix[13]) / w]
}

export function viewportRect(id: number, x: number, y: number, width: number, height: number): RectState {
  const shift = scrollShift(id)
  const transform = binding.layoutTransform(id)
  if (transform.length === 0) {
    return { x: x - shift.x, y: y - shift.y, width, height }
  }
  const corners = [
    apply(transform, x, y),
    apply(transform, x + width, y),
    apply(transform, x + width, y + height),
    apply(transform, x, y + height),
  ]
  const xs = corners.map(([cx]) => cx)
  const ys = corners.map(([, cy]) => cy)
  const left = Math.min(...xs)
  const top = Math.min(...ys)
  return { x: left - shift.x, y: top - shift.y, width: Math.max(...xs) - left, height: Math.max(...ys) - top }
}

function nearViewport(id: number): boolean {
  const found = metrics(id)
  if (found === null) {
    return false
  }
  const box = viewportRect(id, found.x, found.y, found.width, found.height)
  const view = viewport(ownerDocumentOf(id))
  return (
    box.x + box.width >= -view.innerWidth / 2 &&
    box.x <= view.innerWidth * 1.5 &&
    box.y + box.height >= -view.innerHeight / 2 &&
    box.y <= view.innerHeight * 1.5
  )
}

export function paddingOrigin(id: number): [number, number] | null {
  const found = metrics(id)
  if (found === null) {
    return null
  }
  const shift = scrollShift(id)
  return [found.x + found.border[3] - shift.x, found.y + found.border[0] - shift.y]
}

export function svgRect(id: number, given?: SvgLayout): RectState | null {
  const layout = given ?? svgLayout(id)
  if (layout === null) {
    return null
  }
  const shift = scrollShift(id)
  const { box, matrix } = layout
  const corners = [
    apply(matrix, box.x, box.y),
    apply(matrix, box.x + box.width, box.y),
    apply(matrix, box.x + box.width, box.y + box.height),
    apply(matrix, box.x, box.y + box.height),
  ]
  const left = Math.min(...corners.map(([x]) => x))
  const top = Math.min(...corners.map(([, y]) => y))
  return {
    x: left - shift.x,
    y: top - shift.y,
    width: Math.max(...corners.map(([x]) => x)) - left,
    height: Math.max(...corners.map(([, y]) => y)) - top,
  }
}

export function clientBox(id: number): RectState | null {
  const found = metrics(id)
  return found === null ? svgRect(id) : viewportRect(id, found.x, found.y, found.width, found.height)
}

function getBoundingClientRect(R: Realm, self: Platform): object {
  const box = clientBox(idOfSelf(self))
  return box === null ? rect(R, 0, 0, 0, 0) : rect(R, box.x, box.y, box.width, box.height)
}

function getClientRects(R: Realm, self: Platform): object {
  const id = idOfSelf(self)
  const values = clientRects(id)
  const rects: object[] = []
  for (let index = 0; index + 3 < values.length; index += 4) {
    const box = viewportRect(id, values[index], values[index + 1], values[index + 2], values[index + 3])
    rects.push(rect(R, box.x, box.y, box.width, box.height))
  }
  const svg = values.length === 0 ? svgRect(id) : null
  if (svg !== null) {
    rects.push(rect(R, svg.x, svg.y, svg.width, svg.height))
  }
  return create(R, IFACE.DOMRectList, RectListImpl, [{ rects }])
}

const position = (id: number): string => {
  syncStates(id)
  return binding.computedValue(id, 'position') ?? 'static'
}

const EFFECTS = ['transform', 'translate', 'rotate', 'scale', 'perspective', 'filter', 'backdrop-filter']

function containsAbsolute(id: number): boolean {
  const value = (property: string): string => binding.computedValue(id, property) ?? 'none'
  return (
    EFFECTS.some((property) => value(property) !== 'none') ||
    value('transform-style') === 'preserve-3d' ||
    /\b(paint|layout|strict|content)\b/.test(value('contain')) ||
    /\b(transform|translate|rotate|scale|perspective|filter)\b/.test(value('will-change'))
  )
}

const TABLE_ROWS = new Set(['table-row', 'table-row-group', 'table-header-group', 'table-footer-group'])

function offsetParent(id: number): number {
  const document = ownerDocumentOf(id)
  const boxless =
    metrics(id) === null && !(TABLE_ROWS.has(binding.computedValue(id, 'display') ?? '') && binding.isBeingRendered(id))
  if (boxless || id === documentElementOf(document) || isHTML(id, 'body')) {
    return 0
  }
  const own = position(id)
  const viewportFixed = (element: number): boolean =>
    position(element) === 'fixed' && binding.containingBlock(element) === 0
  if (viewportFixed(id)) {
    return 0
  }
  if (inTopLayer(id)) {
    return bodyOf(document)
  }
  const hidden = (ancestor: number): boolean => {
    const root = rootOf(ancestor)
    if (!isShadowRootId(root)) {
      return false
    }
    for (let node = id; node !== 0; node = isShadowRootId(node) ? hooks.shadowHost(node) : parentOf(node)) {
      if (node === root) {
        return false
      }
    }
    return true
  }
  const flatTreeParent = (node: number): number => hooks.assignedSlot(node) || flatParent(node)
  for (
    let ancestor = flatTreeParent(id);
    ancestor !== 0 && kindOf(ancestor) === ELEMENT_NODE;
    ancestor = flatTreeParent(ancestor)
  ) {
    if (hidden(ancestor)) {
      if (viewportFixed(ancestor)) {
        return 0
      }
      continue
    }
    if (
      position(ancestor) !== 'static' ||
      containsAbsolute(ancestor) ||
      ancestor === bodyOf(document) ||
      (own === 'static' && (isHTML(ancestor, 'td') || isHTML(ancestor, 'th') || isHTML(ancestor, 'table')))
    ) {
      return ancestor
    }
  }
  return 0
}

function offsetEdge(id: number, axis: 0 | 1): number {
  const document = ownerDocumentOf(id)
  const found = metrics(id)
  if (found === null || id === bodyOf(document)) {
    return 0
  }
  const own = axis === 0 ? found.x : found.y
  const parent = offsetParent(id)
  const parentMetrics =
    parent === 0 || (parent === bodyOf(document) && position(parent) === 'static') ? null : metrics(parent)
  if (parentMetrics === null) {
    return Math.round(own)
  }
  const edge = axis === 0 ? parentMetrics.x + parentMetrics.border[3] : parentMetrics.y + parentMetrics.border[0]
  return Math.round(own - edge)
}

const scrollOffsets = (self: Platform): { top: number; left: number } => {
  const extra = NodeImpl.extra(self as NodeImpl)
  extra.scroll ??= { top: 0, left: 0 }
  return extra.scroll as { top: number; left: number }
}

function clientSize(id: number, axis: 0 | 1): number {
  if (isViewportElement(id)) {
    const view = viewport(ownerDocumentOf(id))
    return axis === 0 ? view.innerWidth : view.innerHeight
  }
  const found = metrics(id)
  if (found === null || found.inline) {
    return 0
  }
  const size =
    axis === 0 ? found.width - found.border[1] - found.border[3] : found.height - found.border[0] - found.border[2]
  return Math.round(Math.max(0, size))
}

function scrollSize(id: number, axis: 0 | 1): number {
  const found = metrics(id)
  if (found === null || found.inline) {
    return 0
  }
  let size = axis === 0 ? found.scrollWidth : found.scrollHeight
  const value = textEntryValue(id)
  if (value !== null && value !== '') {
    const scroll = storedScroll(id) ?? { left: 0, top: 0 }
    const rects = binding.controlTextRects(id, value, 0, value.length, isHTML(id, 'textarea'))
    for (let index = 0; index + 3 < rects.length; index += 4) {
      size = Math.max(
        size,
        axis === 0
          ? rects[index] + rects[index + 2] + scroll.left - found.x - found.border[3] + found.padding[1]
          : rects[index + 1] + rects[index + 3] + scroll.top - found.y - found.border[0] + found.padding[2],
      )
    }
  }
  size = Math.round(size)
  return isViewportElement(id) ? Math.max(size, clientSize(id, axis)) : size
}

interface ScrollPosition {
  left: number
  top: number
}

const SMOOTH_FRAMES = 10
interface SmoothScroll {
  frame: number
  to: ScrollPosition
  done: ((interrupted: boolean) => void)[]
}

const smoothScrolls = new WeakMap<object, SmoothScroll>()
const realmScrolls = new WeakMap<Realm, Set<object>>()

export function abortSmoothScrolls(R: Realm): void {
  for (const key of realmScrolls.get(R) ?? []) {
    const pending = smoothScrolls.get(key)
    smoothScrolls.delete(key)
    for (const callback of pending?.done ?? []) {
      callback(true)
    }
  }
  realmScrolls.delete(R)
}
let gestureScrolls: Set<number> | null = null

export function userScrollGesture(active: boolean): void {
  const scrolled = gestureScrolls
  gestureScrolls = active ? (scrolled ?? new Set()) : null
  if (!active && scrolled !== null) {
    for (const element of scrolled) {
      const target = wrap(element) as { scrollLeft: number; scrollTop: number; scrollTo(options: object): void }
      target.scrollTo({ left: target.scrollLeft, top: target.scrollTop, behavior: 'instant' })
    }
  }
}
const scrolledDirections = new WeakMap<object, number>()
const SCROLLED_TOP = 1
const SCROLLED_RIGHT = 2
const SCROLLED_BOTTOM = 4
const SCROLLED_LEFT = 8

function scrolledDirection(previous: number, from: ScrollPosition, to: ScrollPosition): number {
  let directions = previous
  if (to.left !== from.left) {
    directions =
      (directions & ~(SCROLLED_LEFT | SCROLLED_RIGHT)) | (to.left > from.left ? SCROLLED_RIGHT : SCROLLED_LEFT)
  }
  if (to.top !== from.top) {
    directions = (directions & ~(SCROLLED_TOP | SCROLLED_BOTTOM)) | (to.top > from.top ? SCROLLED_BOTTOM : SCROLLED_TOP)
  }
  return directions
}

export function performScroll(
  R: Realm,
  key: object,
  target: object,
  element: number,
  behavior: unknown,
  to: ScrollPosition,
  position: ScrollPosition,
  relative = false,
): Promise<unknown> {
  let finish: (interrupted: boolean) => void = () => {}
  const promise = new R.intrinsics.Promise<unknown>((resolve) => {
    finish = (interrupted: boolean): void => {
      const result = new R.intrinsics.Object() as { interrupted: boolean }
      result.interrupted = interrupted
      resolve(result)
    }
  })
  const smooth =
    behavior === 'smooth' ||
    (behavior !== 'instant' && element !== 0 && binding.computedValue(element, 'scroll-behavior') === 'smooth')
  const pending = smoothScrolls.get(key)
  let moved = pending !== undefined
  if (pending !== undefined) {
    if (smooth && pending.to.left === to.left && pending.to.top === to.top) {
      pending.done.push(finish)
      return promise
    }
    cancelFrame(R, pending.frame)
    smoothScrolls.delete(key)
    for (const done of pending.done) {
      done(true)
    }
  }
  if (element !== 0 && gestureScrolls !== null) {
    gestureScrolls.add(element)
  } else if (element !== 0) {
    const [left, top] = binding.layoutSnapDestination(element, to.left, to.top)
    to = { left, top }
  }
  const from = { left: position.left, top: position.top }
  const directions = relative
    ? scrolledDirection(scrolledDirections.get(key) ?? 0, from, to)
    : (scrolledDirections.get(key) ?? 0)
  scrolledDirections.set(key, directions)
  const sync = (): void => {
    if (element !== 0) {
      binding.setScrollPosition(element, position.left, position.top, directions)
      if (position.left !== 0 || position.top !== 0) {
        scrolledElements.add(element)
      }
    }
  }
  sync()
  const move = (left: number, top: number): void => {
    if (position.left !== left || position.top !== top) {
      position.left = left
      position.top = top
      moved = true
      sync()
      noteScroll(R, target, false)
    }
  }
  if (!smooth || (from.left === to.left && from.top === to.top)) {
    move(to.left, to.top)
    if (moved) {
      noteScroll(R, target, true)
    }
    finish(false)
    return promise
  }
  forgetScrollEnd(R, target)
  let frame = 0
  const done = [finish]
  let running = realmScrolls.get(R)
  if (running === undefined) {
    running = new Set()
    realmScrolls.set(R, running)
  }
  running.add(key)
  const step = (): void => {
    if (element !== 0 && !isConnected(element)) {
      smoothScrolls.delete(key)
      running.delete(key)
      for (const callback of done) {
        callback(true)
      }
      return
    }
    frame++
    const progress = frame / SMOOTH_FRAMES
    if (frame < SMOOTH_FRAMES) {
      move(from.left + (to.left - from.left) * progress, from.top + (to.top - from.top) * progress)
      smoothScrolls.set(key, { frame: requestFrame(R, step), to, done })
    } else {
      move(to.left, to.top)
      smoothScrolls.delete(key)
      running.delete(key)
      noteScroll(R, target, true)
      for (const callback of done) {
        callback(false)
      }
    }
  }
  smoothScrolls.set(key, { frame: requestFrame(R, step), to, done })
  return promise
}

const scrolledElements = new Set<number>()

onNodesFreed((ids) => {
  for (let index = 0; index < ids.length && scrolledElements.size > 0; index++) {
    scrolledElements.delete(ids[index])
  }
})

export function clampScrollers(R: Realm, document: number): void {
  for (const id of scrolledElements) {
    if (!isConnected(id)) {
      scrolledElements.delete(id)
      continue
    }
    const self = peekWrapper(id)
    const scroll = storedScroll(id)
    if (ownerDocumentOf(id) !== document || self === undefined || scroll === undefined || !hasScrollingBox(id)) {
      continue
    }
    const left = clampScroll(id, 'left', scroll.left)
    const top = clampScroll(id, 'top', scroll.top)
    if (left !== scroll.left || top !== scroll.top) {
      void scrollElementTo(R, Platform.unwrap(self)!, left, top, 'instant')
    }
  }
}

function clampScroll(id: number, axis: 'top' | 'left', value: number): number {
  const index = axis === 'top' ? 1 : 0
  const limit = Math.max(0, scrollSize(id, index) - clientSize(id, index))
  const [min, max] = metrics(id)?.scrollFromEnd[index] ? [-limit, 0] : [0, limit]
  return Math.max(min, Math.min(Number.isFinite(value) ? value : 0, max))
}

function hasScrollingBox(id: number): boolean {
  const document = ownerDocumentOf(id)
  const root = documentElementOf(document)
  if (id === root || (id === bodyOf(document) && overflows(root).every((value) => value === 'visible'))) {
    return false
  }
  return overflows(id).some((value) => SCROLLING.has(value))
}

export function isUserScrollable(id: number): boolean {
  if (isViewportElement(id) || !hasScrollingBox(id)) {
    return false
  }
  return overflows(id).some(
    (value, axis) =>
      (value === 'auto' || value === 'scroll') && scrollSize(id, axis as 0 | 1) > clientSize(id, axis as 0 | 1),
  )
}

export interface ScrollPort {
  offset: [number, number]
  max: [number, number]
  client: [number, number]
  origin: [number, number, number, number]
  fromEnd: [boolean, boolean]
}

export function scrollPort(id: number): ScrollPort | null {
  const document = ownerDocumentOf(id)
  const isViewport = isViewportElement(id)
  if (!isViewport && !hasScrollingBox(id)) {
    return null
  }
  const found = metrics(id)
  if (found === null || found.inline) {
    return null
  }
  const client: [number, number] = [clientSize(id, 0), clientSize(id, 1)]
  const max: [number, number] = [Math.max(0, scrollSize(id, 0) - client[0]), Math.max(0, scrollSize(id, 1) - client[1])]
  let offset: [number, number]
  let origin: [number, number, number, number]
  if (isViewport) {
    const view = viewport(document)
    offset = [Math.abs(view.scrollX), Math.abs(view.scrollY)]
    origin = [0, 0, client[0], client[1]]
  } else {
    const stored = storedScroll(id) ?? { left: 0, top: 0 }
    offset = [Math.abs(stored.left), Math.abs(stored.top)]
    const left = found.x + found.border[3]
    const top = found.y + found.border[0]
    origin = [left, top, found.x + found.width - found.border[1], found.y + found.height - found.border[2]]
  }
  return { offset, max, client, origin, fromEnd: found.scrollFromEnd }
}

export const isScrollContainer = (id: number): boolean => isViewportElement(id) || hasScrollingBox(id)

export const scrollingElementOf = scrollingElement

function scrollElementTo(
  R: Realm,
  self: Platform,
  left: number | undefined,
  top: number | undefined,
  behavior?: unknown,
  relative = false,
): Promise<unknown> | undefined {
  const id = idOfSelf(self)
  if (isViewportElement(id)) {
    const view = hooks.defaultView(ownerDocumentOf(id)) as {
      scroll(options: { left?: number; top?: number; behavior?: unknown }): Promise<unknown>
      scrollBy(options: { left?: number; top?: number; behavior?: unknown }): Promise<unknown>
    } | null
    if (relative) {
      return view?.scrollBy({
        left: left === undefined ? undefined : left - scrollValue(self, 'left'),
        top: top === undefined ? undefined : top - scrollValue(self, 'top'),
        behavior,
      })
    }
    return view?.scroll({ left, top, behavior })
  }
  if (!hasScrollingBox(id)) {
    return undefined
  }
  const current = scrollOffsets(self)
  const to = {
    left: left === undefined ? current.left : clampScroll(id, 'left', left),
    top: top === undefined ? current.top : clampScroll(id, 'top', top),
  }
  return performScroll(R, self, wrap(id)!, id, behavior, to, current, relative)
}

const PAGE_STEP = 0.875

export function scrollByPage(R: Realm, id: number, x: number, y: number): void {
  const self = Platform.unwrap(wrap(id)!)!
  const step = (axis: 0 | 1): number =>
    isViewportElement(id) ||
    !['visible', 'clip'].includes(binding.computedValue(id, axis === 0 ? 'overflow-x' : 'overflow-y') ?? 'visible')
      ? Math.max(1, clientSize(id, axis) * PAGE_STEP)
      : 0
  scrollElementTo(
    R,
    self,
    scrollValue(self, 'left') + x * step(0),
    scrollValue(self, 'top') + y * step(1),
    undefined,
    true,
  )
}

const LINE_STEP = 40

const KEY_SCROLLS: Record<string, [number, number, 'line' | 'page' | 'end']> = {
  ArrowDown: [0, 1, 'line'],
  ArrowUp: [0, -1, 'line'],
  ArrowRight: [1, 0, 'line'],
  ArrowLeft: [-1, 0, 'line'],
  PageDown: [0, 1, 'page'],
  PageUp: [0, -1, 'page'],
  ' ': [0, 1, 'page'],
  End: [0, 1, 'end'],
  Home: [0, -1, 'end'],
}

function editable(id: number): boolean {
  for (let node = id; node !== 0 && kindOf(node) === ELEMENT_NODE; node = flatParent(node)) {
    if (isEditingHost(node)) {
      return true
    }
  }
  return false
}

const KEY_SCROLL_IGNORED = new Set(['input', 'textarea', 'select', 'button', 'summary', 'audio', 'video'])

export function keyboardScroll(R: Realm, node: number, key: string, shift: boolean): void {
  const scroll = KEY_SCROLLS[key]
  const start = kindOf(node) === ELEMENT_NODE ? node : flatParent(node)
  if (
    scroll === undefined ||
    start === 0 ||
    (namespaceOf(start) === NS_HTML && KEY_SCROLL_IGNORED.has(elementLocalName(start))) ||
    editable(start)
  ) {
    return
  }
  const [x, y, unit] = scroll
  const direction = key === ' ' && shift ? -1 : 1
  const document = ownerDocumentOf(start)
  let scroller = scrollingElement(document) || documentElementOf(document)
  for (
    let element = start;
    element !== 0 && kindOf(element) === ELEMENT_NODE;
    element = binding.containingBlock(element)
  ) {
    if (
      !isViewportElement(element) &&
      hasScrollingBox(element) &&
      scrollSize(element, y === 0 ? 0 : 1) > clientSize(element, y === 0 ? 0 : 1)
    ) {
      scroller = element
      break
    }
  }
  if (scroller === 0) {
    return
  }
  const self = Platform.unwrap(wrap(scroller)!)!
  const step = (axis: 0 | 1): number =>
    unit === 'line'
      ? LINE_STEP
      : unit === 'page'
        ? Math.max(1, clientSize(scroller, axis) * PAGE_STEP)
        : scrollSize(scroller, axis)
  scrollElementTo(
    R,
    self,
    scrollValue(self, 'left') + x * direction * step(0),
    scrollValue(self, 'top') + y * direction * step(1),
    undefined,
    unit !== 'end',
  )
}

const setScroll = (R: Realm, self: Platform, axis: 'top' | 'left', value: number): void =>
  void (axis === 'top' ? scrollElementTo(R, self, undefined, value) : scrollElementTo(R, self, value, undefined))

const finite = (value: unknown): number => {
  const number = Number(value)
  return Number.isFinite(number) ? number : 0
}

export function scrollArguments(args: unknown[]): { left?: number; top?: number; behavior?: unknown } {
  if (args.length >= 2) {
    return { left: finite(args[0]), top: finite(args[1]) }
  }
  if (typeof args[0] !== 'object' || args[0] === null) {
    return {}
  }
  const options = args[0] as { left?: unknown; top?: unknown; behavior?: unknown }
  return {
    left: options.left === undefined ? undefined : finite(options.left),
    top: options.top === undefined ? undefined : finite(options.top),
    behavior: options.behavior,
  }
}

function scrollElement(R: Realm, self: Platform, args: unknown[], relative: boolean): Promise<unknown> | undefined {
  const { left, top, behavior } = scrollArguments(args)
  const current = isViewportElement(idOfSelf(self))
    ? { left: scrollValue(self, 'left'), top: scrollValue(self, 'top') }
    : scrollOffsets(self)
  return scrollElementTo(
    R,
    self,
    left === undefined ? undefined : (relative ? current.left : 0) + left,
    top === undefined ? undefined : (relative ? current.top : 0) + top,
    behavior,
    relative,
  )
}

function scrollValue(self: Platform, axis: 'top' | 'left'): number {
  const id = idOfSelf(self)
  if (id === documentElementOf(ownerDocumentOf(id)) && quirks(ownerDocumentOf(id))) {
    return 0
  }
  if (isViewportElement(id)) {
    const view = viewport(ownerDocumentOf(id))
    return axis === 'top' ? view.scrollY : view.scrollX
  }
  return scrollOffsets(self)[axis]
}

const Element = {
  getBoundingClientRect,
  getClientRects,
  checkVisibility(
    _: Realm,
    self: Platform,
    options: {
      checkOpacity?: boolean
      checkVisibilityCSS?: boolean
      contentVisibilityAuto?: boolean
      opacityProperty?: boolean
      visibilityProperty?: boolean
    } = {},
  ): boolean {
    const id = idOfSelf(self)
    if (metrics(id) === null && svgLayout(id) === null) {
      return false
    }
    const opacity = options.checkOpacity || options.opacityProperty
    if (opacity && binding.computedValue(id, 'opacity') === '0') {
      return false
    }
    for (
      let ancestor = flatParent(id);
      ancestor !== 0 && kindOf(ancestor) === ELEMENT_NODE;
      ancestor = flatParent(ancestor)
    ) {
      const contentVisibility = binding.computedValue(ancestor, 'content-visibility')
      if (
        contentVisibility === 'hidden' ||
        (contentVisibility === 'auto' && options.contentVisibilityAuto && !nearViewport(ancestor)) ||
        (opacity && binding.computedValue(ancestor, 'opacity') === '0')
      ) {
        return false
      }
    }
    return !(
      (options.checkVisibilityCSS || options.visibilityProperty) &&
      binding.computedValue(id, 'visibility') !== 'visible'
    )
  },
  scrollIntoView: (R: Realm, self: Platform, arg: unknown) => scrolled(R, scrollIntoView(R, idOfSelf(self), arg)),
  scroll: (R: Realm, self: Platform, ...args: unknown[]) => scrolled(R, scrollElement(R, self, args, false)),
  scrollTo: (R: Realm, self: Platform, ...args: unknown[]) => scrolled(R, scrollElement(R, self, args, false)),
  scrollBy: (R: Realm, self: Platform, ...args: unknown[]) => scrolled(R, scrollElement(R, self, args, true)),
  get_scrollTop: (_: Realm, self: Platform) => scrollValue(self, 'top'),
  set_scrollTop: (R: Realm, self: Platform, value: number) => setScroll(R, self, 'top', value),
  get_scrollLeft: (_: Realm, self: Platform) => scrollValue(self, 'left'),
  set_scrollLeft: (R: Realm, self: Platform, value: number) => setScroll(R, self, 'left', value),
  get_scrollWidth: (_: Realm, self: Platform) => scrollSize(idOfSelf(self), 0),
  get_scrollHeight: (_: Realm, self: Platform) => scrollSize(idOfSelf(self), 1),
  get_clientTop: (_: Realm, self: Platform) => {
    const found = metrics(idOfSelf(self))
    return found === null || found.inline ? 0 : Math.round(found.border[0])
  },
  get_clientLeft: (_: Realm, self: Platform) => {
    const found = metrics(idOfSelf(self))
    return found === null || found.inline ? 0 : Math.round(found.border[3])
  },
  get_clientWidth: (_: Realm, self: Platform) => clientSize(idOfSelf(self), 0),
  get_clientHeight: (_: Realm, self: Platform) => clientSize(idOfSelf(self), 1),
  get_currentCSSZoom: () => 1,
}

const SCROLLING = new Set(['auto', 'scroll', 'hidden'])

function align(position: string, start: number, size: number, current: number, client: number): number {
  switch (position) {
    case 'end':
      return start + size - client
    case 'center':
      return start + (size - client) / 2
    case 'nearest': {
      const before = start < current
      const after = start + size > current + client
      if (before && after) {
        return current
      }
      if ((before && size <= client) || (after && size > client)) {
        return start
      }
      return before || after ? start + size - client : current
    }
    default:
      return start
  }
}

const reverse = (position: string, reversed: boolean): string =>
  reversed && position === 'start' ? 'end' : reversed && position === 'end' ? 'start' : position

function physicalAlignment(id: number, block: string, inline: string): { x: string; y: string } {
  const mode = binding.computedValue(id, 'writing-mode') ?? 'horizontal-tb'
  const rtl = binding.computedValue(id, 'direction') === 'rtl'
  if (mode === 'horizontal-tb') {
    return { x: reverse(inline, rtl), y: block }
  }
  return {
    x: reverse(block, mode === 'vertical-rl' || mode === 'sideways-rl'),
    y: reverse(inline, (mode === 'sideways-lr') !== rtl),
  }
}

const SIDES = ['top', 'right', 'bottom', 'left'] as const

function scrollEdges(id: number, property: string, basis: [number, number]): number[] {
  return SIDES.map((side, index) => {
    const value = binding.computedValue(id, `${property}-${side}`) ?? ''
    const length = Number.parseFloat(value)
    if (!Number.isFinite(length)) {
      return 0
    }
    return value.endsWith('%') ? (length * basis[index % 2 === 0 ? 1 : 0]) / 100 : length
  })
}

function indicatedElement(document: number, fragment: string): number {
  const byId = fragment === '' ? 0 : binding.elementById(document, fragment)
  if (byId !== 0) {
    return byId
  }
  for (let id = following(document, document); id !== 0; id = following(id, document)) {
    if (isHTML(id, 'a') && getAttributeValue(id, 'name') === fragment) {
      return id
    }
  }
  return 0
}

export function scrollToFragment(R: Realm, document: number, fragment: string): void {
  let target = indicatedElement(document, fragment)
  if (target === 0) {
    const decoded = percentDecode(fragment)
    target = decoded === fragment ? 0 : indicatedElement(document, decoded)
    if (target === 0 && (fragment === '' || decoded.toLowerCase() === 'top')) {
      ;(hooks.defaultView(document) as { scrollTo(x: number, y: number): void } | null)?.scrollTo(0, 0)
      return
    }
  }
  if (target !== 0) {
    scrollIntoView(R, target, { block: 'start', inline: 'nearest' })
  }
}

export function scrollIntoView(R: Realm, id: number, arg: unknown): Promise<unknown> | undefined {
  const options =
    typeof arg === 'object' && arg !== null
      ? (arg as { block?: string; inline?: string; behavior?: unknown; container?: string })
      : {}
  const block = arg === false ? 'end' : (options.block ?? 'start')
  const inline = options.inline ?? 'nearest'
  const svg = metrics(id) === null ? svgRect(id) : null
  const shift = svg === null ? null : scrollShift(id)
  const found =
    svg === null || shift === null
      ? metrics(id)
      : { x: svg.x + shift.x, y: svg.y + shift.y, width: svg.width, height: svg.height }
  if (found === null) {
    return undefined
  }
  const scrolls: (Promise<unknown> | undefined)[] = []
  const margin = scrollEdges(id, 'scroll-margin', [0, 0])
  const target = {
    x: found.x - margin[3],
    y: found.y - margin[0],
    width: found.width + margin[1] + margin[3],
    height: found.height + margin[0] + margin[2],
  }
  scrollRectIntoView(R, id, target, block, inline, options, scrolls)
  return R.intrinsics.Promise.all(scrolls).then((results) => {
    const result = new R.intrinsics.Object() as { interrupted: boolean }
    result.interrupted = results.some((value) => (value as { interrupted?: boolean } | undefined)?.interrupted === true)
    return result
  })
}

function scrollRectIntoView(
  R: Realm,
  id: number,
  target: { x: number; y: number; width: number; height: number },
  block: string,
  inline: string,
  options: { behavior?: unknown; container?: string },
  scrolls: (Promise<unknown> | undefined)[],
): void {
  let fixed = position(id) === 'fixed'
  const offset = { x: 0, y: 0 }
  for (
    let ancestor = binding.containingBlock(id);
    ancestor !== 0 && kindOf(ancestor) === ELEMENT_NODE;
    ancestor = binding.containingBlock(ancestor)
  ) {
    if (isViewportElement(ancestor)) {
      break
    }
    fixed ||= position(ancestor) === 'fixed'
    const document = ownerDocumentOf(ancestor)
    const propagated =
      ancestor === bodyOf(document) &&
      ['overflow-x', 'overflow-y'].every(
        (property) => binding.computedValue(documentElementOf(document), property) === 'visible',
      )
    const vertical = !propagated && SCROLLING.has(binding.computedValue(ancestor, 'overflow-y') ?? '')
    const horizontal = !propagated && SCROLLING.has(binding.computedValue(ancestor, 'overflow-x') ?? '')
    const box = metrics(ancestor)
    if ((!vertical && !horizontal) || box === null) {
      continue
    }
    const wrapper = Platform.unwrap(wrap(ancestor)!)!
    const current = scrollOffsets(wrapper)
    const edge = physicalAlignment(ancestor, block, inline)
    const width = clientSize(ancestor, 0)
    const height = clientSize(ancestor, 1)
    const padding = scrollEdges(ancestor, 'scroll-padding', [width, height])
    const left = horizontal
      ? align(
          edge.x,
          target.x - offset.x - box.x - box.border[3] - padding[3],
          target.width,
          current.left,
          width - padding[1] - padding[3],
        )
      : undefined
    const top = vertical
      ? align(
          edge.y,
          target.y - offset.y - box.y - box.border[0] - padding[0],
          target.height,
          current.top,
          height - padding[0] - padding[2],
        )
      : undefined
    scrolls.push(scrollElementTo(R, wrapper, left, top, options.behavior))
    offset.x += left === undefined ? current.left : clampScroll(ancestor, 'left', left)
    offset.y += top === undefined ? current.top : clampScroll(ancestor, 'top', top)
    if (options.container === 'nearest') {
      return
    }
  }
  const document = ownerDocumentOf(id)
  const view = hooks.defaultView(document) as
    | (Viewport & { scroll(options: { left: number; top: number; behavior?: unknown }): Promise<unknown> })
    | null
  if (view === null) {
    return
  }
  const scrolled = { x: 0, y: 0 }
  if (!fixed) {
    const left = Math.max(0, align(inline, target.x - offset.x, target.width, view.scrollX, view.innerWidth))
    const top = Math.max(0, align(block, target.y - offset.y, target.height, view.scrollY, view.innerHeight))
    scrolls.push(view.scroll({ left, top, behavior: options.behavior }))
    const root = documentElementOf(document)
    const extent = root === 0 ? null : metrics(root)
    scrolled.x = Math.min(left, Math.max(0, (extent?.scrollWidth ?? 0) - view.innerWidth))
    scrolled.y = Math.min(top, Math.max(0, (extent?.scrollHeight ?? 0) - view.innerHeight))
  }
  const frame = options.container === 'nearest' ? undefined : frameOf(document)
  const box = frame === undefined ? null : metrics(frame.element)
  const origin = frame === undefined ? null : paddingOrigin(frame.element)
  if (
    frame === undefined ||
    box === null ||
    origin === null ||
    !sameOriginDomain(ownerDocumentOf(frame.element), document)
  ) {
    return
  }
  const shift = scrollShift(frame.element)
  const outer = {
    x: origin[0] + box.padding[3] + shift.x + target.x - offset.x - scrolled.x,
    y: origin[1] + box.padding[0] + shift.y + target.y - offset.y - scrolled.y,
    width: target.width,
    height: target.height,
  }
  scrollRectIntoView(R, frame.element, outer, block, inline, options, scrolls)
}

function closedShadowHidden(a: number, b: number): boolean {
  const root = rootOf(a)
  if (!isShadowRootId(root)) {
    return false
  }
  for (let node = b; node !== 0; node = isShadowRootId(node) ? hooks.shadowHost(node) : parentOf(node)) {
    if (node === root) {
      return false
    }
  }
  return hooks.shadowMode(root) === 'closed' || closedShadowHidden(hooks.shadowHost(root), b)
}

function scrollParent(id: number): number {
  const document = ownerDocumentOf(id)
  if (metrics(id) === null || id === documentElementOf(document) || id === scrollingElement(document)) {
    return 0
  }
  for (let node = id; ;) {
    const container = binding.containingBlock(node)
    if (container === 0 || container === documentElementOf(document)) {
      if (container === 0 && position(node) === 'fixed') {
        return 0
      }
      const root = scrollingElement(document)
      return root !== 0 && !closedShadowHidden(root, id) ? root : 0
    }
    if (!closedShadowHidden(container, id) && hasScrollingBox(container)) {
      return container
    }
    node = container
  }
}

const HTMLElement = {
  get_scrollParent: (_: Realm, self: Platform) => wrap(scrollParent(idOfSelf(self))),
  get_offsetParent: (_: Realm, self: Platform) => wrap(offsetParent(idOfSelf(self))),
  get_offsetTop: (_: Realm, self: Platform) => offsetEdge(idOfSelf(self), 1),
  get_offsetLeft: (_: Realm, self: Platform) => offsetEdge(idOfSelf(self), 0),
  get_offsetWidth: (_: Realm, self: Platform) => Math.round(metrics(idOfSelf(self))?.width ?? 0),
  get_offsetHeight: (_: Realm, self: Platform) => Math.round(metrics(idOfSelf(self))?.height ?? 0),
}

const docId = (self: Platform): number => NodeImpl.id(self as NodeImpl)

function elementsAt(self: Platform, x: number, y: number, all: boolean): object[] {
  const context = docId(self)
  const document = isShadowRootId(context) ? ownerDocumentOf(context) : context
  const view = viewport(document)
  if (
    hooks.defaultView(document) === null ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    x < 0 ||
    y < 0 ||
    x > view.innerWidth ||
    y > view.innerHeight
  ) {
    return []
  }
  syncStates(document)
  const target = wrap(context)
  const result: object[] = []
  const pageX = x + view.scrollX
  const pageY = y + view.scrollY
  const blocker = blockingDialog(document)
  const hits = binding
    .elementsFromPoint(document, pageX, pageY)
    .filter((id) => !isInert(id))
    .map((id) => ({ id, layer: topLayerPosition(id) }))
    .sort((a, b) => b.layer - a.layer)
    .map((hit) => hit.id)
  if (blocker !== 0 && !hits.includes(blocker) && binding.computedValue(blocker, 'display', '::backdrop') !== 'none') {
    hits.push(blocker)
  }
  for (const id of hits) {
    const shift = scrollShift(id)
    const area = imageMapAreaAt(id, x + shift.x, y + shift.y)
    for (const hit of area === 0 ? [...svgHits(id, x + shift.x, y + shift.y), id] : [area, id]) {
      const element = retarget(wrap(hit), target)!
      if (result[result.length - 1] !== element) {
        result.push(element)
        if (!all) {
          return result
        }
      }
    }
  }
  return result
}

const DocumentOrShadowRoot = {
  elementFromPoint: (_: Realm, self: Platform, x: number, y: number) => elementsAt(self, x, y, false)[0] ?? null,
  elementsFromPoint: (_: Realm, self: Platform, x: number, y: number) => elementsAt(self, x, y, true),
}

const Document = {
  ...DocumentOrShadowRoot,
  caretPositionFromPoint,
  caretRangeFromPoint,
  get_scrollingElement(_: Realm, self: Platform): object | null {
    return wrap(scrollingElement(docId(self)))
  },
}

interface PointInit {
  x?: number
  y?: number
  z?: number
  w?: number
}

interface QuadInit {
  p1?: PointInit
  p2?: PointInit
  p3?: PointInit
  p4?: PointInit
}

class QuadImpl extends StateImpl<{ points: object[] }> {}

const pointOf = (R: Realm, init: PointInit = {}): object =>
  createPoint(R, { x: init.x ?? 0, y: init.y ?? 0, z: init.z ?? 0, w: init.w ?? 1 })

const quad = (R: Realm, points: PointInit[], newTarget?: Function): object =>
  create(R, IFACE.DOMQuad, QuadImpl, [{ points: points.map((point) => pointOf(R, point)) }], newTarget)

const rectQuad = (x: number, y: number, width: number, height: number): PointInit[] => [
  { x, y },
  { x: x + width, y },
  { x: x + width, y: y + height },
  { x, y: y + height },
]

for (const iface of [IFACE.DOMRectReadOnly, IFACE.DOMRect]) {
  serializableInterfaces.set(iface, {
    serialize: (_: Realm, value: Platform) => ({ ...rectState(value) }),
    deserialize(R: Realm, data: unknown): object {
      const { x, y, width, height } = data as RectState
      return rect(R, x, y, width, height, iface)
    },
  })
}

serializableInterfaces.set(IFACE.DOMQuad, {
  serialize: (_: Realm, value: Platform) =>
    StateImpl.state(value as QuadImpl).points.map((point) => ({ ...pointValues(point) })),
  deserialize: (R: Realm, data: unknown) => quad(R, data as PointInit[]),
})

const DOMQuad = {
  construct: (R: Realm, newTarget: Function, p1?: PointInit, p2?: PointInit, p3?: PointInit, p4?: PointInit) =>
    quad(R, [p1 ?? {}, p2 ?? {}, p3 ?? {}, p4 ?? {}], newTarget),
  static_fromRect: (R: Realm, other: Partial<RectState> = {}) =>
    quad(R, rectQuad(other.x ?? 0, other.y ?? 0, other.width ?? 0, other.height ?? 0)),
  static_fromQuad: (R: Realm, other: QuadInit = {}) =>
    quad(R, [other.p1 ?? {}, other.p2 ?? {}, other.p3 ?? {}, other.p4 ?? {}]),
  get_p1: (_: Realm, self: Platform) => StateImpl.state(self as QuadImpl).points[0],
  get_p2: (_: Realm, self: Platform) => StateImpl.state(self as QuadImpl).points[1],
  get_p3: (_: Realm, self: Platform) => StateImpl.state(self as QuadImpl).points[2],
  get_p4: (_: Realm, self: Platform) => StateImpl.state(self as QuadImpl).points[3],
  getBounds(R: Realm, self: Platform): object {
    const points = StateImpl.state(self as QuadImpl).points.map((point) => pointValues(point))
    const xs = points.map((point) => point.x)
    const ys = points.map((point) => point.y)
    const left = Math.min(...xs)
    const top = Math.min(...ys)
    return rect(R, left, top, Math.max(...xs) - left, Math.max(...ys) - top)
  },
}

type BoxType = 'margin' | 'border' | 'padding' | 'content'

const IDENTITY = translation(0, 0, 0)

function textParent(id: number): number {
  const parent = parentOf(id)
  return parent !== 0 && isShadowRootId(parent) ? hooks.shadowHost(parent) : parent
}

function localToViewport(id: number): { matrix: number[]; box: Metrics | null } | null {
  if (kindOf(id) === DOCUMENT_NODE) {
    return { matrix: IDENTITY, box: null }
  }
  if (kindOf(id) !== ELEMENT_NODE) {
    const parent = textParent(id)
    const local = parent === 0 || kindOf(parent) !== ELEMENT_NODE ? null : localToViewport(parent)
    return local === null ? null : { matrix: local.matrix, box: null }
  }
  const found = metrics(id)
  if (found === null) {
    const layout = svgLayout(id)
    if (layout === null) {
      return null
    }
    const shift = scrollShift(id)
    return {
      matrix: multiply(
        translation(-shift.x, -shift.y, 0),
        multiply(layout.matrix, translation(layout.box.x, layout.box.y, 0)),
      ),
      box: null,
    }
  }
  const shift = scrollShift(id)
  const transform = binding.layoutTransform(id)
  const placed = translation(found.x, found.y, 0)
  return {
    matrix: multiply(translation(-shift.x, -shift.y, 0), transform.length === 0 ? placed : multiply(transform, placed)),
    box: found,
  }
}

function boxOffset(box: Metrics | null, type: BoxType = 'border'): [number, number] {
  if (box === null || type === 'border') {
    return [0, 0]
  }
  if (type === 'margin') {
    return [-box.margin[3], -box.margin[0]]
  }
  if (type === 'padding') {
    return [box.border[3], box.border[0]]
  }
  return [box.border[3] + box.padding[3], box.border[0] + box.padding[0]]
}

interface ConvertOptions {
  fromBox?: BoxType
  toBox?: BoxType
}

function converter(R: Realm, self: Platform, from: object, options: ConvertOptions = {}) {
  const source = localToViewport(nodeId(from))
  const target = localToViewport(docId(self))
  if (source === null || target === null) {
    throw domException(R, 'NotFoundError', 'The node has no box.')
  }
  const inverse = invert(target.matrix) ?? IDENTITY
  const [fromX, fromY] = boxOffset(source.box, options.fromBox)
  const [toX, toY] = boxOffset(target.box, options.toBox)
  return (point: PointInit): PointInit => {
    const [x, y] = apply(inverse, ...apply(source.matrix, (point.x ?? 0) + fromX, (point.y ?? 0) + fromY))
    return { x: x - toX, y: y - toY }
  }
}

function convertQuad(R: Realm, self: Platform, points: PointInit[], from: object, options?: ConvertOptions): object {
  const convert = converter(R, self, from, options)
  return quad(R, points.map(convert))
}

function getBoxQuads(R: Realm, self: Platform, options: { box?: BoxType; relativeTo?: object } = {}): object[] {
  const id = docId(self)
  const document = kindOf(id) === DOCUMENT_NODE ? id : ownerDocumentOf(id)
  const relativeTo = options.relativeTo ?? wrap(document)!
  const target = Platform.unwrap(relativeTo)!
  if (kindOf(id) === DOCUMENT_NODE) {
    const view = viewport(document)
    return [convertQuad(R, target, rectQuad(0, 0, view.innerWidth, view.innerHeight), wrap(document)!)]
  }
  if (kindOf(id) !== ELEMENT_NODE) {
    const values = clientRects(id)
    const result: object[] = []
    for (let index = 0; index + 3 < values.length; index += 4) {
      const box = viewportRect(id, values[index], values[index + 1], values[index + 2], values[index + 3])
      result.push(convertQuad(R, target, rectQuad(box.x, box.y, box.width, box.height), wrap(document)!))
    }
    return result
  }
  const found = metrics(id)
  const node = wrap(id)!
  if (found === null) {
    const layout = svgLayout(id)
    return layout === null ? [] : [convertQuad(R, target, rectQuad(0, 0, layout.box.width, layout.box.height), node)]
  }
  if (found.inline) {
    const values = clientRects(id)
    const result: object[] = []
    for (let index = 0; index + 3 < values.length; index += 4) {
      const points = rectQuad(
        values[index] - found.x,
        values[index + 1] - found.y,
        values[index + 2],
        values[index + 3],
      )
      result.push(convertQuad(R, target, points, node))
    }
    return result
  }
  const [x, y] = boxOffset(found, options.box)
  const [border, padding, margin] = [found.border, found.padding, found.margin]
  const inset =
    options.box === 'margin'
      ? [-margin[0], -margin[1], -margin[2], -margin[3]]
      : options.box === 'padding'
        ? border
        : options.box === 'content'
          ? border.map((value, side) => value + padding[side])
          : [0, 0, 0, 0]
  return [
    convertQuad(R, target, rectQuad(x, y, found.width - inset[1] - inset[3], found.height - inset[0] - inset[2]), node),
  ]
}

const GeometryUtils = {
  getBoxQuads,
  convertQuadFromNode: (R: Realm, self: Platform, init: QuadInit, from: object, options?: ConvertOptions) =>
    convertQuad(R, self, [init.p1 ?? {}, init.p2 ?? {}, init.p3 ?? {}, init.p4 ?? {}], from, options),
  convertRectFromNode: (R: Realm, self: Platform, other: object, from: object, options?: ConvertOptions) => {
    const state = rectState(Platform.unwrap(other)!)
    return convertQuad(R, self, rectQuad(state.x, state.y, state.width, state.height), from, options)
  },
  convertPointFromNode(R: Realm, self: Platform, point: PointInit, from: object, options?: ConvertOptions): object {
    return pointOf(R, converter(R, self, from, options)(point))
  },
}

function textRects(id: number, start: number, end: number): RectState[] {
  syncStates(id)
  const values = binding.layoutTextRects(id, start, end)
  const rects: RectState[] = []
  for (let index = 0; index + 3 < values.length; index += 4) {
    rects.push(viewportRect(id, values[index], values[index + 1], values[index + 2], values[index + 3]))
  }
  return rects
}

function controlRects(element: number, value: string, start: number, end: number): RectState[] {
  syncStates(element)
  const values = binding.controlTextRects(element, value, start, end, isHTML(element, 'textarea'))
  const rects: RectState[] = []
  for (let index = 0; index + 3 < values.length; index += 4) {
    rects.push(viewportRect(element, values[index], values[index + 1], values[index + 2], values[index + 3]))
  }
  return rects
}

function rangeRects(self: Platform): RectState[] {
  if (isOpaqueRange(self)) {
    const text = opaqueRangeText(self)
    return text === null ? [] : controlRects(text.element, text.value, text.start, text.end)
  }
  const { start, startOffset, end, endOffset } = StateImpl.state(self as RangeImpl)
  if (!isConnected(start)) {
    return []
  }
  const isText = (id: number): boolean => kindOf(id) === TEXT_NODE
  const contained = (id: number): boolean =>
    id !== 0 &&
    comparePoints(id, 0, start, startOffset) === 1 &&
    comparePoints(id, nodeLength(id), end, endOffset) === -1
  const rects: RectState[] = []
  const root = rootOf(start)
  for (let node = root; node !== 0; node = following(node, root)) {
    if (isText(node) && (node === start || node === end || contained(node))) {
      const from = node === start ? startOffset : 0
      const to = node === end ? endOffset : nodeLength(node)
      const found = textRects(node, from, to)
      rects.push(...found)
      if (found.length === 0) {
        for (const layout of svgTextRects(node, from, to)) {
          rects.push(svgRect(node, layout)!)
        }
      }
    } else if (kindOf(node) === ELEMENT_NODE && contained(node) && !contained(parentOf(node))) {
      const values = clientRects(node)
      for (let index = 0; index + 3 < values.length; index += 4) {
        rects.push(viewportRect(node, values[index], values[index + 1], values[index + 2], values[index + 3]))
      }
      const svg = values.length === 0 ? svgRect(node) : null
      if (svg !== null) {
        rects.push(svg)
      }
    }
  }
  return rects
}

const Range = {
  getBoundingClientRect(R: Realm, self: Platform): object {
    const rects = rangeRects(self)
    const filled = rects.filter((box) => box.width !== 0 && box.height !== 0)
    if (filled.length === 0) {
      const [first = { x: 0, y: 0, width: 0, height: 0 }] = rects
      return rect(R, first.x, first.y, first.width, first.height)
    }
    const left = Math.min(...filled.map((box) => box.x))
    const top = Math.min(...filled.map((box) => box.y))
    const right = Math.max(...filled.map((box) => box.x + box.width))
    const bottom = Math.max(...filled.map((box) => box.y + box.height))
    return rect(R, left, top, right - left, bottom - top)
  },
  getClientRects: (R: Realm, self: Platform) =>
    create(R, IFACE.DOMRectList, RectListImpl, [
      {
        rects: (isOpaqueRange(self) && opaqueRangeText(self)?.start === opaqueRangeText(self)?.end
          ? []
          : rangeRects(self)
        ).map((box) => rect(R, box.x, box.y, box.width, box.height)),
      },
    ]),
}

class CaretImpl extends StateImpl<{ node: number; offset: number }> {}

const caretState = (self: Platform): { node: number; offset: number } => StateImpl.state(self as CaretImpl)

const CaretPosition = {
  get_offsetNode: (_: Realm, self: Platform) => wrap(caretState(self).node),
  get_offset: (_: Realm, self: Platform) => caretState(self).offset,
  getClientRect(R: Realm, self: Platform): object | null {
    const { node, offset } = caretState(self)
    const [box] = kindOf(node) === TEXT_NODE ? textRects(node, offset, offset) : []
    return box === undefined ? null : rect(R, box.x, box.y, box.width, box.height)
  },
}

function caretAt(document: number, x: number, y: number): { node: number; offset: number } | null {
  const view = viewport(document)
  if (hooks.defaultView(document) === null || x < 0 || y < 0 || x > view.innerWidth || y > view.innerHeight) {
    return null
  }
  syncStates(document)
  const [node, offset] = binding.caretPositionFromPoint(document, x + view.scrollX, y + view.scrollY)
  if (node !== undefined) {
    return { node, offset }
  }
  const [hit] = binding.elementsFromPoint(document, x + view.scrollX, y + view.scrollY)
  if (hit === undefined) {
    return null
  }
  const [element = hit] = svgHits(hit, x + view.scrollX, y + view.scrollY)
  const value = kindOf(element) === ELEMENT_NODE && namespaceOf(element) === NS_HTML ? textEntryValue(element) : null
  if (value !== null) {
    const shift = scrollShift(element)
    return {
      node: element,
      offset: binding.controlIndexAt(element, value, x + shift.x, y + shift.y, isHTML(element, 'textarea')),
    }
  }
  const parent = parentOf(element)
  return (isHTML(element, 'audio') || isHTML(element, 'video')) && parent !== 0
    ? { node: parent, offset: indexOf(element) }
    : { node: element, offset: 0 }
}

function caretPositionFromPoint(
  R: Realm,
  self: Platform,
  x: number,
  y: number,
  options: { shadowRoots?: object[] } | undefined,
): object | null {
  const caret = caretAt(docId(self), x, y)
  if (caret === null) {
    return null
  }
  let { node, offset } = caret
  const exposed = new Set((options?.shadowRoots ?? []).map(nodeId))
  for (let root = rootOf(node); isShadowRootId(root) && !exposed.has(root); root = rootOf(node)) {
    const host = hooks.shadowHost(root)
    node = parentOf(host)
    offset = indexOf(host)
    if (node === 0) {
      return null
    }
  }
  return create(R, IFACE.CaretPosition, CaretImpl, [{ node, offset }])
}

class HighlightImpl extends StateImpl<{ ranges: Set<object>; priority: number; type: string }> {}
class HighlightRegistryImpl extends StateImpl<{ map: Map<string, object>; realm: Realm }> {}

const highlightState = (self: Platform) => StateImpl.state(self as HighlightImpl)
const registryState = (self: Platform) => StateImpl.state(self as HighlightRegistryImpl)
const isAbstractRange = (value: unknown): boolean => {
  const impl = typeof value === 'object' && value !== null ? Platform.unwrap(value) : null
  return impl !== null && Platform.iface(impl) >= IFACE.AbstractRange && Platform.iface(impl) < END[IFACE.AbstractRange]
}

const Highlight = {
  construct(R: Realm, newTarget: Function, ...ranges: object[]): object {
    return create(
      R,
      IFACE.Highlight,
      HighlightImpl,
      [{ ranges: new Set(ranges), priority: 0, type: 'highlight' }],
      newTarget,
    )
  },
  backingSet: (_: Realm, self: Platform) => highlightState(self).ranges,
  values: (_: Realm, self: Platform) => [...highlightState(self).ranges],
  add(R: Realm, self: Platform, value: unknown): Platform {
    if (!isAbstractRange(value)) {
      throw new R.intrinsics.TypeError(
        "Failed to execute 'add' on 'Highlight': parameter 1 is not of type 'AbstractRange'.",
      )
    }
    highlightState(self).ranges.add(value as object)
    return self
  },
  delete: (_: Realm, self: Platform, value: object) => highlightState(self).ranges.delete(value),
  clear: (_: Realm, self: Platform) => highlightState(self).ranges.clear(),
  get_priority: (_: Realm, self: Platform) => highlightState(self).priority,
  set_priority: (_: Realm, self: Platform, value: number) => void (highlightState(self).priority = value),
  get_type: (_: Realm, self: Platform) => highlightState(self).type,
  set_type: (_: Realm, self: Platform, value: string) => void (highlightState(self).type = value),
}

const registries = new WeakMap<Realm, object>()

export function highlightRegistry(R: Realm): object {
  let registry = registries.get(R)
  if (registry === undefined) {
    registry = create(R, IFACE.HighlightRegistry, HighlightRegistryImpl, [{ map: new Map(), realm: R }])
    registries.set(R, registry)
  }
  return registry
}

function pointInRange(range: object, x: number, y: number): boolean {
  return rangeRects(Platform.unwrap(range)!).some(
    (box) => x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height,
  )
}

const HighlightRegistry = {
  pairs: (_: Realm, self: Platform) => [...registryState(self).map],
  set(R: Realm, self: Platform, key: string, value: unknown): Platform {
    const impl = typeof value === 'object' && value !== null ? Platform.unwrap(value) : null
    if (impl === null || Platform.iface(impl) !== IFACE.Highlight) {
      throw new R.intrinsics.TypeError(
        "Failed to execute 'set' on 'HighlightRegistry': parameter 2 is not of type 'Highlight'.",
      )
    }
    const map = registryState(self).map
    map.delete(key)
    map.set(key, value as object)
    return self
  },
  delete: (_: Realm, self: Platform, key: string) => registryState(self).map.delete(key),
  clear: (_: Realm, self: Platform) => registryState(self).map.clear(),
  highlightsFromPoint(
    R: Realm,
    self: Platform,
    x: number,
    y: number,
    options: { shadowRoots?: object[] } | undefined,
  ): object[] {
    const document = registryState(self).realm.document
    const view = viewport(document)
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > view.innerWidth || y > view.innerHeight) {
      return []
    }
    syncStates(document)
    const exposed = new Set((options?.shadowRoots ?? []).map(nodeId))
    const [hit] = binding.elementsFromPoint(document, x + view.scrollX, y + view.scrollY)
    for (let root = hit === undefined ? 0 : rootOf(hit); isShadowRootId(root); root = rootOf(hooks.shadowHost(root))) {
      if (!exposed.has(root)) {
        return []
      }
    }
    const results: { highlight: object; ranges: object[]; priority: number }[] = []
    for (const highlight of registryState(self).map.values()) {
      const state = highlightState(Platform.unwrap(highlight)!)
      const ranges = [...state.ranges].filter((range) => pointInRange(range, x, y))
      if (ranges.length > 0) {
        results.unshift({ highlight, ranges, priority: state.priority })
      }
    }
    return results
      .sort((a, b) => b.priority - a.priority)
      .map(({ highlight, ranges }) => {
        const result = new R.intrinsics.Object() as Record<string, unknown>
        result.highlight = highlight
        result.ranges = R.intrinsics.Array.from(ranges)
        return result
      })
  },
}

function caretRangeFromPoint(R: Realm, self: Platform, x = 0, y = 0): object | null {
  const caret = caretAt(docId(self), x, y)
  return caret === null ? null : collapsedRange(R, caret.node, kindOf(caret.node) === ELEMENT_NODE ? 0 : caret.offset)
}

function eventOrigin(target: object | null, axis: 0 | 1): number | null {
  const node = target === null ? null : Platform.unwrap(target)
  if (node === null || !NodeImpl.isNode(node)) {
    return null
  }
  let id = NodeImpl.id(node as NodeImpl)
  if (kindOf(id) !== ELEMENT_NODE) {
    id = flatParent(id)
  }
  const outer = metrics(id) === null ? outerSvg(id) : 0
  const found = metrics(outer === 0 ? id : outer)
  if (found === null) {
    return null
  }
  const shift = scrollShift(outer === 0 ? id : outer)
  return axis === 0 ? found.x + found.border[3] - shift.x : found.y + found.border[0] - shift.y
}

function pageCoordinate(self: Platform, axis: 0 | 1): number {
  const state = eventState(self)
  const client = Number(state.init[axis === 0 ? 'clientX' : 'clientY'] ?? 0)
  const view = viewport(state.realm.document)
  return client + (axis === 0 ? view.scrollX : view.scrollY)
}

function offsetCoordinate(self: Platform, axis: 0 | 1): number {
  const state = eventState(self)
  const origin = state.phase === 0 ? null : eventOrigin(state.target, axis)
  return origin === null
    ? pageCoordinate(self, axis)
    : Number(state.init[axis === 0 ? 'clientX' : 'clientY'] ?? 0) - origin
}

const MouseEvent = {
  get_pageX: (_: Realm, self: Platform) => pageCoordinate(self, 0),
  get_pageY: (_: Realm, self: Platform) => pageCoordinate(self, 1),
  get_offsetX: (_: Realm, self: Platform) => offsetCoordinate(self, 0),
  get_offsetY: (_: Realm, self: Platform) => offsetCoordinate(self, 1),
}

export const geometryImplementations: Record<string, Record<string, unknown>> = {
  MouseEvent,
  DOMRectReadOnly: rectReadOnly(IFACE.DOMRectReadOnly),
  DOMRect,
  DOMRectList,
  DOMQuad,
  Element: { ...Element, ...GeometryUtils },
  Text: GeometryUtils,
  HTMLElement,
  Document: { ...Document, ...GeometryUtils },
  ShadowRoot: DocumentOrShadowRoot,
  Range,
  CaretPosition,
  OpaqueRange: Range,
  Highlight,
  HighlightRegistry,
}
