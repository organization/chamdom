import { IFACE } from './generated/ids.ts'
import { htmlInterface, svgInterface } from './impl/html-elements.ts'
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
  adoptedCount,
  binding,
  localNameOf,
  namespaceOf,
  read,
  write,
} from './native.ts'
import { NodeImpl } from './objects.ts'
import { Platform, create } from './platform.ts'
import type { Realm } from './realm.ts'

const wrappers: (object | undefined)[] = []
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
      return svgInterface(localNameOf(read(id, NAME)))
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

interface Group {
  document: number
  wrappers: Map<number, object>
  token: object
  keep?: object
}

const pinned: boolean[] = []
const groups: (WeakRef<Group> | undefined)[] = []
const tokens: (object | undefined)[] = []
let collected: (document: number) => void = () => {}

const registry = new FinalizationRegistry<{ document: number; token: object }>(({ document, token }) => {
  if (tokens[document] === token) {
    tokens[document] = undefined
    groups[document] = undefined
    collected(document)
  }
})

export const onCollected = (callback: (document: number) => void): void => {
  collected = callback
}

function groupOf(document: number): Group {
  let group = groups[document]?.deref()
  if (group === undefined) {
    const token = {}
    group = { document, wrappers: new Map(), token }
    groups[document] = new WeakRef(group)
    tokens[document] = token
    registry.register(group, { document, token }, token)
  }
  return group
}

export function pinDocument(document: number): void {
  pinned[document] = true
  const group = groups[document]?.deref()
  if (group !== undefined) {
    for (const [id, object] of group.wrappers) {
      wrappers[id] = object
    }
    group.wrappers.clear()
  }
}

export const retain = (id: number): object | undefined => {
  const document = ownerDocumentOf(id)
  return pinned[document] === true ? undefined : groupOf(document)
}

export function tie<T extends object>(object: T, owner: number | object): T {
  const keep = typeof owner === 'object' ? owner : owner === 0 ? undefined : retain(owner)
  if (keep !== undefined) {
    Platform.keep(Platform.unwrap(object)!, keep)
  }
  return object
}

export const retainDocument = (document: number, keep: object | undefined): void => {
  if (pinned[document] !== true && keep !== undefined) {
    groupOf(document).keep = keep
  }
}

export function peekWrapper(id: number): object | undefined {
  const object = wrappers[id]
  if (object !== undefined || (read(id, KIND) & WRAPPED) === 0) {
    return object
  }
  return groups[ownerDocumentOf(id)]?.deref()?.wrappers.get(id)
}

export function registerWrapper(id: number, object: object): void {
  write(id, KIND, read(id, KIND) | WRAPPED)
  const document = ownerDocumentOf(id)
  if (pinned[document] === true) {
    wrappers[id] = object
    return
  }
  const group = groupOf(document)
  group.wrappers.set(id, object)
  Platform.keep(Platform.unwrap(object)!, group)
}

export function syncAdopted(): void {
  if (adoptedCount() === 0) {
    return
  }
  const moved = binding.takeAdopted()
  for (let index = 0; index < moved.length; index += 2) {
    const id = moved[index]
    const previous = moved[index + 1]
    let object: object | undefined
    if (pinned[previous] === true) {
      object = wrappers[id]
      wrappers[id] = undefined
    } else {
      const group = groups[previous]?.deref()
      object = group?.wrappers.get(id)
      group?.wrappers.delete(id)
    }
    if (object !== undefined) {
      Platform.keep(Platform.unwrap(object)!, undefined)
      registerWrapper(id, object)
    }
  }
}

export function forgetReleased(ids: Uint32Array): void {
  for (const id of ids) {
    wrappers[id] = undefined
    if (tokens[id] !== undefined) {
      registry.unregister(tokens[id])
      tokens[id] = undefined
      groups[id] = undefined
    }
    pinned[id] = false
    documentRealms[id] = undefined
    documentInterfaces[id] = undefined
  }
}

export function wrap(id: number): object | null {
  if (id === 0) {
    return null
  }
  return wrappers[id] ?? peekWrapper(id) ?? createWrapper(id)
}

function createWrapper(id: number): object {
  const kind = read(id, KIND)
  const R = realmOfNode(id)
  let iface = interfaceOf(id, kind)
  while (R.classes[iface] === undefined) {
    iface = parentInterface(iface)
  }
  const object = create(R, iface, NodeImpl, [id])
  registerWrapper(id, object)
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

export const wrapSelf = (self: Platform): object => peekWrapper(NodeImpl.id(self as NodeImpl)) ?? self
