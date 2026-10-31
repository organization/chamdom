import { IFACE } from '../generated/ids.ts'
import { domException } from '../errors.ts'
import {
  CONNECTED,
  ELEMENT_NODE,
  KIND,
  NS_HTML,
  NS_SVG,
  binding,
  elementLocalName,
  namespaceOf,
  read,
} from '../native.ts'
import { Platform, create } from '../platform.ts'
import { StateImpl } from '../objects.ts'
import type { Realm } from '../realm.ts'
import { nodeId, ownerDocumentOf, realmOfNode, wrap } from '../wrap.ts'
import { documentState } from './document.ts'
import {
  closeDialog,
  dialogFocusingSteps,
  isModal,
  lightDismissDialogs,
  requestCloseDialog,
  showModalDialog,
} from './dialog.ts'
import { getAttributeValue, removeAttributeValue, setAttributeValue } from './element.ts'
import { createEvent, dispatch, dropCancelableIfPassive, eventState, fire } from './events.ts'
import {
  autofocusDelegate,
  autofocusDone,
  focus,
  focusedElement,
  frameOf,
  isKeyboardActivated,
  keyboardFocus,
  navigateSequentially,
  noteKeyboardInput,
  notePointerFocus,
  setActivated,
  setNavigationStart,
} from './focus.ts'
import { embeddedImplementations } from './embedded.ts'
import {
  checkRadio,
  formOwner,
  inputType,
  implicitSubmission,
  isDisabled,
  isSteppable,
  isSubmitButton,
  nextRadio,
  noteUserInput,
  stepControl,
  stepSelect,
} from './forms.ts'
import { keyboardScroll, metrics, paddingOrigin, scrollByPage, viewportRect } from './geometry.ts'
import { enableMutationLog } from './observers.ts'
import { pointerSelection } from './selection.ts'
import { hooks } from './hooks.ts'
import { asciiLowercase, idOfSelf } from './node.ts'
import { resolveReferenceTarget } from './shadow.ts'
import { consumeUserActivation as consumeFormsActivation, notifyActivation } from './window.ts'
import { noteStateChange, setPointedElement, syncStates } from './states.ts'
import {
  fullscreenElementOf,
  fullscreenImplementations,
  fullyExitFullscreen,
  isFullscreen,
  topLevelDocument,
} from './fullscreen.ts'
import { isShadowRootId, kindOf, parentOf, rootOf } from './tree.ts'
import { isSelectPicker, optionAccessKey, selectDefaultAction, selectPickerHidden, selectPickerOf } from './picker.ts'

type PopoverType = 'auto' | 'hint' | 'manual'
type Validity = boolean | 'NotSupportedError' | 'InvalidStateError'

interface Toggle {
  oldState: string
  cancelled: boolean
}

export interface CloseWatcher {
  window: Realm
  cancelAction: (canPreventClose: boolean) => boolean
  closeAction: () => void
  enabled: () => boolean
  running: boolean
}

interface Manager {
  groups: CloseWatcher[][]
  allowed: number
  nextAllowsGroup: boolean
  activation: number
  historyActivation: number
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
  shownViaInterest: boolean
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
const explicitElements: Record<string, Map<number, number>> = {
  popovertarget: new Map(),
  commandfor: new Map(),
  interestfor: new Map(),
}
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
      shownViaInterest: false,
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
    explicitElements.interestfor.delete(id)
    topLayerStamps.delete(id)
    interests.delete(id)
    interestSources.delete(id)
    designated.delete(id)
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
  if (isSelectPicker(id)) {
    return 'auto'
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
    (elementLocalName(id) === 'dialog' && isModal(id)) ||
    isFullscreen(id)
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
    manager = { groups: [], allowed: 1, nextAllowsGroup: true, activation: Infinity, historyActivation: Infinity }
    managers.set(R, manager)
  }
  return manager
}

const topWindow = (R: Realm): Realm => (R.frame === undefined ? R : topWindow(R.frame.parent))

function inclusiveDescendantWindows(R: Realm, windows: Realm[] = []): Realm[] {
  windows.push(R)
  for (const child of R.children) {
    inclusiveDescendantWindows(child, windows)
  }
  return windows
}

function hasHistoryActionActivation(R: Realm): boolean {
  const manager = closeWatcherManager(R)
  return manager.historyActivation !== manager.activation
}

const TRANSIENT_ACTIVATION_DURATION = 5000

export function hasTransientActivation(R: Realm): boolean {
  const activation = closeWatcherManager(R).activation
  const now = performance.now()
  return now >= activation && now < activation + TRANSIENT_ACTIVATION_DURATION
}

export function consumeUserActivation(R: Realm): void {
  consumeFormsActivation(R)
  for (const window of inclusiveDescendantWindows(topWindow(R))) {
    const manager = closeWatcherManager(window)
    if (manager.activation !== Infinity) {
      manager.activation = -Infinity
    }
  }
}

class UserActivationImpl extends StateImpl<{ window: Realm }> {}

const userActivations = new WeakMap<Realm, object>()

export function userActivationOf(R: Realm): object {
  let object = userActivations.get(R)
  if (object === undefined) {
    object = create(R, IFACE.UserActivation, UserActivationImpl, [{ window: R }])
    userActivations.set(R, object)
  }
  return object
}

const activationWindow = (self: Platform): Realm => StateImpl.state(self as UserActivationImpl).window

const USER_ACTIVATION = {
  get_hasBeenActive: (_: Realm, self: Platform) =>
    closeWatcherManager(activationWindow(self)).activation <= performance.now(),
  get_isActive: (_: Realm, self: Platform) => hasTransientActivation(activationWindow(self)),
}

function consumeHistoryActionActivation(R: Realm): void {
  for (const window of inclusiveDescendantWindows(topWindow(R))) {
    const manager = closeWatcherManager(window)
    manager.historyActivation = manager.activation
  }
}

const windowFullyActive = (R: Realm): boolean => R.document !== 0 && fullyActive(R.document)

export function establishCloseWatcher(
  R: Realm,
  cancelAction: (canPreventClose: boolean) => boolean,
  closeAction: () => void,
  enabled: () => boolean,
): CloseWatcher {
  const manager = closeWatcherManager(R)
  const watcher: CloseWatcher = { window: R, cancelAction, closeAction, enabled, running: false }
  if (manager.groups.length < manager.allowed) {
    manager.groups.push([watcher])
  } else {
    manager.groups[manager.groups.length - 1].push(watcher)
  }
  manager.nextAllowsGroup = true
  return watcher
}

const isActiveWatcher = (watcher: CloseWatcher): boolean =>
  closeWatcherManager(watcher.window).groups.some((group) => group.includes(watcher))

export function destroyCloseWatcher(watcher: CloseWatcher): void {
  const manager = closeWatcherManager(watcher.window)
  manager.groups = manager.groups
    .map((group) => group.filter((item) => item !== watcher))
    .filter((group) => group.length > 0)
}

export function requestCloseWatcher(watcher: CloseWatcher, requireHistoryActionActivation: boolean): boolean {
  if (!isActiveWatcher(watcher) || !watcher.enabled() || watcher.running) {
    return true
  }
  const R = watcher.window
  if (!windowFullyActive(R)) {
    return true
  }
  const manager = closeWatcherManager(R)
  const canPreventClose =
    !requireHistoryActionActivation || (manager.groups.length < manager.allowed && hasHistoryActionActivation(R))
  watcher.running = true
  let shouldContinue: boolean
  try {
    shouldContinue = watcher.cancelAction(canPreventClose)
  } finally {
    watcher.running = false
  }
  if (!shouldContinue) {
    consumeHistoryActionActivation(R)
    return false
  }
  closeCloseWatcher(watcher)
  return true
}

function closeCloseWatcher(watcher: CloseWatcher): void {
  if (!isActiveWatcher(watcher) || !watcher.enabled() || !windowFullyActive(watcher.window)) {
    return
  }
  destroyCloseWatcher(watcher)
  watcher.closeAction()
}

function processCloseWatchers(R: Realm): boolean {
  const manager = closeWatcherManager(R)
  let processed = false
  for (const watcher of [...(manager.groups.at(-1) ?? [])].reverse()) {
    if (watcher.enabled()) {
      processed = true
    }
    if (!requestCloseWatcher(watcher, true)) {
      break
    }
  }
  if (manager.allowed > 1) {
    manager.allowed--
  }
  return processed
}

function notifyUserActivation(R: Realm): void {
  notifyActivation(R)
  const windows: Realm[] = []
  for (let window: Realm | undefined = R; window !== undefined; window = window.frame?.parent) {
    windows.push(window)
  }
  windows.push(...inclusiveDescendantWindows(R).slice(1))
  const now = performance.now()
  for (const window of windows) {
    const manager = closeWatcherManager(window)
    manager.activation = now
    if (manager.nextAllowsGroup) {
      manager.allowed++
    }
    manager.nextAllowsGroup = false
  }
}

function popoverFocusingSteps(R: Realm, id: number): void {
  if (elementLocalName(id) === 'dialog') {
    dialogFocusingSteps(R, id)
    return
  }
  const control = getAttributeValue(id, 'autofocus') !== null ? id : autofocusDelegate(id)
  if (control !== 0) {
    focus(R, control, {})
    autofocusDone(ownerDocumentOf(control))
  }
}

const topLayerStamps = new Map<number, number>()
let topLayerClock = 0

export function stampTopLayer(id: number, inTopLayer: boolean): void {
  if (inTopLayer) {
    topLayerStamps.set(id, ++topLayerClock)
  } else {
    topLayerStamps.delete(id)
  }
}

export const inTopLayer = (id: number): boolean => topLayerStamps.has(id)

export function topLayerPosition(node: number): number {
  if (topLayerStamps.size === 0) {
    return 0
  }
  for (let current = node; current !== 0; current = flatParent(current)) {
    const stamp = topLayerStamps.get(current)
    if (stamp !== undefined) {
      return stamp
    }
  }
  return 0
}

function addToTopLayer(document: number, id: number): void {
  const state = documentPopovers(document)
  state.topLayer = state.topLayer.filter((item) => item !== id)
  state.topLayer.push(id)
  stampTopLayer(id, true)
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
      state.watcher = establishCloseWatcher(
        realmOfNode(id),
        () => true,
        () => hidePopover(R, id, true, true, false, 0),
        () => true,
      )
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
    state.shownViaInterest = false
    binding.setImplicitAnchor(id, source)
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
      const interested = interestSources.get(id)
      if (interested !== undefined && interestReady(interested, id)) {
        loseInterest(R, interested, id, true, false)
        if (invalid(R, validity(id, true, nodeDocument), throwExceptions)) {
          return
        }
      }
    }
    shared.topLayer = shared.topLayer.filter((item) => item !== id)
    stampTopLayer(id, false)
    const interested = interestSources.get(id)
    if (interested !== undefined && (!fireEvents || !interestReady(interested, id))) {
      resetInterestState(interested)
    }
    state.trigger = 0
    binding.setImplicitAnchor(id, interestSources.get(id) ?? 0)
    state.shownViaInterest = false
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
    if (isSelectPicker(id)) {
      selectPickerHidden(R, id, focusPreviousElement)
    }
    const previous = state.previous
    if (previous !== 0) {
      state.previous = 0
      const focused = focusedElement(document)
      if (focusPreviousElement && focused !== 0 && isShadowIncludingInclusiveAncestor(id, focused)) {
        if (interestTarget(previous) === id) {
          interestOf(previous).suppressFocus = true
        }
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
const FULLSCREEN_COMMANDS = ['toggle-fullscreen', 'request-fullscreen', 'exit-fullscreen']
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
  ...FULLSCREEN_COMMANDS,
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
    FULLSCREEN_COMMANDS.includes(command) ||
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

function fullscreenCommand(R: Realm, target: number, command: string): void {
  const document = ownerDocumentOf(target)
  if (fullscreenElementOf(document) === target) {
    if (command !== 'request-fullscreen') {
      fullscreenImplementations.Document.exitFullscreen(R, platformOf(document)).catch(() => {})
    }
  } else if (command !== 'exit-fullscreen') {
    fullscreenImplementations.Element.requestFullscreen(R, platformOf(target)).catch(() => {})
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
  } else if (FULLSCREEN_COMMANDS.includes(command)) {
    fullscreenCommand(R, target, command)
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
      closeDialog(R, target, value, id)
    } else if (command === 'request-close' && open) {
      requestCloseDialog(target, value, id)
    } else if (command === 'show-modal' && !open) {
      showModalDialog(R, target, id)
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
  if (isHTMLElement(id) && elementLocalName(id) === 'select') {
    return selectPickerOf(id)
  }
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

const MOUSE_TYPES = new Set(['mousedown', 'mousemove', 'mouseup'])
const ACTIVATION_TYPES = new Set(['keydown', 'mousedown', 'pointerdown', 'pointerup', 'touchend'])
const ARROW_KEYS = new Set(['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'])

interface Pointer {
  pressed: boolean
  pending: number
  override: number
  over: number[]
}

interface Input {
  pointers: Map<number, Pointer>
  mouseOver: number[]
}

const inputs = new WeakMap<Realm, Input>()

function inputOf(R: Realm): Input {
  let top = R
  while (top.frame !== undefined) {
    top = top.frame.parent
  }
  let input = inputs.get(top)
  if (input === undefined) {
    input = { pointers: new Map(), mouseOver: [] }
    inputs.set(top, input)
  }
  return input
}

const BOUNDARY_TRIGGERS = new Set(['pointerdown', 'pointermove', 'pointerup', 'mousedown', 'mousemove', 'mouseup'])

function framePath(node: number): number[] {
  const path = [node]
  for (
    let frame = frameOf(ownerDocumentOf(node));
    frame !== undefined;
    frame = frameOf(ownerDocumentOf(frame.element))
  ) {
    path.unshift(frame.element)
  }
  return path
}

function documentOrigin(document: number): [number, number] {
  let [x, y] = [0, 0]
  for (let frame = frameOf(document); frame !== undefined; frame = frameOf(ownerDocumentOf(frame.element))) {
    const origin = paddingOrigin(frame.element)
    const box = metrics(frame.element)
    if (origin !== null && box !== null) {
      x += origin[0] + box.padding[3]
      y += origin[1] + box.padding[0]
    }
  }
  return [x, y]
}

function flatChain(node: number): number[] {
  const chain: number[] = []
  for (let current = node; current !== 0; current = flatParent(current)) {
    if (kindOf(current) === ELEMENT_NODE) {
      chain.push(current)
    }
  }
  return chain
}

function boundaryEvents(
  kind: 'pointer' | 'mouse',
  old: number[],
  next: number[],
  base: number,
  init: Record<string, unknown>,
): void {
  let common = 0
  while (common < old.length && common < next.length && old[common] === next[common]) {
    common++
  }
  if (common === old.length && common === next.length) {
    return
  }
  if (kind === 'mouse' || init.pointerType !== 'touch') {
    for (const id of old.slice(common)) {
      setPointedElement('hover', ownerDocumentOf(id), 0)
    }
    for (const id of next.slice(common)) {
      setPointedElement('hover', ownerDocumentOf(id), id)
    }
  }
  const [baseX, baseY] = documentOrigin(base)
  const send = (target: number, type: string, related: number): void => {
    const document = ownerDocumentOf(target)
    const [x, y] = documentOrigin(document)
    const boundary = !type.endsWith('enter') && !type.endsWith('leave')
    const event = createEvent(
      realmOfNode(target),
      kind === 'pointer' ? IFACE.PointerEvent : IFACE.MouseEvent,
      type,
      {
        ...init,
        bubbles: boundary,
        cancelable: boundary,
        composed: boundary,
        view: document === base ? init.view : hooks.defaultView(document),
        clientX: Number(init.clientX ?? 0) + baseX - x,
        clientY: Number(init.clientY ?? 0) + baseY - y,
        button: kind === 'pointer' ? -1 : 0,
        detail: 0,
        relatedTarget: related === 0 ? null : wrap(related),
      },
      undefined,
      true,
    )
    dispatchTrustedEvent(wrap(target)!, event)
  }
  for (let level = old.length - 1; level >= common; level--) {
    const target = old[level]
    const related = level === common ? (next[level] ?? 0) : 0
    send(target, `${kind}out`, related)
    const keep = new Set(related === 0 ? [] : flatChain(related))
    for (const id of flatChain(target)) {
      if (keep.has(id)) {
        break
      }
      send(id, `${kind}leave`, related)
    }
  }
  for (let level = common; level < next.length; level++) {
    const target = next[level]
    const related = level === common ? (old[level] ?? 0) : 0
    send(target, `${kind}over`, related)
    const keep = new Set(related === 0 ? [] : flatChain(related))
    const entered = flatChain(target).filter((id) => !keep.has(id))
    for (const id of entered.reverse()) {
      send(id, `${kind}enter`, related)
    }
  }
}

function updateBoundary(
  kind: 'pointer' | 'mouse',
  input: Input,
  pointer: Pointer | undefined,
  node: number,
  init: object,
): void {
  const old = pointer === undefined ? input.mouseOver : pointer.over
  const next = node === 0 ? [] : framePath(node)
  if (pointer === undefined) {
    input.mouseOver = next
  } else {
    pointer.over = next
  }
  enableMutationLog()
  boundaryEvents(kind, old, next, node === 0 ? ownerDocumentOf(old[old.length - 1] ?? 0) : ownerDocumentOf(node), {
    ...(init as Record<string, unknown>),
  })
}

export function pointerRemoved(node: number, parent: number): void {
  const removed = (id: number): boolean => {
    for (
      let current = id;
      current !== 0;
      current = isShadowRootId(current) ? hooks.shadowHost(current) : parentOf(current)
    ) {
      if (current === node) {
        return true
      }
    }
    return false
  }
  const replace = (path: number[]): number[] => {
    const index = path.findIndex(removed)
    return index === -1 ? path : [...path.slice(0, index), ...(kindOf(parent) === ELEMENT_NODE ? [parent] : [])]
  }
  const input = inputOf(realmOfNode(parent))
  input.mouseOver = replace(input.mouseOver)
  for (const pointer of input.pointers.values()) {
    pointer.over = replace(pointer.over)
    if (pointer.pending !== 0 && removed(pointer.pending)) {
      pointer.pending = 0
    }
  }
}

const POINTER_TYPES = new Set([
  'pointerover',
  'pointerenter',
  'pointerdown',
  'pointermove',
  'pointerup',
  'pointercancel',
  'pointerout',
  'pointerleave',
])

function pointerOf(R: Realm, id: number): Pointer {
  const { pointers } = inputOf(R)
  let pointer = pointers.get(id)
  if (pointer === undefined) {
    pointer = { pressed: false, pending: 0, override: 0, over: [] }
    pointers.set(id, pointer)
  }
  return pointer
}

function processPendingCapture(R: Realm, pointerId: number, init: Record<string, unknown>): void {
  const pointer = pointerOf(R, pointerId)
  const event = { bubbles: true, composed: true, pointerId, pointerType: init.pointerType, isPrimary: init.isPrimary }
  if (pointer.override !== 0 && pointer.override !== pointer.pending && connected(pointer.override)) {
    fire(R, wrap(pointer.override)!, 'lostpointercapture', event, IFACE.PointerEvent)
  }
  if (pointer.pending !== 0 && pointer.pending !== pointer.override) {
    fire(R, wrap(pointer.pending)!, 'gotpointercapture', event, IFACE.PointerEvent)
  }
  pointer.override = pointer.pending
}

function activePointer(R: Realm, pointerId: number): Pointer {
  const pointer = inputOf(R).pointers.get(pointerId) ?? (pointerId === 1 ? pointerOf(R, 1) : undefined)
  if (pointer === undefined) {
    throw domException(R, 'NotFoundError', 'There is no active pointer with the given id.')
  }
  return pointer
}

const POINTER_CAPTURE = {
  setPointerCapture(R: Realm, self: Platform, pointerId: number): void {
    const pointer = activePointer(R, pointerId)
    const id = idOfSelf(self)
    if (!connected(id)) {
      throw domException(R, 'InvalidStateError', 'The element is not connected.')
    }
    if (pointer.pressed) {
      enableMutationLog()
      pointer.pending = id
    }
  },
  releasePointerCapture(R: Realm, self: Platform, pointerId: number): void {
    const pointer = activePointer(R, pointerId)
    if (pointer.pending === idOfSelf(self)) {
      pointer.pending = 0
    }
  },
  hasPointerCapture: (R: Realm, self: Platform, pointerId: number) =>
    inputOf(R).pointers.get(pointerId)?.pending === idOfSelf(self),
}

function accessKeyElement(document: number, key: string): number {
  if ([...key].length !== 1) {
    return 0
  }
  return (
    (binding.querySelectorAll(document, '[accesskey]') ?? []).find((id) => {
      const assigned = (getAttributeValue(id, 'accesskey') ?? '')
        .split(/[\t\n\f\r ]+/)
        .find((token) => [...token].length === 1)
      return assigned !== undefined && assigned.toLowerCase() === key.toLowerCase()
    }) ?? 0
  )
}

export function dispatchTrustedEvent(target: object, event: object): boolean {
  const impl = Platform.unwrap(event)!
  const state = eventState(impl)
  const R = state.realm
  const init = state.init
  state.trusted = true
  if (state.type === 'keydown' && init.key === 'Escape') {
    const document = topLevelDocument(nodeId(target) === 0 ? R.document : ownerDocumentOf(nodeId(target)))
    if (fullscreenElementOf(document) !== 0) {
      fullyExitFullscreen(realmOfNode(document), document)
      return true
    }
  }
  const pointerId = POINTER_TYPES.has(state.type) && typeof init.pointerId === 'number' ? init.pointerId : undefined
  const hit = nodeId(target)
  if (pointerId !== undefined) {
    const pointer = pointerOf(R, pointerId)
    if (state.type === 'pointerdown') {
      pointer.pressed = true
    }
    processPendingCapture(R, pointerId, init)
    if (
      pointer.override !== 0 &&
      connected(pointer.override) &&
      (BOUNDARY_TRIGGERS.has(state.type) || state.type === 'pointercancel')
    ) {
      target = wrap(pointer.override)!
    }
  }
  const node = nodeId(target)
  if (node !== 0 && BOUNDARY_TRIGGERS.has(state.type)) {
    updateBoundary(
      state.type.startsWith('pointer') ? 'pointer' : 'mouse',
      inputOf(R),
      pointerId === undefined ? undefined : pointerOf(R, pointerId),
      node,
      init,
    )
  }
  if (node !== 0 && state.type === 'pointerover' && init.pointerType !== 'touch') {
    noteDesignatedElement(realmOfNode(node), ownerDocumentOf(node), node)
  }
  if (node !== 0 && state.type === 'pointerdown' && (init.button ?? 0) === 0) {
    setPointedElement('active', ownerDocumentOf(node), node)
  } else if (node !== 0 && (state.type === 'pointerup' || state.type === 'pointercancel')) {
    setPointedElement('active', ownerDocumentOf(node), 0)
  }
  if ((state.type === 'pointerdown' || state.type === 'mousedown') && node !== 0) {
    setActivated(node, false)
  } else if ((state.type === 'pointerup' || state.type === 'mouseup') && !isKeyboardActivated(node)) {
    setActivated(0, false)
  }
  notePointerFocus(false)
  if ((state.type === 'input' || state.type === 'change') && node !== 0) {
    noteUserInput(node, state.type === 'change')
  }
  if (state.type === 'keydown' && node !== 0 && !init.ctrlKey && !init.altKey && !init.metaKey) {
    noteKeyboardInput(ownerDocumentOf(node))
  }
  const global = node === 0 ? R : realmOfNode(node)
  if (
    ACTIVATION_TYPES.has(state.type) &&
    !(state.type === 'keydown' && init.key === 'Escape') &&
    !(state.type === 'pointerdown' && init.pointerType !== 'mouse') &&
    !(state.type === 'pointerup' && init.pointerType === 'mouse')
  ) {
    notifyUserActivation(global)
  }
  const isPointer = state.type === 'pointerdown' || state.type === 'pointerup'
  if (isPointer && node !== 0) {
    lightDismiss(R, node, state.type)
    lightDismissDialogs(node, state.type, Number(init.clientX ?? 0), Number(init.clientY ?? 0))
  }
  dropCancelableIfPassive(impl, target)
  const notCanceled = dispatch(R, impl, target)
  if (pointerId !== undefined && (state.type === 'pointerup' || state.type === 'pointercancel')) {
    const pointer = pointerOf(R, pointerId)
    pointer.pressed = false
    pointer.pending = 0
    processPendingCapture(R, pointerId, init)
    const hover = init.pointerType !== 'touch' && state.type === 'pointerup'
    updateBoundary('pointer', inputOf(R), pointer, hover && connected(hit) ? hit : 0, init)
  }
  if (state.type === 'keydown' && init.key === 'Escape' && notCanceled && windowFullyActive(global)) {
    if (!loseAllInterest(global, node === 0 ? R.document : ownerDocumentOf(node))) {
      processCloseWatchers(global)
    }
  }
  if (state.type === 'mousedown' && node !== 0) {
    setNavigationStart(node)
    notePointerFocus(notCanceled)
  }
  if (state.type === 'click' && notCanceled && node !== 0) {
    interestButtonActivation(global, node, init)
  }
  if (node !== 0 && (notCanceled || state.type === 'mouseup') && MOUSE_TYPES.has(state.type)) {
    pointerSelection(global, state.type, init, ownerDocumentOf(node))
  }
  const selectAction = notCanceled && node !== 0 ? selectDefaultAction(global, node, state.type, init) : 'none'
  if (selectAction !== 'none') {
    return selectAction === 'handled'
  }
  if (notCanceled && node !== 0) {
    const arrow = state.type === 'keydown' && ARROW_KEYS.has(init.key as string)
    const radio = arrow ? nextRadio(node, init.key === 'ArrowDown' || init.key === 'ArrowRight') : 0
    const accessKey =
      state.type === 'keydown' && init.altKey && !init.ctrlKey && !init.metaKey
        ? accessKeyElement(ownerDocumentOf(node), String(init.key))
        : 0
    if (accessKey !== 0 && optionAccessKey(global, accessKey)) {
      return notCanceled
    } else if (accessKey !== 0) {
      keyboardFocus(global, accessKey, { focusVisible: true })
      hooks.click(global, accessKey)
    } else if (radio !== 0) {
      keyboardFocus(global, radio, {})
      checkRadio(global, radio)
    } else if (state.type === 'keydown' && (init.key === 'ArrowDown' || init.key === 'ArrowUp')) {
      stepSelect(global, node, init.key === 'ArrowDown')
    } else if (state.type === 'keydown' && init.key === 'Tab') {
      setActivated(0, false)
      setPointedElement('active', ownerDocumentOf(node), 0)
      navigateSequentially(global, ownerDocumentOf(node), init.shiftKey === true)
    } else if (state.type === 'keydown' && init.key === ' ' && keyboardActivatable(node, true) && !isDisabled(node)) {
      setActivated(node, true)
    } else if (state.type === 'keydown' && init.key === 'Enter' && implicitSubmission(global, node)) {
      return notCanceled
    } else if (
      (state.type === 'keydown' && init.key === 'Enter' && keyboardActivatable(node, false)) ||
      (state.type === 'keyup' && init.key === ' ' && isKeyboardActivated(node))
    ) {
      hooks.click(global, node)
    }
  }
  if (
    notCanceled &&
    node !== 0 &&
    state.type === 'keydown' &&
    !init.ctrlKey &&
    !init.altKey &&
    !init.metaKey &&
    !(init.key === ' ' && keyboardActivatable(node, true))
  ) {
    keyboardScroll(global, node, String(init.key), init.shiftKey === true)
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

interface Interest {
  target: number
  gain: object | null
  lose: object | null
  suppressFocus: boolean
  explicit: boolean
}

const interests = new Map<number, Interest>()
const interestSources = new Map<number, number>()
const designated = new Map<number, number>()

function interestOf(id: number): Interest {
  let state = interests.get(id)
  if (state === undefined) {
    state = { target: 0, gain: null, lose: null, suppressFocus: false, explicit: false }
    interests.set(id, state)
  }
  return state
}

export const isInterestSource = (id: number): boolean => (interests.get(id)?.target ?? 0) !== 0

export const isInterestTarget = (id: number): boolean => interestSources.has(id)

export const interestParticipants = (): number[] => [...interestSources.keys(), ...interestSources.values()]

function isInterestInvoker(id: number): boolean {
  if (kindOf(id) !== ELEMENT_NODE) {
    return false
  }
  const name = elementLocalName(id)
  if (namespaceOf(id) === NS_SVG) {
    return name === 'a' && (getAttributeValue(id, 'href') ?? getAttributeValue(id, 'xlink:href')) !== null
  }
  if (namespaceOf(id) !== NS_HTML) {
    return false
  }
  return name === 'button'
    ? !isDisabled(id)
    : (name === 'a' || name === 'area') && getAttributeValue(id, 'href') !== null
}

const interestTarget = (id: number): number => resolveReferenceTarget(associatedElement(id, 'interestfor'))

const interestReady = (source: number, target: number): boolean =>
  isInterestInvoker(source) &&
  connected(source) &&
  fullyActive(ownerDocumentOf(source)) &&
  interestTarget(source) === target

const NORMAL_INTEREST_DELAY = { 'interest-delay-start': 500, 'interest-delay-end': 250 }

function interestDelay(id: number, property: keyof typeof NORMAL_INTEREST_DELAY): number {
  syncStates(id)
  const value = binding.computedValue(id, property) ?? 'normal'
  const milliseconds = value === 'normal' ? NORMAL_INTEREST_DELAY[property] : Number.parseFloat(value) * 1000
  return milliseconds >= 0 && milliseconds <= 2 ** 31 - 1 ? milliseconds : Number.NaN
}

function recursiveInterestSources(element: number): number[] {
  const sources: number[] = []
  const pending = [element]
  for (let current = pending.shift(); current !== undefined; current = pending.shift()) {
    for (let node = current; node !== 0 && kindOf(node) === ELEMENT_NODE; node = flatParent(node)) {
      const source = interestSources.get(node)
      if (source !== undefined && source !== element && !sources.includes(source)) {
        sources.push(source)
        pending.push(source)
      }
    }
  }
  return sources
}

function scheduleLosingInterest(R: Realm, source: number): void {
  const state = interests.get(source)
  if (state === undefined || state.target === 0) {
    return
  }
  const delay = interestDelay(source, 'interest-delay-end')
  if (Number.isNaN(delay)) {
    return
  }
  const handle = {}
  state.lose = handle
  hooks.setTimeout(
    R,
    () => {
      if (state.lose !== handle) {
        return
      }
      state.lose = null
      if (state.target !== 0 && interestReady(source, state.target)) {
        loseInterest(R, source, state.target, true, true)
      }
    },
    delay,
  )
}

export function handleInterestChange(R: Realm, element: number, show: boolean, viaFocus: boolean): void {
  if (!connected(element) || !fullyActive(ownerDocumentOf(element))) {
    return
  }
  for (let candidate = element; candidate !== 0; candidate = flatParent(candidate)) {
    if (kindOf(candidate) !== ELEMENT_NODE) {
      continue
    }
    if (!show) {
      const state = interests.get(candidate)
      if (state !== undefined) {
        state.gain = null
        if (state.target !== 0 && !state.explicit) {
          scheduleLosingInterest(R, candidate)
        }
      }
      for (const source of recursiveInterestSources(candidate)) {
        scheduleLosingInterest(R, source)
      }
      continue
    }
    for (const source of recursiveInterestSources(candidate)) {
      interestOf(source).lose = null
    }
    const state = interestOf(candidate)
    state.lose = null
    if (viaFocus && state.suppressFocus) {
      state.suppressFocus = false
      continue
    }
    if (state.target !== 0 || !isInterestInvoker(candidate)) {
      continue
    }
    const target = interestTarget(candidate)
    const delay = target === 0 ? Number.NaN : interestDelay(candidate, 'interest-delay-start')
    if (Number.isNaN(delay)) {
      continue
    }
    const handle = {}
    state.gain = handle
    hooks.setTimeout(
      R,
      () => {
        if (state.gain !== handle) {
          return
        }
        state.gain = null
        if (interestReady(candidate, target)) {
          gainInterest(R, candidate, target, false)
        }
      },
      delay,
    )
  }
}

function gainInterest(R: Realm, source: number, target: number, explicit: boolean): void {
  const state = interestOf(source)
  if (state.target === target) {
    state.lose = null
    state.explicit ||= explicit
    return
  }
  if (state.target !== 0 && (!loseInterest(R, source, state.target, true, true) || !interestReady(source, target))) {
    return
  }
  const other = interestSources.get(target)
  if (other !== undefined && (!loseInterest(R, other, target, true, true) || !interestReady(source, target))) {
    return
  }
  const init = { cancelable: true, composed: true, source: wrap(source) }
  if (!fire(R, wrap(target)!, 'interest', init, IFACE.InterestEvent) || !interestReady(source, target)) {
    return
  }
  state.target = target
  state.explicit = explicit
  interestSources.set(target, source)
  binding.setImplicitAnchor(target, source)
  noteStateChange()
  if (isHTMLElement(target) && popoverType(target) !== null && !isShowing(target)) {
    showPopover(R, target, false, source)
    if (isShowing(target)) {
      popoverState(target).shownViaInterest = true
    }
  }
}

function loseInterest(R: Realm, source: number, target: number, cancelable: boolean, hide: boolean): boolean {
  const init = { cancelable, composed: true, source: wrap(source) }
  if (!fire(R, wrap(target)!, 'loseinterest', init, IFACE.InterestEvent)) {
    return false
  }
  resetInterestState(source)
  if (hide && isHTMLElement(target) && isShowing(target) && popovers.get(target)?.shownViaInterest === true) {
    hidePopover(R, target, true, true, false, 0)
  }
  return true
}

function resetInterestState(source: number): void {
  const state = interests.get(source)
  if (state === undefined) {
    return
  }
  if (state.target !== 0) {
    interestSources.delete(state.target)
    binding.setImplicitAnchor(state.target, isShowing(state.target) ? popoverState(state.target).trigger : 0)
    noteStateChange()
  }
  state.target = 0
  state.explicit = false
  state.gain = null
  state.lose = null
}

function loseAllInterest(R: Realm, document: number): boolean {
  const active = [...interestSources].filter(([, source]) => ownerDocumentOf(source) === document).reverse()
  for (const [target, source] of active) {
    if (interestSources.get(target) === source) {
      loseInterest(R, source, target, false, true)
    }
  }
  return active.length > 0
}

export function interestAttributeChanged(id: number, name: string): void {
  if (name === 'interestfor') {
    resetInterestState(id)
  } else if (name === 'id') {
    const source = interestSources.get(id)
    if (source !== undefined) {
      resetInterestState(source)
    }
  }
}

function interestButtonAt(node: number, x: number, y: number): number {
  for (let current = node; current !== 0 && kindOf(current) === ELEMENT_NODE; current = flatParent(current)) {
    const box = isInterestInvoker(current) ? metrics(current, '::interest-button') : null
    const rect = box === null ? null : viewportRect(current, box.x, box.y, box.width, box.height)
    if (rect !== null && x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height) {
      return current
    }
  }
  return 0
}

function interestButtonActivation(R: Realm, node: number, init: Record<string, unknown>): void {
  const source = interestButtonAt(node, Number(init.clientX ?? 0), Number(init.clientY ?? 0))
  const target = source === 0 ? 0 : interestTarget(source)
  if (target !== 0 && interestReady(source, target)) {
    gainInterest(R, source, target, true)
  }
}

export function noteDesignatedElement(R: Realm, document: number, node: number): void {
  const previous = designated.get(document) ?? 0
  if (previous === node) {
    return
  }
  designated.set(document, node)
  queueMicrotask(() => {
    if (previous !== 0) {
      handleInterestChange(R, previous, false, false)
    }
    handleInterestChange(R, node, true, false)
  })
}

const INTEREST_INVOKER = {
  get_interestForElement: (_: Realm, self: Platform) => wrapOrNull(associatedElement(idOfSelf(self), 'interestfor')),
  set_interestForElement: (R: Realm, self: Platform, value: object | null) =>
    setAssociatedElement(R, idOfSelf(self), 'interestfor', value),
}

export const popoverImplementations = {
  UserActivation: USER_ACTIVATION,
  Element: POINTER_CAPTURE,
  HTMLAnchorElement: INTEREST_INVOKER,
  HTMLAreaElement: INTEREST_INVOKER,
  SVGAElement: INTEREST_INVOKER,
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
    ...INTEREST_INVOKER,
  },
  HTMLInputElement: POPOVER_TARGET,
}
