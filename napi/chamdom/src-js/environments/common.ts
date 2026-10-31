import type { FontOptions } from '../realm.ts'
import { type WindowOptions, closeChamdomWindow, createWindow, defineLazy } from '../window.ts'

export interface EnvironmentOptions {
  url?: string
  html?: string
  userAgent?: string
  width?: number
  height?: number
  fonts?: FontOptions
}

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
]

const NETWORK_GLOBALS = new Set(['Headers', 'Request', 'Response', 'fetch'])

export function createTestWindow(
  options: EnvironmentOptions,
  isolated: boolean,
  extra: Partial<WindowOptions> = {},
): Window & typeof globalThis {
  const window = createWindow({
    url: options.url ?? 'http://localhost:3000',
    html: options.html ?? '<!DOCTYPE html>',
    userAgent: options.userAgent,
    width: options.width,
    height: options.height,
    fonts: options.fonts,
    isolated,
    ...extra,
  })
  const target = window as unknown as Record<string, unknown>
  const host = globalThis as unknown as Record<string, unknown>
  for (const name of HOST_GLOBALS) {
    if (NETWORK_GLOBALS.has(name)) {
      defineLazy(target, name, () => host[name])
    } else if (host[name] !== undefined && !(name in target)) {
      Object.defineProperty(target, name, { value: host[name], writable: true, enumerable: false, configurable: true })
    }
  }
  if (isolated) {
    Object.defineProperty(target, 'Buffer', { value: Buffer, writable: true, enumerable: false, configurable: true })
  }
  return window
}

export const closeTestWindow = (window: object): void => closeChamdomWindow(window)
