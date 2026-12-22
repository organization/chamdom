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
  nativeMemoryKib,
  read,
  write,
} from './native';
import { NodeImpl } from './objects';
import { Platform, create1, createPlain1 } from './platform';
import type { Detached, Group, Held, PinnedDoc, RealmHeld } from './types/common';
import type { Realm } from './types/realm';

const MAX_FAST_SPAN = 1 << 22;
const SWEEP_MEMORY_KIB = 32_768;

const makeHoleyArray = (): (object | undefined)[] => {
  const table: (object | undefined)[] = [undefined];
  table.length = 0;
  return table;
};

const EMPTY_WRAPPERS = makeHoleyArray();

const pinnedDocs = new Map<number, WeakRef<PinnedDoc>>();
const pinned = new Set<number>();
const documentRealms = new Map<number, WeakRef<Realm>>();
const realmHeld = new WeakMap<Realm, RealmHeld>();
const realmTokens = new WeakMap<Realm, object>();
const realmPinned = new WeakMap<Realm, Map<number, PinnedDoc>>();
export const documentInterfaces = new Map<number, number>();
export const elementInterfaces = new Map<number, number>();

let hotWrappers: (object | undefined)[] = EMPTY_WRAPPERS;
let hotBase = 0;
let hotDoc: PinnedDoc | undefined;
let hotRealmDoc = 0;
let hotRealm: Realm | undefined;
let hotClearScheduled = false;

const clearHot = (): void => {
  hotWrappers = EMPTY_WRAPPERS;
  hotBase = 0;
  hotDoc = undefined;
  hotRealmDoc = 0;
  hotRealm = undefined;
  hotClearScheduled = false;
};

const scheduleClearHot = (): void => {
  if (!hotClearScheduled) {
    hotClearScheduled = true;
    queueMicrotask(clearHot);
  }
};

const setHot = (doc: PinnedDoc): void => {
  hotWrappers = doc.wrappers;
  hotBase = doc.base;
  hotDoc = doc;
  scheduleClearHot();
};

const setHotRealm = (document: number, realm: Realm): void => {
  hotRealmDoc = document;
  hotRealm = realm;
  scheduleClearHot();
};

let realmCollected: (documents: number[]) => void = () => {};

export const onRealmCollected = (callback: (documents: number[]) => void): void => {
  realmCollected = callback;
};

const realmRegistry = new FinalizationRegistry<RealmHeld>((held) => {
  for (const cleanup of held.cleanups) {
    cleanup();
  }
  held.cleanups.clear();
  if (held.documents.size > 0) {
    const documents = Array.from(held.documents);
    held.documents.clear();
    realmCollected(documents);
  }
});

const ensureRealmHeld = (R: Realm): RealmHeld => {
  let held = realmHeld.get(R);
  if (held === undefined) {
    held = { documents: new Set(), cleanups: new Set() };
    const token = {};
    realmHeld.set(R, held);
    realmTokens.set(R, token);
    realmRegistry.register(R, held, token);
  }
  return held;
};

export const registerRealmCleanup = (R: Realm, cleanup: () => void): void => {
  ensureRealmHeld(R).cleanups.add(cleanup);
};

export const runRealmCleanups = (R: Realm): void => {
  const held = realmHeld.get(R);
  if (held === undefined) {
    return;
  }
  for (const cleanup of held.cleanups) {
    cleanup();
  }
  held.cleanups.clear();
};

export const documentRealm = (document: number): Realm | undefined => {
  if (document === hotRealmDoc) {
    return hotRealm;
  }
  const realm = documentRealms.get(document)?.deref();
  if (realm !== undefined) {
    setHotRealm(document, realm);
  }
  return realm;
};

export const setDocumentRealm = (document: number, R: Realm): void => {
  const previous = documentRealms.get(document)?.deref();
  if (previous === R) {
    return;
  }
  if (document === hotRealmDoc) {
    hotRealmDoc = 0;
    hotRealm = undefined;
  }
  if (previous !== undefined) {
    realmHeld.get(previous)?.documents.delete(document);
    const previousPinned = realmPinned.get(previous)?.get(document);
    if (previousPinned !== undefined) {
      realmPinned.get(previous)?.delete(document);
      let nextPinned = realmPinned.get(R);
      if (nextPinned === undefined) {
        nextPinned = new Map();
        realmPinned.set(R, nextPinned);
      }
      nextPinned.set(document, previousPinned);
    }
  }
  documentRealms.set(document, new WeakRef(R));
  ensureRealmHeld(R).documents.add(document);
  setHotRealm(document, R);
};

export const takeRealmDocuments = (R: Realm): number[] => {
  if (hotRealm === R) {
    hotRealmDoc = 0;
    hotRealm = undefined;
  }
  if (hotDoc !== undefined && realmPinned.get(R)?.has(hotDoc.document) === true) {
    hotWrappers = EMPTY_WRAPPERS;
    hotBase = 0;
    hotDoc = undefined;
  }
  const token = realmTokens.get(R);
  if (token !== undefined) {
    realmRegistry.unregister(token);
    realmTokens.delete(R);
  }
  realmPinned.delete(R);
  const held = realmHeld.get(R);
  realmHeld.delete(R);
  if (held === undefined) {
    return [];
  }
  for (const cleanup of held.cleanups) {
    cleanup();
  }
  held.cleanups.clear();
  const documents = Array.from(held.documents);
  held.documents.clear();
  return documents;
};

export const resolveDocumentRealm = (document: number): Realm | undefined => {
  let realm = documentRealm(document);
  for (
    let source =
      realm === undefined && (read(document, NodeField.KIND) & 0xf) === NodeType.DOCUMENT
        ? binding.templateSource(document)
        : 0;
    source !== 0 && realm === undefined;
  ) {
    realm = documentRealms.get(source)?.deref();
    if (realm !== undefined) {
      setDocumentRealm(document, realm);
    }
    source =
      realm === undefined && (read(source, NodeField.KIND) & 0xf) === NodeType.DOCUMENT
        ? binding.templateSource(source)
        : 0;
  }
  return realm;
};

export const realmOf = (document: number): Realm => {
  const realm = resolveDocumentRealm(document);
  if (realm === undefined) {
    throw new Error(`chamdom: document ${document} has no realm`);
  }
  return realm;
};

export const ownerDocumentOf = (id: number): number =>
  (read(id, NodeField.KIND) & 0xf) === NodeType.DOCUMENT ? id : read(id, NodeField.OWNER_DOCUMENT);

export const realmOfNode = (id: number): Realm => realmOf(ownerDocumentOf(id));

const elementInterface = (id: number): number => {
  if (elementInterfaces.size > 0) {
    const custom = elementInterfaces.get(id);
    if (custom !== undefined) {
      return custom;
    }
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
      return documentInterfaces.get(id) ?? IFACE.Document;
    case NodeType.DOCUMENT_TYPE:
      return IFACE.DocumentType;
    case NodeType.DOCUMENT_FRAGMENT:
      return kind & NodeFlag.SHADOW_ROOT ? IFACE.ShadowRoot : IFACE.DocumentFragment;
    default:
      throw new Error(`chamdom: node ${id} has unknown kind ${kind}`);
  }
};

const groups = new Map<number, WeakRef<Group>>();
const tokens = new Map<number, object>();
let collected: (document: number) => void = () => {};

const pinnedDocFor = (document: number): PinnedDoc | undefined => {
  if (hotDoc?.document === document) {
    return hotDoc;
  }
  const doc = pinnedDocs.get(document)?.deref();
  if (doc !== undefined) {
    setHot(doc);
  }
  return doc;
};

const peekPinnedDoc = (document: number): PinnedDoc | undefined =>
  hotDoc?.document === document ? hotDoc : pinnedDocs.get(document)?.deref();

const getDocWrapper = (doc: PinnedDoc, id: number): object | undefined => {
  const slot = id - doc.base;
  return slot >= 0 && slot < MAX_FAST_SPAN ? doc.wrappers[slot] : doc.overflow?.get(id);
};

const setDocWrapper = (doc: PinnedDoc, id: number, object: object): boolean => {
  const slot = id - doc.base;
  if (slot >= 0 && slot < MAX_FAST_SPAN) {
    const wrappers = doc.wrappers;
    if (slot >= wrappers.length) {
      let next = wrappers.length === 0 ? 64 : wrappers.length;
      while (next <= slot) {
        next *= 2;
      }
      wrappers.length = next;
    }
    const added = wrappers[slot] === undefined;
    wrappers[slot] = object;
    return added;
  }
  const overflow = (doc.overflow ??= new Map());
  const added = !overflow.has(id);
  overflow.set(id, object);
  return added;
};

const deleteDocWrapper = (doc: PinnedDoc, id: number): boolean => {
  const slot = id - doc.base;
  if (slot >= 0 && slot < MAX_FAST_SPAN) {
    if (doc.wrappers[slot] === undefined) {
      return false;
    }
    doc.wrappers[slot] = undefined;
    return true;
  }
  return doc.overflow?.delete(id) === true;
};

const ensurePinnedDoc = (R: Realm, document: number): PinnedDoc => {
  let map = realmPinned.get(R);
  if (map === undefined) {
    map = new Map();
    realmPinned.set(R, map);
  }
  let doc = map.get(document);
  if (doc === undefined) {
    doc = {
      document,
      base: document,
      wrappers: makeHoleyArray(),
      overflow: undefined,
      strongCreated: 0,
      strongLive: 0,
      liveAtSweep: 0,
      memoryAtSweep: nativeMemoryKib(),
    };
    map.set(document, doc);
  }
  pinnedDocs.set(document, new WeakRef(doc));
  return doc;
};

const storePinned = (id: number, object: object, document = ownerDocumentOf(id)): void => {
  if (hotDoc !== undefined && hotDoc.document === document) {
    if (setDocWrapper(hotDoc, id, object)) {
      hotDoc.strongLive++;
    }
    return;
  }
  if (pinned.has(document)) {
    const doc = pinnedDocFor(document);
    if (doc !== undefined) {
      if (setDocWrapper(doc, id, object)) {
        doc.strongLive++;
      }
      setHot(doc);
      return;
    }
  }
  const group = groupOf(document);
  group.wrappers.set(id, object);
  Platform.keep(Platform.unwrap(object)!, group);
};

const registry = new FinalizationRegistry<{ document: number; token: object }>(({ document, token }) => {
  if (tokens.get(document) === token) {
    tokens.delete(document);
    groups.delete(document);
    collected(document);
  }
});

export const onCollected = (callback: (document: number) => void): void => {
  collected = callback;
};

const groupOf = (document: number): Group => {
  let group = groups.get(document)?.deref();
  if (group === undefined) {
    const token = {};
    group = { document, wrappers: new Map(), token };
    groups.set(document, new WeakRef(group));
    tokens.set(document, token);
    registry.register(group, { document, token }, token);
  }
  return group;
};

export const pinDocument = (document: number): void => {
  const R = documentRealm(document);
  if (R === undefined) {
    return;
  }
  pinned.add(document);
  const doc = ensurePinnedDoc(R, document);
  const group = groups.get(document)?.deref();
  if (group === undefined) {
    return;
  }
  registry.unregister(group.token);
  tokens.delete(document);
  groups.delete(document);
  for (const [id, object] of group.wrappers) {
    Platform.keep(Platform.unwrap(object)!, undefined);
    if (setDocWrapper(doc, id, object)) {
      doc.strongLive++;
    }
  }
};

export const retain = (id: number): object | undefined => {
  const document = ownerDocumentOf(id);
  if ((hotDoc !== undefined && hotDoc.document === document) || pinned.has(document)) {
    return ((read(id, NodeField.KIND) & NodeFlag.CONNECTED) !== 0 ? wrap(document) : wrap(id)) ?? undefined;
  }
  return groupOf(document);
};

const detached = new Map<number, WeakRef<Detached>>();
const memberOf = new Map<number, WeakRef<Detached>>();
let exact = true;
let released: (ids: Uint32Array, realm: Realm | undefined) => void = () => {};

let shadowProbe = (): boolean => true;

export const onNodesReleased = (
  callback: (ids: Uint32Array, realm: Realm | undefined) => void,
  shadows: () => boolean,
): void => {
  released = callback;
  shadowProbe = shadows;
};

const detachedRegistry = new FinalizationRegistry<Held>(({ root, ref, ids }) => {
  const kind = read(root, NodeField.KIND);
  const realm =
    kind === 0
      ? undefined
      : documentRealm((kind & 0xf) === NodeType.DOCUMENT ? root : read(root, NodeField.OWNER_DOCUMENT));
  for (const id of ids) {
    if (memberOf.get(id) === ref) {
      memberOf.delete(id);
      write(id, NodeField.KIND, read(id, NodeField.KIND) & ~NodeFlag.WRAPPED);
    }
  }
  if (detached.get(root) === ref) {
    detached.delete(root);
    const freed = binding.releaseDetached(root);
    if (freed.length > 0) {
      released(freed, realm);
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
    memberOf.set(id, group.held.ref);
  }
  Platform.keep(Platform.unwrap(object)!, group);
};

const leave = (id: number): object | undefined => {
  const group = memberOf.get(id)?.deref();
  memberOf.delete(id);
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
    storePinned(id, object);
  }
};

const placeDetached = (id: number, object: object, root: number): void => {
  if ((read(root, NodeField.KIND) & 0xf) === NodeType.DOCUMENT) {
    storePinned(id, object, root);
    return;
  }
  join(detachedGroup(root), id, object);
};

const sweep = (doc: PinnedDoc): void => {
  doc.strongCreated = 0;
  doc.memoryAtSweep = nativeMemoryKib();
  const roots = new Map<number, number>();
  const rootOf = (id: number): number => {
    const first = upward(id);
    if (first === 0) {
      return id;
    }
    const cached = roots.get(first);
    if (cached !== undefined) {
      return cached;
    }
    const second = upward(first);
    if (second === 0) {
      roots.set(first, first);
      return first;
    }
    const path: number[] = [first];
    let node = second;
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
  const moveDetached = (id: number, object: object): boolean => {
    const kind = read(id, NodeField.KIND);
    if ((kind & NodeFlag.CONNECTED) !== 0 || (kind & 0xf) === NodeType.DOCUMENT) {
      return false;
    }
    doc.strongLive--;
    placeDetached(id, object, rootOf(id));
    return true;
  };
  for (let slot = 0, len = doc.wrappers.length; slot < len; slot++) {
    const object = doc.wrappers[slot];
    if (object !== undefined && moveDetached(doc.base + slot, object)) {
      doc.wrappers[slot] = undefined;
    }
  }
  if (doc.overflow !== undefined) {
    for (const [id, object] of doc.overflow) {
      if (moveDetached(id, object)) {
        doc.overflow.delete(id);
      }
    }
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
  doc.liveAtSweep = doc.strongLive + members;
  exact = true;
};

const isDetachedParent = (id: number): boolean => id !== 0 && (read(id, NodeField.KIND) & NodeFlag.CONNECTED) === 0;

export const hasDetached = (): boolean => detached.size > 0;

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
    const group = memberOf.get(id)?.deref();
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
  if (!fragment && (kind & NodeFlag.GROUP_ROOT) === 0) {
    return;
  }
  if (!fragment && (kind & NodeFlag.GROUP_ROOT) !== 0) {
    write(node, NodeField.KIND, kind & ~NodeFlag.GROUP_ROOT);
  }
  const group = detached.get(node)?.deref();
  if (group === undefined) {
    return;
  }
  const hasNode = fragment && memberOf.get(node) === group.held.ref;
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
  if (!pinned.has(document) && keep !== undefined) {
    groupOf(document).keep = keep;
  }
};

export const peekWrapper = (id: number): object | undefined => {
  const hot = hotWrappers[(id - hotBase) >>> 0];
  if (hot !== undefined || (read(id, NodeField.KIND) & NodeFlag.WRAPPED) === 0) {
    return hot;
  }
  const document = ownerDocumentOf(id);
  if ((hotDoc !== undefined && hotDoc.document === document) || pinned.has(document)) {
    const doc = pinnedDocFor(document);
    if (doc !== undefined) {
      setHot(doc);
      const object = getDocWrapper(doc, id);
      if (object !== undefined) {
        return object;
      }
    }
  }
  return memberOf.get(id)?.deref()?.members.get(id) ?? groups.get(document)?.deref()?.wrappers.get(id);
};

export const registerWrapper = (id: number, object: object, document = ownerDocumentOf(id)): void => {
  write(id, NodeField.KIND, read(id, NodeField.KIND) | NodeFlag.WRAPPED);
  if (hotDoc !== undefined && hotDoc.document === document) {
    if (setDocWrapper(hotDoc, id, object)) {
      hotDoc.strongLive++;
    }
    const memory = nativeMemoryKib();
    if (memory < hotDoc.memoryAtSweep) {
      hotDoc.memoryAtSweep = memory;
    }
    if (
      ++hotDoc.strongCreated > Math.max(32_768, hotDoc.liveAtSweep * 2) ||
      memory - hotDoc.memoryAtSweep > SWEEP_MEMORY_KIB
    ) {
      sweep(hotDoc);
    }
    return;
  }
  if (pinned.has(document)) {
    const doc = pinnedDocFor(document);
    if (doc !== undefined) {
      if (setDocWrapper(doc, id, object)) {
        doc.strongLive++;
      }
      const memory = nativeMemoryKib();
      if (memory < doc.memoryAtSweep) {
        doc.memoryAtSweep = memory;
      }
      if (
        ++doc.strongCreated > Math.max(32_768, doc.liveAtSweep * 2) ||
        memory - doc.memoryAtSweep > SWEEP_MEMORY_KIB
      ) {
        sweep(doc);
      }
      return;
    }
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
    if (pinned.has(previous)) {
      const previousDoc = peekPinnedDoc(previous);
      const previousWrapper = previousDoc === undefined ? undefined : getDocWrapper(previousDoc, id);
      object = previousWrapper ?? leave(id);
      if (previousWrapper !== undefined && previousDoc !== undefined) {
        deleteDocWrapper(previousDoc, id);
        previousDoc.strongLive--;
      }
      if (hotWrappers[(id - hotBase) >>> 0] !== undefined) {
        hotWrappers[id - hotBase] = undefined;
      }
    } else {
      const group = groups.get(previous)?.deref();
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
  if (ids.length > 0) {
    hotWrappers = EMPTY_WRAPPERS;
    hotBase = 0;
    hotDoc = undefined;
    hotRealmDoc = 0;
    hotRealm = undefined;
  }
  for (const id of ids) {
    const owner = read(id, NodeField.OWNER_DOCUMENT);
    if (owner !== 0 && pinned.has(owner)) {
      const ownerDoc = peekPinnedDoc(owner);
      if (ownerDoc !== undefined && deleteDocWrapper(ownerDoc, id)) {
        ownerDoc.strongLive--;
      }
    }
    if (pinnedDocs.size > 0) {
      const selfRef = pinnedDocs.get(id);
      if (selfRef !== undefined) {
        const selfDoc = selfRef.deref();
        if (selfDoc !== undefined) {
          selfDoc.wrappers.length = 0;
          selfDoc.overflow?.clear();
          selfDoc.strongLive = 0;
        }
        pinnedDocs.delete(id);
      }
    }
    if (elementInterfaces.size > 0) {
      elementInterfaces.delete(id);
    }
    if (memberOf.size > 0 && memberOf.has(id)) {
      leave(id);
    }
    if (tokens.size > 0) {
      const token = tokens.get(id);
      if (token !== undefined) {
        registry.unregister(token);
        tokens.delete(id);
        groups.delete(id);
      }
    }
    if (pinned.size > 0) {
      pinned.delete(id);
    }
    if (documentRealms.size > 0) {
      const realmRef = documentRealms.get(id);
      if (realmRef !== undefined) {
        const realm = realmRef.deref();
        if (realm !== undefined) {
          realmPinned.get(realm)?.delete(id);
          realmHeld.get(realm)?.documents.delete(id);
        }
        documentRealms.delete(id);
      }
    }
    if (documentInterfaces.size > 0) {
      documentInterfaces.delete(id);
    }
  }
};

const wrapSlow = (id: number): object => peekWrapper(id) ?? createWrapper(id);

export const wrap = (id: number): object | null => {
  if (id === 0) {
    return null;
  }
  return hotWrappers[(id - hotBase) >>> 0] ?? wrapSlow(id);
};

const createWrapper = (id: number): object => {
  const kind = read(id, NodeField.KIND);
  const R = realmOfNode(id);
  let iface = interfaceOf(id, kind);
  while ((R.classes[iface] ?? R.ensureClass(iface)) === undefined) {
    iface = PARENT_INTERFACE[iface];
  }
  const object = create1(R, iface, NodeImpl, id);
  registerWrapper(id, object);
  return object;
};

export const wrapNewElement = (R: Realm, document: number, id: number, iface: number): object => {
  let target = iface;
  while ((R.classes[target] ?? R.ensureClass(target)) === undefined) {
    target = PARENT_INTERFACE[target];
  }
  const object =
    R.legacy[target] === undefined && R.unforgeableEntries[target] === undefined
      ? createPlain1(R, target, NodeImpl, id)
      : create1(R, target, NodeImpl, id);
  registerWrapper(id, object, document);
  return object;
};

export const nodeId = (value: object): number => {
  const target = Platform.unwrap(value);
  return target !== null && NodeImpl.isNode(target) ? NodeImpl.id(target) : 0;
};
