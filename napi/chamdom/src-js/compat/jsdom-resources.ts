import { resolveObjectURL } from 'node:buffer'
import { createReadStream } from 'node:fs'
import type { Socket } from 'node:net'
import { Readable, type Transform } from 'node:stream'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { fileURLToPath } from 'node:url'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'

import { decodeDataUrl } from '../impl/fetch.ts'
import type { SocketResponse } from '../impl/websocket.ts'
import {
  BAD_PORTS,
  type CookieStore,
  type RequestBody,
  type ResourceFetcher,
  type StreamedResource,
  requestCookies,
  storeCookies,
} from '../redirects.ts'

export type ResponseHeaders = Record<string, string | string[]>

export interface Controller {
  abort(reason?: unknown): void
  pause(): void
  resume(): void
  readonly paused: boolean
  readonly aborted: boolean
  readonly reason: unknown
}

export interface Handler {
  onRequestStart?(controller: Controller, context: unknown): void
  onRequestUpgrade?(controller: Controller, status: number, headers: ResponseHeaders, socket: Socket): void
  onResponseStart?(controller: Controller, status: number, headers: ResponseHeaders, statusText: string): void
  onResponseData?(controller: Controller, chunk: Uint8Array): void
  onResponseEnd?(controller: Controller, trailers: object): void
  onResponseError?(controller: Controller | null, error: unknown): void
}

export interface DispatchOptions {
  origin?: string
  path?: string
  method?: string
  headers?: Record<string, string>
  body?: unknown
  opaque?: { element?: object | null; url?: string }
  [option: string]: unknown
}

export type Dispatch = (options: DispatchOptions, handler: Handler) => boolean
export type Interceptor = (dispatch: Dispatch) => Dispatch

export interface Dispatcher {
  dispatch(options: DispatchOptions, handler: Handler): boolean
}

export interface Fetched {
  status: number
  statusText: string
  url: string
  headers: ResponseHeaders
  body: ReadableStream<Uint8Array>
}

const DECODERS: Record<string, () => Transform> = {
  gzip: createGunzip,
  'x-gzip': createGunzip,
  br: createBrotliDecompress,
  deflate: createInflate,
  compress: createInflate,
  'x-compress': createInflate,
}

export const first = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value

export const hasHeader = (headers: Record<string, string>, name: string): boolean =>
  Object.keys(headers).some((key) => key.toLowerCase() === name.toLowerCase())

function headersOf(headers: Headers): ResponseHeaders {
  const result: ResponseHeaders = Object.fromEntries(headers)
  const cookies = headers.getSetCookie()
  if (cookies.length > 0) {
    result['set-cookie'] = cookies
  }
  return result
}

function parseRawHeaders(raw: Buffer[]): ResponseHeaders {
  const headers: ResponseHeaders = {}
  for (let index = 0; index + 1 < raw.length; index += 2) {
    const name = raw[index].toString().toLowerCase()
    const value = raw[index + 1].toString()
    const existing = headers[name]
    headers[name] = existing === undefined ? value : [existing, value].flat()
  }
  return headers
}

function sendStream(
  handler: Handler,
  stream: Readable,
  status: number,
  statusText: string,
  headers: ResponseHeaders,
  context: object = {},
): void {
  const controller: Controller = {
    abort: (reason) => {
      stream.destroy(reason as Error)
    },
    pause: () => {
      stream.pause()
    },
    resume: () => {
      stream.resume()
    },
    get paused() {
      return stream.isPaused()
    },
    get aborted() {
      return stream.errored !== null
    },
    get reason() {
      return stream.errored
    },
  }
  const fail = (error: unknown): void => {
    stream.off('error', fail)
    stream.on('error', () => {})
    stream.destroy(error as Error)
    if (!stream.readableEnded) {
      handler.onResponseError?.(controller, error)
    }
  }
  stream
    .on('error', fail)
    .on('close', () => {
      if (stream.errored === null) {
        handler.onResponseEnd?.(controller, {})
      }
    })
    .on('data', (chunk: Uint8Array) => {
      try {
        handler.onResponseData?.(controller, chunk)
      } catch (error) {
        fail(error)
      }
    })
  try {
    handler.onRequestStart?.(controller, context)
    if (!stream.destroyed) {
      handler.onResponseStart?.(controller, status, headers, statusText)
    }
  } catch (error) {
    fail(error)
  }
}

export function requestInterceptor(
  callback: (request: Request, context: { element: object | null }) => unknown,
): Interceptor {
  return (dispatch) => (options, handler) => {
    const aborter = new AbortController()
    const { signal } = aborter
    let inner: Controller | null = null
    const controller: Controller = {
      abort(reason) {
        if (!signal.aborted) {
          aborter.abort(reason)
          inner?.abort(signal.reason)
        }
      },
      pause: () => inner?.pause(),
      resume: () => inner?.resume(),
      get paused() {
        return inner?.paused ?? false
      },
      get aborted() {
        return signal.aborted
      },
      get reason() {
        return signal.reason
      },
    }
    const pendingAbort = (): void => handler.onResponseError?.(controller, signal.reason)
    signal.addEventListener('abort', pendingAbort, { once: true })
    const relay: Handler = {
      onRequestStart(transport) {
        if (signal.aborted) {
          transport.abort(signal.reason)
        } else {
          inner = transport
          signal.removeEventListener('abort', pendingAbort)
        }
      },
      onRequestUpgrade: (_, status, headers, socket) => handler.onRequestUpgrade?.(controller, status, headers, socket),
      onResponseStart: (_, status, headers, statusText) =>
        handler.onResponseStart?.(controller, status, headers, statusText),
      onResponseData: (_, chunk) => handler.onResponseData?.(controller, chunk),
      onResponseEnd: (_, trailers) => handler.onResponseEnd?.(controller, trailers),
      onResponseError(_, error) {
        signal.removeEventListener('abort', pendingAbort)
        if (inner !== null || !signal.aborted) {
          handler.onResponseError?.(controller, error)
        }
      },
    }
    const intercept = async (): Promise<void> => {
      handler.onRequestStart?.(controller, {})
      if (signal.aborted) {
        return
      }
      const init: RequestInit & { duplex?: 'half' } = {
        method: options.method ?? 'GET',
        headers: options.headers,
        signal,
      }
      if (options.body !== undefined && options.body !== null) {
        init.body = options.body as BodyInit
        init.duplex = 'half'
      }
      const request = new Request(options.opaque?.url ?? '', init)
      const response = await callback(request, { element: options.opaque?.element ?? null })
      if (signal.aborted) {
        if (response instanceof Response && response.body !== null) {
          await response.body.cancel(signal.reason)
        }
        return
      }
      if (response instanceof Response) {
        const body =
          response.body === null ? Readable.from([]) : Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>)
        sendStream(relay, body, response.status, response.statusText, headersOf(response.headers))
      } else if (response === undefined) {
        dispatch(options, relay)
      } else {
        throw new TypeError('requestInterceptor callback must return undefined or a Response')
      }
    }
    intercept().catch((error: unknown) => {
      if (!signal.aborted) {
        relay.onResponseError!(controller, error)
      }
    })
    return true
  }
}

const decompress: Interceptor = (dispatch) => (options, handler) => {
  let decoders: Transform[] = []
  return dispatch(options, {
    onRequestStart: (controller, context) => handler.onRequestStart?.(controller, context),
    onRequestUpgrade: (controller, status, headers, socket) =>
      handler.onRequestUpgrade?.(controller, status, headers, socket),
    onResponseStart(controller, status, headers, statusText) {
      const encoding = first(headers['content-encoding'])
      const names =
        encoding === undefined || status < 200 || status >= 400 || status === 204 || status === 304
          ? []
          : encoding
              .toLowerCase()
              .split(',')
              .map((name) => name.trim())
              .filter((name) => name !== '')
              .reverse()
      if (names.length > 0 && names.every((name) => Object.hasOwn(DECODERS, name))) {
        decoders = names.map((name) => DECODERS[name]())
        const last = decoders.reduce((from, to) => from.pipe(to))
        let failed = false
        for (const decoder of decoders) {
          decoder.on('error', (error) => {
            if (!failed) {
              failed = true
              handler.onResponseError?.(controller, error)
            }
          })
        }
        last.on('data', (chunk: Uint8Array) => handler.onResponseData?.(controller, chunk))
        last.on('end', () => handler.onResponseEnd?.(controller, {}))
      }
      handler.onResponseStart?.(controller, status, headers, statusText)
    },
    onResponseData(controller, chunk) {
      if (decoders.length > 0) {
        decoders[0].write(chunk)
      } else {
        handler.onResponseData?.(controller, chunk)
      }
    },
    onResponseEnd(controller, trailers) {
      if (decoders.length > 0) {
        decoders[0].end()
      } else {
        handler.onResponseEnd?.(controller, trailers)
      }
    },
    onResponseError(controller, error) {
      for (const decoder of decoders) {
        decoder.destroy()
      }
      handler.onResponseError?.(controller, error)
    },
  })
}

interface LegacyDispatcher {
  dispatch(options: DispatchOptions, handler: object): boolean
}

function legacy(base: LegacyDispatcher): Dispatcher {
  return {
    dispatch(options, handler) {
      let abort: (reason: unknown) => void = () => {}
      let resume = (): void => {}
      let aborted = false
      let reason: unknown = null
      let paused = false
      const controller: Controller = {
        abort(why) {
          if (!aborted) {
            aborted = true
            reason = why
            abort(why)
          }
        },
        pause() {
          paused = true
        },
        resume() {
          paused = false
          resume()
        },
        get paused() {
          return paused
        },
        get aborted() {
          return aborted
        },
        get reason() {
          return reason
        },
      }
      return base.dispatch(options, {
        onConnect(next: (reason: unknown) => void) {
          abort = next
          handler.onRequestStart?.(controller, {})
        },
        onUpgrade: (status: number, raw: Buffer[], socket: Socket) =>
          handler.onRequestUpgrade?.(controller, status, parseRawHeaders(raw), socket),
        onHeaders(status: number, raw: Buffer[], next: () => void, statusText: string) {
          resume = next
          handler.onResponseStart?.(controller, status, parseRawHeaders(raw), statusText)
          return !paused
        },
        onData(chunk: Uint8Array) {
          handler.onResponseData?.(controller, chunk)
          return !paused
        },
        onComplete: () => handler.onResponseEnd?.(controller, {}),
        onError: (error: unknown) => handler.onResponseError?.(controller, error),
      })
    },
  }
}

function globalDispatcher(): Dispatcher {
  // HACK: reading a fetch global loads Node's bundled undici, which installs the global dispatcher
  void Response
  const slots = globalThis as unknown as Record<symbol, Dispatcher | undefined>
  return (
    slots[Symbol.for('undici.globalDispatcher.2')] ??
    legacy(slots[Symbol.for('undici.globalDispatcher.1')] as LegacyDispatcher)
  )
}

export function createDispatch(
  dispatcher: Dispatcher | undefined,
  userAgent: string,
  interceptors: Interceptor[],
): Dispatch {
  let base = dispatcher
  const hop = [...interceptors, decompress].reduceRight<Dispatch>(
    (next, interceptor) => interceptor(next),
    (options, handler) => (base ??= globalDispatcher()).dispatch(options, handler),
  )
  const defaults: Record<string, string> = {
    'User-Agent': userAgent,
    'Accept-Language': 'en',
    Accept: '*/*',
    'Accept-Encoding': 'gzip, deflate',
  }
  return (options, handler) => {
    const href = options.opaque?.url ?? `${options.origin}${options.path}`
    let url: URL
    try {
      url = new URL(href)
    } catch {
      handler.onResponseError?.(null, new TypeError(`Invalid URL: ${href}`))
      return false
    }
    if (url.protocol === 'data:') {
      const data = decodeDataUrl(url.href)
      if (data === null) {
        handler.onResponseError?.(null, new TypeError('Invalid data: URL'))
        return false
      }
      sendStream(handler, Readable.from([data.bytes]), 200, 'OK', { 'content-type': data.type })
    } else if (url.protocol === 'file:') {
      sendStream(handler, createReadStream(fileURLToPath(url)), 200, 'OK', {})
    } else if (url.protocol === 'blob:') {
      const blob = resolveObjectURL(url.href)
      if (blob === undefined) {
        handler.onResponseError?.(null, new TypeError(`Unknown blob URL: ${url.href}`))
        return false
      }
      const stream = Readable.fromWeb(blob.stream() as NodeReadableStream<Uint8Array>)
      sendStream(handler, stream, 200, 'OK', { 'content-type': blob.type })
    } else if (url.port !== '' && BAD_PORTS.has(Number(url.port))) {
      handler.onResponseError?.(null, new Error(`URL uses a disallowed port: ${url.port}`))
      return false
    } else {
      const headers = { ...options.headers }
      for (const [name, value] of Object.entries(defaults)) {
        if (!hasHeader(headers, name)) {
          headers[name] = value
        }
      }
      try {
        hop(
          {
            ...options,
            origin: url.origin,
            path: url.pathname + url.search,
            query: null,
            headers,
            opaque: { ...options.opaque, url: url.href },
          },
          handler,
        )
      } catch (error) {
        handler.onResponseError?.(null, error)
      }
    }
    return true
  }
}

const requestHops = new WeakMap<AbortSignal, Controller[]>()

export async function send(
  dispatch: Dispatch,
  url: string,
  init: {
    method?: string
    headers?: Record<string, string>
    body?: RequestBody | null
    element?: object | null
    signal?: AbortSignal | null
  },
): Promise<Fetched> {
  const { signal } = init
  const body =
    init.body instanceof Uint8Array
      ? init.body
      : init.body === undefined || init.body === null
        ? null
        : new Uint8Array(await init.body.arrayBuffer())
  const hops = (signal && requestHops.get(signal)) ?? []
  if (signal) {
    requestHops.set(signal, hops)
  }
  return new Promise((resolve, reject) => {
    let transport: Controller | undefined
    const abortedHop = (): Controller | undefined => hops.find((hop) => hop !== transport && hop.aborted)
    const earlier = abortedHop()
    if (signal?.aborted || earlier !== undefined) {
      reject(earlier === undefined ? signal!.reason : earlier.reason)
      return
    }
    const parsed = new URL(url)
    let open = true
    let redirect = false
    let sink!: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        sink = controller
      },
      cancel: (reason) => {
        open = false
        if (!redirect) {
          transport?.abort(reason)
        }
      },
    })
    const onAbort = (): void => transport?.abort(signal!.reason)
    dispatch(
      {
        origin: parsed.origin,
        path: parsed.pathname + parsed.search,
        method: init.method ?? 'GET',
        headers: init.headers ?? {},
        body,
        opaque: { element: init.element ?? null, url },
      },
      {
        onRequestStart(controller) {
          transport = controller
          hops.push(controller)
          const aborted = abortedHop()
          if (aborted !== undefined || signal?.aborted) {
            controller.abort(aborted === undefined ? signal!.reason : aborted.reason)
          } else {
            signal?.addEventListener('abort', onAbort, { once: true })
          }
        },
        onResponseStart(controller, status, headers, statusText) {
          const aborted = abortedHop()
          if (aborted === undefined) {
            redirect = status >= 300 && status < 400 && first(headers.location) !== undefined
            resolve({ status, statusText: statusText ?? '', headers, url, body: stream })
          } else {
            controller.abort(aborted.reason)
            reject(aborted.reason)
          }
        },
        onResponseData(_, chunk) {
          if (open) {
            sink.enqueue(chunk)
          }
        },
        onResponseEnd() {
          signal?.removeEventListener('abort', onAbort)
          if (open) {
            open = false
            sink.close()
          }
        },
        onResponseError(_, error) {
          signal?.removeEventListener('abort', onAbort)
          reject(abortedHop()?.reason ?? error)
          if (open) {
            open = false
            sink.error(error)
          }
        },
      },
    )
  })
}

export const dispatchFetcher =
  (dispatch: Dispatch, cookies: CookieStore): ((...args: Parameters<ResourceFetcher>) => Promise<StreamedResource>) =>
  async (url, element, signal, request) => {
    const store = request.credentials === 'include' ? cookies : undefined
    const headers = { ...request.headers }
    requestCookies(store, url, headers)
    const response = await send(dispatch, url, { method: request.method, headers, body: request.body, element, signal })
    const pairs = headerPairs(response.headers)
    storeCookies(store, url, pairs)
    return {
      body: response.body,
      status: response.status,
      statusText: response.statusText,
      headers: pairs,
      urls: [url],
      contentType: first(response.headers['content-type']),
    }
  }

export function upgrade(
  dispatch: Dispatch,
  url: string,
  headers: [string, string][],
  signal: AbortSignal,
): Promise<SocketResponse> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url)
    const onAbort = (): void => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    dispatch(
      {
        origin: parsed.origin,
        path: parsed.pathname + parsed.search,
        method: 'GET',
        headers: Object.fromEntries(headers.filter(([name]) => name !== 'connection' && name !== 'upgrade')),
        upgrade: 'websocket',
        opaque: { element: null, url },
      },
      {
        onRequestStart(controller) {
          if (signal.aborted) {
            controller.abort(signal.reason)
          } else {
            signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true })
          }
        },
        onRequestUpgrade(_, status, responseHeaders, socket) {
          signal.removeEventListener('abort', onAbort)
          resolve({ status, headers: headerPairs(responseHeaders), socket })
        },
        onResponseStart(controller, status, responseHeaders) {
          resolve({ status, headers: headerPairs(responseHeaders), socket: null })
          controller.abort()
        },
        onResponseError: (_, error) => reject(error),
      },
    )
  })
}

export function headerPairs(headers: ResponseHeaders): [string, string][] {
  return Object.entries(headers).flatMap(([name, value]) =>
    [value].flat().map((item): [string, string] => [name, item]),
  )
}
