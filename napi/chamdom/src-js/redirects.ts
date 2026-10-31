export interface FetchedResource {
  body: Uint8Array
  contentType?: string
  urls?: string[]
  headers?: Iterable<[string, string]>
  status?: number
}

export const resourceBody = (result: Uint8Array | FetchedResource | null): Uint8Array | null =>
  result === null || result instanceof Uint8Array ? result : result.body

export function resourceHeader(result: Uint8Array | FetchedResource | null, name: string): string | undefined {
  if (result === null || result instanceof Uint8Array) {
    return undefined
  }
  return [...(result.headers ?? [])].find(([header]) => header.toLowerCase() === name)?.[1]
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

const MAX_REDIRECTS = 20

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
  const parsed = new URL(url)
  return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : null
}

export function crossOriginHop(result: Uint8Array | FetchedResource, url: string, origin: string): boolean {
  const urls = result instanceof Uint8Array ? [url] : (result.urls ?? [url])
  return urls.some((hop) => {
    const hopOrigin = httpOrigin(hop)
    return hopOrigin !== null && hopOrigin !== origin
  })
}

export function corsAllowed(
  result: Uint8Array | FetchedResource,
  url: string,
  origin: string,
  credentials: boolean,
): boolean {
  if (result instanceof Uint8Array || result.headers === undefined || !crossOriginHop(result, url, origin)) {
    return true
  }
  const urls = result.urls ?? [url]
  const tainted = urls.slice(0, -1).some((hop) => httpOrigin(hop) !== origin)
  const allowed = resourceHeader(result, 'access-control-allow-origin')?.trim()
  if (allowed === '*') {
    return !credentials
  }
  return (
    allowed === (tainted ? 'null' : origin) &&
    (!credentials || resourceHeader(result, 'access-control-allow-credentials')?.trim() === 'true')
  )
}
