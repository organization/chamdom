import { IFACE } from '../generated/ids';
import { NamespaceCode, NodeType, binding, elementLocalName, namespaceOf } from '../native';
import { type Platform } from '../platform';
import { ownerDocumentOf, wrap } from '../wrap';
import { getAttributeValue } from './element';
import { fire } from './events';
import { attrAssociatedElement } from './aria';
import { isDisabled } from './forms';
import { metrics, viewportRect } from './geometry';
import { hooks } from './hooks';
import { idOfSelf } from './node';
import { resolveReferenceTarget } from './shadow';
import { noteStateChange, syncStates } from './states';
import { kindOf } from './tree';
import {
  connected,
  flatParent,
  fullyActive,
  hidePopover,
  isHTMLElement,
  isShowing,
  popovers,
  popoverState,
  popoverType,
  setAssociatedElement,
  showPopover,
  wrapOrNull,
} from './popover';
import { onNodesFreed } from './release';
import type { Interest } from '../types/html';
import type { Realm } from '../types/realm';

const interests = new Map<number, Interest>();

export const interestSources = new Map<number, number>();

const designated = new Map<number, number>();

onNodesFreed((ids) => {
  if (interests.size === 0 && interestSources.size === 0 && designated.size === 0) {
    return;
  }
  for (const id of Array.from(ids)) {
    interests.delete(id);
    interestSources.delete(id);
    designated.delete(id);
  }
});

export const interestOf = (id: number): Interest => {
  let state = interests.get(id);
  if (state === undefined) {
    state = { target: 0, gain: null, lose: null, suppressFocus: false, explicit: false };
    interests.set(id, state);
  }
  return state;
};

export const isInterestSource = (id: number): boolean => (interests.get(id)?.target ?? 0) !== 0;

export const isInterestTarget = (id: number): boolean => interestSources.has(id);

export const interestParticipants = (): number[] => [...interestSources.keys(), ...interestSources.values()];

const isInterestInvoker = (id: number): boolean => {
  if (kindOf(id) !== NodeType.ELEMENT) {
    return false;
  }
  const name = elementLocalName(id);
  if (namespaceOf(id) === NamespaceCode.SVG) {
    return name === 'a' && (getAttributeValue(id, 'href') ?? getAttributeValue(id, 'xlink:href')) !== null;
  }
  if (namespaceOf(id) !== NamespaceCode.HTML) {
    return false;
  }
  return name === 'button'
    ? !isDisabled(id)
    : (name === 'a' || name === 'area') && getAttributeValue(id, 'href') !== null;
};

export const interestTarget = (id: number): number => resolveReferenceTarget(attrAssociatedElement(id, 'interestfor'));

export const interestReady = (source: number, target: number): boolean =>
  isInterestInvoker(source) &&
  connected(source) &&
  fullyActive(ownerDocumentOf(source)) &&
  interestTarget(source) === target;

const NORMAL_INTEREST_DELAY = { 'interest-delay-start': 500, 'interest-delay-end': 250 };

const interestDelay = (id: number, property: keyof typeof NORMAL_INTEREST_DELAY): number => {
  syncStates(id);
  const value = binding.computedValue(id, property) ?? 'normal';
  const milliseconds = value === 'normal' ? NORMAL_INTEREST_DELAY[property] : Number.parseFloat(value) * 1000;
  return milliseconds >= 0 && milliseconds <= 2 ** 31 - 1 ? milliseconds : Number.NaN;
};

const recursiveInterestSources = (element: number): number[] => {
  const sources: number[] = [];
  const pending = [element];
  for (let current = pending.shift(); current !== undefined; current = pending.shift()) {
    for (let node = current; node !== 0 && kindOf(node) === NodeType.ELEMENT; node = flatParent(node)) {
      const source = interestSources.get(node);
      if (source !== undefined && source !== element && !sources.includes(source)) {
        sources.push(source);
        pending.push(source);
      }
    }
  }
  return sources;
};

const scheduleLosingInterest = (R: Realm, source: number): void => {
  const state = interests.get(source);
  if (state === undefined || state.target === 0) {
    return;
  }
  const delay = interestDelay(source, 'interest-delay-end');
  if (Number.isNaN(delay)) {
    return;
  }
  const handle = {};
  state.lose = handle;
  hooks.setTimeout(
    R,
    () => {
      if (state.lose !== handle) {
        return;
      }
      state.lose = null;
      if (state.target !== 0 && interestReady(source, state.target)) {
        loseInterest(R, source, state.target, true, true);
      }
    },
    delay,
  );
};

export const handleInterestChange = (R: Realm, element: number, show: boolean, viaFocus: boolean): void => {
  if (!connected(element) || !fullyActive(ownerDocumentOf(element))) {
    return;
  }
  for (let candidate = element; candidate !== 0; candidate = flatParent(candidate)) {
    if (kindOf(candidate) !== NodeType.ELEMENT) {
      continue;
    }
    if (!show) {
      const state = interests.get(candidate);
      if (state !== undefined) {
        state.gain = null;
        if (state.target !== 0 && !state.explicit) {
          scheduleLosingInterest(R, candidate);
        }
      }
      for (const source of recursiveInterestSources(candidate)) {
        scheduleLosingInterest(R, source);
      }
      continue;
    }
    for (const source of recursiveInterestSources(candidate)) {
      interestOf(source).lose = null;
    }
    const state = interestOf(candidate);
    state.lose = null;
    if (viaFocus && state.suppressFocus) {
      state.suppressFocus = false;
      continue;
    }
    if (state.target !== 0 || !isInterestInvoker(candidate)) {
      continue;
    }
    const target = interestTarget(candidate);
    const delay = target === 0 ? Number.NaN : interestDelay(candidate, 'interest-delay-start');
    if (Number.isNaN(delay)) {
      continue;
    }
    const handle = {};
    state.gain = handle;
    hooks.setTimeout(
      R,
      () => {
        if (state.gain !== handle) {
          return;
        }
        state.gain = null;
        if (interestReady(candidate, target)) {
          gainInterest(R, candidate, target, false);
        }
      },
      delay,
    );
  }
};

const gainInterest = (R: Realm, source: number, target: number, explicit: boolean): void => {
  const state = interestOf(source);
  if (state.target === target) {
    state.lose = null;
    state.explicit ||= explicit;
    return;
  }
  if (state.target !== 0 && (!loseInterest(R, source, state.target, true, true) || !interestReady(source, target))) {
    return;
  }
  const other = interestSources.get(target);
  if (other !== undefined && (!loseInterest(R, other, target, true, true) || !interestReady(source, target))) {
    return;
  }
  const init = { cancelable: true, composed: true, source: wrap(source) };
  if (!fire(R, wrap(target)!, 'interest', init, IFACE.InterestEvent) || !interestReady(source, target)) {
    return;
  }
  state.target = target;
  state.explicit = explicit;
  interestSources.set(target, source);
  binding.setImplicitAnchor(target, source);
  noteStateChange();
  if (isHTMLElement(target) && popoverType(target) !== null && !isShowing(target)) {
    showPopover(R, target, false, source);
    if (isShowing(target)) {
      popoverState(target).shownViaInterest = true;
    }
  }
};

export const loseInterest = (R: Realm, source: number, target: number, cancelable: boolean, hide: boolean): boolean => {
  const init = { cancelable, composed: true, source: wrap(source) };
  if (!fire(R, wrap(target)!, 'loseinterest', init, IFACE.InterestEvent)) {
    return false;
  }
  resetInterestState(source);
  if (hide && isHTMLElement(target) && isShowing(target) && popovers.get(target)?.shownViaInterest === true) {
    hidePopover(R, target, true, true, false, 0);
  }
  return true;
};

export const resetInterestState = (source: number): void => {
  const state = interests.get(source);
  if (state === undefined) {
    return;
  }
  if (state.target !== 0) {
    interestSources.delete(state.target);
    binding.setImplicitAnchor(state.target, isShowing(state.target) ? popoverState(state.target).trigger : 0);
    noteStateChange();
  }
  state.target = 0;
  state.explicit = false;
  state.gain = null;
  state.lose = null;
};

export const loseAllInterest = (R: Realm, document: number): boolean => {
  const active = [...interestSources].filter(([, source]) => ownerDocumentOf(source) === document).reverse();
  for (const [target, source] of active) {
    if (interestSources.get(target) === source) {
      loseInterest(R, source, target, false, true);
    }
  }
  return active.length > 0;
};

export const interestAttributeChanged = (id: number, name: string): void => {
  if (name === 'interestfor') {
    resetInterestState(id);
  } else if (name === 'id') {
    const source = interestSources.get(id);
    if (source !== undefined) {
      resetInterestState(source);
    }
  }
};

const interestButtonAt = (node: number, x: number, y: number): number => {
  for (let current = node; current !== 0 && kindOf(current) === NodeType.ELEMENT; current = flatParent(current)) {
    const box = isInterestInvoker(current) ? metrics(current, '::interest-button') : null;
    const rect = box === null ? null : viewportRect(current, box.x, box.y, box.width, box.height);
    if (rect !== null && x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height) {
      return current;
    }
  }
  return 0;
};

export const interestButtonActivation = (R: Realm, node: number, init: Record<string, unknown>): void => {
  const source = interestButtonAt(node, Number(init.clientX ?? 0), Number(init.clientY ?? 0));
  const target = source === 0 ? 0 : interestTarget(source);
  if (target !== 0 && interestReady(source, target)) {
    gainInterest(R, source, target, true);
  }
};

export const noteDesignatedElement = (R: Realm, document: number, node: number): void => {
  const previous = designated.get(document) ?? 0;
  if (previous === node) {
    return;
  }
  designated.set(document, node);
  queueMicrotask(() => {
    if (previous !== 0) {
      handleInterestChange(R, previous, false, false);
    }
    handleInterestChange(R, node, true, false);
  });
};

const INTEREST_INVOKER = {
  get_interestForElement: (_: Realm, self: Platform) =>
    wrapOrNull(attrAssociatedElement(idOfSelf(self), 'interestfor')),
  set_interestForElement: (R: Realm, self: Platform, value: object | null) =>
    setAssociatedElement(R, idOfSelf(self), 'interestfor', value),
};

export const interestImplementations = {
  HTMLAnchorElement: INTEREST_INVOKER,
  HTMLAreaElement: INTEREST_INVOKER,
  SVGAElement: INTEREST_INVOKER,
  HTMLButtonElement: INTEREST_INVOKER,
};
