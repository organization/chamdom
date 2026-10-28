import { IFACE } from '../generated/ids.ts'
import { CONNECTED, ELEMENT_NODE, KIND, NS_HTML, elementLocalName, namespaceOf, read } from '../native.ts'
import type { Realm } from '../realm.ts'
import { documentRealms, nodeId, ownerDocumentOf, realmOfNode, wrap } from '../wrap.ts'
import { hooks } from './hooks.ts'
import { bodyOf, documentState } from './document.ts'
import { getAttributeValue } from './element.ts'
import { fire } from './events.ts'
import { isBeingRendered, isEditingHost } from './html.ts'
import { documentElementOf } from './node.ts'
import {
  firstElementChildOf,
  isInclusiveAncestor,
  isShadowRootId,
  kindOf,
  nextElementSiblingOf,
  parentOf,
  rootOf,
} from './tree.ts'
import { scheduleRendering } from './rendering.ts'

const isDisabled = (id: number): boolean => {
  if (namespaceOf(id) !== NS_HTML) {
    return false
  }
  const name = elementLocalName(id)
  if (!['button', 'input', 'select', 'textarea', 'optgroup', 'option', 'fieldset'].includes(name)) {
    return false
  }
  if (getAttributeValue(id, 'disabled') !== null) {
    return true
  }
  for (let ancestor = parentOf(id); ancestor !== 0; ancestor = parentOf(ancestor)) {
    if (
      kindOf(ancestor) === ELEMENT_NODE &&
      namespaceOf(ancestor) === NS_HTML &&
      elementLocalName(ancestor) === 'fieldset' &&
      getAttributeValue(ancestor, 'disabled') !== null
    ) {
      let legend = 0
      for (let child = firstElementChildOf(ancestor); child !== 0; child = nextElementSiblingOf(child)) {
        if (namespaceOf(child) === NS_HTML && elementLocalName(child) === 'legend') {
          legend = child
          break
        }
      }
      if (legend === 0 || !isInclusiveAncestor(legend, id)) {
        return true
      }
    }
  }
  return false
}

export function isFocusable(id: number): boolean {
  if (kindOf(id) !== ELEMENT_NODE || (read(id, KIND) & CONNECTED) === 0) {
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
      case 'button':
      case 'select':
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
      case 'audio':
      case 'video':
        return getAttributeValue(id, 'controls') !== null
      default:
        break
    }
  }
  return isEditingHost(id) && (parentOf(id) === 0 || !isEditingHost(parentOf(id)))
}

export const focusedElement = (document: number): number => documentState(document).activeElement

const withFocus = new Set<number>()

export const focusedDocuments = (): Set<number> => withFocus

const frameOf = (document: number): Realm['frame'] => {
  const R = documentRealms[document]
  return R !== undefined && R.document === document ? R.frame : undefined
}

function blurFrameContents(element: number): void {
  const window = hooks.contentWindow(element)
  const document = window === null ? 0 : nodeId(Reflect.get(window, 'document') as object)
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
      fire(
        frame.parent,
        wrap(previous)!,
        'focusout',
        { bubbles: true, composed: true, relatedTarget: null },
        IFACE.FocusEvent,
      )
    }
  }
}

let focusChanges = 0

export const focusVersion = (): number => focusChanges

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
    state.activeElement = 0
    if (namespaceOf(old) === NS_HTML && ['iframe', 'frame'].includes(elementLocalName(old))) {
      blurFrameContents(old)
    }
    fire(R, wrap(old)!, 'blur', { composed: true, relatedTarget: target === 0 ? null : wrap(target) }, IFACE.FocusEvent)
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
  if (target !== 0) {
    state.activeElement = target
    focusContainers(document)
    fire(R, wrap(target)!, 'focus', { composed: true, relatedTarget: old === 0 ? null : wrap(old) }, IFACE.FocusEvent)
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

export function focus(R: Realm, id: number, _options: unknown): void {
  if (!isFocusable(id)) {
    return
  }
  setFocus(R, ownerDocumentOf(id), id)
  scheduleRendering(R)
}

export function blur(R: Realm, id: number): void {
  const document = ownerDocumentOf(id)
  if (focusedElement(document) === id) {
    setFocus(R, document, 0)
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

export function focusFixup(document: number, removed: number): void {
  const state = documentState(document)
  if (state.activeElement !== 0 && isInclusiveAncestor(removed, state.activeElement)) {
    state.activeElement = 0
    withFocus.delete(document)
  }
}
