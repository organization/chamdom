import { resolveObjectURL } from 'node:buffer'
import { createReadStream } from 'node:fs'
import type { Socket } from 'node:net'
import { Readable, type Transform } from 'node:stream'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { fileURLToPath } from 'node:url'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'

import { decodeDataUrl } from '../impl/fetch.ts'
import type { SocketResponse } from '../impl/websocket.ts'
import { BAD_PORTS, type CookieAccess } from '../redirects.ts'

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
  opaque?: { element?: object | null; url?: string; credentials?: boolean }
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

const MAX_REDIRECTS = 20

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

const hasHeader = (headers: Record<string, string>, name: string): boolean =>
  Object.keys(headers).some((key) => key.toLowerCase() === name.toLowerCase())

function deleteHeaders(headers: Record<string, string>, names: string[]): void {
  for (const key of Object.keys(headers)) {
    if (names.includes(key.toLowerCase())) {
      delete headers[key]
    }
  }
}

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
  cookies: CookieAccess,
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

  const follow = (start: URL, options: DispatchOptions, handler: Handler): void => {
    const context = { finalURL: start.href }
    const headers = { ...options.headers }
    const credentials = options.opaque?.credentials !== false
    let method = options.method ?? 'GET'
    let body = options.body ?? null
    let transport: Controller | undefined
    const hops: Controller[] = []
    const cancelled = (): Controller | undefined => hops.find((hop) => hop.aborted)
    const controller: Controller = {
      abort: (reason) => transport!.abort(reason),
      pause: () => transport!.pause(),
      resume: () => transport!.resume(),
      get paused() {
        return transport!.paused
      },
      get aborted() {
        return transport!.aborted
      },
      get reason() {
        return transport!.reason
      },
    }
    const fail = (error: unknown): void => handler.onResponseError?.(transport === undefined ? null : controller, error)

    const request = (url: URL, redirects: number): void => {
      context.finalURL = url.href
      const requestHeaders = { ...headers }
      for (const [name, value] of Object.entries(defaults)) {
        if (!hasHeader(requestHeaders, name)) {
          requestHeaders[name] = value
        }
      }
      const cookie = credentials ? cookies.get(url.href) : ''
      if (cookie !== '') {
        requestHeaders.Cookie = cookie
      }
      let phase: 'head' | 'body' | 'done' = 'head'
      const storeCookies = (responseHeaders: ResponseHeaders): void => {
        if (credentials) {
          for (const value of [responseHeaders['set-cookie'] ?? []].flat()) {
            cookies.set(url.href, value)
          }
        }
      }
      const redirect = (status: number, location: string): void => {
        let target: URL
        try {
          target = new URL(location, url)
        } catch {
          fail(new TypeError('Invalid redirect URL'))
          return
        }
        if (!location.includes('#')) {
          target.hash = start.hash
        }
        if (target.protocol !== 'http:' && target.protocol !== 'https:') {
          fail(new Error('Cannot redirect to non-HTTP(S) URL'))
          return
        }
        if (redirects >= MAX_REDIRECTS) {
          fail(new Error(`Too many redirects (max ${MAX_REDIRECTS})`))
          return
        }
        if (
          ((status === 301 || status === 302) && method === 'POST') ||
          (status === 303 && method !== 'GET' && method !== 'HEAD')
        ) {
          method = 'GET'
          body = null
          deleteHeaders(headers, ['content-encoding', 'content-language', 'content-location', 'content-type'])
        }
        if (target.origin !== url.origin) {
          deleteHeaders(headers, ['authorization'])
        }
        queueMicrotask(() => request(target, redirects + 1))
      }
      try {
        hop(
          {
            ...options,
            origin: url.origin,
            path: url.pathname + url.search,
            query: null,
            method,
            headers: requestHeaders,
            body,
            opaque: { ...options.opaque, url: url.href },
          },
          {
            onRequestStart(next) {
              const earlier = cancelled()
              transport = next
              hops.push(next)
              if (hops.length === 1) {
                handler.onRequestStart?.(controller, context)
              } else if (earlier !== undefined) {
                next.abort(earlier.reason)
              }
            },
            onRequestUpgrade(_, status, responseHeaders, socket) {
              phase = 'done'
              storeCookies(responseHeaders)
              handler.onRequestUpgrade?.(controller, status, responseHeaders, socket)
            },
            onResponseStart(next, status, responseHeaders, statusText) {
              const earlier = cancelled()
              if (earlier !== undefined) {
                phase = 'done'
                if (earlier !== next) {
                  next.abort(earlier.reason)
                }
                fail(earlier.reason)
                return
              }
              storeCookies(responseHeaders)
              const location = first(responseHeaders.location)
              if (status >= 300 && status < 400 && location !== undefined && options.upgrade === undefined) {
                phase = 'done'
                redirect(status, location)
                return
              }
              phase = 'body'
              handler.onResponseStart?.(controller, status, responseHeaders, statusText ?? '')
            },
            onResponseData(next, chunk) {
              if (phase === 'body' && !next.aborted) {
                handler.onResponseData?.(controller, chunk)
              }
            },
            onResponseEnd(next, trailers) {
              if (phase === 'body') {
                phase = 'done'
                if (next.aborted) {
                  fail(next.reason)
                } else {
                  handler.onResponseEnd?.(controller, trailers)
                }
              }
            },
            onResponseError(_, error) {
              if (phase !== 'done') {
                phase = 'done'
                fail(error)
              }
            },
          },
        )
      } catch (error) {
        fail(error)
      }
    }
    request(start, 0)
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
    const context = { finalURL: url.href }
    if (url.protocol === 'data:') {
      const data = decodeDataUrl(url.href)
      if (data === null) {
        handler.onResponseError?.(null, new TypeError('Invalid data: URL'))
        return false
      }
      sendStream(handler, Readable.from([data.bytes]), 200, 'OK', { 'content-type': data.type }, context)
    } else if (url.protocol === 'file:') {
      sendStream(handler, createReadStream(fileURLToPath(url)), 200, 'OK', {}, context)
    } else if (url.protocol === 'blob:') {
      const blob = resolveObjectURL(url.href)
      if (blob === undefined) {
        handler.onResponseError?.(null, new TypeError(`Unknown blob URL: ${url.href}`))
        return false
      }
      const stream = Readable.fromWeb(blob.stream() as NodeReadableStream<Uint8Array>)
      sendStream(handler, stream, 200, 'OK', { 'content-type': blob.type }, context)
    } else if (url.port !== '' && BAD_PORTS.has(Number(url.port))) {
      handler.onResponseError?.(null, new Error(`URL uses a disallowed port: ${url.port}`))
      return false
    } else {
      follow(url, options, handler)
    }
    return true
  }
}

export function send(
  dispatch: Dispatch,
  url: string,
  init: {
    method?: string
    headers?: Record<string, string>
    body?: unknown
    element?: object | null
    credentials?: boolean
    signal?: AbortSignal | null
  },
): Promise<Fetched> {
  return new Promise((resolve, reject) => {
    const { signal } = init
    if (signal?.aborted) {
      reject(signal.reason)
      return
    }
    const parsed = new URL(url)
    let transport: Controller | undefined
    let context: { finalURL?: string } = {}
    let open = true
    let sink!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        sink = controller
      },
      cancel: (reason) => {
        open = false
        transport?.abort(reason)
      },
    })
    const onAbort = (): void => transport?.abort(signal!.reason)
    dispatch(
      {
        origin: parsed.origin,
        path: parsed.pathname + parsed.search,
        method: init.method ?? 'GET',
        headers: init.headers ?? {},
        body: init.body ?? null,
        opaque: { element: init.element ?? null, url, credentials: init.credentials },
      },
      {
        onRequestStart(controller, ctx) {
          transport = controller
          context = (ctx ?? {}) as typeof context
          if (signal?.aborted) {
            controller.abort(signal.reason)
          } else {
            signal?.addEventListener('abort', onAbort, { once: true })
          }
        },
        onResponseStart: (_, status, headers, statusText) =>
          resolve({ status, statusText: statusText ?? '', headers, url: context.finalURL ?? url, body }),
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
          reject(error)
          if (open) {
            open = false
            sink.error(error)
          }
        },
      },
    )
  })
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

export async function readAll(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    chunks.push(read.value)
  }
  return Buffer.concat(chunks)
}

export function headerPairs(headers: ResponseHeaders): [string, string][] {
  return Object.entries(headers).flatMap(([name, value]) =>
    [value].flat().map((item): [string, string] => [name, item]),
  )
}
