import { type WindowOptions, closeChamdomWindow, createWindow } from '../window.ts'

export interface EnvironmentOptions {
  url?: string
  html?: string
  userAgent?: string
  width?: number
  height?: number
}

const HOST_GLOBALS = [
  'Blob',
  'BroadcastChannel',
  'File',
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
    isolated,
    ...extra,
  })
  const target = window as unknown as Record<string, unknown>
  const host = globalThis as unknown as Record<string, unknown>
  for (const name of HOST_GLOBALS) {
    if (host[name] !== undefined && !(name in target)) {
      Object.defineProperty(target, name, { value: host[name], writable: true, enumerable: false, configurable: true })
    }
  }
  if (isolated) {
    Object.defineProperty(target, 'Buffer', { value: Buffer, writable: true, enumerable: false, configurable: true })
  }
  return window
}

export const closeTestWindow = (window: object): void => closeChamdomWindow(window)
