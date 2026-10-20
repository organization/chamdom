import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { closeWindow, createWindow } from 'chamdom'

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

const load = (url: string): string | null => {
  const parsed = new URL(url)
  if (parsed.origin !== ORIGIN) {
    return null
  }
  if (parsed.pathname === '/resources/testharnessreport.js') {
    return REPORT
  }
  try {
    return readFileSync(join(ROOT, decodeURIComponent(parsed.pathname)), 'utf8')
  } catch {
    return null
  }
}

export function runTest(path: string): Promise<TestResult> {
  const source = readFileSync(join(ROOT, path), 'utf8')
  const isScript = path.endsWith('.js')
  const html = isScript ? wrapperFor(path, source) : source
  const url = `${ORIGIN}/${isScript ? path.replace(/\.(any|window)\.js$/, `.$1.html`) : path}`
  const timeout = isLongTimeout(source) ? DEFAULT_TIMEOUT * 6 : DEFAULT_TIMEOUT
  return new Promise((resolve) => {
    let settled = false
    let window: object | undefined
    const finish = (result: TestResult): void => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      if (window !== undefined) {
        closeWindow(window)
      }
      resolve(result)
    }
    const timer = setTimeout(() => finish({ path, status: 'TIMEOUT', message: null, subtests: [] }), timeout)
    try {
      window = createWindow({
        url,
        html,
        runScripts: true,
        loadResource: load,
        console: { ...console, log() {}, info() {}, warn() {}, error() {}, debug() {} } as Console,
        beforeLoad(created) {
          Object.defineProperty(created, '__chamdomReport', {
            value(subtests: SubtestResult[], status: number, message: string | null) {
              finish({ path, status: status === 0 ? 'OK' : status === 2 ? 'TIMEOUT' : 'ERROR', message, subtests })
            },
          })
          Object.defineProperty(created, 'step_timeout_multiplier', { value: 1, writable: true })
        },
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
    process.send!({ result })
  }
  process.send!({ done: true })
})

process.on('uncaughtException', (error) => {
  process.send?.({ uncaught: String(error?.stack ?? error) })
})
