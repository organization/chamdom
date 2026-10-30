import { ATTRIBUTES, IFACE } from '../generated/ids.ts'
import { domException } from '../errors.ts'
import { NodeImpl, StateImpl } from '../objects.ts'
import { Platform, create } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { nodeId, wrap } from '../wrap.ts'
import { internalsError, isFormAssociatedCustomElement, isPrecustomizedOrCustom } from './custom-elements.ts'
import { formOwner, labelsList, setSubmissionValue } from './forms.ts'
import { hooks } from './hooks.ts'
import { idOfSelf } from './node.ts'
import { shadowHost } from './shadow.ts'
import { rootOf } from './tree.ts'

interface InternalsState {
  element: object
  values: Map<string, string>
  elements: Map<string, WeakRef<object>[]>
  cached: Map<string, readonly object[]>
}

class ElementInternalsImpl extends StateImpl<InternalsState> {}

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
    ariaMembers[`get_${name}`] = (R: Realm, self: Platform): readonly object[] | null => {
      const { cached } = state(self)
      const elements = associatedElements(self, name)
      if (elements === null) {
        cached.delete(name)
        return null
      }
      const previous = cached.get(name)
      if (
        previous !== undefined &&
        previous.length === elements.length &&
        previous.every((item, index) => item === elements[index])
      ) {
        return previous
      }
      const frozen = Object.freeze(R.intrinsics.Array.from(elements))
      cached.set(name, frozen)
      return frozen
    }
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
  get_shadowRoot(_: Realm, self: Platform): object | null {
    const root = hooks.shadowRootOf(targetOf(self))
    return root !== 0 && extraOf(root).availableToInternals === true ? wrap(root) : null
  },
  get_form: (R: Realm, self: Platform) => wrap(formOwner(formAssociatedTarget(R, self))),
  get_labels: (R: Realm, self: Platform) => labelsList(R, formAssociatedTarget(R, self)),
  setFormValue: (R: Realm, self: Platform, value: string | object | null) =>
    setSubmissionValue(formAssociatedTarget(R, self), value),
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

export const elementInternalsImplementations = { ElementInternals, HTMLElement }
