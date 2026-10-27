import { IFACE } from '../generated/ids.ts'
import { check, domException } from '../errors.ts'
import {
  ATTRIBUTE_NODE,
  CDATA_SECTION_NODE,
  COMMENT_NODE,
  DOCUMENT_FRAGMENT_NODE,
  DOCUMENT_NODE,
  DOCUMENT_TYPE_NODE,
  PROCESSING_INSTRUCTION_NODE,
  TEXT_NODE,
  binding,
  elementLocalName,
  isXMLDocument,
} from '../native.ts'
import { NodeImpl, StateImpl } from '../objects.ts'
import { Platform, create } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { nodeId, ownerDocumentOf, retain, tie, wrap } from '../wrap.ts'
import { mutations } from './mutations.ts'
import { type LiveRange, rangeMoved, registerRange } from './observers.ts'
import {
  childrenOf,
  firstChildOf,
  following,
  indexOf,
  isInclusiveAncestor,
  kindOf,
  lastChildOf,
  nextSiblingOf,
  parentOf,
  previousSiblingOf,
  rootOf,
} from './tree.ts'

const BEFORE = -1
const EQUAL = 0
const AFTER = 1

const isCharacterData = (kind: number): boolean =>
  kind === TEXT_NODE || kind === CDATA_SECTION_NODE || kind === COMMENT_NODE || kind === PROCESSING_INSTRUCTION_NODE

export function nodeLength(id: number): number {
  const kind = kindOf(id)
  if (kind === DOCUMENT_TYPE_NODE) {
    return 0
  }
  if (isCharacterData(kind)) {
    return binding.data(id).length
  }
  let count = 0
  for (let child = firstChildOf(id); child !== 0; child = nextSiblingOf(child)) {
    count++
  }
  return count
}

function childAt(parent: number, index: number): number {
  let child = firstChildOf(parent)
  for (let i = 0; i < index && child !== 0; i++) {
    child = nextSiblingOf(child)
  }
  return child
}

export function comparePoints(nodeA: number, offsetA: number, nodeB: number, offsetB: number): number {
  if (nodeA === nodeB) {
    return offsetA === offsetB ? EQUAL : offsetA < offsetB ? BEFORE : AFTER
  }
  if (isFollowing(nodeA, nodeB)) {
    const position = comparePoints(nodeB, offsetB, nodeA, offsetA)
    return position === BEFORE ? AFTER : position === AFTER ? BEFORE : EQUAL
  }
  if (isInclusiveAncestor(nodeA, nodeB)) {
    let child = nodeB
    while (parentOf(child) !== nodeA) {
      child = parentOf(child)
    }
    if (indexOf(child) < offsetA) {
      return AFTER
    }
  }
  return BEFORE
}

function isFollowing(a: number, b: number): boolean {
  if (isInclusiveAncestor(a, b)) {
    return false
  }
  if (isInclusiveAncestor(b, a)) {
    return true
  }
  const chainA: number[] = []
  for (let current = a; current !== 0; current = parentOf(current)) {
    chainA.unshift(current)
  }
  const chainB: number[] = []
  for (let current = b; current !== 0; current = parentOf(current)) {
    chainB.unshift(current)
  }
  let i = 0
  while (i < chainA.length && i < chainB.length && chainA[i] === chainB[i]) {
    i++
  }
  const childA = chainA[i]
  const childB = chainB[i]
  for (let sibling = nextSiblingOf(childB); sibling !== 0; sibling = nextSiblingOf(sibling)) {
    if (sibling === childA) {
      return true
    }
  }
  return false
}

export class RangeImpl extends StateImpl<LiveRange> {}
class StaticRangeImpl extends StateImpl<LiveRange> {}

const rangeState = (self: Platform): LiveRange => StateImpl.state(self as RangeImpl)

export function createRange(R: Realm, document: number, newTarget?: Function): object {
  const state: LiveRange = { start: document, startOffset: 0, end: document, endOffset: 0, keep: retain(document) }
  const range = create(R, IFACE.Range, RangeImpl, [state], newTarget)
  registerRange(state)
  return range
}

const rootOfRange = (state: LiveRange): number => rootOf(state.start)

function setBoundary(R: Realm, state: LiveRange, node: number, offset: number, start: boolean): void {
  if (node === 0) {
    throw domException(R, 'InvalidNodeTypeError', 'Attr nodes cannot be range boundaries.')
  }
  if (kindOf(node) === DOCUMENT_TYPE_NODE) {
    throw domException(R, 'InvalidNodeTypeError', 'DocumentType nodes cannot be range boundaries.')
  }
  if (offset > nodeLength(node)) {
    throw domException(R, 'IndexSizeError', `The offset ${offset} is larger than the node's length.`)
  }
  state.keep = retain(node)
  if (start) {
    if (rootOfRange(state) !== rootOf(node) || comparePoints(node, offset, state.end, state.endOffset) === AFTER) {
      state.end = node
      state.endOffset = offset
    }
    state.start = node
    state.startOffset = offset
  } else {
    if (rootOfRange(state) !== rootOf(node) || comparePoints(node, offset, state.start, state.startOffset) === BEFORE) {
      state.start = node
      state.startOffset = offset
    }
    state.end = node
    state.endOffset = offset
  }
  rangeMoved(state)
}

const isCollapsed = (state: LiveRange): boolean => state.start === state.end && state.startOffset === state.endOffset

function isContained(state: LiveRange, node: number): boolean {
  return (
    rootOf(node) === rootOfRange(state) &&
    comparePoints(node, 0, state.start, state.startOffset) === AFTER &&
    comparePoints(node, nodeLength(node), state.end, state.endOffset) === BEFORE
  )
}

const isPartiallyContained = (state: LiveRange, node: number): boolean =>
  isInclusiveAncestor(node, state.start) !== isInclusiveAncestor(node, state.end)

function commonAncestor(a: number, b: number): number {
  for (let ancestor = a; ancestor !== 0; ancestor = parentOf(ancestor)) {
    if (isInclusiveAncestor(ancestor, b)) {
      return ancestor
    }
  }
  return 0
}

function replaceDataOf(R: Realm, id: number, offset: number, count: number, data: string): void {
  mutations.replaceData(R, id, offset, count, data)
}

function cloneCharacterData(R: Realm, id: number, start: number, end: number): number {
  const clone = mutations.clone(R, id, false)
  binding.setData(clone, binding.data(id).substring(start, end))
  return clone
}

function processContents(R: Realm, state: LiveRange, mode: 'clone' | 'extract'): number {
  const document = ownerDocumentOf(state.start)
  const fragment = binding.createDocumentFragment(document)
  if (isCollapsed(state)) {
    return fragment
  }
  const { start, startOffset, end, endOffset } = state
  if (start === end && isCharacterData(kindOf(start))) {
    const clone = cloneCharacterData(R, start, startOffset, endOffset)
    mutations.append(R, clone, fragment)
    if (mode === 'extract') {
      replaceDataOf(R, start, startOffset, endOffset - startOffset, '')
    }
    return fragment
  }
  const common = commonAncestor(start, end)
  let firstPartiallyContained = 0
  if (!isInclusiveAncestor(start, end)) {
    for (const child of childrenOf(common)) {
      if (isPartiallyContained(state, child)) {
        firstPartiallyContained = child
        break
      }
    }
  }
  let lastPartiallyContained = 0
  if (!isInclusiveAncestor(end, start)) {
    for (let child = lastChildOf(common); child !== 0; child = previousSiblingOf(child)) {
      if (isPartiallyContained(state, child)) {
        lastPartiallyContained = child
        break
      }
    }
  }
  const contained: number[] = []
  for (const child of childrenOf(common)) {
    if (isContained(state, child)) {
      contained.push(child)
    }
  }
  if (contained.some((child) => kindOf(child) === DOCUMENT_TYPE_NODE)) {
    throw domException(R, 'HierarchyRequestError', 'The range contains a doctype.')
  }
  let newNode = start
  let newOffset = startOffset
  if (mode === 'extract') {
    if (!isInclusiveAncestor(start, end)) {
      let reference = start
      while (parentOf(reference) !== 0 && !isInclusiveAncestor(parentOf(reference), end)) {
        reference = parentOf(reference)
      }
      newNode = parentOf(reference)
      newOffset = indexOf(reference) + 1
    }
  }
  if (firstPartiallyContained !== 0) {
    if (isCharacterData(kindOf(firstPartiallyContained))) {
      const clone = cloneCharacterData(R, start, startOffset, nodeLength(start))
      mutations.append(R, clone, fragment)
      if (mode === 'extract') {
        replaceDataOf(R, start, startOffset, nodeLength(start) - startOffset, '')
      }
    } else {
      const clone = mutations.clone(R, firstPartiallyContained, false)
      mutations.append(R, clone, fragment)
      const sub: LiveRange = {
        start,
        startOffset,
        end: firstPartiallyContained,
        endOffset: nodeLength(firstPartiallyContained),
      }
      const subfragment = processContents(R, sub, mode)
      mutations.append(R, subfragment, clone)
    }
  }
  for (const child of contained) {
    if (mode === 'clone') {
      mutations.append(R, mutations.clone(R, child, true), fragment)
    } else {
      mutations.append(R, child, fragment)
    }
  }
  if (lastPartiallyContained !== 0) {
    if (isCharacterData(kindOf(lastPartiallyContained))) {
      const clone = cloneCharacterData(R, end, 0, endOffset)
      mutations.append(R, clone, fragment)
      if (mode === 'extract') {
        replaceDataOf(R, end, 0, endOffset, '')
      }
    } else {
      const clone = mutations.clone(R, lastPartiallyContained, false)
      mutations.append(R, clone, fragment)
      const sub: LiveRange = { start: lastPartiallyContained, startOffset: 0, end, endOffset }
      const subfragment = processContents(R, sub, mode)
      mutations.append(R, subfragment, clone)
    }
  }
  if (mode === 'extract') {
    state.start = newNode
    state.startOffset = newOffset
    state.end = newNode
    state.endOffset = newOffset
  }
  return fragment
}

function deleteContents(R: Realm, state: LiveRange): void {
  if (isCollapsed(state)) {
    return
  }
  const { start, startOffset, end, endOffset } = state
  if (start === end && isCharacterData(kindOf(start))) {
    replaceDataOf(R, start, startOffset, endOffset - startOffset, '')
    return
  }
  const toRemove: number[] = []
  const root = commonAncestor(start, end)
  for (let node = following(root, root); node !== 0; node = following(node, root)) {
    if (isContained(state, node) && !isContained(state, parentOf(node))) {
      toRemove.push(node)
    }
  }
  let newNode = start
  let newOffset = startOffset
  if (!isInclusiveAncestor(start, end)) {
    let reference = start
    while (parentOf(reference) !== 0 && !isInclusiveAncestor(parentOf(reference), end)) {
      reference = parentOf(reference)
    }
    newNode = parentOf(reference)
    newOffset = indexOf(reference) + 1
  }
  if (isCharacterData(kindOf(start))) {
    replaceDataOf(R, start, startOffset, nodeLength(start) - startOffset, '')
  }
  for (const node of toRemove) {
    mutations.remove(R, node)
  }
  if (isCharacterData(kindOf(end))) {
    replaceDataOf(R, end, 0, endOffset, '')
  }
  state.start = newNode
  state.startOffset = newOffset
  state.end = newNode
  state.endOffset = newOffset
}

function insertNode(R: Realm, state: LiveRange, node: number): void {
  const start = state.start
  const startKind = kindOf(start)
  if (
    startKind === PROCESSING_INSTRUCTION_NODE ||
    startKind === COMMENT_NODE ||
    (startKind === TEXT_NODE && parentOf(start) === 0) ||
    start === node
  ) {
    throw domException(R, 'HierarchyRequestError', 'The node cannot be inserted at the range start.')
  }
  let reference = startKind === TEXT_NODE ? start : childAt(start, state.startOffset)
  const parent = reference === 0 ? start : parentOf(reference)
  mutations.ensurePreInsertValidity(R, node, parent, reference)
  if (startKind === TEXT_NODE) {
    reference = mutations.splitText(R, start, state.startOffset)
  }
  if (node === reference) {
    reference = nextSiblingOf(reference)
  }
  if (parentOf(node) !== 0) {
    mutations.remove(R, node)
  }
  let newOffset = reference === 0 ? nodeLength(parent) : indexOf(reference)
  newOffset += kindOf(node) === DOCUMENT_FRAGMENT_NODE ? nodeLength(node) : 1
  mutations.preInsert(R, node, parent, reference)
  if (isCollapsed(state)) {
    state.end = parent
    state.endOffset = newOffset
  }
}

const boundaryNode = (R: Realm, node: object): number => {
  const id = nodeId(node)
  if (id === 0) {
    throw domException(R, 'InvalidNodeTypeError', 'Attr nodes cannot be range boundaries.')
  }
  return id
}

const parentForBoundary = (R: Realm, id: number): number => {
  const parent = parentOf(id)
  if (parent === 0) {
    throw domException(R, 'InvalidNodeTypeError', 'The node has no parent.')
  }
  return parent
}

function stringify(state: LiveRange): string {
  const { start, startOffset, end, endOffset } = state
  if (start === end && kindOf(start) === TEXT_NODE) {
    return binding.data(start).substring(startOffset, endOffset)
  }
  let result = ''
  if (kindOf(start) === TEXT_NODE) {
    result += binding.data(start).substring(startOffset)
  }
  const root = rootOfRange(state)
  for (let node = following(root, root); node !== 0; node = following(node, root)) {
    if (kindOf(node) === TEXT_NODE && isContained(state, node)) {
      result += binding.data(node)
    }
  }
  if (kindOf(end) === TEXT_NODE) {
    result += binding.data(end).substring(0, endOffset)
  }
  return result
}

export const AbstractRange = {
  get_startContainer: (_: Realm, self: Platform) => wrap(rangeState(self).start),
  get_startOffset: (_: Realm, self: Platform) => rangeState(self).startOffset,
  get_endContainer: (_: Realm, self: Platform) => wrap(rangeState(self).end),
  get_endOffset: (_: Realm, self: Platform) => rangeState(self).endOffset,
  get_collapsed: (_: Realm, self: Platform) => isCollapsed(rangeState(self)),
}

export const StaticRange = {
  construct(
    R: Realm,
    newTarget: Function,
    init: { startContainer: object; startOffset: number; endContainer: object; endOffset: number },
  ): object {
    const start = nodeId(init.startContainer)
    const end = nodeId(init.endContainer)
    for (const id of [start, end]) {
      if (id === 0 || kindOf(id) === DOCUMENT_TYPE_NODE) {
        throw domException(R, 'InvalidNodeTypeError', 'DocumentType and Attr nodes cannot be range boundaries.')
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
    )
  },
}

export const Range = {
  construct: (R: Realm, newTarget: Function) => createRange(R, R.document, newTarget),
  get_commonAncestorContainer: (_: Realm, self: Platform) =>
    wrap(commonAncestor(rangeState(self).start, rangeState(self).end)),
  setStart: (R: Realm, self: Platform, node: object, offset: number) =>
    setBoundary(R, rangeState(self), boundaryNode(R, node), offset, true),
  setEnd: (R: Realm, self: Platform, node: object, offset: number) =>
    setBoundary(R, rangeState(self), boundaryNode(R, node), offset, false),
  setStartBefore(R: Realm, self: Platform, node: object): void {
    const id = boundaryNode(R, node)
    setBoundary(R, rangeState(self), parentForBoundary(R, id), indexOf(id), true)
  },
  setStartAfter(R: Realm, self: Platform, node: object): void {
    const id = boundaryNode(R, node)
    setBoundary(R, rangeState(self), parentForBoundary(R, id), indexOf(id) + 1, true)
  },
  setEndBefore(R: Realm, self: Platform, node: object): void {
    const id = boundaryNode(R, node)
    setBoundary(R, rangeState(self), parentForBoundary(R, id), indexOf(id), false)
  },
  setEndAfter(R: Realm, self: Platform, node: object): void {
    const id = boundaryNode(R, node)
    setBoundary(R, rangeState(self), parentForBoundary(R, id), indexOf(id) + 1, false)
  },
  collapse(_: Realm, self: Platform, toStart: boolean): void {
    const state = rangeState(self)
    if (toStart) {
      state.end = state.start
      state.endOffset = state.startOffset
    } else {
      state.start = state.end
      state.startOffset = state.endOffset
    }
  },
  selectNode(R: Realm, self: Platform, node: object): void {
    const id = boundaryNode(R, node)
    const parent = parentForBoundary(R, id)
    const index = indexOf(id)
    const state = rangeState(self)
    state.start = parent
    state.startOffset = index
    state.end = parent
    state.endOffset = index + 1
    rangeMoved(state)
  },
  selectNodeContents(R: Realm, self: Platform, node: object): void {
    const id = boundaryNode(R, node)
    if (kindOf(id) === DOCUMENT_TYPE_NODE) {
      throw domException(R, 'InvalidNodeTypeError', 'DocumentType nodes cannot be range boundaries.')
    }
    const state = rangeState(self)
    state.start = id
    state.startOffset = 0
    state.end = id
    state.endOffset = nodeLength(id)
    rangeMoved(state)
  },
  compareBoundaryPoints(R: Realm, self: Platform, how: number, sourceRange: object): number {
    if (how > 3) {
      throw domException(R, 'NotSupportedError', `The comparison method ${how} is not one of the supported values.`)
    }
    const state = rangeState(self)
    const source = rangeState(Platform.unwrap(sourceRange)!)
    if (rootOfRange(state) !== rootOfRange(source)) {
      throw domException(R, 'WrongDocumentError', 'The two ranges are not in the same tree.')
    }
    switch (how) {
      case 0:
        return comparePoints(state.start, state.startOffset, source.start, source.startOffset)
      case 1:
        return comparePoints(state.end, state.endOffset, source.start, source.startOffset)
      case 2:
        return comparePoints(state.end, state.endOffset, source.end, source.endOffset)
      default:
        return comparePoints(state.start, state.startOffset, source.end, source.endOffset)
    }
  },
  deleteContents: (R: Realm, self: Platform) => deleteContents(R, rangeState(self)),
  extractContents: (R: Realm, self: Platform) => wrap(processContents(R, rangeState(self), 'extract')),
  cloneContents: (R: Realm, self: Platform) => wrap(processContents(R, rangeState(self), 'clone')),
  insertNode(R: Realm, self: Platform, node: object): void {
    insertNode(R, rangeState(self), boundaryNode(R, node))
  },
  surroundContents(R: Realm, self: Platform, newParent: object): void {
    const state = rangeState(self)
    const root = rootOfRange(state)
    for (let node = following(root, root); node !== 0; node = following(node, root)) {
      if (kindOf(node) !== TEXT_NODE && isPartiallyContained(state, node)) {
        throw domException(R, 'InvalidStateError', 'The range partially contains a non-Text node.')
      }
    }
    const parent = boundaryNode(R, newParent)
    const kind = kindOf(parent)
    if (kind === DOCUMENT_NODE || kind === DOCUMENT_TYPE_NODE || kind === DOCUMENT_FRAGMENT_NODE) {
      throw domException(R, 'InvalidNodeTypeError', 'The new parent cannot be a document, doctype, or fragment.')
    }
    const fragment = processContents(R, state, 'extract')
    if (firstChildOf(parent) !== 0) {
      mutations.replaceAll(R, 0, parent)
    }
    insertNode(R, state, parent)
    mutations.append(R, fragment, parent)
    const index = indexOf(parent)
    state.start = parentOf(parent)
    state.startOffset = index
    state.end = parentOf(parent)
    state.endOffset = index + 1
  },
  cloneRange(R: Realm, self: Platform): object {
    const state = rangeState(self)
    const clone = createRange(R, ownerDocumentOf(state.start))
    Object.assign(rangeState(Platform.unwrap(clone)!), {
      start: state.start,
      startOffset: state.startOffset,
      end: state.end,
      endOffset: state.endOffset,
    })
    return clone
  },
  detach: () => {},
  isPointInRange(R: Realm, self: Platform, node: object, offset: number): boolean {
    const state = rangeState(self)
    const id = nodeId(node)
    if (id === 0 || rootOf(id) !== rootOfRange(state)) {
      return false
    }
    if (kindOf(id) === DOCUMENT_TYPE_NODE) {
      throw domException(R, 'InvalidNodeTypeError', 'DocumentType nodes cannot be range boundaries.')
    }
    if (offset > nodeLength(id)) {
      throw domException(R, 'IndexSizeError', `The offset ${offset} is larger than the node's length.`)
    }
    return (
      comparePoints(id, offset, state.start, state.startOffset) !== BEFORE &&
      comparePoints(id, offset, state.end, state.endOffset) !== AFTER
    )
  },
  comparePoint(R: Realm, self: Platform, node: object, offset: number): number {
    const state = rangeState(self)
    const id = nodeId(node)
    if (id === 0 || rootOf(id) !== rootOfRange(state)) {
      throw domException(R, 'WrongDocumentError', 'The node is not in the same tree as the range.')
    }
    if (kindOf(id) === DOCUMENT_TYPE_NODE) {
      throw domException(R, 'InvalidNodeTypeError', 'DocumentType nodes cannot be range boundaries.')
    }
    if (offset > nodeLength(id)) {
      throw domException(R, 'IndexSizeError', `The offset ${offset} is larger than the node's length.`)
    }
    if (comparePoints(id, offset, state.start, state.startOffset) === BEFORE) {
      return -1
    }
    if (comparePoints(id, offset, state.end, state.endOffset) === AFTER) {
      return 1
    }
    return 0
  },
  intersectsNode(_: Realm, self: Platform, node: object): boolean {
    const state = rangeState(self)
    const id = nodeId(node)
    if (id === 0 || rootOf(id) !== rootOfRange(state)) {
      return false
    }
    const parent = parentOf(id)
    if (parent === 0) {
      return true
    }
    const offset = indexOf(id)
    return (
      comparePoints(parent, offset, state.end, state.endOffset) === BEFORE &&
      comparePoints(parent, offset + 1, state.start, state.startOffset) === AFTER
    )
  },
  toString: (_: Realm, self: Platform) => stringify(rangeState(self)),
  createContextualFragment(R: Realm, self: Platform, html: string): object {
    const state = rangeState(self)
    const startKind = kindOf(state.start)
    let element = startKind === 1 ? state.start : isCharacterData(startKind) ? parentOf(state.start) : 0
    if (
      element === 0 ||
      kindOf(element) !== 1 ||
      (binding.namespaceUri(element) === 'http://www.w3.org/1999/xhtml' &&
        elementLocalName(element) === 'html' &&
        !isXMLDocument(ownerDocumentOf(element)))
    ) {
      element = check(R, binding.createElement(ownerDocumentOf(state.start), 'body'))
    }
    return wrap(binding.parseFragment(element, html))!
  },
}

export { ATTRIBUTE_NODE, NodeImpl }
