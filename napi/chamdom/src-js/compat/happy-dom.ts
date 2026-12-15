import { documentState } from '../impl/document.ts'
import { clearTimers, pendingTimers, setDocumentURL } from '../impl/window.ts'
import { EventTargetStateImpl, type WindowImpl, type WindowState } from '../objects.ts'
import { Platform } from '../platform.ts'
import { closeChamdomWindow, createWindow } from '../window.ts'

type ChamdomWindow = Window & typeof globalThis

export interface WindowOptions {
  url?: string
  width?: number
  height?: number
  innerWidth?: number
  innerHeight?: number
  console?: Console
  settings?: { navigator?: { userAgent?: string } }
}

export interface DetachedWindowAPI {
  close(): Promise<void>
  abort(): Promise<void>
  waitUntilComplete(): Promise<void>
  setURL(url: string): void
}

const settled = (state: WindowState): boolean =>
  state.closed ||
  (pendingTimers(state) === 0 &&
    documentState(state.document).readyState === 'complete' &&
    documentState(state.document).loadDelay === 0)

function openWindow(options: WindowOptions): ChamdomWindow {
  const window = createWindow({
    url: options.url,
    width: options.width ?? options.innerWidth,
    height: options.height ?? options.innerHeight,
    console: options.console,
    userAgent: options.settings?.navigator?.userAgent,
    urlOnlyNavigation: true,
  })
  const state = EventTargetStateImpl.state(Platform.unwrap(window) as WindowImpl)
  const happyDOM: DetachedWindowAPI = {
    close: async () => closeChamdomWindow(window),
    abort: async () => {
      state.realm.requests.abort()
      state.realm.requests = new AbortController()
      clearTimers(state)
    },
    waitUntilComplete: () =>
      new Promise((resolve) => {
        const check = (): void => {
          if (settled(state)) {
            resolve()
          } else {
            setTimeout(check, 1)
          }
        }
        setTimeout(check)
      }),
    setURL: (url) => setDocumentURL(state, new URL(url)),
  }
  Object.defineProperty(window, 'happyDOM', { value: happyDOM, configurable: true })
  return window
}

export const Window = function Window(options: WindowOptions = {}) {
  return openWindow(options)
} as unknown as new (options?: WindowOptions) => ChamdomWindow & { happyDOM: DetachedWindowAPI }

export { Window as GlobalWindow }

const IGNORE = new Set(['constructor', 'undefined', 'NaN', 'Infinity', 'global', 'globalThis'])

function windowDescriptors(window: object): Map<string | symbol, PropertyDescriptor> {
  const descriptors = new Map<string | symbol, PropertyDescriptor>()
  for (let object: object | null = window; object !== null && object !== Object.prototype;) {
    for (const key of Reflect.ownKeys(object)) {
      if (!descriptors.has(key) && !(typeof key === 'string' && IGNORE.has(key))) {
        descriptors.set(key, Object.getOwnPropertyDescriptor(object, key)!)
      }
    }
    object = Object.getPrototypeOf(object)
  }
  return descriptors
}

function bound(window: object, key: string | symbol, descriptor: PropertyDescriptor): PropertyDescriptor {
  const self = (value: unknown) => (value === window ? globalThis : value)
  if (descriptor.get !== undefined || descriptor.set !== undefined) {
    const { get, set } = descriptor
    return {
      get: get && (() => self(get.call(window))),
      set: set && ((value: unknown) => set.call(window, value)),
      enumerable: descriptor.enumerable,
      configurable: true,
    }
  }
  const value = descriptor.value
  const method = typeof value === 'function' && !(typeof key === 'string' && /^[A-Z]/.test(key))
  return {
    value: method ? value.bind(window) : self(value),
    writable: true,
    enumerable: descriptor.enumerable,
    configurable: true,
  }
}

export class GlobalRegistrator {
  static #registered: Map<string | symbol, PropertyDescriptor | undefined> | null = null
  static #window: ChamdomWindow | null = null

  static get isRegistered(): boolean {
    return this.#registered !== null
  }

  static register(options: WindowOptions = {}): void {
    if (this.#registered !== null) {
      throw new Error('Failed to register. Happy DOM has already been globally registered.')
    }
    const window = openWindow({ ...options, console: globalThis.console })
    const registered = new Map<string | symbol, PropertyDescriptor | undefined>()
    for (const [key, descriptor] of windowDescriptors(window)) {
      const original = Object.getOwnPropertyDescriptor(globalThis, key)
      if (original !== undefined && 'value' in original && original.value === descriptor.value) {
        continue
      }
      registered.set(key, original)
      Object.defineProperty(globalThis, key, bound(window, key, descriptor))
    }
    this.#registered = registered
    this.#window = window
  }

  static async unregister(): Promise<void> {
    if (this.#registered === null) {
      throw new Error('Failed to unregister. Happy DOM has not previously been globally registered.')
    }
    for (const [key, original] of this.#registered) {
      if (original === undefined) {
        Reflect.deleteProperty(globalThis, key)
      } else {
        Object.defineProperty(globalThis, key, original)
      }
    }
    const window = this.#window!
    this.#registered = null
    this.#window = null
    closeChamdomWindow(window)
  }
}
