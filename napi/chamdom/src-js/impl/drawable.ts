import { IFACE } from '../generated/ids.ts'
import { domException } from '../errors.ts'
import { ELEMENT_NODE, NS_HTML, binding, elementLocalName, isConnected, namespaceOf } from '../native.ts'
import { EventTargetStateImpl, NodeImpl, StateImpl } from '../objects.ts'
import { Platform, create } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { documentRealms, nodeId, ownerDocumentOf, wrap } from '../wrap.ts'
import { type FetchedResource, resourceBody } from '../redirects.ts'
import { canvasGeneration, canvasHeight, canvasWidth, contextState, offscreenState } from './canvas.ts'
import { baseURL, originOf } from './document.ts'
import { getAttributeValue } from './element.ts'
import { createEvent, eventState, fire } from './events.ts'
import { decodeDataUrl } from './fetch.ts'
import { metrics } from './geometry.ts'
import { type MatrixInit, type MatrixState, createMatrix, fixup, initValues, multiply } from './matrix.ts'
import { idOfSelf } from './node.ts'
import { flatParent } from './popover.ts'
import { enumeratedAttribute } from './reflect.ts'
import { scheduleRendering } from './rendering.ts'
import { hooks } from './hooks.ts'
import { onDocumentsReleased } from './release.ts'
import { forEachDescendant, indexOf, isShadowRootId, kindOf, parentOf } from './tree.ts'

interface Snapshot {
  handle: number
  width: number
  height: number
  fingerprint: number
  canvases: number[]
}

interface CanvasPaintState {
  realm: Realm
  requested: boolean
  snapshots: Map<number, Snapshot>
  generations: Map<number, number>
}

interface ElementImageState {
  canvas: number
  element: number
  handle: number
  width: number
  height: number
}

class ElementImageImpl extends StateImpl<ElementImageState> {}

const paintStates = new Map<number, CanvasPaintState>()
const drawableCanvases = new Map<Realm, Set<number>>()
const transforms = new Map<number, MatrixState>()
const released = new FinalizationRegistry<number>((handle) => binding.snapshotRelease(handle))
const loadingImages = new Map<number, Set<string>>()

onDocumentsReleased((documents) => {
  for (const document of documents) {
    loadingImages.delete(document)
  }
})

const isCanvas = (id: number): boolean =>
  kindOf(id) === ELEMENT_NODE && namespaceOf(id) === NS_HTML && elementLocalName(id) === 'canvas'

const isDrawableCanvas = (id: number): boolean => getAttributeValue(id, 'content')?.toLowerCase() === 'drawable'

function paintStateOf(R: Realm, canvas: number): CanvasPaintState {
  let state = paintStates.get(canvas)
  if (state === undefined) {
    state = { realm: R, requested: false, snapshots: new Map(), generations: new Map() }
    paintStates.set(canvas, state)
  }
  return state
}

function nearestCanvas(element: number): number {
  for (let node = flatParent(element); node !== 0; node = flatParent(node)) {
    if (isCanvas(node)) {
      return node
    }
  }
  return 0
}

function assertDrawable(R: Realm, canvas: number, element: number): void {
  if (
    !isDrawableCanvas(canvas) ||
    !isConnected(element) ||
    getAttributeValue(element, 'drawable') === null ||
    nearestCanvas(element) !== canvas
  ) {
    throw domException(R, 'InvalidStateError', 'The element is not a drawable child of this canvas.')
  }
}

const elementImageState = (value: object): ElementImageState | null => {
  const impl = Platform.unwrap(value)
  return impl !== null && Platform.iface(impl) === IFACE.ElementImage ? StateImpl.state(impl as ElementImageImpl) : null
}

const nodeOf = (value: object): number => {
  const impl = Platform.unwrap(value)
  return impl !== null && NodeImpl.isNode(impl) ? NodeImpl.id(impl as NodeImpl) : 0
}

function latestSnapshot(R: Realm, canvas: number, element: number): Snapshot {
  assertDrawable(R, canvas, element)
  const snapshot = paintStates.get(canvas)?.snapshots.get(element)
  if (snapshot === undefined) {
    throw domException(R, 'InvalidStateError', 'The element has not been painted.')
  }
  return snapshot
}

function imageSource(R: Realm, canvas: number, value: object): ElementImageState {
  const image = elementImageState(value)
  if (image !== null) {
    if (image.handle === 0) {
      throw domException(R, 'InvalidStateError', 'The ElementImage has been closed.')
    }
    if (image.canvas !== canvas) {
      throw domException(R, 'InvalidStateError', 'The ElementImage belongs to a different canvas.')
    }
    return image
  }
  const element = nodeOf(value)
  if (canvas === 0) {
    throw domException(R, 'InvalidStateError', 'An OffscreenCanvas can only draw an ElementImage.')
  }
  const snapshot = latestSnapshot(R, canvas, element)
  return { canvas, element, handle: snapshot.handle, width: snapshot.width, height: snapshot.height }
}

function gridScale(R: Realm, canvas: number): [number, number] {
  if (canvas === 0) {
    return [1, 1]
  }
  const found = metrics(canvas)
  if (found === null) {
    throw domException(R, 'InvalidStateError', 'The canvas is not being rendered.')
  }
  const width = found.width - found.border[1] - found.border[3] - found.padding[1] - found.padding[3]
  const height = found.height - found.border[0] - found.border[2] - found.padding[0] - found.padding[2]
  return [width > 0 ? canvasWidth(canvas) / width : 1, height > 0 ? canvasHeight(canvas) / height : 1]
}

function defaultSize(R: Realm, canvas: number, value: object): object {
  if (canvas !== 0 && !isDrawableCanvas(canvas)) {
    throw domException(R, 'InvalidStateError', 'The canvas does not have drawable content.')
  }
  const image = imageSource(R, canvas, value)
  const [x, y] = gridScale(R, canvas)
  return { width: image.width * x, height: image.height * y }
}

interface Geometry {
  preserve: boolean
  transform?: MatrixState
  clip?: [number, number, number, number]
}

function convertGeometry(
  R: Realm,
  options: { preserveHitTestOrder?: boolean; canvasClip?: Record<string, number>; canvasTransform?: MatrixInit },
): Geometry {
  const clip = options.canvasClip
  return {
    preserve: options.preserveHitTestOrder === true,
    transform: options.canvasTransform === undefined ? undefined : initValues(fixup(R, options.canvasTransform)),
    clip: clip === undefined ? undefined : normalize(clip.x ?? 0, clip.y ?? 0, clip.width ?? 0, clip.height ?? 0),
  }
}

function applyGeometry(canvas: number, element: number, geometry: Geometry): void {
  if (geometry.transform !== undefined) {
    transforms.set(element, geometry.transform)
    binding.drawableSetTransform(element, new Float64Array(geometry.transform.m))
  } else if (!transforms.has(element)) {
    binding.drawableSetTransform(element, new Float64Array(initValues({}).m))
  }
  if (geometry.clip !== undefined) {
    binding.drawableSetClip(element, new Float64Array(geometry.clip))
  }
  binding.drawableRaise(canvas, element, geometry.preserve)
}

function setGeometry(
  R: Realm,
  canvas: number,
  element: number,
  options: { preserveHitTestOrder?: boolean; canvasClip?: Record<string, number>; canvasTransform?: MatrixInit },
): void {
  applyGeometry(canvas, element, convertGeometry(R, options))
}

function clearGeometry(canvas: number, element: number): void {
  transforms.delete(element)
  binding.drawableSetTransform(element, null)
  binding.drawableSetClip(element, null)
  binding.drawableRemove(canvas, element)
}

function geometryTarget(R: Realm, canvas: number, value: object): number {
  const image = elementImageState(value)
  const element = image !== null ? image.element : nodeOf(value)
  assertDrawable(R, canvas, element)
  return element
}

function captureElementImage(R: Realm, canvas: number, element: number): object {
  const snapshot = latestSnapshot(R, canvas, element)
  const handle = binding.snapshotClone(snapshot.handle)
  const state: ElementImageState = { canvas, element, handle, width: snapshot.width, height: snapshot.height }
  const object = create(R, IFACE.ElementImage, ElementImageImpl, [state])
  released.register(object, handle, state)
  return object
}

const HTMLCanvasElement = {
  ...enumeratedAttribute('content', 'content', ['fallback', 'drawable'], 'fallback', 'fallback'),
  requestPaint(R: Realm, self: Platform): void {
    paintStateOf(R, idOfSelf(self)).requested = true
    scheduleRendering(R)
  },
  captureElementImage(R: Realm, self: Platform, element: object): object {
    return captureElementImage(R, idOfSelf(self), nodeOf(element))
  },
  updateElementGeometry(R: Realm, self: Platform, element: object, options: Record<string, unknown> = {}): void {
    const canvas = idOfSelf(self)
    setGeometry(R, canvas, geometryTarget(R, canvas, element), options)
  },
  clearElementGeometry(R: Realm, self: Platform, element: object): void {
    const canvas = idOfSelf(self)
    clearGeometry(canvas, geometryTarget(R, canvas, element))
  },
  getElementTransform(R: Realm, self: Platform, element: object): object {
    const target = nodeOf(element)
    assertDrawable(R, idOfSelf(self), target)
    const state = transforms.get(target)
    return createMatrix(R, state === undefined ? initValues({}) : { m: [...state.m], is2D: state.is2D })
  },
  getElementImageDefaultSize(R: Realm, self: Platform, element: object): object {
    return defaultSize(R, idOfSelf(self), element)
  },
}

const placeholderOf = (self: Platform): number => offscreenState(self).placeholder ?? 0

interface GeometryUpdate {
  element: number
  apply: () => void
}

const pendingGeometry = new Map<number, GeometryUpdate[]>()

function queueGeometry(R: Realm, canvas: number, update: GeometryUpdate): void {
  let pending = pendingGeometry.get(canvas)
  if (pending !== undefined) {
    pending.push(update)
    return
  }
  pending = [update]
  pendingGeometry.set(canvas, pending)
  queueMicrotask(() => {
    pendingGeometry.delete(canvas)
    const elements: number[] = []
    for (const { element, apply } of pending) {
      if (isConnected(element) && nearestCanvas(element) === canvas) {
        apply()
        if (!elements.includes(element)) {
          elements.push(element)
        }
      }
    }
    const target = wrap(canvas)
    if (target !== null) {
      fire(
        R,
        target,
        'elementgeometryupdate',
        { elements: elements.map((id) => wrap(id)) },
        IFACE.ElementGeometryUpdateEvent,
      )
    }
  })
}

function offscreenTarget(R: Realm, self: Platform, element: object): [number, number] {
  const canvas = placeholderOf(self)
  if (canvas === 0) {
    throw domException(R, 'InvalidStateError', 'The OffscreenCanvas has no placeholder canvas.')
  }
  return [canvas, geometryTarget(R, canvas, element)]
}

const OffscreenCanvas = {
  updateElementGeometry(R: Realm, self: Platform, element: object, options: Record<string, unknown> = {}): void {
    const [canvas, target] = offscreenTarget(R, self, element)
    const geometry = convertGeometry(R, options)
    queueGeometry(R, canvas, { element: target, apply: () => applyGeometry(canvas, target, geometry) })
  },
  clearElementGeometry(R: Realm, self: Platform, element: object): void {
    const [canvas, target] = offscreenTarget(R, self, element)
    queueGeometry(R, canvas, { element: target, apply: () => clearGeometry(canvas, target) })
  },
  getElementImageDefaultSize(R: Realm, self: Platform, element: object): object {
    if (elementImageState(element) === null) {
      throw domException(R, 'InvalidStateError', 'An OffscreenCanvas can only size an ElementImage.')
    }
    return defaultSize(R, placeholderOf(self), element)
  },
}

function normalize(x: number, y: number, width: number, height: number): [number, number, number, number] {
  return [width < 0 ? x + width : x, height < 0 ? y + height : y, Math.abs(width), Math.abs(height)]
}

function drawElementImage(R: Realm, self: Platform, element: object, ...rest: unknown[]): void {
  const state = contextState(self)
  const values = rest.filter((value) => typeof value === 'number')
  const options = rest.find((value) => typeof value === 'object' && value !== null) as
    | { preserveElementGeometry?: boolean }
    | undefined
  const canvas = state.element !== 0 ? state.element : placeholderOf(Platform.unwrap(state.canvas)!)
  const offscreen = state.element === 0
  if (offscreen && elementImageState(element) === null) {
    throw domException(R, 'InvalidStateError', 'An OffscreenCanvas can only draw an ElementImage.')
  }
  if (!offscreen && !isDrawableCanvas(canvas)) {
    throw domException(R, 'InvalidStateError', 'The canvas does not have drawable content.')
  }
  const image = imageSource(R, canvas, element)
  const [scaleX, scaleY] = canvas === 0 ? [1, 1] : gridScale(R, canvas)
  const width = image.width * scaleX
  const height = image.height * scaleY
  let [sx, sy, sw, sh, dx, dy, dw, dh] = [0, 0, width, height, 0, 0, width, height]
  if (values.length === 2) {
    ;[dx, dy] = values
  } else if (values.length === 4) {
    ;[dx, dy, dw, dh] = values
  } else if (values.length === 6) {
    ;[sx, sy, sw, sh, dx, dy] = values
    ;[dw, dh] = [sw, sh]
  } else {
    ;[sx, sy, sw, sh, dx, dy, dw, dh] = values
  }
  if (![sx, sy, sw, sh, dx, dy, dw, dh].every(Number.isFinite)) {
    return
  }
  ;[sx, sy, sw, sh] = normalize(sx, sy, sw, sh)
  ;[dx, dy, dw, dh] = normalize(dx, dy, dw, dh)
  if (sw === 0 || sh === 0) {
    return
  }
  if (dw !== 0 && dh !== 0) {
    binding.canvasDrawSnapshot(
      state.handle,
      image.handle,
      new Float64Array([sx / scaleX, sy / scaleY, sw / scaleX, sh / scaleY, dx, dy, dw, dh]),
    )
  }
  if (options?.preserveElementGeometry === true || canvas === 0) {
    return
  }
  const current = new Float64Array(6)
  binding.canvasGetTransform(state.handle, current)
  const [a, b, c, d, e, f] = current
  const matrix = [
    [1 / scaleX, 0, 0, 0, 0, 1 / scaleY, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    [a, b, 0, 0, c, d, 0, 0, 0, 0, 1, 0, e, f, 0, 1],
    [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, dx, dy, 0, 1],
    [dw / sw, 0, 0, 0, 0, dh / sh, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -sx, -sy, 0, 1],
    [scaleX, 0, 0, 0, 0, scaleY, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  ].reduce((left, right) => multiply(left, right))
  const geometry: Geometry = {
    preserve: false,
    transform: { m: matrix, is2D: true },
    clip: [sx / scaleX, sy / scaleY, sw / scaleX, sh / scaleY],
  }
  if (offscreen) {
    queueGeometry(R, canvas, { element: image.element, apply: () => applyGeometry(canvas, image.element, geometry) })
  } else if (isConnected(image.element) && nearestCanvas(image.element) === canvas) {
    applyGeometry(canvas, image.element, geometry)
  }
}

const ElementImage = {
  close(_: Realm, self: Platform): void {
    const state = StateImpl.state(self as ElementImageImpl)
    if (state.handle !== 0) {
      released.unregister(state)
      binding.snapshotRelease(state.handle)
      state.handle = 0
    }
  },
}

const frozen = (name: string) => (_: Realm, self: Platform) => {
  const init = eventState(self).init
  const key = `$${name}`
  if (!Object.hasOwn(init, key)) {
    init[key] = Object.freeze([...((init[name] as object[] | undefined) ?? [])])
  }
  return init[key]
}

const eventConstructor =
  (iface: number) =>
  (R: Realm, newTarget: Function, type: string, init: Record<string, unknown>): object =>
    createEvent(R, iface, type, init, newTarget)

const originFor = (url: string): string | null => {
  try {
    return new URL(url).origin
  } catch {
    return null
  }
}

function loadCssImages(R: Realm, document: number, urls: string[]): void {
  const origin = originFor(originOf(document))
  let loading = loadingImages.get(document)
  if (loading === undefined) {
    loading = new Set()
    loadingImages.set(document, loading)
  }
  for (const url of urls) {
    if (loading.has(url)) {
      continue
    }
    const finish = (bytes: Uint8Array | null, clean: boolean): void => {
      if (loadingImages.get(document)?.delete(url) !== true || isClosed(R)) {
        return
      }
      const decoded = bytes === null ? [] : binding.imageDecode(bytes)
      binding.drawableSetCssImage(document, url, decoded[0] ?? 0, clean)
      if (decoded[0] !== undefined) {
        binding.imageRelease(decoded[0])
      }
      scheduleRendering(R)
    }
    const sameOrigin = (target: string): boolean =>
      /^(?:data|blob):/i.test(target) || (origin !== null && originFor(target) === origin)
    loading.add(url)
    if (url.startsWith('data:')) {
      finish(decodeDataUrl(url)?.bytes ?? null, true)
    } else if (R.fetchResource !== undefined) {
      void R.fetchResource(url, wrap(document), R.requests.signal).then(
        (result: Uint8Array | FetchedResource | null) => {
          const urlsSeen = result instanceof Uint8Array || result === null ? [url] : (result.urls ?? [url])
          finish(resourceBody(result), urlsSeen.every(sameOrigin))
        },
        () => finish(null, false),
      )
    } else {
      finish(R.loadBinary?.(url) ?? null, sameOrigin(url))
    }
  }
}

function treePath(id: number): number[] {
  const path: number[] = []
  for (let node = id; node !== 0;) {
    const parent = parentOf(node)
    if (parent === 0) {
      if (!isShadowRootId(node)) {
        break
      }
      path.push(-1)
      node = hooks.shadowHost(node)
      continue
    }
    path.push(indexOf(node))
    node = parent
  }
  return path.reverse()
}

function treeOrder(a: number[], b: number[]): number {
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    if (a[index] !== b[index]) {
      return a[index] - b[index]
    }
  }
  return a.length - b.length
}

export function noteDrawableCanvas(id: number): void {
  if (!isCanvas(id) || !isDrawableCanvas(id) || !isConnected(id)) {
    return
  }
  const R = documentRealms[ownerDocumentOf(id)]
  if (R === undefined) {
    return
  }
  let canvases = drawableCanvases.get(R)
  if (canvases === undefined) {
    canvases = new Set()
    drawableCanvases.set(R, canvases)
  }
  canvases.add(id)
  scheduleRendering(R)
}

function liveCanvases(R: Realm): number[] {
  const canvases = drawableCanvases.get(R)
  if (canvases === undefined) {
    return []
  }
  for (const id of canvases) {
    if (!isCanvas(id) || !isConnected(id) || ownerDocumentOf(id) !== R.document) {
      canvases.delete(id)
    }
  }
  return [...canvases]
    .map((id) => ({ id, path: treePath(id) }))
    .sort((a, b) => treeOrder(a.path, b.path))
    .map(({ id }) => id)
}

function sameOrigin(a: number, b: number): boolean {
  try {
    return new URL(originOf(a)).origin === new URL(originOf(b)).origin
  } catch {
    return false
  }
}

function registerFrames(R: Realm, root: number, depth = 0): void {
  if (depth > 8) {
    return
  }
  forEachDescendant(root, (id) => {
    if (kindOf(id) !== ELEMENT_NODE || namespaceOf(id) !== NS_HTML) {
      return
    }
    const name = elementLocalName(id)
    const source = name === 'embed' ? 'src' : name === 'object' ? 'data' : null
    if (source !== null) {
      const value = getAttributeValue(id, source)
      let url: string | null = null
      try {
        url = value === null || value === '' ? null : new URL(value, baseURL(ownerDocumentOf(id))).href
      } catch {
        url = null
      }
      binding.drawableSetSource(id, url)
      return
    }
    if (name !== 'iframe') {
      return
    }
    const view = hooks.contentWindow(id)
    const document = view === null ? 0 : nodeId(hooks.windowDocument(view))
    binding.drawableSetFrame(id, document, document !== 0 && sameOrigin(R.document, document))
    if (document !== 0) {
      registerFrames(R, document, depth + 1)
    }
  })
}

export function noteDrawableChange(R: Realm): void {
  if (drawableCanvases.size === 0) {
    return
  }
  const top = topRealm(R)
  if (hasDrawableCanvases(R) || [...drawableCanvases.keys()].some((realm) => topRealm(realm) === top)) {
    scheduleRendering(top)
  }
}

export const hasDrawableCanvases = (R: Realm): boolean => (drawableCanvases.get(R)?.size ?? 0) > 0

interface PaintEvent {
  realm: Realm
  canvas: number
  changed: number[]
}

const isClosed = (R: Realm): boolean => R.window === undefined || EventTargetStateImpl.state(R.window).closed === true

function topRealm(R: Realm): Realm {
  let top = R
  while (top.frame !== undefined && !isClosed(top.frame.parent)) {
    top = top.frame.parent
  }
  return top
}

function frameDepth(R: Realm): number {
  let depth = 0
  for (let realm = R; realm.frame !== undefined; realm = realm.frame.parent) {
    depth++
  }
  return depth
}

export function paintCanvases(R: Realm): void {
  const top = topRealm(R)
  if (top !== R) {
    if (hasDrawableCanvases(R)) {
      scheduleRendering(top)
    }
    return
  }
  const realms = [...drawableCanvases.keys()]
    .filter((realm) => !isClosed(realm) && topRealm(realm) === R)
    .sort((a, b) => frameDepth(b) - frameDepth(a))
  const events: PaintEvent[] = []
  const repainted = new Set<number>()
  const states = realms.flatMap((realm) =>
    [...(drawableCanvases.get(realm) ?? [])].flatMap((canvas) => paintStates.get(canvas) ?? []),
  )
  for (const state of states) {
    for (const [nested, generation] of state.generations) {
      if (generation !== canvasGeneration(nested)) {
        repainted.add(nested)
      }
    }
  }
  for (const realm of realms) {
    paintRealm(realm, repainted, events)
  }
  const record = (state: CanvasPaintState, keep: boolean): void => {
    const generations = new Map<number, number>()
    for (const snapshot of state.snapshots.values()) {
      for (const nested of snapshot.canvases) {
        generations.set(
          nested,
          keep ? (state.generations.get(nested) ?? canvasGeneration(nested)) : canvasGeneration(nested),
        )
      }
    }
    state.generations = generations
  }
  const fired = new Set<number>()
  for (const { realm, canvas, changed } of events) {
    const target = wrap(canvas)
    if (target !== null && !isClosed(realm)) {
      fire(realm, target, 'paint', { changedElements: changed.map((id) => wrap(id)) }, IFACE.CanvasPaintEvent)
    }
    fired.add(canvas)
    const state = paintStates.get(canvas)
    if (state !== undefined) {
      record(state, false)
    }
  }
  for (const realm of realms) {
    for (const canvas of drawableCanvases.get(realm) ?? []) {
      const state = paintStates.get(canvas)
      if (state !== undefined && !fired.has(canvas)) {
        record(state, true)
      }
    }
  }
}

function paintRealm(R: Realm, repainted: Set<number>, events: PaintEvent[]): void {
  const document = R.document
  const canvases = liveCanvases(R)
  let waiting = false
  for (const canvas of canvases.reverse()) {
    const state = paintStateOf(R, canvas)
    if (!isDrawableCanvas(canvas)) {
      for (const snapshot of state.snapshots.values()) {
        binding.snapshotRelease(snapshot.handle)
      }
      state.snapshots.clear()
      state.requested = false
      continue
    }
    const next = new Map<number, Snapshot>()
    const changed: number[] = []
    let pending = false
    registerFrames(R, canvas)
    for (const element of binding.canvasDrawables(canvas)) {
      const painted = binding.drawablePaint(element)
      if (painted === null) {
        continue
      }
      if (painted.missing.length > 0) {
        loadCssImages(R, document, painted.missing)
        pending = true
      }
      const previous = state.snapshots.get(element)
      if (
        previous === undefined ||
        previous.fingerprint !== painted.fingerprint ||
        painted.canvases.some((nested) => repainted.has(nested))
      ) {
        changed.push(element)
      }
      next.set(element, painted)
    }
    if (pending) {
      for (const snapshot of next.values()) {
        binding.snapshotRelease(snapshot.handle)
      }
      waiting = true
      continue
    }
    const removed = [...state.snapshots.keys()].some((element) => !next.has(element))
    for (const snapshot of state.snapshots.values()) {
      binding.snapshotRelease(snapshot.handle)
    }
    state.snapshots = next
    if (changed.length > 0 || removed || state.requested) {
      events.push({ realm: R, canvas, changed })
      repainted.add(canvas)
    }
    state.requested = false
  }
  if (waiting) {
    scheduleRendering(topRealm(R))
  }
}

export function forgetDrawables(ids: Uint32Array): void {
  for (const id of ids) {
    for (const canvases of drawableCanvases.values()) {
      canvases.delete(id)
    }
    const state = paintStates.get(id)
    if (state !== undefined) {
      for (const snapshot of state.snapshots.values()) {
        binding.snapshotRelease(snapshot.handle)
      }
      paintStates.delete(id)
    }
    transforms.delete(id)
  }
}

export const isElementImage = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && elementImageState(value) !== null

export const drawableImplementations = (): Record<string, Record<string, unknown>> => ({
  HTMLCanvasElement,
  OffscreenCanvas,
  CanvasRenderingContext2D: { drawElementImage },
  OffscreenCanvasRenderingContext2D: { drawElementImage },
  ElementImage,
  CanvasPaintEvent: {
    construct: eventConstructor(IFACE.CanvasPaintEvent),
    get_changedElements: frozen('changedElements'),
  },
  ElementGeometryUpdateEvent: {
    construct: eventConstructor(IFACE.ElementGeometryUpdateEvent),
    get_elements: frozen('elements'),
  },
})
