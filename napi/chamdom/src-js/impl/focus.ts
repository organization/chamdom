import { IFACE } from '../generated/ids';
import { NamespaceCode, NodeField, NodeFlag, NodeType, binding, elementLocalName, namespaceOf, read } from '../native';
import { documentRealm, nodeId, ownerDocumentOf, realmOfNode, wrap } from '../wrap';
import { hooks } from './hooks';
import { bodyOf, documentState } from './document';
import { getAttributeValue } from './element';
import { commitUserInput, isDisabled, isRadioNavigationTarget, labeledControl } from './forms';
import { rendersAsDropDown, selectOf } from './select';
import { isListBoxBase, isPickerOpen, isSelectButton, listBoxTabStop, selectPickerOf } from './picker';
import { fire } from './events';
import { firstSummary, isBeingRendered, isEditingHost } from './html';
import { documentElementOf } from './node';
import { blockingDialog } from './dialog';
import { isCapabilityElement } from './capability';
import { flatParent, popoverTrigger, showingPopovers } from './popover';
import { handleInterestChange } from './interest';
import { parseInteger } from './reflect';
import { targetElement } from './states';
import {
  childrenOf,
  following,
  isInclusiveAncestor,
  isShadowIncludingInclusiveAncestor,
  isShadowRootId,
  kindOf,
  parentOf,
  rootOf,
} from './tree';
import { scheduleRendering } from './rendering';
import { enableMutationLog } from './observers';
import { isUserScrollable, scrollIntoView } from './geometry';
import { hasTransientActivation } from './window';
import { topLevelDocument } from './fullscreen';
import { inTopLayer } from './top-layer';
import type { Realm } from '../types/realm';

const isSlot = (id: number): boolean => namespaceOf(id) === NamespaceCode.HTML && elementLocalName(id) === 'slot';

const canFocus = (id: number): boolean => {
  return (
    kindOf(id) === NodeType.ELEMENT &&
    (read(id, NodeField.KIND) & NodeFlag.CONNECTED) !== 0 &&
    !isInert(id) &&
    isBeingRendered(id) &&
    !isDisabled(id) &&
    !(isSlot(id) && binding.computedValue(id, 'display') === 'contents')
  );
};

export const isFocusable = (id: number): boolean => canFocus(id) && (focusableArea(id) || isFocusableScroller(id));

export const isFocusableWithoutScrolling = (id: number): boolean => canFocus(id) && focusableArea(id);

export const isClickFocusable = (element: object): boolean => {
  const id = nodeId(element);
  return !canFocus(id) || focusableArea(id) || !isFocusableScroller(id);
};

const focusableArea = (id: number): boolean => {
  if (getAttributeValue(id, 'tabindex') !== null && /^[\t\n\f\r ]*[-+]?\d/.test(getAttributeValue(id, 'tabindex')!)) {
    return true;
  }
  if (namespaceOf(id) === NamespaceCode.HTML) {
    switch (elementLocalName(id)) {
      case 'a':
      case 'area':
        return getAttributeValue(id, 'href') !== null;
      case 'option': {
        const select = selectOf(id);
        return (
          selectPickerOf(select) !== 0 && !isDisabled(select) && (isPickerOpen(select) || !rendersAsDropDown(select))
        );
      }
      case 'select':
        return !isListBoxBase(id);
      case 'button':
      case 'textarea':
      case 'iframe':
      case 'frame':
      case 'embed':
      case 'object':
        return true;
      case 'input':
        return (getAttributeValue(id, 'type') ?? '').toLowerCase() !== 'hidden';
      case 'summary': {
        const parent = parentOf(id);
        return parent !== 0 && namespaceOf(parent) === NamespaceCode.HTML && elementLocalName(parent) === 'details';
      }
      case 'details':
        return firstSummary(id) === 0;
      case 'audio':
      case 'video':
        return getAttributeValue(id, 'controls') !== null;
      case 'dialog':
      case 'camera':
      case 'geolocation':
      case 'install':
      case 'microphone':
      case 'usermedia':
        return true;
      default:
        break;
    }
  }
  return isEditingHost(id) && (parentOf(id) === 0 || !isEditingHost(parentOf(id)));
};

const flatChildren = (id: number): number[] => {
  const element = kindOf(id) === NodeType.ELEMENT;
  const shadow = element ? hooks.shadowRootOf(id) : 0;
  if (shadow !== 0) {
    return [...childrenOf(shadow)];
  }
  if (element && isSlot(id) && isShadowRootId(rootOf(id))) {
    const assigned = [...childrenOf(hooks.shadowHost(rootOf(id)))].filter((child) => hooks.assignedSlot(child) === id);
    return assigned.length > 0 ? assigned : [...childrenOf(id)];
  }
  return [...childrenOf(id)];
};

const hasKeyboardFocusableDescendant = (id: number): boolean => {
  return flatChildren(id).some((child) => {
    if (kindOf(child) !== NodeType.ELEMENT) {
      return false;
    }
    const focusable = canFocus(child) && tabIndexOf(child) >= 0;
    if (focusable && focusableArea(child)) {
      return true;
    }
    return hasKeyboardFocusableDescendant(child) || (focusable && isUserScrollable(child));
  });
};

const isFocusableScroller = (id: number): boolean =>
  isUserScrollable(id) && (focusedElement(ownerDocumentOf(id)) === id || !hasKeyboardFocusableDescendant(id));

export const focusedElement = (document: number): number => documentState(document).activeElement;

const contentDocument = (element: number): number => {
  const window = hooks.contentWindow(element);
  return window === null ? 0 : nodeId(Reflect.get(window, 'document') as object);
};

export const topLevelFocusedElement = (document: number): number => {
  let focused = focusedElement(topLevelDocument(document));
  for (let inner = focused === 0 ? 0 : contentDocument(focused); inner !== 0;) {
    const nested = focusedElement(inner);
    if (nested === 0) {
      break;
    }
    focused = nested;
    inner = contentDocument(nested);
  }
  return focused;
};

const withFocus = new Set<number>();

export const focusedDocuments = (): Set<number> => withFocus;

export const frameOf = (document: number): Realm['frame'] => {
  const R = documentRealm(document);
  return R !== undefined && R.document === document ? R.frame : undefined;
};

const blurFrameContents = (element: number): void => {
  const document = contentDocument(element);
  if (document !== 0 && documentState(document).activeElement !== 0) {
    setFocus(realmOfNode(document), document, 0);
  }
};

const focusContainers = (document: number): boolean => {
  let changed = false;
  for (let frame = frameOf(document); frame !== undefined; frame = frameOf(ownerDocumentOf(frame.element))) {
    const parent = ownerDocumentOf(frame.element);
    const state = documentState(parent);
    const previous = state.activeElement;
    if (previous === frame.element) {
      return changed;
    }
    changed = true;
    state.activeElement = frame.element;
    withFocus.add(parent);
    if (
      previous !== 0 &&
      namespaceOf(previous) === NamespaceCode.HTML &&
      ['iframe', 'frame'].includes(elementLocalName(previous))
    ) {
      blurFrameContents(previous);
    }
    if (previous !== 0) {
      fire(frame.parent, wrap(previous)!, 'blur', { composed: true, relatedTarget: null }, IFACE.FocusEvent);
      handleInterestChange(frame.parent, previous, false, true);
      fire(
        frame.parent,
        wrap(previous)!,
        'focusout',
        { bubbles: true, composed: true, relatedTarget: null },
        IFACE.FocusEvent,
      );
    }
    handleInterestChange(frame.parent, frame.element, true, true);
  }
  return changed;
};

let focusChanges = 0;

export const focusVersion = (): number => focusChanges;

let activated = 0;
let activatedRealm: Realm | undefined;
let keyboardActivated = false;

export const setActivated = (id: number, keyboard: boolean): void => {
  if (activated !== id || keyboardActivated !== keyboard) {
    activated = id;
    activatedRealm = id === 0 ? undefined : realmOfNode(id);
    keyboardActivated = keyboard;
    focusChanges++;
  }
};

export const isKeyboardActivated = (id: number): boolean => keyboardActivated && activated === id;

export const activeElements = (): Set<number> => {
  const active = new Set<number>();
  if (
    activated === 0 ||
    (read(activated, NodeField.KIND) & NodeFlag.CONNECTED) === 0 ||
    realmOfNode(activated) !== activatedRealm
  ) {
    return active;
  }
  if (keyboardActivated) {
    return active.add(activated);
  }
  for (let node = activated; node !== 0; node = flatParent(node)) {
    if (kindOf(node) !== NodeType.ELEMENT || (read(node, NodeField.KIND) & NodeFlag.CONNECTED) === 0) {
      continue;
    }
    active.add(node);
    if (namespaceOf(node) === NamespaceCode.HTML && elementLocalName(node) === 'label') {
      const control = labeledControl(node);
      for (let ancestor = control; ancestor !== 0; ancestor = flatParent(ancestor)) {
        if (kindOf(ancestor) === NodeType.ELEMENT) {
          active.add(ancestor);
        }
        if (inTopLayer(ancestor)) {
          break;
        }
      }
    }
    if (inTopLayer(node)) {
      break;
    }
  }
  return active;
};

const setFocus = (R: Realm, document: number, target: number): boolean => {
  focusChanges++;
  const state = documentState(document);
  const old = state.activeElement;
  if (target === 0) {
    withFocus.delete(document);
  } else {
    withFocus.add(document);
  }
  if (old === target) {
    return target !== 0 && focusContainers(document);
  }
  if (old !== 0) {
    commitUserInput(R, old);
    if (activeElements().has(old)) {
      setActivated(0, false);
    }
    state.activeElement = 0;
    if (namespaceOf(old) === NamespaceCode.HTML && ['iframe', 'frame'].includes(elementLocalName(old))) {
      blurFrameContents(old);
    }
    fire(
      R,
      wrap(old)!,
      'blur',
      { composed: true, relatedTarget: target === 0 ? null : wrap(target) },
      IFACE.FocusEvent,
    );
    handleInterestChange(R, old, false, true);
    fire(
      R,
      wrap(old)!,
      'focusout',
      { bubbles: true, composed: true, relatedTarget: target === 0 ? null : wrap(target) },
      IFACE.FocusEvent,
    );
    if (state.activeElement !== 0) {
      return false;
    }
  }
  if (target !== 0 && (read(target, NodeField.KIND) & NodeFlag.CONNECTED) === 0) {
    withFocus.delete(document);
    return false;
  }
  if (target !== 0) {
    enableMutationLog();
    state.activeElement = target;
    focusContainers(document);
    fire(R, wrap(target)!, 'focus', { composed: true, relatedTarget: old === 0 ? null : wrap(old) }, IFACE.FocusEvent);
    handleInterestChange(R, target, true, true);
    if (state.activeElement !== target) {
      return false;
    }
    fire(
      R,
      wrap(target)!,
      'focusin',
      { bubbles: true, composed: true, relatedTarget: old === 0 ? null : wrap(old) },
      IFACE.FocusEvent,
    );
    return state.activeElement === target;
  }
  return true;
};

const delegatesFocus = (id: number): boolean => {
  const shadow = hooks.shadowRootOf(id);
  return shadow !== 0 && hooks.delegatesFocus(shadow);
};

const isFocusableArea = (id: number): boolean => isFocusable(id) && !delegatesFocus(id);

const isDialog = (id: number): boolean => namespaceOf(id) === NamespaceCode.HTML && elementLocalName(id) === 'dialog';

const focusableAreaFor = (id: number): number => {
  if (!delegatesFocus(id)) {
    return 0;
  }
  const focused = focusedElement(ownerDocumentOf(id));
  return focused !== 0 && isShadowIncludingInclusiveAncestor(id, focused) ? focused : focusDelegate(id);
};

export const autofocusDelegate = (target: number): number => {
  for (let node = following(target, target); node !== 0; node = following(node, target)) {
    if (kindOf(node) !== NodeType.ELEMENT || getAttributeValue(node, 'autofocus') === null) {
      continue;
    }
    const area = isFocusableArea(node) ? node : focusableAreaFor(node);
    if (area !== 0) {
      return area;
    }
  }
  return 0;
};

export const focusDelegate = (target: number): number => {
  const shadow = kindOf(target) === NodeType.ELEMENT ? hooks.shadowRootOf(target) : 0;
  if (shadow !== 0 && !hooks.delegatesFocus(shadow)) {
    return 0;
  }
  const where = shadow === 0 ? target : shadow;
  const autofocus = autofocusDelegate(where);
  if (autofocus !== 0) {
    return autofocus;
  }
  const dialog = isDialog(target);
  for (let node = following(where, where); node !== 0; node = following(node, where)) {
    if (kindOf(node) !== NodeType.ELEMENT) {
      continue;
    }
    const candidate = isFocusableArea(node) && (!dialog || tabIndexOf(node) >= 0);
    const area = candidate ? node : focusableAreaFor(node);
    if (area !== 0) {
      return area;
    }
  }
  return 0;
};

let pointerFocus = false;

export const notePointerFocus = (pending: boolean): void => {
  pointerFocus = pending;
};

export const noteKeyboardInput = (document: number): void => {
  const state = documentState(document);
  if (!state.focusVisible) {
    state.focusVisible = true;
    focusChanges++;
  }
};

export const focus = (R: Realm, id: number, options: unknown): boolean => {
  const target = delegatesFocus(id) ? focusableAreaFor(id) : isFocusable(id) ? id : 0;
  if (target === 0 || (isCapabilityElement(target) && !hasTransientActivation(realmOfNode(target)))) {
    return false;
  }
  const document = ownerDocumentOf(id);
  const state = documentState(document);
  const requested = (options as { focusVisible?: boolean } | null | undefined)?.focusVisible;
  state.focusVisible = requested ?? (!pointerFocus && state.focusVisible);
  const updated = setFocus(R, document, target);
  scheduleRendering(R);
  return updated;
};

export const blur = (R: Realm, id: number): void => {
  const document = ownerDocumentOf(id);
  const focused = focusedElement(document);
  if (
    focused === id ||
    (focused !== 0 && delegatesFocus(id) && isShadowIncludingInclusiveAncestor(hooks.shadowRootOf(id), focused))
  ) {
    setFocus(R, document, 0);
  }
};

export const focusRemoved = (node: number, parent: number): void => {
  const document = ownerDocumentOf(parent);
  const state = documentState(document);
  const focused = state.activeElement;
  if (focused !== 0 && isShadowIncludingInclusiveAncestor(node, focused)) {
    focusFixup(document, focused);
    state.navigationStart = parent;
  } else if (state.navigationStart && isShadowIncludingInclusiveAncestor(node, state.navigationStart)) {
    state.navigationStart = parent;
  }
};

export const keyboardFocus = (R: Realm, id: number, options: object): void => {
  focus(R, id, options);
  if (containsFocus(id)) {
    scrollIntoView(R, id, { block: 'nearest', inline: 'nearest' });
  }
};

export const containsFocus = (id: number): boolean => {
  const focused = focusedElement(ownerDocumentOf(id));
  return focused !== 0 && isShadowIncludingInclusiveAncestor(id, focused);
};

export const activeElement = (root: number): object | null => {
  const document = ownerDocumentOf(root);
  const focused = focusedElement(document);
  let candidate =
    focused !== 0 && (read(focused, NodeField.KIND) & NodeFlag.CONNECTED) !== 0 && ownerDocumentOf(focused) === document
      ? focused
      : document;
  for (
    let top = rootOf(candidate);
    isShadowRootId(top) && !isShadowIncludingInclusiveAncestor(top, root);
    top = rootOf(candidate)
  ) {
    candidate = hooks.shadowHost(top);
  }
  if (rootOf(candidate) !== root) {
    return null;
  }
  if (candidate !== document) {
    return wrap(candidate);
  }
  const body = bodyOf(document);
  if (body !== 0) {
    return wrap(body);
  }
  return wrap(documentElementOf(document));
};

const autofocusCandidates = new Map<number, number[]>();
const autofocusProcessed = new Set<number>();

export const autofocusInserted = (id: number): void => {
  const document = ownerDocumentOf(id);
  if (!documentState(document).browsingContext) {
    return;
  }
  const top = topLevelDocument(document);
  if (autofocusProcessed.has(top)) {
    return;
  }
  const candidates = (autofocusCandidates.get(top) ?? []).filter((candidate) => candidate !== id);
  candidates.push(id);
  autofocusCandidates.set(top, candidates);
  scheduleRendering(realmOfNode(top));
};

export const autofocusDone = (document: number): void => {
  const top = topLevelDocument(document);
  autofocusCandidates.delete(top);
  autofocusProcessed.add(top);
};

export const hasAutofocusCandidates = (document: number): boolean => autofocusCandidates.has(document);

const hasTargetElement = (document: number): boolean => targetElement(document, documentState(document).url) !== 0;

export const flushAutofocusCandidates = (top: number): void => {
  const candidates = autofocusCandidates.get(top);
  if (candidates === undefined || autofocusProcessed.has(top)) {
    return;
  }
  if (focusedElement(top) !== 0 || hasTargetElement(top)) {
    autofocusDone(top);
    return;
  }
  while (candidates.length > 0) {
    const element = candidates.shift()!;
    const document = ownerDocumentOf(element);
    if (!documentState(document).browsingContext || topLevelDocument(document) !== top) {
      continue;
    }
    let blocked = false;
    for (let current = document; current !== 0;) {
      blocked ||= hasTargetElement(current);
      const frame = frameOf(current);
      current = frame === undefined ? 0 : ownerDocumentOf(frame.element);
    }
    if (blocked) {
      continue;
    }
    const target = isFocusableArea(element) ? element : focusableAreaFor(element);
    if (target !== 0) {
      autofocusDone(top);
      focus(realmOfNode(target), target, {});
      return;
    }
  }
  autofocusCandidates.delete(top);
};

export const forgetAutofocus = (documents: number[]): void => {
  for (const document of documents) {
    autofocusCandidates.delete(document);
    autofocusProcessed.delete(document);
  }
};

export const inertFixup = (id: number): void => {
  const document = ownerDocumentOf(id);
  const focused = focusedElement(document);
  if (focused !== 0 && isInert(focused)) {
    focusFixup(document, focused);
  }
};

export const focusFixup = (document: number, removed: number): void => {
  const state = documentState(document);
  if (state.activeElement !== 0 && isInclusiveAncestor(removed, state.activeElement)) {
    state.activeElement = 0;
    withFocus.delete(document);
  }
};

const tabIndexOf = (id: number): number =>
  parseInteger(getAttributeValue(id, 'tabindex') ?? '') ?? (isDialog(id) && !isEditingHost(id) ? -1 : 0);

export const isInert = (id: number): boolean => {
  const blocker = blockingDialog(ownerDocumentOf(id));
  if (blocker !== 0) {
    let node = id;
    while (node !== 0 && node !== blocker) {
      node = flatParent(node);
    }
    if (node === 0) {
      return true;
    }
  }
  for (let node = id; node !== 0; node = isShadowRootId(node) ? hooks.shadowHost(node) : parentOf(node)) {
    if (
      kindOf(node) === NodeType.ELEMENT &&
      (getAttributeValue(node, 'inert') !== null || (isSelectButton(node) && selectPickerOf(parentOf(node)) !== 0))
    ) {
      return true;
    }
    if (node === blocker) {
      break;
    }
  }
  return false;
};

const flatTreeElements = (document: number): number[] => {
  const elements: number[] = [];
  const visit = (node: number): void => {
    for (const child of flatChildren(node)) {
      if (kindOf(child) === NodeType.ELEMENT) {
        elements.push(child);
        visit(child);
      }
    }
  };
  visit(document);
  return elements;
};

const READING_FLOW_DISPLAYS: Record<string, string[]> = {
  flex: ['flex-visual', 'flex-flow', 'source-order'],
  'inline-flex': ['flex-visual', 'flex-flow', 'source-order'],
  grid: ['grid-rows', 'grid-columns', 'grid-order', 'source-order'],
  'inline-grid': ['grid-rows', 'grid-columns', 'grid-order', 'source-order'],
  block: ['source-order'],
  'inline-block': ['source-order'],
  'flow-root': ['source-order'],
  'list-item': ['source-order'],
};

const readingFlowScopes = (positions: Map<number, number>) => {
  const modes = new Map<number, string>();
  const containers = new Map<number, number>();
  const value = (id: number, property: string): string => binding.computedValue(id, property) ?? '';
  const modeOf = (id: number): string => {
    let mode = modes.get(id);
    if (mode === undefined) {
      const flow = kindOf(id) === NodeType.ELEMENT ? value(id, 'reading-flow') : '';
      mode =
        flow !== '' && flow !== 'normal' && READING_FLOW_DISPLAYS[value(id, 'display')]?.includes(flow) ? flow : '';
      modes.set(id, mode);
    }
    return mode;
  };
  const isContents = (id: number): boolean => value(id, 'display') === 'contents';
  const containerOf = (id: number): number => {
    let container = containers.get(id);
    if (container === undefined) {
      const parent = flatParent(id);
      container =
        parent === 0 || kindOf(parent) !== NodeType.ELEMENT
          ? 0
          : modeOf(parent) !== ''
            ? parent
            : isContents(parent)
              ? containerOf(parent)
              : 0;
      containers.set(id, container);
    }
    return container;
  };
  const isFlowOwner = (id: number): boolean => modeOf(id) !== '' || containerOf(id) !== 0;
  const transparent = (id: number): boolean => isSlot(id) && isContents(id) && containerOf(id) !== 0;
  const ownerParent = (id: number): number => {
    let parent = flatParent(id);
    while (parent !== 0 && kindOf(parent) === NodeType.ELEMENT && transparent(parent)) {
      parent = flatParent(parent);
    }
    return parent;
  };
  const ordersFlow = (id: number): boolean => modeOf(id) !== '' || (containerOf(id) !== 0 && isContents(id));
  const keys = new Map<number, number[]>();
  const compare = (a: number[], b: number[]): number => {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      if (a[i] !== b[i]) {
        return a[i] < b[i] ? -1 : 1;
      }
    }
    return a.length - b.length;
  };
  const keyOf = (id: number, members: (owner: number) => number[]): number[] => {
    let key = keys.get(id);
    if (key !== undefined) {
      return key;
    }
    const index = positions.get(id) ?? 0;
    const container = containerOf(id);
    if (isContents(id)) {
      key = members(id)
        .map((member) => keyOf(member, members))
        .reduce<number[] | undefined>(
          (min, next) => (min === undefined || compare(next, min) < 0 ? next : min),
          undefined,
        );
      key ??= [2, 0, index];
    } else if (value(id, 'position') === 'absolute' || value(id, 'position') === 'fixed') {
      key = [1, Number(value(id, 'reading-order')) || 0, index];
    } else {
      const readingOrder = Number(value(id, 'reading-order')) || 0;
      const order = Number(value(id, 'order')) || 0;
      const mode = modeOf(container);
      if (mode === 'grid-order') {
        key = [0, readingOrder, order, index];
      } else if (mode === 'flex-flow') {
        const reversed = value(container, 'flex-direction').endsWith('-reverse') ? -1 : 1;
        key = [0, readingOrder, order * reversed, index * reversed];
      } else if (mode === 'source-order') {
        key = [0, readingOrder, index];
      } else {
        const box = hooks.borderBox(id) ?? [0, 0, 0, 0];
        const writing = value(container, 'writing-mode');
        const rtl = value(container, 'direction') === 'rtl';
        const vertical = writing.startsWith('vertical') || writing.startsWith('sideways');
        const [blockStart, inlineStart, blockEnd, inlineEnd] = vertical
          ? [box[0], box[1], box[0] + box[2], box[1] + box[3]]
          : [box[1], box[0], box[1] + box[3], box[0] + box[2]];
        const block = writing.endsWith('-rl') ? -blockEnd : blockStart;
        const inline = rtl ? -inlineEnd : inlineStart;
        key =
          mode === 'grid-columns' ? [0, readingOrder, inline, block, index] : [0, readingOrder, block, inline, index];
      }
    }
    keys.set(id, key);
    return key;
  };
  return {
    ownerParent,
    isFlowOwner: (id: number) => isFlowOwner(id) && !transparent(id),
    ordersFlow,
    sort: (ids: number[], members: (owner: number) => number[]) =>
      ids.sort((a, b) => compare(keyOf(a, members), keyOf(b, members))),
  };
};

const focusScopes = (document: number, elements: number[]) => {
  const triggers = new Set(showingPopovers().map(popoverTrigger));
  const positions = new Map(elements.map((id, index) => [id, index]));
  const flow = readingFlowScopes(positions);
  const isOwner = (id: number): boolean =>
    hooks.shadowRootOf(id) !== 0 || triggers.has(id) || isSlot(id) || flow.isFlowOwner(id);
  const owners = new Map<number, number>();
  const inPopover = new Set<number>();
  const ownerOf = (id: number): number => {
    let owner = owners.get(id);
    if (owner !== undefined) {
      return owner;
    }
    const parent = parentOf(id);
    const flowParent = flow.ownerParent(id);
    if (flowParent !== 0 && kindOf(flowParent) === NodeType.ELEMENT && flow.isFlowOwner(flowParent)) {
      owner = flowParent;
    } else if (parent === 0) {
      owner = 0;
    } else if (kindOf(parent) === NodeType.ELEMENT && hooks.shadowRootOf(parent) !== 0) {
      owner = hooks.assignedSlot(id);
    } else if (isShadowRootId(parent)) {
      owner = hooks.shadowHost(parent);
    } else if (isSlot(parent) && isShadowRootId(rootOf(parent))) {
      owner = [...childrenOf(hooks.shadowHost(rootOf(parent)))].some((child) => hooks.assignedSlot(child) === parent)
        ? 0
        : parent;
    } else if (parent === documentElementOf(document) || kindOf(parent) !== NodeType.ELEMENT) {
      owner = document;
    } else if (popoverTrigger(id) !== 0 && !isInclusiveAncestor(id, popoverTrigger(id))) {
      owner = popoverTrigger(id);
      inPopover.add(id);
    } else {
      owner = ownerOf(parent);
      if (inPopover.has(parent)) {
        inPopover.add(id);
      }
    }
    owners.set(id, owner);
    return owner;
  };
  const members = new Map<number, number[]>();
  for (const id of elements) {
    const owner = ownerOf(id);
    const list = members.get(owner);
    if (list === undefined) {
      members.set(owner, [id]);
    } else {
      list.push(id);
    }
  }
  const orders = new Map<number, number[]>();
  const membersOf = (owner: number): number[] => members.get(owner) ?? [];
  const ordered = (owner: number): number[] => {
    let order = orders.get(owner);
    if (order === undefined) {
      const listed = membersOf(owner).filter((id) => (isOwner(id) || isFocusable(id)) && tabIndexOf(id) >= 0);
      if (flow.ordersFlow(owner)) {
        order = flow.sort(listed, membersOf);
      } else {
        const scope = [...listed.filter((id) => inPopover.has(id)), ...listed.filter((id) => !inPopover.has(id))];
        const positive = scope.filter((id) => tabIndexOf(id) > 0).sort((a, b) => tabIndexOf(a) - tabIndexOf(b));
        order = [...positive, ...scope.filter((id) => tabIndexOf(id) === 0)];
      }
      orders.set(owner, order);
    }
    return order;
  };
  return { isOwner, ownerOf: (id: number) => ownerOf(id) || document, ordered };
};

const sequentialCandidate = (document: number, elements: number[], start: number, backward: boolean): number => {
  const { isOwner, ownerOf, ordered } = focusScopes(document, elements);
  const position = new Map(elements.map((id, index) => [id, index]));
  const tabStop = (id: number): boolean => {
    const select = elementLocalName(id) === 'option' ? selectOf(id) : 0;
    return select === 0 || !isListBoxBase(select) || listBoxTabStop(select) === id;
  };
  const suitable = (id: number): boolean =>
    (id === start || (isRadioNavigationTarget(id) && tabStop(id))) && isFocusable(id) && !delegatesFocus(id);
  const step = backward ? -1 : 1;
  const visiting = new Set<number>();
  const search = (owner: number, from: number): number => {
    if (visiting.has(owner)) {
      return 0;
    }
    const items = ordered(owner);
    let index = items.indexOf(from);
    if (from === 0) {
      index = backward ? items.length : -1;
    } else if (index === -1) {
      const at = position.get(from) ?? -1;
      let nearest = -1;
      items.forEach((id, candidate) => {
        const place = position.get(id)!;
        if (
          (backward ? place < at : place > at) &&
          (nearest === -1 || place > position.get(items[nearest])! === backward)
        ) {
          nearest = candidate;
        }
      });
      if (nearest === -1) {
        return 0;
      }
      index = nearest - step;
    }
    visiting.add(owner);
    try {
      for (let i = index + step; i >= 0 && i < items.length; i += step) {
        const item = items[i];
        if (!backward && suitable(item)) {
          return item;
        }
        const inner = isOwner(item) ? search(item, 0) : 0;
        if (inner !== 0) {
          return inner;
        }
        if (backward && suitable(item)) {
          return item;
        }
      }
      return 0;
    } finally {
      visiting.delete(owner);
    }
  };
  if (start === 0) {
    return search(document, 0);
  }
  if (!backward && isOwner(start)) {
    const inner = search(start, 0);
    if (inner !== 0) {
      return inner;
    }
  }
  let current = start;
  const climbed = new Set<number>();
  for (let scope = ownerOf(start); ; scope = ownerOf(scope)) {
    const found = search(scope, current);
    if (found !== 0) {
      return found;
    }
    if (scope === document || climbed.has(scope)) {
      return 0;
    }
    climbed.add(scope);
    if (backward && suitable(scope) && ordered(ownerOf(scope)).includes(scope)) {
      return scope;
    }
    current = scope;
  }
};

export const setNavigationStart = (node: number): void => {
  enableMutationLog();
  documentState(ownerDocumentOf(node)).navigationStart = node;
};

export const navigateSequentially = (R: Realm, document: number, backward: boolean): void => {
  const elements = flatTreeElements(document);
  const focused = focusedElement(document);
  const marked = documentState(document).navigationStart ?? 0;
  const start =
    marked !== 0 &&
    (read(marked, NodeField.KIND) & NodeFlag.CONNECTED) !== 0 &&
    (focused === 0 || isInclusiveAncestor(focused, marked))
      ? marked
      : focused;
  const next = navigableCandidate(document, elements, start, backward);
  if (next !== 0) {
    keyboardFocus(realmOfNode(next), next, {});
  } else if (focused !== 0) {
    blur(R, focused);
  }
};

const navigableCandidate = (document: number, elements: number[], start: number, backward: boolean): number => {
  let from = start;
  for (;;) {
    const candidate = sequentialCandidate(document, elements, from, backward);
    if (candidate === 0) {
      const frame = frameOf(document);
      if (frame === undefined) {
        return 0;
      }
      const parent = ownerDocumentOf(frame.element);
      return navigableCandidate(parent, flatTreeElements(parent), frame.element, backward);
    }
    const inner = contentDocument(candidate);
    if (inner === 0 || documentElementOf(inner) === 0) {
      return candidate;
    }
    const nested = innerCandidate(inner, backward);
    if (nested !== 0) {
      return nested;
    }
    from = candidate;
  }
};

const innerCandidate = (document: number, backward: boolean): number => {
  const elements = flatTreeElements(document);
  let from = 0;
  for (;;) {
    const candidate = sequentialCandidate(document, elements, from, backward);
    const inner = candidate === 0 ? 0 : contentDocument(candidate);
    if (candidate === 0 || inner === 0 || documentElementOf(inner) === 0) {
      return candidate;
    }
    const nested = innerCandidate(inner, backward);
    if (nested !== 0) {
      return nested;
    }
    from = candidate;
  }
};
