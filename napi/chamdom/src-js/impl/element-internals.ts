import { ATTRIBUTES, IFACE } from '../generated/ids.ts'
import { domException } from '../errors.ts'
import { binding } from '../native.ts'
import { NodeImpl, StateImpl } from '../objects.ts'
import { Platform, create } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { nodeId, wrap } from '../wrap.ts'
import { cachedFrozenArray } from './aria.ts'
import { internalsError, isFormAssociatedCustomElement, isPrecustomizedOrCustom } from './custom-elements.ts'
import { checkValidity, elementValidationMessage, isCandidateForValidation, setElementValidity } from './validation.ts'
import { formOwner, labelsList, validityStateOf } from './forms.ts'
import { setSubmissionValue } from './submission.ts'
import { hooks } from './hooks.ts'
import { idOfSelf } from './node.ts'
import { shadowHost, shadowInfo } from './shadow.ts'
import { parentOf, rootOf } from './tree.ts'

interface InternalsState {
  element: object
  validity?: object
  states?: object
  values: Map<string, string>
  elements: Map<string, WeakRef<object>[]>
  cached: Map<string, readonly object[]>
}

class ElementInternalsImpl extends StateImpl<InternalsState> {}

class CustomStateSetImpl extends StateImpl<{ element: number; states: Set<string> }> {}

const customStates = (self: Platform) => StateImpl.state(self as CustomStateSetImpl)

function updateStates<T>(self: Platform, change: (states: Set<string>) => T): T {
  const { element, states } = customStates(self)
  const result = change(states)
  binding.setCustomStates(element, [...states])
  return result
}

const CustomStateSet = {
  backingSet: (_: Realm, self: Platform) => customStates(self).states,
  values: (_: Realm, self: Platform) => [...customStates(self).states],
  add: (_: Realm, self: Platform, value: string) => updateStates(self, (states) => states.add(value) && self),
  delete: (_: Realm, self: Platform, value: string) => updateStates(self, (states) => states.delete(value)),
  clear: (_: Realm, self: Platform) => updateStates(self, (states) => states.clear()),
}

const state = (self: Platform): InternalsState => StateImpl.state(self as ElementInternalsImpl)

const targetOf = (self: Platform): number => nodeId(state(self).element)

const extraOf = (id: number) => NodeImpl.extra(Platform.unwrap(wrap(id)!) as NodeImpl)

function formAssociatedTarget(R: Realm, self: Platform): number {
  const id = targetOf(self)
  if (!isFormAssociatedCustomElement(id)) {
    throw domException(R, 'NotSupportedError', 'The target element is not a form-associated custom element.')
  }
  return id
}

function shadowIncludingRoot(id: number): number {
  let root = rootOf(id)
  for (let host = shadowHost(root); host !== 0; host = shadowHost(root)) {
    root = rootOf(host)
  }
  return root
}

function associatedElements(self: Platform, name: string): object[] | null {
  const explicit = state(self).elements.get(name)
  if (explicit === undefined) {
    return null
  }
  const root = shadowIncludingRoot(targetOf(self))
  const result: object[] = []
  for (const reference of explicit) {
    const candidate = reference.deref()
    if (candidate !== undefined && shadowIncludingRoot(nodeId(candidate)) === root) {
      result.push(candidate)
    }
  }
  return result
}

function internalsOf(id: number): Platform | undefined {
  const internals = isPrecustomizedOrCustom(id) ? extraOf(id).internals : undefined
  return internals === undefined ? undefined : Platform.unwrap(internals as object)!
}

export function internalsValue(id: number, name: string): string | null {
  const internals = internalsOf(id)
  return internals === undefined ? null : (state(internals).values.get(name) ?? null)
}

export function internalsElements(id: number, name: string): number[] | null {
  const internals = internalsOf(id)
  return internals === undefined ? null : (associatedElements(internals, name)?.map(nodeId) ?? null)
}

const ariaMembers: Record<string, unknown> = {}

for (const name of ATTRIBUTES.ElementInternals ?? []) {
  if (name.endsWith('Elements')) {
    ariaMembers[`get_${name}`] = (R: Realm, self: Platform): readonly object[] | null =>
      cachedFrozenArray(R, state(self).cached, name, associatedElements(self, name))
    ariaMembers[`set_${name}`] = (_: Realm, self: Platform, value: readonly object[] | null): void => {
      if (value === null) {
        state(self).elements.delete(name)
      } else {
        state(self).elements.set(
          name,
          value.map((item) => new WeakRef(item)),
        )
      }
    }
  } else if (name.endsWith('Element')) {
    ariaMembers[`get_${name}`] = (_: Realm, self: Platform): object | null =>
      associatedElements(self, name)?.[0] ?? null
    ariaMembers[`set_${name}`] = (_: Realm, self: Platform, value: object | null): void => {
      if (value === null) {
        state(self).elements.delete(name)
      } else {
        state(self).elements.set(name, [new WeakRef(value)])
      }
    }
  } else if (name === 'role' || name.startsWith('aria')) {
    ariaMembers[`get_${name}`] = (_: Realm, self: Platform): string | null => state(self).values.get(name) ?? null
    ariaMembers[`set_${name}`] = (_: Realm, self: Platform, value: string | null): void => {
      if (value === null) {
        state(self).values.delete(name)
      } else {
        state(self).values.set(name, value)
      }
    }
  }
}

const ElementInternals = {
  ...ariaMembers,
  get_states(R: Realm, self: Platform): object {
    return (state(self).states ??= create(R, IFACE.CustomStateSet, CustomStateSetImpl, [
      { element: targetOf(self), states: new Set() },
    ]))
  },
  get_shadowRoot(_: Realm, self: Platform): object | null {
    const root = hooks.shadowRootOf(targetOf(self))
    return root !== 0 && (extraOf(root).availableToInternals === true || shadowInfo(root).declarative)
      ? wrap(root)
      : null
  },
  get_form: (R: Realm, self: Platform) => wrap(formOwner(formAssociatedTarget(R, self))),
  get_labels: (R: Realm, self: Platform) => labelsList(R, formAssociatedTarget(R, self)),
  setFormValue: (R: Realm, self: Platform, value: string | object | null) =>
    setSubmissionValue(formAssociatedTarget(R, self), value),
  setValidity(
    R: Realm,
    self: Platform,
    flags: Parameters<typeof setElementValidity>[2],
    message?: string,
    anchor?: object,
  ): void {
    const id = formAssociatedTarget(R, self)
    setElementValidity(R, id, flags, message)
    if (anchor !== undefined && !isShadowIncludingInclusiveAncestor(id, nodeId(anchor))) {
      throw domException(R, 'NotFoundError', 'The anchor is not a shadow-including descendant of the element.')
    }
  },
  get_willValidate: (R: Realm, self: Platform) => isCandidateForValidation(formAssociatedTarget(R, self)),
  get_validity(R: Realm, self: Platform): object {
    const id = formAssociatedTarget(R, self)
    return (state(self).validity ??= validityStateOf(R, id, state(self).element))
  },
  get_validationMessage: (R: Realm, self: Platform) => elementValidationMessage(formAssociatedTarget(R, self)),
  checkValidity: (R: Realm, self: Platform) => checkValidity(R, formAssociatedTarget(R, self)),
  reportValidity: (R: Realm, self: Platform) => checkValidity(R, formAssociatedTarget(R, self)),
}

function isShadowIncludingInclusiveAncestor(ancestor: number, node: number): boolean {
  for (let current = node; current !== 0; current = parentOf(current) || shadowHost(current)) {
    if (current === ancestor) {
      return true
    }
  }
  return false
}

const HTMLElement = {
  attachInternals(R: Realm, self: Platform): object {
    const id = idOfSelf(self)
    const error = internalsError(id)
    if (error !== null) {
      throw domException(R, 'NotSupportedError', error)
    }
    const extra = NodeImpl.extra(self as NodeImpl)
    if (extra.internals !== undefined) {
      throw domException(R, 'NotSupportedError', 'The element already has attached internals.')
    }
    extra.internals = create(R, IFACE.ElementInternals, ElementInternalsImpl, [
      { element: wrap(id)!, values: new Map(), elements: new Map(), cached: new Map() },
    ])
    return extra.internals as object
  },
}

hooks.afterShadowAttached = (_R, root) => {
  if (isPrecustomizedOrCustom(shadowHost(root))) {
    extraOf(root).availableToInternals = true
  }
}

export const elementInternalsImplementations = { ElementInternals, CustomStateSet, HTMLElement }
