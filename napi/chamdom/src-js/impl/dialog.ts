import { IFACE } from '../generated/ids.ts'
import { domException } from '../errors.ts'
import { CONNECTED, ELEMENT_NODE, KIND, NS_HTML, binding, elementLocalName, namespaceOf, read } from '../native.ts'
import type { Platform } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { ownerDocumentOf, realmOfNode, wrap } from '../wrap.ts'
import { documentState } from './document.ts'
import { getAttributeValue, removeAttributeValue, setAttributeValue } from './element.ts'
import { fire } from './events.ts'
import {
  autofocusDone,
  autofocusInserted,
  focus,
  focusDelegate,
  focusedElement,
  inertFixup,
  topLevelFocusedElement,
} from './focus.ts'
import { clientBox } from './geometry.ts'
import { hooks } from './hooks.ts'
import { asciiLowercase, idOfSelf } from './node.ts'
import {
  type CloseWatcher,
  destroyCloseWatcher,
  establishCloseWatcher,
  flatParent,
  hidePopoversForTopLayer,
  isShowing,
  requestCloseWatcher,
  stampTopLayer,
} from './popover.ts'
import { enableMutationLog } from './observers.ts'
import { onNodesFreed } from './release.ts'
import { forEachDescendant, isShadowRootId, kindOf, parentOf, rootOf } from './tree.ts'

interface ToggleTracker {
  oldState: string
  cancelled: boolean
}

interface DialogState {
  returnValue: string
  previous: number
  watcher: CloseWatcher | null
  requestCloseReturnValue: string | null
  requestCloseSource: number
  enableForRequestClose: boolean
  toggle: ToggleTracker | null
}

const dialogs = new Map<number, DialogState>()
const modal = new Map<number, number>()
const openDialogs = new Map<number, number[]>()
const pointerdownTargets = new Map<number, number>()
const pendingInserted: number[] = []
const pendingRemoved: number[] = []
let modalChanges = 0

const listedDialogs = (): number[] => [...modal.keys(), ...[...openDialogs.values()].flat()]

export const isModal = (id: number): boolean => modal.has(id)
export const modalVersion = (): number => modalChanges

export function blockingDialog(document: number): number {
  let found = 0
  for (const [id, owner] of modal) {
    if (owner === document) {
      found = id
    }
  }
  return found
}

export function forgetModal(documents: number[]): void {
  for (const [id, document] of modal) {
    if (documents.includes(document)) {
      modal.delete(id)
    }
  }
  for (const document of documents) {
    openDialogs.delete(document)
    pointerdownTargets.delete(document)
  }
}

function dialogState(id: number): DialogState {
  let state = dialogs.get(id)
  if (state === undefined) {
    state = {
      returnValue: '',
      previous: 0,
      watcher: null,
      requestCloseReturnValue: null,
      requestCloseSource: 0,
      enableForRequestClose: false,
      toggle: null,
    }
    dialogs.set(id, state)
  }
  return state
}

const isOpen = (id: number): boolean => getAttributeValue(id, 'open') !== null

const connected = (id: number): boolean => (read(id, KIND) & CONNECTED) !== 0

const fullyActive = (document: number): boolean => documentState(document).browsingContext

const isDialog = (id: number): boolean =>
  kindOf(id) === ELEMENT_NODE && namespaceOf(id) === NS_HTML && elementLocalName(id) === 'dialog'

const wrapOrNull = (id: number): object | null => (id === 0 ? null : wrap(id))

function setModal(id: number, value: boolean): void {
  if (value || modal.has(id)) {
    modalChanges++
    modal.delete(id)
    if (value) {
      modal.set(id, ownerDocumentOf(id))
    }
    stampTopLayer(id, value)
  }
}

const CLOSED_BY = ['any', 'closerequest', 'none']

function closedBy(id: number): string {
  const value = asciiLowercase(getAttributeValue(id, 'closedby') ?? '')
  if (CLOSED_BY.includes(value)) {
    return value
  }
  return isModal(id) ? 'closerequest' : 'none'
}

function queueToggle(id: number, oldState: string, newState: string, source: number): void {
  const state = dialogState(id)
  if (state.toggle !== null) {
    oldState = state.toggle.oldState
    state.toggle.cancelled = true
    state.toggle = null
  }
  const tracker: ToggleTracker = { oldState, cancelled: false }
  state.toggle = tracker
  const R = realmOfNode(id)
  const target = wrap(id)!
  const sourceObject = wrapOrNull(source)
  hooks.setTimeout(
    R,
    () => {
      if (tracker.cancelled) {
        return
      }
      fire(R, target, 'toggle', { oldState, newState, source: sourceObject }, IFACE.ToggleEvent)
      if (state.toggle === tracker) {
        state.toggle = null
      }
    },
    0,
  )
}

function beforeOpen(R: Realm, id: number, source: number): boolean {
  return fire(
    R,
    wrap(id)!,
    'beforetoggle',
    { cancelable: true, oldState: 'closed', newState: 'open', source: wrapOrNull(source) },
    IFACE.ToggleEvent,
  )
}

function show(R: Realm, id: number): void {
  if (isOpen(id) && !isModal(id)) {
    return
  }
  if (isOpen(id)) {
    throw domException(R, 'InvalidStateError', 'The dialog is already open as a modal dialog.')
  }
  if (!beforeOpen(R, id, 0) || isOpen(id)) {
    return
  }
  queueToggle(id, 'closed', 'open', 0)
  setAttributeValue(R, id, 'open', '')
  dialogState(id).previous = topLevelFocusedElement(ownerDocumentOf(id))
  hidePopoversForTopLayer(R, id)
  dialogFocusingSteps(R, id)
}

export function showModalDialog(R: Realm, id: number, source: number): void {
  if (isOpen(id) && isModal(id)) {
    return
  }
  if (isOpen(id)) {
    throw domException(R, 'InvalidStateError', 'The dialog is already open as a non-modal dialog.')
  }
  if (!fullyActive(ownerDocumentOf(id))) {
    throw domException(R, 'InvalidStateError', 'The document is not fully active.')
  }
  if (!connected(id)) {
    throw domException(R, 'InvalidStateError', 'The dialog is not connected.')
  }
  if (isShowing(id)) {
    throw domException(R, 'InvalidStateError', 'The dialog is already showing as a popover.')
  }
  if (!beforeOpen(R, id, source) || isOpen(id) || !connected(id) || isShowing(id)) {
    return
  }
  queueToggle(id, 'closed', 'open', source)
  setAttributeValue(R, id, 'open', '')
  setModal(id, true)
  dialogState(id).previous = topLevelFocusedElement(ownerDocumentOf(id))
  hidePopoversForTopLayer(R, id)
  dialogFocusingSteps(R, id)
  inertFixup(id)
}

export function dialogFocusingSteps(R: Realm, id: number): void {
  let control = getAttributeValue(id, 'autofocus') !== null ? id : focusDelegate(id)
  if (control === 0) {
    control = id
  }
  focus(R, control, {})
  autofocusDone(ownerDocumentOf(control))
}

function isShadowIncludingInclusiveAncestor(ancestor: number, node: number): boolean {
  for (let id = node; id !== 0; id = isShadowRootId(id) ? hooks.shadowHost(id) : parentOf(id)) {
    if (id === ancestor) {
      return true
    }
  }
  return false
}

function containsFocus(dialog: number, focused: number): boolean {
  for (let node = focused; node !== 0; node = flatParent(node)) {
    if (node === dialog) {
      return true
    }
  }
  return isShadowIncludingInclusiveAncestor(dialog, focused)
}

export function closeDialog(R: Realm, id: number, result: string | null, source: number): void {
  if (!isOpen(id)) {
    return
  }
  fire(
    R,
    wrap(id)!,
    'beforetoggle',
    { oldState: 'open', newState: 'closed', source: wrapOrNull(source) },
    IFACE.ToggleEvent,
  )
  if (!isOpen(id)) {
    return
  }
  queueToggle(id, 'open', 'closed', source)
  removeAttributeValue(R, id, 'open')
  const wasModal = isModal(id)
  setModal(id, false)
  const state = dialogState(id)
  if (result !== null) {
    state.returnValue = result
  }
  state.requestCloseReturnValue = null
  state.requestCloseSource = 0
  if (state.previous !== 0) {
    const element = state.previous
    state.previous = 0
    const focused = focusedElement(ownerDocumentOf(id))
    if ((focused !== 0 && containsFocus(id, focused)) || wasModal) {
      focus(realmOfNode(element), element, {})
    }
  }
  const target = wrap(id)!
  hooks.setTimeout(R, () => fire(R, target, 'close'), 0)
}

export function requestCloseDialog(id: number, returnValue: string | null, source: number): void {
  if (!isOpen(id) || !connected(id) || !fullyActive(ownerDocumentOf(id))) {
    return
  }
  const state = dialogState(id)
  if (state.watcher === null) {
    return
  }
  state.enableForRequestClose = true
  state.requestCloseReturnValue = returnValue
  state.requestCloseSource = source
  try {
    requestCloseWatcher(state.watcher, false)
  } finally {
    state.enableForRequestClose = false
    state.requestCloseReturnValue = null
    state.requestCloseSource = 0
  }
}

function setup(id: number): void {
  const document = ownerDocumentOf(id)
  const list = openDialogs.get(document) ?? []
  if (list.includes(id)) {
    return
  }
  list.push(id)
  openDialogs.set(document, list)
  const state = dialogState(id)
  const R = realmOfNode(id)
  state.watcher = establishCloseWatcher(
    R,
    (canPreventClose) => fire(R, wrap(id)!, 'cancel', { cancelable: canPreventClose }),
    () => closeDialog(R, id, state.requestCloseReturnValue, state.requestCloseSource),
    () => state.enableForRequestClose || closedBy(id) !== 'none',
  )
}

function cleanup(id: number): void {
  for (const [document, list] of openDialogs) {
    const index = list.indexOf(id)
    if (index >= 0) {
      list.splice(index, 1)
      if (list.length === 0) {
        openDialogs.delete(document)
      }
    }
  }
  const state = dialogs.get(id)
  if (state?.watcher) {
    destroyCloseWatcher(state.watcher)
    state.watcher = null
  }
}

function dialogOpenChanged(id: number, oldValue: string | null, value: string | null): void {
  if (value === null && oldValue !== null) {
    cleanup(id)
  }
  if (!fullyActive(ownerDocumentOf(id)) || !connected(id)) {
    return
  }
  if (value !== null && oldValue === null) {
    setup(id)
  }
}

const detailsToggles = new Map<number, ToggleTracker | null>()

const isDetails = (id: number): boolean =>
  kindOf(id) === ELEMENT_NODE && namespaceOf(id) === NS_HTML && elementLocalName(id) === 'details'

function queueDetailsToggle(id: number, oldState: string, newState: string): void {
  const previous = detailsToggles.get(id)
  if (previous) {
    oldState = previous.oldState
    previous.cancelled = true
  }
  const tracker: ToggleTracker = { oldState, cancelled: false }
  detailsToggles.set(id, tracker)
  const R = realmOfNode(id)
  const target = wrap(id)!
  hooks.setTimeout(
    R,
    () => {
      if (tracker.cancelled) {
        return
      }
      fire(R, target, 'toggle', { oldState, newState, source: null }, IFACE.ToggleEvent)
      if (detailsToggles.get(id) === tracker) {
        detailsToggles.set(id, null)
      }
    },
    0,
  )
}

function detailsGroup(id: number): number[] {
  const name = getAttributeValue(id, 'name')
  if (name === null || name === '') {
    return []
  }
  const root = rootOf(id)
  const members = [...(isDetails(root) ? [root] : []), ...(binding.querySelectorAll(root, 'details[name]') ?? [])]
  return members.filter(
    (member) =>
      member !== id &&
      isDetails(member) &&
      !unprocessedDetails.has(member) &&
      getAttributeValue(member, 'name') === name,
  )
}

function closeOtherDetails(id: number): void {
  const open = detailsGroup(id).find(isOpen)
  if (open !== undefined) {
    removeAttributeValue(realmOfNode(open), open, 'open')
  }
}

function closeGivenDetails(id: number): void {
  if (isOpen(id) && detailsGroup(id).some(isOpen)) {
    removeAttributeValue(realmOfNode(id), id, 'open')
  }
}

function detailsInserted(id: number): void {
  if (!detailsToggles.has(id)) {
    detailsToggles.set(id, null)
    if (isOpen(id)) {
      queueDetailsToggle(id, 'closed', 'open')
    }
  }
  closeGivenDetails(id)
}

export function openElementAttributeChanged(
  id: number,
  localName: string,
  oldValue: string | null,
  value: string | null,
): void {
  if (localName === 'open' && value !== null) {
    enableMutationLog()
  }
  if (isDialog(id)) {
    if (localName === 'open') {
      dialogOpenChanged(id, oldValue, value)
    }
    return
  }
  if (localName === 'name') {
    closeGivenDetails(id)
  } else if (localName === 'open') {
    if (!detailsToggles.has(id)) {
      detailsToggles.set(id, null)
    }
    if ((oldValue === null) !== (value === null)) {
      queueDetailsToggle(id, oldValue === null ? 'closed' : 'open', oldValue === null ? 'open' : 'closed')
    }
    if (oldValue === null && value !== null) {
      closeOtherDetails(id)
    }
  }
}

onNodesFreed((ids) => {
  if (dialogs.size === 0 && detailsToggles.size === 0) {
    return
  }
  const freed = new Set(Array.from(ids))
  for (const id of freed) {
    dialogs.delete(id)
    detailsToggles.delete(id)
  }
  for (const state of dialogs.values()) {
    if (freed.has(state.previous)) {
      state.previous = 0
    }
    if (freed.has(state.requestCloseSource)) {
      state.requestCloseSource = 0
    }
  }
})

const WATCHED_MARKUP = /<(dialog|details)[\s/>]|\sautofocus/i

export function noteMarkup(html: string): void {
  if (WATCHED_MARKUP.test(html)) {
    enableMutationLog()
  }
}

export function noteInsertedNode(node: number): void {
  if (kindOf(node) === ELEMENT_NODE) {
    pendingInserted.push(node)
  }
}

export function noteRemovedNode(node: number): void {
  for (const id of listedDialogs()) {
    if (isShadowIncludingInclusiveAncestor(node, id) && !pendingRemoved.includes(id)) {
      pendingRemoved.push(id)
    }
  }
}

function removingSteps(id: number): void {
  if (isOpen(id)) {
    cleanup(id)
  }
  setModal(id, false)
}

function insertionSteps(id: number): void {
  if (fullyActive(ownerDocumentOf(id)) && isOpen(id) && connected(id)) {
    setup(id)
  }
}

function forEachShadowIncludingInclusiveDescendant(node: number, visit: (id: number) => boolean): void {
  if (!visit(node)) {
    return
  }
  forEachDescendant(node, (id) => {
    visit(id)
    const shadow = kindOf(id) === ELEMENT_NODE && hooks.anyShadowRoots() ? hooks.shadowRootOf(id) : 0
    if (shadow !== 0) {
      forEachShadowIncludingInclusiveDescendant(shadow, visit)
    }
  })
}

let unprocessedDetails = new Set<number>()

export function runInsertionSteps(): void {
  for (const id of pendingRemoved.splice(0)) {
    removingSteps(id)
  }
  if (modal.size !== 0 || openDialogs.size !== 0) {
    for (const id of listedDialogs()) {
      if (!connected(id)) {
        removingSteps(id)
      }
    }
  }
  if (pendingInserted.length === 0) {
    return
  }
  const visited = new Set<number>()
  const inserted: number[] = []
  for (const node of pendingInserted.splice(0)) {
    forEachShadowIncludingInclusiveDescendant(node, (id) => {
      if (visited.has(id)) {
        return false
      }
      visited.add(id)
      if (isDialog(id) || isDetails(id)) {
        inserted.push(id)
      }
      if (kindOf(id) === ELEMENT_NODE && getAttributeValue(id, 'autofocus') !== null && connected(id)) {
        autofocusInserted(id)
      }
      return true
    })
  }
  unprocessedDetails = new Set(inserted.filter(isDetails))
  for (const id of inserted) {
    if (isDialog(id)) {
      insertionSteps(id)
    } else {
      unprocessedDetails.delete(id)
      detailsInserted(id)
    }
  }
}

export function openElementsParsed(root: number, markup: string): void {
  if (WATCHED_MARKUP.test(markup)) {
    enableMutationLog()
    pendingInserted.push(root)
    runInsertionSteps()
  }
}

function nearestClickedDialog(target: number, x: number, y: number): number {
  if (isDialog(target) && isOpen(target) && isModal(target)) {
    const box = clientBox(target)
    if (box === null || x < box.x || x > box.x + box.width || y < box.y || y > box.y + box.height) {
      return 0
    }
  }
  for (let node = target; node !== 0; node = flatParent(node)) {
    if (isDialog(node) && isOpen(node)) {
      return node
    }
  }
  return 0
}

export function lightDismissDialogs(target: number, type: string, x: number, y: number): void {
  const document = ownerDocumentOf(target)
  const list = openDialogs.get(document)
  if (list === undefined || list.length === 0) {
    return
  }
  const ancestor = nearestClickedDialog(target, x, y)
  if (type === 'pointerdown') {
    pointerdownTargets.set(document, ancestor)
    return
  }
  const sameTarget = ancestor === (pointerdownTargets.get(document) ?? 0)
  pointerdownTargets.delete(document)
  if (!sameTarget) {
    return
  }
  const topmost = list[list.length - 1]
  if (ancestor === topmost || closedBy(topmost) !== 'any') {
    return
  }
  const watcher = dialogs.get(topmost)?.watcher
  if (watcher) {
    requestCloseWatcher(watcher, false)
  }
}

const toResult = (value: string | undefined): string | null => (value === undefined ? null : value)

export const HTMLDialogElement = {
  show: (R: Realm, self: Platform) => show(R, idOfSelf(self)),
  showModal: (R: Realm, self: Platform) => showModalDialog(R, idOfSelf(self), 0),
  close: (R: Realm, self: Platform, result?: string) => closeDialog(R, idOfSelf(self), toResult(result), 0),
  requestClose: (_: Realm, self: Platform, result?: string) => requestCloseDialog(idOfSelf(self), toResult(result), 0),
  get_returnValue: (_: Realm, self: Platform) => dialogState(idOfSelf(self)).returnValue,
  set_returnValue: (_: Realm, self: Platform, value: string) => void (dialogState(idOfSelf(self)).returnValue = value),
  get_closedBy: (_: Realm, self: Platform) => closedBy(idOfSelf(self)),
  set_closedBy: (R: Realm, self: Platform, value: string) => setAttributeValue(R, idOfSelf(self), 'closedby', value),
}
