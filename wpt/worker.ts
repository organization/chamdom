import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { type WindowOptions, closeWindow, createWindow } from 'chamdom'
import { CookieJar, JSDOM, VirtualConsole, requestInterceptor } from 'jsdom'

import liberation from '../packages/fonts-liberation/index.js'
import { computedLabel, computedRole } from '../napi/chamdom/dist/impl/accessibility.js'
import { dispatchTrustedEvent } from '../napi/chamdom/dist/impl/trusted-input.js'
import { isClickFocusable } from '../napi/chamdom/dist/impl/focus.js'
import { userScrollGesture } from '../napi/chamdom/dist/impl/geometry.js'

export const ROOT = fileURLToPath(new URL('../third_party/wpt/', import.meta.url))
const HTTP_ORIGIN = 'http://web-platform.test:8000'
const HTTPS_ORIGIN = 'https://web-platform.test:8443'
const MULTIPLIER = Number(process.argv[3] ?? 1)
const DEFAULT_TIMEOUT = 10_000 * MULTIPLIER

export interface SubtestResult {
  name: string
  status: number
  message: string | null
}

export interface TestResult {
  path: string
  status: 'OK' | 'ERROR' | 'TIMEOUT' | 'CRASH'
  message: string | null
  subtests: SubtestResult[]
}

const REPORT = `
setup({ output: false, explicit_timeout: true, timeout_multiplier: ${MULTIPLIER} })
add_completion_callback(function (tests, status) {
  __chamdomReport(tests.map(function (test) {
    return { name: String(test.name), status: test.status, message: test.message === null ? null : String(test.message) }
  }), status.status, status.message === null ? null : String(status.message))
})
`

const isLongTimeout = (source: string): boolean =>
  /<meta name=["']?timeout["']? content=["']?long/i.test(source) || /^\/\/ META: timeout=long/m.test(source)

const OVERRIDES: Record<string, string> = {
  '/resources/testharnessreport.js': REPORT,
  '/resources/testdriver-vendor.js': readFileSync(new URL('./testdriver-vendor.js', import.meta.url), 'utf8'),
}

const override = (url: string): string | undefined => {
  const parsed = new URL(url)
  return /(^|\.)(not-)?web-platform\.test$/.test(parsed.hostname) ? OVERRIDES[parsed.pathname] : undefined
}

const isFrame = (element: object | null): boolean =>
  element !== null && ['iframe', 'frame', 'object', 'embed'].includes((element as Element).localName)

type CookieStore = NonNullable<WindowOptions['cookies']>

const cookieStore = (jar: CookieJar): CookieStore => ({
  get: (url, http) => jar.getCookieStringSync(url, { http: http === true }),
  set: (url, value, http) => {
    try {
      jar.setCookieSync(value, url, { http: http === true, ignoreError: true })
    } catch {}
  },
})

const resourceFetcher =
  (cookies: CookieStore): NonNullable<WindowOptions['fetchResource']> =>
  async (url, element, signal, request) => {
    const text = override(url)
    if (text !== undefined) {
      return { body: new TextEncoder().encode(text), contentType: 'text/javascript; charset=utf-8', urls: [url] }
    }
    try {
      const credentials = request?.credentials !== 'omit'
      const headers = new Headers(request?.headers)
      const cookie = credentials ? cookies.get(url, true) : ''
      if (cookie !== '') {
        headers.set('cookie', cookie)
      }
      const response = await fetch(url, { signal, redirect: request?.redirect ?? 'follow', headers })
      if (credentials) {
        for (const value of response.headers.getSetCookie()) {
          cookies.set(url, value, true)
        }
      }
      const redirect = response.status >= 300 && response.status < 400 && response.headers.has('location')
      if (!response.ok && !redirect && !isFrame(element)) {
        await response.body?.cancel()
        return null
      }
      return {
        body: response.body ?? new Uint8Array(),
        contentType: response.headers.get('content-type') ?? undefined,
        urls: response.redirected ? [url, response.url] : [url],
        headers: response.headers,
        status: response.status,
      }
    } catch {
      return null
    }
  }

const interceptor = requestInterceptor((request) => {
  const text = override(request.url)
  return text === undefined
    ? undefined
    : new Response(text, { headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
})

interface Page {
  url: string
  html: Uint8Array
  contentType: string
}

async function fetchPage(url: string): Promise<Page> {
  const response = await fetch(url)
  return {
    url: response.url,
    html: new Uint8Array(await response.arrayBuffer()),
    contentType: response.headers.get('content-type') ?? 'text/html',
  }
}

function openWindow(page: Page, report: (window: object) => void): { close(): void } {
  const jar = new CookieJar()
  if (process.argv[2] === 'jsdom') {
    const dom = new JSDOM(Buffer.from(page.html), {
      url: page.url,
      contentType: page.contentType,
      runScripts: 'dangerously',
      resources: { interceptors: [interceptor] },
      cookieJar: jar,
      virtualConsole: new VirtualConsole(),
      pretendToBeVisual: true,
      beforeParse: report,
    })
    return { close: () => dom.window.close() }
  }
  const window = createWindow({
    url: page.url,
    html: page.html,
    contentType: page.contentType,
    runScripts: true,
    fetchResource: resourceFetcher(cookieStore(jar)),
    cookies: cookieStore(jar),
    width: 800,
    height: 600,
    fonts: { ...liberation, system: false },
    console: { ...console, log() {}, info() {}, warn() {}, error() {}, debug() {} } as Console,
    beforeLoad: report,
  })
  return { close: () => closeWindow(window) }
}

export async function runTest(path: string): Promise<TestResult> {
  const split = path.search(/[?#]/)
  const file = split === -1 ? path : path.slice(0, split)
  const variant = split === -1 ? '' : path.slice(split)
  const source = readFileSync(join(ROOT, file), 'utf8')
  const origin = /\.https\.|\.https$|\/https\//.test(file) ? HTTPS_ORIGIN : HTTP_ORIGIN
  const page = await fetchPage(`${origin}/${file.replace(/\.(any|window)\.js$/, `.$1.html`)}${variant}`)
  const timeout = isLongTimeout(source) ? DEFAULT_TIMEOUT * 6 : DEFAULT_TIMEOUT
  return new Promise((resolve) => {
    let settled = false
    let window: { close(): void } | undefined
    const finish = (result: TestResult): void => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      resolve(result)
      try {
        window?.close()
      } catch (error) {
        process.send?.({ uncaught: String((error as Error)?.stack ?? error), path })
      }
    }
    let global: { timeout?: () => void } | undefined
    const expire = (): void => finish({ path, status: 'TIMEOUT', message: null, subtests: [] })
    const timer = setTimeout(() => {
      try {
        global?.timeout?.()
      } catch {}
      setTimeout(expire, 1000)
    }, timeout)
    try {
      window = openWindow(page, (created) => {
        global = created as { timeout?: () => void }
        Object.defineProperty(created, '__chamdomReport', {
          value(subtests: SubtestResult[], status: number, message: string | null) {
            finish({ path, status: status === 0 ? 'OK' : status === 2 ? 'TIMEOUT' : 'ERROR', message, subtests })
          },
        })
        Object.defineProperty(created, 'step_timeout_multiplier', { value: 1, writable: true })
        if (process.argv[2] !== 'jsdom') {
          Object.defineProperty(created, '__chamdomDispatchTrusted', { value: dispatchTrustedEvent })
          Object.defineProperty(created, '__chamdomScrollGesture', { value: userScrollGesture })
          Object.defineProperty(created, '__chamdomClickFocusable', { value: isClickFocusable })
          Object.defineProperty(created, '__chamdomComputedRole', { value: computedRole })
          Object.defineProperty(created, '__chamdomComputedLabel', { value: computedLabel })
        }
      })
    } catch (error) {
      finish({ path, status: 'CRASH', message: String(error), subtests: [] })
    }
  })
}

let current = ''

process.on('message', async (message: { paths: string[] }) => {
  for (const path of message.paths) {
    current = path
    let result: TestResult
    try {
      result = await runTest(path)
    } catch (error) {
      result = { path, status: 'CRASH', message: String(error), subtests: [] }
    }
    await new Promise((resolve) => process.send!({ result }, resolve))
  }
  process.send!({ done: true })
})

process.on('uncaughtException', (error) => {
  process.send?.({ uncaught: String(error?.stack ?? error), path: current })
})
