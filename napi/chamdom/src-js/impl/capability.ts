import { IFACE } from '../generated/ids.ts'
import { domException } from '../errors.ts'
import { CONNECTED, ELEMENT_NODE, KIND, NS_HTML, binding, elementLocalName, namespaceOf, read } from '../native.ts'
import type { Platform } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { ownerDocumentOf, realmOfNode, wrap } from '../wrap.ts'
import { documentState, parseURL } from './document.ts'
import { getAttributeValue } from './element.ts'
import { eventState, fire } from './events.ts'
import { hooks } from './hooks.ts'
import { idOfSelf } from './node.ts'
import { flatParent } from './popover.ts'
import { syncStates } from './states.ts'
import { kindOf } from './tree.ts'

const CAPABILITY_ELEMENTS = new Set(['camera', 'geolocation', 'install', 'microphone', 'usermedia'])
const VALID_DISPLAYS = new Set(['block', 'inline-block', 'flex', 'inline-flex'])
const BLOCKER_DELAY = 500

interface Capability {
  attached: object | null
  valid: boolean
  reason: string
  error: object | null
}

const capabilities = new Map<number, Capability>()

export const isCapabilityElement = (id: number): boolean =>
  kindOf(id) === ELEMENT_NODE && namespaceOf(id) === NS_HTML && CAPABILITY_ELEMENTS.has(elementLocalName(id))

function capabilityOf(id: number): Capability {
  let state = capabilities.get(id)
  if (state === undefined) {
    state = { attached: null, valid: false, reason: 'recently_attached', error: null }
    capabilities.set(id, state)
  }
  return state
}

const connected = (id: number): boolean => (read(id, KIND) & CONNECTED) !== 0

function styleInvalid(id: number): boolean {
  syncStates(id)
  if (!VALID_DISPLAYS.has(binding.computedValue(id, 'display') ?? '')) {
    return true
  }
  for (let node = flatParent(id); node !== 0 && kindOf(node) === ELEMENT_NODE; node = flatParent(node)) {
    if ((binding.computedValue(node, 'mask-image') ?? 'none') !== 'none') {
      return true
    }
  }
  return false
}

function invalidReason(id: number): string {
  const document = ownerDocumentOf(id)
  if (elementLocalName(id) === 'install' && documentState(document).sandbox !== undefined) {
    return 'illegal_sandbox'
  }
  if (elementLocalName(id) === 'install' && realmOfNode(document).frame !== undefined) {
    return 'illegal_subframe'
  }
  if (!connected(id)) {
    return 'unsuccessful_registration'
  }
  if (capabilities.get(id)?.attached !== null) {
    return 'recently_attached'
  }
  return styleInvalid(id) ? 'style_invalid' : ''
}

function maybeDispatchValidationChange(R: Realm, id: number): void {
  const state = capabilityOf(id)
  const reason = invalidReason(id)
  if (reason === state.reason && (reason === '') === state.valid) {
    return
  }
  state.reason = reason
  state.valid = reason === ''
  fire(R, wrap(id)!, 'validationstatuschange')
}

export function capabilityConnected(id: number): void {
  if (!isCapabilityElement(id) || !connected(id)) {
    return
  }
  const R = realmOfNode(id)
  const state = capabilityOf(id)
  const handle = {}
  state.attached = handle
  hooks.setTimeout(R, () => maybeDispatchValidationChange(R, id), 0)
  hooks.setTimeout(
    R,
    () => {
      if (state.attached !== handle) {
        return
      }
      state.attached = null
      maybeDispatchValidationChange(R, id)
    },
    BLOCKER_DELAY,
  )
}

export function forgetCapabilities(ids: Iterable<number>): void {
  if (capabilities.size === 0) {
    return
  }
  for (const id of ids) {
    capabilities.delete(id)
  }
}

const parsesAsURL = (document: number, value: string | null): boolean =>
  value !== null && value.trim() !== '' && parseURL(document, value) !== null

export function capabilityActivation(R: Realm, id: number, event: Platform): void {
  if (!isCapabilityElement(id)) {
    return
  }
  const trusted = eventState(event).trusted
  if (elementLocalName(id) === 'usermedia') {
    capabilityOf(id).error = trusted
      ? domException(R, 'NotSupportedError', 'Media capture is not supported.')
      : domException(R, 'InvalidStateError', 'The element was not activated by the user.')
    fire(R, wrap(id)!, 'error')
    return
  }
  if (elementLocalName(id) !== 'install' || !trusted || invalidReason(id) !== '') {
    return
  }
  const document = ownerDocumentOf(id)
  const manifest = getAttributeValue(id, 'manifest')
  const manifestId = getAttributeValue(id, 'manifestid')
  if (!parsesAsURL(document, manifest) || (manifestId !== null && !parsesAsURL(document, manifestId))) {
    fire(R, wrap(id)!, 'installresult', { result: 'invalid-data' }, IFACE.InstallResultEvent)
  }
}

const CAPABILITY_ELEMENT = {
  get_isValid: (_: Realm, self: Platform) => invalidReason(idOfSelf(self)) === '',
  get_invalidReason: (_: Realm, self: Platform) => invalidReason(idOfSelf(self)),
}

export const capabilityImplementations = {
  HTMLCameraElement: CAPABILITY_ELEMENT,
  HTMLGeolocationElement: CAPABILITY_ELEMENT,
  HTMLInstallElement: CAPABILITY_ELEMENT,
  HTMLMicrophoneElement: CAPABILITY_ELEMENT,
  HTMLUserMediaElement: {
    ...CAPABILITY_ELEMENT,
    setConstraints: (): void => {},
    get_error: (_: Realm, self: Platform) => capabilities.get(idOfSelf(self))?.error ?? null,
  },
}
