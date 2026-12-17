import { IFACE, PARENT as PARENT_INTERFACE } from './generated/ids';
import { htmlInterface, svgInterface } from './impl/html-elements';
import {
  NamespaceCode,
  NodeField,
  NodeFlag,
  NodeType,
  adoptedCount,
  binding,
  localNameOf,
  namespaceOf,
  read,
  write,
} from './native';
import { NodeImpl } from './objects';
import { Platform, create } from './platform';
import type { Detached, Group, Held } from './types/common';
import type { Realm } from './types/realm';

const wrappers: (object | undefined)[] = [];
const strongIds = new Set<number>();
export const documentRealms: (Realm | undefined)[] = [];
const realmDocuments = new WeakMap<Realm, Set<number>>();
export const documentInterfaces: (number | undefined)[] = [];
export const elementInterfaces: (number | undefined)[] = [];

export const setDocumentRealm = (document: number, R: Realm): void => {
  const previous = documentRealms[document];
  if (previous === R) {
    return;
  }
  if (previous !== undefined) {
    realmDocuments.get(previous)?.delete(document);
  }
  documentRealms[document] = R;
  let documents = realmDocuments.get(R);
  if (documents === undefined) {
    documents = new Set();
    realmDocuments.set(R, documents);
  }
  documents.add(document);
};

export const takeRealmDocuments = (R: Realm): number[] => {
  const documents = realmDocuments.get(R);
  if (documents === undefined) {
    return [];
  }
  realmDocuments.delete(R);
  return Array.from(documents);
};

export const realmOf = (document: number): Realm => {
  let realm = documentRealms[document];
  for (let source = realm === undefined ? binding.templateSource(document) : 0; source !== 0 && realm === undefined;) {
    realm = documentRealms[source];
    if (realm !== undefined) {
      setDocumentRealm(document, realm);
    }
    source = realm === undefined ? binding.templateSource(source) : 0;
  }
  if (realm === undefined) {
    throw new Error(`chamdom: document ${document} has no realm`);
  }
  return realm;
};

export const ownerDocumentOf = (id: number): number =>
  (read(id, NodeField.KIND) & 0xf) === NodeType.DOCUMENT ? id : read(id, NodeField.OWNER_DOCUMENT);

export const realmOfNode = (id: number): Realm => realmOf(ownerDocumentOf(id));

const elementInterface = (id: number): number => {
  const custom = elementInterfaces[id];
  if (custom !== undefined) {
    return custom;
  }
  switch (namespaceOf(id)) {
    case NamespaceCode.HTML:
      return htmlInterface(localNameOf(read(id, NodeField.NAME)));
    case NamespaceCode.SVG:
      return svgInterface(localNameOf(read(id, NodeField.NAME)));
    case NamespaceCode.MATHML:
      return (IFACE as Record<string, number>).MathMLElement ?? IFACE.Element;
    default:
      return IFACE.Element;
  }
};

const interfaceOf = (id: number, kind: number): number => {
  switch (kind & 0xf) {
    case NodeType.ELEMENT:
      return elementInterface(id);
    case NodeType.TEXT:
      return IFACE.Text;
    case NodeType.CDATA_SECTION:
      return IFACE.CDATASection;
    case NodeType.COMMENT:
      return IFACE.Comment;
    case NodeType.PROCESSING_INSTRUCTION:
      return IFACE.ProcessingInstruction;
    case NodeType.DOCUMENT:
      return documentInterfaces[id] ?? IFACE.Document;
    case NodeType.DOCUMENT_TYPE:
      return IFACE.DocumentType;
    case NodeType.DOCUMENT_FRAGMENT:
      return kind & NodeFlag.SHADOW_ROOT ? IFACE.ShadowRoot : IFACE.DocumentFragment;
    default:
      throw new Error(`chamdom: node ${id} has unknown kind ${kind}`);
  }
};

const pinned: boolean[] = [];
const groups: (WeakRef<Group> | undefined)[] = [];
const tokens: (object | undefined)[] = [];
let collected: (document: number) => void = () => {};

const registry = new FinalizationRegistry<{ document: number; token: object }>(({ document, token }) => {
  if (tokens[document] === token) {
    tokens[document] = undefined;
    groups[document] = undefined;
    collected(document);
  }
});

export const onCollected = (callback: (document: number) => void): void => {
  collected = callback;
};

const groupOf = (document: number): Group => {
  let group = groups[document]?.deref();
  if (group === undefined) {
    const token = {};
    group = { document, wrappers: new Map(), token };
    groups[document] = new WeakRef(group);
    tokens[document] = token;
    registry.register(group, { document, token }, token);
  }
  return group;
};

export const pinDocument = (document: number): void => {
  pinned[document] = true;
  const group = groups[document]?.deref();
  if (group === undefined) {
    return;
  }
  registry.unregister(group.token);
  tokens[document] = undefined;
  groups[document] = undefined;
  for (const [id, object] of group.wrappers) {
    Platform.keep(Platform.unwrap(object)!, undefined);
    wrappers[id] = object;
    strongIds.add(id);
    strongLive++;
  }
};

export const retain = (id: number): object | undefined => {
  const document = ownerDocumentOf(id);
  return pinned[document] === true ? (wrap(id) ?? undefined) : groupOf(document);
};

const detached = new Map<number, WeakRef<Detached>>();
const memberOf: (WeakRef<Detached> | undefined)[] = [];
let strongCreated = 0;
let strongLive = 0;
let liveAtSweep = 0;
let exact = true;
let released: (ids: Uint32Array) => void = () => {};

let shadowProbe = (): boolean => true;

export const onNodesReleased = (callback: (ids: Uint32Array) => void, shadows: () => boolean): void => {
  released = callback;
  shadowProbe = shadows;
};

const detachedRegistry = new FinalizationRegistry<Held>(({ root, ref, ids }) => {
  for (const id of ids) {
    if (memberOf[id] === ref) {
      memberOf[id] = undefined;
      write(id, NodeField.KIND, read(id, NodeField.KIND) & ~NodeFlag.WRAPPED);
    }
  }
  if (detached.get(root) === ref) {
    detached.delete(root);
    const freed = binding.releaseDetached(root);
    if (freed.length > 0) {
      released(freed);
    }
  }
});

const upward = (node: number): number => {
  const parent = read(node, NodeField.PARENT);
  return parent !== 0 || (read(node, NodeField.KIND) & NodeFlag.SHADOW_ROOT) === 0
    ? parent
    : read(node, NodeField.NAME);
};

const groupRoot = (id: number): number => {
  let node = id;
  for (let next = upward(node); next !== 0; next = upward(node)) {
    node = next;
  }
  return node;
};

const detachedGroup = (root: number): Detached => {
  let group = detached.get(root)?.deref();
  if (group === undefined) {
    const held: Held = { root, ids: new Set() };
    const created: Detached = { held, members: new Map() };
    const ref = new WeakRef(created);
    held.ref = ref;
    detached.set(root, ref);
    detachedRegistry.register(created, held, held);
    write(root, NodeField.KIND, read(root, NodeField.KIND) | NodeFlag.GROUP_ROOT);
    group = created;
  }
  return group;
};

const join = (group: Detached, id: number, object: object): void => {
  group.members.set(id, object);
  group.held.ids.add(id);
  if (group.held.ref !== undefined) {
    memberOf[id] = group.held.ref;
  }
  Platform.keep(Platform.unwrap(object)!, group);
};

const leave = (id: number): object | undefined => {
  const group = memberOf[id]?.deref();
  memberOf[id] = undefined;
  if (group === undefined) {
    return undefined;
  }
  const object = group.members.get(id);
  group.members.delete(id);
  group.held.ids.delete(id);
  if (group.members.size === 0) {
    detachedRegistry.unregister(group.held);
    if (detached.get(group.held.root) === group.held.ref) {
      detached.delete(group.held.root);
    }
    const root = group.held.root;
    const kind = read(root, NodeField.KIND);
    if ((kind & NodeFlag.GROUP_ROOT) !== 0) {
      write(root, NodeField.KIND, kind & ~NodeFlag.GROUP_ROOT);
    }
  }
  return object;
};

const strengthen = (id: number): void => {
  const object = leave(id);
  if (object !== undefined) {
    Platform.keep(Platform.unwrap(object)!, undefined);
    wrappers[id] = object;
    strongIds.add(id);
    strongLive++;
  }
};

const placeDetached = (id: number, object: object, root: number): void => {
  if ((read(root, NodeField.KIND) & 0xf) === NodeType.DOCUMENT) {
    wrappers[id] = object;
    strongIds.add(id);
    strongLive++;
    return;
  }
  join(detachedGroup(root), id, object);
};

const sweep = (): void => {
  strongCreated = 0;
  const roots = new Map<number, number>();
  const rootOf = (id: number): number => {
    const path: number[] = [];
    let node = id;
    let root = roots.get(node);
    while (root === undefined) {
      path.push(node);
      const next = upward(node);
      if (next === 0) {
        root = node;
      } else {
        node = next;
        root = roots.get(node);
      }
    }
    for (const visited of path) {
      roots.set(visited, root);
    }
    return root;
  };
  for (const id of strongIds) {
    const object = wrappers[id];
    if (object === undefined) {
      strongIds.delete(id);
      continue;
    }
    const kind = read(id, NodeField.KIND);
    if (
      (kind & NodeFlag.CONNECTED) !== 0 ||
      (kind & 0xf) === NodeType.DOCUMENT ||
      pinned[ownerDocumentOf(id)] !== true
    ) {
      continue;
    }
    strongIds.delete(id);
    wrappers[id] = undefined;
    strongLive--;
    placeDetached(id, object, rootOf(id));
  }
  let members = 0;
  for (const ref of Array.from(detached.values())) {
    const group = ref.deref();
    if (group === undefined) {
      continue;
    }
    members += group.members.size;
    for (const id of group.members.keys()) {
      if ((read(id, NodeField.KIND) & NodeFlag.CONNECTED) !== 0) {
        strengthen(id);
      } else if (rootOf(id) !== group.held.root) {
        const object = leave(id)!;
        placeDetached(id, object, rootOf(id));
      }
    }
  }
  liveAtSweep = strongLive + members;
  exact = true;
};

const isDetachedParent = (id: number): boolean => id !== 0 && (read(id, NodeField.KIND) & NodeFlag.CONNECTED) === 0;

export const noteRemoval = (parent: number, other = 0): void => {
  if (detached.size > 0 && (isDetachedParent(parent) || isDetachedParent(other))) {
    exact = false;
  }
};

const moveMembers = (from: Detached, into: Detached): void => {
  for (const [id, object] of from.members) {
    leave(id);
    join(into, id, object);
  }
};

const merge = (group: Detached, root: number): void => {
  const target = detached.get(root)?.deref();
  if (target !== undefined && target.members.size >= group.members.size) {
    moveMembers(group, target);
    return;
  }
  if (target !== undefined) {
    moveMembers(target, group);
  }
  detached.delete(group.held.root);
  group.held.root = root;
  if (group.held.ref !== undefined) {
    detached.set(root, group.held.ref);
  }
  write(root, NodeField.KIND, read(root, NodeField.KIND) | NodeFlag.GROUP_ROOT);
};

const regroupSubtree = (start: number): void => {
  const connected = (read(start, NodeField.KIND) & NodeFlag.CONNECTED) !== 0;
  const root = connected ? 0 : groupRoot(start);
  const shadows = shadowProbe();
  const pending = [start];
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    const group = memberOf[id]?.deref();
    if (group !== undefined) {
      if (connected) {
        strengthen(id);
      } else if (group.held.root !== root) {
        const object = leave(id)!;
        join(detachedGroup(root), id, object);
      }
    }
    const kind = read(id, NodeField.KIND);
    if (id !== root && (kind & NodeFlag.GROUP_ROOT) !== 0) {
      write(id, NodeField.KIND, kind & ~NodeFlag.GROUP_ROOT);
    }
    const shadow = (kind & 0xf) === NodeType.ELEMENT && shadows ? binding.shadowRoot(id) : 0;
    if (shadow !== 0) {
      pending.push(shadow);
    }
    for (let child = read(id, NodeField.FIRST_CHILD); child !== 0; child = read(child, NodeField.NEXT_SIBLING)) {
      pending.push(child);
    }
  }
};

export const regroup = (node: number, parent: number): void => {
  if (detached.size === 0 || node === 0 || parent === 0) {
    return;
  }
  const kind = read(node, NodeField.KIND);
  const fragment = (kind & 0xf) === NodeType.DOCUMENT_FRAGMENT && read(node, NodeField.PARENT) === 0;
  if (!exact || (kind & NodeFlag.SHADOW_ROOT) !== 0) {
    regroupSubtree(fragment ? parent : node);
    return;
  }
  if (!fragment && (kind & NodeFlag.GROUP_ROOT) !== 0) {
    write(node, NodeField.KIND, kind & ~NodeFlag.GROUP_ROOT);
  }
  const group = detached.get(node)?.deref();
  if (group === undefined) {
    return;
  }
  const hasNode = fragment && memberOf[node] === group.held.ref;
  if (hasNode && group.members.size === 1) {
    return;
  }
  const kept = hasNode ? leave(node) : undefined;
  if ((read(parent, NodeField.KIND) & NodeFlag.CONNECTED) !== 0) {
    for (const id of group.members.keys()) {
      strengthen(id);
    }
  } else if (group.members.size > 0) {
    merge(group, groupRoot(parent));
  }
  if (kept !== undefined) {
    join(detachedGroup(node), node, kept);
  }
};

export const tie = <T extends object>(object: T, owner: number | object): T => {
  const keep = typeof owner === 'object' ? owner : owner === 0 ? undefined : retain(owner);
  if (keep !== undefined) {
    Platform.keep(Platform.unwrap(object)!, keep);
  }
  return object;
};

export const retainDocument = (document: number, keep: object | undefined): void => {
  if (pinned[document] !== true && keep !== undefined) {
    groupOf(document).keep = keep;
  }
};

export const peekWrapper = (id: number): object | undefined => {
  const object = wrappers[id];
  if (object !== undefined || (read(id, NodeField.KIND) & NodeFlag.WRAPPED) === 0) {
    return object;
  }
  return memberOf[id]?.deref()?.members.get(id) ?? groups[ownerDocumentOf(id)]?.deref()?.wrappers.get(id);
};

export const registerWrapper = (id: number, object: object): void => {
  write(id, NodeField.KIND, read(id, NodeField.KIND) | NodeFlag.WRAPPED);
  const document = ownerDocumentOf(id);
  if (pinned[document] === true) {
    wrappers[id] = object;
    strongIds.add(id);
    strongLive++;
    if (++strongCreated > Math.max(8192, liveAtSweep)) {
      sweep();
    }
    return;
  }
  const group = groupOf(document);
  group.wrappers.set(id, object);
  Platform.keep(Platform.unwrap(object)!, group);
};

let adoptedListener: (previous: number) => void = () => {};

export const onAdopted = (listener: (previous: number) => void): void => {
  adoptedListener = listener;
};

export const syncAdopted = (): void => {
  if (adoptedCount() === 0) {
    return;
  }
  const moved = binding.takeAdopted();
  const documents = new Set<number>();
  for (let index = 0; index < moved.length; index += 2) {
    const id = moved[index];
    const previous = moved[index + 1];
    documents.add(previous);
    let object: object | undefined;
    if (pinned[previous] === true) {
      object = wrappers[id] ?? leave(id);
      if (wrappers[id] !== undefined) {
        strongIds.delete(id);
        strongLive--;
      }
      wrappers[id] = undefined;
    } else {
      const group = groups[previous]?.deref();
      object = group?.wrappers.get(id);
      group?.wrappers.delete(id);
    }
    if (object !== undefined) {
      Platform.keep(Platform.unwrap(object)!, undefined);
      registerWrapper(id, object);
    }
  }
  documents.forEach(adoptedListener);
};

export const forgetReleased = (ids: Uint32Array): void => {
  for (const id of ids) {
    if (wrappers[id] !== undefined) {
      strongIds.delete(id);
      strongLive--;
      wrappers[id] = undefined;
    }
    if (elementInterfaces[id] !== undefined) {
      elementInterfaces[id] = undefined;
    }
    if (memberOf[id] !== undefined) {
      leave(id);
    }
    if (tokens[id] !== undefined) {
      registry.unregister(tokens[id]);
      tokens[id] = undefined;
      groups[id] = undefined;
    }
    if (pinned[id] === true) {
      pinned[id] = false;
    }
    if (documentRealms[id] !== undefined) {
      realmDocuments.get(documentRealms[id])?.delete(id);
      documentRealms[id] = undefined;
    }
    if (documentInterfaces[id] !== undefined) {
      documentInterfaces[id] = undefined;
    }
  }
};

export const wrap = (id: number): object | null => {
  if (id === 0) {
    return null;
  }
  return wrappers[id] ?? peekWrapper(id) ?? createWrapper(id);
};

const createWrapper = (id: number): object => {
  const kind = read(id, NodeField.KIND);
  const R = realmOfNode(id);
  let iface = interfaceOf(id, kind);
  while (R.classes[iface] === undefined) {
    iface = PARENT_INTERFACE[iface];
  }
  const object = create(R, iface, NodeImpl, [id]);
  registerWrapper(id, object);
  return object;
};

export const nodeId = (value: object): number => {
  const target = Platform.unwrap(value);
  return target !== null && NodeImpl.isNode(target) ? NodeImpl.id(target) : 0;
};
