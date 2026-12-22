import { IFACE } from '../generated/ids';
import { typeError } from '../errors';
import { INLINE_LOG_CAP, NodeField, NodeFlag, binding, drainInlineMutationLog, read } from '../native';
import { StateImpl } from '../objects';
import { type Platform, create1, createPlain1, proxyOf } from '../platform';
import {
  documentRealm,
  nodeId,
  onAdopted,
  ownerDocumentOf,
  registerRealmCleanup,
  resolveDocumentRealm,
  retain,
  syncAdopted,
  tie,
  wrap,
} from '../wrap';
import { staticNodeList } from './collections';
import { reportException } from './events';
import { hooks } from './hooks';
import { formAssociatedTreeChanged, hasCustomElements, migrateRealmData } from './custom-elements';
import { slotTreeChanged } from './shadow';
import { hasStateSync, noteTreeChange } from './states';
import { onDocumentsReleased } from './release';
import { iteratorPreRemove, iteratorRoot, type NodeIteratorImpl } from './traversal';
import { parentOf, rootOf } from './tree';
import type { AnyConstructor, Callable } from '../types/common';
import type { LiveRange, ObserverOptions, ObserverState, RangeHolder, RecordInit, Registration } from '../types/dom';
import type { Realm } from '../types/realm';

const MutationLogKind = {
  RANGE_INSERT: 1,
  REMOVE: 2,
  INSERTED: 3,
  RECORD: 4,
  ADOPTED: 5,
  MOVE_REMOVE: 6,
  MOVED: 7,
} as const;

let logging = false;
let permanentLogging = false;

export const isMutationLogActive = (): boolean => logging;

export const syncMutationLog = (): void => {
  const needed =
    permanentLogging ||
    observedTargets > 0 ||
    ranges.size > 0 ||
    iteratorsByDocument.size > 0 ||
    hooks.anyShadowRoots() ||
    hasStateSync();
  if (needed !== logging) {
    logging = needed;
    binding.setMutationLog(needed);
  }
};

export const enableMutationLog = (): void => {
  if (!permanentLogging) {
    permanentLogging = true;
    syncMutationLog();
  }
};

const ranges = new Map<number, Set<RangeHolder>>();

const rangesOf = (document: number): Set<RangeHolder> => {
  let set = ranges.get(document);
  if (set === undefined) {
    set = new Set();
    ranges.set(document, set);
  }
  return set;
};

const forgetHolder = (holder: RangeHolder): void => {
  const set = ranges.get(holder.document);
  set?.delete(holder);
  if (set?.size === 0) {
    ranges.delete(holder.document);
    syncMutationLog();
  }
};

const rangeRegistry = new FinalizationRegistry<RangeHolder>(forgetHolder);

export const registerRange = (range: LiveRange): void => {
  const holder: RangeHolder = { ref: new WeakRef(range), document: ownerDocumentOf(range.start) };
  range.holder = holder;
  rangesOf(holder.document).add(holder);
  syncMutationLog();
  rangeRegistry.register(range, holder);
};

export const rangeMoved = (range: LiveRange): void => {
  range.keep = retain(rootOf(range.start));
  const holder = range.holder;
  const document = ownerDocumentOf(range.start);
  if (holder !== undefined && holder.document !== document) {
    forgetHolder(holder);
    holder.document = document;
    rangesOf(document).add(holder);
  }
};

onDocumentsReleased((documents) => {
  for (const document of documents) {
    ranges.delete(document);
    iteratorsByDocument.delete(document);
  }
  syncMutationLog();
});

onAdopted((previous) => {
  for (const holder of ranges.get(previous) ?? []) {
    const range = holder.ref.deref();
    if (range !== undefined) {
      rangeMoved(range);
    }
  }
  const previousIterators = iteratorsByDocument.get(previous);
  if (previousIterators !== undefined) {
    for (const holder of Array.from(previousIterators)) {
      const iterator = holder.ref.deref();
      if (iterator === undefined) {
        previousIterators.delete(holder);
        continue;
      }
      const document = ownerDocumentOf(iteratorRoot(iterator));
      if (document !== holder.document) {
        previousIterators.delete(holder);
        holder.document = document;
        iteratorsOf(document).add(holder);
      }
    }
    if (previousIterators.size === 0) {
      iteratorsByDocument.delete(previous);
    }
  }
});

export const liveRanges = function* (node: number, other = node): Generator<LiveRange> {
  const document = ownerDocumentOf(node);
  const second = ownerDocumentOf(other);
  for (const set of [ranges.get(document), second === document ? undefined : ranges.get(second)]) {
    if (set === undefined) {
      continue;
    }
    for (const holder of set) {
      const range = holder.ref.deref();
      if (range === undefined) {
        set.delete(holder);
      } else {
        yield range;
      }
    }
  }
};

interface IteratorHolder {
  ref: WeakRef<NodeIteratorImpl>;
  document: number;
}

const iteratorsByDocument = new Map<number, Set<IteratorHolder>>();

const iteratorsOf = (document: number): Set<IteratorHolder> => {
  let set = iteratorsByDocument.get(document);
  if (set === undefined) {
    set = new Set();
    iteratorsByDocument.set(document, set);
  }
  return set;
};

const iteratorRegistry = new FinalizationRegistry<IteratorHolder>((holder) => {
  const set = iteratorsByDocument.get(holder.document);
  set?.delete(holder);
  if (set?.size === 0) {
    iteratorsByDocument.delete(holder.document);
    syncMutationLog();
  }
});

export const registerIterator = (iterator: NodeIteratorImpl, rootId: number): void => {
  const document = ownerDocumentOf(rootId);
  const holder: IteratorHolder = { ref: new WeakRef(iterator), document };
  iteratorsOf(document).add(holder);
  syncMutationLog();
  iteratorRegistry.register(iterator, holder);
};

const isInclusiveDescendant = (node: number, ancestor: number): boolean => {
  if ((read(node, NodeField.KIND) & NodeFlag.CONNECTED) !== (read(ancestor, NodeField.KIND) & NodeFlag.CONNECTED)) {
    return false;
  }
  for (let current = node; current !== 0; current = parentOf(current)) {
    if (current === ancestor) {
      return true;
    }
  }
  return false;
};

const rangeRemovingSteps = (node: number, parent: number, index: number): void => {
  if (ranges.size === 0) {
    return;
  }
  for (const range of liveRanges(parent, node)) {
    if (isInclusiveDescendant(range.start, node)) {
      range.start = parent;
      range.startOffset = index;
    }
    if (isInclusiveDescendant(range.end, node)) {
      range.end = parent;
      range.endOffset = index;
    }
    if (range.start === parent && range.startOffset > index) {
      range.startOffset--;
    }
    if (range.end === parent && range.endOffset > index) {
      range.endOffset--;
    }
  }
};

const rangeInsertSteps = (parent: number, index: number, count: number): void => {
  if (ranges.size === 0) {
    return;
  }
  for (const range of liveRanges(parent)) {
    if (range.start === parent && range.startOffset > index) {
      range.startOffset += count;
    }
    if (range.end === parent && range.endOffset > index) {
      range.endOffset += count;
    }
  }
};

const treeChanged = (node: number, parent: number): void => {
  if (hasStateSync()) {
    noteTreeChange(node, parent);
  }
  if (hooks.anyShadowRoots()) {
    slotTreeChanged(node, parent);
  }
  formAssociatedTreeChanged(node, parent);
};

let logBuffer = new Uint32Array(1024);
const inlineLogBuffer = new Uint32Array(INLINE_LOG_CAP);
let draining = false;

const drainLog = (): [Uint32Array, number] => {
  let log = draining ? new Uint32Array(64) : logBuffer;
  let length = binding.drainMutationLog(log);
  if (length > log.length) {
    log = new Uint32Array(Math.max(length, log.length * 2));
    if (!draining) {
      logBuffer = log;
    }
    length = binding.drainMutationLog(log);
  }
  return [log, length];
};

export const processMutationLog = (): void => {
  syncAdopted();
  if (!logging) {
    return;
  }
  const inlineBuf = draining ? new Uint32Array(INLINE_LOG_CAP) : inlineLogBuffer;
  const inlineLen = drainInlineMutationLog(inlineBuf);
  if (inlineLen === 0) {
    return;
  }
  const [log, length] = inlineLen <= INLINE_LOG_CAP ? [inlineBuf, inlineLen] : drainLog();
  if (length === 0) {
    return;
  }
  const outer = draining;
  draining = true;
  try {
    readLog(log, length);
  } finally {
    draining = outer;
  }
};

const EMPTY_NODES: object[] = [];

const wrapIds = (ids: number[] | undefined): object[] => {
  if (ids === undefined || ids.length === 0) {
    return EMPTY_NODES;
  }
  if (ids.length === 1) {
    return [wrap(ids[0])!];
  }
  return ids.map((id) => wrap(id)!);
};

const readLog = (log: Uint32Array, length: number): void => {
  if (hasCustomElements()) {
    let j = 0;
    while (j < length) {
      switch (log[j]) {
        case MutationLogKind.RANGE_INSERT:
          j += 4;
          break;
        case MutationLogKind.REMOVE:
        case MutationLogKind.MOVE_REMOVE:
          j += 6;
          break;
        case MutationLogKind.MOVED:
        case MutationLogKind.INSERTED:
          j += 2;
          break;
        case MutationLogKind.ADOPTED:
          migrateRealmData(log[j + 1], log[j + 2]);
          j += 3;
          break;
        case MutationLogKind.RECORD:
          j += 6 + log[j + 4] + log[j + 5];
          break;
        default:
          j = length;
          break;
      }
    }
  }
  let i = 0;
  while (i < length) {
    switch (log[i]) {
      case MutationLogKind.RANGE_INSERT:
        rangeInsertSteps(log[i + 1], log[i + 2], log[i + 3]);
        i += 4;
        break;
      case MutationLogKind.REMOVE:
      case MutationLogKind.MOVE_REMOVE: {
        const moving = log[i] === MutationLogKind.MOVE_REMOVE;
        const node = log[i + 1];
        const parent = log[i + 2];
        rangeRemovingSteps(node, parent, log[i + 3]);
        const document = ownerDocumentOf(parent);
        const docIterators = iteratorsByDocument.get(document);
        if (docIterators !== undefined) {
          for (const holder of docIterators) {
            const iterator = holder.ref.deref();
            if (iterator === undefined) {
              docIterators.delete(holder);
            } else {
              iteratorPreRemove(iterator, node, parent, log[i + 4], log[i + 5]);
            }
          }
          if (docIterators.size === 0) {
            iteratorsByDocument.delete(document);
          }
        }
        addTransientObservers(node, parent);
        treeChanged(node, parent);
        hooks.slotChildrenChanged(parent);
        if (!moving) {
          hooks.removedFromLog(node, parent, log[i + 4], log[i + 5]);
        }
        i += 6;
        break;
      }
      case MutationLogKind.MOVED:
        treeChanged(log[i + 1], parentOf(log[i + 1]));
        hooks.slotChildrenChanged(parentOf(log[i + 1]));
        hooks.movedFromLog(log[i + 1]);
        i += 2;
        break;
      case MutationLogKind.INSERTED:
        treeChanged(log[i + 1], parentOf(log[i + 1]));
        hooks.slotChildrenChanged(parentOf(log[i + 1]));
        hooks.insertedFromLog(log[i + 1]);
        i += 2;
        break;
      case MutationLogKind.ADOPTED:
        hooks.adoptedFromLog(log[i + 1], log[i + 2]);
        i += 3;
        break;
      case MutationLogKind.RECORD: {
        const target = log[i + 1];
        const previous = log[i + 2];
        const next = log[i + 3];
        const added = log[i + 4];
        const removed = log[i + 5];
        const start = i + 6;
        if (observedTargets > 0) {
          queueTreeRecordFromLog(target, log, start, added, removed, previous, next);
        }
        i = start + added + removed;
        break;
      }
      default:
        throw new Error(`chamdom: unknown mutation log entry ${log[i]}`);
    }
  }
};

export class MutationObserverImpl extends StateImpl<ObserverState> {}

interface RealmRegistrations {
  nodes: Map<number, Registration[]>;
  counter: { count: number };
}

const registrations = new WeakMap<Realm, RealmRegistrations>();
const pending = new Set<MutationObserverImpl>();
let created = 0;
let observedTargets = 0;
let microtaskQueued = false;

const releaseRealmRegistrations =
  (counter: { count: number }): (() => void) =>
  () => {
    observedTargets -= counter.count;
    counter.count = 0;
    syncMutationLog();
  };

const ensureRegistrations = (R: Realm): RealmRegistrations => {
  let entry = registrations.get(R);
  if (entry === undefined) {
    entry = { nodes: new Map(), counter: { count: 0 } };
    registrations.set(R, entry);
    registerRealmCleanup(R, releaseRealmRegistrations(entry.counter));
  }
  return entry;
};

const peekRegistrations = (id: number): RealmRegistrations | undefined => {
  const realm = documentRealm(ownerDocumentOf(id));
  return realm === undefined ? undefined : registrations.get(realm);
};

const observerState = (self: Platform): ObserverState => StateImpl.state(self as MutationObserverImpl);

const addTransientObservers = (node: number, parent: number): void => {
  if (observedTargets === 0) {
    return;
  }
  const target = documentRealm(ownerDocumentOf(node));
  if (target === undefined) {
    return;
  }
  let targetEntry: RealmRegistrations | undefined;
  const ancestorEntry = peekRegistrations(parent);
  if (ancestorEntry === undefined || ancestorEntry.nodes.size === 0) {
    return;
  }
  for (let ancestor = parent; ancestor !== 0; ancestor = parentOf(ancestor)) {
    for (const registered of ancestorEntry.nodes.get(ancestor) ?? []) {
      if (registered.options.subtree) {
        targetEntry ??= ensureRegistrations(target);
        let list = targetEntry.nodes.get(node);
        if (list === undefined) {
          list = [];
          targetEntry.nodes.set(node, list);
          targetEntry.counter.count++;
          observedTargets++;
        }
        list.push({
          observer: registered.observer,
          options: registered.options,
          source: registered.source ?? registered,
        });
        observerState(registered.observer).nodes.set(node, new WeakRef(target));
        pending.add(registered.observer);
        queueObserverMicrotask();
      }
    }
  }
};

class MutationRecordImpl extends StateImpl<{
  realm: Realm;
  type: string;
  target: object;
  added: object | object[] | null;
  addedList?: object;
  removed: object | object[] | null;
  removedList?: object;
  previous: object | null;
  next: object | null;
  name: string | null;
  namespace: string | null;
  oldValue: string | null;
}> {}

const wrapLogSlice = (log: Uint32Array, start: number, count: number): object[] => {
  if (count === 0) {
    return EMPTY_NODES;
  }
  if (count === 1) {
    return [wrap(log[start])!];
  }
  const nodes: object[] = Array.from({ length: count });
  for (let i = 0; i < count; i++) {
    nodes[i] = wrap(log[start + i])!;
  }
  return nodes;
};

const queueTreeRecordFromLog = (
  targetId: number,
  log: Uint32Array,
  start: number,
  addedCount: number,
  removedCount: number,
  previousId: number,
  nextId: number,
): void => {
  const entry = peekRegistrations(targetId);
  if (entry === undefined || entry.nodes.size === 0) {
    return;
  }
  let firstObserver: MutationObserverImpl | null = null;
  let interested: Set<MutationObserverImpl> | null = null;
  for (let node = targetId; node !== 0; node = parentOf(node)) {
    const registrationsForNode = entry.nodes.get(node);
    if (registrationsForNode === undefined) {
      continue;
    }
    for (let i = 0; i < registrationsForNode.length; i++) {
      const registered = registrationsForNode[i];
      if ((node !== targetId && !registered.options.subtree) || !registered.options.childList) {
        continue;
      }
      const observer = registered.observer;
      if (firstObserver === null) {
        firstObserver = observer;
      } else if (interested !== null) {
        interested.add(observer);
      } else if (observer !== firstObserver) {
        interested = new Set([firstObserver, observer]);
      }
    }
  }
  if (firstObserver === null) {
    return;
  }
  const target = wrap(targetId)!;
  const added = addedCount === 0 ? null : addedCount === 1 ? wrap(log[start])! : wrapLogSlice(log, start, addedCount);
  const removed =
    removedCount === 0
      ? null
      : removedCount === 1
        ? wrap(log[start + addedCount])!
        : wrapLogSlice(log, start + addedCount, removedCount);
  const previous = previousId === 0 ? null : wrap(previousId);
  const next = nextId === 0 ? null : wrap(nextId);
  if (interested === null) {
    const state = observerState(firstObserver);
    const R = state.realm;
    const record = createPlain1(R, IFACE.MutationRecord, MutationRecordImpl, {
      realm: R,
      type: 'childList',
      target,
      added,
      addedList: undefined,
      removed,
      removedList: undefined,
      previous,
      next,
      name: null,
      namespace: null,
      oldValue: null,
    });
    state.queue.push(record);
    pending.add(firstObserver);
  } else {
    for (const observer of interested) {
      const state = observerState(observer);
      const R = state.realm;
      const record = createPlain1(R, IFACE.MutationRecord, MutationRecordImpl, {
        realm: R,
        type: 'childList',
        target,
        added,
        addedList: undefined,
        removed,
        removedList: undefined,
        previous,
        next,
        name: null,
        namespace: null,
        oldValue: null,
      });
      state.queue.push(record);
      pending.add(observer);
    }
  }
  queueObserverMicrotask();
};

const queueRecord = (init: RecordInit): void => {
  const entry = peekRegistrations(init.target);
  if (entry === undefined || entry.nodes.size === 0) {
    return;
  }
  let firstObserver: MutationObserverImpl | null = null;
  let firstOldValue: string | null = null;
  let interested: Map<MutationObserverImpl, string | null> | null = null;
  for (let node = init.target; node !== 0; node = parentOf(node)) {
    const registrationsForNode = entry.nodes.get(node);
    if (registrationsForNode === undefined) {
      continue;
    }
    for (let i = 0; i < registrationsForNode.length; i++) {
      const registered = registrationsForNode[i];
      const options = registered.options;
      if (node !== init.target && !options.subtree) {
        continue;
      }
      if (init.type === 'attributes') {
        if (!options.attributes) {
          continue;
        }
        if (
          options.attributeFilter !== undefined &&
          (!options.attributeFilter.includes(init.name!) || init.namespace !== null)
        ) {
          continue;
        }
      } else if (init.type === 'characterData') {
        if (!options.characterData) {
          continue;
        }
      } else if (!options.childList) {
        continue;
      }
      const observer = registered.observer;
      const old =
        (init.type === 'attributes' && options.attributeOldValue) ||
        (init.type === 'characterData' && options.characterDataOldValue)
          ? (init.oldValue ?? null)
          : null;
      if (firstObserver === null) {
        firstObserver = observer;
        firstOldValue = old;
      } else if (interested !== null) {
        if (!interested.has(observer)) {
          interested.set(observer, old);
        } else if (old !== null) {
          interested.set(observer, old);
        }
      } else if (observer === firstObserver) {
        if (old !== null) {
          firstOldValue = old;
        }
      } else {
        interested = new Map<MutationObserverImpl, string | null>([
          [firstObserver, firstOldValue],
          [observer, old],
        ]);
      }
    }
  }
  if (firstObserver === null) {
    return;
  }
  const target = wrap(init.target)!;
  const added = wrapIds(init.added);
  const removed = wrapIds(init.removed);
  const previous = wrap(init.previous ?? 0);
  const next = wrap(init.next ?? 0);
  const name = init.name ?? null;
  const namespace = init.namespace ?? null;
  if (interested === null) {
    const state = observerState(firstObserver);
    const R = state.realm;
    const record = create1(R, IFACE.MutationRecord, MutationRecordImpl, {
      realm: R,
      type: init.type,
      target,
      added,
      addedList: undefined,
      removed,
      removedList: undefined,
      previous,
      next,
      name,
      namespace,
      oldValue: firstOldValue,
    });
    state.queue.push(record);
    pending.add(firstObserver);
  } else {
    for (const [observer, oldValue] of interested) {
      const state = observerState(observer);
      const R = state.realm;
      const record = create1(R, IFACE.MutationRecord, MutationRecordImpl, {
        realm: R,
        type: init.type,
        target,
        added,
        addedList: undefined,
        removed,
        removedList: undefined,
        previous,
        next,
        name,
        namespace,
        oldValue,
      });
      state.queue.push(record);
      pending.add(observer);
    }
  }
  queueObserverMicrotask();
};

export const queueAttributeRecord = (
  target: number,
  name: string,
  namespace: string | null,
  oldValue: string | null,
): void => {
  if (observedTargets > 0) {
    queueRecord({ type: 'attributes', target, name, namespace, oldValue });
  }
};

export const queueCharacterDataRecord = (target: number, oldValue: string): void => {
  if (observedTargets > 0) {
    queueRecord({ type: 'characterData', target, oldValue });
  }
};

export const hasObservers = (): boolean => observedTargets > 0;

export const queueObserverMicrotask = (): void => {
  if (microtaskQueued) {
    return;
  }
  microtaskQueued = true;
  queueMicrotask(notifyObservers);
};

const dropRegistrations = (observer: MutationObserverImpl, keep: (registered: Registration) => boolean): void => {
  const nodes = observerState(observer).nodes;
  for (const [node, ref] of nodes) {
    const realm = ref.deref();
    const entry = realm === undefined ? undefined : registrations.get(realm);
    const list = entry?.nodes.get(node);
    if (entry === undefined || list === undefined) {
      nodes.delete(node);
      continue;
    }
    const kept = list.filter(keep);
    if (kept.length === 0) {
      entry.nodes.delete(node);
      entry.counter.count--;
      observedTargets--;
    } else if (kept.length !== list.length) {
      entry.nodes.set(node, kept);
    }
    if (!kept.some((registered) => registered.observer === observer)) {
      nodes.delete(node);
    }
  }
};

const notifyObservers = (): void => {
  microtaskQueued = false;
  const notifySet = [...pending].sort((a, b) => observerState(a).order - observerState(b).order);
  pending.clear();
  const signalSet = hooks.takeSignalSlots();
  for (const observer of notifySet) {
    const state = observerState(observer);
    const records = state.queue.splice(0);
    dropRegistrations(observer, (registered) => registered.observer !== observer || registered.source === null);
    if (records.length > 0) {
      const object = proxyOf(observer);
      const list = state.realm.context === undefined ? records : state.realm.intrinsics.Array.from(records);
      try {
        Reflect.apply(state.callback, object, [list, object]);
      } catch (error) {
        reportException(state.realm, error);
      }
    }
  }
  syncMutationLog();
  hooks.fireSlotChanges(signalSet);
};

export const MutationObserver = {
  construct(R: Realm, newTarget: AnyConstructor, callback: Callable): object {
    return create1(
      R,
      IFACE.MutationObserver,
      MutationObserverImpl,
      { realm: R, callback, queue: [], nodes: new Map(), order: created++ },
      newTarget,
    );
  },
  observe(R: Realm, self: Platform, target: object, init: Partial<ObserverOptions>): void {
    const options = { ...init };
    if (
      (options.attributeOldValue !== undefined || options.attributeFilter !== undefined) &&
      options.attributes === undefined
    ) {
      options.attributes = true;
    }
    if (options.characterDataOldValue !== undefined && options.characterData === undefined) {
      options.characterData = true;
    }
    if (!options.childList && !options.attributes && !options.characterData) {
      throw typeError(
        R,
        "The options object must set at least one of 'attributes', 'characterData', or 'childList' to true.",
      );
    }
    if (options.attributeOldValue && !options.attributes) {
      throw typeError(
        R,
        "The options object may only set 'attributeOldValue' to true when 'attributes' is true or not present.",
      );
    }
    if (options.attributeFilter !== undefined && !options.attributes) {
      throw typeError(R, "The options object may only set 'attributeFilter' when 'attributes' is true or not present.");
    }
    if (options.characterDataOldValue && !options.characterData) {
      throw typeError(
        R,
        "The options object may only set 'characterDataOldValue' to true when 'characterData' is true or not present.",
      );
    }
    const normalized: ObserverOptions = {
      childList: options.childList === true,
      attributes: options.attributes === true,
      characterData: options.characterData === true,
      subtree: options.subtree === true,
      attributeOldValue: options.attributeOldValue === true,
      characterDataOldValue: options.characterDataOldValue === true,
      attributeFilter: options.attributeFilter,
    };
    const id = nodeId(target);
    const realm = resolveDocumentRealm(ownerDocumentOf(id));
    if (realm === undefined) {
      return;
    }
    const entry = ensureRegistrations(realm);
    const observer = self as MutationObserverImpl;
    const state = observerState(observer);
    let list = entry.nodes.get(id);
    if (list === undefined) {
      list = [];
      entry.nodes.set(id, list);
      entry.counter.count++;
      observedTargets++;
    }
    const existing = list.find((registered) => registered.observer === observer && registered.source === null);
    if (existing !== undefined) {
      dropRegistrations(observer, (registered) => registered.source !== existing);
      existing.options = normalized;
    } else {
      list.push({ observer, options: normalized, source: null });
      state.nodes.set(id, new WeakRef(realm));
    }
    syncMutationLog();
  },
  disconnect(_: Realm, self: Platform): void {
    const observer = self as MutationObserverImpl;
    dropRegistrations(observer, (registered) => registered.observer !== observer);
    observerState(observer).queue.length = 0;
    syncMutationLog();
  },
  takeRecords: (_: Realm, self: Platform) => observerState(self).queue.splice(0),
};

const recordState = (self: Platform) => StateImpl.state(self as MutationRecordImpl);

const recordNodes = (self: Platform, key: 'added' | 'removed'): object => {
  const state = recordState(self);
  const cachedKey = key === 'added' ? 'addedList' : 'removedList';
  const existing = state[cachedKey];
  if (existing !== undefined) {
    return existing;
  }
  const value = state[key];
  let ids: number[];
  if (value === null) {
    ids = [];
  } else if (Array.isArray(value)) {
    ids = value.map(nodeId);
  } else {
    ids = [nodeId(value)];
  }
  const list = tie(staticNodeList(state.realm, ids), value ?? EMPTY_NODES);
  state[cachedKey] = list;
  return list;
};

export const MutationRecord = {
  get_type: (_: Realm, self: Platform) => recordState(self).type,
  get_target: (_: Realm, self: Platform) => recordState(self).target,
  get_addedNodes: (_: Realm, self: Platform) => recordNodes(self, 'added'),
  get_removedNodes: (_: Realm, self: Platform) => recordNodes(self, 'removed'),
  get_previousSibling: (_: Realm, self: Platform) => recordState(self).previous,
  get_nextSibling: (_: Realm, self: Platform) => recordState(self).next,
  get_attributeName: (_: Realm, self: Platform) => recordState(self).name,
  get_attributeNamespace: (_: Realm, self: Platform) => recordState(self).namespace,
  get_oldValue: (_: Realm, self: Platform) => recordState(self).oldValue,
};

export const forgetObservedNodes = (ids: Uint32Array, realms?: ReadonlySet<Realm>): void => {
  if (observedTargets === 0 || realms === undefined || realms.size === 0) {
    return;
  }
  for (const R of realms) {
    const entry = registrations.get(R);
    if (entry === undefined || entry.nodes.size === 0) {
      continue;
    }
    for (const id of ids) {
      const list = entry.nodes.get(id);
      if (list !== undefined) {
        entry.nodes.delete(id);
        entry.counter.count--;
        observedTargets--;
        for (const registered of list) {
          observerState(registered.observer).nodes.delete(id);
        }
      }
    }
  }
  syncMutationLog();
};
