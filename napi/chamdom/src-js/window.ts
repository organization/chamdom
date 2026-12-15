import { Blob as HostBlob, Buffer } from 'node:buffer'
import { IFACE } from './generated/ids.ts'
import { decode, streamingEncoding, toBytes } from './encoding.ts'
import { openElementsParsed } from './impl/dialog.ts'
import {
  baseURL,
  documentState,
  fontSet,
  originOf,
  parseURL,
  registerDocument,
  syncDocumentBase,
} from './impl/document.ts'
import { getAttributeValue } from './impl/element.ts'
import { asciiLowercase } from './impl/node.ts'
import { fire, trackRejections } from './impl/events.ts'
import { metrics } from './impl/geometry.ts'
import { noteResize, now, paintTimes, scheduleRendering } from './impl/rendering.ts'
import { createObjectURL, resolveObjectURL, revokeObjectURL } from './impl/file.ts'
import { type FormRequest, hooks } from './impl/hooks.ts'
import { releaseRealm } from './impl/index.ts'
import { appendParserError } from './impl/parsing.ts'
import { consumeUserActivation } from './impl/popover.ts'
import {
  closeWindow,
  hasTransientActivation,
  installNamedProperties,
  windowObject,
  newRuntime,
  percentDecodeText,
} from './impl/window.ts'
import {
  CONNECTED,
  ELEMENT_NODE,
  KIND,
  NS_HTML,
  binding,
  elementLocalName,
  framesVersion,
  namespaceOf,
  read,
} from './native.ts'
import { forEachDescendant, kindOf, parentOf } from './impl/tree.ts'
import { isBeingRendered } from './impl/html.ts'
import { WindowImpl, type WindowState, EventTargetStateImpl } from './objects.ts'
import { Platform, create, registerProxy } from './platform.ts'
import { type CSSError, type FontOptions, createRealm, type Realm } from './realm.ts'
import {
  type CookieStore,
  type NetworkFetcher,
  type ResourceBody,
  type ResourceFetcher,
  buffered,
  cancelBody,
  createCookieStore,
  fetchWithModes,
  readBody,
  resourceHeader,
} from './redirects.ts'
import { onDocumentsReleased, onWindowClosed } from './impl/release.ts'
import { documentRealms, ownerDocumentOf, wrap } from './wrap.ts'
import {
  consumingPreloads,
  delayLoad,
  documentOrigin,
  feedParser,
  isActive,
  loadDocument,
  runScript,
  startParser,
  syncResources,
  whenLoaded,
  type ResourceLoader,
} from './loader.ts'
import { decodeDataUrl, fetchGlobals, fetchNetwork } from './impl/fetch.ts'
import type { SocketOpener } from './impl/websocket.ts'
import { deferUntilVisible, isLazy, scriptingEnabled, svgNatural } from './impl/image.ts'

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
  openSocket?: SocketOpener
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
  fonts?: FontOptions
}

export type { CookieStore }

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
    (sandbox === null ||
      asciiLowercase(sandbox)
        .split(/[\t\n\f\r ]+/)
        .includes('allow-scripts')) &&
    scriptingEnabled(element)
  )
}

const blobResources =
  (fetchResource: ResourceFetcher): ResourceFetcher =>
  (url, element, signal, request) => {
    if (!url.startsWith('blob:')) {
      return fetchResource(url, element, signal, request)
    }
    const blob = resolveObjectURL(url)
    return blob === undefined
      ? Promise.resolve(null)
      : blob.arrayBuffer().then((buffer) => ({ body: new Uint8Array(buffer), contentType: blob.type }))
  }

const paintTimingToken = Symbol('paint timing')

class PerformancePaintTiming {
  readonly #name: string
  readonly #startTime: number

  constructor(token: symbol, name: string, startTime: number) {
    if (token !== paintTimingToken) {
      throw new TypeError('Illegal constructor')
    }
    this.#name = name
    this.#startTime = startTime
  }

  get name(): string {
    return this.#name
  }

  get entryType(): string {
    return 'paint'
  }

  get startTime(): number {
    return this.#startTime
  }

  get duration(): number {
    return 0
  }

  toJSON(): object {
    return { name: this.#name, entryType: 'paint', startTime: this.#startTime, duration: 0 }
  }
}

function paintEntries(R: Realm, name?: string): PerformancePaintTiming[] {
  const time = paintTimes(R)
  return time === undefined
    ? []
    : ['first-paint', 'first-contentful-paint']
        .filter((entry) => name === undefined || entry === name)
        .map((entry) => new PerformancePaintTiming(paintTimingToken, entry, time))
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
      if (key === 'getEntriesByType') {
        return (type: string) => (type === 'paint' ? paintEntries(R) : target.getEntriesByType(type))
      }
      if (key === 'getEntriesByName') {
        return (name: string, type?: string) =>
          type === 'paint'
            ? paintEntries(R, name)
            : [...target.getEntriesByName(name, type), ...(type === undefined ? paintEntries(R, name) : [])]
      }
      if (key === 'getEntries') {
        return () => [...target.getEntries(), ...paintEntries(R)]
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

function openWindow(
  options: WindowOptions,
  frame: Realm['frame'],
  fireLoad = true,
  pinned = true,
): Window & typeof globalThis {
  const isolated = frame !== undefined || options.isolated === true || options.runScripts === true
  const url = new URL(options.url ?? 'about:blank').href
  const R = createRealm(isolated)
  R.fonts = frame === undefined ? options.fonts : frame.parent.fonts
  fontSet(R.fonts)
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
      browsingContext: pinned,
      referrer: options.referrer ?? '',
    },
    xml ? IFACE.XMLDocument : undefined,
  )
  documentState(document).browsingContext = true
  R.document = document
  const width = options.width ?? 1024
  const height = options.height ?? 768
  const [screenWidth, screenHeight] = frame === undefined ? [width, height] : screenSize(frame.parent)
  binding.setViewport(document, width, height, screenWidth, screenHeight)
  R.notImplemented = options.onNotImplemented
  R.runScripts = runScripts
  R.loadResource = options.loadResource
  R.loadBinary = options.loadBinary
  R.fetcher = options.fetchResource
  if (options.fetchResource !== undefined) {
    R.fetchStream = fetchWithModes(blobResources(options.fetchResource), () => documentOrigin(R.document))
    R.fetchResource = consumingPreloads(R, buffered(R.fetchStream))
  }
  R.fetchNetwork = options.fetchNetwork
  R.openSocket = options.openSocket
  R.loadSubresources = options.loadSubresources !== false
  R.storageQuota = options.storageQuota ?? 5_000_000
  R.visual = options.visual !== false
  R.cookies = options.cookies ?? createCookieStore()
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
    PerformancePaintTiming,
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
    if (!fireLoad) {
      return window
    }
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
  encoding?: string
}

async function navigateStreaming(
  R: Realm,
  url: string,
  body: AsyncIterable<Uint8Array>,
  contentType: string,
  navigation: FrameNavigation,
): Promise<void> {
  const host = (R.frame ?? R.auxiliary)!
  const generation = host.navigation
  const current = (): boolean => host.navigation === generation && !windowOf(R).closed
  const iterator = body[Symbol.asyncIterator]()
  const read = (): Promise<Uint8Array | null> =>
    iterator.next().then(
      (step) => (step.done === true ? null : step.value),
      () => null,
    )
  const stop = (): void => void iterator.return?.()?.catch(() => {})
  const html = contentType.split(';')[0].trim().toLowerCase() === 'text/html'
  const chunks: Uint8Array[] = []
  let length = 0
  let finished = false
  const gather = async (limit: number): Promise<void> => {
    while (!finished && length < limit) {
      const chunk = await read()
      finished = chunk === null
      if (chunk !== null) {
        chunks.push(chunk)
        length += chunk.length
      }
    }
  }
  await gather(html ? 1024 : Infinity)
  if (!current()) {
    stop()
    return
  }
  const encoding = finished ? undefined : streamingEncoding(Buffer.concat(chunks), contentType)
  if (encoding === undefined) {
    await gather(Infinity)
    if (current()) {
      navigateFrame(R, url, Buffer.concat(chunks), contentType, navigation)
    }
    return
  }
  const decoder = new TextDecoder(encoding)
  navigateFrame(R, url, decoder.decode(Buffer.concat(chunks), { stream: true }), contentType, {
    ...navigation,
    encoding,
  })
  const document = R.document
  for (;;) {
    const chunk = await read()
    const text = chunk === null ? decoder.decode() : decoder.decode(chunk, { stream: true })
    if (R.document !== document || !feedParser(R, document, text, chunk === null)) {
      stop()
      return
    }
    if (chunk === null) {
      return
    }
  }
}

function navigateFrame(
  R: Realm,
  url: string,
  body: string | ResourceBody,
  contentType = frameContentType(url),
  navigation: FrameNavigation = {},
): void {
  if (windowOf(R).closed) {
    return
  }
  if (typeof body !== 'string' && !(body instanceof Uint8Array)) {
    void navigateStreaming(R, url, body as AsyncIterable<Uint8Array>, contentType, navigation)
    return
  }
  const element = R.frame?.element ?? 0
  const source = element === 0 ? R.auxiliary!.creator : ownerDocumentOf(element)
  const parent = documentState(source)
  const sandbox = element !== 0 && elementLocalName(element) === 'iframe' ? getAttributeValue(element, 'sandbox') : null
  const own = sandbox === null ? undefined : asciiLowercase(sandbox).split(/[\t\n\f\r ]+/)
  const inherited = element === 0 ? R.auxiliary!.sandbox : parent.sandbox
  const sandboxFlags = inherited === undefined ? own : (own?.filter((token) => inherited.includes(token)) ?? inherited)
  const inherits = url === 'about:srcdoc' || /^about:blank(?:[?#]|$)/.test(url)
  const origin = new URL(url).origin
  const { text: html, encoding } =
    typeof body === 'string'
      ? { text: body, encoding: navigation.encoding ?? 'UTF-8' }
      : decode(
          body,
          contentType,
          XML_TYPES.test(contentType),
          origin !== 'null' && origin === new URL(parent.url).origin ? parent.encoding : undefined,
        )
  const essence = contentType.split(';')[0].trim().toLowerCase()
  const plain = essence.startsWith('text/') && essence !== 'text/html' && !XML_TYPES.test(essence)
  const media = /^(image|video|audio)\//.test(essence) && !XML_TYPES.test(essence)
  const parsed = XML_TYPES.test(contentType) ? binding.parseXml(html) : undefined
  const xml = parsed !== undefined
  const document = typeof parsed === 'number' ? parsed : binding.createDocument(xml)
  registerDocument(
    R,
    document,
    {
      url,
      contentType: xml ? contentType : plain || media ? essence : 'text/html',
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
  R.runScripts =
    (R.frame?.parent.runScripts ?? R.auxiliary!.runScripts) &&
    (sandboxFlags === undefined || sandboxFlags.includes('allow-scripts'))
  windowOf(R).document = document
  const scripting = R.runScripts && (element === 0 || frameAllowsScripts(element))
  binding.setScripting(document, scripting)
  binding.setDeclarativeShadowRoots(document, true)
  if (element === 0) {
    const runtime = windowOf(R).runtime as { innerWidth: number; innerHeight: number }
    binding.setViewport(document, runtime.innerWidth, runtime.innerHeight, ...screenSize(R))
  } else if (isEmbedding(element)) {
    const natural = essence === 'image/svg+xml' && typeof body !== 'string' ? svgNatural(body) : null
    binding.setImageSize(element, [
      natural?.width ?? Number.NaN,
      natural?.height ?? Number.NaN,
      natural?.ratio ?? Number.NaN,
    ])
  }
  if (element !== 0) {
    resizeFrame(R)
  }
  if (typeof parsed === 'string') {
    appendParserError(R, document, parsed)
  }
  if (navigation.refresh !== undefined) {
    hooks.declarativeRefresh(document, navigation.refresh, false)
  }
  if (!xml) {
    const source = url.replaceAll('&', '&amp;').replaceAll('"', '&quot;')
    startParser(
      document,
      plain
        ? `<pre>\n${html.replaceAll('&', '&amp;').replaceAll('<', '&lt;')}</pre>`
        : media
          ? essence.startsWith('image/')
            ? `<body style="margin: 0px"><img src="${source}"></body>`
            : `<body><video controls autoplay name="media"><source src="${source}" type="${essence}"></video></body>`
          : html,
      scripting,
      false,
      navigation.encoding === undefined,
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
    for (const child of frames.values()) {
      if (child.frame!.parent === R && !windowOf(child).closed) {
        resizeFrame(child, notify)
      }
    }
  }
}

const documentBlobs = new WeakMap<object, HostBlob>()

function blobEntry(R: Realm, url: URL): HostBlob | undefined {
  if (url.protocol !== 'blob:') {
    return undefined
  }
  const state = documentState(R.document)
  return resolveObjectURL(url.href) ?? (state.url === url.href ? documentBlobs.get(state) : undefined)
}

function loadFrame(
  R: Realm,
  url: URL,
  request: FormRequest | undefined,
  initiator?: number,
  entry = blobEntry(R, url),
): void {
  const frame = (R.frame ?? R.auxiliary)!
  const element = R.frame?.element ?? 0
  const failed = (): void => {
    if (R.frame !== undefined) {
      fire(R.frame.parent, wrap(element)!, 'error')
    }
  }
  const navigation = (frame.navigation = (frame.navigation ?? 0) + 1)
  const current = (): boolean => frame.navigation === navigation
  if (!/^about:blank(?:[?#]|$)/.test(documentState(R.document).url)) {
    fire(R, R.global, 'beforeunload', { cancelable: true }, IFACE.BeforeUnloadEvent)
  }
  if (url.protocol === 'data:') {
    const decoded = decodeDataUrl(url.href)
    navigateFrame(R, url.href, decoded?.bytes ?? '', decoded?.type, { initiator })
    return
  }
  if (entry !== undefined && request === undefined) {
    void entry.arrayBuffer().then((buffer) => {
      if (current()) {
        navigateFrame(R, url.href, new Uint8Array(buffer), entry.type === '' ? undefined : entry.type, { initiator })
        documentBlobs.set(documentState(R.document), entry)
      }
    })
    return
  }
  if (request !== undefined) {
    const source = initiator ?? (element === 0 ? R.auxiliary!.creator : ownerDocumentOf(element))
    const signal = R.requests.signal
    void fetchNetwork(
      R,
      url.href,
      {
        headers: { 'content-type': request.contentType },
        method: 'POST',
        body: request.body,
        mode: 'navigate',
        credentials: 'include',
        origin: documentOrigin(source),
      },
      signal,
    ).then(
      (result) => {
        if (result === null || signal.aborted || !current()) {
          if (result !== null) {
            cancelBody(result.body)
          } else if (!signal.aborted) {
            failed()
          }
          return
        }
        const final = result.urls?.at(-1) ?? url.href
        navigateFrame(R, final, result.body, resourceHeader(result, 'content-type') ?? frameContentType(final), {
          initiator,
        })
      },
      () => signal.aborted || failed(),
    )
    return
  }
  if (R.fetchResource === undefined) {
    navigateFrame(R, url.href, R.loadBinary?.(url.href) ?? R.loadResource?.(url.href) ?? '', undefined, { initiator })
    return
  }
  const signal = R.requests.signal
  void R.fetchStream!(url.href, element === 0 ? null : wrap(element), signal, { headers: {}, mode: 'navigate' }).then(
    (result) => {
      if (signal.aborted || !current()) {
        if (result !== null) {
          cancelBody(result.body)
        }
        return
      }
      if (/^[\t ]*attachment/i.test(resourceHeader(result, 'content-disposition') ?? '')) {
        if (documentState(R.document).sandbox?.includes('allow-downloads') === false) {
          cancelBody(result!.body)
        } else {
          void readBody(result!.body).catch(() => {})
        }
        frame.release?.()
        return
      }
      const final = result?.urls?.at(-1) ?? url.href
      navigateFrame(R, final, result?.body ?? '', result?.contentType ?? frameContentType(final), {
        initiator,
        refresh: resourceHeader(result, 'refresh'),
      })
    },
    () => {
      if (!signal.aborted) {
        failed()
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

const isAncestorRealm = (ancestor: Realm, R: Realm): boolean => {
  for (let current = R.frame?.parent; current !== undefined; current = current.frame?.parent) {
    if (current === ancestor) {
      return true
    }
  }
  return false
}

hooks.allowedToNavigate = (source, target) => {
  const flags = documentState(source.document).sandbox
  if (flags === undefined || source === target || isAncestorRealm(source, target)) {
    return true
  }
  if (target.frame === undefined && isAncestorRealm(target, source)) {
    return (
      flags.includes('allow-top-navigation') ||
      (flags.includes('allow-top-navigation-by-user-activation') && hasTransientActivation(source))
    )
  }
  return target.auxiliary?.navigator === source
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
  for (const popup of auxiliaries) {
    if (windowOf(popup).closed) {
      auxiliaries.delete(popup)
    } else if (windowOf(popup).name === target) {
      return popup
    }
  }
  return null
}

const auxiliaries = new Set<Realm>()

function openAuxiliary(R: Realm, target: string, noopener: boolean): Realm | null {
  const flags = documentState(R.document).sandbox
  if (flags !== undefined && !flags.includes('allow-popups')) {
    return null
  }
  if (hasTransientActivation(R)) {
    consumeUserActivation(R)
  }
  const top = topRealm(R)
  const runtime = windowOf(top).runtime as { innerWidth: number; innerHeight: number; userAgent: string }
  const runScripts = top.auxiliary?.runScripts ?? top.runScripts
  const window = openWindow(
    {
      width: runtime.innerWidth,
      height: runtime.innerHeight,
      isolated: true,
      loadResource: R.loadResource,
      loadBinary: R.loadBinary,
      fetchResource: R.fetcher,
      fetchNetwork: R.fetchNetwork,
      openSocket: R.openSocket,
      loadSubresources: R.loadSubresources,
      storageQuota: R.storageQuota,
      cookies: R.cookies,
      onError: R.onError,
      onCSSError: R.onCSSError,
      visual: R.visual,
      userAgent: runtime.userAgent,
      onNotImplemented: R.notImplemented,
      console: Reflect.get(R.global, 'console') as Console,
      fonts: R.fonts,
    },
    undefined,
    false,
  )
  const popup = EventTargetStateImpl.state(Platform.unwrap(window) as WindowImpl).realm
  popup.runScripts = runScripts
  const sandbox = flags?.includes('allow-popups-to-escape-sandbox') === false ? flags : undefined
  popup.auxiliary = { creator: R.document, navigator: R, runScripts, sandbox }
  const state = windowOf(popup)
  state.name = target.toLowerCase() === '_blank' ? '' : target
  state.opener = noopener ? null : R.global
  Object.assign(documentState(popup.document), {
    referrer: documentState(R.document).url,
    aboutBaseURL: baseURL(R.document),
    origin: sandbox !== undefined && !sandbox.includes('allow-same-origin') ? 'about:blank' : originOf(R.document),
    sandbox,
  })
  syncDocumentBase(popup.document)
  top.children.push(popup)
  auxiliaries.add(popup)
  return popup
}

function navigateRealm(R: Realm, navigable: Realm, url: string, request?: FormRequest): void {
  const host = navigable.frame ?? navigable.auxiliary
  if (host === undefined) {
    R.notImplemented?.('navigating a top-level window')
    return
  }
  const parent = navigable.frame?.parent ?? navigable
  if (url.startsWith('javascript:')) {
    const navigation = host.navigation
    hooks.setTimeout(parent, () => navigateToJavaScriptURL(navigable, new URL(url), false, navigation), 0)
  } else if (parent.loadSubresources || url.startsWith('data:')) {
    host.release?.()
    loadFrame(navigable, new URL(url), request)
  }
}

function navigateNew(R: Realm, target: string, url: string, noopener: boolean, request?: FormRequest): Realm | null {
  const popup = openAuxiliary(R, target, noopener)
  if (popup !== null && url !== '' && !/^about:blank(?:[?#]|$)/.test(url)) {
    navigateRealm(R, popup, url, request)
  }
  return popup
}

hooks.navigateForm = (document, target, url, request, noopener = false) => {
  const R = documentRealms[document]
  if (R === undefined || !isActive(R, document)) {
    return
  }
  const navigable = chooseNavigable(R, target)
  if (navigable === null) {
    navigateNew(R, target, url, noopener, request)
  } else if (hooks.allowedToNavigate(R, navigable)) {
    navigateRealm(R, navigable, url, request)
  }
}

hooks.navigateDocument = (document, url) => {
  const R = documentRealms[document]
  if (isActive(R, document)) {
    navigateRealm(R, R, url)
  }
}

hooks.followHyperlink = (document, target, url, noopener) => {
  const R = documentRealms[document]
  if (!isActive(R, document)) {
    return
  }
  const navigable = chooseNavigable(R, target)
  if (navigable === null) {
    navigateNew(R, target, url, noopener)
  } else if (hooks.allowedToNavigate(R, navigable)) {
    Reflect.set(Reflect.get(windowObject(navigable.window!), 'location') as object, 'href', url)
  }
}

function booleanFeature(value: string | undefined): boolean {
  if (value === undefined) {
    return false
  }
  if (value === '' || value === 'yes' || value === 'true') {
    return true
  }
  const number = Number.parseInt(value, 10)
  return Number.isFinite(number) && number !== 0
}

hooks.openWindow = (R, url, target, features) => {
  const tokens = new Map<string, string>()
  for (const token of features.split(/[\t\n\f\r ,]+/)) {
    const [name, ...value] = token.split('=')
    if (name !== '') {
      tokens.set(asciiLowercase(name), value.join('=').trim().toLowerCase())
    }
  }
  const noopener = booleanFeature(tokens.get('noopener')) || booleanFeature(tokens.get('noreferrer'))
  const existing = chooseNavigable(R, target)
  if (existing !== null) {
    if (url !== '' && hooks.allowedToNavigate(R, existing)) {
      navigateRealm(R, existing, url)
    }
    return noopener ? null : existing.global
  }
  const popup = navigateNew(R, target, url, noopener)
  return popup === null || noopener ? null : popup.global
}

hooks.downloadHyperlink = (document, url) => {
  const R = documentRealms[document]
  const sandbox = documentState(document).sandbox
  if (isActive(R, document) && (sandbox === undefined || sandbox.includes('allow-downloads'))) {
    void R.fetchResource?.(url, null, R.requests.signal).catch(() => null)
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
  const withoutFragment = (href: string): string => href.split('#')[0]
  for (
    let ancestor: Realm | undefined = url?.protocol === 'about:' ? undefined : parent;
    url !== null && ancestor !== undefined;
    ancestor = ancestor.frame?.parent
  ) {
    if (withoutFragment(documentState(ancestor.document).url) === withoutFragment(url.href)) {
      return
    }
  }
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
  const entry = url.protocol === 'blob:' ? resolveObjectURL(url.href) : undefined
  const load = (): void => {
    if (frame.navigation === navigation) {
      loadFrame(R, url, undefined, undefined, entry)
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
  const host = (R.frame ?? R.auxiliary)!
  try {
    if (windowOf(R).closed || host.navigation !== navigation) {
      return
    }
    const result =
      R.context === undefined || !R.runScripts
        ? undefined
        : runScript(R, percentDecodeText(url.href.slice('javascript:'.length)), url.href)
    if (typeof result === 'string' && !windowOf(R).closed && host.navigation === navigation) {
      navigateFrame(R, documentState(R.document).url, result, 'text/html')
    } else if (initial && !windowOf(R).closed && R.frame !== undefined) {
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
      fetchResource: parent.fetcher,
      fetchNetwork: parent.fetchNetwork,
      openSocket: parent.openSocket,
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
  syncDocumentBase(R.document)
  return R
}

const frameList = (R: Realm): Realm[] =>
  R.children.length === 0
    ? []
    : Array.from(binding.querySelectorAll(R.document, 'iframe,frame,object,embed') ?? [])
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

interface Embedding {
  token: number
  shows?: 'loading' | 'navigable' | 'image' | 'fallback' | 'nothing'
}

interface EmbeddedResource {
  body: Uint8Array
  contentType?: string
  url: string
  status?: number
}

const embeddings = new Map<number, Embedding>()

const isEmbedding = (element: number): boolean =>
  elementLocalName(element) === 'object' || elementLocalName(element) === 'embed'

function closeFrame(element: number, touched: Set<Realm>): void {
  const child = frames.get(element)
  if (child === undefined) {
    return
  }
  frames.delete(element)
  closeWindow(windowOf(child))
  touched.add(child.frame!.parent)
  for (const [nested, realm] of frames) {
    if (realm.frame!.parent === child) {
      closeFrame(nested, touched)
    }
  }
}

function blockedByAncestor(element: number): boolean {
  for (let node = parentOf(element); node !== 0 && kindOf(node) === ELEMENT_NODE; node = parentOf(node)) {
    const name = namespaceOf(node) === NS_HTML ? elementLocalName(node) : ''
    if (name === 'audio' || name === 'video' || (name === 'object' && embeddings.get(node)?.shows !== 'fallback')) {
      return true
    }
  }
  return false
}

function queueEmbedding(element: number): void {
  const state = embeddings.get(element)
  const document = ownerDocumentOf(element)
  const R = documentRealms[document]
  if (state === undefined || !isActive(R, document)) {
    return
  }
  const token = ++state.token
  const release = delayLoad(document)
  hooks.setTimeout(
    R,
    () => {
      if (state.token === token && embeddings.get(element) === state && isActive(R, document)) {
        ;(elementLocalName(element) === 'object' ? determineObject : setUpEmbed)(R, element, state, token)
      }
      release()
    },
    0,
  )
}

function represent(R: Realm, element: number, state: Embedding, shows: NonNullable<Embedding['shows']>): void {
  const fallback = state.shows === 'fallback'
  state.shows = shows
  if (shows !== 'navigable' && (shows !== 'loading' || elementLocalName(element) === 'object')) {
    const touched = new Set<Realm>()
    closeFrame(element, touched)
    touched.forEach(refreshFrameIndices)
  }
  if (shows === 'fallback' || shows === 'nothing') {
    binding.setImageSize(element, null)
  }
  if (elementLocalName(element) === 'object' && fallback !== (shows === 'fallback')) {
    forEachDescendant(element, (id) => {
      if (embeddings.has(id)) {
        queueEmbedding(id)
      }
      return false
    })
  }
}

async function fetchEmbedded(R: Realm, element: number, url: URL): Promise<EmbeddedResource | null> {
  if (url.protocol === 'about:') {
    return url.href === 'about:blank' ? { body: new Uint8Array(), contentType: 'text/html', url: url.href } : null
  }
  if (url.protocol === 'data:') {
    const decoded = decodeDataUrl(url.href)
    return decoded === null ? null : { body: decoded.bytes, contentType: decoded.type, url: url.href }
  }
  if (url.protocol === 'javascript:' || !R.loadSubresources) {
    return null
  }
  if (R.fetchResource === undefined) {
    const bytes = R.loadBinary?.(url.href) ?? R.loadResource?.(url.href) ?? null
    return bytes === null
      ? null
      : { body: typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes, url: url.href }
  }
  const result = await R.fetchResource(url.href, wrap(element), R.requests.signal).catch(() => null)
  if (result === null || result instanceof Uint8Array) {
    return result === null ? null : { body: result, url: url.href }
  }
  return {
    body: result.body,
    contentType: result.contentType,
    url: result.urls?.at(-1) ?? url.href,
    status: result.status,
  }
}

const IMAGE_SIGNATURES: [string, number[]][] = [
  ['image/png', [0x89, 0x50, 0x4e, 0x47]],
  ['image/gif', [0x47, 0x49, 0x46, 0x38]],
  ['image/jpeg', [0xff, 0xd8, 0xff]],
  ['image/bmp', [0x42, 0x4d]],
  ['image/x-icon', [0x00, 0x00, 0x01, 0x00]],
]

function sniffType(body: Uint8Array): string {
  const ascii = (start: number, end: number): string => String.fromCharCode(...body.subarray(start, end))
  for (const [type, signature] of IMAGE_SIGNATURES) {
    if (signature.every((byte, index) => body[index] === byte)) {
      return type
    }
  }
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') {
    return 'image/webp'
  }
  const text = asciiLowercase(ascii(0, 512).replace(/^[\t\n\f\r ]+/, ''))
  if (/^<(!doctype html|html|head|script|iframe|h1|div|font|table|a|style|title|b|body|br|p|!--)[ >]/.test(text)) {
    return 'text/html'
  }
  if (text.startsWith('<?xml')) {
    return 'text/xml'
  }
  return body.some((byte) => byte < 0x09 || byte === 0x0b || (byte > 0x0d && byte < 0x20 && byte !== 0x1b))
    ? 'application/octet-stream'
    : 'text/plain'
}

const essenceOf = (type: string): string => asciiLowercase(type.split(';')[0].trim())

function objectType(element: number, resource: EmbeddedResource): string | null {
  const attribute = getAttributeValue(element, 'type')
  if (resource.contentType !== undefined && resource.contentType !== '') {
    const essence = essenceOf(resource.contentType)
    const binary =
      essence === 'application/octet-stream' || (essence === 'text/plain' && sniffType(resource.body) !== 'text/plain')
    if (!binary) {
      return resource.contentType
    }
    return attribute !== null && essenceOf(attribute).startsWith('image/') && !XML_TYPES.test(essenceOf(attribute))
      ? attribute
      : null
  }
  const tentative = attribute ?? sniffType(resource.body)
  return essenceOf(tentative) === 'application/octet-stream' ? null : tentative
}

const NAVIGABLE_TYPES =
  /^(text\/[!#$%&'*+.^_`|~0-9a-z-]+|application\/(xhtml\+xml|xml|json|[a-z0-9.+-]*\+xml)|image\/svg\+xml)$/

function navigateEmbedded(R: Realm, element: number, state: Embedding, resource: EmbeddedResource, type: string): void {
  let child = frames.get(element)
  if (child === undefined || windowOf(child).closed) {
    child = openFrame(R, element)
    frames.set(element, child)
    refreshFrameIndices(R)
    resizeFrame(child)
  }
  represent(R, element, state, 'navigable')
  if (/^about:blank(?:[?#]|$)/.test(resource.url)) {
    binding.setImageSize(element, [Number.NaN, Number.NaN, Number.NaN])
    const token = state.token
    hooks.setTimeout(R, () => state.token === token && fire(R, wrap(element)!, 'load'), 0)
    return
  }
  const frame = child.frame!
  frame.navigation = (frame.navigation ?? 0) + 1
  delayParentLoad(child, element)
  navigateFrame(child, resource.url, resource.body, type)
}

function determineObject(R: Realm, element: number, state: Embedding, token: number): void {
  const data = getAttributeValue(element, 'data')
  if (
    (read(element, KIND) & CONNECTED) === 0 ||
    data === null ||
    data === '' ||
    blockedByAncestor(element) ||
    !isBeingRendered(element)
  ) {
    represent(R, element, state, 'fallback')
    return
  }
  const url = parseURL(ownerDocumentOf(element), data)
  if (url === null) {
    fire(R, wrap(element)!, 'error')
    represent(R, element, state, 'fallback')
    return
  }
  represent(R, element, state, 'loading')
  const release = delayLoad(ownerDocumentOf(element))
  void fetchEmbedded(R, element, url).then((resource) => {
    try {
      if (state.token !== token || embeddings.get(element) !== state) {
        return
      }
      if (resource === null || (resource.status !== undefined && (resource.status < 200 || resource.status > 299))) {
        fire(R, wrap(element)!, 'error')
        represent(R, element, state, 'fallback')
        return
      }
      const type = objectType(element, resource)
      const essence = type === null ? '' : essenceOf(type)
      if (essence.startsWith('image/') && !XML_TYPES.test(essence)) {
        const decoded = binding.imageDecode(resource.body)
        if (decoded.length < 3) {
          represent(R, element, state, 'fallback')
          return
        }
        binding.imageRelease(decoded[0])
        represent(R, element, state, 'image')
        binding.setImageSize(element, [decoded[1], decoded[2], decoded[2] > 0 ? decoded[1] / decoded[2] : Number.NaN])
        hooks.setTimeout(R, () => state.token === token && fire(R, wrap(element)!, 'load'), 0)
      } else if (type !== null && NAVIGABLE_TYPES.test(essence)) {
        navigateEmbedded(R, element, state, resource, type)
      } else {
        represent(R, element, state, 'fallback')
      }
    } finally {
      release()
    }
  })
}

function setUpEmbed(R: Realm, element: number, state: Embedding, token: number): void {
  const src = getAttributeValue(element, 'src')
  const type = getAttributeValue(element, 'type')
  if (
    (read(element, KIND) & CONNECTED) === 0 ||
    src === null ||
    src === '' ||
    blockedByAncestor(element) ||
    !isBeingRendered(element)
  ) {
    represent(R, element, state, 'nothing')
    return
  }
  const url = parseURL(ownerDocumentOf(element), src)
  if (url === null || url.protocol === 'javascript:') {
    return
  }
  const release = delayLoad(ownerDocumentOf(element))
  void fetchEmbedded(R, element, url).then((resource) => {
    try {
      if (state.token !== token || embeddings.get(element) !== state) {
        return
      }
      if (resource === null) {
        fire(R, wrap(element)!, 'load')
        return
      }
      navigateEmbedded(R, element, state, resource, type ?? resource.contentType ?? sniffType(resource.body))
    } finally {
      release()
    }
  })
}

hooks.reconcileFrames = () => {
  const version = framesVersion()
  if (version === seenFrames) {
    return
  }
  seenFrames = version
  const touched = new Set<Realm>()
  for (const element of binding.takeRemovedFrames()) {
    closeFrame(element, touched)
    if (embeddings.delete(element)) {
      binding.setImageSize(element, null)
    }
  }
  const connected = new Set(binding.connectedFrames())
  const opened: Realm[] = []
  for (const element of frames.keys()) {
    if (!connected.has(element)) {
      closeFrame(element, touched)
    }
  }
  for (const element of connected) {
    const document = ownerDocumentOf(element)
    const parent = documentRealms[document]
    if (isEmbedding(element)) {
      if (!embeddings.has(element) && namespaceOf(element) === NS_HTML && isActive(parent, document)) {
        embeddings.set(element, { token: 0 })
        queueEmbedding(element)
      }
      continue
    }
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
  if (embeddings.has(element)) {
    queueEmbedding(element)
    return
  }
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
  for (const element of embeddings.keys()) {
    if (documentRealms[ownerDocumentOf(element)] === R) {
      embeddings.delete(element)
    }
  }
  auxiliaries.delete(R)
}

hooks.frames = frameList

function scheduleRelease(state: WindowState): void {
  if (state.released !== true) {
    state.released = true
    setImmediate(() => releaseRealm(state.realm))
  }
}

onWindowClosed((R) => {
  if (R.frame === undefined && R.auxiliary === undefined) {
    scheduleRelease(windowOf(R))
  }
})

const collectable = new Map<number, Realm>()

onDocumentsReleased((documents) => {
  for (const document of documents) {
    const R = collectable.get(document)
    if (R !== undefined) {
      collectable.delete(document)
      R.document = 0
      windowOf(R).document = 0
      closeWindow(windowOf(R))
    }
  }
})

const SELF = new Set<PropertyKey>(['window', 'self', 'globalThis', 'frames'])

export function createCollectableWindow(options: WindowOptions): Window & typeof globalThis {
  const window = openWindow(options, undefined, true, false)
  const R = EventTargetStateImpl.state(Platform.unwrap(window) as WindowImpl).realm
  const document = wrap(R.document)
  collectable.set(R.document, R)
  const methods = new WeakMap<Function, Function>()
  const view: object = new Proxy(window, {
    get(target, key) {
      if (key === 'document') {
        return document
      }
      if (SELF.has(key)) {
        return view
      }
      const value: unknown = Reflect.get(target, key, target)
      if (typeof value !== 'function' || (typeof key === 'string' && /^[A-Z]/.test(key))) {
        return value
      }
      let bound = methods.get(value)
      if (bound === undefined) {
        bound = value.bind(target) as Function
        methods.set(value, bound)
      }
      return bound
    },
    set: (target, key, value) => Reflect.set(target, key, value, target),
  })
  return view as Window & typeof globalThis
}

export function closeChamdomWindow(window: object): void {
  const target = Platform.unwrap(window)
  if (target instanceof WindowImpl) {
    const state = EventTargetStateImpl.state(target)
    closeWindow(state)
    scheduleRelease(state)
  }
}

export type { Realm }
