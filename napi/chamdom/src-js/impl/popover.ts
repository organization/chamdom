import { IFACE } from '../generated/ids.ts'
import { domException } from '../errors.ts'
import { CONNECTED, ELEMENT_NODE, KIND, NS_HTML, binding, elementLocalName, namespaceOf, read } from '../native.ts'
import { Platform } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { nodeId, ownerDocumentOf, realmOfNode, wrap } from '../wrap.ts'
import { documentState } from './document.ts'
import { closeDialog, dialogFocusingSteps, isModal, requestCloseDialog, showModalDialog } from './dialog.ts'
import { getAttributeValue, removeAttributeValue, setAttributeValue } from './element.ts'
import { dispatch, eventState, fire } from './events.ts'
import {
  focus,
  focusedElement,
  isFocusable,
  isKeyboardActivated,
  navigateSequentially,
  notePointerInput,
  setActivated,
  setNavigationStart,
} from './focus.ts'
import { embeddedImplementations } from './embedded.ts'
import {
  checkRadio,
  formOwner,
  inputType,
  isDisabled,
  isSteppable,
  isSubmitButton,
  nextRadio,
  noteUserInput,
  stepControl,
  stepSelect,
} from './forms.ts'
import { scrollByPage } from './geometry.ts'
import { hooks } from './hooks.ts'
import { asciiLowercase, idOfSelf } from './node.ts'
import { resolveReferenceTarget } from './shadow.ts'
import { notifyActivation } from './window.ts'
import { noteStateChange } from './states.ts'
import { forEachDescendant, isShadowRootId, kindOf, parentOf, rootOf } from './tree.ts'

type PopoverType = 'auto' | 'hint' | 'manual'
type Validity = boolean | 'NotSupportedError' | 'InvalidStateError'

interface Toggle {
  oldState: string
  cancelled: boolean
}

interface CloseWatcher {
  manager: Manager
  close: () => void
}

interface Manager {
  groups: CloseWatcher[][]
  allowed: number
  nextAllowsGroup: boolean
}

interface PopoverState {
  document: number
  showing: boolean
  hiding: boolean
  mode: 'auto' | 'hint' | null
  type: PopoverType | null
  trigger: number
  previous: number
  toggle: Toggle | null
  watcher: CloseWatcher | null
}

interface DocumentPopovers {
  topLayer: number[]
  showing: boolean
  hiding: number
  hintParent: number
  pointerdown: number
}

const popovers = new Map<number, PopoverState>()
const documents = new Map<number, DocumentPopovers>()
const managers = new WeakMap<Realm, Manager>()
const explicitElements: Record<string, Map<number, number>> = { popovertarget: new Map(), commandfor: new Map() }
const changingTypes = new Map<number, PopoverType | null>()

function popoverState(id: number): PopoverState {
  let state = popovers.get(id)
  if (state === undefined) {
    state = {
      document: 0,
      showing: false,
      hiding: false,
      mode: null,
      type: null,
      trigger: 0,
      previous: 0,
      toggle: null,
      watcher: null,
    }
    popovers.set(id, state)
  }
  return state
}

function documentPopovers(document: number): DocumentPopovers {
  let state = documents.get(document)
  if (state === undefined) {
    state = { topLayer: [], showing: false, hiding: 0, hintParent: 0, pointerdown: 0 }
    documents.set(document, state)
  }
  return state
}

export function forgetPopovers(ids: Iterable<number>): void {
  for (const id of ids) {
    popovers.delete(id)
    documents.delete(id)
    explicitElements.popovertarget.delete(id)
    explicitElements.commandfor.delete(id)
  }
}

const isHTMLElement = (id: number): boolean => kindOf(id) === ELEMENT_NODE && namespaceOf(id) === NS_HTML

export function popoverType(id: number): PopoverType | null {
  return changingTypes.has(id) ? changingTypes.get(id)! : attributeType(id)
}

function attributeType(id: number): PopoverType | null {
  if (!isHTMLElement(id)) {
    return null
  }
  const value = getAttributeValue(id, 'popover')
  if (value === null) {
    return null
  }
  const lowered = asciiLowercase(value)
  return lowered === '' || lowered === 'auto' ? 'auto' : lowered === 'hint' ? 'hint' : 'manual'
}

export const isShowing = (id: number): boolean => popovers.get(id)?.showing === true

export const isPopoverOpen = (id: number): boolean => isShowing(id) && popoverType(id) !== null

export const popoverTrigger = (id: number): number => (isShowing(id) ? popovers.get(id)!.trigger : 0)

export function showingPopovers(): number[] {
  const ids: number[] = []
  for (const state of documents.values()) {
    ids.push(...state.topLayer)
  }
  return ids
}

const connected = (id: number): boolean => (read(id, KIND) & CONNECTED) !== 0

const fullyActive = (document: number): boolean => documentState(document).browsingContext

const showingList = (document: number, mode: 'auto' | 'hint'): number[] =>
  documentPopovers(document).topLayer.filter((id) => popovers.get(id)?.mode === mode)

function validity(id: number, expectedToBeShowing: boolean, expectedDocument: number): Validity {
  if (popoverType(id) === null) {
    return 'NotSupportedError'
  }
  if (isShowing(id) !== expectedToBeShowing) {
    return false
  }
  const document = ownerDocumentOf(id)
  if (
    (!expectedToBeShowing && (!connected(id) || !fullyActive(document))) ||
    (expectedDocument !== 0 && document !== expectedDocument) ||
    (elementLocalName(id) === 'dialog' && isModal(id))
  ) {
    return 'InvalidStateError'
  }
  return true
}

const MESSAGES: Record<string, string> = {
  NotSupportedError: 'The element does not have a popover attribute.',
  InvalidStateError: 'The popover is not in a state where it can be shown or hidden.',
}

function invalid(R: Realm, result: Validity, throwExceptions: boolean): boolean {
  if (result === true) {
    return false
  }
  if (throwExceptions && result !== false) {
    throw domException(R, result, MESSAGES[result])
  }
  return true
}

export function flatParent(id: number): number {
  const slot = hooks.assignedSlot(id)
  if (slot !== 0) {
    return slot
  }
  const parent = parentOf(id)
  return parent !== 0 && isShadowRootId(parent) ? hooks.shadowHost(parent) : parent
}

function isFlatDescendant(node: number, ancestor: number): boolean {
  for (let current = flatParent(node); current !== 0; current = flatParent(current)) {
    if (current === ancestor) {
      return true
    }
  }
  return false
}

function isShadowIncludingInclusiveAncestor(ancestor: number, node: number): boolean {
  for (let id = node; id !== 0; id = isShadowRootId(id) ? hooks.shadowHost(id) : parentOf(id)) {
    if (id === ancestor) {
      return true
    }
  }
  return false
}

function topmostPopoverAncestor(node: number, source: number): number {
  const document = ownerDocumentOf(node)
  const combined = [...showingList(document, 'auto'), ...showingList(document, 'hint')]
  const lastAncestor = (descendant: number, inclusive: boolean): number => {
    for (let index = combined.length - 1; index >= 0; index--) {
      if ((inclusive && descendant === combined[index]) || isFlatDescendant(descendant, combined[index])) {
        return index
      }
    }
    return -1
  }
  const index = Math.max(lastAncestor(node, false), source === 0 ? -1 : lastAncestor(source, true))
  return index === -1 ? 0 : combined[index]
}

function nearestInclusiveOpenPopover(node: number): number {
  for (let current = node; current !== 0; current = flatParent(current)) {
    const state = popovers.get(current)
    if (state !== undefined && state.mode !== null && state.showing) {
      return current
    }
  }
  return 0
}

function topmostAutoOrHint(document: number): number {
  const hints = showingList(document, 'hint')
  if (hints.length > 0) {
    return hints[hints.length - 1]
  }
  const autos = showingList(document, 'auto')
  return autos.length > 0 ? autos[autos.length - 1] : 0
}

function queueToggle(R: Realm, id: number, oldState: string, newState: string, source: number): void {
  const state = popoverState(id)
  if (state.toggle !== null) {
    oldState = state.toggle.oldState
    state.toggle.cancelled = true
  }
  const toggle: Toggle = { oldState, cancelled: false }
  state.toggle = toggle
  hooks.setTimeout(
    R,
    () => {
      if (toggle.cancelled) {
        return
      }
      state.toggle = null
      fire(R, wrap(id)!, 'toggle', { oldState, newState, source: wrapOrNull(source) }, IFACE.ToggleEvent)
    },
    0,
  )
}

const wrapOrNull = (id: number): object | null => (id === 0 ? null : wrap(id))

function closeWatcherManager(R: Realm): Manager {
  let manager = managers.get(R)
  if (manager === undefined) {
    manager = { groups: [], allowed: 1, nextAllowsGroup: true }
    managers.set(R, manager)
  }
  return manager
}

function establishCloseWatcher(R: Realm, close: () => void): CloseWatcher {
  const manager = closeWatcherManager(R)
  const watcher: CloseWatcher = { manager, close }
  if (manager.groups.length < manager.allowed) {
    manager.groups.push([watcher])
  } else {
    manager.groups[manager.groups.length - 1].push(watcher)
  }
  manager.nextAllowsGroup = true
  return watcher
}

function destroyCloseWatcher(watcher: CloseWatcher): void {
  const manager = watcher.manager
  manager.groups = manager.groups
    .map((group) => group.filter((item) => item !== watcher))
    .filter((group) => group.length > 0)
}

function processCloseWatchers(R: Realm): void {
  const manager = closeWatcherManager(R)
  for (const watcher of [...(manager.groups.at(-1) ?? [])].reverse()) {
    if (manager.groups.some((group) => group.includes(watcher))) {
      destroyCloseWatcher(watcher)
      watcher.close()
    }
  }
  if (manager.allowed > 1) {
    manager.allowed--
  }
}

function notifyUserActivation(R: Realm): void {
  notifyActivation(R)
  const manager = closeWatcherManager(R)
  if (manager.nextAllowsGroup) {
    manager.allowed++
  }
  manager.nextAllowsGroup = false
}

function autofocusDelegate(id: number): number {
  let found = 0
  forEachDescendant(id, (descendant) => {
    if (kindOf(descendant) === ELEMENT_NODE && getAttributeValue(descendant, 'autofocus') !== null) {
      if (isFocusable(descendant)) {
        found = descendant
        return true
      }
    }
  })
  return found
}

function popoverFocusingSteps(R: Realm, id: number): void {
  if (elementLocalName(id) === 'dialog') {
    dialogFocusingSteps(R, id)
    return
  }
  const control = getAttributeValue(id, 'autofocus') !== null ? id : autofocusDelegate(id)
  if (control !== 0) {
    focus(R, control, {})
  }
}

function addToTopLayer(document: number, id: number): void {
  const state = documentPopovers(document)
  state.topLayer = state.topLayer.filter((item) => item !== id)
  state.topLayer.push(id)
}

export function showPopover(R: Realm, id: number, throwExceptions: boolean, source: number): void {
  const document = ownerDocumentOf(id)
  const shared = documentPopovers(document)
  if (shared.showing || shared.hiding !== 0) {
    if (throwExceptions) {
      throw domException(R, 'InvalidStateError', 'Another popover is being shown or hidden.')
    }
    return
  }
  if (invalid(R, validity(id, false, 0), throwExceptions)) {
    return
  }
  shared.showing = true
  try {
    if (
      !fire(
        R,
        wrap(id)!,
        'beforetoggle',
        { cancelable: true, oldState: 'closed', newState: 'open', source: wrapOrNull(source) },
        IFACE.ToggleEvent,
      )
    ) {
      return
    }
    if (invalid(R, validity(id, false, document), throwExceptions)) {
      return
    }
    const state = popoverState(id)
    let shouldRestoreFocus = false
    const originalType = popoverType(id)
    let effectiveType = originalType
    let ancestor = 0
    if (originalType === 'auto' || originalType === 'hint') {
      ancestor = topmostPopoverAncestor(id, source)
      if (ancestor !== 0 && popovers.get(ancestor)?.mode === 'hint' && effectiveType === 'auto') {
        effectiveType = 'hint'
      }
      hideStackUntil(R, document, ancestor, 'hint', shouldRestoreFocus, true)
      if (effectiveType === 'auto') {
        hideStackUntil(R, document, ancestor, 'auto', shouldRestoreFocus, true)
      }
      if (originalType !== popoverType(id)) {
        if (throwExceptions) {
          throw domException(R, 'InvalidStateError', 'The popover type changed while showing the popover.')
        }
        return
      }
      if (invalid(R, validity(id, false, document), throwExceptions)) {
        return
      }
      if (topmostAutoOrHint(document) === 0) {
        shouldRestoreFocus = true
      }
      state.mode = effectiveType === 'auto' ? 'auto' : 'hint'
      state.watcher = establishCloseWatcher(realmOfNode(id), () => hidePopover(R, id, true, true, false, 0))
    }
    state.previous = 0
    const originallyFocused = focusedElement(document)
    addToTopLayer(document, id)
    if (effectiveType === 'hint' && ancestor !== 0 && popovers.get(ancestor)?.mode === 'auto') {
      shared.hintParent = ancestor
    }
    state.document = document
    state.showing = true
    state.type = originalType
    state.trigger = source
    noteStateChange()
    popoverFocusingSteps(R, id)
    if (shouldRestoreFocus && popoverType(id) !== null) {
      state.previous = originallyFocused
    }
  } finally {
    shared.showing = false
  }
  queueToggle(R, id, 'closed', 'open', source)
}

export function hidePopover(
  R: Realm,
  id: number,
  focusPreviousElement: boolean,
  fireEvents: boolean,
  throwExceptions: boolean,
  source: number,
): void {
  if (invalid(R, validity(id, true, 0), throwExceptions)) {
    return
  }
  const state = popoverState(id)
  const document = state.document
  const nodeDocument = ownerDocumentOf(id)
  const shared = documentPopovers(document)
  const nested = state.hiding
  state.hiding = true
  if (nested) {
    fireEvents = false
  }
  shared.hiding++
  try {
    const inAutoList = showingList(document, 'auto').includes(id)
    const inHintList = showingList(document, 'hint').includes(id)
    if (state.mode !== null) {
      if (inHintList) {
        hideStackUntil(R, document, id, 'hint', focusPreviousElement, fireEvents)
      }
      if (id === shared.hintParent) {
        hideStackUntil(R, document, 0, 'hint', focusPreviousElement, fireEvents)
      }
      if (inAutoList) {
        hideStackUntil(R, document, id, 'auto', focusPreviousElement, fireEvents)
      }
      if (invalid(R, validity(id, true, nodeDocument), throwExceptions)) {
        return
      }
    }
    if (fireEvents) {
      fire(
        R,
        wrap(id)!,
        'beforetoggle',
        { oldState: 'open', newState: 'closed', source: wrapOrNull(source) },
        IFACE.ToggleEvent,
      )
      if (invalid(R, validity(id, true, nodeDocument), throwExceptions)) {
        return
      }
    }
    shared.topLayer = shared.topLayer.filter((item) => item !== id)
    state.trigger = 0
    state.mode = null
    state.type = null
    state.showing = false
    noteStateChange()
    if (id === shared.hintParent || showingList(document, 'hint').length === 0) {
      shared.hintParent = 0
    }
    if (fireEvents) {
      queueToggle(R, id, 'open', 'closed', source)
    }
    const previous = state.previous
    if (previous !== 0) {
      state.previous = 0
      const focused = focusedElement(document)
      if (focusPreviousElement && focused !== 0 && isShadowIncludingInclusiveAncestor(id, focused)) {
        focus(R, previous, {})
      }
    }
    if (state.watcher !== null) {
      destroyCloseWatcher(state.watcher)
      state.watcher = null
    }
  } finally {
    if (!nested) {
      state.hiding = false
    }
    shared.hiding--
  }
}

function hideStackUntil(
  R: Realm,
  document: number,
  endpoint: number,
  stackType: 'auto' | 'hint',
  focusPreviousElement: boolean,
  fireEvents: boolean,
): void {
  const list = showingList(document, stackType)
  const lastHideIndex = list.indexOf(endpoint) + 1
  const toRemain = list.slice(0, lastHideIndex)
  for (const popover of list.slice(lastHideIndex).reverse()) {
    hidePopover(R, popover, focusPreviousElement, fireEvents, false, 0)
  }
  for (const popover of showingList(document, stackType).reverse()) {
    if (!toRemain.includes(popover)) {
      hidePopover(R, popover, focusPreviousElement, false, false, 0)
    }
  }
}

export function hidePopoversUntil(
  R: Realm,
  document: number,
  endpoint: number,
  focusPreviousElement: boolean,
  fireEvents: boolean,
): void {
  const endpointIsHint = showingList(document, 'hint').includes(endpoint)
  hideStackUntil(R, document, endpoint, 'hint', focusPreviousElement, fireEvents)
  const autoEndpoint = endpointIsHint ? documentPopovers(document).hintParent : endpoint
  hideStackUntil(R, document, autoEndpoint, 'auto', focusPreviousElement, fireEvents)
}

export function hidePopoversForTopLayer(R: Realm, id: number): void {
  hidePopoversUntil(R, ownerDocumentOf(id), topmostPopoverAncestor(id, 0), false, true)
}

export function popoverAttributeChanged(R: Realm, id: number): void {
  const state = popovers.get(id)
  if (state === undefined || !state.showing) {
    return
  }
  if (state.type === attributeType(id)) {
    return
  }
  changingTypes.set(id, state.type)
  try {
    hidePopover(R, id, true, true, false, 0)
  } finally {
    changingTypes.delete(id)
  }
  if (attributeType(id) === null) {
    state.toggle = null
  }
}

export function hideRemovedPopovers(R: Realm): void {
  for (const [document, state] of documents) {
    for (const id of state.topLayer) {
      if (!connected(id) || ownerDocumentOf(id) !== document) {
        hidePopover(R, id, false, false, false, 0)
      }
    }
  }
}

function associatedElement(id: number, name: string): number {
  const explicit = explicitElements[name].get(id)
  if (explicit !== undefined) {
    const root = rootOf(explicit)
    for (let scope = rootOf(id); scope !== 0; scope = isShadowRootId(scope) ? rootOf(hooks.shadowHost(scope)) : 0) {
      if (scope === root && explicit !== root) {
        return explicit
      }
    }
    return 0
  }
  const value = getAttributeValue(id, name)
  return value === null ? 0 : binding.elementById(rootOf(id), value)
}

const isButton = (id: number): boolean =>
  isHTMLElement(id) &&
  (elementLocalName(id) === 'button' ||
    (elementLocalName(id) === 'input' && ['submit', 'image', 'reset', 'button'].includes(inputType(id))))

function popoverTargetElement(id: number): number {
  if (!isButton(id) || isDisabled(id) || (formOwner(id) !== 0 && isSubmitButton(id))) {
    return 0
  }
  const popover = resolveReferenceTarget(associatedElement(id, 'popovertarget'))
  return popover !== 0 && popoverType(popover) !== null ? popover : 0
}

function targetAction(id: number): string {
  const value = asciiLowercase(getAttributeValue(id, 'popovertargetaction') ?? '')
  return value === 'show' || value === 'hide' ? value : 'toggle'
}

function popoverTargetActivation(R: Realm, id: number, eventTarget: number): void {
  const popover = popoverTargetElement(id)
  if (popover === 0) {
    return
  }
  if (
    eventTarget !== 0 &&
    isShadowIncludingInclusiveAncestor(popover, eventTarget) &&
    popover !== id &&
    isShadowIncludingInclusiveAncestor(id, popover)
  ) {
    return
  }
  const action = targetAction(id)
  const showing = isShowing(popover)
  if ((action === 'show' && showing) || (action === 'hide' && !showing)) {
    return
  }
  if (showing) {
    hidePopover(R, popover, true, true, false, id)
  } else if (validity(popover, false, 0) === true) {
    showPopover(R, popover, false, id)
  }
}

const POPOVER_COMMANDS = ['toggle-popover', 'show-popover', 'hide-popover']
const DIALOG_COMMANDS = ['close', 'request-close', 'show-modal']
const DETAILS_COMMANDS = ['toggle', 'open', 'close']
const STEP_COMMANDS = ['step-up', 'step-down']
const MEDIA_COMMANDS = ['play-pause', 'play', 'pause', 'toggle-muted']
const SCROLL_COMMANDS = [
  'page-up',
  'page-down',
  'page-left',
  'page-right',
  'page-block-start',
  'page-block-end',
  'page-inline-start',
  'page-inline-end',
]
const COMMANDS = [
  ...POPOVER_COMMANDS,
  ...DIALOG_COMMANDS,
  ...DETAILS_COMMANDS,
  ...STEP_COMMANDS,
  ...MEDIA_COMMANDS,
  ...SCROLL_COMMANDS,
]

function commandState(id: number): string {
  const value = getAttributeValue(id, 'command') ?? ''
  if (value.startsWith('--')) {
    return value
  }
  const lowered = asciiLowercase(value)
  return COMMANDS.includes(lowered) ? lowered : ''
}

function isValidCommand(command: string, target: number): boolean {
  if (command.startsWith('--')) {
    return true
  }
  if (command === '' || !isHTMLElement(target)) {
    return false
  }
  const name = elementLocalName(target)
  return (
    POPOVER_COMMANDS.includes(command) ||
    SCROLL_COMMANDS.includes(command) ||
    (name === 'dialog' && DIALOG_COMMANDS.includes(command)) ||
    (name === 'details' && DETAILS_COMMANDS.includes(command)) ||
    ((name === 'audio' || name === 'video') && MEDIA_COMMANDS.includes(command)) ||
    (isSteppable(target) && STEP_COMMANDS.includes(command))
  )
}

function scrollCommand(R: Realm, target: number, command: string): void {
  const vertical = (binding.computedValue(target, 'writing-mode') ?? '').startsWith('vertical')
  const block = binding.computedValue(target, 'writing-mode') === 'vertical-rl' ? -1 : 1
  const inline = binding.computedValue(target, 'direction') === 'rtl' ? -1 : 1
  const sign = command.endsWith('-up') || command.endsWith('-left') || command.endsWith('-start') ? -1 : 1
  if (command === 'page-up' || command === 'page-down') {
    scrollByPage(R, target, 0, sign)
  } else if (command === 'page-left' || command === 'page-right') {
    scrollByPage(R, target, sign, 0)
  } else if (command.startsWith('page-block-')) {
    scrollByPage(R, target, vertical ? sign * block : 0, vertical ? 0 : sign)
  } else {
    scrollByPage(R, target, vertical ? 0 : sign * inline, vertical ? sign * inline : 0)
  }
}

function mediaCommand(R: Realm, target: number, command: string): void {
  const media = embeddedImplementations.HTMLMediaElement
  const self = platformOf(target)
  if (command === 'toggle-muted') {
    media.set_muted(R, self, !media.get_muted(R, self))
  } else if (command === 'pause' || (command === 'play-pause' && !media.get_paused(R, self))) {
    media.pause(R, self)
  } else {
    media.play(R, self).catch(() => {})
  }
}

const platformOf = (id: number): Platform => Platform.unwrap(wrap(id)!)!

function runCommand(R: Realm, id: number, target: number): void {
  const command = commandState(id)
  if (!isValidCommand(command, target)) {
    return
  }
  if (
    !fire(R, wrap(target)!, 'command', { cancelable: true, command, source: wrap(id) }, IFACE.CommandEvent) ||
    !connected(target) ||
    command.startsWith('--')
  ) {
    return
  }
  if (command === 'hide-popover' || (command === 'toggle-popover' && isShowing(target))) {
    if (validity(target, true, 0) === true) {
      hidePopover(R, target, true, true, false, id)
    }
  } else if (command === 'show-popover' || command === 'toggle-popover') {
    if (validity(target, false, 0) === true) {
      showPopover(R, target, false, id)
    }
  } else if (SCROLL_COMMANDS.includes(command)) {
    scrollCommand(R, target, command)
  } else if (MEDIA_COMMANDS.includes(command)) {
    mediaCommand(R, target, command)
  } else if (STEP_COMMANDS.includes(command)) {
    stepControl(R, target, command === 'step-up')
  } else if (elementLocalName(target) === 'details') {
    const open = getAttributeValue(target, 'open') !== null
    if (open && command !== 'open') {
      removeAttributeValue(R, target, 'open')
    } else if (!open && command !== 'close') {
      setAttributeValue(R, target, 'open', '')
    }
  } else if (!isShowing(target)) {
    const open = getAttributeValue(target, 'open') !== null
    const value = getAttributeValue(id, 'value')
    if (command === 'close' && open) {
      closeDialog(R, platformOf(target), value ?? undefined)
    } else if (command === 'request-close' && open) {
      requestCloseDialog(R, platformOf(target), value ?? undefined)
    } else if (command === 'show-modal' && !open) {
      showModalDialog(R, platformOf(target))
    }
  }
}

const hasButtonState = (id: number): boolean =>
  elementLocalName(id) === 'button'
    ? asciiLowercase(getAttributeValue(id, 'type') ?? '') === 'button'
    : inputType(id) === 'button'

export function invokerActivation(R: Realm, id: number, eventTarget: number): void {
  if (!isButton(id) || isDisabled(id) || !fullyActive(ownerDocumentOf(id))) {
    return
  }
  if (formOwner(id) !== 0 && !hasButtonState(id)) {
    return
  }
  const target = elementLocalName(id) === 'button' ? resolveReferenceTarget(associatedElement(id, 'commandfor')) : 0
  if (target !== 0) {
    runCommand(R, id, target)
  } else {
    popoverTargetActivation(R, id, eventTarget)
  }
}

function targetPopover(id: number): number {
  if (!isHTMLElement(id) || elementLocalName(id) !== 'button') {
    return popoverTargetElement(id)
  }
  if (isDisabled(id)) {
    return 0
  }
  const target = resolveReferenceTarget(associatedElement(id, 'commandfor'))
  if (target === 0) {
    return popoverTargetElement(id)
  }
  if (
    (formOwner(id) !== 0 && !hasButtonState(id)) ||
    !POPOVER_COMMANDS.includes(commandState(id)) ||
    popoverType(target) === null
  ) {
    return 0
  }
  return target
}

function stackPosition(id: number): number {
  const document = ownerDocumentOf(id)
  const hints = showingList(document, 'hint')
  const autos = showingList(document, 'auto')
  if (hints.includes(id)) {
    return hints.indexOf(id) + autos.length + 1
  }
  return autos.includes(id) ? autos.indexOf(id) + 1 : 0
}

function topmostClickedPopover(node: number): number {
  const clicked = nearestInclusiveOpenPopover(node)
  let target = 0
  for (let current = node; current !== 0 && target === 0; current = flatParent(current)) {
    const candidate = targetPopover(current)
    const type = candidate === 0 ? null : popoverType(candidate)
    if ((type === 'auto' || type === 'hint') && isShowing(candidate)) {
      target = candidate
    }
  }
  return clicked !== 0 && stackPosition(clicked) > stackPosition(target) ? clicked : target
}

function lightDismiss(R: Realm, target: number, type: string): void {
  const document = ownerDocumentOf(target)
  if (topmostAutoOrHint(document) === 0) {
    return
  }
  const shared = documentPopovers(document)
  const ancestor = topmostClickedPopover(target)
  if (type === 'pointerdown') {
    shared.pointerdown = ancestor
    return
  }
  const sameTarget = ancestor === shared.pointerdown
  shared.pointerdown = 0
  if (sameTarget) {
    hidePopoversUntil(R, document, ancestor, false, true)
  }
}

function keyboardActivatable(id: number, space: boolean): boolean {
  if (!isHTMLElement(id)) {
    return false
  }
  const name = elementLocalName(id)
  return (
    isButton(id) ||
    name === 'summary' ||
    (space && name === 'input' && (inputType(id) === 'checkbox' || inputType(id) === 'radio'))
  )
}

const ACTIVATION_TYPES = new Set(['keydown', 'mousedown', 'pointerdown', 'pointerup', 'touchend'])
const ARROW_KEYS = new Set(['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'])

export function dispatchTrustedEvent(target: object, event: object): boolean {
  const impl = Platform.unwrap(event)!
  const state = eventState(impl)
  const R = state.realm
  const init = state.init
  state.trusted = true
  const node = nodeId(target)
  const isPointer = state.type === 'pointerdown' || state.type === 'pointerup'
  if (isPointer && node !== 0) {
    lightDismiss(R, node, state.type)
  }
  if (state.type === 'mousedown' || state.type === 'pointerdown' || state.type === 'keydown') {
    notePointerInput(node === 0 ? R : realmOfNode(node), state.type !== 'keydown')
  }
  if ((state.type === 'pointerdown' || state.type === 'mousedown') && node !== 0) {
    setActivated(node, false)
  } else if ((state.type === 'pointerup' || state.type === 'mouseup') && !isKeyboardActivated(node)) {
    setActivated(0, false)
  }
  const notCanceled = dispatch(R, impl, target)
  const global = node === 0 ? R : realmOfNode(node)
  if (
    ACTIVATION_TYPES.has(state.type) &&
    !(state.type === 'keydown' && init.key === 'Escape') &&
    !(state.type === 'pointerdown' && init.pointerType !== 'mouse') &&
    !(state.type === 'pointerup' && init.pointerType === 'mouse')
  ) {
    notifyUserActivation(global)
  }
  if (state.type === 'keydown' && init.key === 'Escape' && notCanceled) {
    processCloseWatchers(global)
  }
  if (state.type === 'mousedown' && node !== 0) {
    setNavigationStart(node)
  }
  if (state.type === 'input' && node !== 0) {
    noteUserInput(node)
  }
  if (notCanceled && node !== 0) {
    const arrow = state.type === 'keydown' && ARROW_KEYS.has(init.key as string)
    const radio = arrow ? nextRadio(node, init.key === 'ArrowDown' || init.key === 'ArrowRight') : 0
    if (radio !== 0) {
      focus(global, radio, {})
      checkRadio(global, radio)
    } else if (state.type === 'keydown' && (init.key === 'ArrowDown' || init.key === 'ArrowUp')) {
      stepSelect(global, node, init.key === 'ArrowDown')
    } else if (state.type === 'keydown' && init.key === 'Tab') {
      setActivated(0, false)
      navigateSequentially(global, ownerDocumentOf(node), init.shiftKey === true)
    } else if (state.type === 'keydown' && init.key === ' ' && keyboardActivatable(node, true) && !isDisabled(node)) {
      setActivated(node, true)
    } else if (
      (state.type === 'keydown' && init.key === 'Enter' && keyboardActivatable(node, false)) ||
      (state.type === 'keyup' && init.key === ' ' && isKeyboardActivated(node))
    ) {
      hooks.click(global, node)
    }
  }
  if (state.type === 'keyup' && init.key === ' ') {
    setActivated(0, false)
  }
  return notCanceled
}

const sourceOf = (options: unknown): number => {
  const source = (options as { source?: object } | undefined)?.source
  return source === undefined ? 0 : nodeId(source)
}

const POPOVER_ELEMENT = {
  get_popover: (_: Realm, self: Platform) => attributeType(idOfSelf(self)),
  set_popover(R: Realm, self: Platform, value: string | null): void {
    if (value === null) {
      removeAttributeValue(R, idOfSelf(self), 'popover')
    } else {
      setAttributeValue(R, idOfSelf(self), 'popover', value)
    }
  },
  showPopover: (R: Realm, self: Platform, options: unknown) => showPopover(R, idOfSelf(self), true, sourceOf(options)),
  hidePopover: (R: Realm, self: Platform) => hidePopover(R, idOfSelf(self), true, true, true, 0),
  togglePopover(R: Realm, self: Platform, options: unknown): boolean {
    const id = idOfSelf(self)
    const force = typeof options === 'boolean' ? options : ((options as { force?: boolean } | undefined)?.force ?? null)
    if (isShowing(id) && force !== true) {
      hidePopover(R, id, true, true, true, 0)
    } else if (force !== false) {
      showPopover(R, id, true, sourceOf(options))
    } else {
      invalid(R, validity(id, isShowing(id), 0), true)
    }
    return isShowing(id)
  },
}

function setAssociatedElement(R: Realm, id: number, name: string, value: object | null): void {
  if (value === null) {
    explicitElements[name].delete(id)
    removeAttributeValue(R, id, name)
    return
  }
  setAttributeValue(R, id, name, '')
  explicitElements[name].set(id, nodeId(value))
}

const POPOVER_TARGET = {
  get_popoverTargetElement: (_: Realm, self: Platform) =>
    wrapOrNull(associatedElement(idOfSelf(self), 'popovertarget')),
  set_popoverTargetElement: (R: Realm, self: Platform, value: object | null) =>
    setAssociatedElement(R, idOfSelf(self), 'popovertarget', value),
  get_popoverTargetAction: (_: Realm, self: Platform) => targetAction(idOfSelf(self)),
  set_popoverTargetAction: (R: Realm, self: Platform, value: string) =>
    setAttributeValue(R, idOfSelf(self), 'popovertargetaction', value),
}

export function elementReferenceChanged(id: number, name: string): void {
  explicitElements[name]?.delete(id)
}

export const popoverImplementations = {
  HTMLElement: POPOVER_ELEMENT,
  HTMLButtonElement: {
    ...POPOVER_TARGET,
    get_command(_: Realm, self: Platform): string {
      const command = commandState(idOfSelf(self))
      return command.startsWith('--') ? getAttributeValue(idOfSelf(self), 'command')! : command
    },
    get_commandForElement: (_: Realm, self: Platform) => wrapOrNull(associatedElement(idOfSelf(self), 'commandfor')),
    set_commandForElement: (R: Realm, self: Platform, value: object | null) =>
      setAssociatedElement(R, idOfSelf(self), 'commandfor', value),
  },
  HTMLInputElement: POPOVER_TARGET,
}
