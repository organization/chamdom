import { ELEMENT_NODE, binding, elementLocalName, treeVersion } from '../native.ts'
import { ownerDocumentOf } from '../wrap.ts'
import { documentState } from './document.ts'
import { isModal, modalVersion } from './dialog.ts'
import { focusVersion, focusedElement } from './focus.ts'
import { formStatesVersion, stateBits } from './forms.ts'
import { isEditingHost } from './html.ts'
import { hooks } from './hooks.ts'
import { isShadowRootId, kindOf, parentOf, rootOf } from './tree.ts'

const FOCUS = 2
const FOCUS_RING = 1073741824
const FOCUS_WITHIN = 2147483648
const READ_ONLY = 8388608
const URL_TARGET = 256
const MODAL = 2 ** 40
const READ_WRITE = 16777216
const SELECTOR =
  'input,select,textarea,button,form,fieldset,option,optgroup,dialog,[contenteditable],[contenteditable] *'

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

function flatParent(id: number): number {
  const parent = parentOf(id)
  return parent !== 0 && isShadowRootId(parent) ? hooks.shadowHost(parent) : parent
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
  const chain = new Set<number>()
  for (let node = active; node !== 0; node = flatParent(node)) {
    chain.add(node)
  }
  const targets = new Set<number>(binding.querySelectorAll(root, designMode ? '*' : SELECTOR) ?? [])
  for (const id of chain) {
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
    if (id === target) {
      bits += URL_TARGET
    }
    if (isModal(id)) {
      bits += MODAL
    }
    if (id === active) {
      bits += FOCUS
      if (readWrite || isEditingHost(id) || elementLocalName(id) === 'select') {
        bits += FOCUS_RING
      }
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
