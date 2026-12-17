import type * as Native from '../../binding.js';
import type { Platform } from '../platform';
import type { Realm } from './realm';

export type AnyConstructor = (abstract new (...args: never[]) => unknown) & { prototype: object };
export type Callable = (this: unknown, ...args: never[]) => unknown;
export type UnknownCallback = (...args: unknown[]) => unknown;

export interface OwnDescriptor {
  configurable?: boolean;
  enumerable?: boolean;
  value?: unknown;
  writable?: boolean;
  get?: Callable;
  set?: Callable;
}

export type NativeBinding = typeof Native;
export type BindingTarget = 'native' | 'wasm32-wasi';

export interface Decoder {
  decode(bytes?: Uint8Array, options?: { stream?: boolean }): string;
}

export interface DOMExceptionState {
  name: string;
  message: string;
}

export interface Listener {
  type: string;
  callback: object;
  capture: boolean;
  passive: boolean;
  once: boolean;
  removed: boolean;
}

export interface NodeExtra {
  childNodes?: object;
  children?: object;
  classList?: object;
  dataset?: object;
  style?: object;
  attributes?: object;
  collections?: Map<string, object>;
  attr?: AttrState;
  [key: string]: unknown;
}

export interface AttrState {
  element: number;
  namespace: string | null;
  prefix: string | null;
  localName: string;
  value: string;
  document: number;
}

export interface WindowState {
  realm: Realm;
  document: number;
  currentEvent: unknown;
  closed: boolean;
  name: string;
  [key: string]: unknown;
}

export interface Group {
  document: number;
  wrappers: Map<number, object>;
  token: object;
  keep?: object;
}

export interface Held {
  root: number;
  ids: Set<number>;
  ref?: WeakRef<Detached>;
}

export interface Detached {
  held: Held;
  members: Map<number, object>;
}

export interface Serialized {
  type: string;
  [field: string]: unknown;
}

export interface SerializableInterface {
  serialize(R: Realm, value: Platform, serialize: (value: unknown) => Serialized): unknown;
  deserialize(R: Realm, data: unknown, deserialize: (serialized: Serialized) => unknown): object;
  isDetached?(value: Platform): boolean;
  transfer?(R: Realm, value: Platform): unknown;
}

export interface SerializedWithTransfer {
  serialized: Serialized;
  transferred: Serialized[];
}
