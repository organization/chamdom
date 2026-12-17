import { check, domException } from '../errors';
import { NamespaceCode, NodeField, NodeFlag, NodeType, binding, elementLocalName, namespaceOf, read } from '../native';
import type { Platform } from '../platform';
import { nodeId, realmOfNode, wrap } from '../wrap';
import { attachShadowRegistry, useRegistries } from './custom-elements';
import { getAttributeValue, getHTML } from './element';
import { fire } from './events';
import { hooks } from './hooks';
import { setInnerMarkup } from './parsing';
import { queueObserverMicrotask, syncMutationLog } from './observers';
import { idOfSelf } from './node';
import {
  bumpAttributeVersion,
  childrenOf,
  following,
  isShadowRootId,
  kindOf,
  parentOf,
  retarget,
  rootOf,
  shadowHost,
} from './tree';
import type { GetHTMLOptions, ShadowInfo } from '../types/dom';
import type { Realm } from '../types/realm';

const infoCache = new Map<number, ShadowInfo>();

export const shadowInfo = (root: number): ShadowInfo => {
  let info = infoCache.get(root);
  if (info === undefined) {
    const [closed, delegatesFocus, manual, clonable, serializable, declarative] = binding.shadowInfo(root);
    info = {
      closed: closed === 1,
      delegatesFocus: delegatesFocus === 1,
      manual: manual === 1,
      clonable: clonable === 1,
      serializable: serializable === 1,
      declarative: declarative === 1,
    };
    infoCache.set(root, info);
  }
  return info;
};

const shadowRoots = new Set<number>();
const dirtyRoots = new Set<number>();
const orphanedSlots = new Set<number>();
const assignedSlots = new Map<number, number>();
const assignedNodes = new Map<number, number[]>();
const manualAssignments = new Map<number, number[]>();
let userAgentSlottables: (slot: number) => number[] | null = () => null;

export const setUserAgentSlottables = (slottables: (slot: number) => number[] | null): void => {
  userAgentSlottables = slottables;
};

const manuallyAssigned = (slot: number): number[] => userAgentSlottables(slot) ?? manualAssignments.get(slot) ?? [];
const signalSlots: number[] = [];

const isSlot = (id: number): boolean =>
  kindOf(id) === NodeType.ELEMENT && namespaceOf(id) === NamespaceCode.HTML && elementLocalName(id) === 'slot';

const isSlottable = (id: number): boolean => {
  const kind = kindOf(id);
  return kind === NodeType.ELEMENT || kind === NodeType.TEXT;
};

const slotName = (id: number): string => getAttributeValue(id, 'name') ?? '';

const slottableName = (id: number): string =>
  kindOf(id) === NodeType.ELEMENT ? (getAttributeValue(id, 'slot') ?? '') : '';

const findSlot = (slottable: number, openOnly: boolean): number => {
  const parent = parentOf(slottable);
  if (parent === 0 || kindOf(parent) !== NodeType.ELEMENT) {
    return 0;
  }
  const shadow = binding.shadowRoot(parent);
  if (shadow === 0) {
    return 0;
  }
  const info = shadowInfo(shadow);
  if (openOnly && info.closed) {
    return 0;
  }
  for (let id = following(shadow, shadow); id !== 0; id = following(id, shadow)) {
    if (!isSlot(id)) {
      continue;
    }
    if (info.manual) {
      if (manuallyAssigned(id).includes(slottable)) {
        return id;
      }
    } else if (slotName(id) === slottableName(slottable)) {
      return id;
    }
  }
  return 0;
};

const findSlottables = (slot: number): number[] => {
  const root = rootOf(slot);
  if (!isShadowRootId(root)) {
    return [];
  }
  const host = shadowHost(root);
  const result: number[] = [];
  if (shadowInfo(root).manual) {
    for (const slottable of manuallyAssigned(slot)) {
      if (parentOf(slottable) === host) {
        result.push(slottable);
      }
    }
    return result;
  }
  for (const child of childrenOf(host)) {
    if (isSlottable(child) && findSlot(child, false) === slot) {
      result.push(child);
    }
  }
  return result;
};

const findFlattened = (slot: number): number[] => {
  const result: number[] = [];
  if (!isShadowRootId(rootOf(slot))) {
    return result;
  }
  const slottables = findSlottables(slot);
  if (slottables.length === 0) {
    for (const child of childrenOf(slot)) {
      if (isSlottable(child)) {
        slottables.push(child);
      }
    }
  }
  for (const node of slottables) {
    if (isSlot(node) && isShadowRootId(rootOf(node))) {
      result.push(...findFlattened(node));
    } else {
      result.push(node);
    }
  }
  return result;
};

const sameList = (a: number[], b: number[]): boolean =>
  a.length === b.length && a.every((value, index) => value === b[index]);

const signal = (slot: number): void => {
  if (!signalSlots.includes(slot)) {
    signalSlots.push(slot);
  }
  queueObserverMicrotask();
};

const applyAssigned = (slot: number, slottables: number[]): void => {
  const previous = assignedNodes.get(slot) ?? [];
  if (!sameList(previous, slottables)) {
    signal(slot);
    binding.setAssignedNodes(slot, slottables);
  }
  for (const node of previous) {
    if (assignedSlots.get(node) === slot) {
      assignedSlots.delete(node);
    }
  }
  assignedNodes.set(slot, slottables);
  for (const node of slottables) {
    assignedSlots.set(node, slot);
  }
};

const trackRoot = (root: number): void => {
  shadowRoots.add(root);
  dirtyRoots.add(root);
  syncMutationLog();
};

const markRoot = (root: number): void => {
  if (shadowRoots.has(root)) {
    dirtyRoots.add(root);
  }
};

const containsSlot = (node: number): boolean =>
  isSlot(node) || (kindOf(node) === NodeType.ELEMENT && binding.querySelector(node, 'slot') > 0);

export const slotTreeChanged = (node: number, parent: number): void => {
  if (shadowRoots.size === 0 || parent === 0) {
    return;
  }
  if (kindOf(parent) === NodeType.ELEMENT) {
    markRoot(binding.shadowRoot(parent));
  }
  if (!containsSlot(node)) {
    return;
  }
  const root = rootOf(parent);
  if (isShadowRootId(root)) {
    markRoot(root);
  }
  for (let id = node; id !== 0; id = following(id, node)) {
    if (assignedNodes.has(id)) {
      orphanedSlots.add(id);
    }
  }
};

export const slotAttributeChanged = (id: number, localName: string): void => {
  if (shadowRoots.size === 0) {
    return;
  }
  if (localName === 'slot') {
    const parent = parentOf(id);
    if (parent !== 0 && kindOf(parent) === NodeType.ELEMENT) {
      markRoot(binding.shadowRoot(parent));
    }
  } else if (localName === 'name' && isSlot(id)) {
    markRoot(rootOf(id));
  }
};

export const refreshSlots = (): void => {
  for (const root of dirtyRoots) {
    dirtyRoots.delete(root);
    if (!isShadowRootId(root)) {
      shadowRoots.delete(root);
      if (shadowRoots.size === 0) {
        syncMutationLog();
      }
      continue;
    }
    const slots: number[] = [];
    for (let id = following(root, root); id !== 0; id = following(id, root)) {
      if (isSlot(id)) {
        slots.push(id);
      }
    }
    if (slots.length > 0) {
      const host = shadowHost(root);
      if (shadowInfo(root).manual) {
        for (const slot of slots) {
          const slottables: number[] = [];
          for (const slottable of manuallyAssigned(slot)) {
            if (parentOf(slottable) === host) {
              slottables.push(slottable);
            }
          }
          applyAssigned(slot, slottables);
        }
      } else {
        const slotByName = new Map<string, number>();
        for (const slot of slots) {
          const name = slotName(slot);
          if (!slotByName.has(name)) {
            slotByName.set(name, slot);
          }
        }
        const buckets = new Map<number, number[]>();
        for (const child of childrenOf(host)) {
          if (!isSlottable(child)) {
            continue;
          }
          const target = slotByName.get(slottableName(child));
          if (target === undefined) {
            continue;
          }
          let list = buckets.get(target);
          if (list === undefined) {
            list = [];
            buckets.set(target, list);
          }
          list.push(child);
        }
        for (const slot of slots) {
          applyAssigned(slot, buckets.get(slot) ?? []);
        }
      }
    }
  }
  for (const slot of orphanedSlots) {
    orphanedSlots.delete(slot);
    const nodes = assignedNodes.get(slot);
    if (nodes === undefined || isShadowRootId(rootOf(slot))) {
      continue;
    }
    if (nodes.length > 0) {
      signal(slot);
      binding.setAssignedNodes(slot, []);
    }
    for (const node of nodes) {
      if (assignedSlots.get(node) === slot) {
        assignedSlots.delete(node);
      }
    }
    assignedNodes.delete(slot);
  }
};

export const slotChildrenChanged = (parent: number): void => {
  if (shadowRoots.size > 0 && isSlot(parent) && isShadowRootId(rootOf(parent)) && findSlottables(parent).length === 0) {
    signal(parent);
  }
};

export const assignedSlot = (id: number): number => (shadowRoots.size === 0 ? 0 : (assignedSlots.get(id) ?? 0));

export const takeSignalSlots = (): number[] => signalSlots.splice(0);

export const fireSlotChanges = (slots: number[]): void => {
  for (const slot of slots) {
    fire(realmOfNode(slot), wrap(slot)!, 'slotchange', { bubbles: true });
  }
};

export const hasShadowRoots = (): boolean => shadowRoots.size > 0;

export const trackShadowRoot = (root: number): void => trackRoot(root);

const ShadowRoot = {
  get_mode: (_: Realm, self: Platform) => (shadowInfo(idOfSelf(self)).closed ? 'closed' : 'open'),
  get_delegatesFocus: (_: Realm, self: Platform) => shadowInfo(idOfSelf(self)).delegatesFocus,
  get_slotAssignment: (_: Realm, self: Platform) => (shadowInfo(idOfSelf(self)).manual ? 'manual' : 'named'),
  get_clonable: (_: Realm, self: Platform) => shadowInfo(idOfSelf(self)).clonable,
  get_serializable: (_: Realm, self: Platform) => shadowInfo(idOfSelf(self)).serializable,
  get_host: (_: Realm, self: Platform) => wrap(shadowHost(idOfSelf(self))),
  get_innerHTML: (_: Realm, self: Platform) => binding.innerHtml(idOfSelf(self)),
  set_innerHTML(R: Realm, self: Platform, html: string): void {
    setInnerMarkup(R, idOfSelf(self), html);
  },
  getHTML: (_: Realm, self: Platform, options: GetHTMLOptions) => getHTML(idOfSelf(self), options),
  get_activeElement: (_: Realm, self: Platform) => hooks.shadowActiveElement(idOfSelf(self)),
  get_referenceTarget: (_: Realm, self: Platform) => binding.shadowReferenceTarget(idOfSelf(self)),
  set_referenceTarget(_: Realm, self: Platform, value: string | null): void {
    binding.setShadowReferenceTarget(idOfSelf(self), value);
    bumpAttributeVersion();
  },
};

export const resolveReferenceTarget = (id: number): number => {
  let element = id;
  while (element !== 0 && kindOf(element) === NodeType.ELEMENT) {
    const root = binding.shadowRoot(element);
    const target = root === 0 ? null : binding.shadowReferenceTarget(root);
    if (target === null) {
      return element;
    }
    element = target === '' ? 0 : binding.elementById(root, target);
  }
  return element;
};

const attachShadow = (R: Realm, self: Platform, init: Record<string, unknown>): object => {
  const host = idOfSelf(self);
  if (hooks.shadowDisabled(host)) {
    throw domException(R, 'NotSupportedError', 'This element does not allow a shadow root.');
  }
  const assignRegistry = attachShadowRegistry(R, host, init);
  const existing = binding.shadowRoot(host);
  let flags = 0;
  if (init.mode === 'closed') {
    flags |= 1;
  }
  if (init.delegatesFocus === true) {
    flags |= 2;
  }
  if (init.slotAssignment === 'manual') {
    flags |= 4;
  }
  if (init.clonable === true) {
    flags |= 8;
  }
  if (init.serializable === true) {
    flags |= 16;
  }
  const root = check(R, binding.attachShadow(host, flags));
  if (root !== existing) {
    assignRegistry(root);
  }
  infoCache.delete(root);
  trackRoot(root);
  if (typeof init.referenceTarget === 'string') {
    binding.setShadowReferenceTarget(root, init.referenceTarget);
  }
  hooks.afterShadowAttached(R, root);
  return wrap(root)!;
};

export const Element = {
  attachShadow,
  get_shadowRoot(_: Realm, self: Platform): object | null {
    const root = binding.shadowRoot(idOfSelf(self));
    if (root === 0 || shadowInfo(root).closed) {
      return null;
    }
    return wrap(root);
  },
  get_assignedSlot: (_: Realm, self: Platform) => wrap(assignedSlotForBinding(idOfSelf(self))),
};

const assignedSlotForBinding = (id: number): number => {
  refreshSlots();
  return findSlot(id, true);
};

const HTMLSlotElement = {
  assignedNodes(_: Realm, self: Platform, options: { flatten?: boolean }): object[] {
    refreshSlots();
    const id = idOfSelf(self);
    const nodes = options.flatten ? findFlattened(id) : (assignedNodes.get(id) ?? []);
    return nodes.map((node) => wrap(node)!);
  },
  assignedElements(_: Realm, self: Platform, options: { flatten?: boolean }): object[] {
    refreshSlots();
    const id = idOfSelf(self);
    const nodes = options.flatten ? findFlattened(id) : (assignedNodes.get(id) ?? []);
    return nodes.filter((node) => kindOf(node) === NodeType.ELEMENT).map((node) => wrap(node)!);
  },
  assign(_: Realm, self: Platform, ...nodes: object[]): void {
    const slot = idOfSelf(self);
    const unique = new Set(nodes.map((node) => nodeId(node)));
    for (const [other, list] of manualAssignments) {
      if (other === slot) {
        continue;
      }
      const kept = list.filter((node) => !unique.has(node));
      if (kept.length !== list.length) {
        manualAssignments.set(other, kept);
        markRoot(rootOf(other));
      }
    }
    manualAssignments.set(slot, Array.from(unique));
    markRoot(rootOf(slot));
    refreshSlots();
  },
};

export const Text = {
  get_assignedSlot: (_: Realm, self: Platform) => wrap(assignedSlotForBinding(idOfSelf(self))),
};

export const shadowImplementations = { ShadowRoot, HTMLSlotElement };

const addParsedShadowRoots = (root: number): void => {
  for (let id = root; id !== 0; id = following(id, root)) {
    if (kindOf(id) === NodeType.ELEMENT) {
      const shadow = binding.shadowRoot(id);
      if (shadow !== 0) {
        if ((read(shadow, NodeField.KIND) & NodeFlag.NULL_REGISTRY) !== 0) {
          useRegistries();
        }
        if (!shadowRoots.has(shadow)) {
          trackRoot(shadow);
        }
        addParsedShadowRoots(shadow);
      }
    }
  }
};

export const registerParsedShadowRoots = (root: number): void => {
  const known = shadowRoots.size;
  addParsedShadowRoots(root);
  if (shadowRoots.size !== known) {
    refreshSlots();
  }
};

export const forgetShadowNodes = (ids: Uint32Array): void => {
  if (shadowRoots.size === 0 && assignedNodes.size === 0 && manualAssignments.size === 0) {
    return;
  }
  for (const id of ids) {
    shadowRoots.delete(id);
    dirtyRoots.delete(id);
    orphanedSlots.delete(id);
    infoCache.delete(id);
    assignedSlots.delete(id);
    assignedNodes.delete(id);
    manualAssignments.delete(id);
  }
  if (shadowRoots.size === 0) {
    syncMutationLog();
  }
  if (manualAssignments.size > 0) {
    const freed = new Set(ids);
    for (const [slot, nodes] of manualAssignments) {
      if (nodes.some((node) => freed.has(node))) {
        manualAssignments.set(
          slot,
          nodes.filter((node) => !freed.has(node)),
        );
      }
    }
  }
};

export { findSlottables, isSlot, retarget, shadowHost };
