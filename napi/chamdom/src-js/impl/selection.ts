import { IFACE } from '../generated/ids';
import { domException } from '../errors';
import { NodeType, binding } from '../native';
import { StateImpl } from '../objects';
import { Platform, create } from '../platform';
import { documentRealm, nodeId, wrap } from '../wrap';
import { documentState } from './document';
import { fire } from './events';
import { isInert } from './focus';
import { inputType } from './input-types';
import { textareaValue, inputValue } from './forms';
import { hooks } from './hooks';
import { rangeMoved } from './observers';
import { type RangeImpl, comparePoints, createRange, nodeLength, stringify } from './range';
import { indexOf, kindOf, parentOf, rootOf, shadowIncludingRoot } from './tree';
import { isHTMLName } from './html';
import { applyCallable, getProperty, isCallable } from '../schemas';
import type { LiveRange, SelectionState } from '../types/dom';
import type { Realm } from '../types/realm';

class SelectionImpl extends StateImpl<SelectionState> {}

const selections = new WeakMap<Realm, Map<number, object>>();

const selectionState = (self: Platform): SelectionState => StateImpl.state(self as SelectionImpl);

const rangeOf = (state: SelectionState): LiveRange | null =>
  state.range === null ? null : StateImpl.state(Platform.unwrap(state.range) as RangeImpl);

export const selectionFor = (R: Realm, document: number): object | null => {
  if (!documentState(document).browsingContext) {
    return null;
  }
  let map = selections.get(R);
  let selection = map?.get(document);
  if (selection === undefined) {
    selection = create(R, IFACE.Selection, SelectionImpl, [
      { realm: R, document, range: null, direction: 'directionless', pending: false },
    ]);
    if (map === undefined) {
      map = new Map();
      selections.set(R, map);
    }
    map.set(document, selection);
  }
  return selection;
};

let dragDocument = 0;

const caretAt = (document: number, x: number, y: number): [number, number] | null => {
  const view = hooks.defaultView(document) as { scrollX: number; scrollY: number } | null;
  if (view === null) {
    return null;
  }
  const [node, offset] = binding.caretPositionFromPoint(document, x + view.scrollX, y + view.scrollY);
  const parent = node === undefined ? 0 : parentOf(node);
  if (parent === 0 || isInert(parent) || binding.computedValue(parent, 'user-select') === 'none') {
    return null;
  }
  return offset > nodeLength(node) ? [parent, indexOf(node)] : [node, offset];
};

export const pointerSelection = (R: Realm, type: string, init: Record<string, unknown>, document: number): void => {
  if (type === 'mouseup') {
    dragDocument = 0;
    return;
  }
  const down = type === 'mousedown' && (init.button ?? 0) === 0;
  if (!down && !(type === 'mousemove' && dragDocument === document && (Number(init.buttons ?? 0) & 1) !== 0)) {
    return;
  }
  dragDocument = document;
  const point = caretAt(document, Number(init.clientX ?? 0), Number(init.clientY ?? 0));
  const selection = point === null ? null : selectionFor(R, document);
  if (selection !== null) {
    const self = Platform.unwrap(selection)!;
    if (down || anchor(selectionState(self)) === null) {
      Selection.collapse(R, self, wrap(point![0]), point![1]);
    } else {
      Selection.extend(R, self, wrap(point![0])!, point![1]);
    }
  }
};

export const forgetSelection = (document: number, R = documentRealm(document)): void => {
  if (R !== undefined) {
    selections.get(R)?.delete(document);
  }
};

const changed = (state: SelectionState): void => {
  if (state.pending) {
    return;
  }
  state.pending = true;
  hooks.setTimeout(
    state.realm,
    () => {
      state.pending = false;
      fire(state.realm, wrap(state.document)!, 'selectionchange');
    },
    0,
  );
};

const setRange = (
  state: SelectionState,
  start: number,
  startOffset: number,
  end: number,
  endOffset: number,
  direction: SelectionState['direction'],
): void => {
  const range = createRange(state.realm, state.document);
  const live = StateImpl.state(Platform.unwrap(range) as RangeImpl);
  live.start = start;
  live.startOffset = startOffset;
  live.end = end;
  live.endOffset = endOffset;
  rangeMoved(live);
  state.range = range;
  state.direction = direction;
  changed(state);
};

const anchor = (state: SelectionState): [number, number] | null => {
  const range = rangeOf(state);
  if (range === null) {
    return null;
  }
  return state.direction === 'backwards' ? [range.end, range.endOffset] : [range.start, range.startOffset];
};

const focusPoint = (state: SelectionState): [number, number] | null => {
  const range = rangeOf(state);
  if (range === null) {
    return null;
  }
  return state.direction === 'backwards' ? [range.start, range.startOffset] : [range.end, range.endOffset];
};

const checkBoundary = (R: Realm, node: number, offset: number): void => {
  if (node === 0 || kindOf(node) === NodeType.DOCUMENT_TYPE) {
    throw domException(R, 'InvalidNodeTypeError', 'The node is a doctype or an attribute.');
  }
  if (offset > nodeLength(node)) {
    throw domException(R, 'IndexSizeError', `The offset ${offset} is larger than the node's length.`);
  }
};

const inDocument = (state: SelectionState, node: number): boolean => shadowIncludingRoot(node) === state.document;

const liftedPoint = (node: number, offset: number, root: number): [number, number] => {
  let point: [number, number] = [node, offset];
  for (let current = rootOf(node); current !== root; current = rootOf(point[0])) {
    const host = hooks.shadowHost(current);
    if (host === 0) {
      break;
    }
    point = [parentOf(host), indexOf(host) + 0.5];
  }
  return point;
};

const composedComparePoints = (nodeA: number, offsetA: number, nodeB: number, offsetB: number): number => {
  if (rootOf(nodeA) === rootOf(nodeB)) {
    return comparePoints(nodeA, offsetA, nodeB, offsetB);
  }
  const roots = new Set<number>();
  for (let root = rootOf(nodeA); root !== 0; root = hooks.shadowHost(root) === 0 ? 0 : rootOf(hooks.shadowHost(root))) {
    roots.add(root);
  }
  let common = rootOf(nodeB);
  while (!roots.has(common) && hooks.shadowHost(common) !== 0) {
    common = rootOf(hooks.shadowHost(common));
  }
  const [a, aOffset] = liftedPoint(nodeA, offsetA, common);
  const [b, bOffset] = liftedPoint(nodeB, offsetB, common);
  if (a === b && aOffset === bOffset) {
    return rootOf(nodeA) === common ? -1 : 1;
  }
  return comparePoints(a, aOffset, b, bOffset);
};

const collapse = (R: Realm, state: SelectionState, node: object | null, offset: number): void => {
  if (node === null) {
    state.range = null;
    changed(state);
    return;
  }
  const id = nodeId(node);
  checkBoundary(R, id, offset);
  if (!inDocument(state, id)) {
    return;
  }
  setRange(state, id, offset, id, offset, 'directionless');
};

const focusedTextControl = (document: number): number => {
  const focused = documentState(document).activeElement;
  if (focused === 0) {
    return 0;
  }
  if (isHTMLName(focused, 'textarea')) {
    return focused;
  }
  if (isHTMLName(focused, 'input') && ['text', 'search', 'url', 'tel', 'password'].includes(inputType(focused))) {
    return focused;
  }
  return 0;
};

export const Selection = {
  get_anchorNode: (_: Realm, self: Platform) => wrap(anchor(selectionState(self))?.[0] ?? 0),
  get_anchorOffset: (_: Realm, self: Platform) => anchor(selectionState(self))?.[1] ?? 0,
  get_focusNode: (_: Realm, self: Platform) => wrap(focusPoint(selectionState(self))?.[0] ?? 0),
  get_focusOffset: (_: Realm, self: Platform) => focusPoint(selectionState(self))?.[1] ?? 0,
  get_isCollapsed(_: Realm, self: Platform): boolean {
    const range = rangeOf(selectionState(self));
    return range === null || (range.start === range.end && range.startOffset === range.endOffset);
  },
  get_rangeCount: (_: Realm, self: Platform) => (selectionState(self).range === null ? 0 : 1),
  get_type(_: Realm, self: Platform): string {
    const range = rangeOf(selectionState(self));
    if (range === null) {
      return 'None';
    }
    return range.start === range.end && range.startOffset === range.endOffset ? 'Caret' : 'Range';
  },
  get_direction: (_: Realm, self: Platform) => {
    const state = selectionState(self);
    return state.range === null
      ? 'none'
      : state.direction === 'directionless'
        ? 'none'
        : state.direction === 'forwards'
          ? 'forward'
          : 'backward';
  },
  getRangeAt(R: Realm, self: Platform, index: number): object {
    const state = selectionState(self);
    const range = rangeOf(state);
    if (
      index !== 0 ||
      range === null ||
      rootOf(range.start) !== state.document ||
      rootOf(range.end) !== state.document
    ) {
      throw domException(R, 'IndexSizeError', `The index ${index} is out of range.`);
    }
    return state.range!;
  },
  addRange(_: Realm, self: Platform, range: object): void {
    const state = selectionState(self);
    const live = StateImpl.state(Platform.unwrap(range) as RangeImpl);
    if (rootOf(live.start) !== state.document || state.range !== null) {
      return;
    }
    state.range = range;
    state.direction = 'forwards';
    changed(state);
  },
  removeRange(R: Realm, self: Platform, range: object): void {
    const state = selectionState(self);
    if (state.range !== range) {
      throw domException(R, 'NotFoundError', 'The range is not part of this selection.');
    }
    state.range = null;
    changed(state);
  },
  removeAllRanges(_: Realm, self: Platform): void {
    const state = selectionState(self);
    if (state.range !== null) {
      state.range = null;
      changed(state);
    }
  },
  empty: (R: Realm, self: Platform) => Selection.removeAllRanges(R, self),
  getComposedRanges(R: Realm, self: Platform): object[] {
    const range = rangeOf(selectionState(self));
    if (range === null) {
      return [];
    }
    const StaticRange = (R.classes[IFACE.StaticRange] ?? R.ensureClass(IFACE.StaticRange)) as new (
      init: object,
    ) => object;
    return [
      new StaticRange({
        startContainer: wrap(range.start),
        startOffset: range.startOffset,
        endContainer: wrap(range.end),
        endOffset: range.endOffset,
      }),
    ];
  },
  collapse: (R: Realm, self: Platform, node: object | null, offset: number) =>
    collapse(R, selectionState(self), node, offset),
  setPosition: (R: Realm, self: Platform, node: object | null, offset: number) =>
    collapse(R, selectionState(self), node, offset),
  collapseToStart(R: Realm, self: Platform): void {
    const state = selectionState(self);
    const range = rangeOf(state);
    if (range === null) {
      throw domException(R, 'InvalidStateError', 'The selection has no range.');
    }
    setRange(state, range.start, range.startOffset, range.start, range.startOffset, 'directionless');
  },
  collapseToEnd(R: Realm, self: Platform): void {
    const state = selectionState(self);
    const range = rangeOf(state);
    if (range === null) {
      throw domException(R, 'InvalidStateError', 'The selection has no range.');
    }
    setRange(state, range.end, range.endOffset, range.end, range.endOffset, 'directionless');
  },
  extend(R: Realm, self: Platform, node: object, offset: number): void {
    const state = selectionState(self);
    const id = nodeId(node);
    if (!inDocument(state, id)) {
      return;
    }
    const anchorPoint = anchor(state);
    if (anchorPoint === null) {
      throw domException(R, 'InvalidStateError', 'The selection has no range.');
    }
    checkBoundary(R, id, offset);
    const [anchorNode, anchorOffset] = anchorPoint;
    if (rootOf(anchorNode) !== rootOf(id)) {
      setRange(state, id, offset, id, offset, 'forwards');
      return;
    }
    if (comparePoints(anchorNode, anchorOffset, id, offset) <= 0) {
      setRange(state, anchorNode, anchorOffset, id, offset, 'forwards');
    } else {
      setRange(state, id, offset, anchorNode, anchorOffset, 'backwards');
    }
  },
  setBaseAndExtent(
    R: Realm,
    self: Platform,
    anchorNode: object,
    anchorOffset: number,
    focusNode: object,
    focusOffset: number,
  ): void {
    const state = selectionState(self);
    const anchorId = nodeId(anchorNode);
    const focusId = nodeId(focusNode);
    checkBoundary(R, anchorId, anchorOffset);
    checkBoundary(R, focusId, focusOffset);
    if (!inDocument(state, anchorId) || !inDocument(state, focusId)) {
      return;
    }
    const forwards = composedComparePoints(anchorId, anchorOffset, focusId, focusOffset) <= 0;
    const [start, startOffset, end, endOffset] = forwards
      ? [anchorId, anchorOffset, focusId, focusOffset]
      : [focusId, focusOffset, anchorId, anchorOffset];
    if (rootOf(start) === rootOf(end)) {
      setRange(state, start, startOffset, end, endOffset, forwards ? 'forwards' : 'backwards');
    } else {
      setRange(state, end, endOffset, end, endOffset, forwards ? 'forwards' : 'backwards');
    }
  },
  selectAllChildren(R: Realm, self: Platform, node: object): void {
    const state = selectionState(self);
    const id = nodeId(node);
    if (id === 0 || kindOf(id) === NodeType.DOCUMENT_TYPE) {
      throw domException(R, 'InvalidNodeTypeError', 'The node is a doctype or an attribute.');
    }
    if (!inDocument(state, id)) {
      return;
    }
    setRange(state, id, 0, id, nodeLength(id), 'forwards');
  },
  modify: () => {},
  deleteFromDocument(_: Realm, self: Platform): void {
    const range = selectionState(self).range;
    if (range !== null) {
      const deleteContents = getProperty(range, 'deleteContents');
      if (isCallable(deleteContents)) {
        applyCallable(deleteContents, range);
      }
    }
  },
  containsNode(_: Realm, self: Platform, node: object, allowPartial: boolean): boolean {
    const state = selectionState(self);
    const range = rangeOf(state);
    const id = nodeId(node);
    if (range === null || id === 0 || rootOf(id) !== rootOf(range.start)) {
      return false;
    }
    const parent = parentOf(id);
    if (parent === 0) {
      return allowPartial;
    }
    const index = indexOf(id);
    const startsBefore = comparePoints(range.start, range.startOffset, parent, index) <= 0;
    const endsAfter = comparePoints(range.end, range.endOffset, parent, index + 1) >= 0;
    if (startsBefore && endsAfter) {
      return true;
    }
    if (!allowPartial) {
      return false;
    }
    return (
      comparePoints(range.start, range.startOffset, parent, index + 1) < 0 &&
      comparePoints(range.end, range.endOffset, parent, index) > 0
    );
  },
  toString(_: Realm, self: Platform): string {
    const state = selectionState(self);
    const control = focusedTextControl(state.document);
    if (control !== 0) {
      const value = isHTMLName(control, 'textarea') ? textareaValue(control) : inputValue(control);
      const start = (Reflect.get(wrap(control)!, 'selectionStart') as number | null) ?? 0;
      const end = (Reflect.get(wrap(control)!, 'selectionEnd') as number | null) ?? 0;
      return value.slice(start, end);
    }
    const range = rangeOf(state);
    return range === null ? '' : stringify(range, (text) => !isInert(text));
  },
};

export const getSelection = (R: Realm, document: number): object | null => selectionFor(R, document);
