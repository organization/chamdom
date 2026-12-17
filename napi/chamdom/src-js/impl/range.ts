import { IFACE } from '../generated/ids';
import { check, domException } from '../errors';
import { NodeType, binding, elementLocalName, isXMLDocument } from '../native';
import { StateImpl } from '../objects';
import { Platform, create } from '../platform';
import { documentRealm, nodeId, ownerDocumentOf, retain, tie, wrap } from '../wrap';
import { parseMarkupFragment, stripDocumentElements } from './parsing';
import { scriptingEnabled } from './image';
import { mutations } from './mutations';
import { isCharacterData, nodeDocument } from './node';
import { isOpaqueRange, opaqueRangeAccessors } from './opaque-range';
import { rangeMoved, registerRange } from './observers';
import {
  firstChildOf,
  following,
  followingSkippingChildren,
  indexOf,
  isInclusiveAncestor,
  kindOf,
  nextSiblingOf,
  parentOf,
  rootOf,
} from './tree';
import type { AnyConstructor } from '../types/common';
import type { Level, LiveRange } from '../types/dom';
import type { Realm } from '../types/realm';

const PointOrder = {
  BEFORE: -1,
  EQUAL: 0,
  AFTER: 1,
} as const;

const isText = (id: number): boolean => {
  const kind = kindOf(id);
  return kind === NodeType.TEXT || kind === NodeType.CDATA_SECTION;
};

export const nodeLength = (id: number): number => {
  const kind = kindOf(id);
  if (kind === NodeType.DOCUMENT_TYPE) {
    return 0;
  }
  if (isCharacterData(kind)) {
    return binding.data(id).length;
  }
  let count = 0;
  for (let child = firstChildOf(id); child !== 0; child = nextSiblingOf(child)) {
    count++;
  }
  return count;
};

const childAt = (parent: number, index: number): number => {
  let child = firstChildOf(parent);
  for (let i = 0; i < index && child !== 0; i++) {
    child = nextSiblingOf(child);
  }
  return child;
};

export const comparePoints = (nodeA: number, offsetA: number, nodeB: number, offsetB: number): number => {
  if (nodeA === nodeB) {
    return offsetA === offsetB ? PointOrder.EQUAL : offsetA < offsetB ? PointOrder.BEFORE : PointOrder.AFTER;
  }
  if (isFollowing(nodeA, nodeB)) {
    const position = comparePoints(nodeB, offsetB, nodeA, offsetA);
    return position === PointOrder.BEFORE
      ? PointOrder.AFTER
      : position === PointOrder.AFTER
        ? PointOrder.BEFORE
        : PointOrder.EQUAL;
  }
  if (isInclusiveAncestor(nodeA, nodeB)) {
    let child = nodeB;
    while (parentOf(child) !== nodeA) {
      child = parentOf(child);
    }
    if (indexOf(child) < offsetA) {
      return PointOrder.AFTER;
    }
  }
  return PointOrder.BEFORE;
};

const isFollowing = (a: number, b: number): boolean => {
  if (isInclusiveAncestor(a, b)) {
    return false;
  }
  if (isInclusiveAncestor(b, a)) {
    return true;
  }
  const chainA: number[] = [];
  for (let current = a; current !== 0; current = parentOf(current)) {
    chainA.push(current);
  }
  const chainB: number[] = [];
  for (let current = b; current !== 0; current = parentOf(current)) {
    chainB.push(current);
  }
  let indexA = chainA.length - 1;
  let indexB = chainB.length - 1;
  while (indexA >= 0 && indexB >= 0 && chainA[indexA] === chainB[indexB]) {
    indexA--;
    indexB--;
  }
  const childA = chainA[indexA];
  const childB = chainB[indexB];
  for (let sibling = nextSiblingOf(childB); sibling !== 0; sibling = nextSiblingOf(sibling)) {
    if (sibling === childA) {
      return true;
    }
  }
  return false;
};

export class RangeImpl extends StateImpl<LiveRange> {}
class StaticRangeImpl extends StateImpl<LiveRange> {}

const rangeState = (self: Platform): LiveRange => StateImpl.state(self as RangeImpl);

export const createRange = (R: Realm, document: number, newTarget?: AnyConstructor): object => {
  const state: LiveRange = { start: document, startOffset: 0, end: document, endOffset: 0, keep: retain(document) };
  const range = create(R, IFACE.Range, RangeImpl, [state], newTarget);
  registerRange(state);
  return range;
};

export const collapsedRange = (R: Realm, node: number, offset: number): object => {
  const range = createRange(R, ownerDocumentOf(node));
  setBoundary(R, rangeState(Platform.unwrap(range)!), node, offset, true);
  return range;
};

const rootOfRange = (state: LiveRange): number => rootOf(state.start);

const setBoundary = (R: Realm, state: LiveRange, node: number, offset: number, start: boolean): void => {
  if (node === 0) {
    throw domException(R, 'InvalidNodeTypeError', 'Attr nodes cannot be range boundaries.');
  }
  if (kindOf(node) === NodeType.DOCUMENT_TYPE) {
    throw domException(R, 'InvalidNodeTypeError', 'DocumentType nodes cannot be range boundaries.');
  }
  if (offset > nodeLength(node)) {
    throw domException(R, 'IndexSizeError', `The offset ${offset} is larger than the node's length.`);
  }
  if (start) {
    if (
      rootOfRange(state) !== rootOf(node) ||
      comparePoints(node, offset, state.end, state.endOffset) === PointOrder.AFTER
    ) {
      state.end = node;
      state.endOffset = offset;
    }
    state.start = node;
    state.startOffset = offset;
  } else {
    if (
      rootOfRange(state) !== rootOf(node) ||
      comparePoints(node, offset, state.start, state.startOffset) === PointOrder.BEFORE
    ) {
      state.start = node;
      state.startOffset = offset;
    }
    state.end = node;
    state.endOffset = offset;
  }
  rangeMoved(state);
};

const isCollapsed = (state: LiveRange): boolean => state.start === state.end && state.startOffset === state.endOffset;

const isPartiallyContained = (state: LiveRange, node: number): boolean =>
  isInclusiveAncestor(node, state.start) !== isInclusiveAncestor(node, state.end);

const commonAncestor = (a: number, b: number): number => {
  const ancestors = new Set<number>();
  for (let ancestor = b; ancestor !== 0; ancestor = parentOf(ancestor)) {
    ancestors.add(ancestor);
  }
  for (let ancestor = a; ancestor !== 0; ancestor = parentOf(ancestor)) {
    if (ancestors.has(ancestor)) {
      return ancestor;
    }
  }
  return 0;
};

const childrenBetween = (first: number, stop: number, into: number[] = []): number[] => {
  for (let child = first; child !== 0 && child !== stop; child = nextSiblingOf(child)) {
    into.push(child);
  }
  return into;
};

const pathBelow = (ancestor: number, node: number): number[] => {
  const path: number[] = [];
  for (let current = node; current !== ancestor; current = parentOf(current)) {
    path.push(current);
  }
  return path.reverse();
};

const replaceDataOf = (R: Realm, id: number, offset: number, count: number, data: string): void => {
  mutations.replaceData(R, id, offset, count, data);
};

const cloneCharacterData = (R: Realm, id: number, start: number, end: number): number => {
  const clone = mutations.clone(R, id, false);
  binding.setData(clone, binding.data(id).substring(start, end));
  return clone;
};

const processContents = (R: Realm, state: LiveRange, mode: 'clone' | 'extract'): number => {
  const common = commonAncestor(state.start, state.end);
  const startPath = pathBelow(common, state.start);
  const endPath = pathBelow(common, state.end);
  const levels = [contents(R, state, mode, common, startPath, endPath, 0)];
  let fragment = 0;
  for (;;) {
    const step = levels[levels.length - 1].next(fragment);
    if (!step.done) {
      levels.push(step.value);
      continue;
    }
    levels.pop();
    fragment = step.value;
    if (levels.length === 0) {
      return fragment;
    }
  }
};

const contents = function* (
  R: Realm,
  state: LiveRange,
  mode: 'clone' | 'extract',
  common: number,
  startPath: number[],
  endPath: number[],
  depth: number,
): Level {
  const document = ownerDocumentOf(state.start);
  const fragment = binding.createDocumentFragment(document);
  if (isCollapsed(state)) {
    return fragment;
  }
  const { start, startOffset, end, endOffset } = state;
  if (start === end && isCharacterData(kindOf(start))) {
    const clone = cloneCharacterData(R, start, startOffset, endOffset);
    mutations.append(R, clone, fragment);
    if (mode === 'extract') {
      replaceDataOf(R, start, startOffset, endOffset - startOffset, '');
    }
    return fragment;
  }
  const firstPartiallyContained = start === common ? 0 : startPath[depth];
  const lastPartiallyContained = end === common ? 0 : endPath[depth];
  const contained = childrenBetween(
    firstPartiallyContained !== 0 ? nextSiblingOf(firstPartiallyContained) : childAt(common, startOffset),
    lastPartiallyContained !== 0 ? lastPartiallyContained : childAt(common, endOffset),
  );
  if (contained.some((child) => kindOf(child) === NodeType.DOCUMENT_TYPE)) {
    throw domException(R, 'HierarchyRequestError', 'The range contains a doctype.');
  }
  let newNode = start;
  let newOffset = startOffset;
  if (mode === 'extract' && firstPartiallyContained !== 0) {
    newNode = common;
    newOffset = indexOf(firstPartiallyContained) + 1;
  }
  if (firstPartiallyContained !== 0) {
    if (isCharacterData(kindOf(firstPartiallyContained))) {
      const clone = cloneCharacterData(R, start, startOffset, nodeLength(start));
      mutations.append(R, clone, fragment);
      if (mode === 'extract') {
        replaceDataOf(R, start, startOffset, nodeLength(start) - startOffset, '');
      }
    } else {
      const clone = mutations.clone(R, firstPartiallyContained, false);
      mutations.append(R, clone, fragment);
      const sub: LiveRange = {
        start,
        startOffset,
        end: firstPartiallyContained,
        endOffset: nodeLength(firstPartiallyContained),
      };
      const subfragment = yield contents(R, sub, mode, firstPartiallyContained, startPath, endPath, depth + 1);
      mutations.append(R, subfragment, clone);
    }
  }
  for (const child of contained) {
    if (mode === 'clone') {
      mutations.append(R, mutations.clone(R, child, true), fragment);
    } else {
      mutations.append(R, child, fragment);
    }
  }
  if (lastPartiallyContained !== 0) {
    if (isCharacterData(kindOf(lastPartiallyContained))) {
      const clone = cloneCharacterData(R, end, 0, endOffset);
      mutations.append(R, clone, fragment);
      if (mode === 'extract') {
        replaceDataOf(R, end, 0, endOffset, '');
      }
    } else {
      const clone = mutations.clone(R, lastPartiallyContained, false);
      mutations.append(R, clone, fragment);
      const sub: LiveRange = { start: lastPartiallyContained, startOffset: 0, end, endOffset };
      const subfragment = yield contents(R, sub, mode, lastPartiallyContained, startPath, endPath, depth + 1);
      mutations.append(R, subfragment, clone);
    }
  }
  if (mode === 'extract') {
    state.start = newNode;
    state.startOffset = newOffset;
    state.end = newNode;
    state.endOffset = newOffset;
  }
  return fragment;
};

const deleteContents = (R: Realm, state: LiveRange): void => {
  if (isCollapsed(state)) {
    return;
  }
  const { start, startOffset, end, endOffset } = state;
  if (start === end && isCharacterData(kindOf(start))) {
    replaceDataOf(R, start, startOffset, endOffset - startOffset, '');
    return;
  }
  const common = commonAncestor(start, end);
  const startPath = pathBelow(common, start);
  const endPath = pathBelow(common, end);
  const toRemove: number[] = [];
  if (startPath.length > 0 && !isCharacterData(kindOf(start))) {
    childrenBetween(childAt(start, startOffset), 0, toRemove);
  }
  for (let i = startPath.length - 1; i > 0; i--) {
    childrenBetween(nextSiblingOf(startPath[i]), 0, toRemove);
  }
  childrenBetween(
    startPath.length > 0 ? nextSiblingOf(startPath[0]) : childAt(common, startOffset),
    endPath.length > 0 ? endPath[0] : childAt(common, endOffset),
    toRemove,
  );
  for (let i = 1; i < endPath.length; i++) {
    childrenBetween(firstChildOf(endPath[i - 1]), endPath[i], toRemove);
  }
  if (endPath.length > 0 && !isCharacterData(kindOf(end))) {
    childrenBetween(firstChildOf(end), childAt(end, endOffset), toRemove);
  }
  let newNode = start;
  let newOffset = startOffset;
  if (startPath.length > 0) {
    newNode = common;
    newOffset = indexOf(startPath[0]) + 1;
  }
  if (isCharacterData(kindOf(start))) {
    replaceDataOf(R, start, startOffset, nodeLength(start) - startOffset, '');
  }
  for (const node of toRemove) {
    mutations.remove(R, node);
  }
  if (isCharacterData(kindOf(end))) {
    replaceDataOf(R, end, 0, endOffset, '');
  }
  state.start = newNode;
  state.startOffset = newOffset;
  state.end = newNode;
  state.endOffset = newOffset;
};

const insertNode = (R: Realm, state: LiveRange, node: number): void => {
  const start = state.start;
  const startKind = kindOf(start);
  if (
    startKind === NodeType.PROCESSING_INSTRUCTION ||
    startKind === NodeType.COMMENT ||
    (isText(start) && parentOf(start) === 0) ||
    start === node
  ) {
    throw domException(R, 'HierarchyRequestError', 'The node cannot be inserted at the range start.');
  }
  let reference = isText(start) ? start : childAt(start, state.startOffset);
  const parent = reference === 0 ? start : parentOf(reference);
  mutations.ensurePreInsertValidity(R, node, parent, reference);
  if (isText(start)) {
    reference = mutations.splitText(R, start, state.startOffset);
  }
  if (node === reference) {
    reference = nextSiblingOf(reference);
  }
  if (parentOf(node) !== 0) {
    mutations.remove(R, node);
  }
  let newOffset = reference === 0 ? nodeLength(parent) : indexOf(reference);
  newOffset += kindOf(node) === NodeType.DOCUMENT_FRAGMENT ? nodeLength(node) : 1;
  mutations.preInsert(R, node, parent, reference);
  if (isCollapsed(state)) {
    state.end = parent;
    state.endOffset = newOffset;
  }
};

const attrBoundaries = new WeakMap<object, number>();
const boundaryAttrs = new WeakMap<Realm, Map<number, object>>();

const boundaryId = (node: object): number => {
  const id = nodeId(node);
  if (id !== 0) {
    return id;
  }
  const attr = Platform.unwrap(node)!;
  let standIn = attrBoundaries.get(attr);
  if (standIn === undefined) {
    // HACK: Attr nodes are not in the native tree, so an empty detached comment in the Attr's node
    // document stands in for an Attr range boundary; both have no parent, no children and length 0.
    const document = nodeDocument(attr);
    standIn = binding.createComment(document, '');
    attrBoundaries.set(attr, standIn);
    const R = documentRealm(document);
    if (R !== undefined) {
      let attrs = boundaryAttrs.get(R);
      if (attrs === undefined) {
        attrs = new Map();
        boundaryAttrs.set(R, attrs);
      }
      attrs.set(standIn, node);
    }
  }
  return standIn;
};

const boundaryObject = (id: number): object | null => {
  const R = documentRealm(ownerDocumentOf(id));
  return (R === undefined ? undefined : boundaryAttrs.get(R)?.get(id)) ?? wrap(id);
};

export const forgetAttrBoundaries = (ids: Iterable<number>, realms?: ReadonlySet<Realm>): void => {
  if (realms === undefined || realms.size === 0) {
    return;
  }
  for (const R of realms) {
    const attrs = boundaryAttrs.get(R);
    if (attrs === undefined || attrs.size === 0) {
      continue;
    }
    for (const id of ids) {
      const attr = attrs.get(id);
      if (attr !== undefined) {
        attrs.delete(id);
        attrBoundaries.delete(Platform.unwrap(attr)!);
      }
    }
  }
};

const boundaryNode = (_: Realm, node: object): number => boundaryId(node);

const contentNode = (R: Realm, node: object): number => {
  const id = nodeId(node);
  if (id === 0) {
    throw domException(R, 'HierarchyRequestError', 'Attr nodes cannot be inserted.');
  }
  return id;
};

const parentForBoundary = (R: Realm, id: number): number => {
  const parent = parentOf(id);
  if (parent === 0) {
    throw domException(R, 'InvalidNodeTypeError', 'The node has no parent.');
  }
  return parent;
};

const nthChild = (parent: number, index: number): number => {
  let child = firstChildOf(parent);
  for (let i = 0; i < index && child !== 0; i++) {
    child = nextSiblingOf(child);
  }
  return child;
};

export const stringify = (state: LiveRange, included: (text: number) => boolean = () => true): string => {
  const { start, startOffset, end, endOffset } = state;
  if (start === end && isText(start)) {
    return included(start) ? binding.data(start).substring(startOffset, endOffset) : '';
  }
  if (start === end && startOffset === endOffset) {
    return '';
  }
  let result = '';
  if (isText(start) && included(start)) {
    result += binding.data(start).substring(startOffset);
  }
  const root = rootOfRange(state);
  let node = isCharacterData(kindOf(start))
    ? following(start, root)
    : nthChild(start, startOffset) || followingSkippingChildren(start, root);
  const stop = isCharacterData(kindOf(end)) ? end : nthChild(end, endOffset) || followingSkippingChildren(end, root);
  while (node !== 0 && node !== stop) {
    if (isText(node) && included(node)) {
      result += binding.data(node);
    }
    node = following(node, root);
  }
  if (isText(end) && included(end)) {
    result += binding.data(end).substring(0, endOffset);
  }
  return result;
};

export const AbstractRange = {
  get_startContainer: (_: Realm, self: Platform) =>
    isOpaqueRange(self) ? undefined : boundaryObject(rangeState(self).start),
  get_startOffset: (R: Realm, self: Platform) =>
    isOpaqueRange(self) ? opaqueRangeAccessors.get_startOffset(R, self) : rangeState(self).startOffset,
  get_endContainer: (_: Realm, self: Platform) =>
    isOpaqueRange(self) ? undefined : boundaryObject(rangeState(self).end),
  get_endOffset: (R: Realm, self: Platform) =>
    isOpaqueRange(self) ? opaqueRangeAccessors.get_endOffset(R, self) : rangeState(self).endOffset,
  get_collapsed: (R: Realm, self: Platform) =>
    isOpaqueRange(self) ? opaqueRangeAccessors.get_collapsed(R, self) : isCollapsed(rangeState(self)),
};

export const StaticRange = {
  construct(
    R: Realm,
    newTarget: AnyConstructor,
    init: { startContainer: object; startOffset: number; endContainer: object; endOffset: number },
  ): object {
    const start = nodeId(init.startContainer);
    const end = nodeId(init.endContainer);
    for (const id of [start, end]) {
      if (id === 0 || kindOf(id) === NodeType.DOCUMENT_TYPE) {
        throw domException(R, 'InvalidNodeTypeError', 'DocumentType and Attr nodes cannot be range boundaries.');
      }
    }
    return tie(
      create(
        R,
        IFACE.StaticRange,
        StaticRangeImpl,
        [{ start, startOffset: init.startOffset, end, endOffset: init.endOffset }],
        newTarget,
      ),
      [init.startContainer, init.endContainer],
    );
  },
};

export const Range = {
  construct: (R: Realm, newTarget: AnyConstructor) => createRange(R, R.document, newTarget),
  get_commonAncestorContainer: (_: Realm, self: Platform) =>
    boundaryObject(commonAncestor(rangeState(self).start, rangeState(self).end)),
  setStart: (R: Realm, self: Platform, node: object, offset: number) =>
    setBoundary(R, rangeState(self), boundaryNode(R, node), offset, true),
  setEnd: (R: Realm, self: Platform, node: object, offset: number) =>
    setBoundary(R, rangeState(self), boundaryNode(R, node), offset, false),
  setStartBefore(R: Realm, self: Platform, node: object): void {
    const id = boundaryNode(R, node);
    setBoundary(R, rangeState(self), parentForBoundary(R, id), indexOf(id), true);
  },
  setStartAfter(R: Realm, self: Platform, node: object): void {
    const id = boundaryNode(R, node);
    setBoundary(R, rangeState(self), parentForBoundary(R, id), indexOf(id) + 1, true);
  },
  setEndBefore(R: Realm, self: Platform, node: object): void {
    const id = boundaryNode(R, node);
    setBoundary(R, rangeState(self), parentForBoundary(R, id), indexOf(id), false);
  },
  setEndAfter(R: Realm, self: Platform, node: object): void {
    const id = boundaryNode(R, node);
    setBoundary(R, rangeState(self), parentForBoundary(R, id), indexOf(id) + 1, false);
  },
  collapse(_: Realm, self: Platform, toStart: boolean): void {
    const state = rangeState(self);
    if (toStart) {
      state.end = state.start;
      state.endOffset = state.startOffset;
    } else {
      state.start = state.end;
      state.startOffset = state.endOffset;
    }
  },
  selectNode(R: Realm, self: Platform, node: object): void {
    const id = boundaryNode(R, node);
    const parent = parentForBoundary(R, id);
    const index = indexOf(id);
    const state = rangeState(self);
    state.start = parent;
    state.startOffset = index;
    state.end = parent;
    state.endOffset = index + 1;
    rangeMoved(state);
  },
  selectNodeContents(R: Realm, self: Platform, node: object): void {
    const id = boundaryNode(R, node);
    if (kindOf(id) === NodeType.DOCUMENT_TYPE) {
      throw domException(R, 'InvalidNodeTypeError', 'DocumentType nodes cannot be range boundaries.');
    }
    const state = rangeState(self);
    state.start = id;
    state.startOffset = 0;
    state.end = id;
    state.endOffset = nodeLength(id);
    rangeMoved(state);
  },
  compareBoundaryPoints(R: Realm, self: Platform, how: number, sourceRange: object): number {
    if (how > 3) {
      throw domException(R, 'NotSupportedError', `The comparison method ${how} is not one of the supported values.`);
    }
    const state = rangeState(self);
    const source = rangeState(Platform.unwrap(sourceRange)!);
    if (rootOfRange(state) !== rootOfRange(source)) {
      throw domException(R, 'WrongDocumentError', 'The two ranges are not in the same tree.');
    }
    switch (how) {
      case 0:
        return comparePoints(state.start, state.startOffset, source.start, source.startOffset);
      case 1:
        return comparePoints(state.end, state.endOffset, source.start, source.startOffset);
      case 2:
        return comparePoints(state.end, state.endOffset, source.end, source.endOffset);
      default:
        return comparePoints(state.start, state.startOffset, source.end, source.endOffset);
    }
  },
  deleteContents: (R: Realm, self: Platform) => deleteContents(R, rangeState(self)),
  extractContents: (R: Realm, self: Platform) => wrap(processContents(R, rangeState(self), 'extract')),
  cloneContents: (R: Realm, self: Platform) => wrap(processContents(R, rangeState(self), 'clone')),
  insertNode(R: Realm, self: Platform, node: object): void {
    insertNode(R, rangeState(self), contentNode(R, node));
  },
  surroundContents(R: Realm, self: Platform, newParent: object): void {
    const state = rangeState(self);
    const root = rootOfRange(state);
    for (const boundary of [state.start, state.end]) {
      for (let node = boundary; node !== root && node !== 0; node = parentOf(node)) {
        if (!isText(node) && isPartiallyContained(state, node)) {
          throw domException(R, 'InvalidStateError', 'The range partially contains a non-Text node.');
        }
      }
    }
    const parent = contentNode(R, newParent);
    const kind = kindOf(parent);
    if (kind === NodeType.DOCUMENT || kind === NodeType.DOCUMENT_TYPE || kind === NodeType.DOCUMENT_FRAGMENT) {
      throw domException(R, 'InvalidNodeTypeError', 'The new parent cannot be a document, doctype, or fragment.');
    }
    const fragment = processContents(R, state, 'extract');
    if (firstChildOf(parent) !== 0) {
      mutations.replaceAll(R, 0, parent);
    }
    insertNode(R, state, parent);
    mutations.append(R, fragment, parent);
    const index = indexOf(parent);
    state.start = parentOf(parent);
    state.startOffset = index;
    state.end = parentOf(parent);
    state.endOffset = index + 1;
  },
  cloneRange(R: Realm, self: Platform): object {
    const state = rangeState(self);
    const clone = createRange(R, ownerDocumentOf(state.start));
    const cloned = rangeState(Platform.unwrap(clone)!);
    Object.assign(cloned, {
      start: state.start,
      startOffset: state.startOffset,
      end: state.end,
      endOffset: state.endOffset,
    });
    rangeMoved(cloned);
    return clone;
  },
  detach: () => {},
  isPointInRange(R: Realm, self: Platform, node: object, offset: number): boolean {
    const state = rangeState(self);
    const id = boundaryId(node);
    if (id === 0 || rootOf(id) !== rootOfRange(state)) {
      return false;
    }
    if (kindOf(id) === NodeType.DOCUMENT_TYPE) {
      throw domException(R, 'InvalidNodeTypeError', 'DocumentType nodes cannot be range boundaries.');
    }
    if (offset > nodeLength(id)) {
      throw domException(R, 'IndexSizeError', `The offset ${offset} is larger than the node's length.`);
    }
    return (
      comparePoints(id, offset, state.start, state.startOffset) !== PointOrder.BEFORE &&
      comparePoints(id, offset, state.end, state.endOffset) !== PointOrder.AFTER
    );
  },
  comparePoint(R: Realm, self: Platform, node: object, offset: number): number {
    const state = rangeState(self);
    const id = boundaryId(node);
    if (id === 0 || rootOf(id) !== rootOfRange(state)) {
      throw domException(R, 'WrongDocumentError', 'The node is not in the same tree as the range.');
    }
    if (kindOf(id) === NodeType.DOCUMENT_TYPE) {
      throw domException(R, 'InvalidNodeTypeError', 'DocumentType nodes cannot be range boundaries.');
    }
    if (offset > nodeLength(id)) {
      throw domException(R, 'IndexSizeError', `The offset ${offset} is larger than the node's length.`);
    }
    if (comparePoints(id, offset, state.start, state.startOffset) === PointOrder.BEFORE) {
      return -1;
    }
    if (comparePoints(id, offset, state.end, state.endOffset) === PointOrder.AFTER) {
      return 1;
    }
    return 0;
  },
  intersectsNode(_: Realm, self: Platform, node: object): boolean {
    const state = rangeState(self);
    const id = boundaryId(node);
    if (id === 0 || rootOf(id) !== rootOfRange(state)) {
      return false;
    }
    const parent = parentOf(id);
    if (parent === 0) {
      return true;
    }
    const offset = indexOf(id);
    return (
      comparePoints(parent, offset, state.end, state.endOffset) === PointOrder.BEFORE &&
      comparePoints(parent, offset + 1, state.start, state.startOffset) === PointOrder.AFTER
    );
  },
  toString: (_: Realm, self: Platform) => stringify(rangeState(self)),
  createContextualFragment(R: Realm, self: Platform, html: string): object {
    const state = rangeState(self);
    const startKind = kindOf(state.start);
    let element = startKind === 1 ? state.start : isCharacterData(startKind) ? parentOf(state.start) : 0;
    if (
      element === 0 ||
      kindOf(element) !== 1 ||
      (binding.namespaceUri(element) === 'http://www.w3.org/1999/xhtml' &&
        elementLocalName(element) === 'html' &&
        !isXMLDocument(ownerDocumentOf(element)))
    ) {
      element = check(R, binding.createElement(ownerDocumentOf(state.start), 'body'));
    }
    const fragment = parseMarkupFragment(R, element, html, scriptingEnabled(element));
    if (isXMLDocument(ownerDocumentOf(element))) {
      stripDocumentElements(R, fragment);
    }
    return wrap(fragment)!;
  },
};
