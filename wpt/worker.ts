import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { closeWindow, createWindow, dispatchTrustedEvent } from 'chamdom'
import { JSDOM, VirtualConsole, requestInterceptor } from 'jsdom'

export const ROOT = fileURLToPath(new URL('../third_party/wpt/', import.meta.url))
const ORIGIN = 'http://web-platform.test:8000'
const DEFAULT_TIMEOUT = 10_000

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
setup({ output: false, explicit_timeout: true })
add_completion_callback(function (tests, status) {
  __chamdomReport(tests.map(function (test) {
    return { name: String(test.name), status: test.status, message: test.message === null ? null : String(test.message) }
  }), status.status, status.message === null ? null : String(status.message))
})
`

const metaScripts = (source: string): string[] =>
  [...source.matchAll(/^\/\/ META: script=(.+)$/gm)].map((match) => match[1].trim())

const isLongTimeout = (source: string): boolean =>
  /<meta name=["']?timeout["']? content=["']?long/i.test(source) || /^\/\/ META: timeout=long/m.test(source)

function wrapperFor(path: string, source: string): string {
  const scripts = metaScripts(source)
    .map((script) => `<script src="${script}"></script>`)
    .join('\n')
  const name = path.slice(path.lastIndexOf('/') + 1)
  return `<!doctype html>
<meta charset=utf-8>
<script src="/resources/testharness.js"></script>
<script src="/resources/testharnessreport.js"></script>
${scripts}
<div id=log></div>
<script src="${name}"></script>
`
}

const VENDOR = readFileSync(new URL('./testdriver-vendor.js', import.meta.url), 'utf8')

const load = (url: string): string | null => {
  const parsed = new URL(url)
  if (parsed.origin !== ORIGIN) {
    return null
  }
  if (parsed.pathname === '/resources/testharnessreport.js') {
    return REPORT
  }
  if (parsed.pathname === '/resources/testdriver-vendor.js') {
    return VENDOR
  }
  try {
    return readFileSync(join(ROOT, decodeURIComponent(parsed.pathname)), 'utf8')
  } catch {
    return null
  }
}

function loadBytes(url: string): Uint8Array | null {
  const parsed = new URL(url)
  if (parsed.origin !== ORIGIN) {
    return null
  }
  try {
    return readFileSync(join(ROOT, decodeURIComponent(parsed.pathname)))
  } catch {
    return null
  }
}

const CONTENT_TYPES: Record<string, string> = { js: 'text/javascript', css: 'text/css', xml: 'application/xml' }

const fileInterceptor = requestInterceptor((request) => {
  const text = load(request.url)
  if (text === null) {
    return new Response(null, { status: 404 })
  }
  const extension = new URL(request.url).pathname.split('.').pop() ?? ''
  return new Response(text, { headers: { 'Content-Type': CONTENT_TYPES[extension] ?? 'text/html' } })
})

function openWindow(url: string, html: string, report: (window: object) => void): { close(): void } {
  if (process.argv[2] === 'jsdom') {
    const dom = new JSDOM(html, {
      url,
      runScripts: 'dangerously',
      resources: { interceptors: [fileInterceptor] },
      virtualConsole: new VirtualConsole(),
      pretendToBeVisual: true,
      beforeParse: report,
    })
    return { close: () => dom.window.close() }
  }
  const window = createWindow({
    url,
    html,
    runScripts: true,
    loadResource: load,
    loadBinary: loadBytes,
    console: { ...console, log() {}, info() {}, warn() {}, error() {}, debug() {} } as Console,
    beforeLoad: report,
  })
  return { close: () => closeWindow(window) }
}

export function runTest(path: string): Promise<TestResult> {
  const source = readFileSync(join(ROOT, path), 'utf8')
  const isScript = path.endsWith('.js')
  const html = isScript ? wrapperFor(path, source) : source
  const url = `${ORIGIN}/${isScript ? path.replace(/\.(any|window)\.js$/, `.$1.html`) : path}`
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
        process.send?.({ uncaught: String((error as Error)?.stack ?? error) })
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
      window = openWindow(url, html, (created) => {
        global = created as { timeout?: () => void }
        Object.defineProperty(created, '__chamdomReport', {
          value(subtests: SubtestResult[], status: number, message: string | null) {
            finish({ path, status: status === 0 ? 'OK' : status === 2 ? 'TIMEOUT' : 'ERROR', message, subtests })
          },
        })
        Object.defineProperty(created, 'step_timeout_multiplier', { value: 1, writable: true })
        if (process.argv[2] !== 'jsdom') {
          Object.defineProperty(created, '__chamdomDispatchTrusted', { value: dispatchTrustedEvent })
        }
      })
    } catch (error) {
      finish({ path, status: 'CRASH', message: String(error), subtests: [] })
    }
  })
}

process.on('message', async (message: { paths: string[] }) => {
  for (const path of message.paths) {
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
  process.send?.({ uncaught: String(error?.stack ?? error) })
})
