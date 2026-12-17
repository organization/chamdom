import type { SavedRatios, StartupTiming } from './types';

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

export const isStartupTiming = (value: unknown): value is StartupTiming =>
  isRecord(value) && typeof value.importMs === 'number' && typeof value.windowMs === 'number';

export const parseStartupTiming = (source: string): StartupTiming => {
  const parsed: unknown = JSON.parse(source);
  if (!isStartupTiming(parsed)) {
    throw new Error('Invalid startup timing output');
  }
  return parsed;
};

const isNumberRecord = (value: unknown): value is Record<string, number> => {
  if (!isRecord(value)) {
    return false;
  }
  for (const entry of Object.values(value)) {
    if (typeof entry !== 'number') {
      return false;
    }
  }
  return true;
};

export const parseSavedRatios = (source: string): SavedRatios => {
  const parsed: unknown = JSON.parse(source);
  if (!isRecord(parsed)) {
    return {};
  }
  const ratios: SavedRatios = {};
  for (const [key, entry] of Object.entries(parsed)) {
    if (isNumberRecord(entry)) {
      ratios[key] = entry;
    }
  }
  return ratios;
};
