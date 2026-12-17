import { IFACE } from '../generated/ids';
import { domException, typeError } from '../errors';
import { StateImpl } from '../objects';
import { type Platform, create } from '../platform';
import { nodeId, retain, tie, wrap } from '../wrap';
import { callUserObject, fromInactiveWindow } from './events';
import { enableMutationLog, registerIterator } from './observers';
import {
  firstChildOf,
  isInclusiveAncestor,
  kindOf,
  lastChildOf,
  nextSiblingOf,
  parentOf,
  previousSiblingOf,
} from './tree';
import type { NodePointer, TraversalState } from '../types/dom';
import type { Realm } from '../types/realm';

const NodeFilterResult = {
  ACCEPT: 1,
  REJECT: 2,
  SKIP: 3,
} as const;

class TreeWalkerImpl extends StateImpl<TraversalState> {}
export class NodeIteratorImpl extends StateImpl<TraversalState> {}

const traversalState = (self: Platform): TraversalState => StateImpl.state(self as TreeWalkerImpl);

export const iteratorRoot = (iterator: NodeIteratorImpl): number => traversalState(iterator).root;

const moveTo = (state: TraversalState, node: number): object => {
  state.current = node;
  state.keep = retain(node);
  return wrap(node)!;
};

const filterNode = (state: TraversalState, node: number): number => {
  if (state.active) {
    throw domException(state.realm, 'InvalidStateError', 'The filter is already running.');
  }
  const nodeType = kindOf(node);
  if (((1 << (nodeType - 1)) & state.whatToShow) === 0) {
    return NodeFilterResult.SKIP;
  }
  if (state.filter === null) {
    return NodeFilterResult.ACCEPT;
  }
  if (fromInactiveWindow(state.filter)) {
    throw typeError(state.realm, 'The filter belongs to an inactive window.');
  }
  state.active = true;
  let result: unknown;
  try {
    result = callUserObject(state.realm, state.filter, 'acceptNode', undefined, [wrap(node)]);
  } finally {
    state.active = false;
  }
  return (Number(result) >>> 0) & 0xffff;
};

export const createNodeIterator = (R: Realm, root: object, whatToShow: number, filter: object | null): object => {
  enableMutationLog();
  const id = nodeId(root);
  const iterator = tie(
    create(R, IFACE.NodeIterator, NodeIteratorImpl, [
      { realm: R, root: id, whatToShow, filter, active: false, current: id, pointerBeforeReference: true },
    ]),
    root,
  );
  registerIterator(iterator, id);
  return iterator;
};

export const createTreeWalker = (R: Realm, root: object, whatToShow: number, filter: object | null): object => {
  const id = nodeId(root);
  return tie(
    create(R, IFACE.TreeWalker, TreeWalkerImpl, [
      { realm: R, root: id, whatToShow, filter, active: false, current: id, pointerBeforeReference: false },
    ]),
    root,
  );
};

const adjustPointer = (
  state: TraversalState,
  pointer: NodePointer,
  removed: number,
  oldParent: number,
  oldPrevious: number,
  oldNext: number,
): NodePointer => {
  if (!isInclusiveAncestor(removed, pointer.node) || isInclusiveAncestor(removed, state.root)) {
    return pointer;
  }
  if (pointer.before) {
    let next = oldNext;
    for (
      let ancestor = oldParent;
      next === 0 && ancestor !== 0 && ancestor !== state.root;
      ancestor = parentOf(ancestor)
    ) {
      next = nextSiblingOf(ancestor);
    }
    if (next !== 0) {
      return { node: next, before: true };
    }
  }
  if (oldPrevious === 0) {
    return { node: oldParent, before: false };
  }
  let last = oldPrevious;
  for (let child = lastChildOf(last); child !== 0; child = lastChildOf(last)) {
    last = child;
  }
  return { node: last, before: false };
};

export const iteratorPreRemove = (
  iterator: NodeIteratorImpl,
  removed: number,
  oldParent: number,
  oldPrevious: number,
  oldNext: number,
): void => {
  const state = traversalState(iterator);
  const reference = adjustPointer(
    state,
    { node: state.current, before: state.pointerBeforeReference },
    removed,
    oldParent,
    oldPrevious,
    oldNext,
  );
  state.current = reference.node;
  state.pointerBeforeReference = reference.before;
  if (state.candidate !== undefined && state.candidate !== null) {
    state.candidate = adjustPointer(state, state.candidate, removed, oldParent, oldPrevious, oldNext);
  }
};

const followingIn = (node: number, root: number): number => {
  const first = firstChildOf(node);
  if (first !== 0) {
    return first;
  }
  for (let current = node; current !== 0 && current !== root; current = parentOf(current)) {
    const next = nextSiblingOf(current);
    if (next !== 0) {
      return next;
    }
  }
  return 0;
};

const precedingIn = (node: number, root: number): number => {
  if (node === root) {
    return 0;
  }
  let previous = previousSiblingOf(node);
  if (previous === 0) {
    return parentOf(node);
  }
  for (let last = lastChildOf(previous); last !== 0; last = lastChildOf(previous)) {
    previous = last;
  }
  return previous;
};

const traverseIterator = (self: Platform, forward: boolean): object | null => {
  const state = traversalState(self);
  state.candidate = { node: state.current, before: state.pointerBeforeReference };
  let result = 0;
  for (;;) {
    const candidate: NodePointer = state.candidate;
    if (forward === candidate.before) {
      state.candidate = { node: candidate.node, before: !forward };
    } else {
      const node = forward ? followingIn(candidate.node, state.root) : precedingIn(candidate.node, state.root);
      if (node === 0) {
        break;
      }
      state.candidate = { node, before: !forward };
    }
    const node = state.candidate.node;
    let filterResult: number;
    try {
      filterResult = filterNode(state, node);
    } catch (error) {
      state.candidate = null;
      throw error;
    }
    if (filterResult === NodeFilterResult.ACCEPT) {
      state.current = state.candidate.node;
      state.pointerBeforeReference = state.candidate.before;
      result = node;
      break;
    }
  }
  state.candidate = null;
  return result === 0 ? null : wrap(result);
};

export const NodeIterator = {
  get_root: (_: Realm, self: Platform) => wrap(traversalState(self).root),
  get_referenceNode: (_: Realm, self: Platform) => wrap(traversalState(self).current),
  get_pointerBeforeReferenceNode: (_: Realm, self: Platform) => traversalState(self).pointerBeforeReference,
  get_whatToShow: (_: Realm, self: Platform) => traversalState(self).whatToShow,
  get_filter: (_: Realm, self: Platform) => traversalState(self).filter,
  nextNode: (_: Realm, self: Platform) => traverseIterator(self, true),
  previousNode: (_: Realm, self: Platform) => traverseIterator(self, false),
  detach: () => {},
};

const traverseChildren = (self: Platform, first: boolean): object | null => {
  const state = traversalState(self);
  let node = first ? firstChildOf(state.current) : lastChildOf(state.current);
  while (node !== 0) {
    const result = filterNode(state, node);
    if (result === NodeFilterResult.ACCEPT) {
      return moveTo(state, node);
    }
    if (result === NodeFilterResult.SKIP) {
      const child = first ? firstChildOf(node) : lastChildOf(node);
      if (child !== 0) {
        node = child;
        continue;
      }
    }
    for (;;) {
      const sibling = first ? nextSiblingOf(node) : previousSiblingOf(node);
      if (sibling !== 0) {
        node = sibling;
        break;
      }
      const parent = parentOf(node);
      if (parent === 0 || parent === state.root || parent === state.current) {
        return null;
      }
      node = parent;
    }
  }
  return null;
};

const traverseSiblings = (self: Platform, next: boolean): object | null => {
  const state = traversalState(self);
  let node = state.current;
  if (node === state.root) {
    return null;
  }
  for (;;) {
    let sibling = next ? nextSiblingOf(node) : previousSiblingOf(node);
    while (sibling !== 0) {
      node = sibling;
      const result = filterNode(state, node);
      if (result === NodeFilterResult.ACCEPT) {
        return moveTo(state, node);
      }
      sibling = next ? firstChildOf(node) : lastChildOf(node);
      if (result === NodeFilterResult.REJECT || sibling === 0) {
        sibling = next ? nextSiblingOf(node) : previousSiblingOf(node);
      }
    }
    node = parentOf(node);
    if (node === 0 || node === state.root) {
      return null;
    }
    if (filterNode(state, node) === NodeFilterResult.ACCEPT) {
      return null;
    }
  }
};

export const TreeWalker = {
  get_root: (_: Realm, self: Platform) => wrap(traversalState(self).root),
  get_whatToShow: (_: Realm, self: Platform) => traversalState(self).whatToShow,
  get_filter: (_: Realm, self: Platform) => traversalState(self).filter,
  get_currentNode: (_: Realm, self: Platform) => wrap(traversalState(self).current),
  set_currentNode(_: Realm, self: Platform, node: object): void {
    moveTo(traversalState(self), nodeId(node));
  },
  parentNode(_: Realm, self: Platform): object | null {
    const state = traversalState(self);
    let node = state.current;
    while (node !== 0 && node !== state.root) {
      node = parentOf(node);
      if (node !== 0 && filterNode(state, node) === NodeFilterResult.ACCEPT) {
        return moveTo(state, node);
      }
    }
    return null;
  },
  firstChild: (_: Realm, self: Platform) => traverseChildren(self, true),
  lastChild: (_: Realm, self: Platform) => traverseChildren(self, false),
  previousSibling: (_: Realm, self: Platform) => traverseSiblings(self, false),
  nextSibling: (_: Realm, self: Platform) => traverseSiblings(self, true),
  previousNode(_: Realm, self: Platform): object | null {
    const state = traversalState(self);
    let node = state.current;
    while (node !== state.root) {
      let sibling = previousSiblingOf(node);
      while (sibling !== 0) {
        node = sibling;
        let result = filterNode(state, node);
        while (result !== NodeFilterResult.REJECT && firstChildOf(node) !== 0) {
          node = lastChildOf(node);
          result = filterNode(state, node);
        }
        if (result === NodeFilterResult.ACCEPT) {
          return moveTo(state, node);
        }
        sibling = previousSiblingOf(node);
      }
      if (node === state.root || parentOf(node) === 0) {
        return null;
      }
      node = parentOf(node);
      if (filterNode(state, node) === NodeFilterResult.ACCEPT) {
        return moveTo(state, node);
      }
    }
    return null;
  },
  nextNode(_: Realm, self: Platform): object | null {
    const state = traversalState(self);
    let node = state.current;
    let result: number = NodeFilterResult.ACCEPT;
    for (;;) {
      while (result !== NodeFilterResult.REJECT && firstChildOf(node) !== 0) {
        node = firstChildOf(node);
        result = filterNode(state, node);
        if (result === NodeFilterResult.ACCEPT) {
          return moveTo(state, node);
        }
      }
      let temporary = node;
      while (temporary !== 0) {
        if (temporary === state.root) {
          return null;
        }
        const sibling = nextSiblingOf(temporary);
        if (sibling !== 0) {
          node = sibling;
          break;
        }
        temporary = parentOf(temporary);
      }
      if (temporary === 0) {
        return null;
      }
      result = filterNode(state, node);
      if (result === NodeFilterResult.ACCEPT) {
        return moveTo(state, node);
      }
    }
  },
};
