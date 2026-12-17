import { IFACE } from '../generated/ids';
import { domException } from '../errors';
import { NodeField, NodeFlag, read } from '../native';
import { StateImpl } from '../objects';
import { type Platform, create } from '../platform';
import { ownerDocumentOf, tie } from '../wrap';
import { controlValue, isHTML } from './forms';
import { inputType } from './input-types';
import { idOfSelf } from './node';
import type { OpaqueRangeState } from '../types/dom';
import type { Realm } from '../types/realm';

class OpaqueRangeImpl extends StateImpl<OpaqueRangeState> {
  #opaque = true;

  static [Symbol.hasInstance](value: unknown): boolean {
    return typeof value === 'object' && value !== null && #opaque in value && value.#opaque;
  }
}

const OPAQUE_RANGE_TYPES = new Set(['text', 'search', 'tel', 'url', 'password']);

const associated = new Map<number, Set<WeakRef<OpaqueRangeState>>>();

const forget = (element: number, ref: WeakRef<OpaqueRangeState>): void => {
  const ranges = associated.get(element);
  ranges?.delete(ref);
  if (ranges?.size === 0) {
    associated.delete(element);
  }
};

const collected = new FinalizationRegistry<{ element: number; ref: WeakRef<OpaqueRangeState> }>(({ element, ref }) =>
  forget(element, ref),
);

const rangesOf = function* (element: number): Generator<OpaqueRangeState> {
  for (const ref of associated.get(element) ?? []) {
    const state = ref.deref();
    if (state !== undefined) {
      yield state;
    }
  }
};

const typeOf = (id: number): string => (isHTML(id, 'textarea') ? 'textarea' : inputType(id));

const disconnect = (state: OpaqueRangeState): void => {
  forget(state.element, state.ref!);
  state.element = 0;
  state.start = 0;
  state.end = 0;
};

const replace = (state: OpaqueRangeState, offset: number, count: number, inserted: number): void => {
  if (state.start > offset && state.start <= offset + count) {
    state.start = offset;
  }
  if (state.end > offset && state.end <= offset + count) {
    state.end = offset;
  }
  if (state.start > offset + count) {
    state.start += inserted - count;
  }
  if (state.end > offset + count) {
    state.end += inserted - count;
  }
};

// HACK: removal, adoption and type changes are noticed when the range is next read, so one undone
// before that read goes unseen; hooking those mutations would remove this.
const sync = (state: OpaqueRangeState, value = state.element === 0 ? '' : controlValue(state.element)): boolean => {
  const id = state.element;
  if (id === 0) {
    return false;
  }
  const connected = (read(id, NodeField.KIND) & NodeFlag.CONNECTED) !== 0;
  if ((state.connected && !connected) || ownerDocumentOf(id) !== state.document || typeOf(id) !== state.type) {
    disconnect(state);
    return false;
  }
  state.connected = connected;
  if (value !== state.value) {
    replace(state, 0, state.value.length, value.length);
    state.value = value;
  }
  return true;
};

export const forgetOpaqueRanges = (ids: Iterable<number>): void => {
  if (associated.size === 0) {
    return;
  }
  for (const id of ids) {
    for (const state of rangesOf(id)) {
      disconnect(state);
    }
    associated.delete(id);
  }
};

export const opaqueRangeReplacement = (
  id: number,
  oldValue: string,
  offset: number,
  count: number,
  inserted: number,
): void => {
  for (const state of rangesOf(id)) {
    if (sync(state, oldValue)) {
      replace(state, offset, count, inserted);
      state.value = controlValue(id);
    }
  }
};

const rangeState = (self: Platform): OpaqueRangeState => {
  const state = StateImpl.state(self as OpaqueRangeImpl);
  sync(state);
  return state;
};

export const isOpaqueRange = (self: Platform): boolean => self instanceof OpaqueRangeImpl;

export const textEntryValue = (id: number): string | null => {
  const type = typeOf(id);
  if (type !== 'textarea' && !OPAQUE_RANGE_TYPES.has(type)) {
    return null;
  }
  const value = controlValue(id);
  return type === 'password' ? '\u2022'.repeat(value.length) : value;
};

export const opaqueRangeText = (
  self: Platform,
): { element: number; value: string; start: number; end: number } | null => {
  const state = rangeState(self);
  if (state.element === 0 || !state.connected) {
    return null;
  }
  return { element: state.element, value: textEntryValue(state.element) ?? '', start: state.start, end: state.end };
};

export const opaqueRangeAccessors = {
  get_startOffset: (_: Realm, self: Platform) => rangeState(self).start,
  get_endOffset: (_: Realm, self: Platform) => rangeState(self).end,
  get_collapsed: (_: Realm, self: Platform) => {
    const state = rangeState(self);
    return state.start === state.end;
  },
};

export const OpaqueRange = {
  disconnect(_: Realm, self: Platform): void {
    disconnect(StateImpl.state(self as OpaqueRangeImpl));
  },
};

export const ValueRangeElement = {
  createValueRange(R: Realm, self: Platform, start: number, end: number): object {
    const id = idOfSelf(self);
    const type = typeOf(id);
    if (type !== 'textarea' && !OPAQUE_RANGE_TYPES.has(type)) {
      throw domException(R, 'NotSupportedError', `Input elements of type '${type}' do not support value ranges.`);
    }
    const value = controlValue(id);
    if (start > value.length || end > value.length) {
      throw domException(R, 'IndexSizeError', 'The offset is greater than the length of the value.');
    }
    const state: OpaqueRangeState = {
      element: id,
      connected: (read(id, NodeField.KIND) & NodeFlag.CONNECTED) !== 0,
      document: ownerDocumentOf(id),
      type,
      value,
      start,
      end: Math.max(start, end),
    };
    state.ref = new WeakRef(state);
    let ranges = associated.get(id);
    if (ranges === undefined) {
      ranges = new Set();
      associated.set(id, ranges);
    }
    ranges.add(state.ref);
    collected.register(state, { element: id, ref: state.ref });
    return tie(create(R, IFACE.OpaqueRange, OpaqueRangeImpl, [state]), self);
  },
};
