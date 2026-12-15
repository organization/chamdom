import { IFACE } from '../generated/ids.ts'
import { domException } from '../errors.ts'
import { DOCUMENT_NODE, ELEMENT_NODE, TEXT_NODE, binding, elementLocalName } from '../native.ts'
import { EventTargetStateImpl, StateImpl } from '../objects.ts'
import { Platform, create } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { documentRealms, nodeId, ownerDocumentOf, retain, wrap } from '../wrap.ts'
import { bodyOf, documentState } from './document.ts'
import { callbackRealm, fire, reportException } from './events.ts'
import { blur, flushAutofocusCandidates, focusedElement, hasAutofocusCandidates, isFocusable } from './focus.ts'
import { clampScrollers, metrics, rect, svgRect, viewportRect } from './geometry.ts'
import { isBeingRendered } from './html.ts'
import { svgContentSize } from './svg-layout.ts'
import { runFullscreenSteps } from './fullscreen.ts'
import { hooks } from './hooks.ts'
import { hasDeferredImages, loadVisibleImages } from './image.ts'
import { documentElementOf } from './node.ts'
import { syncStates } from './states.ts'
import { forEachDescendant, isShadowRootId, kindOf, parentOf } from './tree.ts'
import { queueTask, reportMediaChanges } from './window.ts'
import { reportContainerChanges } from './cssom.ts'
import { animationsWanted, dispatchAnimationEvents, updateAnimations } from './animations.ts'
import { updateSelectPickers } from './picker.ts'
import { hasDrawableCanvases, paintCanvases } from './drawable.ts'
import { commitPlaceholders } from './canvas.ts'
import { type ProgressState, progressTime } from './scroll-timelines.ts'
import { unitValue } from './typed-om.ts'

interface ResizeObservation {
  target: number
  keep: object | undefined
  box: string
  inline: number
  block: number
}

interface ResizeState {
  realm: Realm
  callback: Function
  observations: ResizeObservation[]
  active: ResizeObservation[]
  skipped: boolean
}

interface IntersectionTarget {
  keep: object | undefined
  index: number
  intersecting: boolean
}

interface IntersectionState {
  realm: Realm
  callback: Function
  root: object | null
  margin: string[]
  scrollMargin: string[]
  thresholds: readonly number[]
  targets: Map<number, IntersectionTarget>
  queue: object[]
}

interface Rendering {
  scheduled: boolean
  frames: Map<number, Function>
  nextFrame: number
  resize: Set<WeakRef<ResizeObserverImpl>>
  intersection: Set<WeakRef<IntersectionObserverImpl>>
  notifying: boolean
  scrolled: object[]
  scrollEnded: object[]
  time: number | undefined
}

class ResizeObserverImpl extends StateImpl<ResizeState> {}
class IntersectionObserverImpl extends StateImpl<IntersectionState> {}
class EntryImpl extends StateImpl<Record<string, unknown>> {}

const renderings = new WeakMap<Realm, Rendering>()

const refs = new WeakMap<object, WeakRef<object>>()
const holders = new WeakMap<object, Set<object>>()

function refOf<T extends object>(observer: T): WeakRef<T> {
  let ref = refs.get(observer)
  if (ref === undefined) {
    ref = new WeakRef(observer)
    refs.set(observer, ref)
  }
  return ref as WeakRef<T>
}

function alive<T extends object>(set: Set<WeakRef<T>>): T[] {
  const result: T[] = []
  for (const ref of set) {
    const observer = ref.deref()
    if (observer === undefined) {
      set.delete(ref)
    } else {
      result.push(observer)
    }
  }
  return result
}

function hold(observer: object, keep: object | undefined): void {
  if (keep === undefined) {
    return
  }
  let set = holders.get(keep)
  if (set === undefined) {
    set = new Set()
    holders.set(keep, set)
  }
  set.add(observer)
}

function letGo(observer: object, keep: object | undefined, remaining: Iterable<{ keep: object | undefined }>): void {
  if (keep !== undefined && ![...remaining].some((other) => other.keep === keep)) {
    holders.get(keep)?.delete(observer)
  }
}

const resized = new WeakSet<Realm>()

export function noteResize(R: Realm): void {
  resized.add(R)
  scheduleRendering(R)
}

function renderingOf(R: Realm): Rendering {
  let rendering = renderings.get(R)
  if (rendering === undefined) {
    rendering = {
      scheduled: false,
      frames: new Map(),
      nextFrame: 0,
      resize: new Set(),
      intersection: new Set(),
      notifying: false,
      scrolled: [],
      scrollEnded: [],
      time: undefined,
    }
    renderings.set(R, rendering)
  }
  return rendering
}

export function scheduleRendering(R: Realm): void {
  const rendering = renderingOf(R)
  if (rendering.scheduled) {
    return
  }
  rendering.scheduled = true
  queueTask(
    R,
    () => {
      rendering.scheduled = false
      guarded(R, () => updateRendering(R))
    },
    16,
  )
}

export function requestFrame(R: Realm, callback: Function): number {
  const rendering = renderingOf(R)
  const id = ++rendering.nextFrame
  rendering.frames.set(id, callback)
  scheduleRendering(R)
  return id
}

export function noteScroll(R: Realm, target: object, ended: boolean): void {
  const rendering = renderingOf(R)
  const pending = ended ? rendering.scrollEnded : rendering.scrolled
  if (!pending.includes(target)) {
    pending.push(target)
  }
  scheduleRendering(R)
}

export function forgetScrollEnd(R: Realm, target: object): void {
  const pending = renderingOf(R).scrollEnded
  const index = pending.indexOf(target)
  if (index !== -1) {
    pending.splice(index, 1)
  }
}

export function cancelFrame(R: Realm, id: number): void {
  renderingOf(R).frames.delete(id)
}

export function renderingWanted(R: Realm): boolean {
  const rendering = renderings.get(R)
  return (
    focusedElement(R.document) !== 0 ||
    hasAutofocusCandidates(R.document) ||
    hasDeferredImages(R) ||
    hasDrawableCanvases(R) ||
    (rendering !== undefined && (rendering.resize.size > 0 || rendering.intersection.size > 0)) ||
    animationsWanted(R)
  )
}

function setTime(R: Realm, rendering: Rendering, time: number): void {
  rendering.time = time
  binding.setTimelineTime(R.document, time)
}

export function renderingTime(R: Realm): number {
  const rendering = renderingOf(R)
  if (rendering.time === undefined) {
    setTime(R, rendering, now(R))
  }
  return rendering.time!
}

export const now = (R: Realm): number =>
  Math.floor((performance.now() + performance.timeOrigin - R.timeOrigin) * 10) / 10

const closed = (R: Realm): boolean => R.window !== undefined && EventTargetStateImpl.state(R.window).closed === true

function guarded(R: Realm, run: () => void): void {
  try {
    run()
  } catch (error) {
    reportException(R, error)
  }
}

function updateRendering(R: Realm): void {
  if (closed(R)) {
    return
  }
  if (hooks.renderBlocked(R.document)) {
    scheduleRendering(R)
    return
  }
  if (R.frame === undefined) {
    flushAutofocusCandidates(R.document)
  }
  const rendering = renderingOf(R)
  if (resized.delete(R)) {
    fire(R, R.global, 'resize', {}, undefined, true)
  }
  for (const [type, pending] of [
    ['scroll', rendering.scrolled],
    ['scrollend', rendering.scrollEnded],
  ] as const) {
    for (const target of pending.splice(0)) {
      fire(R, target, type, { bubbles: kindOf(nodeId(target)) === DOCUMENT_NODE })
    }
  }
  reportMediaChanges(R)
  const time = now(R)
  setTime(R, rendering, time)
  if (updateAnimations(R)) {
    afterMicrotasks(() =>
      guarded(R, () => dispatchAnimationEvents(R, () => guarded(R, () => finishRendering(R, rendering, time)))),
    )
    return
  }
  finishRendering(R, rendering, time)
}

// HACK: Node cannot perform a microtask checkpoint in the middle of a task, so this waits a fixed number of
// microtask hops instead, which lets the promise chains started by the previous step settle first.
export function afterMicrotasks(run: () => void, hops = 64): void {
  queueMicrotask(hops <= 1 ? run : () => afterMicrotasks(run, hops - 1))
}

function finishRendering(R: Realm, rendering: Rendering, time: number): void {
  if (closed(R)) {
    return
  }
  runFullscreenSteps(R, R.document)
  reportContainerChanges(R)
  if (closed(R)) {
    return
  }
  for (const id of [...rendering.frames.keys()]) {
    const callback = rendering.frames.get(id)
    if (callback === undefined) {
      continue
    }
    rendering.frames.delete(id)
    try {
      Reflect.apply(callback, undefined, [time])
    } catch (error) {
      reportException(R, error)
    }
  }
  if (closed(R)) {
    return
  }
  const document = R.document
  updateSelectPickers(R)
  syncStates(document)
  resnapViewport(document)
  clampScrollers(R, document)
  binding.recordPositionOptions(document)
  documentRealms.forEach((realm, id) => {
    for (
      let parent = realm?.frame?.parent;
      realm?.document === id && parent !== undefined;
      parent = parent.frame?.parent
    ) {
      if (parent === R) {
        binding.recordPositionOptions(id)
        break
      }
    }
  })
  if (rendering.resize.size > 0) {
    broadcastResize(R, rendering)
  }
  if (closed(R)) {
    return
  }
  syncStates(document)
  const focused = focusedElement(document)
  if (focused !== 0 && ownerDocumentOf(focused) === document && !isFocusable(focused)) {
    blur(R, focused)
  }
  if (closed(R)) {
    return
  }
  if (rendering.intersection.size > 0) {
    updateIntersections(R, rendering, time)
  }
  if (closed(R)) {
    return
  }
  commitPlaceholders(R)
  paintCanvases(R)
  if (closed(R)) {
    return
  }
  loadVisibleImages(R)
  markPaintTiming(R, time)
}

const CONTENTFUL = new Set(['img', 'svg', 'canvas', 'video', 'input', 'textarea', 'select'])

function contentful(document: number): boolean {
  const body = bodyOf(document)
  let found = false
  forEachDescendant(body === 0 ? document : body, (id) => {
    const kind = kindOf(id)
    const element = kind === TEXT_NODE ? parentOf(id) : kind === ELEMENT_NODE ? id : 0
    if (
      element !== 0 &&
      kindOf(element) === ELEMENT_NODE &&
      (kind === ELEMENT_NODE ? CONTENTFUL.has(elementLocalName(id)) : binding.data(id).trim() !== '') &&
      isBeingRendered(element)
    ) {
      found = true
    }
    return found
  })
  return found
}

function markPaintTiming(R: Realm, time: number): void {
  const state = documentState(R.document)
  if (R.visual && state.firstPaint === undefined && contentful(R.document)) {
    state.firstPaint = time
  }
}

export function paintTimes(R: Realm): number | undefined {
  const time = documentState(R.document).firstPaint
  if (time === undefined && R.visual && !hooks.renderBlocked(R.document)) {
    scheduleRendering(R)
  }
  return time
}

function resnapViewport(document: number): void {
  const root = documentElementOf(document)
  if (root === 0 || (binding.computedValue(root, 'scroll-snap-type') ?? 'none') === 'none') {
    return
  }
  const view = hooks.defaultView(document) as {
    scrollX: number
    scrollY: number
    scroll(options: { left: number; top: number; behavior: string }): unknown
  } | null
  if (view === null) {
    return
  }
  const [left, top] = binding.layoutSnapDestination(root, view.scrollX, view.scrollY)
  if (left !== view.scrollX || top !== view.scrollY) {
    view.scroll({ left, top, behavior: 'instant' })
  }
}

const flatParent = (id: number): number => {
  const parent = parentOf(id)
  return parent !== 0 && isShadowRootId(parent) ? hooks.shadowHost(parent) : parent
}

function depth(id: number): number {
  let result = 0
  for (let node = flatParent(id); node !== 0; node = flatParent(node)) {
    result++
  }
  return result
}

interface Boxes {
  content: [number, number]
  border: [number, number]
  offset: [number, number]
  vertical: boolean
}

function boxes(id: number): Boxes {
  const found = metrics(id)
  const svg = found === null ? svgContentSize(id) : null
  if (svg !== null) {
    return { content: svg, border: svg, offset: [0, 0], vertical: false }
  }
  if (found === null || found.inline) {
    return { content: [0, 0], border: [0, 0], offset: [0, 0], vertical: false }
  }
  const [top, right, bottom, left] = found.border
  const [paddingTop, paddingRight, paddingBottom, paddingLeft] = found.padding
  return {
    content: [
      Math.max(0, found.width - left - right - paddingLeft - paddingRight),
      Math.max(0, found.height - top - bottom - paddingTop - paddingBottom),
    ],
    border: [found.width, found.height],
    offset: [paddingLeft, paddingTop],
    vertical: !(binding.computedValue(id, 'writing-mode') ?? 'horizontal-tb').startsWith('horizontal'),
  }
}

const logical = (size: [number, number], vertical: boolean): [number, number] => (vertical ? [size[1], size[0]] : size)

function observedSize(observation: ResizeObservation, measured = boxes(observation.target)): [number, number] {
  return logical(observation.box === 'border-box' ? measured.border : measured.content, measured.vertical)
}

const resizeState = (self: Platform): ResizeState => StateImpl.state(self as ResizeObserverImpl)

function gather(rendering: Rendering, shallowest: number): void {
  for (const observer of alive(rendering.resize)) {
    const state = resizeState(observer)
    state.active = []
    state.skipped = false
    for (const observation of state.observations) {
      const [inline, block] = observedSize(observation)
      if (inline === observation.inline && block === observation.block) {
        continue
      }
      if (depth(observation.target) > shallowest) {
        state.active.push(observation)
      } else {
        state.skipped = true
      }
    }
  }
}

const size = (R: Realm, inlineSize: number, blockSize: number): object =>
  create(R, IFACE.ResizeObserverSize, EntryImpl, [{ inlineSize, blockSize }])

function broadcastResize(R: Realm, rendering: Rendering): void {
  let shallowest = -1
  gather(rendering, shallowest)
  for (;;) {
    const observers = alive(rendering.resize).filter((observer) => resizeState(observer).active.length > 0)
    if (observers.length === 0) {
      break
    }
    let next = Number.POSITIVE_INFINITY
    for (const observer of observers) {
      if (closed(R)) {
        return
      }
      const state = resizeState(observer)
      const entries = state.active.map((observation) => {
        const measured = boxes(observation.target)
        ;[observation.inline, observation.block] = observedSize(observation, measured)
        const border = logical(measured.border, measured.vertical)
        const content = logical(measured.content, measured.vertical)
        next = Math.min(next, depth(observation.target))
        return create(R, IFACE.ResizeObserverEntry, EntryImpl, [
          {
            target: wrap(observation.target),
            contentRect: rect(
              R,
              measured.offset[0],
              measured.offset[1],
              measured.content[0],
              measured.content[1],
              IFACE.DOMRectReadOnly,
            ),
            borderBoxSize: Object.freeze([size(R, border[0], border[1])]),
            contentBoxSize: Object.freeze([size(R, content[0], content[1])]),
            devicePixelContentBoxSize: Object.freeze([size(R, content[0], content[1])]),
          },
        ])
      })
      state.active = []
      try {
        Reflect.apply(state.callback, observer, [entries, observer])
      } catch (error) {
        reportException(callbackRealm(state.callback) ?? R, error)
      }
    }
    if (closed(R)) {
      return
    }
    shallowest = next
    gather(rendering, shallowest)
  }
  if (alive(rendering.resize).some((observer) => resizeState(observer).skipped)) {
    reportException(R, new R.intrinsics.Error('ResizeObserver loop completed with undelivered notifications.'))
  }
}

const ResizeObserver = {
  construct(R: Realm, newTarget: Function, callback: Function): object {
    return create(
      R,
      IFACE.ResizeObserver,
      ResizeObserverImpl,
      [{ realm: R, callback, observations: [], active: [], skipped: false }],
      newTarget,
    )
  },
  observe(R: Realm, self: Platform, target: object, options: { box?: string } = {}): void {
    const state = resizeState(self)
    const id = nodeId(target)
    const box = options.box ?? 'content-box'
    if (state.observations.some((observation) => observation.target === id && observation.box === box)) {
      return
    }
    state.observations = state.observations.filter((observation) => observation.target !== id)
    const keep = retain(id)
    state.observations.push({ target: id, keep, box, inline: -1, block: -1 })
    hold(self, keep)
    renderingOf(state.realm).resize.add(refOf(self as ResizeObserverImpl))
    scheduleRendering(R)
  },
  unobserve(_: Realm, self: Platform, target: object): void {
    const state = resizeState(self)
    const id = nodeId(target)
    const removed = state.observations.find((observation) => observation.target === id)
    state.observations = state.observations.filter((observation) => observation.target !== id)
    letGo(self, removed?.keep, state.observations)
    if (state.observations.length === 0) {
      renderingOf(state.realm).resize.delete(refOf(self as ResizeObserverImpl))
    }
  },
  disconnect(_: Realm, self: Platform): void {
    const state = resizeState(self)
    for (const observation of state.observations) {
      letGo(self, observation.keep, [])
    }
    state.observations = []
    state.active = []
    renderingOf(state.realm).resize.delete(refOf(self as ResizeObserverImpl))
  },
}

const entryState = (self: Platform): Record<string, unknown> => StateImpl.state(self as EntryImpl)

const getter = (name: string) => (_: Realm, self: Platform) => entryState(self)[name]

const ResizeObserverEntry = {
  get_target: getter('target'),
  get_contentRect: getter('contentRect'),
  get_borderBoxSize: getter('borderBoxSize'),
  get_contentBoxSize: getter('contentBoxSize'),
  get_devicePixelContentBoxSize: getter('devicePixelContentBoxSize'),
}

const ResizeObserverSize = {
  get_inlineSize: getter('inlineSize'),
  get_blockSize: getter('blockSize'),
}

const intersectionState = (self: Platform): IntersectionState => StateImpl.state(self as IntersectionObserverImpl)

const PIXELS_PER_UNIT: Record<string, number> = {
  px: 1,
  cm: 96 / 2.54,
  mm: 96 / 25.4,
  q: 96 / 101.6,
  in: 96,
  pt: 96 / 72,
  pc: 16,
}

function parseMargin(R: Realm, value: string): string[] {
  const parts = value.trim() === '' ? ['0px'] : value.trim().split(/\s+/)
  const normalized = parts.map((part) => {
    const match = /^(-?(?:\d+\.?\d*|\.\d+))([a-z]+|%)?$/i.exec(part)
    const unit = match?.[2]?.toLowerCase()
    if (match === null || (unit === undefined && Number(match[1]) !== 0)) {
      return null
    }
    if (unit === '%') {
      return part
    }
    const scale = PIXELS_PER_UNIT[unit ?? 'px']
    return scale === undefined ? null : `${Math.trunc(Number(match[1]) * scale)}px`
  })
  if (parts.length > 4 || normalized.some((part) => part === null)) {
    throw domException(R, 'SyntaxError', 'rootMargin must be specified in pixels or percent.')
  }
  const [top, right = top, bottom = top, left = right] = normalized as string[]
  return [top, right, bottom, left]
}

const resolveMargin = (part: string, basis: number): number =>
  part.endsWith('%') ? (Number.parseFloat(part) / 100) * basis : Number.parseFloat(part)

interface Rect {
  x: number
  y: number
  width: number
  height: number
}

interface Box {
  left: number
  top: number
  right: number
  bottom: number
}

const EMPTY: Box = { left: 0, top: 0, right: 0, bottom: 0 }

const domRect = (R: Realm, box: Box): object =>
  rect(R, box.left, box.top, box.right - box.left, box.bottom - box.top, IFACE.DOMRectReadOnly)

function clientBox(id: number, padding: boolean): Box | null {
  const found = metrics(id)
  if (found === null) {
    const svg = svgRect(id)
    return svg === null ? null : { left: svg.x, top: svg.y, right: svg.x + svg.width, bottom: svg.y + svg.height }
  }
  const [top, right, bottom, left] = padding ? found.border : [0, 0, 0, 0]
  const box = viewportRect(id, found.x + left, found.y + top, found.width - left - right, found.height - top - bottom)
  return { left: box.x, top: box.y, right: box.x + box.width, bottom: box.y + box.height }
}

const overflow = (id: number, axis: string): string => binding.computedValue(id, `overflow-${axis}`) ?? 'visible'

function contentClip(id: number): { x: boolean; y: boolean; scroll: boolean } {
  const document = ownerDocumentOf(id)
  const root = documentElementOf(document)
  const propagated =
    id === root || (id === bodyOf(document) && overflow(root, 'x') === 'visible' && overflow(root, 'y') === 'visible')
  const x = propagated ? 'visible' : overflow(id, 'x')
  const y = propagated ? 'visible' : overflow(id, 'y')
  return {
    x: x !== 'visible',
    y: y !== 'visible',
    scroll: (x !== 'visible' && x !== 'clip') || (y !== 'visible' && y !== 'clip'),
  }
}

function expand(box: Box, margin: string[]): Box {
  const [top, right, bottom, left] = margin.map((part, index) =>
    resolveMargin(part, index % 2 === 0 ? box.bottom - box.top : box.right - box.left),
  )
  return { left: box.left - left, top: box.top - top, right: box.right + right, bottom: box.bottom + bottom }
}

function rootBounds(state: IntersectionState): Box | null {
  const root = state.root === null ? null : nodeId(state.root)
  if (root === null || kindOf(root) !== ELEMENT_NODE) {
    const view = hooks.defaultView(root ?? topRealm(state.realm).document) as {
      innerWidth: number
      innerHeight: number
    } | null
    return view === null
      ? null
      : expand({ left: 0, top: 0, right: view.innerWidth, bottom: view.innerHeight }, state.margin)
  }
  const clip = contentClip(root)
  const bounds = clientBox(root, clip.x || clip.y)
  return bounds === null ? null : expand(bounds, state.margin)
}

// HACK: layout runs in f32, so edges that meet exactly in a browser can be off by a fraction of a pixel.
// Comparing them in 1/64 px units, as browsers lay out, keeps a fully visible target at ratio 1.
const snap = (value: number): number => Math.round(value * 64) / 64

function intersect(box: Box, clip: Box, x = true, y = true): Box | null {
  const result = {
    left: x ? Math.max(snap(box.left), snap(clip.left)) : box.left,
    top: y ? Math.max(snap(box.top), snap(clip.top)) : box.top,
    right: x ? Math.min(snap(box.right), snap(clip.right)) : box.right,
    bottom: y ? Math.min(snap(box.bottom), snap(clip.bottom)) : box.bottom,
  }
  return result.right >= result.left && result.bottom >= result.top ? result : null
}

const shift = (box: Box, x: number, y: number): Box => ({
  left: box.left + x,
  top: box.top + y,
  right: box.right + x,
  bottom: box.bottom + y,
})

const topRealm = (R: Realm): Realm => (R.frame === undefined ? R : topRealm(R.frame.parent))

function containingBlockChain(target: number, root: number): number[] | null {
  const chain: number[] = []
  for (
    let container = binding.containingBlock(target);
    container !== root;
    container = binding.containingBlock(container)
  ) {
    if (container === 0) {
      return root === 0 ? chain : null
    }
    chain.push(container)
  }
  return chain
}

function computeIntersection(
  state: IntersectionState,
  target: number,
  box: Box,
  chain: number[],
  bounds: Box,
): Box | null {
  let clipped: Box | null = box
  let x = 0
  let y = 0
  for (let node = target; ;) {
    for (const container of chain) {
      const clip = contentClip(container)
      const area = clip.x || clip.y ? clientBox(container, true) : null
      if (area !== null) {
        clipped = intersect(clipped, clip.scroll ? expand(area, state.scrollMargin) : area, clip.x, clip.y)
        if (clipped === null) {
          return null
        }
      }
    }
    const document = ownerDocumentOf(node)
    const frame = state.root === null ? documentRealms[document]?.frame : undefined
    const view = hooks.defaultView(document) as { innerWidth: number; innerHeight: number } | null
    const found = frame === undefined ? null : metrics(frame.element)
    if (frame === undefined || view === null || found === null) {
      break
    }
    clipped = intersect(clipped, { left: 0, top: 0, right: view.innerWidth, bottom: view.innerHeight })
    if (clipped === null) {
      return null
    }
    const left = found.x + found.border[3] + found.padding[3]
    const top = found.y + found.border[0] + found.padding[0]
    const origin = viewportRect(frame.element, left, top, 0, 0)
    const mapped = viewportRect(
      frame.element,
      left + clipped.left,
      top + clipped.top,
      clipped.right - clipped.left,
      clipped.bottom - clipped.top,
    )
    if (
      (mapped.width < 1e-3 && clipped.right > clipped.left) ||
      (mapped.height < 1e-3 && clipped.bottom > clipped.top)
    ) {
      return null
    }
    clipped = { left: mapped.x, top: mapped.y, right: mapped.x + mapped.width, bottom: mapped.y + mapped.height }
    x += origin.x
    y += origin.y
    node = frame.element
    chain = containingBlockChain(node, 0) ?? []
  }
  const result = intersect(clipped, bounds)
  return result === null ? null : shift(result, -x, -y)
}

function updateIntersections(R: Realm, rendering: Rendering, time: number): void {
  let queued = false
  for (const observer of alive(rendering.intersection)) {
    const state = intersectionState(observer)
    const bounds = rootBounds(state)
    const root = state.root === null ? 0 : nodeId(state.root)
    const rootElement = root !== 0 && kindOf(root) === ELEMENT_NODE ? root : 0
    const rootDocument = root === 0 ? 0 : ownerDocumentOf(root)
    for (const [target, previous] of state.targets) {
      const rendered = binding.isBeingRendered(target) && (root === 0 || ownerDocumentOf(target) === rootDocument)
      const chain = rendered ? containingBlockChain(target, rootElement) : null
      const targetBox = chain === null || bounds === null ? null : clientBox(target, false)
      const intersection = targetBox === null ? null : computeIntersection(state, target, targetBox, chain!, bounds!)
      let intersecting = intersection !== null
      let ratio = 0
      let index = 0
      if (targetBox !== null && intersecting) {
        const area = (snap(targetBox.right) - snap(targetBox.left)) * (snap(targetBox.bottom) - snap(targetBox.top))
        const covered =
          intersection === null
            ? 0
            : (intersection.right - intersection.left) * (intersection.bottom - intersection.top)
        ratio = area > 0 ? covered / area : intersecting ? 1 : 0
        index = state.thresholds.findIndex((threshold) => threshold > ratio)
        if (index === -1) {
          index = state.thresholds.length
        }
        intersecting = index > 0
      }
      if (index === previous.index && intersecting === previous.intersecting) {
        continue
      }
      previous.index = index
      previous.intersecting = intersecting
      state.queue.push(
        create(R, IFACE.IntersectionObserverEntry, EntryImpl, [
          {
            time,
            rootBounds: bounds === null ? null : domRect(R, rendered ? bounds : EMPTY),
            boundingClientRect: domRect(R, targetBox ?? EMPTY),
            intersectionRect: domRect(R, intersection ?? EMPTY),
            isIntersecting: intersecting,
            isVisible: false,
            intersectionRatio: ratio,
            target: wrap(target),
          },
        ]),
      )
      queued = true
    }
  }
  if (queued && !rendering.notifying) {
    rendering.notifying = true
    queueTask(
      R,
      () => {
        rendering.notifying = false
        for (const observer of alive(rendering.intersection)) {
          const state = intersectionState(observer)
          if (state.queue.length === 0) {
            continue
          }
          const entries = state.queue
          state.queue = []
          try {
            Reflect.apply(state.callback, observer, [entries, observer])
          } catch (error) {
            reportException(callbackRealm(state.callback) ?? R, error)
          }
        }
      },
      0,
    )
  }
}

interface IntersectionInit {
  root?: object | null
  rootMargin?: string
  scrollMargin?: string
  threshold?: number | number[]
}

const IntersectionObserver = {
  construct(R: Realm, newTarget: Function, callback: Function, options: IntersectionInit = {}): object {
    const margin = parseMargin(R, options.rootMargin ?? '0px')
    const scrollMargin = parseMargin(R, options.scrollMargin ?? '0px')
    const raw = options.threshold ?? 0
    const thresholds = (Array.isArray(raw) ? [...raw] : [raw]).map(Number)
    if (thresholds.some((threshold) => !(threshold >= 0 && threshold <= 1))) {
      throw new R.intrinsics.RangeError('Threshold values must be numbers between 0 and 1.')
    }
    thresholds.sort((a, b) => a - b)
    if (thresholds.length === 0) {
      thresholds.push(0)
    }
    return create(
      R,
      IFACE.IntersectionObserver,
      IntersectionObserverImpl,
      [
        {
          realm: R,
          callback,
          root: options.root ?? null,
          margin,
          scrollMargin,
          thresholds: Object.freeze(thresholds),
          targets: new Map(),
          queue: [],
        },
      ],
      newTarget,
    )
  },
  get_root: (_: Realm, self: Platform) => intersectionState(self).root,
  get_rootMargin: (_: Realm, self: Platform) => intersectionState(self).margin.join(' '),
  get_scrollMargin: (_: Realm, self: Platform) => intersectionState(self).scrollMargin.join(' '),
  get_thresholds: (_: Realm, self: Platform) => intersectionState(self).thresholds,
  get_delay: () => 0,
  get_trackVisibility: () => false,
  observe(R: Realm, self: Platform, target: object): void {
    const state = intersectionState(self)
    const id = nodeId(target)
    if (!state.targets.has(id)) {
      const keep = retain(id)
      state.targets.set(id, { keep, index: -1, intersecting: false })
      hold(self, keep)
    }
    renderingOf(state.realm).intersection.add(refOf(self as IntersectionObserverImpl))
    scheduleRendering(R)
  },
  unobserve(_: Realm, self: Platform, target: object): void {
    const state = intersectionState(self)
    const id = nodeId(target)
    const removed = state.targets.get(id)
    state.targets.delete(id)
    letGo(self, removed?.keep, state.targets.values())
    if (state.targets.size === 0) {
      renderingOf(state.realm).intersection.delete(refOf(self as IntersectionObserverImpl))
    }
  },
  disconnect(_: Realm, self: Platform): void {
    const state = intersectionState(self)
    for (const observed of state.targets.values()) {
      letGo(self, observed.keep, [])
    }
    state.targets.clear()
    state.queue = []
    renderingOf(state.realm).intersection.delete(refOf(self as IntersectionObserverImpl))
  },
  takeRecords(_: Realm, self: Platform): object[] {
    const state = intersectionState(self)
    const entries = state.queue
    state.queue = []
    return entries
  },
}

interface EntryInit {
  time: number
  rootBounds: Rect | null
  boundingClientRect: Rect
  intersectionRect: Rect
  isIntersecting: boolean
  isVisible: boolean
  intersectionRatio: number
  target: object
}

const fromInit = (R: Realm, value: Partial<Rect>): object =>
  rect(R, value.x ?? 0, value.y ?? 0, value.width ?? 0, value.height ?? 0, IFACE.DOMRectReadOnly)

const IntersectionObserverEntry = {
  construct(R: Realm, newTarget: Function, init: EntryInit): object {
    return create(
      R,
      IFACE.IntersectionObserverEntry,
      EntryImpl,
      [
        {
          ...init,
          rootBounds: init.rootBounds === null ? null : fromInit(R, init.rootBounds),
          boundingClientRect: fromInit(R, init.boundingClientRect),
          intersectionRect: fromInit(R, init.intersectionRect),
        },
      ],
      newTarget,
    )
  },
  get_time: getter('time'),
  get_rootBounds: getter('rootBounds'),
  get_boundingClientRect: getter('boundingClientRect'),
  get_intersectionRect: getter('intersectionRect'),
  get_isIntersecting: getter('isIntersecting'),
  get_isVisible: getter('isVisible'),
  get_intersectionRatio: getter('intersectionRatio'),
  get_target: getter('target'),
}

export interface TimelineState {
  document: number
  origin: number
  key: number
  progress: ProgressState | null
}

export class TimelineImpl extends StateImpl<TimelineState> {}

const documentTimelines = new WeakMap<object, object>()

export const timelineState = (timeline: object): TimelineState =>
  StateImpl.state(Platform.unwrap(timeline) as TimelineImpl)

const AnimationTimeline = {
  get_currentTime(R: Realm, self: Platform): unknown {
    const state = StateImpl.state(self as TimelineImpl)
    if (state.progress !== null) {
      const time = progressTime(state)
      return time === null ? null : unitValue(R, time, 'percent')
    }
    const realm = documentRealms[state.document]
    if (realm === undefined || realm.document !== state.document || closed(realm)) {
      return null
    }
    return renderingTime(realm) - state.origin
  },
  get_duration: (R: Realm, self: Platform) =>
    StateImpl.state(self as TimelineImpl).progress === null ? null : unitValue(R, 100, 'percent'),
}

const DocumentTimeline = {
  construct: (R: Realm, newTarget: Function, options: { originTime: number }) =>
    create(
      R,
      IFACE.DocumentTimeline,
      TimelineImpl,
      [{ document: R.document, origin: options.originTime, key: R.document, progress: null }],
      newTarget,
    ),
}

export function documentTimeline(R: Realm, document: number): object {
  const self = wrap(document)!
  let timeline = documentTimelines.get(self)
  if (timeline === undefined) {
    timeline = create(R, IFACE.DocumentTimeline, TimelineImpl, [{ document, origin: 0, key: document, progress: null }])
    documentTimelines.set(self, timeline)
  }
  return timeline
}

const TimelineDocument = {
  get_timeline: (R: Realm, self: Platform): object => documentTimeline(R, nodeId(self)),
}

export const renderingImplementations: Record<string, Record<string, unknown>> = {
  AnimationTimeline,
  DocumentTimeline,
  Document: TimelineDocument,
  ResizeObserver,
  ResizeObserverEntry,
  ResizeObserverSize,
  IntersectionObserver,
  IntersectionObserverEntry,
}
