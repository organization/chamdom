import { NodeField, NodeFlag, NodeType, read, treeVersion } from '../native';
import type { Realm } from '../types/realm';

export const parentOf = (id: number): number => read(id, NodeField.PARENT);
export const firstChildOf = (id: number): number => read(id, NodeField.FIRST_CHILD);
export const lastChildOf = (id: number): number => read(id, NodeField.LAST_CHILD);
export const nextSiblingOf = (id: number): number => read(id, NodeField.NEXT_SIBLING);
export const previousSiblingOf = (id: number): number => read(id, NodeField.PREVIOUS_SIBLING);
export const childVersionOf = (id: number): number => read(id, NodeField.CHILD_VERSION);
export const kindOf = (id: number): number => read(id, NodeField.KIND) & NodeFlag.TYPE_MASK;

export const isShadowRootId = (id: number): boolean =>
  (read(id, NodeField.KIND) & (NodeFlag.TYPE_MASK | NodeFlag.SHADOW_ROOT)) ===
  (NodeType.DOCUMENT_FRAGMENT | NodeFlag.SHADOW_ROOT);

export const rootOf = (id: number): number => {
  let current = id;
  for (let parent = read(current, NodeField.PARENT); parent !== 0; parent = read(current, NodeField.PARENT)) {
    current = parent;
  }
  return current;
};

export const shadowHost = (root: number): number => (isShadowRootId(root) ? read(root, NodeField.NAME) : 0);

export const parentOrHost = (id: number): number => {
  const parent = read(id, NodeField.PARENT);
  return parent !== 0 && isShadowRootId(parent) ? shadowHost(parent) : parent;
};

export const shadowIncludingRoot = (id: number): number => {
  let root = rootOf(id);
  for (let host = shadowHost(root); host !== 0; host = shadowHost(root)) {
    root = rootOf(host);
  }
  return root;
};

export const isShadowIncludingInclusiveAncestor = (ancestor: number, node: number): boolean => {
  for (let current = node; current !== 0; current = read(current, NodeField.PARENT) || shadowHost(current)) {
    if (current === ancestor) {
      return true;
    }
  }
  return false;
};

export const retarget = (target: number, against: number): number => {
  for (let current = target; current !== 0;) {
    const root = rootOf(current);
    if (!isShadowRootId(root) || isShadowIncludingInclusiveAncestor(root, against)) {
      return current;
    }
    current = shadowHost(root);
  }
  return 0;
};

export const childrenOf = function* (id: number): Generator<number> {
  for (let child = read(id, NodeField.FIRST_CHILD); child !== 0; child = read(child, NodeField.NEXT_SIBLING)) {
    yield child;
  }
};

export const following = (id: number, root: number): number => {
  const first = read(id, NodeField.FIRST_CHILD);
  if (first !== 0) {
    return first;
  }
  return followingSkippingChildren(id, root);
};

export const followingSkippingChildren = (id: number, root: number): number => {
  for (let current = id; current !== root && current !== 0; current = read(current, NodeField.PARENT)) {
    const next = read(current, NodeField.NEXT_SIBLING);
    if (next !== 0) {
      return next;
    }
  }
  return 0;
};

export const forEachDescendant = (root: number, visit: (id: number) => boolean | void): void => {
  for (let node = following(root, root); node !== 0; node = following(node, root)) {
    if (visit(node) === true) {
      return;
    }
  }
};

export const isInclusiveAncestor = (ancestor: number, node: number): boolean => {
  for (let current = node; current !== 0; current = read(current, NodeField.PARENT)) {
    if (current === ancestor) {
      return true;
    }
  }
  return false;
};

export const isElementId = (id: number): boolean =>
  (read(id, NodeField.KIND) & NodeFlag.TYPE_MASK) === NodeType.ELEMENT;

export const indexOf = (id: number): number => {
  let index = 0;
  for (
    let previous = read(id, NodeField.PREVIOUS_SIBLING);
    previous !== 0;
    previous = read(previous, NodeField.PREVIOUS_SIBLING)
  ) {
    index++;
  }
  return index;
};

let attributeVersion = 0;
const watchedVersions = new Map<string, number>();

export const bumpAttributeVersion = (localName?: string): void => {
  attributeVersion++;
  if (localName !== undefined && watchedVersions.has(localName)) {
    watchedVersions.set(localName, attributeVersion);
  }
};

export const watchAttributes = (names: readonly string[]): void => {
  for (const name of names) {
    if (!watchedVersions.has(name)) {
      watchedVersions.set(name, attributeVersion);
    }
  }
};

export const currentAttributeVersion = (names?: readonly string[]): number => {
  if (names === undefined) {
    return attributeVersion;
  }
  let version = 0;
  for (const name of names) {
    version = Math.max(version, watchedVersions.get(name)!);
  }
  return version;
};

export const firstElementChildOf = (id: number): number => {
  for (let child = read(id, NodeField.FIRST_CHILD); child !== 0; child = read(child, NodeField.NEXT_SIBLING)) {
    if ((read(child, NodeField.KIND) & NodeFlag.TYPE_MASK) === NodeType.ELEMENT) {
      return child;
    }
  }
  return 0;
};

export const nextElementSiblingOf = (id: number): number => {
  for (let sibling = read(id, NodeField.NEXT_SIBLING); sibling !== 0; sibling = read(sibling, NodeField.NEXT_SIBLING)) {
    if ((read(sibling, NodeField.KIND) & NodeFlag.TYPE_MASK) === NodeType.ELEMENT) {
      return sibling;
    }
  }
  return 0;
};

export const topRealm = (R: Realm): Realm => (R.frame === undefined ? R : topRealm(R.frame.parent));

export { treeVersion };
