import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import { extname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { inspect } from 'node:util'
import vm from 'node:vm'

import * as toughCookie from 'tough-cookie'

import { documentState } from '../impl/document.ts'
import { toBytes } from '../encoding.ts'
import { type CookieAccess, fetchFollowingRedirects } from '../redirects.ts'
import { binding, isXMLDocument } from '../native.ts'
import type { Realm } from '../realm.ts'
import { documentRealms, nodeId } from '../wrap.ts'
import { createWindow, type WindowOptions } from '../window.ts'

export class CookieJar extends toughCookie.CookieJar {
  constructor(store?: toughCookie.Store | null, options?: toughCookie.CreateCookieJarOptions) {
    super(store ?? undefined, { looseMode: true, ...options })
  }
}

interface JSDOMError extends Error {
  type: string
  cause?: unknown
  url?: string
}

function jsdomError(type: string, message: string, extra: Record<string, unknown> = {}): JSDOMError {
  return Object.assign(new Error(message), { type, ...extra }) as JSDOMError
}

function uncaught(error: unknown): JSDOMError {
  const value = error as Error | null | undefined
  const text =
    value?.name && value.message !== undefined && value.stack ? `[${value.name}: ${value.message}]` : inspect(error)
  return jsdomError('unhandled-exception', `Uncaught ${text}`, { cause: error })
}

export class VirtualConsole extends EventEmitter {
  constructor() {
    super()
    this.on('error', () => {})
  }

  forwardTo(anyConsole: Console, { jsdomErrors }: { jsdomErrors?: 'none' | string[] } = {}): this {
    for (const method of Object.keys(anyConsole) as (keyof Console)[]) {
      const value = anyConsole[method]
      if (typeof value === 'function') {
        this.on(method, (...args: unknown[]) => Reflect.apply(value, anyConsole, args))
      }
    }
    const forward = (error: JSDOMError): void => {
      if (error.type === 'unhandled-exception') {
        anyConsole.error((error.cause as Error | undefined)?.stack)
      } else {
        anyConsole.error(error.message)
      }
    }
    if (jsdomErrors === undefined) {
      this.on('jsdomError', forward)
    } else if (Array.isArray(jsdomErrors)) {
      this.on('jsdomError', (error: JSDOMError) => {
        if (jsdomErrors.includes(error.type)) {
          forward(error)
        }
      })
    } else if (jsdomErrors !== 'none') {
      throw new TypeError('Invalid jsdomErrors option')
    }
    return this
  }
}

const CONSOLE_METHODS = [
  'assert',
  'clear',
  'count',
  'countReset',
  'debug',
  'dir',
  'dirxml',
  'error',
  'group',
  'groupCollapsed',
  'groupEnd',
  'info',
  'log',
  'table',
  'time',
  'timeEnd',
  'timeLog',
  'trace',
  'warn',
] as const

function consoleFor(virtualConsole: VirtualConsole): Console {
  const target: Record<string, unknown> = {}
  for (const method of CONSOLE_METHODS) {
    target[method] = (...args: unknown[]) => virtualConsole.emit(method, ...args)
  }
  return target as unknown as Console
}

const jarAccess = (jar: CookieJar): CookieAccess => ({
  get: (url) => jar.getCookieStringSync(url),
  set: (url, value) => {
    jar.setCookieSync(value, url, { ignoreError: true })
  },
})

const kCallback = Symbol('requestInterceptor')

type InterceptorCallback = (request: Request, context: { element: Element | null }) => unknown

interface ResourceOptions {
  userAgent?: string
  dispatcher?: { compose?: (...interceptors: unknown[]) => unknown }
  interceptors?: unknown[]
}

const DEFAULT_USER_AGENT = `Mozilla/5.0 (${process.platform || 'unknown OS'}) AppleWebKit/537.36 (KHTML, like Gecko) jsdom/30.1.3`

function resourceFetcher(
  resources: ResourceOptions,
  cookieJar: CookieJar,
  virtualConsole: VirtualConsole,
  referrer: () => string,
): (url: string, element: object | null, signal: AbortSignal) => Promise<Uint8Array | null> {
  const interceptors = resources.interceptors ?? []
  const callbacks = interceptors.filter(
    (interceptor): interceptor is { [kCallback]: InterceptorCallback } =>
      typeof interceptor === 'function' && kCallback in interceptor,
  )
  const transport = interceptors.filter((interceptor) => !callbacks.includes(interceptor as never))
  const dispatcher =
    transport.length > 0 && resources.dispatcher?.compose !== undefined
      ? resources.dispatcher.compose(...transport)
      : resources.dispatcher
  const userAgent = resources.userAgent ?? DEFAULT_USER_AGENT
  return async (url, element, signal) => {
    try {
      const headers: Record<string, string> = { 'User-Agent': userAgent, Accept: '*/*' }
      if (referrer() !== '') {
        headers.Referer = referrer()
      }
      let response: Response | undefined
      for (const callback of callbacks) {
        const result = await callback[kCallback](new Request(url, { headers, signal }), {
          element: element as Element | null,
        })
        if (result instanceof Response) {
          response = result
          break
        }
      }
      if (response === undefined && url.startsWith('file:')) {
        return new Uint8Array(await readFile(fileURLToPath(url)))
      }
      if (response === undefined) {
        response = await fetchFollowingRedirects(
          url,
          { headers, signal, ...(dispatcher === undefined ? {} : { dispatcher }) } as RequestInit,
          /^https?:/.test(url) ? jarAccess(cookieJar) : undefined,
        )
      }
      const frame = element !== null && /^i?frame$/.test((element as Element).localName)
      if (!response.ok && response.type !== 'opaque' && !frame) {
        throw new Error(`Resource was not loaded. Status: ${response.status}`)
      }
      return new Uint8Array(await response.arrayBuffer())
    } catch (cause) {
      if (element !== null && !signal.aborted) {
        const name = (element as Element).localName
        virtualConsole.emit(
          'jsdomError',
          jsdomError('resource-loading', `Could not load ${name}: "${url}"`, { cause, url }),
        )
      }
      return null
    }
  }
}

export interface ConstructorOptions {
  url?: string
  referrer?: string
  contentType?: string
  includeNodeLocations?: boolean
  storageQuota?: number
  runScripts?: 'dangerously' | 'outside-only'
  resources?: 'usable' | ResourceOptions
  virtualConsole?: VirtualConsole
  cookieJar?: CookieJar
  pretendToBeVisual?: boolean
  beforeParse?: (window: Window & typeof globalThis) => void
}

const HTML_TYPES = new Set(['text/html'])
const XML_TYPE = /^(application|text)\/([a-z0-9.+-]*\+)?xml$|^image\/svg\+xml$/i

function essence(contentType: string): string {
  return contentType.split(';')[0].trim().toLowerCase()
}

const realmOfWindow = (window: object): Realm | undefined => {
  const document = nodeId((window as { document: object }).document)
  return documentRealms[document]
}

const kWindow = Symbol('window')
const kOptions = Symbol('options')
let sharedFragmentDocument: Document | undefined

export class JSDOM {
  [kWindow]: Window & typeof globalThis;
  [kOptions]: { virtualConsole: VirtualConsole; cookieJar: CookieJar; includeNodeLocations: boolean }

  constructor(input: unknown = '', options: ConstructorOptions = {}) {
    const contentType = options.contentType === undefined ? 'text/html' : String(options.contentType)
    const type = essence(contentType)
    const xml = XML_TYPE.test(type)
    if (!HTML_TYPES.has(type) && !xml) {
      throw new RangeError(`The given content type of "${contentType}" was not a HTML or XML content type`)
    }
    const url = options.url === undefined ? 'about:blank' : new URL(options.url).href
    const referrer = options.referrer === undefined ? '' : new URL(options.referrer).href
    const includeNodeLocations = Boolean(options.includeNodeLocations)
    if (includeNodeLocations && xml) {
      throw new TypeError('Cannot set includeNodeLocations to true with an XML content type')
    }
    const cookieJar = options.cookieJar ?? new CookieJar()
    const virtualConsole = options.virtualConsole ?? new VirtualConsole().forwardTo(console)
    if (!(virtualConsole instanceof VirtualConsole)) {
      throw new TypeError('virtualConsole must be an instance of VirtualConsole')
    }
    if (
      options.resources !== undefined &&
      options.resources !== 'usable' &&
      (typeof options.resources !== 'object' || options.resources === null)
    ) {
      throw new TypeError('resources must be undefined, "usable", or an object')
    }
    const runScripts = options.runScripts === undefined ? undefined : String(options.runScripts)
    if (runScripts !== undefined && runScripts !== 'dangerously' && runScripts !== 'outside-only') {
      throw new RangeError('runScripts must be undefined, "dangerously", or "outside-only"')
    }
    const pretendToBeVisual = Boolean(options.pretendToBeVisual)
    const windowOptions: WindowOptions = {
      url,
      referrer,
      html: toBytes(input) ?? String(input),
      contentType,
      isolated: runScripts !== undefined,
      runScripts: runScripts === 'dangerously',
      console: consoleFor(virtualConsole),
      cookies: {
        get: (target, http) => cookieJar.getCookieStringSync(target, { http: http === true }),
        set: (target, value, http) => {
          try {
            cookieJar.setCookieSync(value, target, { http: http === true, ignoreError: true })
          } catch {}
        },
      },
      loadSubresources: options.resources !== undefined,
      storageQuota: options.storageQuota === undefined ? undefined : Number(options.storageQuota),
      fetchResource:
        options.resources === undefined
          ? undefined
          : resourceFetcher(
              options.resources === 'usable' ? {} : options.resources,
              cookieJar,
              virtualConsole,
              () => this[kWindow]?.document.URL ?? '',
            ),
      userAgent:
        typeof options.resources === 'object' && options.resources.userAgent !== undefined
          ? options.resources.userAgent
          : DEFAULT_USER_AGENT,
      onError: (error) => virtualConsole.emit('jsdomError', uncaught(error)),
      onCSSError: (error) =>
        virtualConsole.emit(
          'jsdomError',
          'sheetText' in error
            ? jsdomError('css-parsing', 'Could not parse CSS stylesheet', error)
            : jsdomError(
                'resource-loading',
                `Could not parse CSS @import URL "${error.url}" relative to base URL "${error.base}"`,
                { url: error.url, cause: error.cause },
              ),
        ),
      onNotImplemented: (message) =>
        virtualConsole.emit('jsdomError', jsdomError('not-implemented', `Not implemented: ${message}`)),
      visual: pretendToBeVisual,
      locations: includeNodeLocations,
      beforeLoad: (window) => options.beforeParse?.(window),
    }
    this[kOptions] = { virtualConsole, cookieJar, includeNodeLocations }
    this[kWindow] = createWindow(windowOptions)
  }

  get window(): Window & typeof globalThis {
    return this[kWindow]
  }

  get virtualConsole(): VirtualConsole {
    return this[kOptions].virtualConsole
  }

  get cookieJar(): CookieJar {
    return this[kOptions].cookieJar
  }

  serialize(): string {
    const document = nodeId(this[kWindow].document)
    if (isXMLDocument(document)) {
      const result = binding.serializeXmlChildren(document, false)
      return typeof result === 'string' ? result : ''
    }
    return binding.innerHtml(document)
  }

  nodeLocation(node: Node): unknown {
    if (!this[kOptions].includeNodeLocations) {
      throw new Error('Location information was not saved for this jsdom. Use includeNodeLocations during creation.')
    }
    const location = binding.nodeLocation(nodeId(node))
    if (location == null) {
      return undefined
    }
    const attrs =
      location.attributes.length === 0
        ? undefined
        : Object.assign(Object.create(null), ...location.attributes.map(({ name, span }) => ({ [name]: span })))
    return {
      ...location.span,
      ...(attrs && { attrs }),
      ...(location.startTag && { startTag: { ...location.startTag, ...(attrs && { attrs }) } }),
      ...(location.endTag && { endTag: location.endTag }),
    }
  }

  getInternalVMContext(): vm.Context {
    const window = this[kWindow]
    if (!vm.isContext(window)) {
      throw new TypeError(
        'This jsdom was not configured to allow script running. Use the runScripts option during creation.',
      )
    }
    return window
  }

  reconfigure(settings: { windowTop?: unknown; url?: string }): void {
    const R = realmOfWindow(this[kWindow])
    if ('windowTop' in settings && R !== undefined) {
      R.top = { value: settings.windowTop }
    }
    if ('url' in settings) {
      let url: URL
      try {
        url = new URL(String(settings.url))
      } catch {
        throw new TypeError(`Could not parse "${settings.url}" as a URL`)
      }
      const document = nodeId(this[kWindow].document)
      documentState(document).url = url.href
    }
  }

  static fragment(html = ''): DocumentFragment {
    sharedFragmentDocument ??= new JSDOM().window.document
    const template = sharedFragmentDocument.createElement('template')
    template.innerHTML = html
    return template.content
  }

  static async fromFile(filename: string, options: ConstructorOptions = {}): Promise<JSDOM> {
    const normalized: ConstructorOptions = { ...options }
    if (normalized.contentType === undefined) {
      const extension = extname(filename)
      if (extension === '.xhtml' || extension === '.xht' || extension === '.xml') {
        normalized.contentType = 'application/xhtml+xml'
      }
    }
    normalized.url ??= pathToFileURL(resolve(filename)).href
    return new JSDOM(await readFile(filename), normalized)
  }

  static async fromURL(url: string, options: ConstructorOptions = {}): Promise<JSDOM> {
    if (options.url !== undefined) {
      throw new TypeError('Cannot supply a url option when using fromURL')
    }
    if (options.contentType !== undefined) {
      throw new TypeError('Cannot supply a contentType option when using fromURL')
    }
    const requested = new URL(url)
    const normalized: ConstructorOptions = { ...options }
    if (options.referrer !== undefined) {
      normalized.referrer = new URL(options.referrer).href
    }
    normalized.cookieJar ??= new CookieJar()
    const resources = typeof options.resources === 'object' ? options.resources : {}
    const headers: Record<string, string> = {
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en',
      'User-Agent': resources.userAgent ?? DEFAULT_USER_AGENT,
    }
    if (normalized.referrer !== undefined) {
      headers.Referer = normalized.referrer
    }
    const response = await fetchFollowingRedirects(
      requested.href,
      { headers, ...(resources.dispatcher === undefined ? {} : { dispatcher: resources.dispatcher }) } as RequestInit,
      jarAccess(normalized.cookieJar),
    )
    if (!response.ok) {
      throw new Error(`Resource was not loaded. Status: ${response.status}`)
    }
    const final = new URL(response.url)
    if (final.hash === '' && requested.hash !== '') {
      final.hash = requested.hash
    }
    return new JSDOM(new Uint8Array(await response.arrayBuffer()), {
      ...normalized,
      url: final.href,
      contentType: response.headers.get('content-type') ?? undefined,
    })
  }
}

export function requestInterceptor(callback: InterceptorCallback): (dispatch: unknown) => unknown {
  return Object.assign((dispatch: unknown) => dispatch, { [kCallback]: callback })
}

export { toughCookie }
