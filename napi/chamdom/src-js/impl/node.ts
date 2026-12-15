import { IFACE } from '../generated/ids.ts'
import { check, domException } from '../errors.ts'
import {
  ATTRIBUTE_NODE,
  CDATA_SECTION_NODE,
  COMMENT_NODE,
  CONNECTED,
  DOCUMENT_FRAGMENT_NODE,
  DOCUMENT_NODE,
  DOCUMENT_TYPE_NODE,
  ELEMENT_NODE,
  KIND,
  NS_HTML,
  PREFIXED,
  PROCESSING_INSTRUCTION_NODE,
  TEXT_NODE,
  attributeVersion as nativeAttributeVersion,
  binding,
  elementLocalName,
  isXMLDocument,
  namespaceOf,
  read,
  treeVersion,
} from '../native.ts'
import { NodeImpl } from '../objects.ts'
import { Platform, create } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { nodeId, ownerDocumentOf, registerWrapper, wrap } from '../wrap.ts'
import { syncStates } from './states.ts'
import { attrState, attrValue, isAttr } from './attr.ts'
import { childNodesList, createCollection, staticNodeList } from './collections.ts'
import { instructionAttributes, mutations } from './mutations.ts'
import { liveRanges } from './observers.ts'
import {
  firstChildOf,
  following,
  forEachDescendant,
  indexOf,
  isElementId,
  isInclusiveAncestor,
  isShadowRootId,
  kindOf,
  lastChildOf,
  nextSiblingOf,
  parentOf,
  previousSiblingOf,
  rootOf,
} from './tree.ts'
import { hooks } from './hooks.ts'

export const XMLNS_NAMESPACE = 'http://www.w3.org/2000/xmlns/'
export const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml'

export const idOfSelf = (self: Platform): number => NodeImpl.id(self as NodeImpl)

const qualifiedNameCache: string[] = []

export function qualifiedNameOf(id: number): string {
  if (read(id, KIND) & PREFIXED) {
    return binding.qualifiedName(id)
  }
  return elementLocalName(id)
}

export function htmlUppercasedQualifiedName(id: number): string {
  const name = qualifiedNameOf(id)
  if (namespaceOf(id) === NS_HTML && !isXMLDocument(ownerDocumentOf(id))) {
    if (read(id, KIND) & PREFIXED) {
      return name.toUpperCase()
    }
    const nameId = read(id, 6)
    return (qualifiedNameCache[nameId] ??= asciiUppercase(name))
  }
  return name
}

export const asciiUppercase = (value: string): string => value.replace(/[a-z]+/g, (match) => match.toUpperCase())
const UPPERCASE = /[A-Z]/

export const asciiLowercase = (value: string): string =>
  UPPERCASE.test(value) ? value.replace(/[A-Z]+/g, (match) => match.toLowerCase()) : value

export function nodeName(self: Platform): string {
  const id = idOfSelf(self)
  if (id === 0) {
    const state = attrState(self)
    return state.prefix === null ? state.localName : `${state.prefix}:${state.localName}`
  }
  switch (kindOf(id)) {
    case ELEMENT_NODE:
      return htmlUppercasedQualifiedName(id)
    case TEXT_NODE:
      return '#text'
    case CDATA_SECTION_NODE:
      return '#cdata-section'
    case PROCESSING_INSTRUCTION_NODE:
      return binding.processingInstructionTarget(id)
    case COMMENT_NODE:
      return '#comment'
    case DOCUMENT_NODE:
      return '#document'
    case DOCUMENT_TYPE_NODE:
      return binding.doctype(id)[0]
    default:
      return '#document-fragment'
  }
}

export const isCharacterData = (kind: number): boolean =>
  kind === TEXT_NODE || kind === CDATA_SECTION_NODE || kind === COMMENT_NODE || kind === PROCESSING_INSTRUCTION_NODE

export function textContentOf(self: Platform): string | null {
  const id = idOfSelf(self)
  if (id === 0) {
    return attrValue(self)
  }
  return binding.textContent(id)
}

export function setTextContent(R: Realm, self: Platform, value: string | null): void {
  const id = idOfSelf(self)
  if (id === 0) {
    mutations.setAttrValue(R, self, value ?? '')
    return
  }
  const kind = kindOf(id)
  if (kind === ELEMENT_NODE || kind === DOCUMENT_FRAGMENT_NODE) {
    mutations.replaceAllWithText(R, id, value ?? '')
  } else if (isCharacterData(kind)) {
    mutations.replaceData(R, id, 0, binding.data(id).length, value ?? '')
  }
}

function lookupNamespace(id: number, prefix: string | null): string | null {
  if (id === 0) {
    return null
  }
  switch (kindOf(id)) {
    case ELEMENT_NODE: {
      if (prefix === 'xml') {
        return 'http://www.w3.org/XML/1998/namespace'
      }
      if (prefix === 'xmlns') {
        return XMLNS_NAMESPACE
      }
      const namespace = binding.namespaceUri(id)
      if (namespace !== null && binding.prefix(id) === prefix) {
        return namespace
      }
      const value =
        prefix === null
          ? binding.getAttributeNs(id, XMLNS_NAMESPACE, 'xmlns')
          : binding.getAttributeNs(id, XMLNS_NAMESPACE, prefix)
      const declared = prefix === null ? hasXmlnsDefault(id) : value !== null && attributeHasPrefix(id, prefix)
      if (declared) {
        return value === '' ? null : value
      }
      const parent = parentOf(id)
      return parent !== 0 && isElementId(parent) ? lookupNamespace(parent, prefix) : null
    }
    case DOCUMENT_NODE: {
      const element = documentElementOf(id)
      return element === 0 ? null : lookupNamespace(element, prefix)
    }
    case DOCUMENT_TYPE_NODE:
    case DOCUMENT_FRAGMENT_NODE:
      return null
    default: {
      const parent = parentOf(id)
      return parent !== 0 && isElementId(parent) ? lookupNamespace(parent, prefix) : null
    }
  }
}

const hasXmlnsDefault = (id: number): boolean => {
  const list = binding.attributes(id)
  for (let i = 0; i < list.length; i += 4) {
    if (list[i] === XMLNS_NAMESPACE && list[i + 1] === '' && list[i + 2] === 'xmlns') {
      return true
    }
  }
  return false
}

const attributeHasPrefix = (id: number, prefix: string): boolean => {
  const list = binding.attributes(id)
  for (let i = 0; i < list.length; i += 4) {
    if (list[i] === XMLNS_NAMESPACE && list[i + 1] === 'xmlns' && list[i + 2] === prefix) {
      return true
    }
  }
  return false
}

function lookupPrefix(id: number, namespace: string): string | null {
  const prefix = binding.prefix(id)
  if (binding.namespaceUri(id) === namespace && prefix !== null) {
    return prefix
  }
  const list = binding.attributes(id)
  for (let i = 0; i < list.length; i += 4) {
    if (list[i + 1] === 'xmlns' && list[i + 3] === namespace) {
      return list[i + 2]
    }
  }
  const parent = parentOf(id)
  return parent !== 0 && isElementId(parent) ? lookupPrefix(parent, namespace) : null
}

const elementForLookup = (self: Platform): number => {
  const id = idOfSelf(self)
  if (id === 0) {
    return attrState(self).element
  }
  switch (kindOf(id)) {
    case ELEMENT_NODE:
      return id
    case DOCUMENT_NODE:
      return documentElementOf(id)
    case DOCUMENT_TYPE_NODE:
    case DOCUMENT_FRAGMENT_NODE:
      return 0
    default: {
      const parent = parentOf(id)
      return parent !== 0 && isElementId(parent) ? parent : 0
    }
  }
}

export function documentElementOf(document: number): number {
  for (let child = firstChildOf(document); child !== 0; child = nextSiblingOf(child)) {
    if (isElementId(child)) {
      return child
    }
  }
  return 0
}

function isEqual(a: Platform, b: Platform): boolean {
  const aId = idOfSelf(a)
  const bId = idOfSelf(b)
  if ((aId === 0) !== (bId === 0)) {
    return false
  }
  if (aId === 0) {
    const x = attrState(a)
    const y = attrState(b)
    return x.namespace === y.namespace && x.localName === y.localName && attrValue(a) === attrValue(b)
  }
  return isEqualId(aId, bId)
}

function isEqualId(a: number, b: number): boolean {
  let x = a
  let y = b
  for (;;) {
    if (!isEqualShallow(x, y)) {
      return false
    }
    const xChild = firstChildOf(x)
    const yChild = firstChildOf(y)
    if ((xChild === 0) !== (yChild === 0)) {
      return false
    }
    if (xChild !== 0) {
      x = xChild
      y = yChild
      continue
    }
    for (;;) {
      if (x === a) {
        return true
      }
      const xNext = nextSiblingOf(x)
      const yNext = nextSiblingOf(y)
      if ((xNext === 0) !== (yNext === 0)) {
        return false
      }
      if (xNext !== 0) {
        x = xNext
        y = yNext
        break
      }
      x = parentOf(x)
      y = parentOf(y)
    }
  }
}

function isEqualShallow(a: number, b: number): boolean {
  const kind = kindOf(a)
  if (kind !== kindOf(b)) {
    return false
  }
  switch (kind) {
    case DOCUMENT_TYPE_NODE: {
      const x = binding.doctype(a)
      const y = binding.doctype(b)
      if (x[0] !== y[0] || x[1] !== y[1] || x[2] !== y[2]) {
        return false
      }
      break
    }
    case ELEMENT_NODE: {
      if (
        binding.namespaceUri(a) !== binding.namespaceUri(b) ||
        binding.prefix(a) !== binding.prefix(b) ||
        elementLocalName(a) !== elementLocalName(b)
      ) {
        return false
      }
      const x = binding.attributes(a)
      const y = binding.attributes(b)
      if (x.length !== y.length) {
        return false
      }
      for (let i = 0; i < x.length; i += 4) {
        let found = false
        for (let j = 0; j < y.length; j += 4) {
          if (x[i] === y[j] && x[i + 2] === y[j + 2] && x[i + 3] === y[j + 3]) {
            found = true
            break
          }
        }
        if (!found) {
          return false
        }
      }
      break
    }
    case PROCESSING_INSTRUCTION_NODE:
      if (
        binding.processingInstructionTarget(a) !== binding.processingInstructionTarget(b) ||
        binding.data(a) !== binding.data(b)
      ) {
        return false
      }
      break
    case TEXT_NODE:
    case COMMENT_NODE:
    case CDATA_SECTION_NODE:
      if (binding.data(a) !== binding.data(b)) {
        return false
      }
      break
    default:
      break
  }
  return true
}

const DISCONNECTED = 0x01
const PRECEDING = 0x02
const FOLLOWING = 0x04
const CONTAINS = 0x08
const CONTAINED_BY = 0x10
const IMPLEMENTATION_SPECIFIC = 0x20

function compareDocumentPosition(self: Platform, other: Platform): number {
  if (self === other) {
    return 0
  }
  let node1: Platform = other
  let node2: Platform = self
  let attr1: Platform | null = null
  let attr2: Platform | null = null
  let id1 = idOfSelf(node1)
  let id2 = idOfSelf(node2)
  if (id1 === 0) {
    attr1 = node1
    id1 = attrState(attr1).element
  }
  if (id2 === 0) {
    attr2 = node2
    id2 = attrState(attr2).element
    if (attr1 !== null && id1 !== 0 && id2 === id1) {
      const list = binding.attributes(id2)
      const s1 = attrState(attr1)
      const s2 = attrState(attr2)
      for (let i = 0; i < list.length; i += 4) {
        const namespace = list[i] === '' ? null : list[i]
        if (namespace === s1.namespace && list[i + 2] === s1.localName) {
          return IMPLEMENTATION_SPECIFIC | PRECEDING
        }
        if (namespace === s2.namespace && list[i + 2] === s2.localName) {
          return IMPLEMENTATION_SPECIFIC | FOLLOWING
        }
      }
    }
  }
  if (id1 === 0 || id2 === 0 || rootOf(id1) !== rootOf(id2)) {
    const ordering = id1 < id2 ? PRECEDING : FOLLOWING
    return DISCONNECTED | IMPLEMENTATION_SPECIFIC | ordering
  }
  if ((attr1 === null && isInclusiveAncestor(id1, id2)) || (attr2 !== null && id1 === id2)) {
    return CONTAINS | PRECEDING
  }
  if ((attr2 === null && isInclusiveAncestor(id2, id1)) || (attr1 !== null && id1 === id2)) {
    return CONTAINED_BY | FOLLOWING
  }
  void node2
  return precedes(id1, id2) ? PRECEDING : FOLLOWING
}

function precedes(a: number, b: number): boolean {
  const ancestorsA: number[] = []
  for (let current = a; current !== 0; current = parentOf(current)) {
    ancestorsA.push(current)
  }
  const ancestorsB: number[] = []
  for (let current = b; current !== 0; current = parentOf(current)) {
    ancestorsB.push(current)
  }
  let i = ancestorsA.length - 1
  let j = ancestorsB.length - 1
  while (i >= 0 && j >= 0 && ancestorsA[i] === ancestorsB[j]) {
    i--
    j--
  }
  if (i < 0) {
    return true
  }
  if (j < 0) {
    return false
  }
  for (let sibling = nextSiblingOf(ancestorsA[i]); sibling !== 0; sibling = nextSiblingOf(sibling)) {
    if (sibling === ancestorsB[j]) {
      return true
    }
  }
  return false
}

export function convertNodesIntoNode(R: Realm, document: number, nodes: unknown[]): number {
  const ids = nodes.map((node) =>
    typeof node === 'string' ? binding.createText(document, node) : nodeId(node as object),
  )
  if (ids.length === 1) {
    return ids[0]
  }
  const fragment = binding.createDocumentFragment(document)
  for (const id of ids) {
    mutations.append(R, id, fragment)
  }
  return fragment
}

const nodeSet = (nodes: unknown[]): Set<number> => {
  const set = new Set<number>()
  for (const node of nodes) {
    if (typeof node !== 'string') {
      set.add(nodeId(node as object))
    }
  }
  return set
}

const elementSibling = (id: number, step: (id: number) => number): object | null => {
  for (let current = step(id); current !== 0; current = step(current)) {
    if (isElementId(current)) {
      return wrap(current)
    }
  }
  return null
}

export const ChildNode = {
  before(R: Realm, self: Platform, ...nodes: unknown[]): void {
    const id = idOfSelf(self)
    const parent = parentOf(id)
    if (parent === 0) {
      return
    }
    const excluded = nodeSet(nodes)
    let viable = previousSiblingOf(id)
    while (viable !== 0 && excluded.has(viable)) {
      viable = previousSiblingOf(viable)
    }
    const node = convertNodesIntoNode(R, ownerDocumentOf(id), nodes)
    viable = viable === 0 ? firstChildOf(parent) : nextSiblingOf(viable)
    mutations.preInsert(R, node, parent, viable)
  },
  after(R: Realm, self: Platform, ...nodes: unknown[]): void {
    const id = idOfSelf(self)
    const parent = parentOf(id)
    if (parent === 0) {
      return
    }
    const excluded = nodeSet(nodes)
    let viable = nextSiblingOf(id)
    while (viable !== 0 && excluded.has(viable)) {
      viable = nextSiblingOf(viable)
    }
    const node = convertNodesIntoNode(R, ownerDocumentOf(id), nodes)
    mutations.preInsert(R, node, parent, viable)
  },
  replaceWith(R: Realm, self: Platform, ...nodes: unknown[]): void {
    const id = idOfSelf(self)
    const parent = parentOf(id)
    if (parent === 0) {
      return
    }
    const excluded = nodeSet(nodes)
    let viable = nextSiblingOf(id)
    while (viable !== 0 && excluded.has(viable)) {
      viable = nextSiblingOf(viable)
    }
    const node = convertNodesIntoNode(R, ownerDocumentOf(id), nodes)
    if (parentOf(id) === parent) {
      mutations.replace(R, id, node, parent)
    } else {
      mutations.preInsert(R, node, parent, viable)
    }
  },
  remove(R: Realm, self: Platform): void {
    const id = idOfSelf(self)
    if (parentOf(id) !== 0) {
      mutations.remove(R, id)
    }
  },
  get_previousElementSibling: (_: Realm, self: Platform) => elementSibling(idOfSelf(self), previousSiblingOf),
  get_nextElementSibling: (_: Realm, self: Platform) => elementSibling(idOfSelf(self), nextSiblingOf),
}

const firstElementChild = (id: number): number => {
  for (let child = firstChildOf(id); child !== 0; child = nextSiblingOf(child)) {
    if (isElementId(child)) {
      return child
    }
  }
  return 0
}

const lastElementChild = (id: number): number => {
  for (let child = lastChildOf(id); child !== 0; child = previousSiblingOf(child)) {
    if (isElementId(child)) {
      return child
    }
  }
  return 0
}

export const selectorError = (R: Realm, selectors: string): Error =>
  domException(R, 'SyntaxError', `'${selectors}' is not a valid selector.`)

export const ParentNode = {
  get_children(R: Realm, self: Platform): object {
    const extra = NodeImpl.extra(self as NodeImpl)
    return (extra.children ??= createCollection(R, idOfSelf(self), () => true, { childrenOnly: true }))
  },
  get_firstElementChild: (_: Realm, self: Platform) => wrap(firstElementChild(idOfSelf(self))),
  get_lastElementChild: (_: Realm, self: Platform) => wrap(lastElementChild(idOfSelf(self))),
  get_childElementCount(_: Realm, self: Platform): number {
    let count = 0
    for (let child = firstChildOf(idOfSelf(self)); child !== 0; child = nextSiblingOf(child)) {
      if (isElementId(child)) {
        count++
      }
    }
    return count
  },
  prepend(R: Realm, self: Platform, ...nodes: unknown[]): void {
    const id = idOfSelf(self)
    const node = convertNodesIntoNode(R, ownerDocumentOf(id), nodes)
    mutations.preInsert(R, node, id, firstChildOf(id))
  },
  append(R: Realm, self: Platform, ...nodes: unknown[]): void {
    const id = idOfSelf(self)
    const node = convertNodesIntoNode(R, ownerDocumentOf(id), nodes)
    mutations.preInsert(R, node, id, 0)
  },
  replaceChildren(R: Realm, self: Platform, ...nodes: unknown[]): void {
    const id = idOfSelf(self)
    const node = convertNodesIntoNode(R, ownerDocumentOf(id), nodes)
    mutations.ensureReplaceAllValidity(R, node, id)
    mutations.replaceAll(R, node, id)
  },
  moveBefore(R: Realm, self: Platform, node: object, child: object | null): void {
    mutations.move(R, nodeId(node), idOfSelf(self), child === null ? 0 : nodeId(child))
  },
  querySelector(R: Realm, self: Platform, selectors: string): object | null {
    const root = idOfSelf(self)
    if (selectors.includes(':')) {
      syncStates(root)
    }
    const entry = cachedQuery(root, selectors)
    if (entry?.first !== undefined) {
      return wrap(entry.first)
    }
    const result = binding.querySelector(root, selectors)
    if (result < 0) {
      throw selectorError(R, selectors)
    }
    if (entry !== undefined) {
      entry.first = result
    }
    return wrap(result)
  },
  querySelectorAll(R: Realm, self: Platform, selectors: string): object {
    const root = idOfSelf(self)
    if (selectors.includes(':')) {
      syncStates(root)
    }
    const entry = cachedQuery(root, selectors)
    if (entry?.all !== undefined) {
      return staticNodeList(R, entry.all.slice())
    }
    const result = binding.querySelectorAll(root, selectors)
    if (result === null) {
      throw selectorError(R, selectors)
    }
    const ids = Array.from(result)
    if (entry !== undefined) {
      entry.all = ids
      entry.first = ids[0] ?? 0
    }
    return staticNodeList(R, ids.slice())
  },
  getElementById(_: Realm, self: Platform, elementId: string): object | null {
    return wrap(binding.elementById(idOfSelf(self), elementId))
  },
}

interface CachedQuery {
  tree: number
  attributes: number
  first?: number
  all?: number[]
}

const queries = new Map<string, CachedQuery>()

function cachedQuery(root: number, selectors: string): CachedQuery | undefined {
  if (selectors.includes('empty')) {
    return undefined
  }
  const key = `${root} ${selectors}`
  const tree = treeVersion()
  const attributes = nativeAttributeVersion()
  const entry = queries.get(key)
  if (entry !== undefined && entry.tree === tree && entry.attributes === attributes) {
    return entry
  }
  if (queries.size >= 512) {
    queries.clear()
  }
  const created: CachedQuery = { tree, attributes }
  queries.set(key, created)
  return created
}

export const Node = {
  get_nodeType: (_: Realm, self: Platform) => {
    const id = idOfSelf(self)
    return id === 0 ? ATTRIBUTE_NODE : kindOf(id)
  },
  get_nodeName: (_: Realm, self: Platform) => nodeName(self),
  get_baseURI: (_: Realm, self: Platform) => hooks.baseURL(nodeDocument(self)),
  get_isConnected: (_: Realm, self: Platform) => {
    const id = idOfSelf(self)
    return id !== 0 && (read(id, KIND) & CONNECTED) !== 0
  },
  get_ownerDocument(_: Realm, self: Platform): object | null {
    const id = idOfSelf(self)
    if (id === 0) {
      return wrap(nodeDocument(self))
    }
    return kindOf(id) === DOCUMENT_NODE ? null : wrap(ownerDocumentOf(id))
  },
  getRootNode(_: Realm, self: Platform, options: { composed?: boolean }): object {
    const id = idOfSelf(self)
    if (id === 0) {
      return self
    }
    let root = rootOf(id)
    if (options.composed) {
      while (isShadowRootId(root)) {
        root = rootOf(hooks.shadowHost(root))
      }
    }
    return wrap(root)!
  },
  get_parentNode: (_: Realm, self: Platform) => {
    const id = idOfSelf(self)
    return id === 0 ? null : wrap(parentOf(id))
  },
  get_parentElement: (_: Realm, self: Platform) => {
    const id = idOfSelf(self)
    const parent = id === 0 ? 0 : parentOf(id)
    return parent !== 0 && isElementId(parent) ? wrap(parent) : null
  },
  hasChildNodes: (_: Realm, self: Platform) => {
    const id = idOfSelf(self)
    return id !== 0 && firstChildOf(id) !== 0
  },
  get_childNodes(R: Realm, self: Platform): object {
    const extra = NodeImpl.extra(self as NodeImpl)
    return (extra.childNodes ??= idOfSelf(self) === 0 ? staticNodeList(R, []) : childNodesList(R, idOfSelf(self)))
  },
  get_firstChild: (_: Realm, self: Platform) => {
    const id = idOfSelf(self)
    return id === 0 ? null : wrap(firstChildOf(id))
  },
  get_lastChild: (_: Realm, self: Platform) => {
    const id = idOfSelf(self)
    return id === 0 ? null : wrap(lastChildOf(id))
  },
  get_previousSibling: (_: Realm, self: Platform) => {
    const id = idOfSelf(self)
    return id === 0 ? null : wrap(previousSiblingOf(id))
  },
  get_nextSibling: (_: Realm, self: Platform) => {
    const id = idOfSelf(self)
    return id === 0 ? null : wrap(nextSiblingOf(id))
  },
  get_nodeValue(_: Realm, self: Platform): string | null {
    const id = idOfSelf(self)
    if (id === 0) {
      return attrValue(self)
    }
    return isCharacterData(kindOf(id)) ? binding.data(id) : null
  },
  set_nodeValue(R: Realm, self: Platform, value: string | null): void {
    const id = idOfSelf(self)
    if (id === 0) {
      mutations.setAttrValue(R, self, value ?? '')
    } else if (isCharacterData(kindOf(id))) {
      mutations.replaceData(R, id, 0, binding.data(id).length, value ?? '')
    }
  },
  get_textContent: (_: Realm, self: Platform) => textContentOf(self),
  set_textContent: (R: Realm, self: Platform, value: string | null) => setTextContent(R, self, value),
  normalize(R: Realm, self: Platform): void {
    const id = idOfSelf(self)
    if (id === 0) {
      return
    }
    const texts: number[] = []
    forEachDescendant(id, (node) => {
      if (kindOf(node) === TEXT_NODE) {
        texts.push(node)
      }
    })
    for (const node of texts) {
      if (parentOf(node) === 0 && node !== id) {
        continue
      }
      let length = binding.data(node).length
      if (length === 0) {
        mutations.remove(R, node)
        continue
      }
      let data = ''
      for (let next = nextSiblingOf(node); next !== 0 && kindOf(next) === TEXT_NODE; next = nextSiblingOf(next)) {
        data += binding.data(next)
      }
      mutations.replaceData(R, node, length, 0, data)
      for (let next = nextSiblingOf(node); next !== 0 && kindOf(next) === TEXT_NODE; next = nextSiblingOf(next)) {
        const parent = parentOf(next)
        const index = indexOf(next)
        for (const range of liveRanges(node)) {
          if (range.start === next) {
            range.start = node
            range.startOffset += length
          } else if (range.start === parent && range.startOffset === index) {
            range.start = node
            range.startOffset = length
          }
          if (range.end === next) {
            range.end = node
            range.endOffset += length
          } else if (range.end === parent && range.endOffset === index) {
            range.end = node
            range.endOffset = length
          }
        }
        length += binding.data(next).length
      }
      for (let next = nextSiblingOf(node); next !== 0 && kindOf(next) === TEXT_NODE; next = nextSiblingOf(node)) {
        mutations.remove(R, next)
      }
    }
  },
  cloneNode(R: Realm, self: Platform, deep: boolean): object {
    const id = idOfSelf(self)
    if (id === 0) {
      const state = attrState(self)
      return hooks.createAttr(R, state.document, state.namespace, state.prefix, state.localName, attrValue(self))
    }
    if (isShadowRootId(id)) {
      throw domException(R, 'NotSupportedError', 'ShadowRoot nodes are not clonable.')
    }
    return wrap(mutations.clone(R, id, deep))!
  },
  isEqualNode(_: Realm, self: Platform, other: object | null): boolean {
    return other !== null && isEqual(self, Platform.unwrap(other)!)
  },
  isSameNode(_: Realm, self: Platform, other: object | null): boolean {
    return other !== null && Platform.unwrap(other) === self
  },
  compareDocumentPosition(_: Realm, self: Platform, other: object): number {
    return compareDocumentPosition(self, Platform.unwrap(other)!)
  },
  contains(_: Realm, self: Platform, other: object | null): boolean {
    if (other === null) {
      return false
    }
    const id = idOfSelf(self)
    const otherId = nodeId(other)
    if (id === 0 || otherId === 0) {
      return Platform.unwrap(other) === self
    }
    return isInclusiveAncestor(id, otherId)
  },
  lookupPrefix(_: Realm, self: Platform, namespace: string | null): string | null {
    if (namespace === null || namespace === '') {
      return null
    }
    const element = elementForLookup(self)
    return element === 0 ? null : lookupPrefix(element, namespace)
  },
  lookupNamespaceURI(_: Realm, self: Platform, prefix: string | null): string | null {
    const id = idOfSelf(self)
    const target = id === 0 ? attrState(self).element : id
    return lookupNamespace(target, prefix === '' ? null : prefix)
  },
  isDefaultNamespace(_: Realm, self: Platform, namespace: string | null): boolean {
    const id = idOfSelf(self)
    const target = id === 0 ? attrState(self).element : id
    return lookupNamespace(target, null) === (namespace === '' ? null : namespace)
  },
  insertBefore(R: Realm, self: Platform, node: object, child: object | null): object {
    mutations.preInsert(R, nodeIdOrThrow(R, node), parentIdOrThrow(R, self), child === null ? 0 : nodeId(child))
    return node
  },
  appendChild(R: Realm, self: Platform, node: object): object {
    mutations.preInsert(R, nodeIdOrThrow(R, node), parentIdOrThrow(R, self), 0)
    return node
  },
  replaceChild(R: Realm, self: Platform, node: object, child: object): object {
    mutations.replaceChecked(R, nodeIdOrThrow(R, node), parentIdOrThrow(R, self), nodeId(child))
    return child
  },
  removeChild(R: Realm, self: Platform, child: object): object {
    const parent = idOfSelf(self)
    const id = nodeId(child)
    if (parent === 0 || id === 0 || parentOf(id) !== parent) {
      throw domException(R, 'NotFoundError', 'The node to be removed is not a child of this node.')
    }
    mutations.remove(R, id)
    return child
  },
}

const nodeIdOrThrow = (R: Realm, node: object): number => {
  const id = nodeId(node)
  if (id === 0) {
    throw domException(R, 'HierarchyRequestError', 'Attr nodes cannot be inserted.')
  }
  return id
}

const parentIdOrThrow = (R: Realm, self: Platform): number => {
  const id = idOfSelf(self)
  if (id === 0) {
    throw domException(R, 'HierarchyRequestError', 'Attr nodes cannot have children.')
  }
  return id
}

export const nodeDocument = (self: Platform): number => {
  const id = idOfSelf(self)
  if (id !== 0) {
    return ownerDocumentOf(id)
  }
  const { element, document } = attrState(self)
  return element === 0 ? document : ownerDocumentOf(element)
}

const replaceData = (R: Realm, self: Platform, offset: number, count: number, data: string): void =>
  mutations.replaceData(R, idOfSelf(self), offset, count, data)

export const CharacterData = {
  get_data: (_: Realm, self: Platform) => binding.data(idOfSelf(self)),
  set_data: (R: Realm, self: Platform, value: string) =>
    replaceData(R, self, 0, binding.data(idOfSelf(self)).length, value),
  get_length: (_: Realm, self: Platform) => binding.data(idOfSelf(self)).length,
  substringData(R: Realm, self: Platform, offset: number, count: number): string {
    const data = binding.data(idOfSelf(self))
    if (offset > data.length) {
      throw domException(R, 'IndexSizeError', 'The offset is greater than the length of the data.')
    }
    return data.substring(offset, offset + count)
  },
  appendData(R: Realm, self: Platform, data: string): void {
    replaceData(R, self, binding.data(idOfSelf(self)).length, 0, data)
  },
  insertData: (R: Realm, self: Platform, offset: number, data: string) => replaceData(R, self, offset, 0, data),
  deleteData: (R: Realm, self: Platform, offset: number, count: number) => replaceData(R, self, offset, count, ''),
  replaceData,
  ...ChildNode,
}

const createCharacterData =
  (iface: number, factory: (document: number, data: string) => number) =>
  (R: Realm, newTarget: Function, data: string): object => {
    const id = factory(R.document, data)
    const object = create(R, iface, NodeImpl, [id], newTarget)
    registerWrapper(id, object)
    return object
  }

export const Text = {
  construct: createCharacterData(IFACE.Text, (document, data) => binding.createText(document, data)),
  splitText(R: Realm, self: Platform, offset: number): object {
    return wrap(mutations.splitText(R, idOfSelf(self), offset))!
  },
  get_wholeText(_: Realm, self: Platform): string {
    let start = idOfSelf(self)
    while (previousSiblingOf(start) !== 0 && kindOf(previousSiblingOf(start)) === TEXT_NODE) {
      start = previousSiblingOf(start)
    }
    let text = ''
    for (let node = start; node !== 0 && kindOf(node) === TEXT_NODE; node = nextSiblingOf(node)) {
      text += binding.data(node)
    }
    return text
  },
  get_assignedSlot: (_: Realm, self: Platform) => wrap(hooks.assignedSlot(idOfSelf(self))),
}

export const Comment = {
  construct: createCharacterData(IFACE.Comment, (document, data) => binding.createComment(document, data)),
}

const XML_NAME_START =
  ':A-Z_a-z\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u02FF\\u0370-\\u037D\\u037F-\\u1FFF\\u200C\\u200D\\u2070-\\u218F\\u2C00-\\u2FEF\\u3001-\\uD7FF\\uF900-\\uFDCF\\uFDF0-\\uFFFD\\u{10000}-\\u{EFFFF}'
const PSEUDO_REFERENCE = '&#[0-9]+;|&#x[0-9a-fA-F]+;|&(?:amp|lt|gt|quot|apos);'
const PSEUDO_ATTRIBUTE = new RegExp(
  `([${XML_NAME_START}][${XML_NAME_START}\\-.0-9\\u00B7\\u0300-\\u036F\\u203F\\u2040]*)[\\t\\n\\r ]*=[\\t\\n\\r ]*(?:"((?:[^"<&]|${PSEUDO_REFERENCE})*)"|'((?:[^'<&]|${PSEUDO_REFERENCE})*)')`,
  'uy',
)
const PSEUDO_SPACE = /[\t\n\r ]+/y
const PREDEFINED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

const isXMLChar = (code: number): boolean =>
  code === 0x9 ||
  code === 0xa ||
  code === 0xd ||
  (code >= 0x20 && code <= 0xd7ff) ||
  (code >= 0xe000 && code <= 0xfffd) ||
  (code >= 0x10000 && code <= 0x10ffff)

function decodePseudoAttributeValue(value: string): string | null {
  let legal = true
  const decoded = value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (_, reference: string) => {
    if (reference[0] !== '#') {
      return PREDEFINED_ENTITIES[reference]
    }
    const code = reference[1] === 'x' ? parseInt(reference.slice(2), 16) : parseInt(reference.slice(1), 10)
    if (!isXMLChar(code)) {
      legal = false
      return ''
    }
    return String.fromCodePoint(code)
  })
  return legal ? decoded : null
}

function parsePseudoAttributes(data: string): Map<string, string> | null {
  const result = new Map<string, string>()
  let index = 0
  let separated = true
  for (;;) {
    PSEUDO_SPACE.lastIndex = index
    if (PSEUDO_SPACE.test(data)) {
      index = PSEUDO_SPACE.lastIndex
      separated = true
    }
    if (index === data.length) {
      return result
    }
    PSEUDO_ATTRIBUTE.lastIndex = index
    const match = separated ? PSEUDO_ATTRIBUTE.exec(data) : null
    if (match === null) {
      return null
    }
    const value = decodePseudoAttributeValue(match[2] ?? match[3])
    if (value === null || result.has(match[1])) {
      return null
    }
    result.set(match[1], value)
    index = PSEUDO_ATTRIBUTE.lastIndex
    separated = false
  }
}

const instructionAttributeMap = (id: number): Map<string, string> =>
  instructionAttributes.get(id) ?? parsePseudoAttributes(binding.data(id)) ?? new Map()

function updateDataFromAttributes(R: Realm, id: number, attributes: Map<string, string>): void {
  const data = [...attributes]
    .map(
      ([name, value]) =>
        `${name}="${value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')}"`,
    )
    .join(' ')
  mutations.replaceData(R, id, 0, binding.data(id).length, data)
  instructionAttributes.set(id, attributes)
}

const validAttributeName = (R: Realm, name: string): void => {
  if (!binding.isValidAttributeLocalName(name)) {
    throw domException(R, 'InvalidCharacterError', `'${name}' is not a valid attribute name.`)
  }
}

export const ProcessingInstruction = {
  construct(R: Realm, newTarget: Function, target: string, data: string): object {
    const id = check(R, binding.createProcessingInstruction(R.document, target, data))
    const object = create(R, IFACE.ProcessingInstruction, NodeImpl, [id], newTarget)
    registerWrapper(id, object)
    return object
  },
  get_target: (_: Realm, self: Platform) => binding.processingInstructionTarget(idOfSelf(self)),
  hasAttributes: (_: Realm, self: Platform) => instructionAttributeMap(idOfSelf(self)).size > 0,
  getAttributeNames: (_: Realm, self: Platform) => [...instructionAttributeMap(idOfSelf(self)).keys()],
  getAttribute: (_: Realm, self: Platform, name: string) => instructionAttributeMap(idOfSelf(self)).get(name) ?? null,
  hasAttribute: (_: Realm, self: Platform, name: string) => instructionAttributeMap(idOfSelf(self)).has(name),
  setAttribute(R: Realm, self: Platform, name: string, value: string): void {
    validAttributeName(R, name)
    const id = idOfSelf(self)
    updateDataFromAttributes(R, id, new Map(instructionAttributeMap(id)).set(name, value))
  },
  removeAttribute(R: Realm, self: Platform, name: string): void {
    const id = idOfSelf(self)
    const attributes = new Map(instructionAttributeMap(id))
    attributes.delete(name)
    updateDataFromAttributes(R, id, attributes)
  },
  toggleAttribute(R: Realm, self: Platform, name: string, force?: boolean): boolean {
    validAttributeName(R, name)
    const id = idOfSelf(self)
    const attributes = new Map(instructionAttributeMap(id))
    if (!attributes.has(name)) {
      if (force === false) {
        return false
      }
      updateDataFromAttributes(R, id, attributes.set(name, ''))
      return true
    }
    if (force !== true) {
      attributes.delete(name)
      updateDataFromAttributes(R, id, attributes)
      return false
    }
    return true
  },
}

export const CDATASection = {}

export const DocumentType = {
  get_name: (_: Realm, self: Platform) => binding.doctype(idOfSelf(self))[0],
  get_publicId: (_: Realm, self: Platform) => binding.doctype(idOfSelf(self))[1],
  get_systemId: (_: Realm, self: Platform) => binding.doctype(idOfSelf(self))[2],
  ...ChildNode,
}

export const DocumentFragment = {
  construct(R: Realm, newTarget: Function): object {
    const id = binding.createDocumentFragment(R.document)
    const object = create(R, IFACE.DocumentFragment, NodeImpl, [id], newTarget)
    registerWrapper(id, object)
    return object
  },
  ...ParentNode,
}

export { following, indexOf, isAttr, check }

export const childIndex = indexOf
export const XML_DOCUMENT_CHECK = isXMLDocument
export const DOCUMENT_FRAGMENT = DOCUMENT_FRAGMENT_NODE
export const nodeIdOf = nodeId
export const isHTMLNamespace = (id: number): boolean => namespaceOf(id) === NS_HTML
