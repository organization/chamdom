import type { Blob as HostBlob } from 'node:buffer'

export type ResourceBody = Uint8Array | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>

export type Tainting = 'basic' | 'cors' | 'opaque'

export interface FetchedResource {
  body: Uint8Array
  contentType?: string
  urls?: string[]
  headers?: Iterable<[string, string]>
  status?: number
  statusText?: string
  tainting?: Tainting
}

export interface StreamedResource extends Omit<FetchedResource, 'body'> {
  body: ResourceBody
}

export type RequestBody = Uint8Array | HostBlob

export interface ResourceRequest {
  headers: Record<string, string>
  credentials: 'include' | 'omit'
  redirect: 'manual'
  method?: string
  body?: RequestBody
}

export type ResourceFetcher = (
  url: string,
  element: object | null,
  signal: AbortSignal,
  request: ResourceRequest,
) => Promise<Uint8Array | StreamedResource | null>

export interface FetchRequest {
  headers: Record<string, string>
  mode?: 'navigate' | 'same-origin' | 'no-cors' | 'cors'
  credentials?: 'omit' | 'same-origin' | 'include'
  origin?: string
  method?: string
  body?: RequestBody
}

export type StreamFetcher = (
  url: string,
  element: object | null,
  signal: AbortSignal,
  request?: FetchRequest,
) => Promise<StreamedResource | null>

export type BufferedFetcher = (
  url: string,
  element: object | null,
  signal: AbortSignal,
  request?: FetchRequest,
) => Promise<Uint8Array | FetchedResource | null>

export const resourceBody = (result: Uint8Array | FetchedResource | null): Uint8Array | null =>
  result === null || result instanceof Uint8Array ? result : result.body

export function resourceHeader(
  result: Uint8Array | { headers?: Iterable<[string, string]> } | null,
  name: string,
): string | undefined {
  if (result === null || result instanceof Uint8Array) {
    return undefined
  }
  return [...(result.headers ?? [])].find(([header]) => header.toLowerCase() === name)?.[1]
}

export async function readBody(body: ResourceBody): Promise<Uint8Array> {
  if (body instanceof Uint8Array) {
    return body
  }
  const chunks: Uint8Array[] = []
  let length = 0
  for await (const chunk of body as AsyncIterable<Uint8Array>) {
    chunks.push(chunk)
    length += chunk.length
  }
  const bytes = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  return bytes
}

export function cancelBody(body: ResourceBody): void {
  if (body instanceof ReadableStream) {
    void body.cancel().catch(() => {})
  } else if (!(body instanceof Uint8Array)) {
    void body[Symbol.asyncIterator]()
      .return?.()
      ?.catch(() => {})
  }
}

export interface CookieStore {
  get(url: string, http?: boolean): string
  set(url: string, value: string, http?: boolean): void
}

export interface NetworkResponse {
  status: number
  statusText: string
  headers: Iterable<[string, string]>
  body: ReadableStream<Uint8Array> | null
}

export type NetworkFetcher = (url: string, init: RequestInit) => Promise<NetworkResponse>

export const MAX_REDIRECTS = 20

export const BAD_PORTS = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110,
  111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061,
  6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
])

const REFERRER_POLICIES = new Set([
  'no-referrer',
  'no-referrer-when-downgrade',
  'same-origin',
  'origin',
  'strict-origin',
  'origin-when-cross-origin',
  'strict-origin-when-cross-origin',
  'unsafe-url',
])

export const referrerPolicy = (value: string | null | undefined): string => {
  const policy = value?.toLowerCase() ?? ''
  return REFERRER_POLICIES.has(policy) ? policy : ''
}

export function referrerPolicyHeader(value: string | undefined): string {
  let policy = ''
  for (const token of value?.split(',') ?? []) {
    policy = referrerPolicy(token.trim()) || policy
  }
  return policy
}

export const trustworthy = (url: URL): boolean =>
  url.protocol === 'https:' ||
  url.protocol === 'wss:' ||
  url.protocol === 'file:' ||
  url.hostname === 'localhost' ||
  url.hostname.endsWith('.localhost') ||
  url.hostname === '[::1]' ||
  /^127(\.\d+){3}$/.test(url.hostname)

export function referrerFor(source: string, target: string, policy: string): string {
  let referrer: URL
  let request: URL
  try {
    referrer = new URL(source)
    request = new URL(target)
  } catch {
    return ''
  }
  if (referrer.protocol === 'about:' || referrer.protocol === 'blob:' || referrer.protocol === 'data:') {
    return ''
  }
  referrer.username = ''
  referrer.password = ''
  referrer.hash = ''
  const origin = `${referrer.origin}/`
  const full = referrer.href.length > 4096 ? origin : referrer.href
  const sameOrigin = referrer.origin === request.origin
  const downgrade = trustworthy(referrer) && !trustworthy(request)
  switch (policy || 'strict-origin-when-cross-origin') {
    case 'no-referrer':
      return ''
    case 'origin':
      return origin
    case 'unsafe-url':
      return full
    case 'strict-origin':
      return downgrade ? '' : origin
    case 'same-origin':
      return sameOrigin ? full : ''
    case 'origin-when-cross-origin':
      return sameOrigin ? full : origin
    case 'no-referrer-when-downgrade':
      return downgrade ? '' : full
    default:
      return sameOrigin ? full : downgrade ? '' : origin
  }
}

const httpOrigin = (url: string): string | null => {
  const parsed = URL.parse(url)
  return parsed !== null && (parsed.protocol === 'http:' || parsed.protocol === 'https:') ? parsed.origin : null
}

function responseTainting(mode: FetchRequest['mode'], urls: string[], origin: string): Tainting | null {
  let tainting: Tainting = 'basic'
  for (const url of urls) {
    const hop = httpOrigin(url)
    if (mode === 'navigate' || hop === null || (tainting === 'basic' && hop === origin)) {
      continue
    }
    if (mode === 'same-origin') {
      return null
    }
    tainting = mode === 'cors' ? 'cors' : 'opaque'
  }
  return tainting
}

const serializedOrigin = (urls: string[], origin: string): string =>
  urls.some(
    (url, index) =>
      index > 0 && httpOrigin(url) !== httpOrigin(urls[index - 1]) && httpOrigin(urls[index - 1]) !== origin,
  )
    ? 'null'
    : origin

function corsCheck(result: StreamedResource, origin: string, include: boolean): boolean {
  const allowed = resourceHeader(result, 'access-control-allow-origin')?.trim()
  if (allowed === undefined) {
    return false
  }
  if (!include && allowed === '*') {
    return true
  }
  return (
    allowed === origin && (!include || resourceHeader(result, 'access-control-allow-credentials')?.trim() === 'true')
  )
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const CONTENT_HEADERS = ['content-encoding', 'content-language', 'content-location', 'content-type']

function deleteHeaders(headers: Record<string, string>, names: string[]): void {
  for (const key of Object.keys(headers)) {
    if (names.includes(key.toLowerCase())) {
      delete headers[key]
    }
  }
}

export type FetchStep = [url: string, request: ResourceRequest]

export function* fetchSteps(
  url: string,
  request: FetchRequest,
  origin: string,
): Generator<FetchStep, StreamedResource | null, Uint8Array | StreamedResource | null> {
  const mode = request.mode ?? 'no-cors'
  const credentials = request.credentials ?? 'include'
  const headers = { ...request.headers }
  let method = request.method ?? 'GET'
  let body = request.body
  const urls = [url]
  for (;;) {
    const tainting = responseTainting(mode, urls, origin)
    if (tainting === null) {
      return null
    }
    const current = urls.at(-1)!
    const hop = { ...headers }
    if (
      tainting === 'cors' ||
      (method !== 'GET' && method !== 'HEAD' && !Object.keys(hop).some((key) => key.toLowerCase() === 'origin'))
    ) {
      deleteHeaders(hop, ['origin'])
      hop.origin = serializedOrigin(urls, origin)
    }
    const include = credentials === 'include' || (credentials === 'same-origin' && tainting === 'basic')
    const fetched = yield [
      current,
      { headers: hop, credentials: include ? 'include' : 'omit', redirect: 'manual', method, body },
    ]
    if (fetched === null) {
      return null
    }
    const result: StreamedResource = fetched instanceof Uint8Array ? { body: fetched } : { ...fetched }
    urls.push(...(result.urls ?? [current]).slice(1))
    const final = responseTainting(mode, urls, origin)
    if (
      final === null ||
      (final === 'cors' &&
        result.headers !== undefined &&
        !corsCheck(result, serializedOrigin(urls, origin), credentials === 'include'))
    ) {
      cancelBody(result.body)
      return null
    }
    const location = resourceHeader(result, 'location')
    if (result.status === undefined || !REDIRECT_STATUSES.has(result.status) || location === undefined) {
      return { ...result, urls, tainting: final }
    }
    cancelBody(result.body)
    const from = new URL(urls.at(-1)!)
    const next = URL.parse(location, from)
    if (next === null) {
      throw new TypeError(`Invalid redirect URL: ${location}`)
    }
    if (next.protocol !== 'http:' && next.protocol !== 'https:') {
      throw new TypeError(`Cannot redirect to non-HTTP(S) URL: ${next.href}`)
    }
    if (urls.length > MAX_REDIRECTS) {
      throw new TypeError(`Too many redirects (max ${MAX_REDIRECTS})`)
    }
    if (!location.includes('#')) {
      next.hash = from.hash
    }
    if (
      ((result.status === 301 || result.status === 302) && method === 'POST') ||
      (result.status === 303 && method !== 'GET' && method !== 'HEAD')
    ) {
      method = 'GET'
      body = undefined
      deleteHeaders(headers, CONTENT_HEADERS)
    }
    if (next.origin !== from.origin) {
      deleteHeaders(headers, ['authorization'])
    }
    urls.push(next.href)
  }
}

export function fetchWithModes(fetcher: ResourceFetcher, documentOrigin: () => string): StreamFetcher {
  return async (url, element, signal, request = { headers: {} }) => {
    const steps = fetchSteps(url, request, request.origin ?? documentOrigin())
    const hops = AbortSignal.any([signal])
    let step = steps.next()
    while (step.done !== true) {
      step = steps.next(await fetcher(step.value[0], element, hops, step.value[1]))
    }
    return step.value
  }
}

export function requestCookies(cookies: CookieStore | undefined, url: string, headers: Record<string, string>): void {
  const cookie = cookies?.get(url, true) ?? ''
  if (cookie !== '') {
    headers.cookie = cookie
  }
}

export function storeCookies(cookies: CookieStore | undefined, url: string, headers: Iterable<[string, string]>): void {
  for (const [name, value] of headers) {
    if (name.toLowerCase() === 'set-cookie') {
      cookies?.set(url, value, true)
    }
  }
}

const fetchHop: NetworkFetcher = (url, init) => fetch(url, init)

export const networkFetcher =
  (transport: NetworkFetcher | undefined, cookies: CookieStore | undefined): ResourceFetcher =>
  async (url, _, signal, request) => {
    const store = request.credentials === 'include' ? cookies : undefined
    const headers = { ...request.headers }
    requestCookies(store, url, headers)
    const response = await (transport ?? fetchHop)(url, {
      method: request.method ?? 'GET',
      headers,
      body: request.body as BodyInit | undefined,
      signal,
      redirect: 'manual',
    })
    const pairs = [...response.headers]
    storeCookies(store, url, pairs)
    return {
      body: response.body ?? new Uint8Array(),
      status: response.status,
      statusText: response.statusText,
      headers: pairs,
      urls: [url],
    }
  }

const SAFELISTED_RESPONSE_HEADERS = new Set([
  'cache-control',
  'content-language',
  'content-length',
  'content-type',
  'expires',
  'last-modified',
  'pragma',
])

export function responseHeaders(
  headers: Iterable<[string, string]>,
  tainting: Tainting | undefined,
  credentials: string,
): [string, string][] {
  const list = [...headers].filter(([name]) => !/^set-cookie2?$/i.test(name))
  if (tainting !== 'cors') {
    return tainting === 'opaque' ? [] : list
  }
  const exposed = new Set(
    list
      .filter(([name]) => name.toLowerCase() === 'access-control-expose-headers')
      .flatMap(([, value]) => value.split(',').map((token) => token.trim().toLowerCase())),
  )
  if (exposed.has('*') && credentials !== 'include') {
    return list
  }
  return list.filter(([name]) => SAFELISTED_RESPONSE_HEADERS.has(name.toLowerCase()) || exposed.has(name.toLowerCase()))
}

interface Cookie {
  name: string
  value: string
  domain: string
  hostOnly: boolean
  path: string
  secure: boolean
  httpOnly: boolean
  expires: number
}

const domainMatch = (host: string, domain: string): boolean =>
  host === domain || (host.endsWith(`.${domain}`) && !/^[\d.]+$|^\[/.test(host))

const pathMatch = (path: string, cookiePath: string): boolean =>
  path === cookiePath || (path.startsWith(cookiePath) && (cookiePath.endsWith('/') || path[cookiePath.length] === '/'))

const defaultPath = (path: string): string =>
  path.startsWith('/') && path.lastIndexOf('/') > 0 ? path.slice(0, path.lastIndexOf('/')) : '/'

export function createCookieStore(): CookieStore {
  let cookies: Cookie[] = []
  return {
    get(url, http = false) {
      const target = URL.parse(url)
      if (target === null) {
        return ''
      }
      const host = target.hostname.toLowerCase()
      const now = Date.now()
      return cookies
        .filter(
          (cookie) =>
            cookie.expires > now &&
            (cookie.hostOnly ? host === cookie.domain : domainMatch(host, cookie.domain)) &&
            pathMatch(target.pathname, cookie.path) &&
            (!cookie.secure || trustworthy(target)) &&
            (http || !cookie.httpOnly),
        )
        .sort((a, b) => b.path.length - a.path.length)
        .map((cookie) => (cookie.name === '' ? cookie.value : `${cookie.name}=${cookie.value}`))
        .join('; ')
    },
    set(url, header, http = false) {
      const target = URL.parse(url)
      if (target === null) {
        return
      }
      const [pair, ...attributes] = header.split(';')
      const separator = pair.indexOf('=')
      const name = separator === -1 ? '' : pair.slice(0, separator).trim()
      const value = (separator === -1 ? pair : pair.slice(separator + 1)).trim()
      const host = target.hostname.toLowerCase()
      const cookie: Cookie = {
        name,
        value,
        domain: host,
        hostOnly: true,
        path: defaultPath(target.pathname),
        secure: false,
        httpOnly: false,
        expires: Infinity,
      }
      let maxAge: number | undefined
      for (const attribute of attributes) {
        const equals = attribute.indexOf('=')
        const key = (equals === -1 ? attribute : attribute.slice(0, equals)).trim().toLowerCase()
        const argument = equals === -1 ? '' : attribute.slice(equals + 1).trim()
        if (key === 'expires' && !Number.isNaN(Date.parse(argument))) {
          cookie.expires = Date.parse(argument)
        } else if (key === 'max-age' && /^-?\d+$/.test(argument)) {
          maxAge = Number(argument)
        } else if (key === 'domain' && argument.replace(/^\./, '') !== '') {
          cookie.domain = argument.replace(/^\./, '').toLowerCase()
          cookie.hostOnly = false
        } else if (key === 'path') {
          cookie.path = argument.startsWith('/') ? argument : cookie.path
        } else if (key === 'secure') {
          cookie.secure = true
        } else if (key === 'httponly') {
          cookie.httpOnly = true
        }
      }
      if (maxAge !== undefined) {
        cookie.expires = maxAge <= 0 ? -Infinity : Date.now() + maxAge * 1000
      }
      const now = Date.now()
      cookies = cookies.filter((existing) => existing.expires > now)
      const index = cookies.findIndex(
        (existing) => existing.name === name && existing.domain === cookie.domain && existing.path === cookie.path,
      )
      if (
        (name === '' && value === '') ||
        !domainMatch(host, cookie.domain) ||
        (!http && (cookie.httpOnly || cookies[index]?.httpOnly === true)) ||
        (cookie.secure && !trustworthy(target))
      ) {
        return
      }
      if (cookie.expires <= now) {
        cookies = cookies.filter((_, position) => position !== index)
      } else if (index === -1) {
        cookies.push(cookie)
      } else {
        cookies[index] = cookie
      }
    },
  }
}

export const buffered =
  (fetcher: StreamFetcher): BufferedFetcher =>
  (url, element, signal, request) =>
    fetcher(url, element, signal, request).then(async (result) =>
      result === null ? null : { ...result, body: await readBody(result.body) },
    )
