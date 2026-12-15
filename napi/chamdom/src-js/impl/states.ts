import { ELEMENT_NODE, binding, elementLocalName, isHTMLElement, treeVersion } from '../native.ts'
import { ownerDocumentOf } from '../wrap.ts'
import { documentState } from './document.ts'
import { getAttributeValue } from './element.ts'
import { isModal, modalVersion } from './dialog.ts'
import { activeElements, focusVersion, focusedElement } from './focus.ts'
import { formStatesVersion, labeledControl } from './forms.ts'
import { stateBits } from './validation.ts'
import { contentEditable } from './html.ts'
import { isMediaElement, mediaFlags } from './embedded.ts'
import { formAssociatedCustomElements } from './custom-elements.ts'
import { hooks } from './hooks.ts'
import { enableMutationLog } from './observers.ts'
import { onNodesFreed } from './release.ts'
import { fullscreenElements, isFullscreen } from './fullscreen.ts'
import { flatParent as flatTreeParent, isPopoverOpen, showingPopovers } from './popover.ts'
import { inTopLayer } from './top-layer.ts'
import { interestParticipants, isInterestSource, isInterestTarget } from './interest.ts'
import { firstChildOf, forEachDescendant, isShadowRootId, kindOf, parentOf, parentOrHost, rootOf } from './tree.ts'
import { isPickerOpen, selectPickerOf, syncSelectPickers } from './picker.ts'

const ACTIVE = 1
const HOVER = 4
const FOCUS = 2
const FOCUS_RING = 1073741824
const FOCUS_WITHIN = 2147483648
const READ_ONLY = 8388608
const URL_TARGET = 256
const MODAL = 2 ** 40
const POPOVER_OPEN = 2 ** 47
const OPEN = 2 ** 49
const FULLSCREEN = 2 ** 9
const PAUSED = 2n ** 52n
const SEEKING = 2n ** 53n
const BUFFERING = 2n ** 54n
const STALLED = 2n ** 55n
const MUTED = 2n ** 56n
const INTEREST_SOURCE = 2n ** 62n
const INTEREST_TARGET = 2n ** 63n
const READ_WRITE = 16777216
const SELECTOR = 'input,select,textarea,button,form,fieldset,option,optgroup,dialog,progress,audio,video'
const STATEFUL = `${SELECTOR},[contenteditable],link,style`
const CONTENT_STATES = new Set(['datalist', 'fieldset', 'optgroup', 'option', 'select', 'style', 'textarea'])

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
  'muted',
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
  'switch',
  'type',
  'value',
])

let stateChanges = 0
let treeChanges = 0
let checkingTree = false

function mediaBits(id: number): bigint {
  const { paused, seeking, buffering, stalled, muted } = mediaFlags(id)
  return (
    (paused ? PAUSED : 0n) +
    (seeking ? SEEKING : 0n) +
    (buffering ? BUFFERING : 0n) +
    (stalled ? STALLED : 0n) +
    (muted ? MUTED : 0n)
  )
}

export function noteAttribute(localName: string): void {
  if (STATE_ATTRIBUTES.has(localName)) {
    stateChanges++
  }
}

export function noteStateChange(): void {
  stateChanges++
}

function changesStates(node: number, parent: number): boolean {
  if (
    kindOf(node) === ELEMENT_NODE &&
    (binding.matches(node, STATEFUL) === 1 || (firstChildOf(node) !== 0 && binding.querySelector(node, STATEFUL) > 0))
  ) {
    return true
  }
  if (parent === 0) {
    return false
  }
  for (let ancestor = parent; ancestor !== 0; ancestor = parentOf(ancestor)) {
    if (
      kindOf(ancestor) === ELEMENT_NODE &&
      ((isHTMLElement(ancestor) && CONTENT_STATES.has(elementLocalName(ancestor))) ||
        getAttributeValue(ancestor, 'contenteditable') !== null)
    ) {
      return true
    }
  }
  return hooks.designMode(ownerDocumentOf(parent))
}

export function noteTreeChange(node: number, parent: number): void {
  if (checkingTree && changesStates(node, parent)) {
    treeChanges++
    checkingTree = false
  }
}

interface Synced {
  tree: number
  treeChanges: number
  changes: number
  forms: number
  focus: number
  modal: number
  target: number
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

export function targetElement(document: number, url: string): number {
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

let focusTargets = new Set<number>()
let popoverTargets = new Set<number>()
let interestTargets = new Set<number>()
let pointedTargets = new Set<number>()
let fullscreenTargets = new Set<number>()
const pointed = { hover: new Map<number, number>(), active: new Map<number, number>() }

onNodesFreed((ids) => {
  if (synced.size === 0 && pointed.hover.size === 0 && pointed.active.size === 0) {
    return
  }
  const freed = new Set(Array.from(ids))
  for (const id of freed) {
    synced.delete(id)
  }
  for (const targets of [
    ...Array.from(synced.values(), (entry) => entry.targets),
    focusTargets,
    popoverTargets,
    interestTargets,
    pointedTargets,
    fullscreenTargets,
  ]) {
    for (const id of freed) {
      targets.delete(id)
    }
  }
  for (const entry of synced.values()) {
    if (freed.has(entry.target)) {
      entry.target = 0
    }
  }
  for (const map of [pointed.hover, pointed.active]) {
    for (const [document, node] of map) {
      if (freed.has(document) || freed.has(node)) {
        map.delete(document)
      }
    }
  }
})

export function setPointedElement(kind: 'hover' | 'active', document: number, node: number): void {
  const map = pointed[kind]
  if ((map.get(document) ?? 0) === node) {
    return
  }
  if (node === 0) {
    map.delete(document)
  } else {
    map.set(document, node)
  }
  stateChanges++
}

function pointedChain(node: number): Set<number> {
  const chain = new Set<number>()
  for (let current = node; current !== 0; current = flatTreeParent(current)) {
    if (kindOf(current) === ELEMENT_NODE) {
      chain.add(current)
      if (elementLocalName(current) === 'label') {
        const control = labeledControl(current)
        if (control !== 0) {
          chain.add(control)
        }
      }
    }
    if (inTopLayer(current)) {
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
  enableMutationLog()
  const rescan =
    previous === undefined ||
    previous.treeChanges !== treeChanges ||
    previous.changes !== stateChanges ||
    previous.forms !== formStatesVersion() ||
    previous.focus !== focusVersion() ||
    previous.modal !== modalVersion()
  if (rescan) {
    syncSelectPickers(root)
  }
  const document = ownerDocumentOf(root)
  const designMode = hooks.designMode(document)
  const url = documentState(document).url
  const focused = focusedElement(ownerDocumentOf(root))
  const focusHosts = new Set<number>()
  for (let top = focused === 0 ? 0 : rootOf(focused); top !== 0 && isShadowRootId(top);) {
    const host = hooks.shadowHost(top)
    focusHosts.add(host)
    top = rootOf(host)
  }
  const chain = new Set<number>()
  for (let node = focused; node !== 0; node = parentOrHost(node)) {
    chain.add(node)
    if (inTopLayer(node)) {
      break
    }
  }
  const targets = rescan ? stateTargets(root, designMode) : new Set<number>()
  const isEditingHost = editability()
  const active = activeElements()
  for (const id of [...focusTargets, ...chain, ...focusHosts, ...active]) {
    targets.add(id)
  }
  focusTargets = new Set([...chain, ...focusHosts, ...active])
  for (const id of popoverTargets) {
    targets.add(id)
  }
  popoverTargets = new Set(showingPopovers())
  for (const id of popoverTargets) {
    targets.add(id)
  }
  for (const id of interestTargets) {
    targets.add(id)
  }
  interestTargets = new Set(interestParticipants())
  for (const id of interestTargets) {
    targets.add(id)
  }
  for (const id of fullscreenTargets) {
    targets.add(id)
  }
  const hoverChain = pointedChain(pointed.hover.get(document) ?? 0)
  const activeChain = pointedChain(pointed.active.get(document) ?? 0)
  for (const id of pointedTargets) {
    targets.add(id)
  }
  pointedTargets = new Set([...hoverChain, ...activeChain])
  for (const id of pointedTargets) {
    targets.add(id)
  }
  fullscreenTargets = new Set(fullscreenElements())
  for (const id of fullscreenTargets) {
    targets.add(id)
  }
  const target = targetElement(document, url)
  if (target !== 0) {
    targets.add(target)
  }
  const updated = rescan ? new Set(targets) : previous.targets
  if (rescan) {
    for (const id of previous?.targets ?? []) {
      targets.add(id)
    }
  } else if (previous.target !== 0) {
    targets.add(previous.target)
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
    if (isModal(id) || isFullscreen(id)) {
      bits += MODAL
    }
    if (isPopoverOpen(id)) {
      bits += POPOVER_OPEN
    }
    if (isPickerOpen(id)) {
      bits += OPEN
    }
    if (isFullscreen(id)) {
      bits += FULLSCREEN
    }
    if (hoverChain.has(id)) {
      bits += HOVER
    }
    if (active.has(id) || activeChain.has(id)) {
      bits += ACTIVE
    }
    if (id === focused || focusHosts.has(id)) {
      bits += FOCUS
    }
    if (
      id === focused &&
      (documentState(document).focusVisible ||
        readWrite ||
        isEditingHost(id) ||
        (elementLocalName(id) === 'select' && selectPickerOf(id) === 0))
    ) {
      bits += FOCUS_RING
    }
    binding.setElementState(
      id,
      BigInt(bits) +
        (isMediaElement(id) ? mediaBits(id) : 0n) +
        (isInterestSource(id) ? INTEREST_SOURCE : 0n) +
        (isInterestTarget(id) ? INTEREST_TARGET : 0n),
    )
  }
  if (synced.size > 1024) {
    synced.clear()
  }
  checkingTree = true
  synced.set(root, {
    tree: treeVersion(),
    treeChanges,
    target,
    changes: stateChanges,
    forms: formStatesVersion(),
    focus: focusVersion(),
    modal: modalVersion(),
    targets: updated,
  })
}
