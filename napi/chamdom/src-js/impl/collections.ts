import { IFACE } from '../generated/ids.ts'
import { binding, isHTMLElement } from '../native.ts'
import { StateImpl } from '../objects.ts'
import { Platform, create } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { tie, wrap } from '../wrap.ts'
import {
  childVersionOf,
  currentAttributeVersion,
  firstChildOf,
  forEachDescendant,
  isElementId,
  nextSiblingOf,
  parentOf,
  treeVersion,
} from './tree.ts'

interface NodeListState {
  parent: number
  version: number
  ids: number[] | null
  source?: () => number[]
}

export class NodeListImpl extends StateImpl<NodeListState> {}

const listIds = (state: NodeListState): number[] => {
  if (state.source !== undefined) {
    return state.source()
  }
  if (state.parent === 0) {
    return state.ids!
  }
  const version = childVersionOf(state.parent)
  if (state.ids === null || state.version !== version) {
    const ids: number[] = []
    for (let child = firstChildOf(state.parent); child !== 0; child = nextSiblingOf(child)) {
      ids.push(child)
    }
    state.ids = ids
    state.version = version
  }
  return state.ids
}

export const childNodesList = (R: Realm, parent: number): object =>
  tie(create(R, IFACE.NodeList, NodeListImpl, [{ parent, version: -1, ids: null }]), parent)

export const staticNodeList = (R: Realm, ids: number[]): object =>
  tie(create(R, IFACE.NodeList, NodeListImpl, [{ parent: 0, version: 0, ids }]), ids[0] ?? 0)

export const liveNodeList = (R: Realm, iface: number, source: () => number[]): object =>
  create(R, iface, NodeListImpl, [{ parent: 0, version: 0, ids: null, source }])

export const nodeListIds = (self: Platform): number[] => listIds(nodeListState(self))

const nodeListState = (self: Platform): NodeListState => StateImpl.state(self as NodeListImpl)

export const NodeList = {
  item(_: Realm, self: Platform, index: number): object | null {
    const ids = listIds(nodeListState(self))
    return index < ids.length ? wrap(ids[index]) : null
  },
  get_length: (_: Realm, self: Platform) => listIds(nodeListState(self)).length,
}

interface CollectionState {
  root: number
  treeRoot: boolean
  filter: (id: number) => boolean
  childrenOnly: boolean
  attributeSensitive: boolean
  treeVersion: number
  attributeVersion: number
  ids: number[] | null
  source?: () => number[]
}

export class HTMLCollectionImpl extends StateImpl<CollectionState> {}

export function collectionIds(state: CollectionState): number[] {
  const tree = state.childrenOnly ? childVersionOf(state.root) : treeVersion()
  const attribute = state.attributeSensitive ? currentAttributeVersion() : 0
  if (state.ids === null || state.treeVersion !== tree || state.attributeVersion !== attribute) {
    const ids: number[] = []
    if (state.source !== undefined) {
      ids.push(...state.source())
    } else if (state.childrenOnly) {
      for (let child = firstChildOf(state.root); child !== 0; child = nextSiblingOf(child)) {
        if (isElementId(child) && state.filter(child)) {
          ids.push(child)
        }
      }
    } else {
      let root = state.root
      if (state.treeRoot) {
        for (let parent = parentOf(root); parent !== 0; parent = parentOf(parent)) {
          root = parent
        }
      }
      forEachDescendant(root, (id) => {
        if (isElementId(id) && state.filter(id)) {
          ids.push(id)
        }
      })
    }
    state.ids = ids
    state.treeVersion = tree
    state.attributeVersion = attribute
  }
  return state.ids
}

export function createCollection(
  R: Realm,
  root: number,
  filter: (id: number) => boolean,
  options: {
    childrenOnly?: boolean
    attributeSensitive?: boolean
    iface?: number
    treeRoot?: boolean
    source?: () => number[]
  } = {},
): object {
  return tie(
    create(R, options.iface ?? IFACE.HTMLCollection, HTMLCollectionImpl, [
      {
        root,
        treeRoot: options.treeRoot === true,
        filter,
        childrenOnly: options.childrenOnly === true,
        attributeSensitive: options.attributeSensitive === true,
        treeVersion: -1,
        attributeVersion: -1,
        ids: null,
        source: options.source,
      },
    ]),
    root,
  )
}

export const collectionState = (self: Platform): CollectionState => StateImpl.state(self as HTMLCollectionImpl)

export const namedMatch = (id: number, name: string): boolean =>
  binding.getAttributeNs(id, null, 'id') === name ||
  (isHTMLElement(id) && binding.getAttributeNs(id, null, 'name') === name)

export const HTMLCollection = {
  get_length: (_: Realm, self: Platform) => collectionIds(collectionState(self)).length,
  item(_: Realm, self: Platform, index: number): object | null {
    const ids = collectionIds(collectionState(self))
    return index < ids.length ? wrap(ids[index]) : null
  },
  namedItem(_: Realm, self: Platform, name: string): object | null {
    if (name === '') {
      return null
    }
    const id = collectionIds(collectionState(self)).find((candidate) => namedMatch(candidate, name))
    return id === undefined ? null : wrap(id)
  },
  supportedPropertyNames(_: Realm, self: Platform): string[] {
    const names: string[] = []
    for (const id of collectionIds(collectionState(self))) {
      const own = binding.getAttributeNs(id, null, 'id')
      if (own !== null && own !== '' && !names.includes(own)) {
        names.push(own)
      }
      if (isHTMLElement(id)) {
        const name = binding.getAttributeNs(id, null, 'name')
        if (name !== null && name !== '' && !names.includes(name)) {
          names.push(name)
        }
      }
    }
    return names
  },
}
