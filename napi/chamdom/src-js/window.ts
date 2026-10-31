import { Buffer } from 'node:buffer'
import { IFACE } from './generated/ids.ts'
import { decode, toBytes } from './encoding.ts'
import { openElementsParsed } from './impl/dialog.ts'
import { baseURL, documentState, originOf, parseURL, registerDocument } from './impl/document.ts'
import { getAttributeValue } from './impl/element.ts'
import { asciiLowercase } from './impl/node.ts'
import { fire, trackRejections } from './impl/events.ts'
import { metrics } from './impl/geometry.ts'
import { noteResize, now, scheduleRendering } from './impl/rendering.ts'
import { createObjectURL, resolveObjectURL, revokeObjectURL } from './impl/file.ts'
import { type FormRequest, hooks } from './impl/hooks.ts'
import { releaseRealm } from './impl/index.ts'
import { appendParserError } from './impl/parsing.ts'
import { closeWindow, installNamedProperties, newRuntime, percentDecode } from './impl/window.ts'
import { binding, elementLocalName, framesVersion } from './native.ts'
import { WindowImpl, type WindowState, EventTargetStateImpl } from './objects.ts'
import { Platform, create, registerProxy } from './platform.ts'
import { type CSSError, createRealm, type Realm } from './realm.ts'
import {
  type FetchedResource,
  type NetworkFetcher,
  fetchFollowingRedirects,
  resourceBody,
  resourceHeader,
} from './redirects.ts'
import { documentRealms, ownerDocumentOf, wrap } from './wrap.ts'
import {
  consumingPreloads,
  delayLoad,
  loadDocument,
  runScript,
  startParser,
  syncResources,
  whenLoaded,
  withoutPreloads,
  type ResourceFetcher,
  type ResourceLoader,
} from './loader.ts'
import { decodeDataUrl, fetchGlobals } from './impl/fetch.ts'
import { deferUntilVisible, isLazy, scriptingEnabled } from './impl/image.ts'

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

function frameAllowsScripts(element: number): boolean {
  const sandbox = elementLocalName(element) === 'iframe' ? getAttributeValue(element, 'sandbox') : null
  return (
    (sandbox === null || asciiLowercase(sandbox).split(/[\t\n\f\r ]+/).includes('allow-scripts')) &&
    scriptingEnabled(element)
  )
}

const blobResources = (fetchResource: ResourceFetcher | undefined): ResourceFetcher | undefined =>
  fetchResource === undefined
    ? undefined
    : (url, element, signal, request) => {
        if (!url.startsWith('blob:')) {
          return fetchResource(url, element, signal, request)
        }
        const blob = resolveObjectURL(url)
        return blob === undefined
          ? Promise.resolve(null)
          : blob.arrayBuffer().then((buffer) => ({ body: new Uint8Array(buffer), contentType: blob.type }))
      }

const realmPerformance = (R: Realm): Performance =>
  new Proxy(performance, {
    get(target, key) {
      if (key === 'now') {
        return () => now(R)
      }
      if (key === 'timeOrigin') {
        return R.timeOrigin
      }
      const value: unknown = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })

function realmURL(R: Realm): typeof URL {
  return class URL extends globalThis.URL {
    static override createObjectURL(object: Blob): string {
      const { origin, url } = documentState(R.document)
      return createObjectURL(R, origin ?? new globalThis.URL(url).origin, object)
    }

    static override revokeObjectURL(url: string): void {
      revokeObjectURL(String(url))
    }
  }
}

const DEFAULT_USER_AGENT = `Mozilla/5.0 (${process.platform}) AppleWebKit/537.36 (KHTML, like Gecko) chamdom/0.0.0`

hooks.registerRealm = (document, R) => {
  documentRealms[document] ??= R
}

function realmTextEncoder(R: Realm): typeof TextEncoder {
  return class TextEncoder extends globalThis.TextEncoder {
    override encode(input?: string): Uint8Array<ArrayBuffer> {
      const bytes = super.encode(input)
      const result = new R.intrinsics.Uint8Array(bytes.length)
      result.set(bytes)
      return result
    }
  }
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
  binding.setScripting(document, runScripts && (frame === undefined || frameAllowsScripts(frame.element)))
  binding.setDeclarativeShadowRoots(document, true)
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
  const width = options.width ?? 1024
  const height = options.height ?? 768
  const [screenWidth, screenHeight] = frame === undefined ? [width, height] : screenSize(frame.parent)
  binding.setViewport(document, width, height, screenWidth, screenHeight)
  R.notImplemented = options.onNotImplemented
  R.runScripts = runScripts
  R.loadResource = options.loadResource
  R.loadBinary = options.loadBinary
  R.fetchResource = consumingPreloads(R, blobResources(withoutPreloads(options.fetchResource)))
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
  if (R.context !== undefined) {
    trackRejections()
  }
  if (!streaming && !xml) {
    openElementsParsed(document, html)
  }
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
    HTMLDocument: R.exposed.Document,
    console: options.console ?? console,
    performance: realmPerformance(R),
    URL: realmURL(R),
    URLSearchParams,
    TextEncoder: realmTextEncoder(R),
    TextDecoder,
    TextEncoderStream,
    TextDecoderStream,
    ReadableStream,
    WritableStream,
    TransformStream,
    crypto: globalThis.crypto,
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

interface FrameNavigation {
  initiator?: number
  refresh?: string
}

function navigateFrame(
  R: Realm,
  url: string,
  body: string | Uint8Array,
  contentType = frameContentType(url),
  navigation: FrameNavigation = {},
): void {
  if (windowOf(R).closed) {
    return
  }
  const element = R.frame!.element
  const source = ownerDocumentOf(element)
  const parent = documentState(source)
  const sandbox = elementLocalName(element) === 'iframe' ? getAttributeValue(element, 'sandbox') : null
  const sandboxFlags = sandbox === null ? undefined : asciiLowercase(sandbox).split(/[\t\n\f\r ]+/)
  const inherits = url === 'about:srcdoc' || /^about:blank(?:[?#]|$)/.test(url)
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
  const essence = contentType.split(';')[0].trim().toLowerCase()
  const plain = essence.startsWith('text/') && essence !== 'text/html' && !XML_TYPES.test(essence)
  const image = essence.startsWith('image/') && !XML_TYPES.test(essence)
  const parsed = XML_TYPES.test(contentType) ? binding.parseXml(html) : undefined
  const xml = parsed !== undefined
  const document = typeof parsed === 'number' ? parsed : binding.createDocument(xml)
  registerDocument(
    R,
    document,
    {
      url,
      contentType: xml ? contentType : plain || image ? essence : 'text/html',
      encoding,
      readyState: 'loading',
      browsingContext: true,
      referrer: referrerFor(navigation.initiator ?? source, url),
      aboutBaseURL: baseURL(source),
      sandbox: sandboxFlags,
      origin:
        sandboxFlags !== undefined && !sandboxFlags.includes('allow-same-origin')
          ? 'about:blank'
          : inherits
            ? originOf(navigation.initiator ?? source)
            : undefined,
    },
    xml ? IFACE.XMLDocument : undefined,
  )
  R.document = document
  windowOf(R).document = document
  const scripting = frameAllowsScripts(element)
  binding.setScripting(document, scripting)
  binding.setDeclarativeShadowRoots(document, true)
  resizeFrame(R)
  if (typeof parsed === 'string') {
    appendParserError(R, document, parsed)
  }
  if (navigation.refresh !== undefined) {
    hooks.declarativeRefresh(document, navigation.refresh, false)
  }
  if (!xml) {
    startParser(
      document,
      plain
        ? `<pre>\n${html.replaceAll('&', '&amp;').replaceAll('<', '&lt;')}</pre>`
        : image
          ? `<body style="margin: 0"><img src="${url.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}">`
          : html,
      scripting,
    )
  }
  loadDocument(R)
}

const FRAME_TYPES: Record<string, string> = {
  xml: 'application/xml',
  xhtml: 'application/xhtml+xml',
  xht: 'application/xhtml+xml',
  svg: 'image/svg+xml',
}

const resourceType = (result: Uint8Array | FetchedResource | null): string | undefined =>
  result === null || result instanceof Uint8Array ? undefined : result.contentType

function frameContentType(url: string): string {
  if (url.startsWith('about:')) {
    return 'text/html'
  }
  const path = new URL(url).pathname
  return FRAME_TYPES[path.slice(path.lastIndexOf('.') + 1).toLowerCase()] ?? 'text/html'
}

function resizeFrame(R: Realm, notify = false): void {
  const element = R.frame!.element
  const box = metrics(element)
  const width =
    box === null
      ? frameSize(element, 'width', 300)
      : box.width - box.border[1] - box.border[3] - box.padding[1] - box.padding[3]
  const height =
    box === null
      ? frameSize(element, 'height', 150)
      : box.height - box.border[0] - box.border[2] - box.padding[0] - box.padding[2]
  const runtime = windowOf(R).runtime as { innerWidth: number; innerHeight: number }
  binding.setViewport(R.document, width, height, ...screenSize(R.frame!.parent))
  if (runtime.innerWidth !== width || runtime.innerHeight !== height) {
    runtime.innerWidth = width
    runtime.innerHeight = height
    if (notify) {
      noteResize(R)
    } else {
      scheduleRendering(R)
    }
  }
}

function loadFrame(R: Realm, url: URL, request: FormRequest | undefined, initiator?: number): void {
  const frame = R.frame!
  const element = frame.element
  const navigation = (frame.navigation = (frame.navigation ?? 0) + 1)
  const current = (): boolean => frame.navigation === navigation
  if (url.protocol === 'data:') {
    const decoded = decodeDataUrl(url.href)
    navigateFrame(R, url.href, decoded?.bytes ?? '', decoded?.type, { initiator })
    return
  }
  if (request !== undefined) {
    const fetcher = frame.parent.fetchNetwork ?? fetchFollowingRedirects
    const headers = { 'content-type': request.contentType }
    void fetcher(url.href, { method: 'POST', headers, body: Buffer.from(request.body) }, undefined).then(
      async (response) => {
        const body =
          response.body === null ? new Uint8Array() : new Uint8Array(await new Response(response.body).arrayBuffer())
        const type = [...response.headers].find(([name]) => name.toLowerCase() === 'content-type')?.[1]
        if (current()) {
          navigateFrame(R, response.url === '' ? url.href : response.url, body, type, { initiator })
        }
      },
      () => fire(frame.parent, wrap(element)!, 'error'),
    )
    return
  }
  if (R.fetchResource === undefined) {
    navigateFrame(R, url.href, R.loadBinary?.(url.href) ?? R.loadResource?.(url.href) ?? '', undefined, { initiator })
    return
  }
  const signal = R.requests.signal
  void R.fetchResource(url.href, wrap(element), signal).then(
    (result) =>
      signal.aborted ||
      !current() ||
      navigateFrame(R, url.href, resourceBody(result) ?? '', resourceType(result), {
        initiator,
        refresh: resourceHeader(result, 'refresh'),
      }),
    () => {
      if (!signal.aborted) {
        fire(frame.parent, wrap(element)!, 'error')
      }
      frame.release?.()
    },
  )
}

const isWhitespace = (character: string | undefined): boolean =>
  character !== undefined && '\t\n\f\r '.includes(character)

function parseRefresh(document: number, input: string): { seconds: number; url: string } | null {
  let position = 0
  const skipWhitespace = (): void => {
    while (isWhitespace(input[position])) {
      position++
    }
  }
  const consume = (lower: string): boolean => {
    if (input[position] === lower || input[position] === lower.toUpperCase()) {
      position++
      return true
    }
    return false
  }
  skipWhitespace()
  const time = /^\d*/.exec(input.slice(position))![0]
  position += time.length
  if (time === '' && input[position] !== '.') {
    return null
  }
  position += /^[\d.]*/.exec(input.slice(position))![0].length
  if (position < input.length) {
    if (!isWhitespace(input[position]) && input[position] !== ';' && input[position] !== ',') {
      return null
    }
    skipWhitespace()
    if (input[position] === ';' || input[position] === ',') {
      position++
    }
    skipWhitespace()
  }
  let url = documentState(document).url
  if (position < input.length) {
    let urlString = input.slice(position)
    const keyed = (): boolean => {
      if (!consume('u')) {
        return true
      }
      if (!consume('r') || !consume('l')) {
        return false
      }
      skipWhitespace()
      return consume('=')
    }
    if (keyed()) {
      skipWhitespace()
      const quote = input[position] === "'" || input[position] === '"' ? input[position++] : ''
      urlString = input.slice(position)
      if (quote !== '' && urlString.includes(quote)) {
        urlString = urlString.slice(0, urlString.indexOf(quote))
      }
    }
    const parsed = parseURL(document, urlString)
    if (parsed === null) {
      return null
    }
    url = parsed.href
  }
  return { seconds: time === '' ? 0 : Number.parseInt(time, 10), url }
}

hooks.declarativeRefresh = (document, input, meta) => {
  const state = documentState(document)
  const R = documentRealms[document]
  if (state.willRefresh === true || !isActive(R, document)) {
    return
  }
  const refresh = parseRefresh(document, input)
  if (refresh === null) {
    return
  }
  state.willRefresh = true
  const frame = R.frame
  if (frame === undefined) {
    R.notImplemented?.(`navigation to ${refresh.url}`)
    return
  }
  const delay = refresh.seconds * 1000
  const navigate = (): void => {
    if (isActive(R, document) && !(meta && state.sandbox !== undefined && !state.sandbox.includes('allow-scripts'))) {
      loadFrame(R, new URL(refresh.url), undefined, document)
    }
  }
  const afterLoad = (): void => {
    const completed = state.completed ?? (state.readyState === 'complete' ? 0 : undefined)
    if (completed === undefined) {
      ;(state.afterCompleted ??= []).push(afterLoad)
    } else {
      hooks.setTimeout(R, navigate, Math.max(0, completed + delay - performance.now()))
    }
  }
  hooks.setTimeout(R, afterLoad, meta ? delay : 0)
}

function topRealm(R: Realm): Realm {
  let top = R
  while (top.frame !== undefined) {
    top = top.frame.parent
  }
  return top
}

function chooseNavigable(R: Realm, target: string): Realm | null {
  const name = target.toLowerCase()
  if (name === '' || name === '_self') {
    return R
  }
  if (name === '_parent') {
    return R.frame?.parent ?? R
  }
  if (name === '_top') {
    return topRealm(R)
  }
  if (name === '_blank') {
    return null
  }
  const top = topRealm(R)
  for (const child of frames.values()) {
    if (!windowOf(child).closed && windowOf(child).name === target && topRealm(child) === top) {
      return child
    }
  }
  return null
}

hooks.navigateForm = (document, target, url, request) => {
  const R = documentRealms[document]
  if (R === undefined || !isActive(R, document)) {
    return
  }
  const navigable = chooseNavigable(R, target)
  if (navigable === null || navigable.frame === undefined) {
    R.notImplemented?.(navigable === null ? 'opening a new window' : 'navigating a top-level window')
    return
  }
  if (url.startsWith('javascript:')) {
    const navigation = navigable.frame.navigation
    hooks.setTimeout(
      navigable.frame.parent,
      () => navigateToJavaScriptURL(navigable, new URL(url), false, navigation),
      0,
    )
  } else if (navigable.frame.parent.loadSubresources || url.startsWith('data:')) {
    navigable.frame.release?.()
    loadFrame(navigable, new URL(url), request)
  }
}

hooks.planFormNavigation = (document, target) => {
  const R = documentRealms[document]
  const frame = R === undefined ? undefined : chooseNavigable(R, target)?.frame
  if (frame !== undefined) {
    frame.navigation = (frame.navigation ?? 0) + 1
  }
}

function processFrameAttributes(element: number, R: Realm, initial: boolean): void {
  const parent = R.frame!.parent
  const srcdoc = getAttributeValue(element, 'srcdoc')
  if (srcdoc !== null) {
    if (initial && !isLazy(element)) {
      delayParentLoad(R, element)
    }
    const load = (): void => navigateFrame(R, 'about:srcdoc', srcdoc)
    hooks.setTimeout(parent, () => deferUntilVisible(parent, element, load) || load(), 0)
    return
  }
  const source = getAttributeValue(element, 'src')
  const url = source === null || source === '' ? null : parseURL(ownerDocumentOf(element), source)
  if (url?.protocol === 'javascript:') {
    const release = initial && !isLazy(element) ? delayLoad(ownerDocumentOf(element)) : undefined
    const navigation = R.frame!.navigation
    hooks.setTimeout(
      parent,
      () => {
        if (deferUntilVisible(parent, element, () => navigateToJavaScriptURL(R, url, initial, navigation))) {
          release?.()
        } else {
          navigateToJavaScriptURL(R, url, initial, navigation, release)
        }
      },
      0,
    )
    return
  }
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
    delayParentLoad(R, element)
  }
  const navigation = frame.navigation
  const load = (): void => {
    if (frame.navigation === navigation) {
      loadFrame(R, url, undefined)
    }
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

function delayParentLoad(R: Realm, element: number): void {
  const frame = R.frame!
  frame.release?.()
  const release = delayLoad(ownerDocumentOf(element))
  frame.release = () => {
    frame.release = undefined
    release()
  }
}

function navigateToJavaScriptURL(
  R: Realm,
  url: URL,
  initial: boolean,
  navigation: number | undefined,
  release?: () => void,
): void {
  try {
    if (windowOf(R).closed || R.frame!.navigation !== navigation) {
      return
    }
    const result =
      R.context === undefined || !R.runScripts
        ? undefined
        : runScript(R, percentDecode(url.href.slice('javascript:'.length)), url.href)
    if (typeof result === 'string' && !windowOf(R).closed) {
      navigateFrame(R, documentState(R.document).url, result, 'text/html')
    } else if (initial && !windowOf(R).closed) {
      fire(R.frame!.parent, wrap(R.frame!.element)!, 'load')
    }
  } finally {
    release?.()
  }
}

function screenSize(R: Realm): [number, number] {
  let top = R
  while (top.frame !== undefined) {
    top = top.frame.parent
  }
  const runtime = windowOf(top).runtime as { innerWidth: number; innerHeight: number }
  return [runtime.innerWidth, runtime.innerHeight]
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
  Object.assign(documentState(R.document), {
    referrer: documentState(creator).url,
    aboutBaseURL: baseURL(creator),
    origin: originOf(creator),
  })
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
  const opened: Realm[] = []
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
    opened.push(child)
  }
  for (const child of opened) {
    if (!windowOf(child).closed) {
      resizeFrame(child)
    }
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
    resizeFrame(child, true)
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
