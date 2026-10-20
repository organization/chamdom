import { Window } from 'happy-dom'
import { JSDOM } from 'jsdom'
import { parseHTML } from 'linkedom'
import { bench, do_not_optimize, group, run, summary } from 'mitata'

import { createDom, type Variant } from './spike/dom.ts'

interface MiniNode {
  readonly firstChild: MiniNode | null
  readonly nextSibling: MiniNode | null
  readonly textContent: string | null
  appendChild<T extends MiniNode>(node: T): T
  insertBefore<T extends MiniNode>(node: T, child: MiniNode | null): T
  removeChild<T extends MiniNode>(child: T): T
}

interface MiniElement extends MiniNode {
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
}

interface MiniDocument {
  createElement(name: string): MiniElement
  createTextNode(data: string): MiniNode
}

const HTML = '<!doctype html><html><head></head><body></body></html>'
const COUNT = 10_000

const chamdom = (variant: Variant): (() => MiniDocument) => {
  const { Document } = createDom(variant)
  return () => new Document() as unknown as MiniDocument
}

const libraries: [string, () => MiniDocument][] = [
  ['chamdom B (calls)', chamdom('calls')],
  ['chamdom C (shared reads)', chamdom('shared')],
  ['chamdom D (shared reads, JS create)', chamdom('shared-create')],
  ['linkedom', () => parseHTML(HTML).document as unknown as MiniDocument],
  ['happy-dom', () => new Window().document as unknown as MiniDocument],
  ['jsdom', () => new JSDOM(HTML).window.document as unknown as MiniDocument],
]

const filled = (doc: MiniDocument, count: number): MiniElement => {
  const parent = doc.createElement('div')
  for (let i = 0; i < count; i++) {
    parent.appendChild(doc.createElement('span'))
  }
  return parent
}

const workload = (name: string, body: (doc: MiniDocument) => Generator<unknown>): void => {
  summary(() => {
    group(name, () => {
      for (const [library, create] of libraries) {
        bench(library, function* () {
          yield* body(create())
        }).gc('inner')
      }
    })
  })
}

workload(`createElement + appendChild x${COUNT}`, function* (doc) {
  yield {
    [0]: () => doc.createElement('div'),
    bench(parent: MiniElement) {
      for (let i = 0; i < COUNT; i++) {
        parent.appendChild(doc.createElement('span'))
      }
    },
  }
})

workload(`firstChild/nextSibling over ${COUNT} children`, function* (doc) {
  const parent = filled(doc, COUNT)
  yield () => {
    let count = 0
    for (let node = parent.firstChild; node !== null; node = node.nextSibling) {
      count++
    }
    return do_not_optimize(count)
  }
})

workload(`setAttribute x${COUNT}`, function* (doc) {
  const elements = Array.from({ length: COUNT }, () => doc.createElement('div'))
  yield () => {
    for (let i = 0; i < COUNT; i++) {
      elements[i].setAttribute('data-index', 'value')
    }
  }
})

workload(`getAttribute x${COUNT}`, function* (doc) {
  const elements = Array.from({ length: COUNT }, () => {
    const element = doc.createElement('div')
    element.setAttribute('data-index', 'value')
    return element
  })
  yield () => {
    let length = 0
    for (let i = 0; i < COUNT; i++) {
      length += elements[i].getAttribute('data-index')?.length ?? 0
    }
    return do_not_optimize(length)
  }
})

workload('textContent of 1000 text children', function* (doc) {
  const parent = doc.createElement('div')
  for (let i = 0; i < 1000; i++) {
    parent.appendChild(doc.createTextNode(`text ${i} `))
  }
  yield () => do_not_optimize(parent.textContent)
})

workload('insertBefore into the middle x1000', function* (doc) {
  yield {
    [0]: () => {
      const parent = filled(doc, 1000)
      let middle = parent.firstChild
      for (let i = 0; i < 500; i++) {
        middle = middle?.nextSibling ?? null
      }
      return [parent, middle, Array.from({ length: 1000 }, () => doc.createElement('b'))] as const
    },
    bench([parent, middle, nodes]: readonly [MiniElement, MiniNode | null, MiniElement[]]) {
      for (const node of nodes) {
        parent.insertBefore(node, middle)
      }
    },
  }
})

workload(`removeChild x${COUNT}`, function* (doc) {
  yield {
    [0]: () => filled(doc, COUNT),
    bench(parent: MiniElement) {
      for (let child = parent.firstChild; child !== null; child = parent.firstChild) {
        parent.removeChild(child)
      }
    },
  }
})

await run()
