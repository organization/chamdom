import type { CssData, CssProperty } from './types';

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

const isCssProperty = (value: unknown): value is CssProperty => {
  if (!isRecord(value) || typeof value.name !== 'string') {
    return false;
  }
  if (value.inherited !== undefined && typeof value.inherited !== 'string') {
    return false;
  }
  if (value.initial !== undefined && typeof value.initial !== 'string') {
    return false;
  }
  if (value.longhands !== undefined && !isStringArray(value.longhands)) {
    return false;
  }
  if (value.styleDeclaration !== undefined && !isStringArray(value.styleDeclaration)) {
    return false;
  }
  if (value.legacyAliasOf !== undefined && typeof value.legacyAliasOf !== 'string') {
    return false;
  }
  return true;
};

export const isCssData = (value: unknown): value is CssData =>
  isRecord(value) && Array.isArray(value.properties) && value.properties.every(isCssProperty);

export const parseJsonString = (source: string): string | undefined => {
  const parsed: unknown = JSON.parse(source);
  return typeof parsed === 'string' ? parsed : undefined;
};

export const parseCssData = (source: string): CssData => {
  const parsed: unknown = JSON.parse(source);
  if (!isCssData(parsed)) {
    throw new TypeError('Invalid @webref/css data shape');
  }
  return parsed;
};
