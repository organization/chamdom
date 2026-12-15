import { IFACE } from '../generated/ids.ts'
import { typeError } from '../errors.ts'
import { CONNECTED, KIND, binding, read } from '../native.ts'
import { StateImpl } from '../objects.ts'
import { type Platform, create, proxyOf } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { nodeId, onAdopted, ownerDocumentOf, retain, syncAdopted, tie, wrap } from '../wrap.ts'
import { staticNodeList } from './collections.ts'
import { reportException } from './events.ts'
import { hooks } from './hooks.ts'
import { formAssociatedTreeChanged } from './custom-elements.ts'
import { slotTreeChanged } from './shadow.ts'
import { noteTreeChange } from './states.ts'
import { onDocumentsReleased } from './release.ts'
import { iteratorPreRemove, type NodeIteratorImpl } from './traversal.ts'
import { parentOf, rootOf } from './tree.ts'

const LOG_RANGE_INSERT = 1
const LOG_REMOVE = 2
const LOG_INSERTED = 3
const LOG_RECORD = 4
const LOG_ADOPTED = 5
const LOG_MOVE_REMOVE = 6
const LOG_MOVED = 7

let logging = false

export const enableMutationLog = (): void => {
  if (!logging) {
    logging = true
    binding.setMutationLog(true)
  }
}

export interface LiveRange {
  start: number
  startOffset: number
  end: number
  endOffset: number
  keep?: object
  holder?: RangeHolder
}

interface RangeHolder {
  ref: WeakRef<LiveRange>
  document: number
}

const ranges = new Map<number, Set<RangeHolder>>()

function rangesOf(document: number): Set<RangeHolder> {
  let set = ranges.get(document)
  if (set === undefined) {
    set = new Set()
    ranges.set(document, set)
  }
  return set
}

function forgetHolder(holder: RangeHolder): void {
  const set = ranges.get(holder.document)
  set?.delete(holder)
  if (set?.size === 0) {
    ranges.delete(holder.document)
  }
}

const rangeRegistry = new FinalizationRegistry<RangeHolder>(forgetHolder)

export function registerRange(range: LiveRange): void {
  enableMutationLog()
  const holder: RangeHolder = { ref: new WeakRef(range), document: ownerDocumentOf(range.start) }
  range.holder = holder
  rangesOf(holder.document).add(holder)
  rangeRegistry.register(range, holder)
}

export function rangeMoved(range: LiveRange): void {
  range.keep = retain(rootOf(range.start))
  const holder = range.holder
  const document = ownerDocumentOf(range.start)
  if (holder !== undefined && holder.document !== document) {
    forgetHolder(holder)
    holder.document = document
    rangesOf(document).add(holder)
  }
}

onDocumentsReleased((documents) => {
  for (const document of documents) {
    ranges.delete(document)
  }
})

onAdopted((previous) => {
  for (const holder of ranges.get(previous) ?? []) {
    const range = holder.ref.deref()
    if (range !== undefined) {
      rangeMoved(range)
    }
  }
})

export function* liveRanges(node: number, other = node): Generator<LiveRange> {
  const document = ownerDocumentOf(node)
  const second = ownerDocumentOf(other)
  for (const set of [ranges.get(document), second === document ? undefined : ranges.get(second)]) {
    if (set === undefined) {
      continue
    }
    for (const holder of set) {
      const range = holder.ref.deref()
      if (range === undefined) {
        set.delete(holder)
      } else {
        yield range
      }
    }
  }
}

const iterators = new Set<WeakRef<NodeIteratorImpl>>()

export function registerIterator(iterator: NodeIteratorImpl): void {
  iterators.add(new WeakRef(iterator))
}

const isInclusiveDescendant = (node: number, ancestor: number): boolean => {
  if ((read(node, KIND) & CONNECTED) !== (read(ancestor, KIND) & CONNECTED)) {
    return false
  }
  for (let current = node; current !== 0; current = parentOf(current)) {
    if (current === ancestor) {
      return true
    }
  }
  return false
}

function rangeRemovingSteps(node: number, parent: number, index: number): void {
  for (const range of liveRanges(parent, node)) {
    if (isInclusiveDescendant(range.start, node)) {
      range.start = parent
      range.startOffset = index
    }
    if (isInclusiveDescendant(range.end, node)) {
      range.end = parent
      range.endOffset = index
    }
    if (range.start === parent && range.startOffset > index) {
      range.startOffset--
    }
    if (range.end === parent && range.endOffset > index) {
      range.endOffset--
    }
  }
}

function rangeInsertSteps(parent: number, index: number, count: number): void {
  for (const range of liveRanges(parent)) {
    if (range.start === parent && range.startOffset > index) {
      range.startOffset += count
    }
    if (range.end === parent && range.endOffset > index) {
      range.endOffset += count
    }
  }
}

function treeChanged(node: number, parent: number): void {
  noteTreeChange(node, parent)
  slotTreeChanged(node, parent)
  formAssociatedTreeChanged(node, parent)
}

let logBuffer = new Uint32Array(1024)
let draining = false

function drainLog(): [Uint32Array, number] {
  let log = draining ? new Uint32Array(64) : logBuffer
  let length = binding.drainMutationLog(log)
  if (length > log.length) {
    log = new Uint32Array(Math.max(length, log.length * 2))
    if (!draining) {
      logBuffer = log
    }
    length = binding.drainMutationLog(log)
  }
  return [log, length]
}

export function processMutationLog(): void {
  syncAdopted()
  if (!logging) {
    return
  }
  const [log, length] = drainLog()
  if (length === 0) {
    return
  }
  const outer = draining
  draining = true
  try {
    readLog(log, length)
  } finally {
    draining = outer
  }
}

function logIds(log: Uint32Array, start: number, count: number): number[] {
  const ids: number[] = []
  for (let i = start; i < start + count; i++) {
    ids.push(log[i])
  }
  return ids
}

function readLog(log: Uint32Array, length: number): void {
  let i = 0
  while (i < length) {
    switch (log[i]) {
      case LOG_RANGE_INSERT:
        rangeInsertSteps(log[i + 1], log[i + 2], log[i + 3])
        i += 4
        break
      case LOG_REMOVE:
      case LOG_MOVE_REMOVE: {
        const moving = log[i] === LOG_MOVE_REMOVE
        const node = log[i + 1]
        const parent = log[i + 2]
        rangeRemovingSteps(node, parent, log[i + 3])
        for (const reference of iterators) {
          const iterator = reference.deref()
          if (iterator === undefined) {
            iterators.delete(reference)
          } else {
            iteratorPreRemove(iterator, node, parent, log[i + 4], log[i + 5])
          }
        }
        addTransientObservers(node, parent)
        treeChanged(node, parent)
        hooks.slotChildrenChanged(parent)
        if (!moving) {
          hooks.removedFromLog(node, parent, log[i + 4], log[i + 5])
        }
        i += 6
        break
      }
      case LOG_MOVED:
        treeChanged(log[i + 1], parentOf(log[i + 1]))
        hooks.slotChildrenChanged(parentOf(log[i + 1]))
        hooks.movedFromLog(log[i + 1])
        i += 2
        break
      case LOG_INSERTED:
        treeChanged(log[i + 1], parentOf(log[i + 1]))
        hooks.slotChildrenChanged(parentOf(log[i + 1]))
        hooks.insertedFromLog(log[i + 1])
        i += 2
        break
      case LOG_ADOPTED:
        hooks.adoptedFromLog(log[i + 1], log[i + 2])
        i += 3
        break
      case LOG_RECORD: {
        const target = log[i + 1]
        const previous = log[i + 2]
        const next = log[i + 3]
        const added = log[i + 4]
        const removed = log[i + 5]
        const start = i + 6
        if (observedTargets > 0) {
          queueTreeRecord(target, logIds(log, start, added), logIds(log, start + added, removed), previous, next)
        }
        i = start + added + removed
        break
      }
      default:
        throw new Error(`chamdom: unknown mutation log entry ${log[i]}`)
    }
  }
}

interface ObserverOptions {
  childList: boolean
  attributes: boolean
  characterData: boolean
  subtree: boolean
  attributeOldValue: boolean
  characterDataOldValue: boolean
  attributeFilter: string[] | undefined
}

interface Registration {
  observer: MutationObserverImpl
  options: ObserverOptions
  source: Registration | null
}

interface ObserverState {
  realm: Realm
  callback: Function
  queue: object[]
  nodes: Set<number>
  order: number
}

export class MutationObserverImpl extends StateImpl<ObserverState> {}

const registrations = new Map<number, Registration[]>()
const pending = new Set<MutationObserverImpl>()
let created = 0
let observedTargets = 0
let microtaskQueued = false

const observerState = (self: Platform): ObserverState => StateImpl.state(self as MutationObserverImpl)

function addTransientObservers(node: number, parent: number): void {
  if (observedTargets === 0) {
    return
  }
  for (let ancestor = parent; ancestor !== 0; ancestor = parentOf(ancestor)) {
    for (const registered of registrations.get(ancestor) ?? []) {
      if (registered.options.subtree) {
        let list = registrations.get(node)
        if (list === undefined) {
          list = []
          registrations.set(node, list)
          observedTargets++
        }
        list.push({
          observer: registered.observer,
          options: registered.options,
          source: registered.source ?? registered,
        })
        observerState(registered.observer).nodes.add(node)
        pending.add(registered.observer)
        queueObserverMicrotask()
      }
    }
  }
}

interface RecordInit {
  type: 'childList' | 'attributes' | 'characterData'
  target: number
  name?: string | null
  namespace?: string | null
  oldValue?: string | null
  added?: number[]
  removed?: number[]
  previous?: number
  next?: number
}

class MutationRecordImpl extends StateImpl<{
  realm: Realm
  type: string
  target: object
  added: object[] | object
  removed: object[] | object
  previous: object | null
  next: object | null
  name: string | null
  namespace: string | null
  oldValue: string | null
}> {}

function queueRecord(init: RecordInit): void {
  const interested = new Map<MutationObserverImpl, string | null>()
  for (let node = init.target; node !== 0; node = parentOf(node)) {
    for (const registered of registrations.get(node) ?? []) {
      const options = registered.options
      if (node !== init.target && !options.subtree) {
        continue
      }
      if (init.type === 'attributes') {
        if (!options.attributes) {
          continue
        }
        if (
          options.attributeFilter !== undefined &&
          (!options.attributeFilter.includes(init.name!) || init.namespace !== null)
        ) {
          continue
        }
      }
      if (init.type === 'characterData' && !options.characterData) {
        continue
      }
      if (init.type === 'childList' && !options.childList) {
        continue
      }
      const observer = registered.observer
      if (!interested.has(observer)) {
        interested.set(observer, null)
      }
      if (
        (init.type === 'attributes' && options.attributeOldValue) ||
        (init.type === 'characterData' && options.characterDataOldValue)
      ) {
        interested.set(observer, init.oldValue ?? null)
      }
    }
  }
  for (const [observer, oldValue] of interested) {
    const state = observerState(observer)
    const R = state.realm
    const record = create(R, IFACE.MutationRecord, MutationRecordImpl, [
      {
        realm: R,
        type: init.type,
        target: wrap(init.target)!,
        added: (init.added ?? []).map((id) => wrap(id)!),
        removed: (init.removed ?? []).map((id) => wrap(id)!),
        previous: wrap(init.previous ?? 0),
        next: wrap(init.next ?? 0),
        name: init.name ?? null,
        namespace: init.namespace ?? null,
        oldValue,
      },
    ])
    state.queue.push(record)
    pending.add(observer)
  }
  if (interested.size > 0) {
    queueObserverMicrotask()
  }
}

function queueTreeRecord(target: number, added: number[], removed: number[], previous: number, next: number): void {
  queueRecord({ type: 'childList', target, added, removed, previous, next })
}

export function queueAttributeRecord(
  target: number,
  name: string,
  namespace: string | null,
  oldValue: string | null,
): void {
  if (observedTargets > 0) {
    queueRecord({ type: 'attributes', target, name, namespace, oldValue })
  }
}

export function queueCharacterDataRecord(target: number, oldValue: string): void {
  if (observedTargets > 0) {
    queueRecord({ type: 'characterData', target, oldValue })
  }
}

export const hasObservers = (): boolean => observedTargets > 0

export function queueObserverMicrotask(): void {
  if (microtaskQueued) {
    return
  }
  microtaskQueued = true
  queueMicrotask(notifyObservers)
}

function dropRegistrations(observer: MutationObserverImpl, keep: (registered: Registration) => boolean): void {
  const nodes = observerState(observer).nodes
  for (const node of nodes) {
    const list = registrations.get(node)
    if (list === undefined) {
      nodes.delete(node)
      continue
    }
    const kept = list.filter(keep)
    if (kept.length === 0) {
      registrations.delete(node)
      observedTargets--
    } else if (kept.length !== list.length) {
      registrations.set(node, kept)
    }
    if (!kept.some((registered) => registered.observer === observer)) {
      nodes.delete(node)
    }
  }
}

function notifyObservers(): void {
  microtaskQueued = false
  const notifySet = [...pending].sort((a, b) => observerState(a).order - observerState(b).order)
  pending.clear()
  const signalSet = hooks.takeSignalSlots()
  for (const observer of notifySet) {
    const state = observerState(observer)
    const records = state.queue.splice(0)
    dropRegistrations(observer, (registered) => registered.observer !== observer || registered.source === null)
    if (records.length > 0) {
      const object = proxyOf(observer)
      try {
        Reflect.apply(state.callback, object, [state.realm.intrinsics.Array.from(records), object])
      } catch (error) {
        reportException(state.realm, error)
      }
    }
  }
  hooks.fireSlotChanges(signalSet)
}

export const MutationObserver = {
  construct(R: Realm, newTarget: Function, callback: Function): object {
    return create(
      R,
      IFACE.MutationObserver,
      MutationObserverImpl,
      [{ realm: R, callback, queue: [], nodes: new Set(), order: created++ }],
      newTarget,
    )
  },
  observe(R: Realm, self: Platform, target: object, init: Partial<ObserverOptions>): void {
    enableMutationLog()
    const options = { ...init }
    if (
      (options.attributeOldValue !== undefined || options.attributeFilter !== undefined) &&
      options.attributes === undefined
    ) {
      options.attributes = true
    }
    if (options.characterDataOldValue !== undefined && options.characterData === undefined) {
      options.characterData = true
    }
    if (!options.childList && !options.attributes && !options.characterData) {
      throw typeError(
        R,
        "The options object must set at least one of 'attributes', 'characterData', or 'childList' to true.",
      )
    }
    if (options.attributeOldValue && !options.attributes) {
      throw typeError(
        R,
        "The options object may only set 'attributeOldValue' to true when 'attributes' is true or not present.",
      )
    }
    if (options.attributeFilter !== undefined && !options.attributes) {
      throw typeError(R, "The options object may only set 'attributeFilter' when 'attributes' is true or not present.")
    }
    if (options.characterDataOldValue && !options.characterData) {
      throw typeError(
        R,
        "The options object may only set 'characterDataOldValue' to true when 'characterData' is true or not present.",
      )
    }
    const normalized: ObserverOptions = {
      childList: options.childList === true,
      attributes: options.attributes === true,
      characterData: options.characterData === true,
      subtree: options.subtree === true,
      attributeOldValue: options.attributeOldValue === true,
      characterDataOldValue: options.characterDataOldValue === true,
      attributeFilter: options.attributeFilter,
    }
    const id = nodeId(target)
    const observer = self as MutationObserverImpl
    const state = observerState(observer)
    let list = registrations.get(id)
    if (list === undefined) {
      list = []
      registrations.set(id, list)
      observedTargets++
    }
    const existing = list.find((registered) => registered.observer === observer && registered.source === null)
    if (existing !== undefined) {
      dropRegistrations(observer, (registered) => registered.source !== existing)
      existing.options = normalized
    } else {
      list.push({ observer, options: normalized, source: null })
      state.nodes.add(id)
    }
  },
  disconnect(_: Realm, self: Platform): void {
    const observer = self as MutationObserverImpl
    dropRegistrations(observer, (registered) => registered.observer !== observer)
    observerState(observer).queue.length = 0
  },
  takeRecords: (_: Realm, self: Platform) => observerState(self).queue.splice(0),
}

const recordState = (self: Platform) => StateImpl.state(self as MutationRecordImpl)

function recordNodes(self: Platform, key: 'added' | 'removed'): object {
  const state = recordState(self)
  const nodes = state[key]
  if (Array.isArray(nodes)) {
    state[key] = tie(staticNodeList(state.realm, nodes.map(nodeId)), nodes)
  }
  return state[key] as object
}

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
}

export function forgetObservedNodes(ids: Uint32Array): void {
  if (registrations.size === 0) {
    return
  }
  for (const id of ids) {
    const list = registrations.get(id)
    if (list !== undefined) {
      registrations.delete(id)
      observedTargets--
      for (const registered of list) {
        observerState(registered.observer).nodes.delete(id)
      }
    }
  }
}
