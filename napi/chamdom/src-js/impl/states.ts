import { ELEMENT_NODE, binding, elementLocalName, treeVersion } from '../native.ts'
import { ownerDocumentOf } from '../wrap.ts'
import { documentState } from './document.ts'
import { getAttributeValue } from './element.ts'
import { isModal, modalVersion } from './dialog.ts'
import { focusVersion, focusedElement } from './focus.ts'
import { formStatesVersion, stateBits } from './forms.ts'
import { contentEditable } from './html.ts'
import { formAssociatedCustomElements } from './custom-elements.ts'
import { hooks } from './hooks.ts'
import { isPopoverOpen, showingPopovers } from './popover.ts'
import { forEachDescendant, isShadowRootId, kindOf, parentOf, rootOf } from './tree.ts'

const ACTIVE = 1
const HOVER = 4
const FOCUS = 2
const FOCUS_RING = 1073741824
const FOCUS_WITHIN = 2147483648
const READ_ONLY = 8388608
const URL_TARGET = 256
const MODAL = 2 ** 40
const POPOVER_OPEN = 2 ** 47
const READ_WRITE = 16777216
const SELECTOR = 'input,select,textarea,button,form,fieldset,option,optgroup,dialog,progress'

const STATE_ATTRIBUTES = new Set([
  'checked',
  'contenteditable',
  'dir',
  'disabled',
  'form',
  'hidden',
  'id',
  'inert',
  'list',
  'max',
  'maxlength',
  'min',
  'minlength',
  'multiple',
  'name',
  'novalidate',
  'open',
  'pattern',
  'placeholder',
  'popover',
  'readonly',
  'required',
  'selected',
  'size',
  'step',
  'type',
  'value',
])

let stateChanges = 0

export function noteAttribute(localName: string): void {
  if (STATE_ATTRIBUTES.has(localName)) {
    stateChanges++
  }
}

export function noteStateChange(): void {
  stateChanges++
}

interface Synced {
  tree: number
  changes: number
  forms: number
  focus: number
  modal: number
  targets: Set<number>
}

const synced = new Map<number, Synced>()

const current = (previous: Synced | undefined): boolean =>
  previous !== undefined &&
  previous.tree === treeVersion() &&
  previous.changes === stateChanges &&
  previous.forms === formStatesVersion() &&
  previous.focus === focusVersion() &&
  previous.modal === modalVersion()

function targetElement(document: number, url: string): number {
  const hash = url.indexOf('#')
  if (hash < 0 || hash === url.length - 1) {
    return 0
  }
  let fragment = url.slice(hash + 1)
  try {
    fragment = decodeURIComponent(fragment)
  } catch {}
  return binding.elementById(document, fragment) ?? 0
}

function stateTargets(root: number, designMode: boolean): Set<number> {
  if (designMode) {
    return new Set(binding.querySelectorAll(root, '*') ?? [])
  }
  const targets = new Set<number>()
  const addDescendants = (host: number): void =>
    forEachDescendant(host, (id) => {
      if (kindOf(id) === ELEMENT_NODE) {
        targets.add(id)
      }
    })
  if (kindOf(root) === ELEMENT_NODE && getAttributeValue(root, 'contenteditable') !== null) {
    addDescendants(root)
  } else {
    for (const host of binding.querySelectorAll(root, '[contenteditable]') ?? []) {
      if (!targets.has(host)) {
        targets.add(host)
        addDescendants(host)
      }
    }
  }
  if (kindOf(root) === ELEMENT_NODE) {
    targets.add(root)
  }
  for (const id of binding.querySelectorAll(root, SELECTOR) ?? []) {
    targets.add(id)
  }
  for (const id of formAssociatedCustomElements()) {
    if (rootOf(id) === root) {
      targets.add(id)
    }
  }
  return targets
}

function editability(): (id: number) => boolean {
  const known = new Map<number, boolean>()
  return (id) => {
    const path: number[] = []
    let editable: boolean | undefined
    for (let current = id; current !== 0 && kindOf(current) === ELEMENT_NODE; current = parentOf(current)) {
      editable = known.get(current)
      if (editable !== undefined) {
        break
      }
      path.push(current)
      editable = contentEditable(current)
      if (editable !== undefined) {
        break
      }
    }
    editable ??= hooks.designMode(ownerDocumentOf(id))
    for (const node of path) {
      known.set(node, editable)
    }
    return editable
  }
}

function flatParent(id: number): number {
  const parent = parentOf(id)
  return parent !== 0 && isShadowRootId(parent) ? hooks.shadowHost(parent) : parent
}

let focusTargets = new Set<number>()
let popoverTargets = new Set<number>()
let pointerTargets = new Set<number>()

const pointed = new Map<number, { active: number; hover: number }>()

export function setPointerState(document: number, kind: 'active' | 'hover', element: number): void {
  let state = pointed.get(document)
  if (state === undefined) {
    state = { active: 0, hover: 0 }
    pointed.set(document, state)
  }
  if (state[kind] !== element) {
    state[kind] = element
    stateChanges++
  }
}

function userActionChain(element: number): Set<number> {
  const chain = new Set<number>()
  for (let node = element; node !== 0; node = flatParent(node)) {
    chain.add(node)
    if (kindOf(node) === ELEMENT_NODE && (isModal(node) || isPopoverOpen(node))) {
      break
    }
  }
  return chain
}

export function syncStates(context: number): void {
  const root = rootOf(context)
  const previous = synced.get(root)
  if (current(previous)) {
    return
  }
  const document = ownerDocumentOf(root)
  const designMode = hooks.designMode(document)
  const url = documentState(document).url
  const active = focusedElement(ownerDocumentOf(root))
  const focusHosts = new Set<number>()
  for (let top = active === 0 ? 0 : rootOf(active); top !== 0 && isShadowRootId(top);) {
    const host = hooks.shadowHost(top)
    focusHosts.add(host)
    top = rootOf(host)
  }
  const chain = new Set<number>()
  for (let node = active; node !== 0; node = flatParent(node)) {
    chain.add(node)
  }
  const pointer = pointed.get(document)
  const pressed = userActionChain(pointer?.active ?? 0)
  const hovered = userActionChain(pointer?.hover ?? 0)
  const targets = stateTargets(root, designMode)
  const isEditingHost = editability()
  for (const id of [...focusTargets, ...chain, ...focusHosts, ...pointerTargets, ...pressed, ...hovered]) {
    targets.add(id)
  }
  focusTargets = new Set([...chain, ...focusHosts])
  pointerTargets = new Set([...pressed, ...hovered])
  for (const id of popoverTargets) {
    targets.add(id)
  }
  popoverTargets = new Set(showingPopovers())
  for (const id of popoverTargets) {
    targets.add(id)
  }
  const target = targetElement(document, url)
  if (target !== 0) {
    targets.add(target)
  }
  const updated = new Set(targets)
  for (const id of previous?.targets ?? []) {
    targets.add(id)
  }
  for (const id of targets) {
    if (kindOf(id) !== ELEMENT_NODE) {
      continue
    }
    let bits = stateBits(id)
    const readWrite = Math.floor(bits / READ_WRITE) % 2 === 1
    const control = elementLocalName(id) === 'input' || elementLocalName(id) === 'textarea'
    if (!readWrite && !control && isEditingHost(id)) {
      bits += READ_WRITE - READ_ONLY
    }
    if (chain.has(id)) {
      bits += FOCUS_WITHIN
    }
    if (pressed.has(id)) {
      bits += ACTIVE
    }
    if (hovered.has(id)) {
      bits += HOVER
    }
    if (id === target) {
      bits += URL_TARGET
    }
    if (isModal(id)) {
      bits += MODAL
    }
    if (isPopoverOpen(id)) {
      bits += POPOVER_OPEN
    }
    if (id === active || focusHosts.has(id)) {
      bits += FOCUS
    }
    if (
      id === active &&
      (documentState(document).focusVisible || readWrite || isEditingHost(id) || elementLocalName(id) === 'select')
    ) {
      bits += FOCUS_RING
    }
    binding.setElementState(id, bits)
  }
  if (synced.size > 1024) {
    synced.clear()
  }
  synced.set(root, {
    tree: treeVersion(),
    changes: stateChanges,
    forms: formStatesVersion(),
    focus: focusVersion(),
    modal: modalVersion(),
    targets: updated,
  })
}
