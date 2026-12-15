import { IFACE } from './generated/ids.ts'
import { htmlInterface, svgInterface } from './impl/html-elements.ts'
import {
  CDATA_SECTION_NODE,
  COMMENT_NODE,
  DOCUMENT_FRAGMENT_NODE,
  DOCUMENT_NODE,
  DOCUMENT_TYPE_NODE,
  CONNECTED,
  ELEMENT_NODE,
  FIRST_CHILD,
  GROUP_ROOT,
  KIND,
  NAME,
  NEXT_SIBLING,
  NS_HTML,
  NS_MATHML,
  NS_SVG,
  OWNER_DOCUMENT,
  PARENT,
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
  let realm = documentRealms[document]
  for (let source = realm === undefined ? binding.templateSource(document) : 0; source !== 0 && realm === undefined;) {
    realm = documentRealms[source]
    documentRealms[document] = realm
    source = realm === undefined ? binding.templateSource(source) : 0
  }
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
  if (group === undefined) {
    return
  }
  registry.unregister(group.token)
  tokens[document] = undefined
  groups[document] = undefined
  for (const [id, object] of group.wrappers) {
    Platform.keep(Platform.unwrap(object)!, undefined)
    wrappers[id] = object
    strongLive++
  }
}

export const retain = (id: number): object | undefined => {
  const document = ownerDocumentOf(id)
  return pinned[document] === true ? (wrap(id) ?? undefined) : groupOf(document)
}

interface Held {
  root: number
  ids: Set<number>
  ref: WeakRef<Detached>
}

interface Detached {
  held: Held
  members: Map<number, object>
}

const detached = new Map<number, WeakRef<Detached>>()
const memberOf: (WeakRef<Detached> | undefined)[] = []
let strongCreated = 0
let strongLive = 0
let liveAtSweep = 0
let exact = true
let released: (ids: Uint32Array) => void = () => {}

let shadowProbe = (): boolean => true

export const onNodesReleased = (callback: (ids: Uint32Array) => void, shadows: () => boolean): void => {
  released = callback
  shadowProbe = shadows
}

const detachedRegistry = new FinalizationRegistry<Held>(({ root, ref, ids }) => {
  for (const id of ids) {
    if (memberOf[id] === ref) {
      memberOf[id] = undefined
      write(id, KIND, read(id, KIND) & ~WRAPPED)
    }
  }
  if (detached.get(root) === ref) {
    detached.delete(root)
    const freed = binding.releaseDetached(root)
    if (freed.length > 0) {
      released(freed)
    }
  }
})

function upward(node: number): number {
  const parent = read(node, PARENT)
  return parent !== 0 || (read(node, KIND) & SHADOW_ROOT) === 0 ? parent : read(node, NAME)
}

function groupRoot(id: number): number {
  let node = id
  for (let next = upward(node); next !== 0; next = upward(node)) {
    node = next
  }
  return node
}

function detachedGroup(root: number): Detached {
  let group = detached.get(root)?.deref()
  if (group === undefined) {
    const held: Held = { root, ids: new Set(), ref: undefined as unknown as WeakRef<Detached> }
    const created: Detached = { held, members: new Map() }
    held.ref = new WeakRef(created)
    detached.set(root, held.ref)
    detachedRegistry.register(created, held)
    write(root, KIND, read(root, KIND) | GROUP_ROOT)
    group = created
  }
  return group
}

function join(group: Detached, id: number, object: object): void {
  group.members.set(id, object)
  group.held.ids.add(id)
  memberOf[id] = group.held.ref
  Platform.keep(Platform.unwrap(object)!, group)
}

function leave(id: number): object | undefined {
  const group = memberOf[id]?.deref()
  memberOf[id] = undefined
  const object = group?.members.get(id)
  group?.members.delete(id)
  group?.held.ids.delete(id)
  return object
}

function strengthen(id: number): void {
  const object = leave(id)
  if (object !== undefined) {
    Platform.keep(Platform.unwrap(object)!, undefined)
    wrappers[id] = object
    strongLive++
  }
}

function placeDetached(id: number, object: object, root: number): void {
  if ((read(root, KIND) & 0xf) === DOCUMENT_NODE) {
    wrappers[id] = object
    strongLive++
    return
  }
  join(detachedGroup(root), id, object)
}

function sweep(): void {
  strongCreated = 0
  const roots = new Map<number, number>()
  const rootOf = (id: number): number => {
    const path: number[] = []
    let node = id
    let root = roots.get(node)
    while (root === undefined) {
      path.push(node)
      const next = upward(node)
      if (next === 0) {
        root = node
      } else {
        node = next
        root = roots.get(node)
      }
    }
    for (const visited of path) {
      roots.set(visited, root)
    }
    return root
  }
  for (let id = 1; id < wrappers.length; id++) {
    const object = wrappers[id]
    if (object === undefined) {
      continue
    }
    const kind = read(id, KIND)
    if ((kind & CONNECTED) !== 0 || (kind & 0xf) === DOCUMENT_NODE || pinned[ownerDocumentOf(id)] !== true) {
      continue
    }
    wrappers[id] = undefined
    strongLive--
    placeDetached(id, object, rootOf(id))
  }
  let members = 0
  for (const ref of [...detached.values()]) {
    const group = ref.deref()
    if (group === undefined) {
      continue
    }
    members += group.members.size
    for (const id of [...group.members.keys()]) {
      if ((read(id, KIND) & CONNECTED) !== 0) {
        strengthen(id)
      } else if (rootOf(id) !== group.held.root) {
        const object = leave(id)!
        placeDetached(id, object, rootOf(id))
      }
    }
  }
  liveAtSweep = strongLive + members
  exact = true
}

const isDetachedParent = (id: number): boolean => id !== 0 && (read(id, KIND) & CONNECTED) === 0

export function noteRemoval(parent: number, other = 0): void {
  if (detached.size > 0 && (isDetachedParent(parent) || isDetachedParent(other))) {
    exact = false
  }
}

function moveMembers(from: Detached, into: Detached): void {
  for (const [id, object] of from.members) {
    leave(id)
    join(into, id, object)
  }
}

function merge(group: Detached, root: number): void {
  const target = detached.get(root)?.deref()
  if (target !== undefined && target.members.size >= group.members.size) {
    moveMembers(group, target)
    return
  }
  if (target !== undefined) {
    moveMembers(target, group)
  }
  detached.delete(group.held.root)
  group.held.root = root
  detached.set(root, group.held.ref)
  write(root, KIND, read(root, KIND) | GROUP_ROOT)
}

function regroupSubtree(start: number): void {
  const connected = (read(start, KIND) & CONNECTED) !== 0
  const root = connected ? 0 : groupRoot(start)
  const shadows = shadowProbe()
  const pending = [start]
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    const group = memberOf[id]?.deref()
    if (group !== undefined) {
      if (connected) {
        strengthen(id)
      } else if (group.held.root !== root) {
        const object = leave(id)!
        join(detachedGroup(root), id, object)
      }
    }
    const kind = read(id, KIND)
    if (id !== root && (kind & GROUP_ROOT) !== 0) {
      write(id, KIND, kind & ~GROUP_ROOT)
    }
    const shadow = (kind & 0xf) === ELEMENT_NODE && shadows ? binding.shadowRoot(id) : 0
    if (shadow !== 0) {
      pending.push(shadow)
    }
    for (let child = read(id, FIRST_CHILD); child !== 0; child = read(child, NEXT_SIBLING)) {
      pending.push(child)
    }
  }
}

export function regroup(node: number, parent: number): void {
  if (detached.size === 0 || node === 0 || parent === 0) {
    return
  }
  const kind = read(node, KIND)
  const fragment = (kind & 0xf) === DOCUMENT_FRAGMENT_NODE && read(node, PARENT) === 0
  if (!exact || (kind & SHADOW_ROOT) !== 0) {
    regroupSubtree(fragment ? parent : node)
    return
  }
  if (!fragment && (kind & GROUP_ROOT) !== 0) {
    write(node, KIND, kind & ~GROUP_ROOT)
  }
  const group = detached.get(node)?.deref()
  if (group === undefined) {
    return
  }
  const kept = fragment && memberOf[node] === group.held.ref ? leave(node) : undefined
  if ((read(parent, KIND) & CONNECTED) !== 0) {
    for (const id of group.members.keys()) {
      strengthen(id)
    }
  } else if (group.members.size > 0) {
    merge(group, groupRoot(parent))
  }
  if (kept !== undefined) {
    join(detachedGroup(node), node, kept)
  }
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
  return memberOf[id]?.deref()?.members.get(id) ?? groups[ownerDocumentOf(id)]?.deref()?.wrappers.get(id)
}

export function registerWrapper(id: number, object: object): void {
  write(id, KIND, read(id, KIND) | WRAPPED)
  const document = ownerDocumentOf(id)
  if (pinned[document] === true) {
    wrappers[id] = object
    strongLive++
    if (++strongCreated > Math.max(8192, liveAtSweep)) {
      sweep()
    }
    return
  }
  const group = groupOf(document)
  group.wrappers.set(id, object)
  Platform.keep(Platform.unwrap(object)!, group)
}

let adoptedListener: (previous: number) => void = () => {}

export const onAdopted = (listener: (previous: number) => void): void => {
  adoptedListener = listener
}

export function syncAdopted(): void {
  if (adoptedCount() === 0) {
    return
  }
  const moved = binding.takeAdopted()
  const documents = new Set<number>()
  for (let index = 0; index < moved.length; index += 2) {
    const id = moved[index]
    const previous = moved[index + 1]
    documents.add(previous)
    let object: object | undefined
    if (pinned[previous] === true) {
      object = wrappers[id] ?? leave(id)
      if (wrappers[id] !== undefined) {
        strongLive--
      }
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
  documents.forEach(adoptedListener)
}

export function forgetReleased(ids: Uint32Array): void {
  for (const id of ids) {
    if (wrappers[id] !== undefined) {
      strongLive--
    }
    wrappers[id] = undefined
    elementInterfaces[id] = undefined
    leave(id)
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
