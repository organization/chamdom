import { Buffer } from 'node:buffer'

import { domException } from '../errors.ts'
import { NS_HTML, binding, elementLocalName, namespaceOf } from '../native.ts'
import type { Platform } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { ownerDocumentOf, realmOfNode, wrap } from '../wrap.ts'
import { documentState } from './document.ts'
import { getAttributeValue, setAttributeValue } from './element.ts'
import { fire } from './events.ts'
import { metrics } from './geometry.ts'
import { idOfSelf } from './node.ts'
import { hooks } from './hooks.ts'
import { delayLoad } from '../loader.ts'
import { scheduleRendering } from './rendering.ts'
import { queueTask } from './window.ts'

interface ImageState {
  id: number
  handle: number
  width: number
  height: number
  state: 'unavailable' | 'available' | 'broken'
  url: string
  source: string | null
  generation: number
  pending: boolean
  decodes: { resolve: () => void; reject: (error: unknown) => void }[]
}

const images = new Map<number, ImageState>()

const isImage = (id: number): boolean => namespaceOf(id) === NS_HTML && elementLocalName(id) === 'img'

function imageState(id: number): ImageState {
  let state = images.get(id)
  if (state === undefined) {
    state = {
      id,
      handle: 0,
      width: 0,
      height: 0,
      state: 'unavailable',
      url: '',
      source: null,
      generation: 0,
      pending: false,
      decodes: [],
    }
    images.set(id, state)
  }
  return state
}

export function imageHandle(id: number): { handle: number; width: number; height: number } | 'broken' | null {
  const state = images.get(id)
  if (state === undefined || state.state === 'unavailable') {
    return null
  }
  if (state.state === 'broken') {
    return 'broken'
  }
  return { handle: state.handle, width: state.width, height: state.height }
}

function clearImage(state: ImageState): void {
  if (state.handle !== 0) {
    binding.imageRelease(state.handle)
    binding.setImageSize(state.id, 0, 0)
  }
  state.handle = 0
  state.width = 0
  state.height = 0
}

function settleDecodes(R: Realm, state: ImageState, ok: boolean): void {
  const pending = state.decodes.splice(0)
  for (const decode of pending) {
    if (ok) {
      decode.resolve()
    } else {
      decode.reject(domException(R, 'EncodingError', 'The image could not be decoded.'))
    }
  }
}

function readBytes(R: Realm, url: string): Uint8Array | null {
  if (url.startsWith('data:')) {
    const comma = url.indexOf(',')
    if (comma === -1) {
      return null
    }
    const header = url.slice(5, comma)
    const body = url.slice(comma + 1)
    return /;base64$/i.test(header) ? Buffer.from(body, 'base64') : Buffer.from(decodeURIComponent(body), 'latin1')
  }
  return R.loadBinary?.(url) ?? null
}

function selectSource(id: number): string | null {
  const source = getAttributeValue(id, 'src')
  if (source !== null) {
    return source
  }
  const srcset = getAttributeValue(id, 'srcset')
  if (srcset === null) {
    return null
  }
  const first = srcset
    .trim()
    .split(/\s*,\s*/)[0]
    ?.split(/\s+/)[0]
  return first === undefined || first === '' ? null : first
}

export function updateImageData(id: number): void {
  if (!isImage(id)) {
    return
  }
  const R = realmOfNode(id)
  const state = imageState(id)
  const generation = ++state.generation
  const source = selectSource(id)
  state.source = source
  deferred.delete(id)
  if (!isActive(R, id)) {
    clearImage(state)
    state.state = 'unavailable'
    settleDecodes(R, state, false)
    return
  }
  if (source === null) {
    clearImage(state)
    state.state = 'unavailable'
    state.url = ''
    settleDecodes(R, state, false)
    return
  }
  const fail = (): void => {
    clearImage(state)
    state.state = 'broken'
    settleDecodes(R, state, false)
    queueTask(R, () => fire(R, wrap(id)!, 'error'), 0)
  }
  const failSoon = (): void => {
    state.url = ''
    clearImage(state)
    state.state = 'unavailable'
    queueMicrotask(() => {
      if (state.generation === generation) {
        fail()
      }
    })
  }
  let url: URL
  try {
    url = new URL(source, documentState(ownerDocumentOf(id)).url)
  } catch {
    failSoon()
    return
  }
  if (source === '') {
    failSoon()
    return
  }
  state.url = url.href
  clearImage(state)
  state.state = 'unavailable'
  const load = (): void => {
    if (state.generation !== generation) {
      return
    }
    state.pending = false
    if (!R.loadSubresources) {
      return
    }
    if (!isActive(realmOfNode(id), id)) {
      settleDecodes(R, state, false)
      return
    }
    const available = documentState(ownerDocumentOf(id)).availableImages
    if (isLazy(id) && available?.has(url.href) !== true && !nearViewport(id)) {
      deferred.set(id, load)
      scheduleRendering(R)
      return
    }
    if (R.fetchResource !== undefined && url.protocol !== 'data:') {
      const release = delayLoad(ownerDocumentOf(id))
      const signal = R.requests.signal
      void R.fetchResource(url.href, wrap(id), signal)
        .then(
          (bytes) => signal.aborted || decode(bytes),
          () => signal.aborted || decode(null),
        )
        .finally(release)
      return
    }
    decode(readBytes(R, url.href))
  }
  const decode = (bytes: Uint8Array | null): void => {
    if (state.generation !== generation) {
      return
    }
    const decoded = bytes === null ? [] : binding.imageDecode(bytes)
    if (decoded.length < 3) {
      fail()
      return
    }
    state.handle = decoded[0]
    state.width = decoded[1]
    state.height = decoded[2]
    state.state = 'available'
    ;(documentState(ownerDocumentOf(id)).availableImages ??= new Set()).add(url.href)
    binding.setImageSize(id, state.width, state.height)
    settleDecodes(R, state, true)
    fire(R, wrap(id)!, 'load')
  }
  state.pending = true
  queueTask(R, load, 0)
}

const isActive = (R: Realm, id: number): boolean => R.window !== undefined && R.document === ownerDocumentOf(id)

const deferred = new Map<number, () => void>()

const isLazy = (id: number): boolean => getAttributeValue(id, 'loading')?.toLowerCase() === 'lazy'

function nearViewport(id: number): boolean {
  const box = metrics(id)
  if (box === null) {
    return false
  }
  const view = hooks.defaultView(ownerDocumentOf(id)) as {
    scrollX: number
    scrollY: number
    innerWidth: number
    innerHeight: number
  } | null
  if (view === null) {
    return false
  }
  const left = box.x - view.scrollX
  const top = box.y - view.scrollY
  return left <= view.innerWidth && top <= view.innerHeight && left + box.width >= 0 && top + box.height >= 0
}

export function deferUntilVisible(R: Realm, id: number, load: () => void): boolean {
  if (!isLazy(id) || nearViewport(id)) {
    return false
  }
  deferred.set(id, load)
  scheduleRendering(R)
  return true
}

export function hasDeferredImages(R: Realm): boolean {
  for (const id of deferred.keys()) {
    if (ownerDocumentOf(id) === R.document) {
      return true
    }
  }
  return false
}

export function loadVisibleImages(R: Realm): void {
  for (const [id, load] of [...deferred]) {
    if (ownerDocumentOf(id) === R.document && (!isLazy(id) || nearViewport(id))) {
      deferred.delete(id)
      load()
    }
  }
}

export function imageAttributeChanged(id: number, localName: string): void {
  if (localName === 'src' || localName === 'srcset' || localName === 'crossorigin' || localName === 'sizes') {
    updateImageData(id)
  } else if (localName === 'loading' && !isLazy(id)) {
    const load = deferred.get(id)
    if (load !== undefined) {
      deferred.delete(id)
      load()
    }
  }
}

export function imageInserted(id: number): void {
  const state = images.get(id)
  if (
    state === undefined ||
    state.source !== selectSource(id) ||
    (state.state === 'unavailable' && !state.pending && !deferred.has(id) && state.source !== null)
  ) {
    updateImageData(id)
  }
}

export function forgetImages(ids: Uint32Array): void {
  if (images.size === 0 && deferred.size === 0) {
    return
  }
  for (const id of ids) {
    deferred.delete(id)
    const state = images.get(id)
    if (state !== undefined) {
      if (state.handle !== 0) {
        binding.imageRelease(state.handle)
      }
      images.delete(id)
    }
  }
}

function dimension(self: Platform, name: 'width' | 'height'): number {
  const id = idOfSelf(self)
  const box = metrics(id)
  if (box !== null) {
    const inner =
      name === 'width'
        ? box.width - box.border[1] - box.border[3] - box.padding[1] - box.padding[3]
        : box.height - box.border[0] - box.border[2] - box.padding[0] - box.padding[2]
    return Math.max(0, Math.round(inner))
  }
  const state = images.get(id)
  if (state?.state === 'available') {
    return name === 'width' ? state.width : state.height
  }
  const attribute = getAttributeValue(id, name)
  const parsed = attribute === null ? Number.NaN : Number.parseInt(attribute, 10)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
}

export const HTMLImageElement = {
  factory_Image(R: Realm, _newTarget: Function, width?: number, height?: number): object {
    const document = R.document
    const id = binding.createElement(document, 'img')
    if (width !== undefined) {
      setAttributeValue(R, id, 'width', String(width))
    }
    if (height !== undefined) {
      setAttributeValue(R, id, 'height', String(height))
    }
    return wrap(id)!
  },
  get_width: (_: Realm, self: Platform) => dimension(self, 'width'),
  set_width: (R: Realm, self: Platform, value: number) => setAttributeValue(R, idOfSelf(self), 'width', String(value)),
  get_height: (_: Realm, self: Platform) => dimension(self, 'height'),
  set_height: (R: Realm, self: Platform, value: number) =>
    setAttributeValue(R, idOfSelf(self), 'height', String(value)),
  get_naturalWidth: (_: Realm, self: Platform) => {
    const state = images.get(idOfSelf(self))
    return state?.state === 'available' ? state.width : 0
  },
  get_naturalHeight: (_: Realm, self: Platform) => {
    const state = images.get(idOfSelf(self))
    return state?.state === 'available' ? state.height : 0
  },
  get_complete(_: Realm, self: Platform): boolean {
    const id = idOfSelf(self)
    const source = selectSource(id)
    if (source === null || source === '') {
      return true
    }
    const state = images.get(id)
    return state !== undefined && state.state !== 'unavailable'
  },
  get_currentSrc: (_: Realm, self: Platform) => images.get(idOfSelf(self))?.url ?? '',
  get_x: (_: Realm, self: Platform) => metrics(idOfSelf(self))?.x ?? 0,
  get_y: (_: Realm, self: Platform) => metrics(idOfSelf(self))?.y ?? 0,
  decode(R: Realm, self: Platform): Promise<void> {
    const id = idOfSelf(self)
    const state = imageState(id)
    return new R.intrinsics.Promise<void>((resolve, reject) => {
      if (state.state === 'available') {
        queueTask(R, resolve, 0)
      } else if (state.state === 'broken' || selectSource(id) === null || !isActive(realmOfNode(id), id)) {
        queueTask(R, () => reject(domException(R, 'EncodingError', 'The image could not be decoded.')), 0)
      } else {
        state.decodes.push({ resolve, reject })
      }
    })
  },
}
