import { Buffer } from 'node:buffer'

import { domException } from '../errors.ts'
import { NS_HTML, NS_SVG, binding, elementLocalName, isConnected, isHTMLElement, namespaceOf } from '../native.ts'
import type { Platform } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { resourceBody } from '../redirects.ts'
import { ownerDocumentOf, realmOfNode, wrap } from '../wrap.ts'
import { documentState, originOf, parseURL } from './document.ts'
import { getAttributeValue, setAttributeValue } from './element.ts'
import { fire } from './events.ts'
import { type Metrics, metrics } from './geometry.ts'
import { idOfSelf } from './node.ts'
import { hooks } from './hooks.ts'
import { delayLoad } from '../loader.ts'
import { scheduleRendering } from './rendering.ts'
import { firstElementChildOf, nextElementSiblingOf, parentOf } from './tree.ts'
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
  clean: boolean
  autoWidth?: number
  decodes: { resolve: () => void; reject: (error: unknown) => void }[]
}

const images = new Map<number, ImageState>()

const XLINK = 'http://www.w3.org/1999/xlink'

const isSVGImage = (id: number): boolean => namespaceOf(id) === NS_SVG && elementLocalName(id) === 'image'

export const isImage = (id: number): boolean =>
  (namespaceOf(id) === NS_HTML && elementLocalName(id) === 'img') || isSVGImage(id)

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
      clean: true,
      decodes: [],
    }
    images.set(id, state)
  }
  return state
}

export function imageHandle(
  id: number,
): { handle: number; width: number; height: number; clean: boolean } | 'broken' | null {
  const state = images.get(id)
  if (state === undefined || state.state === 'unavailable') {
    return null
  }
  if (state.state === 'broken') {
    return 'broken'
  }
  return { handle: state.handle, width: state.width, height: state.height, clean: state.clean }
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

interface ImageSource {
  url: string
  width?: number
  density?: number
}

const isSpace = (c: string | undefined): boolean => c === ' ' || c === '\t' || c === '\n' || c === '\f' || c === '\r'

function tokenizeDescriptors(input: string, start: number, descriptors: string[]): number {
  let position = start
  while (isSpace(input[position])) {
    position++
  }
  let current = ''
  let state: 'descriptor' | 'parens' | 'after' = 'descriptor'
  for (; ; position++) {
    const c = input[position] as string | undefined
    if (state === 'descriptor') {
      if (isSpace(c)) {
        if (current !== '') {
          descriptors.push(current)
          current = ''
        }
        state = 'after'
      } else if (c === ',' || c === undefined) {
        if (current !== '') {
          descriptors.push(current)
        }
        return c === undefined ? position : position + 1
      } else {
        current += c
        if (c === '(') {
          state = 'parens'
        }
      }
    } else if (state === 'parens') {
      if (c === undefined) {
        descriptors.push(current)
        return position
      }
      current += c
      if (c === ')') {
        state = 'descriptor'
      }
    } else if (c === undefined) {
      return position
    } else if (!isSpace(c)) {
      state = 'descriptor'
      position--
    }
  }
}

const VALID_INTEGER = /^\d+$/
const VALID_FLOAT = /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][-+]?\d+)?$/

function parseDescriptors(url: string, descriptors: string[]): ImageSource | null {
  let width: number | undefined
  let density: number | undefined
  let height: number | undefined
  let error = false
  for (const descriptor of descriptors) {
    const value = descriptor.slice(0, -1)
    const suffix = descriptor.at(-1)
    if (suffix === 'w' && VALID_INTEGER.test(value)) {
      error ||= width !== undefined || density !== undefined
      width = Number(value)
      error ||= width === 0
    } else if (suffix === 'x' && VALID_FLOAT.test(value)) {
      error ||= width !== undefined || density !== undefined || height !== undefined
      density = Number(value)
      error ||= density < 0
    } else if (suffix === 'h' && VALID_INTEGER.test(value)) {
      error ||= height !== undefined || density !== undefined
      height = Number(value)
      error ||= height === 0
    } else {
      error = true
    }
  }
  if (error || (height !== undefined && width === undefined)) {
    return null
  }
  return { url, width, density }
}

function parseSrcset(input: string): ImageSource[] {
  const candidates: ImageSource[] = []
  let position = 0
  for (;;) {
    while (isSpace(input[position]) || input[position] === ',') {
      position++
    }
    if (position >= input.length) {
      return candidates
    }
    const start = position
    while (position < input.length && !isSpace(input[position])) {
      position++
    }
    let url = input.slice(start, position)
    const descriptors: string[] = []
    if (url.endsWith(',')) {
      url = url.replace(/,+$/, '')
    } else {
      position = tokenizeDescriptors(input, position, descriptors)
    }
    const candidate = parseDescriptors(url, descriptors)
    if (candidate !== null) {
      candidates.push(candidate)
    }
  }
}

const SUPPORTED_IMAGE_TYPES = new Set([
  'image/apng',
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/svg+xml',
  'image/vnd.microsoft.icon',
  'image/webp',
  'image/x-icon',
])

const AUTO_SIZES = /^[\t\n\f\r ]*auto[\t\n\f\r ]*(?:,|$)/i

function sourceSize(id: number, sizes: string): number {
  if (lazyAttribute(id) && AUTO_SIZES.test(sizes) && AUTO_SIZES.test(getAttributeValue(id, 'sizes') ?? '')) {
    const state = imageState(id)
    const box = metrics(id)
    if (box !== null) {
      state.autoWidth = contentSize(box, 'width')
      return state.autoWidth
    }
    if (isConnected(id) && state.autoWidth !== undefined) {
      return state.autoWidth
    }
  }
  return binding.sourceSize(ownerDocumentOf(id), sizes)
}

function sourceSet(id: number): { url: string; density: number }[] {
  const document = ownerDocumentOf(id)
  const parent = parentOf(id)
  const inPicture = isHTMLElement(parent) && elementLocalName(parent) === 'picture'
  for (let child = inPicture ? firstElementChildOf(parent) : id; child !== 0; child = nextElementSiblingOf(child)) {
    let candidates: ImageSource[]
    if (child === id) {
      const srcset = getAttributeValue(id, 'srcset')
      candidates = srcset === null ? [] : parseSrcset(srcset)
      const source = getAttributeValue(id, 'src')
      if (
        source !== null &&
        source !== '' &&
        !candidates.some((candidate) => candidate.density === 1 || candidate.width !== undefined)
      ) {
        candidates.push({ url: source })
      }
    } else {
      const srcset = getAttributeValue(child, 'srcset')
      if (!isHTMLElement(child) || elementLocalName(child) !== 'source' || srcset === null) {
        continue
      }
      candidates = parseSrcset(srcset)
      const media = getAttributeValue(child, 'media')
      const type = getAttributeValue(child, 'type')?.split(';')[0].trim().toLowerCase()
      if (
        candidates.length === 0 ||
        (media !== null && !binding.matchMedia(document, media)) ||
        (type !== undefined && type !== '' && !SUPPORTED_IMAGE_TYPES.has(type))
      ) {
        continue
      }
    }
    const size = candidates.some((candidate) => candidate.width !== undefined)
      ? sourceSize(id, getAttributeValue(child, 'sizes') ?? '')
      : 0
    return candidates.map(({ url, width, density }) => ({
      url,
      density: density ?? (width === undefined ? 1 : width / size),
    }))
  }
  return []
}

function selectSource(id: number): string | null {
  if (isSVGImage(id)) {
    return getAttributeValue(id, 'href') ?? binding.getAttributeNs(id, XLINK, 'href')
  }
  let selected: { url: string; density: number } | null = null
  for (const candidate of sourceSet(id)) {
    if (
      selected === null ||
      (candidate.density >= 1
        ? selected.density < 1 || candidate.density < selected.density
        : selected.density < 1 && candidate.density > selected.density)
    ) {
      selected = candidate
    }
  }
  return selected?.url ?? null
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
  const fail = (): void => {
    clearImage(state)
    state.state = 'broken'
    settleDecodes(R, state, false)
    queueTask(R, () => fire(R, wrap(id)!, 'error'), 0)
  }
  const failSoon = (current: string): void => {
    state.url = current
    clearImage(state)
    state.state = 'unavailable'
    queueMicrotask(() => {
      if (state.generation === generation) {
        fail()
      }
    })
  }
  if (source === null) {
    if (getAttributeValue(id, 'src') !== null) {
      failSoon('')
      return
    }
    clearImage(state)
    state.state = 'unavailable'
    state.url = ''
    settleDecodes(R, state, false)
    return
  }
  const url = parseURL(ownerDocumentOf(id), source)
  if (url === null) {
    failSoon(source)
    return
  }
  state.url = url.href
  clearImage(state)
  state.state = 'unavailable'
  settleDecodes(R, state, false)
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
    const available = documentState(ownerDocumentOf(id)).availableImages?.get(url.href)
    if (available !== undefined) {
      decode(available.bytes, available.clean)
      return
    }
    if (isLazy(id) && !nearViewport(id)) {
      deferred.set(id, load)
      scheduleRendering(R)
      return
    }
    if (R.fetchResource !== undefined && url.protocol !== 'data:') {
      const release = delayLoad(ownerDocumentOf(id))
      const signal = R.requests.signal
      void R.fetchResource(url.href, wrap(id), signal)
        .then(
          (result) =>
            signal.aborted ||
            decode(resourceBody(result), originClean(id, result instanceof Uint8Array ? undefined : result?.urls)),
          () => signal.aborted || decode(null, false),
        )
        .finally(release)
      return
    }
    decode(readBytes(R, url.href), originClean(id, [url.href]))
  }
  const decode = (bytes: Uint8Array | null, clean: boolean): void => {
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
    state.clean = clean
    ;(documentState(ownerDocumentOf(id)).availableImages ??= new Map()).set(url.href, { bytes: bytes!, clean })
    binding.setImageSize(id, state.width, state.height)
    settleDecodes(R, state, true)
    fire(R, wrap(id)!, 'load')
  }
  state.pending = true
  queueTask(R, load, 0)
}

function originClean(id: number, urls: string[] = [images.get(id)!.url]): boolean {
  if (getAttributeValue(id, 'crossorigin') !== null) {
    return true
  }
  const origin = new URL(originOf(ownerDocumentOf(id))).origin
  return urls.every((url) => /^(?:data|blob):/i.test(url) || new URL(url).origin === origin)
}

const isActive = (R: Realm, id: number): boolean => R.window !== undefined && R.document === ownerDocumentOf(id)

const deferred = new Map<number, () => void>()

export function scriptingEnabled(id: number): boolean {
  const R = realmOfNode(id)
  if (!R.runScripts) {
    return false
  }
  if (R.frame === undefined) {
    return true
  }
  const sandbox = getAttributeValue(R.frame.element, 'sandbox')
  return (
    (sandbox === null ||
      sandbox
        .toLowerCase()
        .split(/[\t\n\f\r ]+/)
        .includes('allow-scripts')) &&
    scriptingEnabled(R.frame.element)
  )
}

export const lazyAttribute = (id: number): boolean => getAttributeValue(id, 'loading')?.toLowerCase() === 'lazy'

export const isLazy = (id: number): boolean => lazyAttribute(id) && scriptingEnabled(id)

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
  const frame = realmOfNode(id).frame
  return (
    left <= view.innerWidth &&
    top <= view.innerHeight &&
    left + box.width >= 0 &&
    top + box.height >= 0 &&
    (frame === undefined || nearViewport(frame.element))
  )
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

const SOURCE_ATTRIBUTES = new Set(['srcset', 'sizes', 'media', 'type', 'width', 'height'])

export function imageAttributeChanged(id: number, localName: string): void {
  if (
    localName === 'src' ||
    localName === 'srcset' ||
    localName === 'crossorigin' ||
    localName === 'sizes' ||
    (localName === 'href' && isSVGImage(id))
  ) {
    updateImageData(id)
  }
  if (
    SOURCE_ATTRIBUTES.has(localName) &&
    isHTMLElement(id) &&
    elementLocalName(id) === 'source' &&
    isHTMLElement(parentOf(id)) &&
    elementLocalName(parentOf(id)) === 'picture'
  ) {
    for (let next = nextElementSiblingOf(id); next !== 0; next = nextElementSiblingOf(next)) {
      updateImageData(next)
    }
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

const contentSize = (box: Metrics, name: 'width' | 'height'): number =>
  name === 'width'
    ? box.width - box.border[1] - box.border[3] - box.padding[1] - box.padding[3]
    : box.height - box.border[0] - box.border[2] - box.padding[0] - box.padding[2]

function dimension(self: Platform, name: 'width' | 'height'): number {
  const id = idOfSelf(self)
  const box = metrics(id)
  if (box !== null) {
    return Math.max(0, Math.round(contentSize(box, name)))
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
  set_width: (R: Realm, self: Platform, value: number) =>
    setAttributeValue(R, idOfSelf(self), 'width', String(value > 0x7fffffff ? 0 : value)),
  get_height: (_: Realm, self: Platform) => dimension(self, 'height'),
  set_height: (R: Realm, self: Platform, value: number) =>
    setAttributeValue(R, idOfSelf(self), 'height', String(value > 0x7fffffff ? 0 : value)),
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
