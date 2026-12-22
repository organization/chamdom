import { AsyncLocalStorage } from 'node:async_hooks';

import { ATTRIBUTES, END, IFACE } from '../generated/ids';
import { domException, typeError } from '../errors';
import { NodeField, NodeFlag, NodeType, elementLocalName, isHTMLElement, read, treeVersion, write } from '../native';
import { EventTargetImpl, EventTargetStateImpl, NodeImpl, StateImpl, WindowImpl } from '../objects';
import { Platform, create, create1, hasIsolatedRealms, proxyOf, proxyRealms, realmsByPrototype } from '../platform';
import { nodeId, ownerDocumentOf, peekWrapper, realmOfNode, wrap } from '../wrap';
import { bodyOf, documentState } from './document';
import { getAttributeValue } from './element';
import { hooks } from './hooks';
import { now } from './rendering';
import { isShadowIncludingInclusiveAncestor, isShadowRootId, retarget as retargetNode, rootOf } from './tree';
import { applyCallable, getPrototypeOf, isCallable, protoMethod } from '../schemas';
import type { AnyConstructor, Callable, Listener } from '../types/common';
import type {
  AbortControllerState,
  AbortState,
  EventHandlerEntry as Handler,
  EventState,
  PathEntry,
} from '../types/dom';
import type { Realm } from '../types/realm';

export const EventPhase = {
  NONE: 0,
  CAPTURING_PHASE: 1,
  AT_TARGET: 2,
  BUBBLING_PHASE: 3,
} as const;

export const EventFlag = {
  STOP: 1,
  STOP_IMMEDIATE: 2,
  CANCELED: 4,
  PASSIVE: 8,
  INITIALIZED: 16,
  DISPATCH: 32,
} as const;

export class EventImpl extends StateImpl<EventState> {}

export const eventState = (event: Platform): EventState => StateImpl.state(event as EventImpl);

const EMPTY_TARGET = {};
const EMPTY_PATH: PathEntry[] = [];
const pooledPath: PathEntry[] = [];
const pooledEntries: PathEntry[] = [];
let dispatchDepth = 0;
let listenerVersion = 0;

interface CachedPathSlot {
  invocationTarget: object;
  invocationId: number;
  targetImpl: EventTargetImpl | null;
}

let cachedPathRealm: Realm | undefined;
let cachedPathTargetId = 0;
let cachedPathTreeVersion = -1;
let cachedPathListenerVersion = -1;
let cachedPathAnyCapture = false;
let cachedPathLen = 0;
const cachedPathSlots: CachedPathSlot[] = [];
let pathCacheClearScheduled = false;

const clearPathCache = (): void => {
  cachedPathRealm = undefined;
  cachedPathTargetId = 0;
  cachedPathTreeVersion = -1;
  cachedPathListenerVersion = -1;
  cachedPathAnyCapture = false;
  for (let i = 0; i < cachedPathLen; i++) {
    const slot = cachedPathSlots[i];
    if (slot !== undefined) {
      slot.invocationTarget = EMPTY_TARGET;
      slot.invocationId = 0;
      slot.targetImpl = null;
    }
  }
  cachedPathLen = 0;
  pathCacheClearScheduled = false;
};

const syncNodeListenerFlags = (target: EventTargetImpl): void => {
  listenerVersion++;
  if (!NodeImpl.isNode(target)) {
    return;
  }
  const id = NodeImpl.id(target);
  if (id === 0) {
    return;
  }
  const hasCapture = EventTargetImpl.captureCount(target) > 0;
  let hasAny = hasCapture;
  if (!hasAny) {
    const map = EventTargetImpl.peekListeners(target);
    if (map !== undefined) {
      for (const list of map.values()) {
        if (list.length > 0) {
          hasAny = true;
          break;
        }
      }
    }
  }
  const kind = read(id, NodeField.KIND);
  const next =
    (kind & ~(NodeFlag.HAS_LISTENERS | NodeFlag.HAS_CAPTURE)) |
    (hasAny ? NodeFlag.HAS_LISTENERS : 0) |
    (hasCapture ? NodeFlag.HAS_CAPTURE : 0);
  if (next !== kind) {
    write(id, NodeField.KIND, next);
  }
};

const entryTarget = (entry: PathEntry): object =>
  entry.invocationId !== 0 ? wrap(entry.invocationId)! : entry.invocationTarget;

const pushPooledEntry = (
  path: PathEntry[],
  index: number,
  usePool: boolean,
  invocationTarget: object,
  invocationId: number,
  targetImpl: EventTargetImpl | null,
  shadowAdjustedTarget: object | null,
  effectiveTarget: object | null,
): void => {
  if (usePool) {
    let entry = pooledEntries[index];
    if (entry === undefined) {
      entry = {
        invocationTarget,
        invocationId,
        targetImpl,
        inShadowTree: false,
        shadowAdjustedTarget,
        effectiveTarget,
        relatedTarget: null,
        rootOfClosedTree: false,
        slotInClosedTree: false,
      };
      pooledEntries[index] = entry;
    } else {
      entry.invocationTarget = invocationTarget;
      entry.invocationId = invocationId;
      entry.targetImpl = targetImpl;
      entry.shadowAdjustedTarget = shadowAdjustedTarget;
      entry.effectiveTarget = effectiveTarget;
    }
    path[index] = entry;
  } else {
    path.push({
      invocationTarget,
      invocationId,
      targetImpl,
      inShadowTree: false,
      shadowAdjustedTarget,
      effectiveTarget,
      relatedTarget: null,
      rootOfClosedTree: false,
      slotInClosedTree: false,
    });
  }
};

export const createEvent = (
  R: Realm,
  iface: number,
  type: string,
  init: Record<string, unknown>,
  newTarget?: AnyConstructor,
  trusted = false,
): object => {
  const state: EventState = {
    type,
    init,
    target: null,
    relatedTarget:
      ((iface === IFACE.InterestEvent ? init.source : init.relatedTarget) as object | null | undefined) ?? null,
    currentTarget: null,
    phase: EventPhase.NONE,
    flags: EventFlag.INITIALIZED,
    trusted,
    timeStamp: now(R),
    path: EMPTY_PATH,
    realm: R,
  };
  return create1(R, iface, EventImpl, state, newTarget);
};

const eventConstructor =
  (iface: number) =>
  (R: Realm, newTarget: AnyConstructor, type: string, init: Record<string, unknown>): object =>
    createEvent(R, iface, type, init, newTarget);

const DEFAULT_LISTENER_FLAGS = { capture: false, passive: null, once: false, signal: null } as const;
const CAPTURE_LISTENER_FLAGS = { capture: true, passive: null, once: false, signal: null } as const;

const listenerFlags = (
  options: unknown,
): { capture: boolean; passive: boolean | null; once: boolean; signal: unknown } => {
  if (typeof options === 'boolean') {
    return options ? CAPTURE_LISTENER_FLAGS : DEFAULT_LISTENER_FLAGS;
  }
  if (options === undefined || options === null) {
    return DEFAULT_LISTENER_FLAGS;
  }
  const dictionary = options as Record<string, unknown>;
  return {
    capture: dictionary.capture === true,
    passive: dictionary.passive === undefined ? null : dictionary.passive === true,
    once: dictionary.once === true,
    signal: dictionary.signal ?? null,
  };
};

const defaultPassive = (target: EventTargetImpl, type: string): boolean => {
  if (type !== 'touchstart' && type !== 'touchmove' && type !== 'wheel' && type !== 'mousewheel') {
    return false;
  }
  if (target instanceof WindowImpl) {
    return true;
  }
  if (!NodeImpl.isNode(target)) {
    return false;
  }
  const id = NodeImpl.id(target);
  const kind = read(id, NodeField.KIND) & 0xf;
  if (kind === NodeType.DOCUMENT) {
    return true;
  }
  return hooks.isRootOrBody(id);
};

const noteChangeListeners = (target: EventTargetImpl, type: string, added = false): void => {
  if (type === 'load' && added && target instanceof WindowImpl) {
    hooks.loadListenerAdded(target);
    return;
  }
  if (type === 'message' && Platform.iface(target) === IFACE.BroadcastChannel) {
    hooks.channelListenersChanged(target);
    return;
  }
  if (type !== 'change') {
    return;
  }
  const iface = Platform.iface(target);
  if (iface === IFACE.MediaQueryList) {
    hooks.mediaListenersChanged(target);
  } else if (iface === IFACE.ContainerQueryList) {
    hooks.containerListenersChanged(target);
  }
};

export const addEventListener = (
  R: Realm,
  target: EventTargetImpl,
  type: string,
  callback: object | null,
  options: unknown,
): void => {
  ensureAttributeHandler(R, target, type);
  const flags = listenerFlags(options);
  const signal = flags.signal === null ? null : resolveAbortSignal(R, flags.signal as object);
  if (signal !== null && abortState(signal).aborted) {
    return;
  }
  if (callback === null) {
    return;
  }
  const listeners = EventTargetImpl.listeners(target);
  let list = listeners.get(type);
  if (list === undefined) {
    list = [];
    listeners.set(type, list);
  }
  if (list.some((listener) => listener.callback === callback && listener.capture === flags.capture)) {
    return;
  }
  const listener: Listener = {
    type,
    callback,
    capture: flags.capture,
    passive: flags.passive ?? defaultPassive(target, type),
    once: flags.once,
    removed: false,
  };
  list.push(listener);
  if (flags.capture) {
    EventTargetImpl.adjustCapture(target, 1);
  }
  listenerVersion++;
  if (NodeImpl.isNode(target)) {
    const id = NodeImpl.id(target);
    if (id !== 0) {
      const flag = flags.capture ? NodeFlag.HAS_LISTENERS | NodeFlag.HAS_CAPTURE : NodeFlag.HAS_LISTENERS;
      const kind = read(id, NodeField.KIND);
      if ((kind & flag) !== flag) {
        write(id, NodeField.KIND, kind | flag);
      }
    }
  }
  if (signal !== null) {
    const algorithm = (): void => removeListener(target, listener);
    listenerAborts.set(listener, [signal, algorithm]);
    addAbortAlgorithm(signal, algorithm);
  }
  if (type === 'abort' && Platform.iface(target) === IFACE.AbortSignal) {
    holdDependent(target as AbortSignalImpl);
  }
  noteChangeListeners(target, type, true);
};

const listenerAborts = new WeakMap<Listener, [AbortSignalImpl, () => void]>();

const forgetListener = (listener: Listener): void => {
  listener.removed = true;
  const abort = listenerAborts.get(listener);
  if (abort !== undefined) {
    listenerAborts.delete(listener);
    removeAbortAlgorithm(abort[0], abort[1]);
  }
};

export const removeListener = (target: EventTargetImpl, listener: Listener): void => {
  const wasRemoved = listener.removed;
  forgetListener(listener);
  if (!wasRemoved && listener.capture) {
    EventTargetImpl.adjustCapture(target, -1);
  }
  const list = EventTargetImpl.peekListeners(target)?.get(listener.type);
  if (list !== undefined) {
    const index = list.indexOf(listener);
    if (index !== -1) {
      list.splice(index, 1);
    }
  }
  syncNodeListenerFlags(target);
  if (listener.type === 'abort' && Platform.iface(target) === IFACE.AbortSignal) {
    holdDependent(target as AbortSignalImpl);
  }
  noteChangeListeners(target, listener.type);
};

export const removeEventListener = (
  target: EventTargetImpl,
  type: string,
  callback: object | null,
  options: unknown,
): void => {
  const capture =
    typeof options === 'boolean'
      ? options
      : options !== null && typeof options === 'object' && (options as { capture?: boolean }).capture === true;
  const list = EventTargetImpl.peekListeners(target)?.get(type);
  if (list === undefined || callback === null) {
    return;
  }
  const listener = list.find((item) => item.callback === callback && item.capture === capture);
  if (listener !== undefined) {
    removeListener(target, listener);
  }
};

export const objectOf = (target: EventTargetImpl): object =>
  NodeImpl.isNode(target)
    ? (peekWrapper(NodeImpl.id(target)) ?? proxyOf(target))
    : target instanceof WindowImpl
      ? windowObject(target)
      : proxyOf(target);

export const windowObject = (window: WindowImpl): object =>
  (EventTargetStateImpl.state(window).global as object | undefined) ?? window;

const targetOf = (value: object): EventTargetImpl | null => {
  const target = Platform.unwrap(value);
  return target !== null && EventTargetImpl.isEventTarget(target) ? target : null;
};

const isNodeObject = (value: object | null): boolean => {
  if (value === null) {
    return false;
  }
  const target = Platform.unwrap(value);
  return target !== null && NodeImpl.isNode(target);
};

const parentOf = (target: object, event: EventState): object | null => {
  const impl = Platform.unwrap(target);
  if (impl === null) {
    return null;
  }
  if (impl instanceof WindowImpl) {
    return null;
  }
  if (!NodeImpl.isNode(impl)) {
    return null;
  }
  const id = NodeImpl.id(impl);
  if (id === 0) {
    return null;
  }
  const slot = hooks.assignedSlot(id);
  if (slot !== 0) {
    return wrap(slot);
  }
  const kind = read(id, NodeField.KIND) & 0xf;
  if (kind === NodeType.DOCUMENT) {
    if (event.type === 'load') {
      return null;
    }
    const realm = realmOfNode(id);
    return realm.document === id && realm.window !== undefined ? windowObject(realm.window) : null;
  }
  if (isShadowRootId(id)) {
    const first = event.path[0];
    const host = hooks.shadowHost(id);
    if (
      !event.init.composed &&
      first !== undefined &&
      isNodeObject(first.invocationTarget) &&
      rootOf(nodeId(first.invocationTarget)) === id
    ) {
      return null;
    }
    return wrap(host);
  }
  return wrap(read(id, NodeField.PARENT));
};

export const retarget = (a: object | null, b: object | null): object | null => {
  const id = a === null ? 0 : nodeId(a);
  return id === 0 ? a : wrap(retargetNode(id, b === null ? 0 : nodeId(b)));
};

const inShadowTree = (value: object): boolean =>
  isNodeObject(value) && hooks.anyShadowRoots() && isShadowRootId(rootOf(nodeId(value)));

const appendToPath = (
  event: EventState,
  invocationTarget: object,
  shadowAdjustedTarget: object | null,
  effectiveTarget: object | null,
  relatedTarget: object | null,
  slotInClosedTree: boolean,
  anyShadows: boolean,
  targetImpl?: EventTargetImpl | null,
): void => {
  let inShadowTree = false;
  let rootOfClosedTree = false;
  if (anyShadows) {
    const impl = targetImpl !== undefined ? targetImpl : Platform.unwrap(invocationTarget);
    const id = impl !== null && NodeImpl.isNode(impl) ? NodeImpl.id(impl) : 0;
    if (id !== 0) {
      inShadowTree = isShadowRootId(rootOf(id));
      rootOfClosedTree = isShadowRootId(id) && hooks.shadowMode(id) === 'closed';
    }
  }
  event.path.push({
    invocationTarget,
    invocationId: 0,
    targetImpl,
    inShadowTree,
    shadowAdjustedTarget,
    effectiveTarget,
    relatedTarget,
    rootOfClosedTree,
    slotInClosedTree,
  });
};

const hasActivationBehavior = (value: object): boolean =>
  isNodeObject(value) && hooks.hasActivationBehavior(nodeId(value));

const BLOCKED_BY_DISABLED = new Set(['mousedown', 'mouseup', 'click', 'dblclick']);

const isDisabledFormControl = (value: object): boolean =>
  isNodeObject(value) && hooks.disabledFormControl(nodeId(value));

export const dispatch = (
  R: Realm,
  event: Platform,
  target: object,
  legacyTargetOverride = false,
  knownTargetImpl?: EventTargetImpl,
): boolean => {
  const state = eventState(event);
  state.flags |= EventFlag.DISPATCH;
  const anyShadows = hooks.anyShadowRoots();
  const iface = Platform.iface(event);
  const mouse = iface >= IFACE.MouseEvent && iface < END[IFACE.MouseEvent];
  const stopAtDisabled = state.trusted && mouse && BLOCKED_BY_DISABLED.has(state.type);
  const isActivationEvent = state.type === 'click' && mouse;
  let path = state.path;

  if (!anyShadows && state.relatedTarget === null && !stopAtDisabled && !isActivationEvent && !legacyTargetOverride) {
    const targetImpl = knownTargetImpl ?? targetOf(target);
    if (targetImpl !== null && NodeImpl.isNode(targetImpl)) {
      const id = NodeImpl.id(targetImpl);
      if (id !== 0) {
        const usePool = dispatchDepth === 0;
        const fastPath = usePool ? pooledPath : [];
        if (usePool) {
          fastPath.length = 0;
        }
        state.path = fastPath;
        dispatchDepth++;
        try {
          const lazyWrap = !state.realm.runScripts;
          const startTree = treeVersion();
          const startListeners = listenerVersion;
          let anyCapture = false;
          let pathLen = 0;
          if (
            usePool &&
            lazyWrap &&
            state.type !== 'load' &&
            cachedPathRealm === R &&
            cachedPathTargetId === id &&
            cachedPathTreeVersion === startTree &&
            cachedPathListenerVersion === startListeners
          ) {
            anyCapture = cachedPathAnyCapture;
            pathLen = cachedPathLen;
            for (let i = 0; i < pathLen; i++) {
              const slot = cachedPathSlots[i];
              pushPooledEntry(
                fastPath,
                i,
                true,
                slot.invocationTarget,
                slot.invocationId,
                slot.targetImpl,
                i === 0 ? target : null,
                target,
              );
            }
          } else {
            anyCapture = EventTargetImpl.captureCount(targetImpl) > 0;
            pushPooledEntry(fastPath, pathLen++, usePool, target, 0, targetImpl, target, target);
            let currentId = id;
            for (
              let nextId = read(currentId, NodeField.PARENT);
              nextId !== 0;
              nextId = read(currentId, NodeField.PARENT)
            ) {
              const nextKind = read(nextId, NodeField.KIND);
              if (
                lazyWrap &&
                ((nextKind & NodeFlag.WRAPPED) === 0 ||
                  (nextKind & (NodeFlag.HAS_LISTENERS | NodeFlag.HAS_CAPTURE)) === 0)
              ) {
                pushPooledEntry(fastPath, pathLen++, usePool, EMPTY_TARGET, nextId, null, null, target);
              } else {
                const wrapped = wrap(nextId)!;
                const impl = Platform.unwrap(wrapped) as EventTargetImpl | null;
                if (impl !== null && EventTargetImpl.captureCount(impl) > 0) {
                  anyCapture = true;
                }
                pushPooledEntry(fastPath, pathLen++, usePool, wrapped, 0, impl, null, target);
              }
              currentId = nextId;
            }
            if ((read(currentId, NodeField.KIND) & 0xf) === NodeType.DOCUMENT && state.type !== 'load') {
              const realm = realmOfNode(currentId);
              if (realm.document === currentId && realm.window !== undefined) {
                if (EventTargetImpl.captureCount(realm.window) > 0) {
                  anyCapture = true;
                }
                pushPooledEntry(
                  fastPath,
                  pathLen++,
                  usePool,
                  windowObject(realm.window),
                  0,
                  realm.window,
                  null,
                  target,
                );
              }
            }
            if (usePool && lazyWrap && state.type !== 'load') {
              cachedPathRealm = R;
              cachedPathTargetId = id;
              cachedPathTreeVersion = startTree;
              cachedPathListenerVersion = startListeners;
              cachedPathAnyCapture = anyCapture;
              cachedPathLen = pathLen;
              for (let i = 0; i < pathLen; i++) {
                const entry = fastPath[i];
                let slot = cachedPathSlots[i];
                if (slot === undefined) {
                  slot = {
                    invocationTarget: entry.invocationTarget,
                    invocationId: entry.invocationId,
                    targetImpl: entry.targetImpl ?? null,
                  };
                  cachedPathSlots[i] = slot;
                } else {
                  slot.invocationTarget = entry.invocationTarget;
                  slot.invocationId = entry.invocationId;
                  slot.targetImpl = entry.targetImpl ?? null;
                }
              }
              if (!pathCacheClearScheduled) {
                pathCacheClearScheduled = true;
                queueMicrotask(clearPathCache);
              }
            }
          }
          const bubbles = state.init.bubbles === true;
          const windowImpl = R.window;
          const windowState = windowImpl === undefined ? undefined : EventTargetStateImpl.state(windowImpl);
          const fastRealm =
            !hasMultiRealms() &&
            R.frame === undefined &&
            windowState !== undefined &&
            !windowState.closed &&
            ownerDocumentOf(id) === R.document;
          const activeDoc = fastRealm
            ? R.document
            : !hasIsolatedRealms() && R.frame === undefined && windowState !== undefined && !windowState.closed
              ? R.document
              : 0;
          if (anyCapture) {
            for (let i = pathLen - 1; i >= 0; i--) {
              state.phase =
                fastPath[i].shadowAdjustedTarget !== null ? EventPhase.AT_TARGET : EventPhase.CAPTURING_PHASE;
              invoke(state, event, i, 'capturing', activeDoc);
            }
          }
          if (fastRealm && lazyWrap && windowState !== undefined) {
            const eventObject = proxyOf(event);
            const type = state.type;
            const trusted = state.trusted;
            const limit = bubbles ? pathLen : 1;
            state.target = target;
            state.relatedTarget = null;
            const prevEvent = windowState.currentEvent;
            windowState.currentEvent = eventObject;
            incumbents.push(R);
            try {
              for (let i = 0; i < limit; i++) {
                const entry = fastPath[i];
                state.phase = entry.shadowAdjustedTarget !== null ? EventPhase.AT_TARGET : EventPhase.BUBBLING_PHASE;
                if ((state.flags & EventFlag.STOP) !== 0) {
                  continue;
                }
                const impl = entry.targetImpl;
                if (impl === undefined || impl === null) {
                  continue;
                }
                const list = EventTargetImpl.peekListeners(impl)?.get(type);
                if (list === undefined || list.length === 0) {
                  if (trusted && LEGACY_TYPES[type] !== undefined) {
                    state.currentTarget = entryTarget(entry);
                    invoke(state, event, i, 'bubbling', activeDoc);
                  }
                  continue;
                }
                state.currentTarget = entry.invocationTarget;
                if (list.length === 1) {
                  const listener = list[0];
                  if (
                    !listener.removed &&
                    !listener.capture &&
                    !listener.once &&
                    !listener.passive &&
                    !windowState.closed &&
                    treeVersion() === startTree &&
                    typeof listener.callback === 'function'
                  ) {
                    try {
                      callWith1(listener.callback as Callable, entry.invocationTarget, eventObject);
                    } catch (error) {
                      reportException(R, error);
                    }
                    continue;
                  }
                }
                invoke(state, event, i, 'bubbling', activeDoc);
              }
            } finally {
              incumbents.pop();
              windowState.currentEvent = prevEvent;
            }
          } else {
            for (let i = 0; i < pathLen; i++) {
              if (fastPath[i].shadowAdjustedTarget !== null) {
                state.phase = EventPhase.AT_TARGET;
              } else {
                if (!bubbles) {
                  continue;
                }
                state.phase = EventPhase.BUBBLING_PHASE;
              }
              invoke(state, event, i, 'bubbling', activeDoc);
            }
          }
          return (state.flags & EventFlag.CANCELED) === 0;
        } finally {
          dispatchDepth--;
          state.phase = EventPhase.NONE;
          state.currentTarget = null;
          if (usePool) {
            for (let i = 0; i < fastPath.length; i++) {
              const entry = fastPath[i];
              entry.invocationTarget = EMPTY_TARGET;
              entry.invocationId = 0;
              entry.targetImpl = null;
              entry.shadowAdjustedTarget = null;
              entry.effectiveTarget = null;
            }
            fastPath.length = 0;
          }
          state.path = EMPTY_PATH;
          state.flags &= ~(EventFlag.DISPATCH | EventFlag.STOP | EventFlag.STOP_IMMEDIATE);
        }
      }
    }
  }

  if (path === EMPTY_PATH) {
    path = [];
    state.path = path;
  }

  const targetOverride = legacyTargetOverride ? hooks.windowDocument(target) : target;
  let activationTarget: object | null = null;
  let relatedTarget = anyShadows ? retarget(state.relatedTarget, target) : state.relatedTarget;
  let clearTargets = false;
  if (
    (target !== relatedTarget || target === state.relatedTarget || iface === IFACE.InterestEvent) &&
    !(stopAtDisabled && isDisabledFormControl(target))
  ) {
    if (isActivationEvent && hasActivationBehavior(target)) {
      activationTarget = target;
    }
    let effectiveTarget: object | null = targetOverride;
    appendToPath(state, target, targetOverride, effectiveTarget, relatedTarget, false, anyShadows);
    let slottable: object | null =
      anyShadows && isNodeObject(target) && hooks.assignedSlot(nodeId(target)) !== 0 ? target : null;
    let slotInClosedTree = false;
    let parent = parentOf(target, state);
    let currentTarget = target;
    while (parent !== null) {
      if (stopAtDisabled && isDisabledFormControl(parent)) {
        break;
      }
      if (slottable !== null) {
        slottable = null;
        const parentId = isNodeObject(parent) ? nodeId(parent) : 0;
        const root = parentId === 0 ? 0 : rootOf(parentId);
        if (root !== 0 && isShadowRootId(root) && hooks.shadowMode(root) === 'closed') {
          slotInClosedTree = true;
        }
      }
      if (anyShadows && isNodeObject(parent) && hooks.assignedSlot(nodeId(parent)) !== 0) {
        slottable = parent;
      }
      relatedTarget = anyShadows ? retarget(state.relatedTarget, parent) : state.relatedTarget;
      const parentImpl = Platform.unwrap(parent);
      if (
        parentImpl instanceof WindowImpl ||
        (isNodeObject(parent) &&
          isNodeObject(currentTarget) &&
          (!anyShadows || isShadowIncludingInclusiveAncestor(rootOf(nodeId(currentTarget)), nodeId(parent))))
      ) {
        if (isActivationEvent && state.init.bubbles && activationTarget === null && hasActivationBehavior(parent)) {
          activationTarget = parent;
        }
        appendToPath(state, parent, null, effectiveTarget, relatedTarget, slotInClosedTree, anyShadows);
      } else if (parent === relatedTarget) {
        parent = null;
      } else {
        currentTarget = parent;
        effectiveTarget = currentTarget;
        if (isActivationEvent && activationTarget === null && hasActivationBehavior(currentTarget)) {
          activationTarget = currentTarget;
        }
        appendToPath(state, parent, currentTarget, effectiveTarget, relatedTarget, slotInClosedTree, anyShadows);
      }
      if (parent !== null) {
        parent = parentOf(parent, state);
      }
      slotInClosedTree = false;
    }
    let clearStruct: PathEntry | undefined;
    for (let i = path.length - 1; i >= 0; i--) {
      if (path[i].shadowAdjustedTarget !== null) {
        clearStruct = path[i];
        break;
      }
    }
    if (clearStruct !== undefined) {
      clearTargets =
        (clearStruct.shadowAdjustedTarget !== null && anyShadows && inShadowTree(clearStruct.shadowAdjustedTarget)) ||
        (clearStruct.relatedTarget !== null && anyShadows && inShadowTree(clearStruct.relatedTarget));
    }
    let preActivation: unknown;
    if (activationTarget !== null) {
      preActivation = hooks.legacyPreActivation(R, nodeId(activationTarget), event);
    }
    let activationCandidates: object[] | undefined;
    if (isActivationEvent) {
      activationCandidates = [];
      for (const entry of path) {
        if (state.init.bubbles || entry.shadowAdjustedTarget !== null) {
          activationCandidates.push(entry.invocationTarget);
        }
      }
    }
    for (let i = path.length - 1; i >= 0; i--) {
      const entry = path[i];
      state.phase = entry.shadowAdjustedTarget !== null ? EventPhase.AT_TARGET : EventPhase.CAPTURING_PHASE;
      invoke(state, event, i, 'capturing');
    }
    for (let i = 0; i < path.length; i++) {
      const entry = path[i];
      if (entry.shadowAdjustedTarget !== null) {
        state.phase = EventPhase.AT_TARGET;
      } else {
        if (!state.init.bubbles) {
          continue;
        }
        state.phase = EventPhase.BUBBLING_PHASE;
      }
      invoke(state, event, i, 'bubbling');
    }
    state.phase = EventPhase.NONE;
    state.currentTarget = null;
    path.length = 0;
    state.path = EMPTY_PATH;
    state.flags &= ~(EventFlag.DISPATCH | EventFlag.STOP | EventFlag.STOP_IMMEDIATE);
    if (clearTargets) {
      state.target = null;
      state.relatedTarget = null;
    }
    if ((state.flags & EventFlag.CANCELED) !== 0) {
      if (activationTarget !== null) {
        hooks.legacyCanceledActivation(R, nodeId(activationTarget), event, preActivation);
      }
    } else if (activationCandidates !== undefined) {
      for (const candidate of activationCandidates) {
        if (hasActivationBehavior(candidate) && hooks.activationBehavior(R, nodeId(candidate), event, target)) {
          break;
        }
      }
    }
    return (state.flags & EventFlag.CANCELED) === 0;
  }
  state.phase = EventPhase.NONE;
  state.currentTarget = null;
  path.length = 0;
  state.path = EMPTY_PATH;
  state.flags &= ~(EventFlag.DISPATCH | EventFlag.STOP | EventFlag.STOP_IMMEDIATE);
  return (state.flags & EventFlag.CANCELED) === 0;
};

const invoke = (
  state: EventState,
  event: Platform,
  index: number,
  phase: 'capturing' | 'bubbling',
  activeDoc = 0,
): void => {
  const entry = state.path[index];
  state.target = entry.effectiveTarget;
  state.relatedTarget = entry.relatedTarget;
  if (state.flags & EventFlag.STOP) {
    return;
  }
  state.currentTarget = entry.invocationId !== 0 ? entryTarget(entry) : entry.invocationTarget;
  const target = entry.targetImpl !== undefined ? entry.targetImpl : (entry.targetImpl = targetOf(state.currentTarget));
  if (target === null) {
    return;
  }
  if (state.realm.runScripts) {
    ensureAttributeHandler(state.realm, target, state.type);
  }
  const list = EventTargetImpl.peekListeners(target)?.get(state.type);
  if (list !== undefined && list.length > 0) {
    const handled =
      list.length === 1
        ? invokeSingle(state, event, target, list[0], phase, entry.inShadowTree, activeDoc)
        : innerInvoke(state, event, target, list.slice(), phase, entry.inShadowTree, activeDoc);
    if (handled) {
      return;
    }
  }
  if (!state.trusted) {
    return;
  }
  const legacy = LEGACY_TYPES[state.type];
  if (legacy === undefined) {
    return;
  }
  if (state.realm.runScripts) {
    ensureAttributeHandler(state.realm, target, legacy);
  }
  const legacyList = EventTargetImpl.peekListeners(target)?.get(legacy);
  if (legacyList === undefined || legacyList.length === 0) {
    return;
  }
  const original = state.type;
  state.type = legacy;
  if (legacyList.length === 1) {
    invokeSingle(state, event, target, legacyList[0], phase, entry.inShadowTree, activeDoc);
  } else {
    innerInvoke(state, event, target, legacyList.slice(), phase, entry.inShadowTree, activeDoc);
  }
  state.type = original;
};

const LEGACY_TYPES: Record<string, string> = {
  animationend: 'webkitAnimationEnd',
  animationiteration: 'webkitAnimationIteration',
  animationstart: 'webkitAnimationStart',
  transitionend: 'webkitTransitionEnd',
};

const HANDLER_TYPES: Record<string, string> = {
  webkitanimationend: 'webkitAnimationEnd',
  webkitanimationiteration: 'webkitAnimationIteration',
  webkitanimationstart: 'webkitAnimationStart',
  webkittransitionend: 'webkitTransitionEnd',
};

export const callbackRealm = (callback: object): Realm | undefined => {
  if (!hasIsolatedRealms()) {
    return undefined;
  }
  const proxied = proxyRealms.get(callback);
  if (proxied !== undefined) {
    return proxied;
  }
  try {
    for (let proto = getPrototypeOf(callback); proto !== null; proto = getPrototypeOf(proto)) {
      const realm = realmsByPrototype.get(proto);
      if (realm !== undefined) {
        return realm;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
};

const inactiveWindow = (realm: Realm | undefined): boolean => {
  for (let current = realm; current?.window !== undefined; current = current.frame?.parent) {
    if (
      EventTargetStateImpl.state(current.window).closed ||
      (current.frame !== undefined && current.frame.parent.document !== ownerDocumentOf(current.frame.element))
    ) {
      return true;
    }
  }
  return false;
};

export const fromInactiveWindow = (callback: unknown): boolean => {
  if (!hasIsolatedRealms() || (typeof callback !== 'object' && typeof callback !== 'function') || callback === null) {
    return false;
  }
  return inactiveWindow(callbackRealm(callback));
};

const targetInInactiveWindow = (target: object, eventRealm: Realm, impl: EventTargetImpl | null): boolean => {
  if (
    !hasIsolatedRealms() &&
    eventRealm.frame === undefined &&
    eventRealm.window !== undefined &&
    !EventTargetStateImpl.state(eventRealm.window).closed &&
    impl !== null &&
    NodeImpl.isNode(impl) &&
    ownerDocumentOf(NodeImpl.id(impl)) === eventRealm.document
  ) {
    return false;
  }
  if (impl === null || !NodeImpl.isNode(impl)) {
    return inactiveWindow(callbackRealm(target));
  }
  const document = ownerDocumentOf(NodeImpl.id(impl));
  const realm = realmOfNode(document);
  return (documentState(document).browsingContext && realm.document !== document) || inactiveWindow(realm);
};

let activeRealms = 0;

export const noteRealmOpened = (): { closed: boolean } => {
  activeRealms++;
  return { closed: false };
};

export const noteRealmClosed = (token: { closed: boolean } | undefined): void => {
  if (token !== undefined && !token.closed) {
    token.closed = true;
    activeRealms--;
  }
};

const hasMultiRealms = (): boolean => activeRealms > 1 || hasIsolatedRealms();

const fnCall = protoMethod(Function.prototype, 'call');
const fnBind = protoMethod(Function.prototype, 'bind');
const callWith1 = applyCallable(fnBind, fnCall, [fnCall]) as (fn: Callable, thisArg: unknown, arg: unknown) => unknown;

const invokeListener = (
  state: EventState,
  eventObject: object,
  target: EventTargetImpl,
  listener: Listener,
  invocationTargetInShadowTree: boolean,
  activeDoc = 0,
): void => {
  if (listener.once) {
    removeListener(target, listener);
  }
  if (
    activeDoc === 0 ||
    state.realm.document !== activeDoc ||
    state.realm.window === undefined ||
    EventTargetStateImpl.state(state.realm.window).closed ||
    (target !== state.realm.window && (!NodeImpl.isNode(target) || ownerDocumentOf(NodeImpl.id(target)) !== activeDoc))
  ) {
    if (targetInInactiveWindow(state.currentTarget as object, state.realm, target)) {
      return;
    }
  }
  const isolated = hasIsolatedRealms();
  const cbRealm = isolated ? callbackRealm(listener.callback) : undefined;
  if (cbRealm !== undefined && inactiveWindow(cbRealm)) {
    return;
  }
  const realm = cbRealm ?? state.realm;
  const window = realm.window;
  const windowState = window === undefined ? undefined : EventTargetStateImpl.state(window);
  const currentEvent = windowState?.currentEvent;
  if (windowState !== undefined && !invocationTargetInShadowTree) {
    windowState.currentEvent = eventObject;
  }
  if (listener.passive) {
    state.flags |= EventFlag.PASSIVE;
  }
  try {
    callListener(state.realm, listener.callback, state.currentTarget, eventObject, cbRealm);
  } catch (error) {
    reportException(realm, error);
  }
  state.flags &= ~EventFlag.PASSIVE;
  if (windowState !== undefined) {
    windowState.currentEvent = currentEvent;
  }
};

const invokeSingle = (
  state: EventState,
  event: Platform,
  target: EventTargetImpl,
  listener: Listener,
  phase: 'capturing' | 'bubbling',
  invocationTargetInShadowTree: boolean,
  activeDoc = 0,
): boolean => {
  if (listener.removed) {
    return false;
  }
  if ((phase === 'capturing' && !listener.capture) || (phase === 'bubbling' && listener.capture)) {
    return true;
  }
  invokeListener(state, proxyOf(event), target, listener, invocationTargetInShadowTree, activeDoc);
  return true;
};

const innerInvoke = (
  state: EventState,
  event: Platform,
  target: EventTargetImpl,
  listeners: Listener[],
  phase: 'capturing' | 'bubbling',
  invocationTargetInShadowTree: boolean,
  activeDoc = 0,
): boolean => {
  let found = false;
  const eventObject = proxyOf(event);
  for (const listener of listeners) {
    if (listener.removed) {
      continue;
    }
    found = true;
    if ((phase === 'capturing' && !listener.capture) || (phase === 'bubbling' && listener.capture)) {
      continue;
    }
    invokeListener(state, eventObject, target, listener, invocationTargetInShadowTree, activeDoc);
    if (state.flags & EventFlag.STOP_IMMEDIATE) {
      break;
    }
  }
  return found;
};

const incumbents: Realm[] = [];
const incumbentJobs = new AsyncLocalStorage<Realm>();

export const withIncumbent = <T>(R: Realm | undefined, steps: () => T): T => {
  if (R === undefined) {
    return steps();
  }
  incumbents.push(R);
  try {
    return hasMultiRealms() ? incumbentJobs.run(R, steps) : steps();
  } finally {
    incumbents.pop();
  }
};

export const incumbentRealm = (fallback: Realm): Realm => incumbents.at(-1) ?? incumbentJobs.getStore() ?? fallback;

const callListener = (
  R: Realm,
  callback: object,
  thisArg: unknown,
  eventObject: object,
  cbRealm: Realm | undefined,
): unknown => {
  const realm = cbRealm ?? R;
  if (isCallable(callback)) {
    if (!hasMultiRealms()) {
      incumbents.push(realm);
      try {
        return callWith1(callback, thisArg, eventObject);
      } finally {
        incumbents.pop();
      }
    }
    return withIncumbent(realm, (): unknown => realm.intrinsics.Reflect.apply(callback, thisArg, [eventObject]));
  }
  const method: unknown = realm.intrinsics.Reflect.get(callback, 'handleEvent');
  if (!isCallable(method)) {
    throw typeError(R, 'handleEvent is not a function.');
  }
  return withIncumbent(callbackRealm(method) ?? realm, (): unknown =>
    realm.intrinsics.Reflect.apply(method, callback, [eventObject]),
  );
};

export const callUserObject = (
  R: Realm,
  callback: object,
  operation: string,
  thisArg: unknown,
  args: unknown[],
): unknown => {
  const realm = callbackRealm(callback) ?? R;
  if (isCallable(callback)) {
    return withIncumbent(realm, (): unknown => realm.intrinsics.Reflect.apply(callback, thisArg, args));
  }
  const method: unknown = realm.intrinsics.Reflect.get(callback, operation);
  if (!isCallable(method)) {
    throw typeError(realm, `${operation} is not a function.`);
  }
  return withIncumbent(callbackRealm(method) ?? realm, (): unknown =>
    realm.intrinsics.Reflect.apply(method, callback, args),
  );
};

export const reportException = (R: Realm, error: unknown, muted = false): void => {
  hooks.reportException(R, error, muted);
};

const outstandingRejections = new WeakMap<Promise<unknown>, unknown>();
let trackingRejections = false;

const rejectionRealm = (promise: Promise<unknown>): Realm | undefined => {
  const R = callbackRealm(promise);
  return R?.window !== undefined && !EventTargetStateImpl.state(R.window).closed ? R : undefined;
};

const nodeThrowsOnUnhandled = (): boolean =>
  ![...process.execArgv, ...(process.env.NODE_OPTIONS ?? '').split(/\s+/)].some(
    (arg) => arg.startsWith('--unhandled-rejections') && arg !== '--unhandled-rejections=throw',
  );

export const trackRejections = (): void => {
  if (trackingRejections) {
    return;
  }
  trackingRejections = true;
  process.on('unhandledRejection', (reason, promise) => {
    const R = rejectionRealm(promise);
    if (R === undefined) {
      if (
        callbackRealm(promise)?.window === undefined &&
        process.listenerCount('unhandledRejection') === 1 &&
        nodeThrowsOnUnhandled()
      ) {
        throw reason;
      }
      return;
    }
    outstandingRejections.set(promise, reason);
    const init = { cancelable: true, promise, reason };
    if (fire(R, windowObject(R.window!), 'unhandledrejection', init, IFACE.PromiseRejectionEvent)) {
      ((R.global.console as Console | undefined) ?? console).error(reason);
    }
  });
  process.on('rejectionHandled', (promise) => {
    const R = rejectionRealm(promise);
    if (R !== undefined && outstandingRejections.has(promise)) {
      const reason = outstandingRejections.get(promise);
      outstandingRejections.delete(promise);
      hooks.setTimeout(
        R,
        () => fire(R, windowObject(R.window!), 'rejectionhandled', { promise, reason }, IFACE.PromiseRejectionEvent),
        0,
      );
    }
  });
};

export const fire = (
  R: Realm,
  target: object,
  type: string,
  init: Record<string, unknown> = {},
  iface: number = IFACE.Event,
  legacyTargetOverride = false,
): boolean => {
  const event = createEvent(
    R,
    iface,
    type,
    { bubbles: false, cancelable: false, composed: false, ...init },
    undefined,
    true,
  );
  return dispatch(R, Platform.unwrap(event)!, target, legacyTargetOverride);
};

const WINDOW_REFLECTING = new Set([
  'afterprint',
  'beforeprint',
  'beforeunload',
  'blur',
  'error',
  'focus',
  'hashchange',
  'languagechange',
  'load',
  'message',
  'messageerror',
  'offline',
  'online',
  'pagehide',
  'pagereveal',
  'pageshow',
  'pageswap',
  'popstate',
  'rejectionhandled',
  'resize',
  'scroll',
  'storage',
  'unhandledrejection',
  'unload',
]);

class RawHandler {
  readonly body: string;
  readonly element: number;
  readonly type: string;

  constructor(body: string, element: number, type: string) {
    this.body = body;
    this.element = element;
    this.type = type;
  }
}

const isBodyElement = (id: number): boolean =>
  isHTMLElement(id) && (elementLocalName(id) === 'body' || elementLocalName(id) === 'frameset');

const eventHandlerOwner = (target: EventTargetImpl, type: string): EventTargetImpl => {
  if (!WINDOW_REFLECTING.has(type) || !NodeImpl.isNode(target)) {
    return target;
  }
  const id = NodeImpl.id(target);
  if (!isBodyElement(id)) {
    return target;
  }
  const realm = realmOfNode(id);
  return realm.window !== undefined && realm.document === ownerDocumentOf(id) ? realm.window : target;
};

const handlerElement = (target: EventTargetImpl, type: string): number => {
  if (target instanceof WindowImpl) {
    const realm = EventTargetStateImpl.state(target).realm;
    return WINDOW_REFLECTING.has(type) && realm.document !== undefined ? bodyOf(realm.document) : 0;
  }
  if (!NodeImpl.isNode(target) || (read(NodeImpl.id(target), NodeField.KIND) & 0xf) !== NodeType.ELEMENT) {
    return 0;
  }
  const id = NodeImpl.id(target);
  return WINDOW_REFLECTING.has(type) && eventHandlerOwner(target, type) !== target ? 0 : id;
};

const scriptingEnabled = (id: number): boolean => {
  const document = ownerDocumentOf(id);
  return realmOfNode(id).runScripts && documentState(document).browsingContext;
};

const ensureAttributeHandler = (R: Realm, target: EventTargetImpl, type: string): void => {
  if (EventTargetImpl.peekHandlers(target)?.has(type) === true) {
    return;
  }
  const element = handlerElement(target, type);
  if (element === 0 || !scriptingEnabled(element)) {
    return;
  }
  const body = getAttributeValue(element, `on${type.toLowerCase()}`);
  if (body !== null) {
    setHandlerValue(R, target, type, new RawHandler(body, element, type));
  }
};

export const attributeHandlerChanged = (R: Realm, id: number, type: string, value: string | null): void => {
  if (!scriptingEnabled(id)) {
    return;
  }
  const element = wrap(id) as Record<string, unknown>;
  if (!(`on${type}` in element)) {
    return;
  }
  setEventHandler(
    R,
    Platform.unwrap(element) as EventTargetImpl,
    type,
    value === null ? null : new RawHandler(value, id, type),
  );
};

const compileHandler = (R: Realm, raw: RawHandler, owner: EventTargetImpl): unknown => {
  const element = wrap(raw.element) as { form?: unknown };
  const document = wrap(ownerDocumentOf(raw.element));
  const parameters =
    raw.type === 'error' && owner instanceof WindowImpl ? 'event, source, lineno, colno, error' : 'event';
  try {
    const factory = realmOfNode(raw.element).evaluate(
      `(function (document, form, element) { with (document) with (form || {}) with (element) return function on${raw.type}(${parameters}) {\n${raw.body}\n} })`,
    ) as (document: unknown, form: unknown, element: unknown) => unknown;
    return factory(document, element.form ?? null, element);
  } catch (error) {
    reportException(R, error);
    return null;
  }
};

export const eraseEventListeners = (target: EventTargetImpl): void => {
  EventTargetImpl.peekHandlers(target)?.clear();
  const listeners = EventTargetImpl.peekListeners(target);
  const hadChange = listeners?.has('change') === true;
  const hadMessage = listeners?.has('message') === true;
  for (const list of listeners?.values() ?? []) {
    for (const listener of list) {
      forgetListener(listener);
    }
  }
  listeners?.clear();
  if (hadChange) {
    noteChangeListeners(target, 'change');
  }
  if (hadMessage) {
    noteChangeListeners(target, 'message');
  }
};

export const getEventHandler = (R: Realm, target: EventTargetImpl, name: string): unknown => {
  const type = HANDLER_TYPES[name] ?? name;
  const owner = eventHandlerOwner(target, type);
  ensureAttributeHandler(R, owner, type);
  const handler = EventTargetImpl.peekHandlers(owner)?.get(type);
  if (handler?.value instanceof RawHandler) {
    handler.value = compileHandler(R, handler.value, owner);
  }
  return handler?.value ?? null;
};

export const setEventHandler = (R: Realm, target: EventTargetImpl, name: string, value: unknown): void => {
  const type = HANDLER_TYPES[name] ?? name;
  const owner = eventHandlerOwner(target, type);
  ensureAttributeHandler(R, owner, type);
  setHandlerValue(R, owner, type, value);
};

const setHandlerValue = (R: Realm, owner: EventTargetImpl, type: string, value: unknown): void => {
  const handlers = EventTargetImpl.handlers(owner);
  const callable = typeof value === 'object' || typeof value === 'function' ? value : null;
  const existing = handlers.get(type);
  if (existing !== undefined) {
    existing.value = callable;
    if (callable === null) {
      if (existing.listener !== undefined) {
        removeListener(owner, existing.listener);
      }
      return;
    }
    if (existing.listener !== undefined && !existing.listener.removed) {
      return;
    }
  } else if (callable === null) {
    return;
  }
  const handler: Handler = existing ?? { value: callable };
  handlers.set(type, handler);
  const callback = function (this: unknown, event: unknown): unknown {
    if (handler.value instanceof RawHandler) {
      handler.value = compileHandler(R, handler.value, owner);
    }
    return runEventHandler(R, handler, this, event);
  };
  addEventListener(R, owner, type, callback, false);
  handler.listener = EventTargetImpl.listeners(owner).get(type)!.at(-1)!;
  hooks.eventHandlerSet(owner, type);
};

const runEventHandler = (R: Realm, handler: Handler, thisArg: unknown, event: unknown): unknown => {
  const callback = handler.value;
  if (!isCallable(callback) || fromInactiveWindow(callback)) {
    return undefined;
  }
  const state = eventState(Platform.unwrap(event as object)!);
  const isErrorEvent = state.type === 'error' && Platform.iface(Platform.unwrap(event as object)!) === IFACE.ErrorEvent;
  let result: unknown;
  if (isErrorEvent && thisArg !== null && Platform.unwrap(thisArg as object) instanceof WindowImpl) {
    const init = state.init;
    result = withIncumbent(callbackRealm(callback), () =>
      applyCallable(callback, thisArg, [init.message, init.filename, init.lineno, init.colno, init.error]),
    );
    if (result === true) {
      state.flags |= EventFlag.CANCELED;
    }
    return undefined;
  }
  result = withIncumbent(callbackRealm(callback), () => applyCallable(callback, thisArg, [event]));
  if (state.type === 'beforeunload') {
    if (result !== undefined && result !== null && state.init.cancelable) {
      state.flags |= EventFlag.CANCELED;
    }
  } else if (result === false) {
    if (state.init.cancelable && (state.flags & EventFlag.PASSIVE) === 0) {
      state.flags |= EventFlag.CANCELED;
    }
  }
  return undefined;
};

const eventGetter = (name: string) => (_: Realm, self: Platform) => {
  const state = eventState(self);
  const value = state.init[name];
  return value === undefined && !(state.trusted && Object.hasOwn(state.init, name)) ? null : value;
};

const EVENT_INTERFACES = [
  'Event',
  'CustomEvent',
  'UIEvent',
  'FocusEvent',
  'MouseEvent',
  'WheelEvent',
  'InputEvent',
  'KeyboardEvent',
  'CompositionEvent',
  'PointerEvent',
  'TouchEvent',
  'DeviceMotionEvent',
  'DeviceOrientationEvent',
  'DragEvent',
  'ErrorEvent',
  'HashChangeEvent',
  'PopStateEvent',
  'PageTransitionEvent',
  'ProgressEvent',
  'PromiseRejectionEvent',
  'StorageEvent',
  'SubmitEvent',
  'ToggleEvent',
  'MessageEvent',
  'BeforeUnloadEvent',
  'CommandEvent',
  'InterestEvent',
  'InstallResultEvent',
  'FormDataEvent',
  'TrackEvent',
  'MediaQueryListEvent',
  'TextEvent',
  'AnimationEvent',
  'TransitionEvent',
  'AnimationPlaybackEvent',
  'ClipboardEvent',
  'CloseEvent',
] as const;

const Event = {
  construct: eventConstructor(IFACE.Event),
  get_type: (_: Realm, self: Platform) => eventState(self).type,
  get_target: (_: Realm, self: Platform) => eventState(self).target,
  get_srcElement: (_: Realm, self: Platform) => eventState(self).target,
  get_currentTarget: (_: Realm, self: Platform) => eventState(self).currentTarget,
  composedPath(_: Realm, self: Platform): object[] {
    const state = eventState(self);
    const path = state.path;
    if (path.length === 0) {
      return [];
    }
    let currentTargetIndex = 0;
    let currentTargetHiddenSubtreeLevel = 0;
    for (let index = path.length - 1; index >= 0; index--) {
      if (path[index].rootOfClosedTree) {
        currentTargetHiddenSubtreeLevel++;
      }
      if (path[index].invocationTarget === state.currentTarget) {
        currentTargetIndex = index;
        break;
      }
      if (path[index].slotInClosedTree) {
        currentTargetHiddenSubtreeLevel--;
      }
    }
    const before: object[] = [];
    let currentHiddenLevel = currentTargetHiddenSubtreeLevel;
    let maxHiddenLevel = currentTargetHiddenSubtreeLevel;
    for (let index = currentTargetIndex - 1; index >= 0; index--) {
      if (path[index].rootOfClosedTree) {
        currentHiddenLevel++;
      }
      if (currentHiddenLevel <= maxHiddenLevel) {
        before.push(entryTarget(path[index]));
      }
      if (path[index].slotInClosedTree) {
        currentHiddenLevel--;
        if (currentHiddenLevel < maxHiddenLevel) {
          maxHiddenLevel = currentHiddenLevel;
        }
      }
    }
    before.reverse();
    const composedPath: object[] = [...before, state.currentTarget!];
    currentHiddenLevel = currentTargetHiddenSubtreeLevel;
    maxHiddenLevel = currentTargetHiddenSubtreeLevel;
    for (let index = currentTargetIndex + 1; index < path.length; index++) {
      if (path[index].slotInClosedTree) {
        currentHiddenLevel++;
      }
      if (currentHiddenLevel <= maxHiddenLevel) {
        composedPath.push(entryTarget(path[index]));
      }
      if (path[index].rootOfClosedTree) {
        currentHiddenLevel--;
        if (currentHiddenLevel < maxHiddenLevel) {
          maxHiddenLevel = currentHiddenLevel;
        }
      }
    }
    return composedPath;
  },
  get_eventPhase: (_: Realm, self: Platform) => eventState(self).phase,
  stopPropagation(_: Realm, self: Platform): void {
    eventState(self).flags |= EventFlag.STOP;
  },
  get_cancelBubble: (_: Realm, self: Platform) => (eventState(self).flags & EventFlag.STOP) !== 0,
  set_cancelBubble(_: Realm, self: Platform, value: boolean): void {
    if (value) {
      eventState(self).flags |= EventFlag.STOP;
    }
  },
  stopImmediatePropagation(_: Realm, self: Platform): void {
    eventState(self).flags |= EventFlag.STOP | EventFlag.STOP_IMMEDIATE;
  },
  get_bubbles: (_: Realm, self: Platform) => eventState(self).init.bubbles === true,
  get_cancelable: (_: Realm, self: Platform) => eventState(self).init.cancelable === true,
  get_returnValue: (_: Realm, self: Platform) => (eventState(self).flags & EventFlag.CANCELED) === 0,
  set_returnValue(_: Realm, self: Platform, value: boolean): void {
    if (!value) {
      setCanceled(eventState(self));
    }
  },
  preventDefault(_: Realm, self: Platform): void {
    setCanceled(eventState(self));
  },
  get_defaultPrevented: (_: Realm, self: Platform) => (eventState(self).flags & EventFlag.CANCELED) !== 0,
  get_composed: (_: Realm, self: Platform) => eventState(self).init.composed === true,
  get_isTrusted: (_: Realm, self: Platform) => eventState(self).trusted,
  get_timeStamp: (_: Realm, self: Platform) => eventState(self).timeStamp,
  initEvent(_: Realm, self: Platform, type: string, bubbles: boolean, cancelable: boolean): void {
    const state = eventState(self);
    if (state.flags & EventFlag.DISPATCH) {
      return;
    }
    initialize(state, type, bubbles, cancelable);
  },
};

const setCanceled = (state: EventState): void => {
  if (state.init.cancelable && (state.flags & EventFlag.PASSIVE) === 0) {
    state.flags |= EventFlag.CANCELED;
  }
};

const initialize = (state: EventState, type: string, bubbles: boolean, cancelable: boolean): void => {
  state.flags = EventFlag.INITIALIZED;
  state.trusted = false;
  state.target = null;
  state.type = type;
  state.init.bubbles = bubbles;
  state.init.cancelable = cancelable;
};

const initializer =
  (...names: string[]) =>
  (_: Realm, self: Platform, type: string, ...values: unknown[]): void => {
    const state = eventState(self);
    if (state.flags & EventFlag.DISPATCH) {
      return;
    }
    initialize(state, type, values[0] === true, values[1] === true);
    names.forEach((name, index) => {
      state.init[name] = values[index + 2];
    });
    if ('relatedTarget' in state.init) {
      state.relatedTarget = (state.init.relatedTarget as object | null) ?? null;
    }
  };

const ids = IFACE as Record<string, number>;

const eventInterfaces = (): Record<string, Record<string, unknown>> => {
  const result: Record<string, Record<string, unknown>> = { Event };
  for (const name of EVENT_INTERFACES) {
    if (name === 'Event' || ids[name] === undefined) {
      continue;
    }
    const entry: Record<string, unknown> = { construct: eventConstructor(ids[name]) };
    for (const attribute of ATTRIBUTES[name] ?? []) {
      entry[`get_${attribute}`] = eventGetter(attribute);
    }
    result[name] = entry;
  }
  result.UIEvent.initUIEvent = initializer('view', 'detail');
  result.CustomEvent.initCustomEvent = initializer('detail');
  result.MouseEvent.initMouseEvent = initializer(
    'view',
    'detail',
    'screenX',
    'screenY',
    'clientX',
    'clientY',
    'ctrlKey',
    'altKey',
    'shiftKey',
    'metaKey',
    'button',
    'relatedTarget',
  );
  result.KeyboardEvent.initKeyboardEvent = initializer(
    'view',
    'key',
    'location',
    'ctrlKey',
    'altKey',
    'shiftKey',
    'metaKey',
  );
  result.CompositionEvent.initCompositionEvent = initializer('view', 'data');
  result.MouseEvent.get_relatedTarget = (_: Realm, self: Platform) => eventState(self).relatedTarget;
  result.FocusEvent.get_relatedTarget = (_: Realm, self: Platform) => eventState(self).relatedTarget;
  const source = (_: Realm, self: Platform): object | null => {
    const state = eventState(self);
    return retarget((state.init.source as object | null | undefined) ?? null, state.currentTarget);
  };
  result.ToggleEvent.get_source = source;
  result.CommandEvent.get_source = source;
  result.InterestEvent.get_source = source;
  result.UIEvent.get_which = (_: Realm, self: Platform) => {
    const init = eventState(self).init;
    if ('keyCode' in init) {
      return (init.keyCode as number) || (init.charCode as number) || 0;
    }
    if ('button' in init) {
      return (init.button as number) + 1;
    }
    return 0;
  };
  const modifier = (_: Realm, self: Platform, key: string): boolean => {
    const init = eventState(self).init;
    switch (key) {
      case 'Control':
        return init.ctrlKey === true;
      case 'Shift':
        return init.shiftKey === true;
      case 'Alt':
        return init.altKey === true;
      case 'Meta':
        return init.metaKey === true;
      default:
        return init[`modifier${key}`] === true;
    }
  };
  result.MouseEvent.getModifierState = modifier;
  result.KeyboardEvent.getModifierState = modifier;
  result.MouseEvent.get_pageX = (_: Realm, self: Platform) => (eventState(self).init.clientX as number) ?? 0;
  result.MouseEvent.get_pageY = (_: Realm, self: Platform) => (eventState(self).init.clientY as number) ?? 0;
  result.MouseEvent.get_x = (_: Realm, self: Platform) => (eventState(self).init.clientX as number) ?? 0;
  result.MouseEvent.get_y = (_: Realm, self: Platform) => (eventState(self).init.clientY as number) ?? 0;
  result.MouseEvent.get_movementX = (_: Realm, self: Platform) => (eventState(self).init.movementX as number) ?? 0;
  result.MouseEvent.get_movementY = (_: Realm, self: Platform) => (eventState(self).init.movementY as number) ?? 0;
  result.KeyboardEvent.get_charCode = (_: Realm, self: Platform) => (eventState(self).init.charCode as number) ?? 0;
  result.KeyboardEvent.get_keyCode = (_: Realm, self: Platform) => (eventState(self).init.keyCode as number) ?? 0;
  result.InputEvent.getTargetRanges = () => [];
  result.PointerEvent.getCoalescedEvents = () => [];
  result.PointerEvent.getPredictedEvents = () => [];
  result.DragEvent.get_dataTransfer = eventGetter('dataTransfer');
  for (const name of ['touches', 'targetTouches', 'changedTouches']) {
    result.TouchEvent[`get_${name}`] = (R: Realm, self: Platform) => touchList(R, self, name);
  }
  return result;
};

class TouchImpl extends StateImpl<Record<string, unknown>> {}
class TouchListImpl extends StateImpl<{ touches: object[] }> {}

const touchLists = new WeakMap<Platform, Map<string, object>>();
const touchEvents = new WeakMap<object, Platform>();

const touchList = (R: Realm, event: Platform, name: string): object => {
  let lists = touchLists.get(event);
  if (lists === undefined) {
    lists = new Map();
    touchLists.set(event, lists);
  }
  let list = lists.get(name);
  if (list === undefined) {
    const touches = [...((eventState(event).init[name] as object[] | undefined) ?? [])];
    for (const touch of touches) {
      touchEvents.set(Platform.unwrap(touch) ?? touch, event);
    }
    list = create(R, IFACE.TouchList, TouchListImpl, [{ touches }]);
    lists.set(name, list);
  }
  return list;
};

const touchState = (self: Platform): Record<string, unknown> => StateImpl.state(self as TouchImpl);
const touchListState = (self: Platform) => StateImpl.state(self as TouchListImpl);

const TOUCH_ATTRIBUTES = [
  'identifier',
  'screenX',
  'screenY',
  'clientX',
  'clientY',
  'pageX',
  'pageY',
  'radiusX',
  'radiusY',
  'rotationAngle',
  'force',
  'altitudeAngle',
  'azimuthAngle',
  'touchType',
];

const Touch: Record<string, unknown> = {
  construct: (R: Realm, newTarget: AnyConstructor, init: Record<string, unknown>) =>
    create(R, IFACE.Touch, TouchImpl, [{ ...init }], newTarget),
  get_target(_: Realm, self: Platform): object {
    const target = touchState(self).target as object;
    const event = touchEvents.get(self);
    const current = event === undefined ? null : eventState(event).currentTarget;
    return current === null ? target : (retarget(target, current) ?? target);
  },
  ...Object.fromEntries(
    TOUCH_ATTRIBUTES.map((name) => [`get_${name}`, (_: Realm, self: Platform) => touchState(self)[name]]),
  ),
};

const TouchList = {
  get_length: (_: Realm, self: Platform) => touchListState(self).touches.length,
  item: (_: Realm, self: Platform, index: number) => touchListState(self).touches[index] ?? null,
  indexedGetter: (_: Realm, self: Platform, index: number) => touchListState(self).touches[index] ?? null,
};

const NON_BLOCKING_TYPES = new Set(['touchstart', 'touchmove', 'wheel', 'mousewheel']);

const HostAbortSignal = globalThis.AbortSignal;

const hostBridges = new WeakMap<Realm, WeakMap<globalThis.AbortSignal, WeakRef<AbortSignalImpl>>>();

const hostBridgeRegistry = new FinalizationRegistry<{
  signal: WeakRef<globalThis.AbortSignal>;
  onAbort: () => void;
}>(({ signal, onAbort }) => {
  signal.deref()?.removeEventListener('abort', onAbort);
});

const attachHostBridge = (hostSignal: globalThis.AbortSignal, bridged: AbortSignalImpl): void => {
  const targetRef = new WeakRef(bridged);
  const hostRef = new WeakRef(hostSignal);
  const onAbort = (): void => {
    const target = targetRef.deref();
    if (target !== undefined) {
      hostBridgeRegistry.unregister(target);
      signalAbort(abortState(target).realm, target, hostRef.deref()?.reason);
    }
  };
  hostSignal.addEventListener('abort', onAbort, { once: true });
  hostBridgeRegistry.register(bridged, { signal: hostRef, onAbort }, bridged);
};

export const resolveAbortSignal = (R: Realm, value: object): AbortSignalImpl => {
  const unwrapped = Platform.unwrap(value);
  if (unwrapped !== null && Platform.iface(unwrapped) === IFACE.AbortSignal) {
    return unwrapped as AbortSignalImpl;
  }
  if (HostAbortSignal !== undefined && value instanceof HostAbortSignal) {
    let bySignal = hostBridges.get(R);
    if (bySignal === undefined) {
      bySignal = new WeakMap();
      hostBridges.set(R, bySignal);
    }
    const existing = bySignal.get(value)?.deref();
    if (existing !== undefined) {
      if (value.aborted && !abortState(existing).aborted) {
        signalAbort(R, existing, value.reason);
      }
      return existing;
    }
    const bridged = createAbortSignal(R);
    bySignal.set(value, new WeakRef(bridged));
    if (value.aborted) {
      const state = abortState(bridged);
      state.aborted = true;
      state.reason = value.reason;
    } else {
      attachHostBridge(value, bridged);
    }
    return bridged;
  }
  throw typeError(R, "Value is not of type 'AbortSignal'.");
};

export const dropCancelableIfPassive = (event: Platform, target: object): void => {
  const state = eventState(event);
  if (!NON_BLOCKING_TYPES.has(state.type) || !state.init.cancelable) {
    return;
  }
  for (let current: object | null = target; current !== null; current = parentOf(current, state)) {
    const impl = targetOf(current);
    const listeners = impl === null ? undefined : EventTargetImpl.peekListeners(impl)?.get(state.type);
    if (listeners?.some((listener) => !listener.passive && !listener.removed)) {
      return;
    }
  }
  state.init.cancelable = false;
};

export class AbortSignalImpl extends EventTargetStateImpl<AbortState> {}

export const abortState = (signal: Platform): AbortState => EventTargetStateImpl.state(signal as AbortSignalImpl);

export const createAbortSignal = (R: Realm): AbortSignalImpl => {
  const signal = create(R, IFACE.AbortSignal, AbortSignalImpl, [
    {
      aborted: false,
      reason: undefined,
      algorithms: new Set(),
      dependent: false,
      sourceSignals: new Set(),
      dependentSignals: new Set(),
      held: new Set(),
      realm: R,
    },
  ]);
  return Platform.unwrap(signal) as AbortSignalImpl;
};

export const addAbortAlgorithm = (signal: AbortSignalImpl, algorithm: () => void): void => {
  abortState(signal).algorithms.add(algorithm);
  holdDependent(signal);
};

export const removeAbortAlgorithm = (signal: AbortSignalImpl, algorithm: () => void): void => {
  if (abortState(signal).algorithms.delete(algorithm)) {
    holdDependent(signal);
  }
};

const holdDependent = (signal: AbortSignalImpl): void => {
  const state = abortState(signal);
  if (!state.dependent) {
    return;
  }
  const active =
    !state.aborted &&
    (state.algorithms.size > 0 || (EventTargetImpl.peekListeners(signal)?.get('abort')?.length ?? 0) > 0);
  for (const source of state.sourceSignals) {
    if (active) {
      abortState(source).held.add(signal);
    } else {
      abortState(source).held.delete(signal);
    }
  }
};

const forgetDependent = (signal: AbortSignalImpl): void => {
  const state = abortState(signal);
  for (const source of state.sourceSignals) {
    const sourceState = abortState(source);
    sourceState.held.delete(signal);
    sourceState.dependentSignals.delete(state.self!);
  }
};

const dependents = new FinalizationRegistry<{ ref: WeakRef<AbortSignalImpl>; sources: WeakRef<AbortSignalImpl>[] }>(
  ({ ref, sources }) => {
    for (const source of sources) {
      const signal = source.deref();
      if (signal !== undefined) {
        abortState(signal).dependentSignals.delete(ref);
      }
    }
  },
);

export const signalAbort = (R: Realm, signal: AbortSignalImpl, reason: unknown): void => {
  const state = abortState(signal);
  if (state.aborted) {
    return;
  }
  state.aborted = true;
  state.reason = reason === undefined ? domException(R, 'AbortError', 'signal is aborted without reason') : reason;
  const dependentsToAbort: AbortSignalImpl[] = [];
  for (const ref of state.dependentSignals) {
    const dependent = ref.deref();
    const dependentState = dependent === undefined ? undefined : abortState(dependent);
    if (dependentState !== undefined && !dependentState.aborted) {
      dependentState.aborted = true;
      dependentState.reason = state.reason;
      dependentsToAbort.push(dependent!);
    }
  }
  state.dependentSignals.clear();
  state.held.clear();
  for (const dependent of dependentsToAbort) {
    forgetDependent(dependent);
  }
  runAbortSteps(R, signal);
  for (const dependent of dependentsToAbort) {
    runAbortSteps(R, dependent);
  }
};

export const createDependentAbortSignal = (R: Realm, sources: AbortSignalImpl[]): AbortSignalImpl => {
  const result = createAbortSignal(R);
  const state = abortState(result);
  const aborted = sources.find((signal) => abortState(signal).aborted);
  if (aborted !== undefined) {
    state.aborted = true;
    state.reason = abortState(aborted).reason;
    return result;
  }
  state.dependent = true;
  state.self = new WeakRef(result);
  for (const signal of sources) {
    const signalState = abortState(signal);
    const roots = signalState.dependent ? signalState.sourceSignals : [signal];
    for (const root of roots) {
      if (!state.sourceSignals.has(root)) {
        state.sourceSignals.add(root);
        abortState(root).dependentSignals.add(state.self);
      }
    }
  }
  dependents.register(result, {
    ref: state.self,
    sources: Array.from(state.sourceSignals, (source) => new WeakRef(source)),
  });
  return result;
};

const runAbortSteps = (R: Realm, signal: AbortSignalImpl): void => {
  const state = abortState(signal);
  if (state.algorithms.size > 0) {
    const pending = Array.from(state.algorithms);
    state.algorithms.clear();
    for (const algorithm of pending) {
      algorithm();
    }
  }
  fire(R, signal, 'abort');
};

const AbortSignal = {
  static_abort(R: Realm, reason: unknown): object {
    const signal = createAbortSignal(R);
    const state = abortState(signal);
    state.aborted = true;
    state.reason = reason === undefined ? domException(R, 'AbortError', 'signal is aborted without reason') : reason;
    return signal;
  },
  static_timeout(R: Realm, milliseconds: number): object {
    const signal = createAbortSignal(R);
    hooks.setTimeout(
      R,
      () => signalAbort(R, signal, domException(R, 'TimeoutError', 'signal timed out')),
      milliseconds,
    );
    return signal;
  },
  static_any: (R: Realm, signals: object[]): object =>
    createDependentAbortSignal(
      R,
      signals.map((signal) => resolveAbortSignal(R, signal)),
    ),
  get_aborted: (_: Realm, self: Platform) => abortState(self).aborted,
  get_reason: (_: Realm, self: Platform) => abortState(self).reason,
  throwIfAborted(_: Realm, self: Platform): void {
    const state = abortState(self);
    if (state.aborted) {
      throw state.reason;
    }
  },
};

class AbortControllerImpl extends StateImpl<AbortControllerState> {}

const AbortController = {
  construct(R: Realm, newTarget: AnyConstructor): object {
    return create(R, IFACE.AbortController, AbortControllerImpl, [{ signal: createAbortSignal(R) }], newTarget);
  },
  get_signal: (_: Realm, self: Platform) => StateImpl.state(self as AbortControllerImpl).signal,
  abort(R: Realm, self: Platform, reason: unknown): void {
    signalAbort(R, StateImpl.state(self as AbortControllerImpl).signal, reason);
  },
};

const EventTarget = {
  construct(R: Realm, newTarget: AnyConstructor): object {
    return create(R, IFACE.EventTarget, EventTargetImpl, [], newTarget);
  },
  addEventListener(R: Realm, self: EventTargetImpl, type: string, callback: object | null, options: unknown): void {
    addEventListener(R, self, type, callback, options);
  },
  removeEventListener(_: Realm, self: EventTargetImpl, type: string, callback: object | null, options: unknown): void {
    removeEventListener(self, type, callback, options);
  },
  dispatchEvent(R: Realm, self: EventTargetImpl, event: object): boolean {
    const impl = Platform.unwrap(event)!;
    const state = eventState(impl);
    if (state.flags & EventFlag.DISPATCH || (state.flags & EventFlag.INITIALIZED) === 0) {
      throw domException(R, 'InvalidStateError', 'The event is already being dispatched or was not initialized.');
    }
    state.trusted = false;
    return dispatch(R, impl, objectOf(self), false, self);
  },
  getEventHandler,
  setEventHandler,
};

export const eventImplementations = (): Record<string, Record<string, unknown>> => ({
  ...eventInterfaces(),
  Touch,
  TouchList,
  EventTarget,
  AbortSignal,
  AbortController,
});
