import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { Window } from 'happy-dom'
import { JSDOM } from 'jsdom'
import { parseHTML } from 'linkedom'

import { createDom } from './spike/dom.ts'

interface MiniElement {
  appendChild<T>(node: T): T
  setAttribute(name: string, value: string): void
}

interface MiniDocument {
  createElement(name: string): MiniElement
  createTextNode(data: string): unknown
}

const HTML = '<!doctype html><html><head></head><body></body></html>'
const ROWS = 6000

const libraries: Record<string, () => MiniDocument> = {
  chamdom: () => new (createDom('shared').Document)() as unknown as MiniDocument,
  linkedom: () => parseHTML(HTML).document as unknown as MiniDocument,
  'happy-dom': () => new Window().document as unknown as MiniDocument,
  jsdom: () => new JSDOM(HTML).window.document as unknown as MiniDocument,
}

const settle = (): NodeJS.MemoryUsage => {
  for (let i = 0; i < 4; i++) {
    globalThis.gc?.()
  }
  return process.memoryUsage()
}

const measure = (library: string): void => {
  const doc = libraries[library]()
  const before = settle()
  const root = doc.createElement('div')
  for (let i = 0; i < ROWS; i++) {
    const row = doc.createElement('div')
    row.setAttribute('class', 'row')
    const cell = row.appendChild(doc.createElement('span'))
    cell.appendChild(doc.createTextNode(`row ${i}`))
    root.appendChild(row)
  }
  const after = settle()
  const megabytes = (key: keyof NodeJS.MemoryUsage) => ((after[key] - before[key]) / 2 ** 20).toFixed(2)
  console.log(
    JSON.stringify({
      library,
      nodes: ROWS * 3,
      heapUsedMB: megabytes('heapUsed'),
      externalMB: megabytes('external'),
      rssMB: megabytes('rss'),
      keepAlive: root !== null,
    }),
  )
}

const [library] = process.argv.slice(2)
if (library === undefined) {
  for (const name of Object.keys(libraries)) {
    process.stdout.write(
      execFileSync(process.execPath, ['--expose-gc', fileURLToPath(import.meta.url), name], { encoding: 'utf8' }),
    )
  }
} else {
  measure(library)
}
