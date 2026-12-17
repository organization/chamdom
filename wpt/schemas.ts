import type { Expectation, Expectations } from './types';

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

export const isExpectation = (value: unknown): value is Expectation =>
  isRecord(value) &&
  typeof value.pass === 'number' &&
  typeof value.total === 'number' &&
  (value.status === undefined || typeof value.status === 'string');

export const parseExpectations = (source: string): Expectations => {
  const parsed: unknown = JSON.parse(source);
  if (!isRecord(parsed)) {
    return {};
  }
  const expectations: Expectations = {};
  for (const [key, entry] of Object.entries(parsed)) {
    if (isExpectation(entry)) {
      expectations[key] = entry;
    }
  }
  return expectations;
};
