import { types } from 'node:util'

import { type NativeBinding, loadBinding } from './load-binding.ts'

const { binding: loaded, target } = loadBinding()

const wellFormed = (value: unknown): unknown => {
  if (typeof value === 'string') {
    return value.toWellFormed()
  }
  if (Array.isArray(value)) {
    return value.map(wellFormed)
  }
  if (typeof value === 'object' && value !== null && !ArrayBuffer.isView(value) && !types.isAnyArrayBuffer(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, wellFormed(item)]))
  }
  return value
}

// HACK: emnapi's napi_get_value_string_utf8 joins a lone surrogate with the next code unit; V8 gives U+FFFD.
export const binding: NativeBinding =
  target === 'native'
    ? loaded
    : (Object.fromEntries(
        Object.entries(loaded).map(([name, value]) => [
          name,
          typeof value === 'function'
            ? (...args: unknown[]) => Reflect.apply(value, undefined, args.map(wellFormed))
            : value,
        ]),
      ) as NativeBinding)

export const PARENT = 0
export const FIRST_CHILD = 1
export const LAST_CHILD = 2
export const PREVIOUS_SIBLING = 3
export const NEXT_SIBLING = 4
export const KIND = 5
export const NAME = 6
export const OWNER_DOCUMENT = 8
export const CHILD_VERSION = 9

export const TYPE_MASK = 0xf
export const NAMESPACE_SHIFT = 4
export const NAMESPACE_MASK = 0b11 << NAMESPACE_SHIFT
export const CONNECTED = 1 << 6
export const SHADOW_ROOT = 1 << 7
export const WRAPPED = 1 << 8
export const PREFIXED = 1 << 9
export const XML_DOCUMENT = 1 << 10
export const NOT_DEFINED = 1 << 11
export const SCRIPT_STARTED = 1 << 12
export const GROUP_ROOT = 1 << 13
export const NULL_REGISTRY = 1 << 14
export const INHERIT_REGISTRY = 1 << 15

export const NS_OTHER = 0
export const NS_HTML = 1
export const NS_SVG = 2
export const NS_MATHML = 3

export const ELEMENT_NODE = 1
export const ATTRIBUTE_NODE = 2
export const TEXT_NODE = 3
export const CDATA_SECTION_NODE = 4
export const PROCESSING_INSTRUCTION_NODE = 7
export const COMMENT_NODE = 8
export const DOCUMENT_NODE = 9
export const DOCUMENT_TYPE_NODE = 10
export const DOCUMENT_FRAGMENT_NODE = 11

const FIELDS = 10
const PAGE_COUNT = 0
const TREE_VERSION = 1
const FRAMES_VERSION = 2
const ADOPTED_COUNT = 3
const ATTRIBUTE_VERSION = 4
const RESOURCE_COUNT = 5

const view = (buffer: ArrayBuffer | Uint32Array): Uint32Array =>
  buffer instanceof Uint32Array ? buffer : new Uint32Array(buffer)

const header = view(binding.header())
const pages: Uint32Array[] = []

const loadPage = (index: number): Uint32Array => {
  while (pages.length <= index && pages.length < header[PAGE_COUNT]) {
    pages.push(view(binding.page(pages.length)))
  }
  return pages[index]
}

export function read(id: number, field: number): number {
  const page = 31 - Math.clz32((id >>> 8) + 1)
  return (pages[page] ?? loadPage(page))[(id - (((1 << page) - 1) << 8)) * FIELDS + field]
}

export function write(id: number, field: number, value: number): void {
  const page = 31 - Math.clz32((id >>> 8) + 1)
  ;(pages[page] ?? loadPage(page))[(id - (((1 << page) - 1) << 8)) * FIELDS + field] = value
}

export const treeVersion = (): number => header[TREE_VERSION]

export const framesVersion = (): number => header[FRAMES_VERSION]

export const adoptedCount = (): number => header[ADOPTED_COUNT]

export const attributeVersion = (): number => header[ATTRIBUTE_VERSION]

export const touchAttributes = (): void => {
  header[ATTRIBUTE_VERSION]++
}

export const resourceCount = (): number => header[RESOURCE_COUNT]

export const nodeType = (id: number): number => read(id, KIND) & TYPE_MASK

export const namespaceOf = (id: number): number => (read(id, KIND) & NAMESPACE_MASK) >>> NAMESPACE_SHIFT

export const isConnected = (id: number): boolean => (read(id, KIND) & CONNECTED) !== 0

const localNames: string[] = []

export const localNameOf = (nameId: number): string => (localNames[nameId] ??= binding.localName(nameId))

export const elementLocalName = (id: number): string => localNameOf(read(id, NAME))

export const isHTMLElement = (id: number): boolean => {
  const kind = read(id, KIND)
  return (kind & TYPE_MASK) === ELEMENT_NODE && (kind & NAMESPACE_MASK) >>> NAMESPACE_SHIFT === NS_HTML
}

export const isElement = (id: number): boolean => nodeType(id) === ELEMENT_NODE

export const isXMLDocument = (document: number): boolean => (read(document, KIND) & XML_DOCUMENT) !== 0

export const ERROR_NAMES = [
  'HierarchyRequestError',
  'NotFoundError',
  'InvalidCharacterError',
  'NamespaceError',
  'SyntaxError',
  'InUseAttributeError',
  'NotSupportedError',
  'InvalidStateError',
  'IndexSizeError',
]
