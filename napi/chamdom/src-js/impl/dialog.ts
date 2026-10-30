import { IFACE } from '../generated/ids.ts'
import { domException } from '../errors.ts'
import { CONNECTED, KIND, read } from '../native.ts'
import { NodeImpl } from '../objects.ts'
import type { Platform } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { ownerDocumentOf, wrap } from '../wrap.ts'
import { getAttributeValue, removeAttributeValue, setAttributeValue } from './element.ts'
import { fire } from './events.ts'
import { blur, focus, focusedElement, isFocusable } from './focus.ts'
import { hooks } from './hooks.ts'
import { idOfSelf } from './node.ts'
import { hidePopoversForTopLayer, isShowing } from './popover.ts'
import { stopAutofocus } from './rendering.ts'
import { forEachDescendant, isInclusiveAncestor } from './tree.ts'

interface DialogState {
  returnValue: string
  previous: number
}

const modal = new Map<number, number>()
let modalChanges = 0

export const isModal = (id: number): boolean => modal.has(id)
export const modalVersion = (): number => modalChanges

export function forgetModal(documents: number[]): void {
  for (const [id, document] of modal) {
    if (documents.includes(document)) {
      modal.delete(id)
    }
  }
}

function state(self: Platform): DialogState {
  const extra = NodeImpl.extra(self as NodeImpl)
  extra.dialog ??= { returnValue: '', previous: 0 }
  return extra.dialog as DialogState
}

const isOpen = (id: number): boolean => getAttributeValue(id, 'open') !== null

function setModal(id: number, value: boolean): void {
  if (modal.has(id) !== value) {
    modalChanges++
    if (value) {
      modal.set(id, ownerDocumentOf(id))
    } else {
      modal.delete(id)
    }
  }
}

function focusDelegate(id: number): number {
  let first = 0
  let autofocus = 0
  forEachDescendant(id, (descendant) => {
    if (!isFocusable(descendant)) {
      return
    }
    if (first === 0) {
      first = descendant
    }
    if (autofocus === 0 && getAttributeValue(descendant, 'autofocus') !== null) {
      autofocus = descendant
      return true
    }
  })
  return autofocus || first
}

const detailsToggleTasks = new Map<number, { oldState: string; cancelled: boolean }>()

export function detailsOpenChanged(R: Realm, id: number, oldValue: string | null, value: string | null): void {
  if ((oldValue === null) === (value === null)) {
    return
  }
  const pending = detailsToggleTasks.get(id)
  if (pending !== undefined) {
    pending.cancelled = true
  }
  const task = { oldState: pending?.oldState ?? (oldValue === null ? 'closed' : 'open'), cancelled: false }
  const newState = value === null ? 'closed' : 'open'
  detailsToggleTasks.set(id, task)
  hooks.setTimeout(
    R,
    () => {
      if (!task.cancelled) {
        detailsToggleTasks.delete(id)
        fire(R, wrap(id)!, 'toggle', { oldState: task.oldState, newState }, IFACE.ToggleEvent)
      }
    },
    0,
  )
}

function toggle(R: Realm, id: number, oldState: string, newState: string): void {
  hooks.setTimeout(R, () => fire(R, wrap(id)!, 'toggle', { oldState, newState }, IFACE.ToggleEvent), 0)
}

function open(R: Realm, self: Platform, asModal: boolean): void {
  const id = idOfSelf(self)
  if (isOpen(id)) {
    if (isModal(id) === asModal) {
      return
    }
    throw domException(R, 'InvalidStateError', 'The dialog is already open in a different mode.')
  }
  if (asModal && (read(id, KIND) & CONNECTED) === 0) {
    throw domException(R, 'InvalidStateError', 'The dialog is not connected.')
  }
  if (asModal && isShowing(id)) {
    throw domException(R, 'InvalidStateError', 'The dialog is already showing as a popover.')
  }
  if (
    !fire(R, wrap(id)!, 'beforetoggle', { cancelable: true, oldState: 'closed', newState: 'open' }, IFACE.ToggleEvent)
  ) {
    return
  }
  if (isOpen(id) || (asModal && ((read(id, KIND) & CONNECTED) === 0 || isShowing(id)))) {
    return
  }
  setAttributeValue(R, id, 'open', '')
  setModal(id, asModal)
  state(self).previous = focusedElement(ownerDocumentOf(id))
  hidePopoversForTopLayer(R, id)
  toggle(R, id, 'closed', 'open')
  dialogFocusingSteps(R, id)
}

export function dialogFocusingSteps(R: Realm, id: number): void {
  const control = getAttributeValue(id, 'autofocus') !== null ? id : focusDelegate(id)
  const focused = focusedElement(ownerDocumentOf(id))
  if (control !== 0) {
    focus(R, control, {})
  } else if (isModal(id) && focused !== 0 && !isInclusiveAncestor(id, focused)) {
    blur(R, focused)
  }
  stopAutofocus(id)
}

export function closeDialog(R: Realm, self: Platform, result: string | undefined): void {
  const id = idOfSelf(self)
  if (!isOpen(id)) {
    return
  }
  fire(R, wrap(id)!, 'beforetoggle', { oldState: 'open', newState: 'closed' }, IFACE.ToggleEvent)
  if (!isOpen(id)) {
    return
  }
  removeAttributeValue(R, id, 'open')
  setModal(id, false)
  if (result !== undefined) {
    state(self).returnValue = result
  }
  const previous = state(self).previous
  state(self).previous = 0
  if (previous !== 0 && (read(previous, KIND) & CONNECTED) !== 0) {
    focus(R, previous, {})
  }
  toggle(R, id, 'open', 'closed')
  hooks.setTimeout(R, () => fire(R, wrap(id)!, 'close'), 0)
}

export const showModalDialog = (R: Realm, self: Platform): void => open(R, self, true)

export function requestCloseDialog(R: Realm, self: Platform, result: string | undefined): void {
  const id = idOfSelf(self)
  if (!isOpen(id)) {
    return
  }
  if (fire(R, wrap(id)!, 'cancel', { cancelable: true })) {
    closeDialog(R, self, result)
  }
}

const CLOSED_BY = ['any', 'closerequest', 'none']

export const HTMLDialogElement = {
  show: (R: Realm, self: Platform) => open(R, self, false),
  showModal: showModalDialog,
  close: (R: Realm, self: Platform, result?: string) => closeDialog(R, self, result),
  requestClose: requestCloseDialog,
  get_returnValue: (_: Realm, self: Platform) => state(self).returnValue,
  set_returnValue: (_: Realm, self: Platform, value: string) => void (state(self).returnValue = value),
  get_closedBy(_: Realm, self: Platform): string {
    const id = idOfSelf(self)
    const value = (getAttributeValue(id, 'closedby') ?? '').toLowerCase()
    if (CLOSED_BY.includes(value)) {
      return value
    }
    return isModal(id) ? 'closerequest' : 'none'
  },
  set_closedBy: (R: Realm, self: Platform, value: string) => setAttributeValue(R, idOfSelf(self), 'closedby', value),
}
