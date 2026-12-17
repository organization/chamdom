import type { LegacyFakeTimers, ModernFakeTimers } from '@jest/fake-timers';
import type { installCommonGlobals } from 'jest-util';

import type { FileUrlAccess, FontOptions } from '../realm';

export interface EnvironmentOptions {
  url?: string;
  html?: string;
  userAgent?: string;
  width?: number;
  height?: number;
  fonts?: FontOptions;
  allowFileUrls?: FileUrlAccess;
}

export type JestProjectConfig = ConstructorParameters<typeof ModernFakeTimers>[0]['config'];
export type JestGlobalConfig = Parameters<typeof installCommonGlobals>[1];

export interface JestConfig {
  projectConfig: JestProjectConfig & {
    testEnvironmentOptions: EnvironmentOptions & { customExportConditions?: string[] };
    globals: JestGlobalConfig;
  };
}

export interface JestContext {
  console: Console;
}

export type ErrorEventLike = Event & { error?: unknown };

export type JestLegacyTimers = LegacyFakeTimers<number>;

export interface PopulateResult {
  keys: Set<string>;
  originals: Map<string | symbol, PropertyDescriptor>;
}

export type Populate = (
  global: object,
  window: object,
  options: { bindFunctions: boolean; additionalKeys: string[] },
) => PopulateResult;
