import { check, domException } from '../errors.ts'
import {
  ELEMENT_NODE,
  KIND,
  NAME,
  NS_HTML,
  NULL_REGISTRY,
  SHADOW_ROOT,
  TEXT_NODE,
  TYPE_MASK,
  binding,
  elementLocalName,
  namespaceOf,
  read,
} from '../native.ts'
import type { Platform } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { nodeId, realmOfNode, wrap } from '../wrap.ts'
import { attachShadowRegistry, useRegistries } from './custom-elements.ts'
import { type GetHTMLOptions, getAttributeValue, getHTML } from './element.ts'
import { fire } from './events.ts'
import { hooks } from './hooks.ts'
import { setInnerMarkup } from './parsing.ts'
import { enableMutationLog, queueObserverMicrotask } from './observers.ts'
import { idOfSelf } from './node.ts'
import { bumpAttributeVersion, childrenOf, following, kindOf, parentOf } from './tree.ts'

const DOCUMENT_FRAGMENT_NODE = 11

export const isShadowRoot = (id: number): boolean =>
  (read(id, KIND) & (TYPE_MASK | SHADOW_ROOT)) === (DOCUMENT_FRAGMENT_NODE | SHADOW_ROOT)

export const shadowHost = (root: number): number => (isShadowRoot(root) ? read(root, NAME) : 0)

interface ShadowInfo {
  closed: boolean
  delegatesFocus: boolean
  manual: boolean
  clonable: boolean
  serializable: boolean
  declarative: boolean
}

const infoCache = new Map<number, ShadowInfo>()

export function shadowInfo(root: number): ShadowInfo {
  let info = infoCache.get(root)
  if (info === undefined) {
    const [closed, delegatesFocus, manual, clonable, serializable, declarative] = binding.shadowInfo(root)
    info = {
      closed: closed === 1,
      delegatesFocus: delegatesFocus === 1,
      manual: manual === 1,
      clonable: clonable === 1,
      serializable: serializable === 1,
      declarative: declarative === 1,
    }
    infoCache.set(root, info)
  }
  return info
}

const shadowRoots = new Set<number>()
const dirtyRoots = new Set<number>()
const orphanedSlots = new Set<number>()
const assignedSlots = new Map<number, number>()
const assignedNodes = new Map<number, number[]>()
const manualAssignments = new Map<number, number[]>()
let userAgentSlottables: (slot: number) => number[] | null = () => null

export const setUserAgentSlottables = (slottables: (slot: number) => number[] | null): void => {
  userAgentSlottables = slottables
}

const manuallyAssigned = (slot: number): number[] => userAgentSlottables(slot) ?? manualAssignments.get(slot) ?? []
const signalSlots: number[] = []

const isSlot = (id: number): boolean =>
  kindOf(id) === ELEMENT_NODE && namespaceOf(id) === NS_HTML && elementLocalName(id) === 'slot'

const isSlottable = (id: number): boolean => {
  const kind = kindOf(id)
  return kind === ELEMENT_NODE || kind === TEXT_NODE
}

const rootOf = (id: number): number => {
  let current = id
  for (let parent = parentOf(current); parent !== 0; parent = parentOf(current)) {
    current = parent
  }
  return current
}

const slotName = (id: number): string => getAttributeValue(id, 'name') ?? ''

const slottableName = (id: number): string => (kindOf(id) === ELEMENT_NODE ? (getAttributeValue(id, 'slot') ?? '') : '')

function findSlot(slottable: number, openOnly: boolean): number {
  const parent = parentOf(slottable)
  if (parent === 0 || kindOf(parent) !== ELEMENT_NODE) {
    return 0
  }
  const shadow = binding.shadowRoot(parent)
  if (shadow === 0) {
    return 0
  }
  const info = shadowInfo(shadow)
  if (openOnly && info.closed) {
    return 0
  }
  for (let id = following(shadow, shadow); id !== 0; id = following(id, shadow)) {
    if (!isSlot(id)) {
      continue
    }
    if (info.manual) {
      if (manuallyAssigned(id).includes(slottable)) {
        return id
      }
    } else if (slotName(id) === slottableName(slottable)) {
      return id
    }
  }
  return 0
}

function findSlottables(slot: number): number[] {
  const root = rootOf(slot)
  if (!isShadowRoot(root)) {
    return []
  }
  const host = shadowHost(root)
  const result: number[] = []
  if (shadowInfo(root).manual) {
    for (const slottable of manuallyAssigned(slot)) {
      if (parentOf(slottable) === host) {
        result.push(slottable)
      }
    }
    return result
  }
  for (const child of childrenOf(host)) {
    if (isSlottable(child) && findSlot(child, false) === slot) {
      result.push(child)
    }
  }
  return result
}

function findFlattened(slot: number): number[] {
  const result: number[] = []
  if (!isShadowRoot(rootOf(slot))) {
    return result
  }
  const slottables = findSlottables(slot)
  if (slottables.length === 0) {
    for (const child of childrenOf(slot)) {
      if (isSlottable(child)) {
        slottables.push(child)
      }
    }
  }
  for (const node of slottables) {
    if (isSlot(node) && isShadowRoot(rootOf(node))) {
      result.push(...findFlattened(node))
    } else {
      result.push(node)
    }
  }
  return result
}

const sameList = (a: number[], b: number[]): boolean =>
  a.length === b.length && a.every((value, index) => value === b[index])

function signal(slot: number): void {
  if (!signalSlots.includes(slot)) {
    signalSlots.push(slot)
  }
  queueObserverMicrotask()
}

function assignSlottables(slot: number): void {
  const slottables = findSlottables(slot)
  const previous = assignedNodes.get(slot) ?? []
  if (!sameList(previous, slottables)) {
    signal(slot)
    binding.setAssignedNodes(slot, slottables)
  }
  for (const node of previous) {
    if (assignedSlots.get(node) === slot) {
      assignedSlots.delete(node)
    }
  }
  assignedNodes.set(slot, slottables)
  for (const node of slottables) {
    assignedSlots.set(node, slot)
  }
}

function trackRoot(root: number): void {
  enableMutationLog()
  shadowRoots.add(root)
  dirtyRoots.add(root)
}

function markRoot(root: number): void {
  if (shadowRoots.has(root)) {
    dirtyRoots.add(root)
  }
}

const containsSlot = (node: number): boolean =>
  isSlot(node) || (kindOf(node) === ELEMENT_NODE && binding.querySelector(node, 'slot') > 0)

export function slotTreeChanged(node: number, parent: number): void {
  if (shadowRoots.size === 0 || parent === 0) {
    return
  }
  if (kindOf(parent) === ELEMENT_NODE) {
    markRoot(binding.shadowRoot(parent))
  }
  if (!containsSlot(node)) {
    return
  }
  const root = rootOf(parent)
  if (isShadowRoot(root)) {
    markRoot(root)
  }
  for (let id = node; id !== 0; id = following(id, node)) {
    if (assignedNodes.has(id)) {
      orphanedSlots.add(id)
    }
  }
}

export function slotAttributeChanged(id: number, localName: string): void {
  if (shadowRoots.size === 0) {
    return
  }
  if (localName === 'slot') {
    const parent = parentOf(id)
    if (parent !== 0 && kindOf(parent) === ELEMENT_NODE) {
      markRoot(binding.shadowRoot(parent))
    }
  } else if (localName === 'name' && isSlot(id)) {
    markRoot(rootOf(id))
  }
}

export function refreshSlots(): void {
  for (const root of dirtyRoots) {
    dirtyRoots.delete(root)
    if (!isShadowRoot(root)) {
      shadowRoots.delete(root)
      continue
    }
    for (let id = following(root, root); id !== 0; id = following(id, root)) {
      if (isSlot(id)) {
        assignSlottables(id)
      }
    }
  }
  for (const slot of orphanedSlots) {
    orphanedSlots.delete(slot)
    const nodes = assignedNodes.get(slot)
    if (nodes === undefined || isShadowRoot(rootOf(slot))) {
      continue
    }
    if (nodes.length > 0) {
      signal(slot)
      binding.setAssignedNodes(slot, [])
    }
    for (const node of nodes) {
      if (assignedSlots.get(node) === slot) {
        assignedSlots.delete(node)
      }
    }
    assignedNodes.delete(slot)
  }
}

export function slotChildrenChanged(parent: number): void {
  if (shadowRoots.size > 0 && isSlot(parent) && isShadowRoot(rootOf(parent)) && findSlottables(parent).length === 0) {
    signal(parent)
  }
}

export const assignedSlot = (id: number): number => (shadowRoots.size === 0 ? 0 : (assignedSlots.get(id) ?? 0))

export const takeSignalSlots = (): number[] => signalSlots.splice(0)

export function fireSlotChanges(slots: number[]): void {
  for (const slot of slots) {
    fire(realmOfNode(slot), wrap(slot)!, 'slotchange', { bubbles: true })
  }
}

export const hasShadowRoots = (): boolean => shadowRoots.size > 0

export const trackShadowRoot = (root: number): void => trackRoot(root)

const ShadowRoot = {
  get_mode: (_: Realm, self: Platform) => (shadowInfo(idOfSelf(self)).closed ? 'closed' : 'open'),
  get_delegatesFocus: (_: Realm, self: Platform) => shadowInfo(idOfSelf(self)).delegatesFocus,
  get_slotAssignment: (_: Realm, self: Platform) => (shadowInfo(idOfSelf(self)).manual ? 'manual' : 'named'),
  get_clonable: (_: Realm, self: Platform) => shadowInfo(idOfSelf(self)).clonable,
  get_serializable: (_: Realm, self: Platform) => shadowInfo(idOfSelf(self)).serializable,
  get_host: (_: Realm, self: Platform) => wrap(shadowHost(idOfSelf(self))),
  get_innerHTML: (_: Realm, self: Platform) => binding.innerHtml(idOfSelf(self)),
  set_innerHTML(R: Realm, self: Platform, html: string): void {
    setInnerMarkup(R, idOfSelf(self), html)
  },
  getHTML: (_: Realm, self: Platform, options: GetHTMLOptions) => getHTML(idOfSelf(self), options),
  get_activeElement: (_: Realm, self: Platform) => hooks.shadowActiveElement(idOfSelf(self)),
  get_referenceTarget: (_: Realm, self: Platform) => binding.shadowReferenceTarget(idOfSelf(self)),
  set_referenceTarget(_: Realm, self: Platform, value: string | null): void {
    binding.setShadowReferenceTarget(idOfSelf(self), value)
    bumpAttributeVersion()
  },
}

export function resolveReferenceTarget(id: number): number {
  let element = id
  while (element !== 0 && kindOf(element) === ELEMENT_NODE) {
    const root = binding.shadowRoot(element)
    const target = root === 0 ? null : binding.shadowReferenceTarget(root)
    if (target === null) {
      return element
    }
    element = target === '' ? 0 : binding.elementById(root, target)
  }
  return element
}

function isShadowIncludingInclusiveAncestor(ancestor: number, node: number): boolean {
  for (let id = node; id !== 0; id = isShadowRoot(id) ? shadowHost(id) : parentOf(id)) {
    if (id === ancestor) {
      return true
    }
  }
  return false
}

export function retarget(target: number, against: number): number {
  for (let current = target; current !== 0;) {
    const root = rootOf(current)
    if (!isShadowRoot(root) || isShadowIncludingInclusiveAncestor(root, against)) {
      return current
    }
    current = shadowHost(root)
  }
  return 0
}

function attachShadow(R: Realm, self: Platform, init: Record<string, unknown>): object {
  const host = idOfSelf(self)
  if (hooks.shadowDisabled(host)) {
    throw domException(R, 'NotSupportedError', 'This element does not allow a shadow root.')
  }
  const assignRegistry = attachShadowRegistry(R, host, init)
  const existing = binding.shadowRoot(host)
  let flags = 0
  if (init.mode === 'closed') {
    flags |= 1
  }
  if (init.delegatesFocus === true) {
    flags |= 2
  }
  if (init.slotAssignment === 'manual') {
    flags |= 4
  }
  if (init.clonable === true) {
    flags |= 8
  }
  if (init.serializable === true) {
    flags |= 16
  }
  enableMutationLog()
  const root = check(R, binding.attachShadow(host, flags))
  if (root !== existing) {
    assignRegistry(root)
  }
  infoCache.delete(root)
  trackRoot(root)
  if (typeof init.referenceTarget === 'string') {
    binding.setShadowReferenceTarget(root, init.referenceTarget)
  }
  hooks.afterShadowAttached(R, root)
  return wrap(root)!
}

export const Element = {
  attachShadow,
  get_shadowRoot(_: Realm, self: Platform): object | null {
    const root = binding.shadowRoot(idOfSelf(self))
    if (root === 0 || shadowInfo(root).closed) {
      return null
    }
    return wrap(root)
  },
  get_assignedSlot: (_: Realm, self: Platform) => wrap(assignedSlotForBinding(idOfSelf(self))),
}

const assignedSlotForBinding = (id: number): number => {
  refreshSlots()
  return findSlot(id, true)
}

const HTMLSlotElement = {
  assignedNodes(_: Realm, self: Platform, options: { flatten?: boolean }): object[] {
    refreshSlots()
    const id = idOfSelf(self)
    const nodes = options.flatten ? findFlattened(id) : (assignedNodes.get(id) ?? [])
    return nodes.map((node) => wrap(node)!)
  },
  assignedElements(_: Realm, self: Platform, options: { flatten?: boolean }): object[] {
    refreshSlots()
    const id = idOfSelf(self)
    const nodes = options.flatten ? findFlattened(id) : (assignedNodes.get(id) ?? [])
    return nodes.filter((node) => kindOf(node) === ELEMENT_NODE).map((node) => wrap(node)!)
  },
  assign(_: Realm, self: Platform, ...nodes: object[]): void {
    const slot = idOfSelf(self)
    const ids = nodes.map((node) => nodeId(node))
    for (const [other, list] of manualAssignments) {
      const kept = list.filter((node) => !ids.includes(node))
      if (other !== slot && kept.length !== list.length) {
        manualAssignments.set(other, kept)
        markRoot(rootOf(other))
      }
    }
    manualAssignments.set(slot, [...new Set(ids)])
    markRoot(rootOf(slot))
    refreshSlots()
  },
}

export const Text = {
  get_assignedSlot: (_: Realm, self: Platform) => wrap(assignedSlotForBinding(idOfSelf(self))),
}

export const shadowImplementations = { ShadowRoot, HTMLSlotElement }

function addParsedShadowRoots(root: number): void {
  for (let id = root; id !== 0; id = following(id, root)) {
    if (kindOf(id) === ELEMENT_NODE) {
      const shadow = binding.shadowRoot(id)
      if (shadow !== 0) {
        if ((read(shadow, KIND) & NULL_REGISTRY) !== 0) {
          useRegistries()
        }
        if (!shadowRoots.has(shadow)) {
          trackRoot(shadow)
        }
        addParsedShadowRoots(shadow)
      }
    }
  }
}

export function registerParsedShadowRoots(root: number): void {
  const known = shadowRoots.size
  addParsedShadowRoots(root)
  if (shadowRoots.size !== known) {
    refreshSlots()
  }
}

export { findSlottables, isSlot }

export function forgetShadowNodes(ids: Uint32Array): void {
  if (shadowRoots.size === 0 && assignedNodes.size === 0 && manualAssignments.size === 0) {
    return
  }
  for (const id of ids) {
    shadowRoots.delete(id)
    dirtyRoots.delete(id)
    orphanedSlots.delete(id)
    infoCache.delete(id)
    assignedSlots.delete(id)
    assignedNodes.delete(id)
    manualAssignments.delete(id)
  }
  if (manualAssignments.size > 0) {
    const freed = new Set(ids)
    for (const [slot, nodes] of manualAssignments) {
      if (nodes.some((node) => freed.has(node))) {
        manualAssignments.set(
          slot,
          nodes.filter((node) => !freed.has(node)),
        )
      }
    }
  }
}
