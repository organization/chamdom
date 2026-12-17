import { types } from 'node:util';
import { END, IFACE } from './generated/ids';
import { getOwnDescriptor } from './schemas';
import type { AnyConstructor } from './types/common';
import type { Realm } from './types/realm';

const proxied = new WeakMap<object, Platform>();

export const realmsByPrototype = new WeakMap<object, Realm>();
export const proxyRealms = new WeakMap<object, Realm>();

let isolatedRealmCount = 0;

export const noteIsolatedRealm = (): void => {
  isolatedRealmCount++;
};

export const hasIsolatedRealms = (): boolean => isolatedRealmCount > 0;

export class Platform {
  #slot: number;
  #proxy: object | undefined;
  #kept: object | undefined;

  constructor(iface: number, id = 0) {
    this.#slot = id * 1024 + iface;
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
    if (#slot in value) {
      const iface = value.#slot & 1023;
      return iface >= start && iface < end ? value : null;
    }
    return Platform.targetOfProxy(value, start, end);
  }

  static targetOfProxy(value: object, start: number, end: number): Platform | null {
    const target = proxied.get(value);
    if (target === undefined) {
      return null;
    }
    const iface = target.#slot & 1023;
    return iface >= start && iface < end ? target : null;
  }

  static unwrap(value: object): Platform | null {
    if (#slot in value) {
      return value;
    }
    return proxied.get(value) ?? null;
  }

  static iface(value: Platform): number {
    return value.#slot & 1023;
  }

  static id(value: Platform): number {
    const slot = value.#slot;
    return (slot - (slot & 1023)) / 1024;
  }

  static isNode(value: unknown): boolean {
    if (typeof value !== 'object' || value === null || !(#slot in value)) {
      return false;
    }
    const iface = value.#slot & 1023;
    return iface >= IFACE.Node && iface < END[IFACE.Node];
  }

  static proxyOf(target: Platform): object {
    return target.#proxy ?? target;
  }

  static setProxy(target: Platform, proxy: object): void {
    target.#proxy = proxy;
  }

  static is(value: unknown): value is Platform {
    return typeof value === 'object' && value !== null && (#slot in value || proxied.has(value));
  }
}

export const targetOf = (value: unknown, start: number, end: number): Platform | null =>
  Platform.target(value, start, end);

export const proxyOf = (target: Platform): object => Platform.proxyOf(target);

export const registerProxy = (proxy: object, target: Platform): void => {
  proxied.set(proxy, target);
  Platform.setProxy(target, proxy);
};

const finishCreate = <T extends Platform>(R: Realm, iface: number, target: T): T => {
  const unforgeable = R.unforgeableEntries[iface];
  if (unforgeable !== undefined) {
    for (let i = 0; i < unforgeable.length; i++) {
      const entry = unforgeable[i];
      Object.defineProperty(target, entry[0], entry[1]);
    }
  }
  const handler = R.legacy[iface];
  if (handler !== undefined) {
    const proxy = new Proxy(target, handler);
    registerProxy(proxy, target);
    return proxy as unknown as T;
  }
  return target;
};

const args1: [number] = [0];
const args2: [number, unknown] = [0, undefined];

export const create = <T extends Platform>(
  R: Realm,
  iface: number,
  Impl: new (iface: number, ...args: never[]) => T,
  args: unknown[] = [],
  newTarget?: AnyConstructor,
): T => {
  const fallback = R.classes[iface] ?? R.ensureClass(iface);
  let target: T;
  if (args.length === 0) {
    args1[0] = iface;
    target = Reflect.construct(Impl, args1, newTarget ?? fallback) as T;
  } else if (args.length === 1) {
    args2[0] = iface;
    args2[1] = args[0];
    target = Reflect.construct(Impl, args2, newTarget ?? fallback) as T;
    args2[1] = undefined;
  } else {
    target = Reflect.construct(Impl, [iface, ...args], newTarget ?? fallback) as T;
  }
  return finishCreate(R, iface, target);
};

export const create1 = <T extends Platform>(
  R: Realm,
  iface: number,
  Impl: new (iface: number, arg: never) => T,
  arg: unknown,
  newTarget?: AnyConstructor,
): T => {
  const fallback = R.classes[iface] ?? R.ensureClass(iface);
  args2[0] = iface;
  args2[1] = arg;
  const target = Reflect.construct(Impl, args2, newTarget ?? fallback) as T;
  args2[1] = undefined;
  return finishCreate(R, iface, target);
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
