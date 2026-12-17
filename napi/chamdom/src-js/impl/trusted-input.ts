import { IFACE } from '../generated/ids';
import { domException } from '../errors';
import { NodeType, binding, elementLocalName } from '../native';
import { Platform } from '../platform';
import { nodeId, ownerDocumentOf, realmOfNode, wrap } from '../wrap';
import { lightDismissDialogs } from './dialog';
import { getAttributeValue } from './element';
import { createEvent, dispatch, dropCancelableIfPassive, eventState, fire } from './events';
import {
  frameOf,
  isKeyboardActivated,
  keyboardFocus,
  navigateSequentially,
  noteKeyboardInput,
  notePointerFocus,
  setActivated,
  setNavigationStart,
} from './focus';
import { checkRadio, isDisabled, nextRadio, noteUserInput } from './forms';
import { inputType } from './input-types';
import { implicitSubmission } from './submission';
import { stepSelect } from './select';
import { keyboardScroll, metrics, paddingOrigin } from './geometry';
import { enableMutationLog } from './observers';
import { pointerSelection } from './selection';
import { hooks } from './hooks';
import { idOfSelf } from './node';
import { setPointedElement } from './states';
import { fullscreenElementOf, fullyExitFullscreen, topLevelDocument } from './fullscreen';
import { isShadowRootId, kindOf, parentOf } from './tree';
import { optionAccessKey, selectDefaultAction } from './picker';
import {
  connected,
  flatParent,
  isButton,
  isHTMLElement,
  lightDismiss,
  notifyUserActivation,
  processCloseWatchers,
  windowFullyActive,
} from './popover';
import { interestButtonActivation, loseAllInterest, noteDesignatedElement } from './interest';
import type { Pointer, TrustedInput as Input } from '../types/html';
import type { Realm } from '../types/realm';

const keyboardActivatable = (id: number, space: boolean): boolean => {
  if (!isHTMLElement(id)) {
    return false;
  }
  const name = elementLocalName(id);
  return (
    isButton(id) ||
    name === 'summary' ||
    (space && name === 'input' && (inputType(id) === 'checkbox' || inputType(id) === 'radio'))
  );
};

const MOUSE_TYPES = new Set(['mousedown', 'mousemove', 'mouseup']);

const ACTIVATION_TYPES = new Set(['keydown', 'mousedown', 'pointerdown', 'pointerup', 'touchend']);

const ARROW_KEYS = new Set(['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight']);

const inputs = new WeakMap<Realm, Input>();

const inputOf = (R: Realm): Input => {
  let top = R;
  while (top.frame !== undefined) {
    top = top.frame.parent;
  }
  let input = inputs.get(top);
  if (input === undefined) {
    input = { pointers: new Map(), mouseOver: [] };
    inputs.set(top, input);
  }
  return input;
};

const BOUNDARY_TRIGGERS = new Set(['pointerdown', 'pointermove', 'pointerup', 'mousedown', 'mousemove', 'mouseup']);

const framePath = (node: number): number[] => {
  const path = [node];
  for (
    let frame = frameOf(ownerDocumentOf(node));
    frame !== undefined;
    frame = frameOf(ownerDocumentOf(frame.element))
  ) {
    path.unshift(frame.element);
  }
  return path;
};

const documentOrigin = (document: number): [number, number] => {
  let [x, y] = [0, 0];
  for (let frame = frameOf(document); frame !== undefined; frame = frameOf(ownerDocumentOf(frame.element))) {
    const origin = paddingOrigin(frame.element);
    const box = metrics(frame.element);
    if (origin !== null && box !== null) {
      x += origin[0] + box.padding[3];
      y += origin[1] + box.padding[0];
    }
  }
  return [x, y];
};

const flatChain = (node: number): number[] => {
  const chain: number[] = [];
  for (let current = node; current !== 0; current = flatParent(current)) {
    if (kindOf(current) === NodeType.ELEMENT) {
      chain.push(current);
    }
  }
  return chain;
};

const boundaryEvents = (
  kind: 'pointer' | 'mouse',
  old: number[],
  next: number[],
  base: number,
  init: Record<string, unknown>,
): void => {
  let common = 0;
  while (common < old.length && common < next.length && old[common] === next[common]) {
    common++;
  }
  if (common === old.length && common === next.length) {
    return;
  }
  if (kind === 'mouse' || init.pointerType !== 'touch') {
    for (const id of old.slice(common)) {
      setPointedElement('hover', ownerDocumentOf(id), 0);
    }
    for (const id of next.slice(common)) {
      setPointedElement('hover', ownerDocumentOf(id), id);
    }
  }
  const [baseX, baseY] = documentOrigin(base);
  const send = (target: number, type: string, related: number): void => {
    const document = ownerDocumentOf(target);
    const [x, y] = documentOrigin(document);
    const boundary = !type.endsWith('enter') && !type.endsWith('leave');
    const event = createEvent(
      realmOfNode(target),
      kind === 'pointer' ? IFACE.PointerEvent : IFACE.MouseEvent,
      type,
      {
        ...init,
        bubbles: boundary,
        cancelable: boundary,
        composed: boundary,
        view: document === base ? init.view : hooks.defaultView(document),
        clientX: Number(init.clientX ?? 0) + baseX - x,
        clientY: Number(init.clientY ?? 0) + baseY - y,
        button: kind === 'pointer' ? -1 : 0,
        detail: 0,
        relatedTarget: related === 0 ? null : wrap(related),
      },
      undefined,
      true,
    );
    dispatchTrustedEvent(wrap(target)!, event);
  };
  for (let level = old.length - 1; level >= common; level--) {
    const target = old[level];
    const related = level === common ? (next[level] ?? 0) : 0;
    send(target, `${kind}out`, related);
    const keep = new Set(related === 0 ? [] : flatChain(related));
    for (const id of flatChain(target)) {
      if (keep.has(id)) {
        break;
      }
      send(id, `${kind}leave`, related);
    }
  }
  for (let level = common; level < next.length; level++) {
    const target = next[level];
    const related = level === common ? (old[level] ?? 0) : 0;
    send(target, `${kind}over`, related);
    const keep = new Set(related === 0 ? [] : flatChain(related));
    const entered = flatChain(target).filter((id) => !keep.has(id));
    for (const id of entered.reverse()) {
      send(id, `${kind}enter`, related);
    }
  }
};

const updateBoundary = (
  kind: 'pointer' | 'mouse',
  input: Input,
  pointer: Pointer | undefined,
  node: number,
  init: object,
): void => {
  const old = pointer === undefined ? input.mouseOver : pointer.over;
  const next = node === 0 ? [] : framePath(node);
  if (pointer === undefined) {
    input.mouseOver = next;
  } else {
    pointer.over = next;
  }
  enableMutationLog();
  boundaryEvents(kind, old, next, node === 0 ? ownerDocumentOf(old[old.length - 1] ?? 0) : ownerDocumentOf(node), {
    ...(init as Record<string, unknown>),
  });
};

export const pointerRemoved = (node: number, parent: number): void => {
  const removed = (id: number): boolean => {
    for (
      let current = id;
      current !== 0;
      current = isShadowRootId(current) ? hooks.shadowHost(current) : parentOf(current)
    ) {
      if (current === node) {
        return true;
      }
    }
    return false;
  };
  const replace = (path: number[]): number[] => {
    const index = path.findIndex(removed);
    return index === -1 ? path : [...path.slice(0, index), ...(kindOf(parent) === NodeType.ELEMENT ? [parent] : [])];
  };
  const input = inputOf(realmOfNode(parent));
  input.mouseOver = replace(input.mouseOver);
  for (const pointer of input.pointers.values()) {
    pointer.over = replace(pointer.over);
    if (pointer.pending !== 0 && removed(pointer.pending)) {
      pointer.pending = 0;
    }
  }
};

const POINTER_TYPES = new Set([
  'pointerover',
  'pointerenter',
  'pointerdown',
  'pointermove',
  'pointerup',
  'pointercancel',
  'pointerout',
  'pointerleave',
]);

const pointerOf = (R: Realm, id: number): Pointer => {
  const { pointers } = inputOf(R);
  let pointer = pointers.get(id);
  if (pointer === undefined) {
    pointer = { pressed: false, pending: 0, override: 0, over: [] };
    pointers.set(id, pointer);
  }
  return pointer;
};

const processPendingCapture = (R: Realm, pointerId: number, init: Record<string, unknown>): void => {
  const pointer = pointerOf(R, pointerId);
  const event = { bubbles: true, composed: true, pointerId, pointerType: init.pointerType, isPrimary: init.isPrimary };
  if (pointer.override !== 0 && pointer.override !== pointer.pending && connected(pointer.override)) {
    fire(R, wrap(pointer.override)!, 'lostpointercapture', event, IFACE.PointerEvent);
  }
  if (pointer.pending !== 0 && pointer.pending !== pointer.override) {
    fire(R, wrap(pointer.pending)!, 'gotpointercapture', event, IFACE.PointerEvent);
  }
  pointer.override = pointer.pending;
};

const activePointer = (R: Realm, pointerId: number): Pointer => {
  const pointer = inputOf(R).pointers.get(pointerId) ?? (pointerId === 1 ? pointerOf(R, 1) : undefined);
  if (pointer === undefined) {
    throw domException(R, 'NotFoundError', 'There is no active pointer with the given id.');
  }
  return pointer;
};

const POINTER_CAPTURE = {
  setPointerCapture(R: Realm, self: Platform, pointerId: number): void {
    const pointer = activePointer(R, pointerId);
    const id = idOfSelf(self);
    if (!connected(id)) {
      throw domException(R, 'InvalidStateError', 'The element is not connected.');
    }
    if (pointer.pressed) {
      enableMutationLog();
      pointer.pending = id;
    }
  },
  releasePointerCapture(R: Realm, self: Platform, pointerId: number): void {
    const pointer = activePointer(R, pointerId);
    if (pointer.pending === idOfSelf(self)) {
      pointer.pending = 0;
    }
  },
  hasPointerCapture: (R: Realm, self: Platform, pointerId: number) =>
    inputOf(R).pointers.get(pointerId)?.pending === idOfSelf(self),
};

const accessKeyElement = (document: number, key: string): number => {
  if (Array.from(key).length !== 1) {
    return 0;
  }
  return (
    (binding.querySelectorAll(document, '[accesskey]') ?? []).find((id) => {
      const assigned = (getAttributeValue(id, 'accesskey') ?? '')
        .split(/[\t\n\f\r ]+/)
        .find((token) => Array.from(token).length === 1);
      return assigned !== undefined && assigned.toLowerCase() === key.toLowerCase();
    }) ?? 0
  );
};

export const dispatchTrustedEvent = (target: object, event: object): boolean => {
  const impl = Platform.unwrap(event)!;
  const state = eventState(impl);
  const R = state.realm;
  const init = state.init;
  state.trusted = true;
  if (state.type === 'keydown' && init.key === 'Escape') {
    const document = topLevelDocument(nodeId(target) === 0 ? R.document : ownerDocumentOf(nodeId(target)));
    if (fullscreenElementOf(document) !== 0) {
      fullyExitFullscreen(realmOfNode(document), document);
      return true;
    }
  }
  const pointerId = POINTER_TYPES.has(state.type) && typeof init.pointerId === 'number' ? init.pointerId : undefined;
  const hit = nodeId(target);
  if (pointerId !== undefined) {
    const pointer = pointerOf(R, pointerId);
    if (state.type === 'pointerdown') {
      pointer.pressed = true;
    }
    processPendingCapture(R, pointerId, init);
    if (
      pointer.override !== 0 &&
      connected(pointer.override) &&
      (BOUNDARY_TRIGGERS.has(state.type) || state.type === 'pointercancel')
    ) {
      target = wrap(pointer.override)!;
    }
  }
  const node = nodeId(target);
  if (node !== 0 && BOUNDARY_TRIGGERS.has(state.type)) {
    updateBoundary(
      state.type.startsWith('pointer') ? 'pointer' : 'mouse',
      inputOf(R),
      pointerId === undefined ? undefined : pointerOf(R, pointerId),
      node,
      init,
    );
  }
  if (node !== 0 && state.type === 'pointerover' && init.pointerType !== 'touch') {
    noteDesignatedElement(realmOfNode(node), ownerDocumentOf(node), node);
  }
  if (node !== 0 && state.type === 'pointerdown' && (init.button ?? 0) === 0) {
    setPointedElement('active', ownerDocumentOf(node), node);
  } else if (node !== 0 && (state.type === 'pointerup' || state.type === 'pointercancel')) {
    setPointedElement('active', ownerDocumentOf(node), 0);
  }
  if ((state.type === 'pointerdown' || state.type === 'mousedown') && node !== 0) {
    setActivated(node, false);
  } else if ((state.type === 'pointerup' || state.type === 'mouseup') && !isKeyboardActivated(node)) {
    setActivated(0, false);
  }
  notePointerFocus(false);
  if ((state.type === 'input' || state.type === 'change') && node !== 0) {
    noteUserInput(node, state.type === 'change');
  }
  if (state.type === 'keydown' && node !== 0 && !init.ctrlKey && !init.altKey && !init.metaKey) {
    noteKeyboardInput(ownerDocumentOf(node));
  }
  const global = node === 0 ? R : realmOfNode(node);
  if (
    ACTIVATION_TYPES.has(state.type) &&
    !(state.type === 'keydown' && init.key === 'Escape') &&
    !(state.type === 'pointerdown' && init.pointerType !== 'mouse') &&
    !(state.type === 'pointerup' && init.pointerType === 'mouse')
  ) {
    notifyUserActivation(global);
  }
  const isPointer = state.type === 'pointerdown' || state.type === 'pointerup';
  if (isPointer && node !== 0) {
    lightDismiss(R, node, state.type);
    lightDismissDialogs(node, state.type, Number(init.clientX ?? 0), Number(init.clientY ?? 0));
  }
  dropCancelableIfPassive(impl, target);
  const notCanceled = dispatch(R, impl, target);
  if (pointerId !== undefined && (state.type === 'pointerup' || state.type === 'pointercancel')) {
    const pointer = pointerOf(R, pointerId);
    pointer.pressed = false;
    pointer.pending = 0;
    processPendingCapture(R, pointerId, init);
    const hover = init.pointerType !== 'touch' && state.type === 'pointerup';
    updateBoundary('pointer', inputOf(R), pointer, hover && connected(hit) ? hit : 0, init);
  }
  if (state.type === 'keydown' && init.key === 'Escape' && notCanceled && windowFullyActive(global)) {
    if (!loseAllInterest(global, node === 0 ? R.document : ownerDocumentOf(node))) {
      processCloseWatchers(global);
    }
  }
  if (state.type === 'mousedown' && node !== 0) {
    setNavigationStart(node);
    notePointerFocus(notCanceled);
  }
  if (state.type === 'click' && notCanceled && node !== 0) {
    interestButtonActivation(global, node, init);
  }
  if (node !== 0 && (notCanceled || state.type === 'mouseup') && MOUSE_TYPES.has(state.type)) {
    pointerSelection(global, state.type, init, ownerDocumentOf(node));
  }
  const selectAction = notCanceled && node !== 0 ? selectDefaultAction(global, node, state.type, init) : 'none';
  if (selectAction !== 'none') {
    return selectAction === 'handled';
  }
  if (notCanceled && node !== 0) {
    const arrow = state.type === 'keydown' && ARROW_KEYS.has(init.key as string);
    const radio = arrow ? nextRadio(node, init.key === 'ArrowDown' || init.key === 'ArrowRight') : 0;
    const accessKey =
      state.type === 'keydown' && init.altKey && !init.ctrlKey && !init.metaKey
        ? accessKeyElement(ownerDocumentOf(node), String(init.key))
        : 0;
    if (accessKey !== 0 && optionAccessKey(global, accessKey)) {
      return notCanceled;
    } else if (accessKey !== 0) {
      keyboardFocus(global, accessKey, { focusVisible: true });
      hooks.click(global, accessKey);
    } else if (radio !== 0) {
      keyboardFocus(global, radio, {});
      checkRadio(global, radio);
    } else if (state.type === 'keydown' && (init.key === 'ArrowDown' || init.key === 'ArrowUp')) {
      stepSelect(global, node, init.key === 'ArrowDown');
    } else if (state.type === 'keydown' && init.key === 'Tab') {
      setActivated(0, false);
      setPointedElement('active', ownerDocumentOf(node), 0);
      navigateSequentially(global, ownerDocumentOf(node), init.shiftKey === true);
    } else if (state.type === 'keydown' && init.key === ' ' && keyboardActivatable(node, true) && !isDisabled(node)) {
      setActivated(node, true);
    } else if (state.type === 'keydown' && init.key === 'Enter' && implicitSubmission(global, node)) {
      return notCanceled;
    } else if (
      (state.type === 'keydown' && init.key === 'Enter' && keyboardActivatable(node, false)) ||
      (state.type === 'keyup' && init.key === ' ' && isKeyboardActivated(node))
    ) {
      hooks.click(global, node);
    }
  }
  if (
    notCanceled &&
    node !== 0 &&
    state.type === 'keydown' &&
    !init.ctrlKey &&
    !init.altKey &&
    !init.metaKey &&
    !(init.key === ' ' && keyboardActivatable(node, true))
  ) {
    keyboardScroll(global, node, String(init.key), init.shiftKey === true);
  }
  if (state.type === 'keyup' && init.key === ' ') {
    setActivated(0, false);
  }
  return notCanceled;
};

export const inputImplementations = { Element: POINTER_CAPTURE };
