import { IFACE } from './generated/ids.ts'
import { htmlInterface } from './impl/html-elements.ts'
import {
  CDATA_SECTION_NODE,
  COMMENT_NODE,
  DOCUMENT_FRAGMENT_NODE,
  DOCUMENT_NODE,
  DOCUMENT_TYPE_NODE,
  ELEMENT_NODE,
  KIND,
  NAME,
  NS_HTML,
  NS_MATHML,
  NS_SVG,
  OWNER_DOCUMENT,
  PROCESSING_INSTRUCTION_NODE,
  SHADOW_ROOT,
  TEXT_NODE,
  WRAPPED,
  localNameOf,
  namespaceOf,
  read,
  write,
} from './native.ts'
import { NodeImpl } from './objects.ts'
import { Platform, create } from './platform.ts'
import type { Realm } from './realm.ts'

export const wrappers: (object | undefined)[] = []
export const documentRealms: (Realm | undefined)[] = []
export const documentInterfaces: (number | undefined)[] = []
export const elementInterfaces: (number | undefined)[] = []

export const realmOf = (document: number): Realm => {
  const realm = documentRealms[document]
  if (realm === undefined) {
    throw new Error(`chamdom: document ${document} has no realm`)
  }
  return realm
}

export const ownerDocumentOf = (id: number): number =>
  (read(id, KIND) & 0xf) === DOCUMENT_NODE ? id : read(id, OWNER_DOCUMENT)

export const realmOfNode = (id: number): Realm => realmOf(ownerDocumentOf(id))

const elementInterface = (id: number): number => {
  const custom = elementInterfaces[id]
  if (custom !== undefined) {
    return custom
  }
  switch (namespaceOf(id)) {
    case NS_HTML:
      return htmlInterface(localNameOf(read(id, NAME)))
    case NS_SVG:
      return (IFACE as Record<string, number>).SVGElement ?? IFACE.Element
    case NS_MATHML:
      return (IFACE as Record<string, number>).MathMLElement ?? IFACE.Element
    default:
      return IFACE.Element
  }
}

const interfaceOf = (id: number, kind: number): number => {
  switch (kind & 0xf) {
    case ELEMENT_NODE:
      return elementInterface(id)
    case TEXT_NODE:
      return IFACE.Text
    case CDATA_SECTION_NODE:
      return IFACE.CDATASection
    case COMMENT_NODE:
      return IFACE.Comment
    case PROCESSING_INSTRUCTION_NODE:
      return IFACE.ProcessingInstruction
    case DOCUMENT_NODE:
      return documentInterfaces[id] ?? IFACE.Document
    case DOCUMENT_TYPE_NODE:
      return IFACE.DocumentType
    case DOCUMENT_FRAGMENT_NODE:
      return kind & SHADOW_ROOT ? IFACE.ShadowRoot : IFACE.DocumentFragment
    default:
      throw new Error(`chamdom: node ${id} has unknown kind ${kind}`)
  }
}

export function wrap(id: number): object | null {
  if (id === 0) {
    return null
  }
  return wrappers[id] ?? createWrapper(id)
}

function createWrapper(id: number): object {
  const kind = read(id, KIND)
  const R = realmOfNode(id)
  let iface = interfaceOf(id, kind)
  while (R.classes[iface] === undefined) {
    iface = parentInterface(iface)
  }
  const object = create(R, iface, NodeImpl, [id])
  wrappers[id] = object
  write(id, KIND, kind | WRAPPED)
  return object
}

const parentInterface = (iface: number): number => {
  if (iface >= IFACE.HTMLElement && iface !== IFACE.HTMLElement) {
    return IFACE.HTMLElement
  }
  return IFACE.Element
}

export const nodeId = (value: object): number => {
  const target = Platform.unwrap(value)
  return target !== null && NodeImpl.isNode(target) ? NodeImpl.id(target) : 0
}

export const idOf = (self: Platform): number => NodeImpl.id(self as NodeImpl)

export const wrapSelf = (self: Platform): object => wrappers[NodeImpl.id(self as NodeImpl)] ?? self
