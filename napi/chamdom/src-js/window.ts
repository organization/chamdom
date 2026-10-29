import { IFACE } from './generated/ids.ts'
import { decode, toBytes } from './encoding.ts'
import { baseURL, documentState, parseURL, registerDocument } from './impl/document.ts'
import { getAttributeValue } from './impl/element.ts'
import { fire } from './impl/events.ts'
import { hostBlobOf } from './impl/file.ts'
import { hooks } from './impl/hooks.ts'
import { releaseRealm } from './impl/index.ts'
import { closeWindow, installNamedProperties, newRuntime } from './impl/window.ts'
import { binding, framesVersion } from './native.ts'
import { WindowImpl, type WindowState, EventTargetStateImpl } from './objects.ts'
import { Platform, create, registerProxy } from './platform.ts'
import { type CSSError, createRealm, type Realm } from './realm.ts'
import { type NetworkFetcher, resourceBody } from './redirects.ts'
import { documentRealms, ownerDocumentOf, wrap } from './wrap.ts'
import {
  delayLoad,
  loadDocument,
  startParser,
  syncResources,
  whenLoaded,
  type ResourceFetcher,
  type ResourceLoader,
} from './loader.ts'
import { decodeDataUrl, fetchGlobals } from './impl/fetch.ts'
import { deferUntilVisible, isLazy } from './impl/image.ts'

export interface WindowOptions {
  url?: string
  html?: string | ArrayBufferView | ArrayBuffer
  isolated?: boolean
  userAgent?: string
  width?: number
  height?: number
  referrer?: string
  console?: Console
  onNotImplemented?: (message: string) => void
  runScripts?: boolean
  loadResource?: ResourceLoader
  loadBinary?: (url: string) => Uint8Array | null
  fetchResource?: ResourceFetcher
  fetchNetwork?: NetworkFetcher
  loadSubresources?: boolean
  storageQuota?: number
  visual?: boolean
  contentType?: string
  cookies?: CookieStore
  onError?: (error: unknown) => void
  onCSSError?: (error: CSSError) => void
  locations?: boolean
  urlOnlyNavigation?: boolean
  beforeLoad?: (window: Window & typeof globalThis) => void
}

export interface CookieStore {
  get(url: string, http?: boolean): string
  set(url: string, value: string, http?: boolean): void
}

const JS_GLOBALS = [
  'Object',
  'Function',
  'Array',
  'Number',
  'parseFloat',
  'parseInt',
  'Infinity',
  'NaN',
  'undefined',
  'Boolean',
  'String',
  'Symbol',
  'Date',
  'Promise',
  'RegExp',
  'Error',
  'AggregateError',
  'EvalError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'TypeError',
  'URIError',
  'JSON',
  'Math',
  'Intl',
  'ArrayBuffer',
  'Atomics',
  'Uint8Array',
  'Int8Array',
  'Uint16Array',
  'Int16Array',
  'Uint32Array',
  'Int32Array',
  'BigUint64Array',
  'BigInt64Array',
  'Uint8ClampedArray',
  'Float32Array',
  'Float64Array',
  'Float16Array',
  'DataView',
  'Map',
  'BigInt',
  'Set',
  'Iterator',
  'WeakMap',
  'WeakSet',
  'Proxy',
  'Reflect',
  'FinalizationRegistry',
  'WeakRef',
  'decodeURI',
  'decodeURIComponent',
  'encodeURI',
  'encodeURIComponent',
  'escape',
  'unescape',
  'eval',
  'isFinite',
  'isNaN',
  'Temporal',
  'SuppressedError',
  'DisposableStack',
  'AsyncDisposableStack',
  'SharedArrayBuffer',
  'WebAssembly',
]

const XML_TYPES = /^(application|text)\/([a-z0-9.+-]*\+)?xml$|^image\/svg\+xml$/i

class WindowURL extends URL {
  static override createObjectURL(object: Blob): string {
    return URL.createObjectURL(hostBlobOf(object) as unknown as Blob)
  }
}

const DEFAULT_USER_AGENT = `Mozilla/5.0 (${process.platform}) AppleWebKit/537.36 (KHTML, like Gecko) chamdom/0.0.0`

hooks.registerRealm = (document, R) => {
  documentRealms[document] ??= R
}

function hideVisualApis(global: Record<PropertyKey, unknown>): void {
  const document = global.document as object
  Object.defineProperty(document, 'hidden', { get: () => true, configurable: true })
  Object.defineProperty(document, 'visibilityState', { get: () => 'prerender', configurable: true })
  for (const name of ['requestAnimationFrame', 'cancelAnimationFrame']) {
    Object.defineProperty(global, name, { value: undefined, writable: true, configurable: true, enumerable: false })
  }
}

export function defineLazy(target: object, name: string, get: () => unknown): void {
  const define = (value: unknown): void => {
    Object.defineProperty(target, name, { value, writable: true, enumerable: false, configurable: true })
  }
  Object.defineProperty(target, name, {
    get() {
      const value = get()
      define(value)
      return value
    },
    set: define,
    enumerable: false,
    configurable: true,
  })
}

export function createWindow(options: WindowOptions = {}): Window & typeof globalThis {
  const window = openWindow(options, undefined)
  hooks.reconcileFrames()
  return window
}

function openWindow(options: WindowOptions, frame: Realm['frame']): Window & typeof globalThis {
  const isolated = frame !== undefined || options.isolated === true || options.runScripts === true
  const url = new URL(options.url ?? 'about:blank').href
  const R = createRealm(isolated)
  const runScripts = options.runScripts === true
  const locations = options.locations === true && frame === undefined
  const streaming = (runScripts || locations) && frame === undefined
  const contentType = (options.contentType ?? 'text/html').split(';')[0].trim().toLowerCase()
  const xml = XML_TYPES.test(contentType)
  const bytes = toBytes(options.html)
  const { text: html, encoding } =
    bytes === undefined
      ? { text: String(options.html ?? ''), encoding: 'UTF-8' }
      : decode(bytes, options.contentType ?? '', xml)
  let document: number
  if (xml) {
    const parsed = binding.parseXml(html)
    if (typeof parsed !== 'number') {
      throw new SyntaxError(`XML parsing error: ${parsed}`)
    }
    document = parsed
  } else {
    document = streaming ? binding.createDocument(false) : binding.parseHtml(html, false)
  }
  if (streaming && !xml) {
    startParser(document, html, runScripts, locations)
  } else if (!xml) {
    hooks.registerParsedShadowRoots(document)
  }
  registerDocument(
    R,
    document,
    {
      url,
      contentType,
      encoding,
      readyState: 'complete',
      browsingContext: true,
      referrer: options.referrer ?? '',
    },
    xml ? IFACE.XMLDocument : undefined,
  )
  R.document = document
  binding.setViewport(document, options.width ?? 1024, options.height ?? 768)
  R.notImplemented = options.onNotImplemented
  R.runScripts = runScripts
  R.loadResource = options.loadResource
  R.loadBinary = options.loadBinary
  R.fetchResource = options.fetchResource
  R.fetchNetwork = options.fetchNetwork
  R.loadSubresources = options.loadSubresources !== false
  R.storageQuota = options.storageQuota ?? 5_000_000
  R.visual = options.visual !== false
  R.cookies = options.cookies
  R.onError = options.onError
  R.onCSSError = options.onCSSError
  R.urlOnlyNavigation = options.urlOnlyNavigation === true
  R.frame = frame
  frame?.parent.children.push(R)
  const state: WindowState = {
    realm: R,
    document,
    currentEvent: undefined,
    closed: false,
    name: '',
    runtime: newRuntime(url, options.userAgent ?? DEFAULT_USER_AGENT, options.width ?? 1024, options.height ?? 768),
    global: undefined,
  }
  const windowImpl = Platform.unwrap(create(R, IFACE.Window, WindowImpl, [state])) as WindowImpl
  const global = (R.context ?? windowImpl) as Record<PropertyKey, unknown>
  if (R.context !== undefined) {
    registerProxy(global, windowImpl)
    Object.setPrototypeOf(global, R.classes[IFACE.Window].prototype)
  }
  state.global = global
  R.global = global
  R.window = windowImpl
  installNamedProperties(R)
  for (const [name, value] of Object.entries(R.exposed)) {
    Object.defineProperty(global, name, { value, writable: true, enumerable: false, configurable: true })
  }
  if (R.globalDescriptors !== undefined) {
    Object.defineProperties(global, Object.getOwnPropertyDescriptors(R.globalDescriptors))
  }
  const unforgeable = R.unforgeable[IFACE.Window]
  if (unforgeable !== undefined && R.context !== undefined) {
    Object.defineProperties(global, Object.getOwnPropertyDescriptors(unforgeable))
  }
  const extras: Record<string, unknown> = {
    console: options.console ?? console,
    performance,
    URL: WindowURL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    ...fetchGlobals(R),
  }
  if (R.context === undefined) {
    for (const name of JS_GLOBALS) {
      const descriptor = Object.getOwnPropertyDescriptor(globalThis, name)
      if (descriptor !== undefined) {
        Object.defineProperty(global, name, descriptor)
      }
    }
    Object.defineProperty(global, 'globalThis', {
      value: global,
      writable: true,
      enumerable: false,
      configurable: true,
    })
  }
  for (const [name, value] of Object.entries(extras)) {
    Object.defineProperty(global, name, { value, writable: true, enumerable: false, configurable: true })
  }
  defineLazy(global, 'Headers', () => Headers)
  if (!R.visual) {
    hideVisualApis(global)
  }
  const window = global as unknown as Window & typeof globalThis
  options.beforeLoad?.(window)
  if (streaming) {
    loadDocument(R)
  } else if (frame === undefined) {
    syncResources()
    const load = (): void => {
      if (isActive(R, document)) {
        fire(R, R.global, 'load', {}, undefined, true)
      }
    }
    if (R.fetchResource === undefined) {
      hooks.setTimeout(R, load, 0)
    } else {
      const release = delayLoad(document)
      whenLoaded(document, () => hooks.setTimeout(R, load, 0))
      hooks.setTimeout(R, release, 0)
    }
  }
  return window
}

const frames = new Map<number, Realm>()
let seenFrames = -1

const windowOf = (R: Realm): WindowState => EventTargetStateImpl.state(R.window!)

const isActive = (R: Realm | undefined, document: number): R is Realm =>
  R !== undefined && R.window !== undefined && R.document === document && !windowOf(R).closed

function referrerFor(source: number, target: string): string {
  const referrer = new URL(documentState(source).url)
  if (referrer.protocol === 'about:' || referrer.protocol === 'blob:' || referrer.protocol === 'data:') {
    return ''
  }
  referrer.username = ''
  referrer.password = ''
  referrer.hash = ''
  const url = new URL(target)
  if (url.protocol === 'about:' || url.origin === referrer.origin) {
    return referrer.href
  }
  return referrer.protocol === 'https:' && url.protocol !== 'https:' ? '' : `${referrer.origin}/`
}

function navigateFrame(R: Realm, url: string, body: string | Uint8Array, contentType = frameContentType(url)): void {
  if (windowOf(R).closed) {
    return
  }
  const source = ownerDocumentOf(R.frame!.element)
  const parent = documentState(source)
  const origin = new URL(url).origin
  const { text: html, encoding } =
    typeof body === 'string'
      ? { text: body, encoding: 'UTF-8' }
      : decode(
          body,
          contentType,
          XML_TYPES.test(contentType),
          origin !== 'null' && origin === new URL(parent.url).origin ? parent.encoding : undefined,
        )
  const parsed = XML_TYPES.test(contentType) ? binding.parseXml(html) : undefined
  const xml = typeof parsed === 'number'
  const document = xml ? parsed : binding.createDocument(false)
  registerDocument(
    R,
    document,
    {
      url,
      contentType: xml ? contentType : 'text/html',
      encoding,
      readyState: 'loading',
      browsingContext: true,
      referrer: referrerFor(source, url),
      aboutBaseURL: baseURL(source),
    },
    xml ? IFACE.XMLDocument : undefined,
  )
  R.document = document
  windowOf(R).document = document
  resizeFrame(R)
  if (!xml) {
    startParser(document, html, R.runScripts)
  }
  loadDocument(R)
}

const FRAME_TYPES: Record<string, string> = {
  xml: 'application/xml',
  xhtml: 'application/xhtml+xml',
  xht: 'application/xhtml+xml',
  svg: 'image/svg+xml',
}

function frameContentType(url: string): string {
  if (url.startsWith('about:')) {
    return 'text/html'
  }
  const path = new URL(url).pathname
  return FRAME_TYPES[path.slice(path.lastIndexOf('.') + 1).toLowerCase()] ?? 'text/html'
}

function resizeFrame(R: Realm): void {
  const element = R.frame!.element
  const width = frameSize(element, 'width', 300)
  const height = frameSize(element, 'height', 150)
  const runtime = windowOf(R).runtime as { innerWidth: number; innerHeight: number }
  runtime.innerWidth = width
  runtime.innerHeight = height
  binding.setViewport(R.document, width, height)
}

function processFrameAttributes(element: number, R: Realm, initial: boolean): void {
  const parent = R.frame!.parent
  const srcdoc = getAttributeValue(element, 'srcdoc')
  if (srcdoc !== null) {
    hooks.setTimeout(parent, () => navigateFrame(R, 'about:srcdoc', srcdoc), 0)
    return
  }
  const source = getAttributeValue(element, 'src')
  const url = source === null || source === '' ? null : parseURL(ownerDocumentOf(element), source)
  if (url === null || url.href === 'about:blank') {
    if (initial) {
      fire(parent, wrap(element)!, 'load')
    } else {
      hooks.setTimeout(parent, () => navigateFrame(R, 'about:blank', ''), 0)
    }
    return
  }
  if (!parent.loadSubresources) {
    return
  }
  const frame = R.frame!
  frame.release?.()
  if (!isLazy(element)) {
    const release = delayLoad(ownerDocumentOf(element))
    frame.release = () => {
      frame.release = undefined
      release()
    }
  }
  const load = (): void => {
    if (url.protocol === 'data:') {
      const decoded = decodeDataUrl(url.href)
      navigateFrame(R, url.href, decoded?.bytes ?? '', decoded?.type)
      return
    }
    if (R.fetchResource === undefined) {
      navigateFrame(R, url.href, R.loadBinary?.(url.href) ?? R.loadResource?.(url.href) ?? '')
      return
    }
    const signal = R.requests.signal
    void R.fetchResource(url.href, wrap(element), signal).then(
      (result) => signal.aborted || navigateFrame(R, url.href, resourceBody(result) ?? ''),
      () => {
        if (!signal.aborted) {
          fire(parent, wrap(element)!, 'error')
        }
        frame.release?.()
      },
    )
  }
  hooks.setTimeout(
    parent,
    () => {
      if (deferUntilVisible(parent, element, load)) {
        frame.release?.()
      } else {
        load()
      }
    },
    0,
  )
}

const frameSize = (element: number, name: string, fallback: number): number => {
  const value = Number.parseInt(getAttributeValue(element, name) ?? '', 10)
  return Number.isFinite(value) && value > 0 ? value : fallback
}

function openFrame(parent: Realm, element: number): Realm {
  const window = openWindow(
    {
      width: frameSize(element, 'width', 300),
      height: frameSize(element, 'height', 150),
      runScripts: parent.runScripts,
      loadResource: parent.loadResource,
      loadBinary: parent.loadBinary,
      fetchResource: parent.fetchResource,
      fetchNetwork: parent.fetchNetwork,
      loadSubresources: parent.loadSubresources,
      storageQuota: parent.storageQuota,
      cookies: parent.cookies,
      onError: parent.onError,
      onCSSError: parent.onCSSError,
      visual: parent.visual,
      userAgent: (windowOf(parent).runtime as { userAgent: string }).userAgent,
      onNotImplemented: parent.notImplemented,
      console: Reflect.get(parent.global, 'console') as Console,
    },
    { element, parent },
  )
  const R = EventTargetStateImpl.state(Platform.unwrap(window) as WindowImpl).realm
  windowOf(R).name = getAttributeValue(element, 'name') ?? ''
  const creator = ownerDocumentOf(element)
  Object.assign(documentState(R.document), { referrer: documentState(creator).url, aboutBaseURL: baseURL(creator) })
  return R
}

const frameList = (R: Realm): Realm[] =>
  R.children.length === 0
    ? []
    : Array.from(binding.querySelectorAll(R.document, 'iframe,frame') ?? [])
        .map((element) => frames.get(element))
        .filter((child): child is Realm => child !== undefined && !windowOf(child).closed)

function refreshFrameIndices(R: Realm): void {
  const list = frameList(R)
  const global = R.global
  for (let index = 0; ; index++) {
    const key = `${index}`
    if (index < list.length) {
      const child = list[index]
      Object.defineProperty(global, key, { get: () => child.global, enumerable: true, configurable: true })
    } else if (Object.hasOwn(global, key)) {
      delete global[key]
    } else {
      break
    }
  }
}

hooks.reconcileFrames = () => {
  const version = framesVersion()
  if (version === seenFrames) {
    return
  }
  seenFrames = version
  const connected = new Set(binding.connectedFrames())
  const touched = new Set<Realm>()
  for (const [element, child] of frames) {
    if (!connected.has(element)) {
      frames.delete(element)
      closeWindow(windowOf(child))
      touched.add(child.frame!.parent)
    }
  }
  for (const element of connected) {
    const document = ownerDocumentOf(element)
    const parent = documentRealms[document]
    if (frames.has(element) || !isActive(parent, document)) {
      continue
    }
    const child = openFrame(parent, element)
    frames.set(element, child)
    touched.add(parent)
    refreshFrameIndices(parent)
    processFrameAttributes(element, child, true)
  }
  for (const R of touched) {
    if (R.window !== undefined && !windowOf(R).closed) {
      refreshFrameIndices(R)
    }
  }
}

hooks.contentWindow = (element) => {
  const child = frames.get(element)
  return child === undefined || windowOf(child).closed ? null : child.global
}

hooks.frameAttributeChanged = (element) => {
  const child = frames.get(element)
  if (child !== undefined) {
    processFrameAttributes(element, child, false)
  }
}

hooks.frameResized = (element) => {
  const child = frames.get(element)
  if (child !== undefined && !windowOf(child).closed) {
    resizeFrame(child)
  }
}

hooks.forgetFrames = (R) => {
  for (const [element, child] of frames) {
    if (child.frame!.parent === R) {
      frames.delete(element)
    }
  }
}

hooks.frames = frameList

export function closeChamdomWindow(window: object): void {
  const target = Platform.unwrap(window)
  if (target instanceof WindowImpl) {
    const state = EventTargetStateImpl.state(target)
    closeWindow(state)
    if (state.released !== true) {
      state.released = true
      setImmediate(() => releaseRealm(state.realm))
    }
  }
}

export type { Realm }
