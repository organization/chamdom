import { availableParallelism } from 'node:os'

import { IFACE } from '../generated/ids.ts'
import { domException } from '../errors.ts'
import { EventTargetStateImpl, StateImpl, WindowImpl, type WindowState } from '../objects.ts'
import { Platform, create } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { binding, isHTMLElement } from '../native.ts'
import { wrap } from '../wrap.ts'
import { createCollection } from './collections.ts'
import { getAttributeValue } from './element.ts'
import { hooks } from './hooks.ts'
import { documentState, parseURL } from './document.ts'
import { addEventListener, callUserObject, fire, removeEventListener, reportException, windowObject } from './events.ts'

const windowState = (self: Platform): WindowState => EventTargetStateImpl.state(self as WindowImpl)

interface Timer {
  handle: ReturnType<typeof setTimeout>
  repeat: boolean
}

export interface WindowRuntime {
  timers: Map<number, Timer>
  nextTimer: number
  frames: Map<number, ReturnType<typeof setTimeout>>
  nextFrame: number
  location?: object
  history?: object
  navigator?: object
  screen?: object
  localStorage?: object
  sessionStorage?: object
  bars?: object
  innerWidth: number
  innerHeight: number
  scrollX: number
  scrollY: number
  entries: { url: string; state: unknown }[]
  index: number
  userAgent: string
}

const runtime = (state: WindowState): WindowRuntime => state.runtime as WindowRuntime

const globalOf = (state: WindowState): object => state.global as object

function runTimer(R: Realm, state: WindowState, handler: unknown, args: unknown[]): void {
  if (state.closed) {
    return
  }
  try {
    if (typeof handler === 'function') {
      Reflect.apply(handler, undefined, args)
    } else if (R.context !== undefined) {
      R.evaluate(`${handler as string}`)
    }
  } catch (error) {
    reportException(R, error)
  }
}

function timerInitialization(
  R: Realm,
  self: Platform,
  handler: unknown,
  timeout: number,
  args: unknown[],
  repeat: boolean,
): number {
  const state = windowState(self)
  const timers = runtime(state).timers
  const id = ++runtime(state).nextTimer
  const delay = Math.max(0, timeout | 0)
  const timer: Timer = {
    handle: repeat
      ? setInterval(() => runTimer(R, state, handler, args), delay)
      : setTimeout(() => {
          timers.delete(id)
          runTimer(R, state, handler, args)
        }, delay),
    repeat,
  }
  timers.set(id, timer)
  return id
}

function clearTimer(self: Platform, id: number): void {
  const timers = runtime(windowState(self)).timers
  const timer = timers.get(id)
  if (timer !== undefined) {
    if (timer.repeat) {
      clearInterval(timer.handle)
    } else {
      clearTimeout(timer.handle)
    }
    timers.delete(id)
  }
}

const cssString = (value: string): string => `"${value.replace(/[\\"]/g, '\\$&').replace(/\n/g, '\\a ')}"`

function namedProperty(R: Realm, name: string): object | undefined {
  const document = windowState(R.window!).document
  const frame = hooks.frames(R).find((child) => getAttributeValue(child.frame!.element, 'name') === name)
  if (frame !== undefined) {
    return frame.global
  }
  const quoted = cssString(name)
  const selector = `[id=${quoted}],:is(embed,form,img,object)[name=${quoted}]`
  const found = binding.querySelectorAll(document, selector)
  const matches = found === null ? [] : Array.from(found).filter(isHTMLElement)
  if (matches.length === 0) {
    return undefined
  }
  if (matches.length === 1) {
    return wrap(matches[0])!
  }
  return createCollection(R, document, (id) => isHTMLElement(id) && binding.matches(id, selector) === 1, {
    attributeSensitive: true,
  })
}

export function installNamedProperties(R: Realm): void {
  const prototype = R.classes[IFACE.Window].prototype as object
  const target = Object.create(Object.getPrototypeOf(prototype)) as object
  Object.defineProperty(target, Symbol.toStringTag, { value: 'WindowProperties', configurable: true })
  const lookup = (property: string | symbol): object | undefined =>
    typeof property === 'string' && !Object.hasOwn(target, property) ? namedProperty(R, property) : undefined
  const properties = new Proxy(target, {
    getOwnPropertyDescriptor(object, property) {
      const value = lookup(property)
      return value === undefined
        ? Reflect.getOwnPropertyDescriptor(object, property)
        : { value, writable: true, enumerable: false, configurable: true }
    },
    get: (object, property, receiver) => lookup(property) ?? Reflect.get(object, property, receiver),
    has: (object, property) => lookup(property) !== undefined || Reflect.has(object, property),
    defineProperty: () => false,
    deleteProperty: (object, property) => lookup(property) === undefined && Reflect.deleteProperty(object, property),
    setPrototypeOf: (object, value) => Object.getPrototypeOf(object) === value,
  })
  Object.setPrototypeOf(prototype, properties)
}

let lastTask = 0

export function queueTask(R: Realm, callback: () => void, milliseconds: number): void {
  if (R.window === undefined) {
    setTimeout(callback, milliseconds)
    return
  }
  const state = windowState(R.window)
  if (state.closed) {
    return
  }
  const timers = runtime(state).timers
  const id = --lastTask
  timers.set(id, {
    handle: setTimeout(() => {
      timers.delete(id)
      if (!state.closed) {
        callback()
      }
    }, milliseconds),
    repeat: false,
  })
}

export function closeWindow(state: WindowState): void {
  state.closed = true
  const data = runtime(state)
  for (const timer of data.timers.values()) {
    if (timer.repeat) {
      clearInterval(timer.handle)
    } else {
      clearTimeout(timer.handle)
    }
  }
  data.timers.clear()
  for (const frame of data.frames.values()) {
    clearTimeout(frame)
  }
  data.frames.clear()
}

const forgivingBase64Decode = (R: Realm, data: string): string => {
  let input = data.replace(/[\t\n\f\r ]+/g, '')
  if (input.length % 4 === 0) {
    input = input.replace(/==?$/, '')
  }
  if (input.length % 4 === 1 || /[^+/0-9A-Za-z]/.test(input)) {
    throw domException(R, 'InvalidCharacterError', 'The string to be decoded is not correctly encoded.')
  }
  return Buffer.from(input, 'base64').toString('latin1')
}

class LocationImpl extends StateImpl<{ window: WindowImpl }> {}
class HistoryImpl extends StateImpl<{ window: WindowImpl }> {}
class NavigatorImpl extends StateImpl<{ window: WindowImpl }> {}
class ScreenImpl extends StateImpl<{ window: WindowImpl }> {}
class BarPropImpl extends StateImpl<{ window: WindowImpl }> {}

const ownerWindow = (self: Platform): WindowState => windowState(StateImpl.state(self as LocationImpl).window)

const documentURL = (state: WindowState): URL => new URL(documentState(state.document).url)

function setDocumentURL(state: WindowState, url: URL): void {
  documentState(state.document).url = url.href
}

function navigate(R: Realm, state: WindowState, url: URL, replace: boolean): void {
  const current = documentURL(state)
  const sameDocument =
    url.hash !== '' &&
    url.href.slice(0, url.href.length - url.hash.length) ===
      current.href.slice(0, current.href.length - current.hash.length)
  if (!sameDocument && !(url.href === current.href && url.hash !== '')) {
    R.notImplemented?.(`navigation to ${url.href}`)
    return
  }
  const data = runtime(state)
  const oldURL = current.href
  if (replace) {
    data.entries[data.index] = { url: url.href, state: null }
  } else {
    data.entries.splice(data.index + 1, Infinity, { url: url.href, state: null })
    data.index++
  }
  setDocumentURL(state, url)
  if (oldURL !== url.href) {
    queueMicrotask(() => {
      fire(R, globalOf(state), 'hashchange', { oldURL, newURL: url.href }, IFACE.HashChangeEvent)
    })
  }
}

const urlPart =
  (part: 'href' | 'origin' | 'protocol' | 'host' | 'hostname' | 'port' | 'pathname' | 'search' | 'hash') =>
  (_: Realm, self: Platform): string => {
    const url = documentURL(ownerWindow(self))
    if (part === 'hash') {
      return url.hash === '#' ? '' : url.hash
    }
    if (part === 'search') {
      return url.search === '?' ? '' : url.search
    }
    return url[part]
  }

const setURLPart =
  (part: 'protocol' | 'host' | 'hostname' | 'port' | 'pathname' | 'search' | 'hash') =>
  (R: Realm, self: Platform, value: string): void => {
    const state = ownerWindow(self)
    const url = documentURL(state)
    if (part === 'hash') {
      const fragment = value.startsWith('#') ? value.slice(1) : value
      url.hash = fragment
      if (documentURL(state).hash === url.hash) {
        return
      }
    } else {
      url[part] = value
    }
    navigate(R, state, url, false)
  }

const Location = {
  get_href: urlPart('href'),
  set_href(R: Realm, self: Platform, value: string): void {
    const state = ownerWindow(self)
    const url = parseURL(state.document, value)
    if (url === null) {
      throw new R.intrinsics.TypeError(`Invalid URL '${value}'.`)
    }
    navigate(R, state, url, false)
  },
  get_origin: urlPart('origin'),
  get_protocol: urlPart('protocol'),
  set_protocol: setURLPart('protocol'),
  get_host: urlPart('host'),
  set_host: setURLPart('host'),
  get_hostname: urlPart('hostname'),
  set_hostname: setURLPart('hostname'),
  get_port: urlPart('port'),
  set_port: setURLPart('port'),
  get_pathname: urlPart('pathname'),
  set_pathname: setURLPart('pathname'),
  get_search: urlPart('search'),
  set_search: setURLPart('search'),
  get_hash: urlPart('hash'),
  set_hash: setURLPart('hash'),
  assign(R: Realm, self: Platform, value: string): void {
    const state = ownerWindow(self)
    const url = parseURL(state.document, value)
    if (url === null) {
      throw domException(R, 'SyntaxError', `Invalid URL '${value}'.`)
    }
    navigate(R, state, url, false)
  },
  replace(R: Realm, self: Platform, value: string): void {
    const state = ownerWindow(self)
    const url = parseURL(state.document, value)
    if (url === null) {
      throw domException(R, 'SyntaxError', `Invalid URL '${value}'.`)
    }
    navigate(R, state, url, true)
  },
  reload(R: Realm): void {
    R.notImplemented?.('location.reload()')
  },
}

const historyWindow = (self: Platform): WindowState => windowState(StateImpl.state(self as HistoryImpl).window)

function traverse(R: Realm, state: WindowState, delta: number): void {
  const data = runtime(state)
  setTimeout(() => {
    const target = data.index + delta
    if (delta === 0 || target < 0 || target >= data.entries.length || state.closed) {
      return
    }
    const oldURL = documentURL(state)
    data.index = target
    const entry = data.entries[target]
    const newURL = new URL(entry.url)
    setDocumentURL(state, newURL)
    fire(R, globalOf(state), 'popstate', { state: entry.state }, IFACE.PopStateEvent)
    if (oldURL.hash !== newURL.hash) {
      fire(R, globalOf(state), 'hashchange', { oldURL: oldURL.href, newURL: newURL.href }, IFACE.HashChangeEvent)
    }
  }, 0)
}

function updateHistory(
  R: Realm,
  self: Platform,
  data: unknown,
  url: string | null | undefined,
  replace: boolean,
): void {
  const state = historyWindow(self)
  const records = runtime(state)
  let newURL = documentURL(state)
  if (url !== null && url !== undefined) {
    const parsed = parseURL(state.document, url)
    if (parsed === null) {
      throw domException(R, 'SyntaxError', `Invalid URL '${url}'.`)
    }
    if (parsed.origin !== newURL.origin && !(parsed.protocol === newURL.protocol && newURL.origin === 'null')) {
      throw domException(
        R,
        'SecurityError',
        `A history state object with URL '${parsed.href}' cannot be created in a document with origin '${newURL.origin}'.`,
      )
    }
    newURL = parsed
  }
  const serialized = structuredClone(data)
  if (replace) {
    records.entries[records.index] = { url: newURL.href, state: serialized }
  } else {
    records.entries.splice(records.index + 1, Infinity, { url: newURL.href, state: serialized })
    records.index++
  }
  setDocumentURL(state, newURL)
}

const History = {
  get_length: (_: Realm, self: Platform) => runtime(historyWindow(self)).entries.length,
  get_scrollRestoration: () => 'auto',
  set_scrollRestoration: () => {},
  get_state: (_: Realm, self: Platform) => {
    const data = runtime(historyWindow(self))
    return data.entries[data.index].state
  },
  go: (R: Realm, self: Platform, delta: number) => traverse(R, historyWindow(self), delta),
  back: (R: Realm, self: Platform) => traverse(R, historyWindow(self), -1),
  forward: (R: Realm, self: Platform) => traverse(R, historyWindow(self), 1),
  pushState: (R: Realm, self: Platform, data: unknown, _unused: string, url: string | null) =>
    updateHistory(R, self, data, url, false),
  replaceState: (R: Realm, self: Platform, data: unknown, _unused: string, url: string | null) =>
    updateHistory(R, self, data, url, true),
}

const navigatorWindow = (self: Platform): WindowState => windowState(StateImpl.state(self as NavigatorImpl).window)

const Navigator = {
  get_userAgent: (_: Realm, self: Platform) => runtime(navigatorWindow(self)).userAgent,
  get_appCodeName: () => 'Mozilla',
  get_appName: () => 'Netscape',
  get_appVersion: (_: Realm, self: Platform) => runtime(navigatorWindow(self)).userAgent.replace(/^Mozilla\//, ''),
  get_platform: () => '',
  get_product: () => 'Gecko',
  get_productSub: () => '20030107',
  get_vendor: () => 'Apple Computer, Inc.',
  get_vendorSub: () => '',
  get_oscpu: () => '',
  taintEnabled: () => false,
  get_language: () => 'en-US',
  get_languages: () => ['en-US', 'en'],
  get_onLine: () => true,
  get_cookieEnabled: () => true,
  get_hardwareConcurrency: () => availableParallelism(),
  get_webdriver: () => false,
  get_pdfViewerEnabled: () => false,
  javaEnabled: () => false,
  get_maxTouchPoints: () => 0,
  registerProtocolHandler: () => {},
  unregisterProtocolHandler: () => {},
}

const Screen = {
  get_availWidth: (_: Realm, self: Platform) =>
    runtime(windowState(StateImpl.state(self as ScreenImpl).window)).innerWidth,
  get_availHeight: (_: Realm, self: Platform) =>
    runtime(windowState(StateImpl.state(self as ScreenImpl).window)).innerHeight,
  get_width: (_: Realm, self: Platform) => runtime(windowState(StateImpl.state(self as ScreenImpl).window)).innerWidth,
  get_height: (_: Realm, self: Platform) =>
    runtime(windowState(StateImpl.state(self as ScreenImpl).window)).innerHeight,
  get_colorDepth: () => 24,
  get_pixelDepth: () => 24,
}

const BarProp = {
  get_visible: () => true,
}

interface StorageState {
  map: Map<string, string>
}

class StorageImpl extends StateImpl<StorageState> {}

const storageMap = (self: Platform): Map<string, string> => StateImpl.state(self as StorageImpl).map

const localStorages = new Map<string, Map<string, string>>()

const Storage = {
  get_length: (_: Realm, self: Platform) => storageMap(self).size,
  key: (_: Realm, self: Platform, index: number) => [...storageMap(self).keys()][index] ?? null,
  getItem: (_: Realm, self: Platform, key: string) => storageMap(self).get(key) ?? null,
  setItem(_: Realm, self: Platform, key: string, value: string): void {
    storageMap(self).set(key, value)
  },
  removeItem(_: Realm, self: Platform, key: string): void {
    storageMap(self).delete(key)
  },
  clear(_: Realm, self: Platform): void {
    storageMap(self).clear()
  },
  supportedPropertyNames: (_: Realm, self: Platform) => [...storageMap(self).keys()],
  namedGetter: (_: Realm, self: Platform, key: string) => storageMap(self).get(key) ?? null,
  namedSetter(_: Realm, self: Platform, key: string, value: string): void {
    storageMap(self).set(key, value)
  },
  namedDeleter(_: Realm, self: Platform, key: string): void {
    storageMap(self).delete(key)
  },
}

const cached = <T extends object>(
  data: WindowRuntime,
  key: 'location' | 'history' | 'navigator' | 'screen' | 'bars' | 'localStorage' | 'sessionStorage',
  build: () => T,
): T => (data[key] ??= build()) as T

const Window = {
  get_window: (_: Realm, self: Platform) => globalOf(windowState(self)),
  get_self: (_: Realm, self: Platform) => globalOf(windowState(self)),
  get_frames: (_: Realm, self: Platform) => globalOf(windowState(self)),
  get_parent(_: Realm, self: Platform): object {
    const R = windowState(self).realm
    return R.frame === undefined ? globalOf(windowState(self)) : R.frame.parent.global
  },
  get_top(_: Realm, self: Platform): object {
    let R = windowState(self).realm
    while (R.frame !== undefined) {
      R = R.frame.parent
    }
    return R.global
  },
  get_document: (_: Realm, self: Platform) => wrap(windowState(self).document),
  get_name: (_: Realm, self: Platform) => windowState(self).name,
  set_name(_: Realm, self: Platform, value: string): void {
    windowState(self).name = value
  },
  get_location: (R: Realm, self: Platform) =>
    cached(runtime(windowState(self)), 'location', () =>
      create(R, IFACE.Location, LocationImpl, [{ window: self as WindowImpl }]),
    ),
  get_history: (R: Realm, self: Platform) =>
    cached(runtime(windowState(self)), 'history', () =>
      create(R, IFACE.History, HistoryImpl, [{ window: self as WindowImpl }]),
    ),
  get_navigator: (R: Realm, self: Platform) =>
    cached(runtime(windowState(self)), 'navigator', () =>
      create(R, IFACE.Navigator, NavigatorImpl, [{ window: self as WindowImpl }]),
    ),
  get_clientInformation: (R: Realm, self: Platform) => Window.get_navigator(R, self),
  get_screen: (R: Realm, self: Platform) =>
    cached(runtime(windowState(self)), 'screen', () =>
      create(R, IFACE.Screen, ScreenImpl, [{ window: self as WindowImpl }]),
    ),
  get_locationbar: (R: Realm, self: Platform) => bar(R, self),
  get_menubar: (R: Realm, self: Platform) => bar(R, self),
  get_personalbar: (R: Realm, self: Platform) => bar(R, self),
  get_scrollbars: (R: Realm, self: Platform) => bar(R, self),
  get_statusbar: (R: Realm, self: Platform) => bar(R, self),
  get_toolbar: (R: Realm, self: Platform) => bar(R, self),
  get_status: () => '',
  set_status: () => {},
  close(_: Realm, self: Platform): void {
    closeWindow(windowState(self))
  },
  get_closed: (_: Realm, self: Platform) => windowState(self).closed,
  stop: () => {},
  focus: () => {},
  blur: () => {},
  get_length: (_: Realm, self: Platform) => hooks.frames(windowState(self).realm).length,
  get_opener: () => null,
  set_opener: () => {},
  get_frameElement(_: Realm, self: Platform): object | null {
    const frame = windowState(self).realm.frame
    return frame === undefined ? null : wrap(frame.element)
  },
  open: () => null,
  get_originAgentCluster: () => false,
  alert(R: Realm): void {
    R.notImplemented?.('window.alert')
  },
  confirm(R: Realm): boolean {
    R.notImplemented?.('window.confirm')
    return false
  },
  prompt(R: Realm): string | null {
    R.notImplemented?.('window.prompt')
    return null
  },
  print(R: Realm): void {
    R.notImplemented?.('window.print')
  },
  postMessage(R: Realm, self: Platform, message: unknown, targetOrigin: unknown): void {
    void targetOrigin
    const state = windowState(self)
    const data = structuredClone(message)
    setTimeout(() => {
      if (!state.closed) {
        fire(
          R,
          globalOf(state),
          'message',
          { data, origin: documentURL(state).origin, source: globalOf(state), lastEventId: '', ports: [] },
          IFACE.MessageEvent,
        )
      }
    }, 0)
  },
  captureEvents: () => {},
  releaseEvents: () => {},
  get_event: (_: Realm, self: Platform) => windowState(self).currentEvent,
  get_origin: (_: Realm, self: Platform) => documentURL(windowState(self)).origin,
  get_isSecureContext(_: Realm, self: Platform): boolean {
    const url = documentURL(windowState(self))
    return (
      url.protocol === 'https:' ||
      url.protocol === 'wss:' ||
      url.hostname === 'localhost' ||
      url.hostname === '127.0.0.1' ||
      url.protocol === 'file:' ||
      url.protocol === 'about:'
    )
  },
  get_crossOriginIsolated: () => false,
  reportError: (R: Realm, _: Platform, error: unknown) => reportException(R, error),
  btoa(R: Realm, _: Platform, data: string): string {
    for (let i = 0; i < data.length; i++) {
      if (data.charCodeAt(i) > 0xff) {
        throw domException(
          R,
          'InvalidCharacterError',
          'The string to be encoded contains characters outside of the Latin1 range.',
        )
      }
    }
    return Buffer.from(data, 'latin1').toString('base64')
  },
  atob: (R: Realm, _: Platform, data: string) => forgivingBase64Decode(R, data),
  setTimeout: (R: Realm, self: Platform, handler: unknown, timeout = 0, ...args: unknown[]) =>
    timerInitialization(R, self, handler, timeout, args, false),
  clearTimeout: (_: Realm, self: Platform, id = 0) => clearTimer(self, id),
  setInterval: (R: Realm, self: Platform, handler: unknown, timeout = 0, ...args: unknown[]) =>
    timerInitialization(R, self, handler, timeout, args, true),
  clearInterval: (_: Realm, self: Platform, id = 0) => clearTimer(self, id),
  queueMicrotask(R: Realm, _: Platform, callback: Function): void {
    queueMicrotask(() => {
      try {
        Reflect.apply(callback, undefined, [])
      } catch (error) {
        reportException(R, error)
      }
    })
  },
  structuredClone: (_: Realm, __: Platform, value: unknown, options: StructuredSerializeOptions) =>
    structuredClone(value, options),
  requestAnimationFrame(R: Realm, self: Platform, callback: Function): number {
    const state = windowState(self)
    const data = runtime(state)
    const id = ++data.nextFrame
    data.frames.set(
      id,
      setTimeout(() => {
        data.frames.delete(id)
        if (state.closed) {
          return
        }
        try {
          Reflect.apply(callback, undefined, [performance.now() + performance.timeOrigin - R.timeOrigin])
        } catch (error) {
          reportException(R, error)
        }
      }, 16),
    )
    return id
  },
  cancelAnimationFrame(_: Realm, self: Platform, id: number): void {
    const frames = runtime(windowState(self)).frames
    const frame = frames.get(id)
    if (frame !== undefined) {
      clearTimeout(frame)
      frames.delete(id)
    }
  },
  get_localStorage(R: Realm, self: Platform): object {
    const state = windowState(self)
    return cached(runtime(state), 'localStorage', () => {
      const origin = documentURL(state).origin
      let map = localStorages.get(origin)
      if (map === undefined) {
        map = new Map()
        localStorages.set(origin, map)
      }
      return create(R, IFACE.Storage, StorageImpl, [{ map }])
    })
  },
  get_sessionStorage: (R: Realm, self: Platform) =>
    cached(runtime(windowState(self)), 'sessionStorage', () =>
      create(R, IFACE.Storage, StorageImpl, [{ map: new Map() }]),
    ),
  get_innerWidth: (_: Realm, self: Platform) => runtime(windowState(self)).innerWidth,
  get_innerHeight: (_: Realm, self: Platform) => runtime(windowState(self)).innerHeight,
  get_outerWidth: (_: Realm, self: Platform) => runtime(windowState(self)).innerWidth,
  get_outerHeight: (_: Realm, self: Platform) => runtime(windowState(self)).innerHeight,
  get_scrollX: (_: Realm, self: Platform) => runtime(windowState(self)).scrollX,
  get_pageXOffset: (_: Realm, self: Platform) => runtime(windowState(self)).scrollX,
  get_scrollY: (_: Realm, self: Platform) => runtime(windowState(self)).scrollY,
  get_pageYOffset: (_: Realm, self: Platform) => runtime(windowState(self)).scrollY,
  get_screenX: () => 0,
  get_screenLeft: () => 0,
  get_screenY: () => 0,
  get_screenTop: () => 0,
  get_devicePixelRatio: () => 1,
  moveTo: () => {},
  moveBy: () => {},
  resizeTo: () => {},
  resizeBy: () => {},
  scroll: (R: Realm, self: Platform, ...args: unknown[]) => scrollWindow(R, self, args, false),
  scrollTo: (R: Realm, self: Platform, ...args: unknown[]) => scrollWindow(R, self, args, false),
  scrollBy: (R: Realm, self: Platform, ...args: unknown[]) => scrollWindow(R, self, args, true),
  matchMedia: (R: Realm, self: Platform, query: string) =>
    create(R, IFACE.MediaQueryList, MediaQueryListImpl, [{ window: self as WindowImpl, media: query.trim() }]),
}

function scrollWindow(R: Realm, self: Platform, args: unknown[], relative: boolean): void {
  const data = runtime(windowState(self))
  let x: number | undefined
  let y: number | undefined
  if (args.length >= 2) {
    x = args[0] as number
    y = args[1] as number
  } else if (typeof args[0] === 'object' && args[0] !== null) {
    x = (args[0] as { left?: number }).left
    y = (args[0] as { top?: number }).top
  }
  const nextX = x === undefined ? data.scrollX : (relative ? data.scrollX : 0) + (Number.isFinite(x) ? x : 0)
  const nextY = y === undefined ? data.scrollY : (relative ? data.scrollY : 0) + (Number.isFinite(y) ? y : 0)
  void R
  data.scrollX = Math.max(0, nextX)
  data.scrollY = Math.max(0, nextY)
}

const toPixels = (value: string): number | null => {
  const match = /^(-?[\d.]+)(px|em|rem)?$/.exec(value.trim())
  if (match === null) {
    return null
  }
  const number = Number(match[1])
  return match[2] === 'em' || match[2] === 'rem' ? number * 16 : number
}

const FEATURES: Record<string, string> = {
  orientation: '',
  'prefers-color-scheme': 'light',
  'prefers-reduced-motion': 'no-preference',
  'prefers-contrast': 'no-preference',
  'prefers-reduced-transparency': 'no-preference',
  'forced-colors': 'none',
  hover: 'hover',
  'any-hover': 'hover',
  pointer: 'fine',
  'any-pointer': 'fine',
  'display-mode': 'browser',
  scripting: 'enabled',
  'color-gamut': 'srgb',
}

function evaluateFeature(feature: string, width: number, height: number): boolean {
  const range = /^([a-z-]+)\s*(<=|>=|<|>|=)\s*(.+)$/.exec(feature)
  if (range !== null && (range[1] === 'width' || range[1] === 'height')) {
    const actual = range[1] === 'width' ? width : height
    const expected = toPixels(range[3])
    if (expected === null) {
      return false
    }
    switch (range[2]) {
      case '<=':
        return actual <= expected
      case '>=':
        return actual >= expected
      case '<':
        return actual < expected
      case '>':
        return actual > expected
      default:
        return actual === expected
    }
  }
  const [rawName, rawValue] = feature.split(':').map((part) => part.trim())
  const name = rawName.toLowerCase()
  const value = rawValue?.toLowerCase()
  const dimension = (actual: number, kind: string): boolean => {
    const expected = value === undefined ? null : toPixels(value)
    if (expected === null) {
      return value === undefined && actual > 0
    }
    return kind === 'min' ? actual >= expected : kind === 'max' ? actual <= expected : actual === expected
  }
  switch (name) {
    case 'width':
    case 'device-width':
      return dimension(width, '')
    case 'min-width':
    case 'min-device-width':
      return dimension(width, 'min')
    case 'max-width':
    case 'max-device-width':
      return dimension(width, 'max')
    case 'height':
    case 'device-height':
      return dimension(height, '')
    case 'min-height':
      return dimension(height, 'min')
    case 'max-height':
      return dimension(height, 'max')
    case 'orientation':
      return value === undefined || value === (height >= width ? 'portrait' : 'landscape')
    case 'min-resolution':
    case 'max-resolution':
    case 'resolution':
      return true
    case 'color':
      return true
    default:
      return (
        name in FEATURES &&
        (value === undefined
          ? FEATURES[name] !== 'none' && FEATURES[name] !== 'no-preference'
          : FEATURES[name] === value)
      )
  }
}

export function evaluateMediaQuery(query: string, width: number, height: number): boolean {
  if (query.trim() === '') {
    return true
  }
  return query.split(',').some((part) => {
    let text = part.trim().toLowerCase()
    let negate = false
    if (text.startsWith('not ')) {
      negate = true
      text = text.slice(4)
    } else if (text.startsWith('only ')) {
      text = text.slice(5)
    }
    const tokens = text.split(/\s+and\s+/)
    const matches = tokens.every((token) => {
      const trimmed = token.trim()
      if (trimmed === 'all' || trimmed === 'screen') {
        return true
      }
      if (trimmed === 'print' || trimmed === 'speech' || trimmed === '') {
        return false
      }
      const feature = /^\((.*)\)$/.exec(trimmed)
      return feature !== null && evaluateFeature(feature[1].trim(), width, height)
    })
    return negate ? !matches : matches
  })
}

interface MediaQueryListState {
  window: WindowImpl
  media: string
}

class MediaQueryListImpl extends EventTargetStateImpl<MediaQueryListState> {}

const mediaState = (self: Platform): MediaQueryListState => EventTargetStateImpl.state(self as MediaQueryListImpl)

const MediaQueryList = {
  get_media: (_: Realm, self: Platform) => mediaState(self).media,
  get_matches(_: Realm, self: Platform): boolean {
    const state = mediaState(self)
    const data = runtime(windowState(state.window))
    return evaluateMediaQuery(state.media, data.innerWidth, data.innerHeight)
  },
  addListener(R: Realm, self: Platform, callback: object | null): void {
    addEventListener(R, self as MediaQueryListImpl, 'change', callback, false)
  },
  removeListener(_: Realm, self: Platform, callback: object | null): void {
    removeEventListener(self as MediaQueryListImpl, 'change', callback, false)
  },
}

const bar = (R: Realm, self: Platform): object =>
  cached(runtime(windowState(self)), 'bars', () =>
    create(R, IFACE.BarProp, BarPropImpl, [{ window: self as WindowImpl }]),
  )

export const windowImplementations = { Window, Location, History, Navigator, Screen, BarProp, Storage, MediaQueryList }

export function newRuntime(url: string, userAgent: string, width: number, height: number): WindowRuntime {
  return {
    timers: new Map(),
    nextTimer: 0,
    frames: new Map(),
    nextFrame: 0,
    innerWidth: width,
    innerHeight: height,
    scrollX: 0,
    scrollY: 0,
    entries: [{ url, state: null }],
    index: 0,
    userAgent,
  }
}

export { windowObject, callUserObject, Platform }
