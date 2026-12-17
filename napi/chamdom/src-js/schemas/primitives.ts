import type { Callable } from '../types/common';

export const isObject = (value: unknown): value is object =>
  (typeof value === 'object' && value !== null) || typeof value === 'function';

export const isRecord = (value: unknown): value is Record<PropertyKey, unknown> =>
  typeof value === 'object' && value !== null;

export const isStringRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

export const isCallable = (value: unknown): value is Callable => typeof value === 'function';

export const hasOwn = <K extends PropertyKey>(target: object, key: K): target is Record<K, unknown> =>
  Object.hasOwn(target, key);

export const isString = (value: unknown): value is string => typeof value === 'string';

export const isNumber = (value: unknown): value is number => typeof value === 'number';

export const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

export const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean';

export const isArrayOf = <T>(value: unknown, guard: (item: unknown) => item is T): value is T[] =>
  Array.isArray(value) && value.every(guard);

export const isRecordOf = <T>(value: unknown, guard: (item: unknown) => item is T): value is Record<string, T> => {
  if (!isStringRecord(value)) {
    return false;
  }
  return Object.values(value).every(guard);
};
