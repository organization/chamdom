import { domException } from '../errors';
import type { Platform } from '../platform';
import { ownerDocumentOf, realmOfNode } from '../wrap';
import { parseURL } from './document';
import { getAttributeValue, removeAttributeValue, setAttributeValue, tokenList } from './element';
import { asciiLowercase, idOfSelf } from './node';
import type { Callable } from '../types/common';
import type { Realm } from '../types/realm';

const WHITESPACE = new Set(['\t', '\n', '\f', '\r', ' ']);

export const parseInteger = (input: string): number | null => {
  let position = 0;
  while (position < input.length && WHITESPACE.has(input[position])) {
    position++;
  }
  let sign = 1;
  if (input[position] === '-') {
    sign = -1;
    position++;
  } else if (input[position] === '+') {
    position++;
  }
  const start = position;
  while (position < input.length && input.charCodeAt(position) >= 48 && input.charCodeAt(position) <= 57) {
    position++;
  }
  if (position === start) {
    return null;
  }
  const value = sign * Number(input.slice(start, position));
  return value === 0 ? 0 : value;
};

export const parseNonNegativeInteger = (input: string): number | null => {
  const value = parseInteger(input);
  return value === null || value < 0 ? null : value;
};

export const parseFloatingPoint = (input: string): number | null => {
  const match = /^[\t\n\f\r ]*([-+]?)(\d+(?:\.\d*)?|\.\d+)([eE][-+]?\d+)?/.exec(input);
  if (match === null) {
    return null;
  }
  const value = Number(`${match[1] === '-' ? '-' : ''}${match[2]}${match[3] ?? ''}`);
  if (!Number.isFinite(value)) {
    return null;
  }
  return value === 0 ? 0 : value;
};

const MAX_LONG = 2147483647;

export const reflect = {
  string: (self: Platform, name: string): string => getAttributeValue(idOfSelf(self), name) ?? '',
  setString(self: Platform, name: string, value: string): void {
    setAttributeValue(realmFor(self), idOfSelf(self), name, value);
  },
  nullableString: (self: Platform, name: string): string | null => getAttributeValue(idOfSelf(self), name),
  setNullableString(self: Platform, name: string, value: string | null): void {
    if (value === null) {
      removeAttributeValue(realmFor(self), idOfSelf(self), name);
    } else {
      setAttributeValue(realmFor(self), idOfSelf(self), name, value);
    }
  },
  url(self: Platform, name: string): string {
    const id = idOfSelf(self);
    const value = getAttributeValue(id, name);
    if (value === null) {
      return '';
    }
    const url = parseURL(ownerDocumentOf(id), value);
    return url === null ? value.toWellFormed() : url.href;
  },
  usvString: (self: Platform, name: string): string => (getAttributeValue(idOfSelf(self), name) ?? '').toWellFormed(),
  boolean: (self: Platform, name: string): boolean => getAttributeValue(idOfSelf(self), name) !== null,
  setBoolean(self: Platform, name: string, value: boolean): void {
    if (value) {
      setAttributeValue(realmFor(self), idOfSelf(self), name, '');
    } else {
      removeAttributeValue(realmFor(self), idOfSelf(self), name);
    }
  },
  long(self: Platform, name: string, fallback: number | undefined, nonNegative: boolean): number {
    const value = getAttributeValue(idOfSelf(self), name);
    if (value !== null) {
      const parsed = nonNegative ? parseNonNegativeInteger(value) : parseInteger(value);
      if (parsed !== null && parsed >= -2147483648 && parsed <= MAX_LONG) {
        return parsed;
      }
    }
    if (fallback !== undefined) {
      return fallback;
    }
    return nonNegative ? -1 : 0;
  },
  setLong(R: Realm, self: Platform, name: string, value: number, nonNegative: boolean): void {
    if (nonNegative && value < 0) {
      throw domException(R, 'IndexSizeError', `The value ${value} is negative.`);
    }
    setAttributeValue(R, idOfSelf(self), name, `${value}`);
  },
  unsignedLong(
    self: Platform,
    name: string,
    fallback: number | undefined,
    positive: boolean,
    range: number[] | undefined,
  ): number {
    const value = getAttributeValue(idOfSelf(self), name);
    let minimum = positive ? 1 : 0;
    let maximum = MAX_LONG;
    if (range !== undefined) {
      minimum = range[0];
      maximum = range[1];
    }
    if (value !== null) {
      const parsed = parseNonNegativeInteger(value);
      if (parsed !== null && parsed >= minimum && parsed <= maximum) {
        return parsed;
      }
      if (parsed !== null && range !== undefined) {
        return parsed < minimum ? minimum : maximum;
      }
    }
    return fallback ?? minimum;
  },
  setUnsignedLong(
    R: Realm,
    self: Platform,
    name: string,
    value: number,
    fallback: number | undefined,
    positive: boolean,
    positiveFallback: boolean,
  ): void {
    if (positive && value === 0) {
      throw domException(R, 'IndexSizeError', 'The value must be positive.');
    }
    const minimum = positive || positiveFallback ? 1 : 0;
    let newValue = fallback ?? minimum;
    if (value >= minimum && value <= MAX_LONG) {
      newValue = value;
    }
    setAttributeValue(R, idOfSelf(self), name, `${newValue}`);
  },
  double(self: Platform, name: string, fallback: number | undefined, positive: boolean): number {
    const value = getAttributeValue(idOfSelf(self), name);
    if (value !== null) {
      const parsed = parseFloatingPoint(value);
      if (parsed !== null && (parsed > 0 || !positive)) {
        return parsed;
      }
    }
    return fallback ?? 0;
  },
  setDouble(self: Platform, name: string, value: number, positive: boolean): void {
    if (positive && !(value > 0)) {
      return;
    }
    setAttributeValue(realmFor(self), idOfSelf(self), name, `${value}`);
  },
  tokenList: (R: Realm, self: Platform, name: string): object =>
    tokenList(R, self, name, name === 'blocking' ? ['render'] : undefined),
};

const realmFor = (self: Platform): Realm => realmOfNode(idOfSelf(self));

export const enumeratedAttribute = (
  idl: string,
  content: string,
  keywords: readonly string[],
  missing: string | null,
  invalid: string | null,
  aliases: Record<string, string> = {},
): Record<string, Callable> => {
  const states = new Map<string, string>([
    ...keywords.map((keyword) => [keyword, keyword] as const),
    ...Object.entries(aliases),
  ]);
  return {
    [`get_${idl}`](_: Realm, self: Platform): string | null {
      const value = getAttributeValue(idOfSelf(self), content);
      return value === null ? missing : (states.get(asciiLowercase(value)) ?? invalid);
    },
    [`set_${idl}`]: (_: Realm, self: Platform, value: string | null) => reflect.setNullableString(self, content, value),
  };
};
