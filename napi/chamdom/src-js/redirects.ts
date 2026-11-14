export type ResourceBody = Uint8Array | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>

export type Tainting = 'basic' | 'cors' | 'opaque'

export interface FetchedResource {
  body: Uint8Array
  contentType?: string
  urls?: string[]
  headers?: Iterable<[string, string]>
  status?: number
  tainting?: Tainting
}

export interface StreamedResource extends Omit<FetchedResource, 'body'> {
  body: ResourceBody
}

export interface ResourceRequest {
  headers: Record<string, string>
  credentials: 'include' | 'omit'
  redirect: 'manual'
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

export interface CookieAccess {
  get(url: string): string
  set(url: string, value: string): void
}

export interface NetworkResponse {
  status: number
  statusText: string
  url: string
  headers: Iterable<[string, string]>
  body: ReadableStream<Uint8Array> | null
}

export type NetworkFetcher = (
  url: string,
  init: RequestInit,
  cookies: CookieAccess | undefined,
) => Promise<NetworkResponse>

export const MAX_REDIRECTS = 20

export const BAD_PORTS = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110,
  111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061,
  6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
])

export async function fetchFollowingRedirects(
  url: string,
  init: RequestInit,
  cookies: CookieAccess | undefined,
): Promise<Response> {
  let current = url
  let method = init.method ?? 'GET'
  let body = init.body
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const headers = new Headers(init.headers)
    const cookie = cookies?.get(current) ?? ''
    if (cookie !== '') {
      headers.set('cookie', cookie)
    }
    const response = await fetch(current, { ...init, method, body, headers, redirect: 'manual' })
    for (const value of response.headers.getSetCookie()) {
      cookies?.set(current, value)
    }
    const location = response.headers.get('location')
    if (response.status < 300 || response.status >= 400 || location === null) {
      return response
    }
    await response.body?.cancel()
    try {
      current = new URL(location, current).href
    } catch {
      throw new TypeError(`Invalid redirect URL: ${location}`)
    }
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
      method = 'GET'
      body = undefined
    }
  }
  throw new TypeError(`Too many redirects for ${url}`)
}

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

const trustworthy = (url: URL): boolean =>
  url.protocol === 'https:' ||
  url.protocol === 'wss:' ||
  url.protocol === 'file:' ||
  url.hostname === 'localhost' ||
  url.hostname.endsWith('.localhost') ||
  url.hostname === '[::1]' ||
  url.hostname.startsWith('127.')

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

export function fetchWithModes(fetcher: ResourceFetcher, documentOrigin: () => string): StreamFetcher {
  return async (url, element, signal, request = { headers: {} }) => {
    const mode = request.mode ?? 'no-cors'
    const credentials = request.credentials ?? 'include'
    const origin = request.origin ?? documentOrigin()
    const urls = [url]
    for (;;) {
      const tainting = responseTainting(mode, urls, origin)
      if (tainting === null) {
        return null
      }
      const headers = { ...request.headers }
      if (tainting === 'cors') {
        headers.origin = serializedOrigin(urls, origin)
      }
      const include = credentials === 'include' || (credentials === 'same-origin' && tainting === 'basic')
      const current = urls.at(-1)!
      const fetched = await fetcher(current, element, signal, {
        headers,
        credentials: include ? 'include' : 'omit',
        redirect: 'manual',
      })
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
      if (result.status !== undefined && REDIRECT_STATUSES.has(result.status) && location !== undefined) {
        cancelBody(result.body)
        const next = URL.parse(location, urls.at(-1))
        if (next === null || urls.length > MAX_REDIRECTS) {
          return null
        }
        urls.push(next.href)
        continue
      }
      return { ...result, urls, tainting: final }
    }
  }
}

export const buffered =
  (fetcher: StreamFetcher): BufferedFetcher =>
  (url, element, signal, request) =>
    fetcher(url, element, signal, request).then(async (result) =>
      result === null ? null : { ...result, body: await readBody(result.body) },
    )
