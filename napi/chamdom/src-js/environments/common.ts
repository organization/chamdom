import { closeChamdomWindow, createWindow, defineLazy } from '../window';
import { getProperty } from '../schemas';
import type { EnvironmentOptions } from '../types/compat';
import type { WindowOptions } from '../types/realm';

const HOST_GLOBALS = [
  'BroadcastChannel',
  'FormData',
  'Headers',
  'MessageChannel',
  'MessagePort',
  'ReadableStream',
  'Request',
  'Response',
  'TextDecoder',
  'TextEncoder',
  'TransformStream',
  'URL',
  'URLSearchParams',
  'WebSocket',
  'WritableStream',
  'crypto',
  'fetch',
];

const NETWORK_GLOBALS = new Set(['Headers', 'Request', 'Response', 'fetch']);

export const createTestWindow = (
  options: EnvironmentOptions,
  isolated: boolean,
  extra: Partial<WindowOptions> = {},
): Window & typeof globalThis => {
  const window = createWindow({
    url: options.url ?? 'http://localhost:3000',
    html: options.html ?? '<!DOCTYPE html>',
    userAgent: options.userAgent,
    width: options.width,
    height: options.height,
    fonts: options.fonts,
    allowFileUrls: options.allowFileUrls,
    isolated,
    ...extra,
  });
  for (const name of HOST_GLOBALS) {
    if (NETWORK_GLOBALS.has(name)) {
      defineLazy(window, name, () => getProperty(globalThis, name));
    } else {
      const value = getProperty(globalThis, name);
      if (value !== undefined && !(name in window)) {
        Object.defineProperty(window, name, { value, writable: true, enumerable: false, configurable: true });
      }
    }
  }
  if (isolated) {
    Object.defineProperty(window, 'Buffer', { value: Buffer, writable: true, enumerable: false, configurable: true });
  }
  return window;
};

export const closeTestWindow = (window: object): void => closeChamdomWindow(window);

export type { EnvironmentOptions } from '../types/compat';
