import { IFACE } from '../generated/ids.ts'
import { CONNECTED, ELEMENT_NODE, KIND, NS_HTML, elementLocalName, namespaceOf, read } from '../native.ts'
import type { Realm } from '../realm.ts'
import { documentRealms, nodeId, ownerDocumentOf, realmOfNode, wrap } from '../wrap.ts'
import { hooks } from './hooks.ts'
import { bodyOf, documentState } from './document.ts'
import { getAttributeValue } from './element.ts'
import {
  commitUserInput,
  isDisabled,
  isRadioNavigationTarget,
  labeledControl,
  rendersAsDropDown,
  selectOf,
} from './forms.ts'
import { isListBoxBase, isPickerOpen, isSelectButton, listBoxTabStop, selectPickerOf } from './picker.ts'
import { fire } from './events.ts'
import { firstSummary, isBeingRendered, isEditingHost } from './html.ts'
import { documentElementOf } from './node.ts'
import { blockingDialog } from './dialog.ts'
import { isCapabilityElement } from './capability.ts'
import {
  flatParent,
  handleInterestChange,
  hasTransientActivation,
  inTopLayer,
  popoverTrigger,
  showingPopovers,
} from './popover.ts'
import { parseInteger } from './reflect.ts'
import { targetElement } from './states.ts'
import { childrenOf, following, isInclusiveAncestor, isShadowRootId, kindOf, parentOf, rootOf } from './tree.ts'
import { scheduleRendering } from './rendering.ts'
import { enableMutationLog } from './observers.ts'

export function isFocusable(id: number): boolean {
  if (kindOf(id) !== ELEMENT_NODE || (read(id, KIND) & CONNECTED) === 0 || isInert(id)) {
    return false
  }
  if (!isBeingRendered(id) || isDisabled(id)) {
    return false
  }
  if (getAttributeValue(id, 'tabindex') !== null && /^[\t\n\f\r ]*[-+]?\d/.test(getAttributeValue(id, 'tabindex')!)) {
    return true
  }
  if (namespaceOf(id) === NS_HTML) {
    switch (elementLocalName(id)) {
      case 'a':
      case 'area':
        return getAttributeValue(id, 'href') !== null
      case 'option': {
        const select = selectOf(id)
        return (
          selectPickerOf(select) !== 0 && !isDisabled(select) && (isPickerOpen(select) || !rendersAsDropDown(select))
        )
      }
      case 'select':
        return !isListBoxBase(id)
      case 'button':
      case 'textarea':
      case 'iframe':
      case 'frame':
      case 'embed':
      case 'object':
        return true
      case 'input':
        return (getAttributeValue(id, 'type') ?? '').toLowerCase() !== 'hidden'
      case 'summary': {
        const parent = parentOf(id)
        return parent !== 0 && namespaceOf(parent) === NS_HTML && elementLocalName(parent) === 'details'
      }
      case 'details':
        return firstSummary(id) === 0
      case 'audio':
      case 'video':
        return getAttributeValue(id, 'controls') !== null
      case 'dialog':
      case 'camera':
      case 'geolocation':
      case 'install':
      case 'microphone':
      case 'usermedia':
        return true
      default:
        break
    }
  }
  return isEditingHost(id) && (parentOf(id) === 0 || !isEditingHost(parentOf(id)))
}

export const focusedElement = (document: number): number => documentState(document).activeElement

function contentDocument(element: number): number {
  const window = hooks.contentWindow(element)
  return window === null ? 0 : nodeId(Reflect.get(window, 'document') as object)
}

export function topLevelFocusedElement(document: number): number {
  let focused = focusedElement(topDocument(document))
  for (let inner = focused === 0 ? 0 : contentDocument(focused); inner !== 0;) {
    const nested = focusedElement(inner)
    if (nested === 0) {
      break
    }
    focused = nested
    inner = contentDocument(nested)
  }
  return focused
}

const withFocus = new Set<number>()

export const focusedDocuments = (): Set<number> => withFocus

const frameOf = (document: number): Realm['frame'] => {
  const R = documentRealms[document]
  return R !== undefined && R.document === document ? R.frame : undefined
}

function blurFrameContents(element: number): void {
  const document = contentDocument(element)
  if (document !== 0 && documentState(document).activeElement !== 0) {
    setFocus(realmOfNode(document), document, 0)
  }
}

function focusContainers(document: number): void {
  for (let frame = frameOf(document); frame !== undefined; frame = frameOf(ownerDocumentOf(frame.element))) {
    const parent = ownerDocumentOf(frame.element)
    const state = documentState(parent)
    const previous = state.activeElement
    if (previous === frame.element) {
      return
    }
    state.activeElement = frame.element
    withFocus.add(parent)
    if (previous !== 0) {
      fire(frame.parent, wrap(previous)!, 'blur', { composed: true, relatedTarget: null }, IFACE.FocusEvent)
      handleInterestChange(frame.parent, previous, false, true)
      fire(
        frame.parent,
        wrap(previous)!,
        'focusout',
        { bubbles: true, composed: true, relatedTarget: null },
        IFACE.FocusEvent,
      )
    }
    handleInterestChange(frame.parent, frame.element, true, true)
  }
}

let focusChanges = 0

export const focusVersion = (): number => focusChanges

let activated = 0
let activatedRealm: Realm | undefined
let keyboardActivated = false

export function setActivated(id: number, keyboard: boolean): void {
  if (activated !== id || keyboardActivated !== keyboard) {
    activated = id
    activatedRealm = id === 0 ? undefined : realmOfNode(id)
    keyboardActivated = keyboard
    focusChanges++
  }
}

export const isKeyboardActivated = (id: number): boolean => keyboardActivated && activated === id

export function activeElements(): Set<number> {
  const active = new Set<number>()
  if (activated === 0 || (read(activated, KIND) & CONNECTED) === 0 || realmOfNode(activated) !== activatedRealm) {
    return active
  }
  if (keyboardActivated) {
    return active.add(activated)
  }
  for (let node = activated; node !== 0; node = flatParentOf(node)) {
    if (kindOf(node) !== ELEMENT_NODE || (read(node, KIND) & CONNECTED) === 0) {
      continue
    }
    active.add(node)
    if (namespaceOf(node) === NS_HTML && elementLocalName(node) === 'label') {
      const control = labeledControl(node)
      for (let ancestor = control; ancestor !== 0; ancestor = flatParentOf(ancestor)) {
        if (kindOf(ancestor) === ELEMENT_NODE) {
          active.add(ancestor)
        }
        if (inTopLayer(ancestor)) {
          break
        }
      }
    }
    if (inTopLayer(node)) {
      break
    }
  }
  return active
}

function flatParentOf(id: number): number {
  const slot = hooks.assignedSlot(id)
  if (slot !== 0) {
    return slot
  }
  const parent = parentOf(id)
  return parent !== 0 && isShadowRootId(parent) ? hooks.shadowHost(parent) : parent
}

function setFocus(R: Realm, document: number, target: number): void {
  focusChanges++
  const state = documentState(document)
  const old = state.activeElement
  if (target === 0) {
    withFocus.delete(document)
  } else {
    withFocus.add(document)
  }
  if (old === target) {
    return
  }
  if (old !== 0) {
    commitUserInput(R, old)
    if (activeElements().has(old)) {
      setActivated(0, false)
    }
    state.activeElement = 0
    if (namespaceOf(old) === NS_HTML && ['iframe', 'frame'].includes(elementLocalName(old))) {
      blurFrameContents(old)
    }
    fire(R, wrap(old)!, 'blur', { composed: true, relatedTarget: target === 0 ? null : wrap(target) }, IFACE.FocusEvent)
    handleInterestChange(R, old, false, true)
    fire(
      R,
      wrap(old)!,
      'focusout',
      { bubbles: true, composed: true, relatedTarget: target === 0 ? null : wrap(target) },
      IFACE.FocusEvent,
    )
    if (state.activeElement !== 0) {
      return
    }
  }
  if (target !== 0 && (read(target, KIND) & CONNECTED) === 0) {
    withFocus.delete(document)
    return
  }
  if (target !== 0) {
    enableMutationLog()
    state.activeElement = target
    focusContainers(document)
    fire(R, wrap(target)!, 'focus', { composed: true, relatedTarget: old === 0 ? null : wrap(old) }, IFACE.FocusEvent)
    handleInterestChange(R, target, true, true)
    if (state.activeElement !== target) {
      return
    }
    fire(
      R,
      wrap(target)!,
      'focusin',
      { bubbles: true, composed: true, relatedTarget: old === 0 ? null : wrap(old) },
      IFACE.FocusEvent,
    )
  }
}

const delegatesFocus = (id: number): boolean => {
  const shadow = hooks.shadowRootOf(id)
  return shadow !== 0 && hooks.delegatesFocus(shadow)
}

const isFocusableArea = (id: number): boolean => isFocusable(id) && !delegatesFocus(id)

const isDialog = (id: number): boolean => namespaceOf(id) === NS_HTML && elementLocalName(id) === 'dialog'

function focusableAreaFor(id: number): number {
  if (!delegatesFocus(id)) {
    return 0
  }
  const focused = focusedElement(ownerDocumentOf(id))
  return focused !== 0 && isShadowIncludingInclusiveAncestor(id, focused) ? focused : focusDelegate(id)
}

export function autofocusDelegate(target: number): number {
  for (let node = following(target, target); node !== 0; node = following(node, target)) {
    if (kindOf(node) !== ELEMENT_NODE || getAttributeValue(node, 'autofocus') === null) {
      continue
    }
    const area = isFocusableArea(node) ? node : focusableAreaFor(node)
    if (area !== 0) {
      return area
    }
  }
  return 0
}

export function focusDelegate(target: number): number {
  const shadow = kindOf(target) === ELEMENT_NODE ? hooks.shadowRootOf(target) : 0
  if (shadow !== 0 && !hooks.delegatesFocus(shadow)) {
    return 0
  }
  const where = shadow === 0 ? target : shadow
  const autofocus = autofocusDelegate(where)
  if (autofocus !== 0) {
    return autofocus
  }
  const dialog = isDialog(target)
  for (let node = following(where, where); node !== 0; node = following(node, where)) {
    if (kindOf(node) !== ELEMENT_NODE) {
      continue
    }
    const candidate = isFocusableArea(node) && (!dialog || tabIndexOf(node) >= 0)
    const area = candidate ? node : focusableAreaFor(node)
    if (area !== 0) {
      return area
    }
  }
  return 0
}

let pointerFocus = false

export function notePointerFocus(pending: boolean): void {
  pointerFocus = pending
}

export function noteKeyboardInput(document: number): void {
  const state = documentState(document)
  if (!state.focusVisible) {
    state.focusVisible = true
    focusChanges++
  }
}

export function focus(R: Realm, id: number, options: unknown): void {
  const target = delegatesFocus(id) ? focusableAreaFor(id) : isFocusable(id) ? id : 0
  if (target === 0 || (isCapabilityElement(target) && !hasTransientActivation(realmOfNode(target)))) {
    return
  }
  const document = ownerDocumentOf(id)
  const state = documentState(document)
  const requested = (options as { focusVisible?: boolean } | null | undefined)?.focusVisible
  state.focusVisible = requested ?? (!pointerFocus && state.focusVisible)
  setFocus(R, document, target)
  scheduleRendering(R)
}

export function blur(R: Realm, id: number): void {
  const document = ownerDocumentOf(id)
  const focused = focusedElement(document)
  if (focused === id || (focused !== 0 && delegatesFocus(id) && isShadowIncludingInclusiveAncestor(id, focused))) {
    setFocus(R, document, 0)
  }
}

export function focusRemoved(node: number, parent: number): void {
  const document = ownerDocumentOf(parent)
  const state = documentState(document)
  const focused = state.activeElement
  if (focused !== 0 && isShadowIncludingInclusiveAncestor(node, focused)) {
    focusFixup(document, focused)
    state.navigationStart = parent
  } else if (state.navigationStart && isShadowIncludingInclusiveAncestor(node, state.navigationStart)) {
    state.navigationStart = parent
  }
}

function isShadowIncludingInclusiveAncestor(ancestor: number, node: number): boolean {
  for (let id = node; id !== 0; id = isShadowRootId(id) ? hooks.shadowHost(id) : parentOf(id)) {
    if (id === ancestor) {
      return true
    }
  }
  return false
}

export function activeElement(root: number): object | null {
  const document = ownerDocumentOf(root)
  const focused = focusedElement(document)
  let candidate =
    focused !== 0 && (read(focused, KIND) & CONNECTED) !== 0 && ownerDocumentOf(focused) === document
      ? focused
      : document
  for (
    let top = rootOf(candidate);
    isShadowRootId(top) && !isShadowIncludingInclusiveAncestor(top, root);
    top = rootOf(candidate)
  ) {
    candidate = hooks.shadowHost(top)
  }
  if (rootOf(candidate) !== root) {
    return null
  }
  if (candidate !== document) {
    return wrap(candidate)
  }
  const body = bodyOf(document)
  if (body !== 0) {
    return wrap(body)
  }
  return wrap(documentElementOf(document))
}

const autofocusCandidates = new Map<number, number[]>()
const autofocusProcessed = new Set<number>()

function topDocument(document: number): number {
  let top = document
  for (let frame = frameOf(top); frame !== undefined; frame = frameOf(top)) {
    top = ownerDocumentOf(frame.element)
  }
  return top
}

export function autofocusInserted(id: number): void {
  const document = ownerDocumentOf(id)
  if (!documentState(document).browsingContext) {
    return
  }
  const top = topDocument(document)
  if (autofocusProcessed.has(top)) {
    return
  }
  const candidates = (autofocusCandidates.get(top) ?? []).filter((candidate) => candidate !== id)
  candidates.push(id)
  autofocusCandidates.set(top, candidates)
  scheduleRendering(realmOfNode(top))
}

export function autofocusDone(document: number): void {
  const top = topDocument(document)
  autofocusCandidates.delete(top)
  autofocusProcessed.add(top)
}

export const hasAutofocusCandidates = (document: number): boolean => autofocusCandidates.has(document)

const hasTargetElement = (document: number): boolean => targetElement(document, documentState(document).url) !== 0

export function flushAutofocusCandidates(top: number): void {
  const candidates = autofocusCandidates.get(top)
  if (candidates === undefined || autofocusProcessed.has(top)) {
    return
  }
  if (focusedElement(top) !== 0 || hasTargetElement(top)) {
    autofocusDone(top)
    return
  }
  while (candidates.length > 0) {
    const element = candidates.shift()!
    const document = ownerDocumentOf(element)
    if (!documentState(document).browsingContext || topDocument(document) !== top) {
      continue
    }
    let blocked = false
    for (let current = document; current !== 0;) {
      blocked ||= hasTargetElement(current)
      const frame = frameOf(current)
      current = frame === undefined ? 0 : ownerDocumentOf(frame.element)
    }
    if (blocked) {
      continue
    }
    const target = isFocusableArea(element) ? element : focusableAreaFor(element)
    if (target !== 0) {
      autofocusDone(top)
      focus(realmOfNode(target), target, {})
      return
    }
  }
  autofocusCandidates.delete(top)
}

export function forgetAutofocus(documents: number[]): void {
  for (const document of documents) {
    autofocusCandidates.delete(document)
    autofocusProcessed.delete(document)
  }
}

export function inertFixup(id: number): void {
  const document = ownerDocumentOf(id)
  const focused = focusedElement(document)
  if (focused !== 0 && isInert(focused)) {
    focusFixup(document, focused)
  }
}

export function focusFixup(document: number, removed: number): void {
  const state = documentState(document)
  if (state.activeElement !== 0 && isInclusiveAncestor(removed, state.activeElement)) {
    state.activeElement = 0
    withFocus.delete(document)
  }
}

const tabIndexOf = (id: number): number =>
  parseInteger(getAttributeValue(id, 'tabindex') ?? '') ?? (isDialog(id) && !isEditingHost(id) ? -1 : 0)

export function isInert(id: number): boolean {
  const blocker = blockingDialog(ownerDocumentOf(id))
  if (blocker !== 0) {
    let node = id
    while (node !== 0 && node !== blocker) {
      node = flatParent(node)
    }
    if (node === 0) {
      return true
    }
  }
  for (let node = id; node !== 0; node = isShadowRootId(node) ? hooks.shadowHost(node) : parentOf(node)) {
    if (
      kindOf(node) === ELEMENT_NODE &&
      (getAttributeValue(node, 'inert') !== null || (isSelectButton(node) && selectPickerOf(parentOf(node)) !== 0))
    ) {
      return true
    }
    if (node === blocker) {
      break
    }
  }
  return false
}

const isSlot = (id: number): boolean => namespaceOf(id) === NS_HTML && elementLocalName(id) === 'slot'

function flatTreeElements(document: number): number[] {
  const elements: number[] = []
  const visit = (node: number): void => {
    let children = [...childrenOf(node)]
    const shadow = kindOf(node) === ELEMENT_NODE ? hooks.shadowRootOf(node) : 0
    if (shadow !== 0) {
      children = [...childrenOf(shadow)]
    } else if (kindOf(node) === ELEMENT_NODE && isSlot(node) && isShadowRootId(rootOf(node))) {
      const assigned = [...childrenOf(hooks.shadowHost(rootOf(node)))].filter(
        (child) => hooks.assignedSlot(child) === node,
      )
      children = assigned.length > 0 ? assigned : children
    }
    for (const child of children) {
      if (kindOf(child) === ELEMENT_NODE) {
        elements.push(child)
        visit(child)
      }
    }
  }
  visit(document)
  return elements
}

function sequentialFocusOrder(document: number, elements: number[]): number[] {
  const triggers = new Set(showingPopovers().map(popoverTrigger))
  const isOwner = (id: number): boolean => hooks.shadowRootOf(id) !== 0 || triggers.has(id) || isSlot(id)
  const owners = new Map<number, number>()
  const inPopover = new Set<number>()
  const ownerOf = (id: number): number => {
    let owner = owners.get(id)
    if (owner !== undefined) {
      return owner
    }
    const parent = parentOf(id)
    if (parent === 0) {
      owner = 0
    } else if (kindOf(parent) === ELEMENT_NODE && hooks.shadowRootOf(parent) !== 0) {
      owner = hooks.assignedSlot(id)
    } else if (isShadowRootId(parent)) {
      owner = hooks.shadowHost(parent)
    } else if (parent === documentElementOf(document) || kindOf(parent) !== ELEMENT_NODE) {
      owner = document
    } else if (popoverTrigger(id) !== 0) {
      owner = popoverTrigger(id)
      inPopover.add(id)
    } else {
      owner = ownerOf(parent)
      if (inPopover.has(parent)) {
        inPopover.add(id)
      }
    }
    owners.set(id, owner)
    return owner
  }
  const scopes = new Map<number, number[]>()
  for (const id of elements) {
    const owner = ownerOf(id)
    if ((isOwner(id) || isFocusable(id)) && tabIndexOf(id) >= 0) {
      scopes.set(owner, [...(scopes.get(owner) ?? []), id])
    }
  }
  const order: number[] = []
  const flatten = (owner: number, seen: Set<number>): void => {
    seen.add(owner)
    const members = scopes.get(owner) ?? []
    const scope = [...members.filter((id) => inPopover.has(id)), ...members.filter((id) => !inPopover.has(id))]
    const positive = scope.filter((id) => tabIndexOf(id) > 0).sort((a, b) => tabIndexOf(a) - tabIndexOf(b))
    for (const item of [...positive, ...scope.filter((id) => tabIndexOf(id) === 0)]) {
      const select = elementLocalName(item) === 'option' ? selectOf(item) : 0
      const listBox = select !== 0 && isListBoxBase(select)
      if (isFocusable(item) && !delegatesFocus(item) && (!listBox || listBoxTabStop(select) === item)) {
        order.push(item)
      }
      if (isOwner(item) && !seen.has(item)) {
        flatten(item, seen)
      }
    }
  }
  flatten(document, new Set())
  return order
}

export function setNavigationStart(node: number): void {
  enableMutationLog()
  documentState(ownerDocumentOf(node)).navigationStart = node
}

export function navigateSequentially(R: Realm, document: number, backward: boolean): void {
  const elements = flatTreeElements(document)
  const focused = focusedElement(document)
  const marked = documentState(document).navigationStart ?? 0
  const start =
    marked !== 0 && (read(marked, KIND) & CONNECTED) !== 0 && (focused === 0 || isInclusiveAncestor(focused, marked))
      ? marked
      : focused
  const order = sequentialFocusOrder(document, elements).filter((id) => id === start || isRadioNavigationTarget(id))
  let index = order.indexOf(start)
  if (start === 0) {
    index = backward ? order.length : -1
  } else if (index === -1) {
    const position = elements.indexOf(start)
    let after = order.findIndex((id) => elements.indexOf(id) > position)
    if (after === -1) {
      after = order.length
    }
    index = backward ? after : after - 1
  }
  const next = order[index + (backward ? -1 : 1)]
  if (next !== undefined) {
    focus(R, next, {})
  } else if (focused !== 0) {
    blur(R, focused)
  }
}
