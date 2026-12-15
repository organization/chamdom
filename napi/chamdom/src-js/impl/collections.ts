import { IFACE } from '../generated/ids.ts'
import { binding, isHTMLElement } from '../native.ts'
import { NodeImpl, StateImpl } from '../objects.ts'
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
  watchAttributes,
} from './tree.ts'

interface NodeListState {
  parent: number
  version: number
  ids: number[] | null
  collection?: CollectionState
}

export class NodeListImpl extends StateImpl<NodeListState> {}

const listIds = (state: NodeListState): number[] => {
  if (state.collection !== undefined) {
    return collectionIds(state.collection)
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
  create(R, iface, NodeListImpl, [
    {
      parent: 0,
      version: 0,
      ids: null,
      collection: collectionStateOf(0, () => true, { source, attributeSensitive: true }),
    },
  ])

export const filteredNodeList = (
  R: Realm,
  root: number,
  filter: (id: number) => boolean,
  attributes: readonly string[],
): object =>
  tie(
    create(R, IFACE.NodeList, NodeListImpl, [
      { parent: 0, version: 0, ids: null, collection: collectionStateOf(root, filter, { attributes }) },
    ]),
    root,
  )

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
  attributes: readonly string[] | undefined
  treeVersion: number
  attributeVersion: number
  ids: number[] | null
  source?: () => number[]
  names?: { ids: number[]; version: number; names: string[] }
}

export class HTMLCollectionImpl extends StateImpl<CollectionState> {}

interface CollectionOptions {
  childrenOnly?: boolean
  attributeSensitive?: boolean
  attributes?: readonly string[]
  iface?: number
  treeRoot?: boolean
  source?: () => number[]
}

const collectionStateOf = (
  root: number,
  filter: (id: number) => boolean,
  options: CollectionOptions,
): CollectionState => {
  if (options.attributes !== undefined) {
    watchAttributes(options.attributes)
  }
  return {
    root,
    treeRoot: options.treeRoot === true,
    filter,
    childrenOnly: options.childrenOnly === true,
    attributeSensitive: options.attributeSensitive === true,
    attributes: options.attributes,
    treeVersion: -1,
    attributeVersion: -1,
    ids: null,
    source: options.source,
  }
}

export function collectionIds(state: CollectionState): number[] {
  const tree = state.childrenOnly ? childVersionOf(state.root) : treeVersion()
  const attribute =
    state.attributes !== undefined
      ? currentAttributeVersion(state.attributes)
      : state.attributeSensitive
        ? currentAttributeVersion()
        : 0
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
  options: CollectionOptions = {},
): object {
  return tie(
    create(R, options.iface ?? IFACE.HTMLCollection, HTMLCollectionImpl, [collectionStateOf(root, filter, options)]),
    root,
  )
}

const cacheEntries = new FinalizationRegistry<{ cache: Map<string, object>; key: string; ref: WeakRef<object> }>(
  ({ cache, key, ref }) => {
    if (cache.get(key) === ref) {
      cache.delete(key)
    }
  },
)

export function cachedList(self: Platform, key: string, build: () => object): object {
  const cache = (NodeImpl.extra(self as NodeImpl).collections ??= new Map())
  const existing = (cache.get(key) as WeakRef<object> | undefined)?.deref()
  if (existing !== undefined) {
    return existing
  }
  const list = build()
  const ref = new WeakRef(list)
  cache.set(key, ref)
  cacheEntries.register(list, { cache, key, ref })
  return list
}

export const collectionState = (self: Platform): CollectionState => StateImpl.state(self as HTMLCollectionImpl)

const NAMING_ATTRIBUTES = ['id', 'name']

watchAttributes(NAMING_ATTRIBUTES)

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
    const state = collectionState(self)
    const ids = collectionIds(state)
    const version = currentAttributeVersion(NAMING_ATTRIBUTES)
    if (state.names !== undefined && state.names.ids === ids && state.names.version === version) {
      return state.names.names
    }
    const names = new Set<string>()
    for (const id of ids) {
      const own = binding.getAttributeNs(id, null, 'id')
      if (own !== null && own !== '') {
        names.add(own)
      }
      if (isHTMLElement(id)) {
        const name = binding.getAttributeNs(id, null, 'name')
        if (name !== null && name !== '') {
          names.add(name)
        }
      }
    }
    state.names = { ids, version, names: [...names] }
    return state.names.names
  },
}
