import * as native from 'chamdom/binding.js'

const FIELDS = 8
const PARENT = 0
const FIRST_CHILD = 1
const LAST_CHILD = 2
const PREVIOUS_SIBLING = 3
const NEXT_SIBLING = 4
const KIND = 5
const NAME = 6
const NEXT_SLOT = 0
const PAGE_COUNT = 1
const FIRST_PAGE_SLOTS = 256
const ELEMENT = 1
const TEXT = 3
const ERRORS = ['', 'HierarchyRequestError', 'NotFoundError']

export type Variant = 'calls' | 'shared' | 'shared-create'

export function createDom(variant: Variant) {
  const atomIds = new Map<string, number>()
  const atomNames: string[] = []

  const atom = (name: string): number => {
    let id = atomIds.get(name)
    if (id === undefined) {
      id = native.intern(name)
      atomIds.set(name, id)
      atomNames[id] = name
    }
    return id
  }

  const check = (status: number): void => {
    if (status !== 0) {
      throw new DOMException('The operation would yield an incorrect node tree.', ERRORS[status])
    }
  }

  const locate = (pages: Uint32Array[], id: number, field: number): [Uint32Array, number] => {
    const page = 31 - Math.clz32(Math.floor(id / FIRST_PAGE_SLOTS) + 1)
    return [pages[page], (id - ((1 << page) - 1) * FIRST_PAGE_SLOTS) * FIELDS + field]
  }

  const readShared = (doc: Document, id: number, field: number): number => {
    const page = 31 - Math.clz32((id >>> 8) + 1)
    return doc.pages[page][(id - (((1 << page) - 1) << 8)) * FIELDS + field]
  }

  const readByCall = (doc: Document, id: number, field: number): number => native.get(doc.store, id, field)

  const read = variant === 'calls' ? readByCall : readShared

  class Document {
    readonly store = native.createStore()
    readonly header = new Uint32Array(native.header(this.store))
    readonly pages: Uint32Array[] = []
    readonly wrappers: (Node | undefined)[] = []

    sync(): void {
      while (this.pages.length < this.header[PAGE_COUNT]) {
        this.pages.push(new Uint32Array(native.page(this.store, this.pages.length)))
      }
    }

    wrap(id: number): Node | null {
      if (id === 0) {
        return null
      }
      return (this.wrappers[id] ??= read(this, id, KIND) === TEXT ? new Text(this, id) : new Element(this, id))
    }

    createElement(name: string): Element {
      const id =
        variant === 'shared-create' ? this.allocate(ELEMENT, atom(name)) : native.createElement(this.store, atom(name))
      this.sync()
      return this.wrap(id) as Element
    }

    createTextNode(data: string): Text {
      const id = native.createText(this.store, `${data}`)
      this.sync()
      return this.wrap(id) as Text
    }

    allocate(kind: number, name: number): number {
      const id = this.header[NEXT_SLOT]
      if (id >= ((1 << this.pages.length) - 1) * FIRST_PAGE_SLOTS) {
        native.reserve(this.store, id + 1)
        this.sync()
      }
      this.header[NEXT_SLOT] = id + 1
      const [kindPage, kindIndex] = locate(this.pages, id, KIND)
      kindPage[kindIndex] = kind
      const [namePage, nameIndex] = locate(this.pages, id, NAME)
      namePage[nameIndex] = name
      return id
    }
  }

  class Node {
    readonly doc: Document
    readonly id: number

    constructor(doc: Document, id: number) {
      this.doc = doc
      this.id = id
    }

    get nodeType(): number {
      return read(this.doc, this.id, KIND) & 0xf
    }

    get parentNode(): Node | null {
      return this.doc.wrap(read(this.doc, this.id, PARENT))
    }

    get firstChild(): Node | null {
      return this.doc.wrap(read(this.doc, this.id, FIRST_CHILD))
    }

    get lastChild(): Node | null {
      return this.doc.wrap(read(this.doc, this.id, LAST_CHILD))
    }

    get previousSibling(): Node | null {
      return this.doc.wrap(read(this.doc, this.id, PREVIOUS_SIBLING))
    }

    get nextSibling(): Node | null {
      return this.doc.wrap(read(this.doc, this.id, NEXT_SIBLING))
    }

    get textContent(): string | null {
      return native.textContent(this.doc.store, this.id)
    }

    set textContent(value: string | null) {
      native.setTextContent(this.doc.store, this.id, value ?? '')
      this.doc.sync()
    }

    appendChild<T extends Node>(node: T): T {
      return this.insertBefore(node, null)
    }

    insertBefore<T extends Node>(node: T, child: Node | null): T {
      check(native.insertBefore(this.doc.store, this.id, node.id, child === null ? 0 : child.id))
      return node
    }

    removeChild<T extends Node>(child: T): T {
      check(native.removeChild(this.doc.store, this.id, child.id))
      return child
    }
  }

  class Element extends Node {
    get localName(): string {
      return atomNames[read(this.doc, this.id, NAME)]
    }

    getAttribute(name: string): string | null {
      return native.getAttribute(this.doc.store, this.id, atom(name))
    }

    setAttribute(name: string, value: string): void {
      native.setAttribute(this.doc.store, this.id, atom(name), `${value}`)
    }
  }

  class Text extends Node {}

  return { Document, Node, Element, Text }
}
