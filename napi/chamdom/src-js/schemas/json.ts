import type { NativeBinding } from '../types/common';
import type { Dispatcher, JSONValue } from '../types/compat';
import { isCallable, isRecord, isStringRecord } from './primitives';

export const parseJson = (text: string): unknown => JSON.parse(text);

export const isJsonValue = (value: unknown): value is JSONValue =>
  typeof value === 'number' || typeof value === 'string';

export const parseLinkedomJson = (value: string | JSONValue[]): JSONValue[] => {
  const parsed: unknown = typeof value === 'string' ? parseJson(value) : value;
  return Array.isArray(parsed) ? parsed.filter(isJsonValue) : [];
};

export const isDispatcher = (value: unknown): value is Dispatcher => isRecord(value) && isCallable(value.dispatch);

export const isNativeBinding = (value: unknown): value is NativeBinding => isStringRecord(value);
