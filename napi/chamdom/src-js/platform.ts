import { types } from 'node:util';
import { getOwnDescriptor } from './schemas';
import type { AnyConstructor } from './types/common';
import type { Realm } from './types/realm';

const proxied = new WeakMap<object, Platform>();

export const realmsByPrototype = new WeakMap<object, Realm>();
export const proxyRealms = new WeakMap<object, Realm>();

export class Platform {
  #iface: number;
  #proxy: object | undefined;
  #kept: object | undefined;

  constructor(iface: number) {
    this.#iface = iface;
  }

  static keep(target: Platform, value: object | undefined): void {
    if (target.#kept !== value) {
      target.#kept = value;
    }
  }

  static target(value: unknown, start: number, end: number): Platform | null {
    if (typeof value !== 'object' || value === null) {
      return typeof value === 'function' ? Platform.targetOfProxy(value, start, end) : null;
    }
    if (#iface in value) {
      const iface = value.#iface;
      return iface >= start && iface < end ? value : null;
    }
    return Platform.targetOfProxy(value, start, end);
  }

  static targetOfProxy(value: object, start: number, end: number): Platform | null {
    const target = proxied.get(value);
    if (target === undefined) {
      return null;
    }
    const iface = target.#iface;
    return iface >= start && iface < end ? target : null;
  }

  static unwrap(value: object): Platform | null {
    if (#iface in value) {
      return value;
    }
    return proxied.get(value) ?? null;
  }

  static iface(value: Platform): number {
    return value.#iface;
  }

  static proxyOf(target: Platform): object {
    return target.#proxy ?? target;
  }

  static setProxy(target: Platform, proxy: object): void {
    target.#proxy = proxy;
  }

  static is(value: unknown): value is Platform {
    return typeof value === 'object' && value !== null && (#iface in value || proxied.has(value));
  }
}

export const proxyOf = (target: Platform): object => Platform.proxyOf(target);

export const registerProxy = (proxy: object, target: Platform): void => {
  proxied.set(proxy, target);
  Platform.setProxy(target, proxy);
};

export const create = <T extends Platform>(
  R: Realm,
  iface: number,
  Impl: new (iface: number, ...args: never[]) => T,
  args: unknown[] = [],
  newTarget?: AnyConstructor,
): T => {
  const target = Reflect.construct(Impl, [iface, ...args], newTarget ?? R.classes[iface]) as T;
  const unforgeable = R.unforgeableDescriptors[iface];
  if (unforgeable !== undefined) {
    Object.defineProperties(target, unforgeable);
  }
  const handler = R.legacy[iface];
  if (handler !== undefined) {
    const proxy = new Proxy(target, handler);
    registerProxy(proxy, target);
    return proxy as unknown as T;
  }
  return target;
};

const getter = (prototype: object, key: PropertyKey): ((this: unknown) => unknown) =>
  getOwnDescriptor(prototype, key)!.get!;
const typedArray = Object.getPrototypeOf(Uint8Array.prototype) as object;
const typedArrayName = getter(typedArray, Symbol.toStringTag) as (this: unknown) => string | undefined;
const typedArrayBuffer = getter(typedArray, 'buffer');
const dataViewBuffer = getter(DataView.prototype, 'buffer');

export const bufferKind = (value: unknown): string | undefined =>
  types.isArrayBuffer(value)
    ? 'ArrayBuffer'
    : types.isSharedArrayBuffer(value)
      ? 'SharedArrayBuffer'
      : types.isDataView(value)
        ? 'DataView'
        : Reflect.apply(typedArrayName, value, []);

export const sharedView = (value: unknown): boolean =>
  types.isDataView(value)
    ? types.isSharedArrayBuffer(Reflect.apply(dataViewBuffer, value, []))
    : types.isTypedArray(value) && types.isSharedArrayBuffer(Reflect.apply(typedArrayBuffer, value, []));
