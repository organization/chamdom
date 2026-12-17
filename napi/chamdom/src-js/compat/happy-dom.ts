import { documentState } from '../impl/document';
import { clearTimers, pendingTimers, setDocumentURL } from '../impl/window';
import { EventTargetStateImpl, type WindowImpl } from '../objects';
import { Platform } from '../platform';
import { closeChamdomWindow, createWindow } from '../window';
import { applyCallable, getOwnDescriptor, getPrototypeOf, isCallable, protoMethod } from '../schemas';
import type { OwnDescriptor, WindowState } from '../types/common';
import type { ChamdomWindow, DetachedWindowAPI, HappyDOMWindowOptions as WindowOptions } from '../types/compat';

const settled = (state: WindowState): boolean =>
  state.closed ||
  (pendingTimers(state) === 0 &&
    documentState(state.document).readyState === 'complete' &&
    documentState(state.document).loadDelay === 0);

const openWindow = (options: WindowOptions): ChamdomWindow => {
  const window = createWindow({
    url: options.url,
    width: options.width ?? options.innerWidth,
    height: options.height ?? options.innerHeight,
    console: options.console,
    userAgent: options.settings?.navigator?.userAgent,
    urlOnlyNavigation: true,
  });
  const state = EventTargetStateImpl.state(Platform.unwrap(window) as WindowImpl);
  const happyDOM: DetachedWindowAPI = {
    close: () => Promise.resolve(closeChamdomWindow(window)),
    abort: () => {
      state.realm.requests.abort();
      state.realm.requests = new AbortController();
      clearTimers(state);
      return Promise.resolve();
    },
    waitUntilComplete: () =>
      new Promise((resolve) => {
        const check = (): void => {
          if (settled(state)) {
            resolve();
          } else {
            setTimeout(check, 1);
          }
        };
        setTimeout(check);
      }),
    setURL: (url) => setDocumentURL(state, new URL(url)),
  };
  Object.defineProperty(window, 'happyDOM', { value: happyDOM, configurable: true });
  return window;
};

export const Window = class Window {
  constructor(options: WindowOptions = {}) {
    return openWindow(options);
  }
} as unknown as new (options?: WindowOptions) => ChamdomWindow & { happyDOM: DetachedWindowAPI };

const IGNORE = new Set(['constructor', 'undefined', 'NaN', 'Infinity', 'global', 'globalThis']);

const bindMethod = protoMethod(Function.prototype, 'bind');

const windowDescriptors = (window: object): Map<string | symbol, OwnDescriptor> => {
  const descriptors = new Map<string | symbol, OwnDescriptor>();
  for (let object: object | null = window; object !== null && object !== Object.prototype;) {
    for (const key of Reflect.ownKeys(object)) {
      if (!descriptors.has(key) && !(typeof key === 'string' && IGNORE.has(key))) {
        const descriptor = getOwnDescriptor(object, key);
        if (descriptor !== undefined) {
          descriptors.set(key, descriptor);
        }
      }
    }
    object = getPrototypeOf(object);
  }
  return descriptors;
};

const bound = (window: object, key: string | symbol, descriptor: OwnDescriptor): PropertyDescriptor => {
  const self = (value: unknown): unknown => (value === window ? globalThis : value);
  if (descriptor.get !== undefined || descriptor.set !== undefined) {
    const { get, set } = descriptor;
    return {
      get: get === undefined ? undefined : () => self(applyCallable(get, window)),
      set: set === undefined ? undefined : (value: unknown) => applyCallable(set, window, [value]),
      enumerable: descriptor.enumerable,
      configurable: true,
    };
  }
  const value = descriptor.value;
  const method = isCallable(value) && !(typeof key === 'string' && /^[A-Z]/.test(key));
  return {
    value: method ? applyCallable(bindMethod, value, [window]) : self(value),
    writable: true,
    enumerable: descriptor.enumerable,
    configurable: true,
  };
};

export class GlobalRegistrator {
  static #registered: Map<string | symbol, OwnDescriptor | undefined> | null = null;
  static #window: ChamdomWindow | null = null;

  static get isRegistered(): boolean {
    return this.#registered !== null;
  }

  static register(options: WindowOptions = {}): void {
    if (this.#registered !== null) {
      throw new Error('Failed to register. Happy DOM has already been globally registered.');
    }
    const window = openWindow({ ...options, console: globalThis.console });
    const registered = new Map<string | symbol, OwnDescriptor | undefined>();
    for (const [key, descriptor] of windowDescriptors(window)) {
      const original = getOwnDescriptor(globalThis, key);
      if (original !== undefined && 'value' in original && original.value === descriptor.value) {
        continue;
      }
      registered.set(key, original);
      Object.defineProperty(globalThis, key, bound(window, key, descriptor));
    }
    this.#registered = registered;
    this.#window = window;
  }

  static unregister(): Promise<void> {
    if (this.#registered === null) {
      return Promise.reject(new Error('Failed to unregister. Happy DOM has not previously been globally registered.'));
    }
    for (const [key, original] of this.#registered) {
      if (original === undefined) {
        Reflect.deleteProperty(globalThis, key);
      } else {
        Object.defineProperty(globalThis, key, original);
      }
    }
    const window = this.#window!;
    this.#registered = null;
    this.#window = null;
    closeChamdomWindow(window);
    return Promise.resolve();
  }
}

export type { HappyDOMWindowOptions as WindowOptions, DetachedWindowAPI } from '../types/compat';
