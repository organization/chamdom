import type { AnyConstructor, Callable, OwnDescriptor } from '../types/common';
import { isCallable, isObject } from './primitives';

export const getProperty = (target: object, key: PropertyKey, receiver?: unknown): unknown =>
  receiver === undefined ? Reflect.get(target, key) : Reflect.get(target, key, receiver);

export const setProperty = (target: object, key: PropertyKey, value: unknown, receiver?: unknown): boolean =>
  receiver === undefined ? Reflect.set(target, key, value) : Reflect.set(target, key, value, receiver);

export const applyCallable = (fn: Callable, thisArg: unknown, args: readonly unknown[] = []): unknown =>
  Reflect.apply(fn, thisArg, args);

export const constructObject = (
  target: AnyConstructor | Callable,
  args: readonly unknown[] = [],
  newTarget?: AnyConstructor | Callable,
): object => {
  const value: unknown =
    newTarget === undefined ? Reflect.construct(target, args) : Reflect.construct(target, args, newTarget);
  if (!isObject(value)) {
    throw new TypeError('Constructor did not return an object');
  }
  return value;
};

export const getOwnDescriptor = (target: object, key: PropertyKey): OwnDescriptor | undefined => {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  if (descriptor === undefined) {
    return undefined;
  }
  const result: OwnDescriptor = {
    configurable: descriptor.configurable,
    enumerable: descriptor.enumerable,
  };
  if ('value' in descriptor) {
    result.value = descriptor.value as unknown;
  }
  if ('writable' in descriptor) {
    result.writable = descriptor.writable;
  }
  const rawGet = getProperty(descriptor, 'get');
  if (isCallable(rawGet)) {
    result.get = rawGet;
  }
  const rawSet = getProperty(descriptor, 'set');
  if (isCallable(rawSet)) {
    result.set = rawSet;
  }
  return result;
};

export const abortReason = (signal: AbortSignal): unknown => signal.reason;

export const getPrototypeOf = (target: object): object | null => Object.getPrototypeOf(target) as object | null;

export const nullRecord = <V = unknown>(): Record<string, V> => Object.create(null) as Record<string, V>;

export const coerceString = (value: unknown): string => {
  if (typeof value === 'string') {
    return value;
  }
  const result = applyCallable(String, undefined, [value]);
  return typeof result === 'string' ? result : '';
};

export const protoMethod = (prototype: object, key: PropertyKey): Callable => {
  const fn = getProperty(prototype, key);
  if (!isCallable(fn)) {
    throw new TypeError(`Missing intrinsic method ${String(key)}`);
  }
  return fn;
};
