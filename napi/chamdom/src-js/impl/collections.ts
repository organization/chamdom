import { IFACE } from '../generated/ids';
import { binding, isHTMLElement } from '../native';
import { NodeImpl, StateImpl } from '../objects';
import { type Platform, create1, createProxied1 } from '../platform';
import { retain, tie, wrap } from '../wrap';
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
} from './tree';
import type { CollectionOptions, CollectionState, NodeListState } from '../types/dom';
import type { Realm } from '../types/realm';

export class NodeListImpl extends StateImpl<NodeListState> {}

const listIds = (state: NodeListState): number[] => {
  if (state.parent !== 0) {
    const tv = treeVersion();
    if (state.ids !== null && (state.treeVersion === tv || state.version === childVersionOf(state.parent))) {
      state.treeVersion = tv;
      return state.ids;
    }
    const ids: number[] = [];
    for (let child = firstChildOf(state.parent); child !== 0; child = nextSiblingOf(child)) {
      ids.push(child);
    }
    state.ids = ids;
    state.version = childVersionOf(state.parent);
    state.treeVersion = tv;
    return ids;
  }
  return state.collection === undefined ? state.ids! : collectionIds(state.collection);
};

export const childNodesList = (R: Realm, parent: number): object =>
  tie(
    createProxied1(R, IFACE.NodeList, NodeListImpl, {
      parent,
      version: -1,
      treeVersion: -1,
      ids: null,
      collection: undefined,
    }),
    parent,
  );

export const staticNodeList = (R: Realm, ids: number[]): object =>
  createProxied1(
    R,
    IFACE.NodeList,
    NodeListImpl,
    { parent: 0, version: 0, treeVersion: -1, ids, collection: undefined },
    ids.length > 0 ? retain(ids[0]) : undefined,
  );

export const liveNodeList = (R: Realm, iface: number, source: () => number[]): object =>
  create1(R, iface, NodeListImpl, {
    parent: 0,
    version: 0,
    treeVersion: -1,
    ids: null,
    collection: collectionStateOf(0, () => true, { source, attributeSensitive: true }),
  });

export const filteredNodeList = (
  R: Realm,
  root: number,
  filter: (id: number) => boolean,
  attributes: readonly string[],
): object =>
  tie(
    create1(R, IFACE.NodeList, NodeListImpl, {
      parent: 0,
      version: 0,
      treeVersion: -1,
      ids: null,
      collection: collectionStateOf(root, filter, { attributes }),
    }),
    root,
  );

export const nodeListIds = (self: Platform): number[] => listIds(nodeListState(self));

const nodeListState = (self: Platform): NodeListState => StateImpl.state(self as NodeListImpl);

const cachedListIds = (state: NodeListState): number[] => {
  if (state.parent !== 0 && state.ids !== null) {
    const tv = treeVersion();
    if (state.version === childVersionOf(state.parent)) {
      state.treeVersion = tv;
      return state.ids;
    }
  }
  return listIds(state);
};

export const NodeList = {
  item(_: Realm, self: Platform, index: number): object | null {
    const ids = listIds(nodeListState(self));
    return index < ids.length ? wrap(ids[index]) : null;
  },
  indexedAt(_: Realm, self: Platform, index: number, miss: symbol): unknown {
    const state = nodeListState(self);
    const ids =
      state.parent !== 0 && state.ids !== null && state.treeVersion === treeVersion()
        ? state.ids
        : cachedListIds(state);
    return index < ids.length ? wrap(ids[index]) : miss;
  },
  get_length(_: Realm, self: Platform): number {
    const state = nodeListState(self);
    return (
      state.parent !== 0 && state.ids !== null && state.treeVersion === treeVersion() ? state.ids : cachedListIds(state)
    ).length;
  },
  fastGet(_: Realm, self: Platform, key: string, miss: symbol): unknown {
    if (key !== 'length') {
      return miss;
    }
    const state = nodeListState(self);
    return (
      state.parent !== 0 && state.ids !== null && state.treeVersion === treeVersion() ? state.ids : cachedListIds(state)
    ).length;
  },
};

export class HTMLCollectionImpl extends StateImpl<CollectionState> {}

const collectionStateOf = (
  root: number,
  filter: (id: number) => boolean,
  options: CollectionOptions,
): CollectionState => {
  if (options.attributes !== undefined) {
    watchAttributes(options.attributes);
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
    names: undefined,
    firstByName: undefined,
  };
};

export const collectionIds = (state: CollectionState): number[] => {
  const tree = state.childrenOnly ? childVersionOf(state.root) : treeVersion();
  const attribute =
    state.attributes !== undefined
      ? currentAttributeVersion(state.attributes)
      : state.attributeSensitive
        ? currentAttributeVersion()
        : 0;
  if (state.ids === null || state.treeVersion !== tree || state.attributeVersion !== attribute) {
    let ids: number[];
    if (state.source !== undefined) {
      ids = state.source();
    } else if (state.childrenOnly) {
      ids = [];
      for (let child = firstChildOf(state.root); child !== 0; child = nextSiblingOf(child)) {
        if (isElementId(child) && state.filter(child)) {
          ids.push(child);
        }
      }
    } else {
      ids = [];
      let root = state.root;
      if (state.treeRoot) {
        for (let parent = parentOf(root); parent !== 0; parent = parentOf(parent)) {
          root = parent;
        }
      }
      forEachDescendant(root, (id) => {
        if (isElementId(id) && state.filter(id)) {
          ids.push(id);
        }
      });
    }
    state.ids = ids;
    state.treeVersion = tree;
    state.attributeVersion = attribute;
    state.firstByName = undefined;
  }
  return state.ids;
};

export const createCollection = (
  R: Realm,
  root: number,
  filter: (id: number) => boolean,
  options: CollectionOptions = {},
): object => {
  return tie(
    create1(R, options.iface ?? IFACE.HTMLCollection, HTMLCollectionImpl, collectionStateOf(root, filter, options)),
    root,
  );
};

const cacheEntries = new FinalizationRegistry<{
  cache: Map<string, WeakRef<object>>;
  key: string;
  ref: WeakRef<object>;
}>(({ cache, key, ref }) => {
  if (cache.get(key) === ref) {
    cache.delete(key);
  }
});

export const cachedList = (self: Platform, key: string, build: () => object): object => {
  const extra = NodeImpl.extra(self as NodeImpl);
  let cache = extra.collections as Map<string, WeakRef<object>> | undefined;
  if (cache === undefined) {
    cache = new Map<string, WeakRef<object>>();
    extra.collections = cache;
  }
  const existing = cache.get(key)?.deref();
  if (existing !== undefined) {
    return existing;
  }
  const list = build();
  const ref = new WeakRef(list);
  cache.set(key, ref);
  cacheEntries.register(list, { cache, key, ref });
  return list;
};

export const collectionState = (self: Platform): CollectionState => StateImpl.state(self as HTMLCollectionImpl);

const NAMING_ATTRIBUTES = ['id', 'name'];

watchAttributes(NAMING_ATTRIBUTES);

export const namedMatch = (id: number, name: string): boolean =>
  binding.getAttributeNs(id, null, 'id') === name ||
  (isHTMLElement(id) && binding.getAttributeNs(id, null, 'name') === name);

export const HTMLCollection = {
  get_length: (_: Realm, self: Platform) => collectionIds(collectionState(self)).length,
  item(_: Realm, self: Platform, index: number): object | null {
    const ids = collectionIds(collectionState(self));
    return index < ids.length ? wrap(ids[index]) : null;
  },
  indexedAt(_: Realm, self: Platform, index: number, miss: symbol): unknown {
    const ids = collectionIds(collectionState(self));
    return index < ids.length ? wrap(ids[index]) : miss;
  },
  namedItem(_: Realm, self: Platform, name: string): object | null {
    if (name === '') {
      return null;
    }
    const state = collectionState(self);
    const ids = collectionIds(state);
    const version = currentAttributeVersion(NAMING_ATTRIBUTES);
    if (state.firstByName === undefined || state.firstByName.ids !== ids || state.firstByName.version !== version) {
      const map = new Map<string, number>();
      for (const candidate of ids) {
        const own = binding.getAttributeNs(candidate, null, 'id');
        if (own !== null && own !== '' && !map.has(own)) {
          map.set(own, candidate);
        }
        if (isHTMLElement(candidate)) {
          const elementName = binding.getAttributeNs(candidate, null, 'name');
          if (elementName !== null && elementName !== '' && !map.has(elementName)) {
            map.set(elementName, candidate);
          }
        }
      }
      state.firstByName = { ids, version, map };
    }
    const id = state.firstByName.map.get(name);
    return id === undefined ? null : wrap(id);
  },
  supportedPropertyNames: (_: Realm, self: Platform): string[] => {
    const state = collectionState(self);
    const ids = collectionIds(state);
    const version = currentAttributeVersion(NAMING_ATTRIBUTES);
    if (state.names !== undefined && state.names.ids === ids && state.names.version === version) {
      return state.names.names;
    }
    const names = new Set<string>();
    for (const id of ids) {
      const own = binding.getAttributeNs(id, null, 'id');
      if (own !== null && own !== '') {
        names.add(own);
      }
      if (isHTMLElement(id)) {
        const name = binding.getAttributeNs(id, null, 'name');
        if (name !== null && name !== '') {
          names.add(name);
        }
      }
    }
    state.names = { ids, version, names: [...names] };
    return state.names.names;
  },
};
