import { IFACE } from '../generated/ids.ts'
import { binding } from '../native.ts'
import { type AttrState, NodeImpl } from '../objects.ts'
import { type Platform, create } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { tie, wrap } from '../wrap.ts'
import { mutations } from './mutations.ts'

export const isAttr = (self: Platform): boolean => NodeImpl.id(self as NodeImpl) === 0

export const attrState = (self: Platform): AttrState => NodeImpl.extra(self as NodeImpl).attr!

export function attrValue(self: Platform): string {
  const state = attrState(self)
  if (state.element === 0) {
    return state.value
  }
  return binding.getAttributeNs(state.element, state.namespace, state.localName) ?? state.value
}

export function createAttr(
  R: Realm,
  document: number,
  namespace: string | null,
  prefix: string | null,
  localName: string,
  value: string,
  element = 0,
): object {
  const attr = tie(create(R, IFACE.Attr, NodeImpl, [0]), element === 0 ? document : element)
  NodeImpl.extra(attr).attr = { element, namespace, prefix, localName, value, document }
  return attr
}

export const Attr = {
  get_namespaceURI: (_: Realm, self: Platform) => attrState(self).namespace,
  get_prefix: (_: Realm, self: Platform) => attrState(self).prefix,
  get_localName: (_: Realm, self: Platform) => attrState(self).localName,
  get_name: (_: Realm, self: Platform) => {
    const state = attrState(self)
    return state.prefix === null ? state.localName : `${state.prefix}:${state.localName}`
  },
  get_value: (_: Realm, self: Platform) => attrValue(self),
  set_value: (R: Realm, self: Platform, value: string) => mutations.setAttrValue(R, self, value),
  get_ownerElement: (_: Realm, self: Platform) => wrap(attrState(self).element),
  get_specified: () => true,
}
