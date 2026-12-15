import {
  CHILD_VERSION,
  DOCUMENT_FRAGMENT_NODE,
  DOCUMENT_NODE,
  ELEMENT_NODE,
  FIRST_CHILD,
  KIND,
  LAST_CHILD,
  NEXT_SIBLING,
  PARENT,
  PREVIOUS_SIBLING,
  SHADOW_ROOT,
  TYPE_MASK,
  read,
  treeVersion,
} from '../native.ts'

export const parentOf = (id: number): number => read(id, PARENT)
export const firstChildOf = (id: number): number => read(id, FIRST_CHILD)
export const lastChildOf = (id: number): number => read(id, LAST_CHILD)
export const nextSiblingOf = (id: number): number => read(id, NEXT_SIBLING)
export const previousSiblingOf = (id: number): number => read(id, PREVIOUS_SIBLING)
export const childVersionOf = (id: number): number => read(id, CHILD_VERSION)
export const kindOf = (id: number): number => read(id, KIND) & TYPE_MASK

export const isShadowRootId = (id: number): boolean =>
  (read(id, KIND) & (TYPE_MASK | SHADOW_ROOT)) === (DOCUMENT_FRAGMENT_NODE | SHADOW_ROOT)

export function rootOf(id: number): number {
  let current = id
  for (let parent = read(current, PARENT); parent !== 0; parent = read(current, PARENT)) {
    current = parent
  }
  return current
}

export function* childrenOf(id: number): Generator<number> {
  for (let child = read(id, FIRST_CHILD); child !== 0; child = read(child, NEXT_SIBLING)) {
    yield child
  }
}

export function following(id: number, root: number): number {
  const first = read(id, FIRST_CHILD)
  if (first !== 0) {
    return first
  }
  return followingSkippingChildren(id, root)
}

export function followingSkippingChildren(id: number, root: number): number {
  for (let current = id; current !== root && current !== 0; current = read(current, PARENT)) {
    const next = read(current, NEXT_SIBLING)
    if (next !== 0) {
      return next
    }
  }
  return 0
}

export function preceding(id: number, root: number): number {
  if (id === root) {
    return 0
  }
  let previous = read(id, PREVIOUS_SIBLING)
  if (previous === 0) {
    return read(id, PARENT)
  }
  for (let last = read(previous, LAST_CHILD); last !== 0; last = read(previous, LAST_CHILD)) {
    previous = last
  }
  return previous
}

export function forEachDescendant(root: number, visit: (id: number) => boolean | void): void {
  for (let node = following(root, root); node !== 0; node = following(node, root)) {
    if (visit(node) === true) {
      return
    }
  }
}

export function isInclusiveAncestor(ancestor: number, node: number): boolean {
  for (let current = node; current !== 0; current = read(current, PARENT)) {
    if (current === ancestor) {
      return true
    }
  }
  return false
}

export const isElementId = (id: number): boolean => (read(id, KIND) & TYPE_MASK) === ELEMENT_NODE

export const isDocumentId = (id: number): boolean => (read(id, KIND) & TYPE_MASK) === DOCUMENT_NODE

export function indexOf(id: number): number {
  let index = 0
  for (let previous = read(id, PREVIOUS_SIBLING); previous !== 0; previous = read(previous, PREVIOUS_SIBLING)) {
    index++
  }
  return index
}

export function lengthOf(id: number, dataLength: (id: number) => number): number {
  const kind = read(id, KIND) & TYPE_MASK
  if (kind === 10) {
    return 0
  }
  if (kind === 3 || kind === 4 || kind === 7 || kind === 8) {
    return dataLength(id)
  }
  let count = 0
  for (let child = read(id, FIRST_CHILD); child !== 0; child = read(child, NEXT_SIBLING)) {
    count++
  }
  return count
}

let attributeVersion = 0
const watchedVersions = new Map<string, number>()

export const bumpAttributeVersion = (localName?: string): void => {
  attributeVersion++
  if (localName !== undefined && watchedVersions.has(localName)) {
    watchedVersions.set(localName, attributeVersion)
  }
}

export function watchAttributes(names: readonly string[]): void {
  for (const name of names) {
    if (!watchedVersions.has(name)) {
      watchedVersions.set(name, attributeVersion)
    }
  }
}

export function currentAttributeVersion(names?: readonly string[]): number {
  if (names === undefined) {
    return attributeVersion
  }
  let version = 0
  for (const name of names) {
    version = Math.max(version, watchedVersions.get(name)!)
  }
  return version
}

export { treeVersion }

export function firstElementChildOf(id: number): number {
  for (let child = read(id, FIRST_CHILD); child !== 0; child = read(child, NEXT_SIBLING)) {
    if ((read(child, KIND) & TYPE_MASK) === ELEMENT_NODE) {
      return child
    }
  }
  return 0
}

export function nextElementSiblingOf(id: number): number {
  for (let sibling = read(id, NEXT_SIBLING); sibling !== 0; sibling = read(sibling, NEXT_SIBLING)) {
    if ((read(sibling, KIND) & TYPE_MASK) === ELEMENT_NODE) {
      return sibling
    }
  }
  return 0
}
