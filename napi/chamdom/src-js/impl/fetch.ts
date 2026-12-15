import { Buffer, Blob as HostBlob } from 'node:buffer'
import { isAnyArrayBuffer } from 'node:util/types'

import { Platform } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { documentState, originOf } from './document.ts'
import { createBlob, hostBlobOf, resolveObjectURL } from './file.ts'
import { formBoundary, multipart } from './form-encoding.ts'
import { formDataEntries } from './submission.ts'
import { type CookieAccess, fetchFollowingRedirects, type NetworkFetcher } from '../redirects.ts'
import { queueTask } from './window.ts'

export const httpCookies = (R: Realm): CookieAccess | undefined =>
  R.cookies === undefined
    ? undefined
    : { get: (url) => R.cookies!.get(url, true), set: (url, value) => R.cookies!.set(url, value, true) }

const TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  css: 'text/css',
  js: 'text/javascript',
  json: 'application/json',
  txt: 'text/plain',
  html: 'text/html',
  xml: 'application/xml',
  ttf: 'font/ttf',
  otf: 'font/otf',
  woff: 'font/woff',
  woff2: 'font/woff2',
}

export function decodeDataUrl(url: string): { bytes: Uint8Array; type: string } | null {
  const comma = url.indexOf(',')
  if (comma === -1) {
    return null
  }
  const header = url.slice(5, comma)
  const body = url.slice(comma + 1)
  const base64 = /;base64$/i.test(header)
  const type = (base64 ? header.slice(0, -7) : header).split(';')[0] || 'text/plain'
  const bytes = percentDecode(body)
  return { bytes: base64 ? Buffer.from(Buffer.from(bytes).toString('latin1'), 'base64') : bytes, type }
}

function percentDecode(value: string): Uint8Array {
  const input = Buffer.from(value)
  const bytes: number[] = []
  for (let index = 0; index < input.length; index++) {
    const hex = input[index] === 0x25 ? input.subarray(index + 1, index + 3).toString() : ''
    if (/^[\da-f]{2}$/i.test(hex)) {
      bytes.push(Number.parseInt(hex, 16))
      index += 2
    } else {
      bytes.push(input[index])
    }
  }
  return Uint8Array.from(bytes)
}

export function contentTypeOf(url: URL): string | undefined {
  return TYPES[url.pathname.split('.').pop()?.toLowerCase() ?? '']
}

interface ResponseInit {
  status?: number
  statusText?: string
  headers?: HeadersInit
}

interface ExtractedBody {
  bytes: Promise<Uint8Array>
  type: string | null
}

const extracted = (bytes: Uint8Array, type: string | null = null): ExtractedBody => ({
  bytes: Promise.resolve(bytes),
  type,
})

function extractBody(body: unknown): ExtractedBody {
  if (body === null || body === undefined) {
    return extracted(new Uint8Array())
  }
  if (typeof body === 'string') {
    return extracted(Buffer.from(body, 'utf8'), 'text/plain;charset=UTF-8')
  }
  if (isAnyArrayBuffer(body)) {
    return extracted(new Uint8Array(body.slice(0)))
  }
  if (ArrayBuffer.isView(body)) {
    return extracted(new Uint8Array(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)))
  }
  if (body instanceof URLSearchParams) {
    return extracted(Buffer.from(body.toString(), 'utf8'), 'application/x-www-form-urlencoded;charset=UTF-8')
  }
  const target = typeof body === 'object' ? Platform.unwrap(body) : null
  const entries = target === null ? null : formDataEntries(target)
  if (entries !== null) {
    const boundary = formBoundary()
    return {
      bytes: multipart(entries, 'UTF-8', boundary).then((encoded) => encoded.body),
      type: `multipart/form-data; boundary=${boundary}`,
    }
  }
  const blob = hostBlobOf(body as object)
  return {
    bytes: blob.arrayBuffer().then((buffer) => new Uint8Array(buffer)),
    type: blob.type === '' ? null : blob.type,
  }
}

export function fetchGlobals(R: Realm): Record<string, unknown> {
  class Response {
    #body: Promise<Uint8Array>
    #stream: ReadableStream<Uint8Array> | null
    readonly #type: string
    readonly #url: string
    readonly #status: number
    readonly #statusText: string
    readonly #headers: Headers
    #used = false

    constructor(body: unknown = null, init: ResponseInit = {}, url = '') {
      const status = init.status ?? 200
      if (status < 200 || status > 599) {
        throw new R.intrinsics.RangeError(`The status ${status} is outside the range [200, 599].`)
      }
      const extractedBody = extractBody(body)
      this.#body = extractedBody.bytes
      this.#stream =
        body === null || body === undefined
          ? null
          : new ReadableStream<Uint8Array>(
              {
                pull: async (controller) => {
                  controller.enqueue(await this.#consume())
                  controller.close()
                },
              },
              { highWaterMark: 0 },
            )
      this.#headers = new Headers(init.headers)
      if (extractedBody.type !== null && !this.#headers.has('content-type')) {
        this.#headers.set('content-type', extractedBody.type)
      }
      this.#type = this.#headers.get('content-type') ?? ''
      this.#status = status
      this.#statusText = init.statusText ?? ''
      this.#url = url
    }

    get ok(): boolean {
      return this.#status >= 200 && this.#status < 300
    }

    get status(): number {
      return this.#status
    }

    get statusText(): string {
      return this.#statusText
    }

    get url(): string {
      return this.#url
    }

    get headers(): Headers {
      return this.#headers
    }

    get type(): string {
      return 'basic'
    }

    get redirected(): boolean {
      return false
    }

    get body(): ReadableStream<Uint8Array> | null {
      return this.#stream
    }

    get bodyUsed(): boolean {
      return this.#used
    }

    #consume(): Promise<Uint8Array> {
      if (this.#used) {
        return R.intrinsics.Promise.reject(new R.intrinsics.TypeError('The body has already been used.'))
      }
      this.#used = true
      return R.intrinsics.Promise.resolve(this.#body)
    }

    arrayBuffer(): Promise<ArrayBuffer> {
      return this.#consume().then(
        (bytes) => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
      )
    }

    bytes(): Promise<Uint8Array> {
      return this.#consume().then((bytes) => new Uint8Array(bytes))
    }

    text(): Promise<string> {
      return this.#consume().then((bytes) => Buffer.from(bytes).toString('utf8'))
    }

    json(): Promise<unknown> {
      return this.text().then((text) => JSON.parse(text) as unknown)
    }

    blob(): Promise<object> {
      return this.#consume().then((bytes) => createBlob(R, new HostBlob([Buffer.from(bytes)], { type: this.#type })))
    }

    clone(): Response {
      if (this.#used) {
        throw new R.intrinsics.TypeError('The body has already been used.')
      }
      const copy = new Response(
        null,
        { status: this.#status, statusText: this.#statusText, headers: this.#headers },
        this.#url,
      )
      copy.#body = this.#body
      return copy
    }
  }

  async function fetchNetwork(url: URL, init: RequestInit | undefined, credentials: string): Promise<Response> {
    const fetcher: NetworkFetcher = R.fetchNetwork ?? fetchFollowingRedirects
    const headers = new Headers(init?.headers)
    let requestBody: Buffer | undefined
    if (init?.body !== undefined && init.body !== null) {
      const extractedBody = extractBody(init.body)
      if (extractedBody.type !== null && !headers.has('content-type')) {
        headers.set('content-type', extractedBody.type)
      }
      requestBody = Buffer.from(await extractedBody.bytes)
    }
    const sameOrigin = R.document !== 0 && url.origin === URL.parse(originOf(R.document))?.origin
    const response = await fetcher(
      url.href,
      { method: init?.method ?? 'GET', headers, body: requestBody as BodyInit | undefined },
      credentials === 'include' || (credentials === 'same-origin' && sameOrigin) ? httpCookies(R) : undefined,
    )
    const body =
      response.body === null ? null : new Uint8Array(await new globalThis.Response(response.body).arrayBuffer())
    return new Response(
      body,
      { status: response.status, statusText: response.statusText, headers: [...response.headers] },
      response.url,
    )
  }

  function fetch(input: unknown, init?: RequestInit): Promise<Response> {
    return new R.intrinsics.Promise<Response>((resolve, reject) => {
      const source =
        typeof input === 'object' && input !== null && 'url' in input
          ? String((input as { url: unknown }).url)
          : String(input)
      let url: URL
      try {
        url = new URL(source, R.document === 0 ? undefined : documentState(R.document).url)
      } catch {
        reject(new R.intrinsics.TypeError(`Failed to parse URL from ${source}`))
        return
      }
      const blob = url.protocol === 'blob:' ? resolveObjectURL(url.href) : undefined
      queueTask(
        R,
        () => {
          if (url.protocol === 'data:') {
            const decoded = decodeDataUrl(url.href)
            if (decoded === null) {
              reject(new R.intrinsics.TypeError('Failed to fetch'))
              return
            }
            resolve(new Response(decoded.bytes, { headers: { 'content-type': decoded.type } }, url.href))
            return
          }
          if (url.protocol === 'blob:') {
            if (blob === undefined || (init?.method ?? 'GET').toUpperCase() !== 'GET') {
              reject(new R.intrinsics.TypeError('Failed to fetch'))
              return
            }
            const headers = { 'content-type': blob.type, 'content-length': String(blob.size) }
            void blob
              .arrayBuffer()
              .then((buffer) => resolve(new Response(new Uint8Array(buffer), { headers }, url.href)))
            return
          }
          if (R.loadBinary === undefined && (url.protocol === 'http:' || url.protocol === 'https:')) {
            const credentials =
              init?.credentials ??
              (typeof input === 'object' && input !== null && 'credentials' in input
                ? String((input as { credentials: unknown }).credentials)
                : 'same-origin')
            fetchNetwork(url, init, credentials).then(resolve, () =>
              reject(new R.intrinsics.TypeError('Failed to fetch')),
            )
            return
          }
          const bytes = R.loadBinary?.(url.href) ?? null
          if (bytes === null) {
            resolve(new Response(null, { status: 404, statusText: 'Not Found' }, url.href))
            return
          }
          const extension = url.pathname.split('.').pop()?.toLowerCase() ?? ''
          const headers: Record<string, string> =
            TYPES[extension] === undefined ? {} : { 'content-type': TYPES[extension] }
          resolve(new Response(bytes, { headers }, url.href))
        },
        0,
      )
    })
  }

  return { fetch, Response }
}
