import { END, IFACE } from '../generated/ids.ts'
import { check, domException, typeError } from '../errors.ts'
import {
  CONNECTED,
  ELEMENT_NODE,
  KIND,
  NOT_DEFINED,
  touchAttributes,
  NS_HTML,
  binding,
  elementLocalName,
  namespaceOf,
  read,
  write,
} from '../native.ts'
import { NodeImpl, StateImpl } from '../objects.ts'
import { Platform, create } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { documentRealms, elementInterfaces, ownerDocumentOf, realmOfNode, registerWrapper, wrap } from '../wrap.ts'
import { attributeList } from './element.ts'
import { reportException } from './events.ts'
import { hooks } from './hooks.ts'
import { HTML_ELEMENT_INTERFACES, htmlInterface, isValidCustomElementName } from './html-elements.ts'
import { enableMutationLog } from './observers.ts'
import { firstChildOf, following, kindOf, parentOf } from './tree.ts'

type Callback = Function | null

interface Definition {
  name: string
  localName: string
  constructor: Function
  observedAttributes: string[]
  callbacks: Record<string, Callback>
  constructionStack: (number | typeof ALREADY_CONSTRUCTED)[]
  formAssociated: boolean
  disableInternals: boolean
  disableShadow: boolean
  registry: RegistryState
}

interface RegistryState {
  realm: Realm
  definitions: Definition[]
  running: boolean
  whenDefined: Map<string, { promise: Promise<unknown>; resolve: (value: unknown) => void }>
}

class CustomElementRegistryImpl extends StateImpl<RegistryState> {}

const ALREADY_CONSTRUCTED = Symbol('already constructed')

type Reaction = { type: 'upgrade'; definition: Definition } | { type: 'callback'; callback: Function; args: unknown[] }

interface ElementState {
  state: 'undefined' | 'failed' | 'uncustomized' | 'precustomized' | 'custom'
  definition: Definition | null
  is: string | null
  reactions: Reaction[]
}

const elementStates = new Map<number, ElementState>()
const registries = new Map<Realm, CustomElementRegistryImpl>()
const reactionsStack: (number[] | null)[] = []
const backupQueue: number[] = []
let processingBackup = false
let anyDefinitions = false

const isConnected = (id: number): boolean => (read(id, KIND) & CONNECTED) !== 0

function elementState(id: number): ElementState {
  let state = elementStates.get(id)
  if (state === undefined) {
    const undefinedState = (read(id, KIND) & NOT_DEFINED) !== 0
    state = {
      state: undefinedState ? 'undefined' : 'uncustomized',
      definition: null,
      is: undefinedState && namespaceOf(id) === NS_HTML ? binding.getAttributeNs(id, null, 'is') : null,
      reactions: [],
    }
    elementStates.set(id, state)
  }
  return state
}

const setDefined = (id: number, defined: boolean): void => {
  const kind = read(id, KIND)
  write(id, KIND, defined ? kind & ~NOT_DEFINED : kind | NOT_DEFINED)
  touchAttributes()
}

export const isCustom = (id: number): boolean => elementStates.get(id)?.state === 'custom'

export function registryFor(R: Realm): CustomElementRegistryImpl {
  let registry = registries.get(R)
  if (registry === undefined) {
    registry = Platform.unwrap(
      create(R, IFACE.CustomElementRegistry, CustomElementRegistryImpl, [
        { realm: R, definitions: [], running: false, whenDefined: new Map() },
      ]),
    ) as CustomElementRegistryImpl
    registries.set(R, registry)
  }
  return registry
}

const registryState = (self: Platform): RegistryState => StateImpl.state(self as CustomElementRegistryImpl)

function lookUp(document: number, namespaceHTML: boolean, localName: string, is: string | null): Definition | null {
  if (!namespaceHTML || !anyDefinitions) {
    return null
  }
  const R = documentRealms[document]
  const registry = R?.document === document ? registries.get(R) : undefined
  if (registry === undefined) {
    return null
  }
  const definitions = registryState(registry).definitions
  return (
    definitions.find((definition) => definition.name === localName && definition.localName === localName) ??
    definitions.find((definition) => definition.name === is && definition.localName === localName) ??
    null
  )
}

export const cePush = (): void => {
  reactionsStack.push(null)
}

export const cePop = (): void => {
  const queue = reactionsStack.pop()
  if (queue !== null && queue !== undefined) {
    invokeReactions(queue)
  }
}

function enqueueElement(id: number): void {
  if (reactionsStack.length === 0) {
    backupQueue.push(id)
    if (processingBackup) {
      return
    }
    processingBackup = true
    queueMicrotask(() => {
      invokeReactions(backupQueue)
      processingBackup = false
    })
    return
  }
  const top = reactionsStack.length - 1
  ;(reactionsStack[top] ??= []).push(id)
}

function enqueueCallback(id: number, name: string, args: unknown[]): void {
  const state = elementState(id)
  const definition = state.definition
  if (definition === null) {
    return
  }
  let callback = definition.callbacks[name] ?? null
  if (name === 'connectedMoveCallback' && callback === null) {
    const disconnected = definition.callbacks.disconnectedCallback
    const connected = definition.callbacks.connectedCallback
    if (disconnected === null && connected === null) {
      return
    }
    callback = function (this: unknown) {
      if (disconnected !== null) {
        Reflect.apply(disconnected, this, [])
      }
      if (connected !== null) {
        Reflect.apply(connected, this, [])
      }
    }
  }
  if (callback === null) {
    return
  }
  if (name === 'attributeChangedCallback' && !definition.observedAttributes.includes(args[0] as string)) {
    return
  }
  state.reactions.push({ type: 'callback', callback, args })
  enqueueElement(id)
}

function enqueueUpgrade(id: number, definition: Definition): void {
  elementState(id).reactions.push({ type: 'upgrade', definition })
  enqueueElement(id)
}

function invokeReactions(queue: number[]): void {
  while (queue.length > 0) {
    const id = queue.shift()!
    const state = elementState(id)
    while (state.reactions.length > 0) {
      const reaction = state.reactions.shift()!
      if (reaction.type === 'upgrade') {
        try {
          upgrade(reaction.definition, id)
        } catch (error) {
          reportException(reaction.definition.registry.realm, error)
        }
      } else {
        try {
          Reflect.apply(reaction.callback, wrap(id), reaction.args)
        } catch (error) {
          reportException(realmOfNode(id), error)
        }
      }
    }
  }
}

function upgrade(definition: Definition, id: number): void {
  const state = elementState(id)
  if (state.state !== 'undefined' && state.state !== 'uncustomized') {
    return
  }
  state.definition = definition
  state.state = 'failed'
  for (const attribute of attributeList(id)) {
    enqueueCallback(id, 'attributeChangedCallback', [attribute.localName, null, attribute.value, attribute.namespace])
  }
  if (isConnected(id)) {
    enqueueCallback(id, 'connectedCallback', [])
  }
  definition.constructionStack.push(id)
  try {
    if (definition.disableShadow && hooks.shadowRootOf(id) !== 0) {
      throw domException(
        definition.registry.realm,
        'NotSupportedError',
        'The element has a shadow root but its definition disables shadow roots.',
      )
    }
    state.state = 'precustomized'
    const result = Reflect.construct(definition.constructor, [])
    if (result !== wrap(id)) {
      throw typeError(
        definition.registry.realm,
        'The custom element constructor did not produce the element being upgraded.',
      )
    }
  } catch (error) {
    state.definition = null
    state.reactions.length = 0
    throw error
  } finally {
    definition.constructionStack.pop()
  }
  state.state = 'custom'
  setDefined(id, true)
}

export function tryUpgrade(id: number): void {
  if (kindOf(id) !== ELEMENT_NODE) {
    return
  }
  const state = elementState(id)
  const definition = lookUp(ownerDocumentOf(id), namespaceOf(id) === NS_HTML, elementLocalName(id), state.is)
  if (definition !== null) {
    enqueueUpgrade(id, definition)
  }
}

export function cloned(_R: Realm, source: number, copy: number, deep: boolean): void {
  if (!anyDefinitions) {
    return
  }
  const document = ownerDocumentOf(copy)
  for (
    let a = source, b = copy;
    a !== 0 && b !== 0;
    a = deep ? following(a, source) : 0, b = deep ? following(b, copy) : 0
  ) {
    if (kindOf(b) !== ELEMENT_NODE || namespaceOf(b) !== NS_HTML) {
      continue
    }
    const is = elementStates.get(a)?.is ?? elementState(a).is
    const definition = lookUp(document, true, elementLocalName(b), is)
    const state = elementState(b)
    state.is = is
    if (definition !== null) {
      state.state = 'undefined'
      setDefined(b, false)
      enqueueUpgrade(b, definition)
    }
  }
}

function* shadowIncludingInclusiveDescendants(node: number): Generator<number> {
  const shadows = hooks.anyShadowRoots()
  for (let id = node; id !== 0; id = following(id, node)) {
    yield id
    const shadow = shadows && kindOf(id) === ELEMENT_NODE ? hooks.shadowRootOf(id) : 0
    if (shadow !== 0) {
      yield* shadowIncludingInclusiveDescendants(shadow)
    }
  }
}

export function parsed(root: number): void {
  if (!anyDefinitions) {
    return
  }
  for (const id of shadowIncludingInclusiveDescendants(root)) {
    if (id !== root) {
      tryUpgrade(id)
    }
  }
}

export function connected(node: number): void {
  if (!anyDefinitions || !isConnected(node)) {
    return
  }
  for (const id of shadowIncludingInclusiveDescendants(node)) {
    if (kindOf(id) !== ELEMENT_NODE) {
      continue
    }
    if (isCustom(id)) {
      enqueueCallback(id, 'connectedCallback', [])
    } else {
      tryUpgrade(id)
    }
  }
}

export function disconnected(node: number): void {
  if (!anyDefinitions) {
    return
  }
  for (const id of shadowIncludingInclusiveDescendants(node)) {
    if (kindOf(id) === ELEMENT_NODE && isCustom(id)) {
      enqueueCallback(id, 'disconnectedCallback', [])
    }
  }
}

export function moved(node: number): void {
  if (!anyDefinitions) {
    return
  }
  for (const id of shadowIncludingInclusiveDescendants(node)) {
    if (kindOf(id) === ELEMENT_NODE && isCustom(id)) {
      enqueueCallback(id, 'connectedMoveCallback', [])
    }
  }
}

export function adopted(node: number, oldDocument: number): void {
  if (!anyDefinitions) {
    return
  }
  const newDocument = ownerDocumentOf(node)
  for (const id of shadowIncludingInclusiveDescendants(node)) {
    if (kindOf(id) === ELEMENT_NODE && isCustom(id)) {
      enqueueCallback(id, 'adoptedCallback', [wrap(oldDocument), wrap(newDocument)])
    }
  }
}

export function attributeChanged(
  id: number,
  localName: string,
  namespace: string | null,
  oldValue: string | null,
  value: string | null,
): void {
  if (isCustom(id)) {
    enqueueCallback(id, 'attributeChangedCallback', [localName, oldValue, value, namespace])
  }
}

export function createElement(
  R: Realm,
  document: number,
  localName: string,
  is: string | null,
  synchronous: boolean,
  created = 0,
): object {
  const definition = lookUp(document, true, localName, is)
  if (definition !== null && definition.name === definition.localName && synchronous) {
    const prefix = created === 0 ? null : binding.prefix(created)
    try {
      const result = Reflect.construct(definition.constructor, []) as object
      const id = nodeIdOf(result)
      if (id === 0 || !isHTMLElementObject(result)) {
        throw typeError(R, 'The custom element constructor did not return an HTMLElement.')
      }
      if (
        binding.attributes(id).length > 0 ||
        firstChildOf(id) !== 0 ||
        parentOf(id) !== 0 ||
        ownerDocumentOf(id) !== document ||
        elementLocalName(id) !== localName
      ) {
        throw domException(R, 'NotSupportedError', 'The custom element constructor produced an invalid element.')
      }
      if (prefix !== null) {
        binding.setPrefix(id, prefix)
      }
      return result
    } catch (error) {
      reportException(R, error)
      const id = created || check(R, binding.createElement(document, localName))
      const state = elementState(id)
      state.state = 'failed'
      elementInterfaces[id] = IFACE.HTMLUnknownElement
      return wrap(id)!
    }
  }
  const id = created || check(R, binding.createElement(document, localName))
  if (is !== null) {
    const state = elementState(id)
    state.is = is
    state.state = 'undefined'
    setDefined(id, false)
    binding.setIsValue(id, is)
  }
  if (definition !== null) {
    if (synchronous) {
      try {
        upgrade(definition, id)
      } catch (error) {
        reportException(R, error)
      }
    } else {
      enqueueUpgrade(id, definition)
    }
  }
  return wrap(id)!
}

export const elementCreated = (R: Realm, id: number, is: string | null): object =>
  namespaceOf(id) === NS_HTML ? createElement(R, ownerDocumentOf(id), elementLocalName(id), is, true, id) : wrap(id)!

const nodeIdOf = (value: object): number => {
  const target = Platform.unwrap(value)
  return target !== null && NodeImpl.isNode(target) ? NodeImpl.id(target) : 0
}

const isHTMLElementObject = (value: object): boolean => {
  const target = Platform.unwrap(value)
  if (target === null) {
    return false
  }
  const iface = Platform.iface(target)
  return (
    iface >= IFACE.HTMLElement &&
    iface < END[IFACE.HTMLElement] &&
    namespaceOf(NodeImpl.id(target as NodeImpl)) === NS_HTML
  )
}

export function htmlConstructor(R: Realm, newTarget: Function, iface: number): object {
  const registry = registries.get(R)
  const definition =
    registry === undefined
      ? undefined
      : registryState(registry).definitions.find((item) => item.constructor === newTarget)
  if (definition === undefined) {
    throw typeError(R, 'Illegal constructor')
  }
  let isValue: string | null = null
  if (definition.localName === definition.name) {
    if (iface !== IFACE.HTMLElement) {
      throw typeError(R, 'Illegal constructor: autonomous custom elements must extend HTMLElement.')
    }
  } else {
    if (htmlInterface(definition.localName) !== iface) {
      throw typeError(R, `Illegal constructor: ${definition.localName} does not use this interface.`)
    }
    isValue = definition.name
  }
  let prototype = R.intrinsics.Reflect.get(newTarget, 'prototype') as unknown
  if (typeof prototype !== 'object' || prototype === null) {
    prototype = R.classes[iface].prototype
  }
  if (definition.constructionStack.length === 0) {
    const id = check(R, binding.createElement(R.document, definition.localName))
    const object = create(R, iface, NodeImpl, [id])
    Object.setPrototypeOf(object, prototype as object)
    registerWrapper(id, object)
    const state = elementState(id)
    state.state = 'custom'
    state.definition = definition
    state.is = isValue
    setDefined(id, true)
    if (isValue !== null) {
      binding.setIsValue(id, isValue)
    }
    return object
  }
  const entry = definition.constructionStack[definition.constructionStack.length - 1]
  if (entry === ALREADY_CONSTRUCTED) {
    throw typeError(R, 'This element has already been constructed.')
  }
  const object = wrap(entry)!
  Object.setPrototypeOf(object, prototype as object)
  definition.constructionStack[definition.constructionStack.length - 1] = ALREADY_CONSTRUCTED
  return object
}

function isConstructor(value: unknown): boolean {
  if (typeof value !== 'function') {
    return false
  }
  const probe: object = new Proxy(value, {
    construct() {
      return probe
    },
  })
  try {
    Reflect.construct(probe as Function, [])
    return true
  } catch {
    return false
  }
}

const asFunction = (R: Realm, value: unknown, name: string): Function | null => {
  if (value === undefined) {
    return null
  }
  if (typeof value !== 'function') {
    throw typeError(R, `${name} is not a function.`)
  }
  return value
}

const toStrings = (R: Realm, value: unknown, name: string): string[] => {
  if (value === undefined) {
    return []
  }
  if (
    typeof value !== 'object' ||
    value === null ||
    typeof (value as Iterable<unknown>)[Symbol.iterator] !== 'function'
  ) {
    throw typeError(R, `${name} is not iterable.`)
  }
  return R.intrinsics.Array.from(value as Iterable<unknown>, (item) => `${item as string}`)
}

export const CustomElementRegistry = {
  define(R: Realm, self: Platform, name: string, constructor: Function, options: { extends?: string }): void {
    const registry = registryState(self)
    if (!isConstructor(constructor)) {
      throw typeError(R, 'The constructor is not a constructor.')
    }
    if (!isValidCustomElementName(name)) {
      throw domException(R, 'SyntaxError', `'${name}' is not a valid custom element name.`)
    }
    if (registry.definitions.some((definition) => definition.name === name)) {
      throw domException(R, 'NotSupportedError', `'${name}' has already been defined as a custom element.`)
    }
    if (registry.definitions.some((definition) => definition.constructor === constructor)) {
      throw domException(R, 'NotSupportedError', 'This constructor has already been used with this registry.')
    }
    let localName = name
    const extendsName = options.extends ?? null
    if (extendsName !== null) {
      if (isValidCustomElementName(extendsName)) {
        throw domException(R, 'NotSupportedError', `'${extendsName}' is a custom element name and cannot be extended.`)
      }
      if (htmlInterface(extendsName) === IFACE.HTMLUnknownElement) {
        throw domException(R, 'NotSupportedError', `'${extendsName}' is not an HTML element.`)
      }
      localName = extendsName
    }
    if (registry.running) {
      throw domException(R, 'NotSupportedError', 'Another custom element definition is running.')
    }
    registry.running = true
    const callbacks: Record<string, Callback> = {
      connectedCallback: null,
      disconnectedCallback: null,
      connectedMoveCallback: null,
      adoptedCallback: null,
      attributeChangedCallback: null,
    }
    let observedAttributes: string[] = []
    let disabledFeatures: string[] = []
    let formAssociated = false
    try {
      const prototype = R.intrinsics.Reflect.get(constructor, 'prototype') as unknown
      if (typeof prototype !== 'object' || prototype === null) {
        throw typeError(R, "The constructor's prototype is not an object.")
      }
      for (const callbackName of Object.keys(callbacks)) {
        callbacks[callbackName] = asFunction(R, R.intrinsics.Reflect.get(prototype, callbackName), callbackName)
      }
      if (callbacks.attributeChangedCallback !== null) {
        observedAttributes = toStrings(
          R,
          R.intrinsics.Reflect.get(constructor, 'observedAttributes'),
          'observedAttributes',
        )
      }
      disabledFeatures = toStrings(R, R.intrinsics.Reflect.get(constructor, 'disabledFeatures'), 'disabledFeatures')
      formAssociated = Boolean(R.intrinsics.Reflect.get(constructor, 'formAssociated'))
      if (formAssociated) {
        for (const callbackName of [
          'formAssociatedCallback',
          'formResetCallback',
          'formDisabledCallback',
          'formStateRestoreCallback',
        ]) {
          callbacks[callbackName] = asFunction(R, R.intrinsics.Reflect.get(prototype, callbackName), callbackName)
        }
      }
    } finally {
      registry.running = false
    }
    const definition: Definition = {
      name,
      localName,
      constructor,
      observedAttributes,
      callbacks,
      constructionStack: [],
      formAssociated,
      disableInternals: disabledFeatures.includes('internals'),
      disableShadow: disabledFeatures.includes('shadow'),
      registry,
    }
    registry.definitions.push(definition)
    anyDefinitions = true
    enableMutationLog()
    const document = registry.realm.document
    for (const id of shadowIncludingInclusiveDescendants(document)) {
      if (kindOf(id) !== ELEMENT_NODE || namespaceOf(id) !== NS_HTML || elementLocalName(id) !== localName) {
        continue
      }
      if (name !== localName && elementState(id).is !== name) {
        continue
      }
      enqueueUpgrade(id, definition)
    }
    const pending = registry.whenDefined.get(name)
    if (pending !== undefined) {
      pending.resolve(constructor)
      registry.whenDefined.delete(name)
    }
  },
  get(_: Realm, self: Platform, name: string): Function | undefined {
    return registryState(self).definitions.find((definition) => definition.name === name)?.constructor
  },
  getName(_: Realm, self: Platform, constructor: Function): string | null {
    return registryState(self).definitions.find((definition) => definition.constructor === constructor)?.name ?? null
  },
  whenDefined(R: Realm, self: Platform, name: string): Promise<unknown> {
    if (!isValidCustomElementName(name)) {
      return R.intrinsics.Promise.reject(
        domException(R, 'SyntaxError', `'${name}' is not a valid custom element name.`),
      )
    }
    const registry = registryState(self)
    const definition = registry.definitions.find((item) => item.name === name)
    if (definition !== undefined) {
      return R.intrinsics.Promise.resolve(definition.constructor)
    }
    let pending = registry.whenDefined.get(name)
    if (pending === undefined) {
      let resolve!: (value: unknown) => void
      const promise = new R.intrinsics.Promise((fulfill) => {
        resolve = fulfill
      })
      pending = { promise, resolve }
      registry.whenDefined.set(name, pending)
    }
    return pending.promise
  },
  upgrade(_: Realm, __: Platform, root: object): void {
    for (const id of shadowIncludingInclusiveDescendants(nodeIdOf(root))) {
      tryUpgrade(id)
    }
  },
}

export const customElementsGetter = (R: Realm): object => registryFor(R)

export { HTML_ELEMENT_INTERFACES }

export function forgetNodes(ids: Uint32Array): void {
  if (elementStates.size === 0) {
    return
  }
  for (const id of ids) {
    elementStates.delete(id)
  }
}

export function internalsError(id: number): string | null {
  const state = elementState(id)
  if (state.is !== null) {
    return 'Customized built-in elements cannot attach internals.'
  }
  const definition = lookUp(ownerDocumentOf(id), namespaceOf(id) === NS_HTML, elementLocalName(id), null)
  if (definition === null) {
    return 'The element is not a custom element.'
  }
  if (definition.disableInternals) {
    return 'The custom element definition disables internals.'
  }
  if (state.state !== 'precustomized' && state.state !== 'custom') {
    return 'The custom element has not been constructed yet.'
  }
  return null
}

export const isPrecustomizedOrCustom = (id: number): boolean => {
  const state = elementStates.get(id)?.state
  return state === 'precustomized' || state === 'custom'
}

export function* formAssociatedCustomElements(): Generator<number> {
  for (const [id, state] of elementStates) {
    if (state.state === 'custom' && state.definition?.formAssociated === true) {
      yield id
    }
  }
}

export const isFormAssociatedCustomElement = (id: number): boolean => {
  const state = elementStates.get(id)
  return state !== undefined && state.state === 'custom' && state.definition?.formAssociated === true
}
