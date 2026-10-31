export interface FetchedResource {
  body: Uint8Array
  contentType?: string
  urls?: string[]
  headers?: Iterable<[string, string]>
}

export const resourceBody = (result: Uint8Array | FetchedResource | null): Uint8Array | null =>
  result === null || result instanceof Uint8Array ? result : result.body

export const resourceURL = (result: Uint8Array | FetchedResource | null): string | undefined =>
  result === null || result instanceof Uint8Array ? undefined : result.urls?.at(-1)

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
