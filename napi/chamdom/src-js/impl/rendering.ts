import { IFACE } from '../generated/ids.ts'
import { domException } from '../errors.ts'
import { DOCUMENT_NODE, ELEMENT_NODE, binding } from '../native.ts'
import { EventTargetStateImpl, StateImpl } from '../objects.ts'
import { type Platform, create } from '../platform.ts'
import { documentState } from './document.ts'
import type { Realm } from '../realm.ts'
import { nodeId, ownerDocumentOf, realmOfNode, wrap } from '../wrap.ts'
import { fire, reportException } from './events.ts'
import { blur, focus, focusedElement } from './focus.ts'
import { metrics, rect } from './geometry.ts'
import { hooks } from './hooks.ts'
import { hasDeferredImages, loadVisibleImages } from './image.ts'
import { isBeingRendered } from './html.ts'
import { syncStates } from './states.ts'
import { isShadowRootId, kindOf, parentOf } from './tree.ts'
import { queueTask, reportMediaChanges } from './window.ts'

interface ResizeObservation {
  target: number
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
  resize: Set<ResizeObserverImpl>
  intersection: Set<IntersectionObserverImpl>
  notifying: boolean
  scrolled: object[]
  scrollEnded: object[]
}

class ResizeObserverImpl extends StateImpl<ResizeState> {}
class IntersectionObserverImpl extends StateImpl<IntersectionState> {}
class EntryImpl extends StateImpl<Record<string, unknown>> {}

const renderings = new WeakMap<Realm, Rendering>()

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
      updateRendering(R)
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

export function cancelFrame(R: Realm, id: number): void {
  renderingOf(R).frames.delete(id)
}

export function renderingWanted(R: Realm): boolean {
  const rendering = renderings.get(R)
  return (
    focusedElement(R.document) !== 0 ||
    hasDeferredImages(R) ||
    (rendering !== undefined && (rendering.resize.size > 0 || rendering.intersection.size > 0))
  )
}

export const now = (R: Realm): number =>
  Math.floor((performance.now() + performance.timeOrigin - R.timeOrigin) * 10) / 10

const closed = (R: Realm): boolean => R.window !== undefined && EventTargetStateImpl.state(R.window).closed === true

function updateRendering(R: Realm): void {
  if (closed(R)) {
    return
  }
  if (hooks.renderBlocked(R.document)) {
    scheduleRendering(R)
    return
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
  if (closed(R)) {
    return
  }
  const frames = [...rendering.frames.values()]
  rendering.frames.clear()
  const time = now(R)
  for (const callback of frames) {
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
  syncStates(document)
  const focused = focusedElement(document)
  if (focused !== 0 && ownerDocumentOf(focused) === document && !isBeingRendered(focused)) {
    blur(R, focused)
  }
  flushAutofocusCandidates(R)
  if (rendering.resize.size > 0) {
    broadcastResize(R, rendering)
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
  loadVisibleImages(R)
}

export function stopAutofocus(id: number): void {
  let top = realmOfNode(id)
  while (top.frame !== undefined) {
    top = top.frame.parent
  }
  documentState(top.document).autofocusProcessed = true
}

function flushAutofocusCandidates(R: Realm): void {
  const state = documentState(R.document)
  if (R.frame !== undefined || state.autofocusProcessed === true) {
    return
  }
  const candidates = binding.querySelectorAll(R.document, '[autofocus]') ?? []
  for (const candidate of candidates) {
    if (focusedElement(R.document) !== 0) {
      break
    }
    focus(R, candidate, undefined)
  }
  state.autofocusProcessed = candidates.length > 0 && focusedElement(R.document) !== 0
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
}

function boxes(id: number): Boxes {
  const found = metrics(id)
  if (found === null || found.inline) {
    return { content: [0, 0], border: [0, 0], offset: [0, 0] }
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
  }
}

function observedSize(observation: ResizeObservation): [number, number] {
  const measured = boxes(observation.target)
  return observation.box === 'border-box' ? measured.border : measured.content
}

const resizeState = (self: Platform): ResizeState => StateImpl.state(self as ResizeObserverImpl)

function gather(rendering: Rendering, shallowest: number): void {
  for (const observer of rendering.resize) {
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
    const observers = [...rendering.resize].filter((observer) => resizeState(observer).active.length > 0)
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
        const current = observation.box === 'border-box' ? measured.border : measured.content
        observation.inline = current[0]
        observation.block = current[1]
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
            borderBoxSize: Object.freeze([size(R, measured.border[0], measured.border[1])]),
            contentBoxSize: Object.freeze([size(R, measured.content[0], measured.content[1])]),
            devicePixelContentBoxSize: Object.freeze([size(R, measured.content[0], measured.content[1])]),
          },
        ])
      })
      state.active = []
      try {
        Reflect.apply(state.callback, observer, [entries, observer])
      } catch (error) {
        reportException(R, error)
      }
    }
    if (closed(R)) {
      return
    }
    shallowest = next
    gather(rendering, shallowest)
  }
  if ([...rendering.resize].some((observer) => resizeState(observer).skipped)) {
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
    state.observations = state.observations.filter((observation) => observation.target !== id)
    state.observations.push({ target: id, box: options.box ?? 'content-box', inline: 0, block: 0 })
    renderingOf(state.realm).resize.add(self as ResizeObserverImpl)
    scheduleRendering(R)
  },
  unobserve(_: Realm, self: Platform, target: object): void {
    const state = resizeState(self)
    const id = nodeId(target)
    state.observations = state.observations.filter((observation) => observation.target !== id)
    if (state.observations.length === 0) {
      renderingOf(state.realm).resize.delete(self as ResizeObserverImpl)
    }
  },
  disconnect(_: Realm, self: Platform): void {
    const state = resizeState(self)
    state.observations = []
    state.active = []
    renderingOf(state.realm).resize.delete(self as ResizeObserverImpl)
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

function rootBounds(state: IntersectionState): Rect | null {
  const root = state.root === null ? null : nodeId(state.root)
  let bounds: Rect
  if (root === null || kindOf(root) !== ELEMENT_NODE) {
    const document = root ?? state.realm.document
    const view = hooks.defaultView(document) as { innerWidth: number; innerHeight: number } | null
    if (view === null) {
      return null
    }
    bounds = { x: 0, y: 0, width: view.innerWidth, height: view.innerHeight }
  } else {
    const found = metrics(root)
    if (found === null) {
      return null
    }
    const view = hooks.defaultView(ownerDocumentOf(root)) as { scrollX: number; scrollY: number } | null
    bounds = {
      x: found.x + found.border[3] - (view?.scrollX ?? 0),
      y: found.y + found.border[0] - (view?.scrollY ?? 0),
      width: found.width - found.border[1] - found.border[3],
      height: found.height - found.border[0] - found.border[2],
    }
  }
  const [top, right, bottom, left] = state.margin.map((part, index) =>
    resolveMargin(part, index % 2 === 0 ? bounds.height : bounds.width),
  )
  return {
    x: bounds.x - left,
    y: bounds.y - top,
    width: bounds.width + left + right,
    height: bounds.height + top + bottom,
  }
}

function clientRect(id: number): Rect | null {
  const found = metrics(id)
  if (found === null) {
    return null
  }
  const view = hooks.defaultView(ownerDocumentOf(id)) as { scrollX: number; scrollY: number } | null
  return {
    x: found.x - (view?.scrollX ?? 0),
    y: found.y - (view?.scrollY ?? 0),
    width: found.width,
    height: found.height,
  }
}

function containedBy(target: number, root: object | null): boolean {
  if (root === null) {
    return true
  }
  const id = nodeId(root)
  if (kindOf(id) !== ELEMENT_NODE) {
    return ownerDocumentOf(target) === id
  }
  for (let node = flatParent(target); node !== 0; node = flatParent(node)) {
    if (node === id) {
      return true
    }
  }
  return false
}

// HACK: layout runs in f32, so edges that meet exactly in a browser can be off by a fraction of a pixel.
// Comparing them in 1/64 px units, as browsers lay out, keeps a fully visible target at ratio 1.
const snap = (value: number): number => Math.round(value * 64) / 64

function updateIntersections(R: Realm, rendering: Rendering, time: number): void {
  let queued = false
  for (const observer of rendering.intersection) {
    const state = intersectionState(observer)
    const bounds = rootBounds(state)
    for (const [target, previous] of state.targets) {
      const targetRect = binding.isBeingRendered(target) ? clientRect(target) : null
      let intersection: Rect = { x: 0, y: 0, width: 0, height: 0 }
      let intersecting = false
      if (bounds !== null && targetRect !== null && containedBy(target, state.root)) {
        const left = Math.max(snap(targetRect.x), snap(bounds.x))
        const top = Math.max(snap(targetRect.y), snap(bounds.y))
        const right = Math.min(snap(targetRect.x + targetRect.width), snap(bounds.x + bounds.width))
        const bottom = Math.min(snap(targetRect.y + targetRect.height), snap(bounds.y + bounds.height))
        intersecting = right >= left && bottom >= top
        if (intersecting) {
          intersection = { x: left, y: top, width: right - left, height: bottom - top }
        }
      }
      const area =
        targetRect === null
          ? 0
          : (snap(targetRect.x + targetRect.width) - snap(targetRect.x)) *
            (snap(targetRect.y + targetRect.height) - snap(targetRect.y))
      const ratio = area > 0 ? (intersection.width * intersection.height) / area : intersecting ? 1 : 0
      let index = state.thresholds.findIndex((threshold) => threshold > ratio)
      if (index === -1) {
        index = state.thresholds.length
      }
      if (index === previous.index && intersecting === previous.intersecting) {
        continue
      }
      previous.index = index
      previous.intersecting = intersecting
      const box = targetRect ?? { x: 0, y: 0, width: 0, height: 0 }
      state.queue.push(
        create(R, IFACE.IntersectionObserverEntry, EntryImpl, [
          {
            time,
            rootBounds:
              bounds === null ? null : rect(R, bounds.x, bounds.y, bounds.width, bounds.height, IFACE.DOMRectReadOnly),
            boundingClientRect: rect(R, box.x, box.y, box.width, box.height, IFACE.DOMRectReadOnly),
            intersectionRect: rect(
              R,
              intersection.x,
              intersection.y,
              intersection.width,
              intersection.height,
              IFACE.DOMRectReadOnly,
            ),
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
        for (const observer of rendering.intersection) {
          const state = intersectionState(observer)
          if (state.queue.length === 0) {
            continue
          }
          const entries = state.queue
          state.queue = []
          try {
            Reflect.apply(state.callback, observer, [entries, observer])
          } catch (error) {
            reportException(R, error)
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
      state.targets.set(id, { index: -1, intersecting: false })
    }
    renderingOf(state.realm).intersection.add(self as IntersectionObserverImpl)
    scheduleRendering(R)
  },
  unobserve(_: Realm, self: Platform, target: object): void {
    const state = intersectionState(self)
    state.targets.delete(nodeId(target))
    if (state.targets.size === 0) {
      renderingOf(state.realm).intersection.delete(self as IntersectionObserverImpl)
    }
  },
  disconnect(_: Realm, self: Platform): void {
    const state = intersectionState(self)
    state.targets.clear()
    state.queue = []
    renderingOf(state.realm).intersection.delete(self as IntersectionObserverImpl)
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

export const renderingImplementations: Record<string, Record<string, unknown>> = {
  ResizeObserver,
  ResizeObserverEntry,
  ResizeObserverSize,
  IntersectionObserver,
  IntersectionObserverEntry,
}
