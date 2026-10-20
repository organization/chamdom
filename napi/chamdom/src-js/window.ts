import { IFACE } from './generated/ids.ts'
import { registerDocument } from './impl/document.ts'
import { hooks } from './impl/hooks.ts'
import { releaseRealm } from './impl/index.ts'
import { closeWindow, newRuntime } from './impl/window.ts'
import { binding } from './native.ts'
import { WindowImpl, type WindowState, EventTargetStateImpl } from './objects.ts'
import { Platform, create, registerProxy } from './platform.ts'
import { createRealm, type Realm } from './realm.ts'
import { documentRealms } from './wrap.ts'
import { loadDocument, type ScriptLoader } from './loader.ts'

export interface WindowOptions {
  url?: string
  html?: string
  isolated?: boolean
  userAgent?: string
  width?: number
  height?: number
  referrer?: string
  console?: Console
  onNotImplemented?: (message: string) => void
  runScripts?: boolean
  loadScript?: ScriptLoader
  beforeLoad?: (window: Window & typeof globalThis) => void
}

const DEFAULT_USER_AGENT = `Mozilla/5.0 (${process.platform}) AppleWebKit/537.36 (KHTML, like Gecko) chamdom/0.0.0`

hooks.registerRealm = (document, R) => {
  documentRealms[document] ??= R
}

export function createWindow(options: WindowOptions = {}): Window & typeof globalThis {
  const isolated = options.isolated === true || options.runScripts === true
  const url = new URL(options.url ?? 'about:blank').href
  const R = createRealm(isolated)
  const document = binding.parseHtml(options.html ?? '', false)
  hooks.registerParsedShadowRoots(document)
  registerDocument(R, document, {
    url,
    contentType: 'text/html',
    readyState: 'complete',
    browsingContext: true,
    referrer: options.referrer ?? '',
  })
  R.document = document
  R.notImplemented = options.onNotImplemented
  const state: WindowState = {
    realm: R,
    document,
    currentEvent: undefined,
    closed: false,
    name: '',
    runtime: newRuntime(url, options.userAgent ?? DEFAULT_USER_AGENT, options.width ?? 1024, options.height ?? 768),
    global: undefined,
  }
  const windowImpl = Platform.unwrap(create(R, IFACE.Window, WindowImpl, [state])) as WindowImpl
  const global = (R.context ?? windowImpl) as Record<PropertyKey, unknown>
  if (R.context !== undefined) {
    registerProxy(global, windowImpl)
    Object.setPrototypeOf(global, R.classes[IFACE.Window].prototype)
  }
  state.global = global
  R.global = global
  R.window = windowImpl
  for (const [name, value] of Object.entries(R.exposed)) {
    Object.defineProperty(global, name, { value, writable: true, enumerable: false, configurable: true })
  }
  if (R.globalDescriptors !== undefined) {
    Object.defineProperties(global, Object.getOwnPropertyDescriptors(R.globalDescriptors))
  }
  const unforgeable = R.unforgeable[IFACE.Window]
  if (unforgeable !== undefined && R.context !== undefined) {
    Object.defineProperties(global, Object.getOwnPropertyDescriptors(unforgeable))
  }
  const extras: Record<string, unknown> = { console: options.console ?? console, performance }
  for (const [name, value] of Object.entries(extras)) {
    Object.defineProperty(global, name, { value, writable: true, enumerable: false, configurable: true })
  }
  const window = global as unknown as Window & typeof globalThis
  options.beforeLoad?.(window)
  if (options.runScripts === true) {
    loadDocument(R, options.loadScript)
  }
  return window
}

export function closeChamdomWindow(window: object): void {
  const target = Platform.unwrap(window)
  if (target instanceof WindowImpl) {
    const state = EventTargetStateImpl.state(target)
    closeWindow(state)
    if (state.released !== true) {
      state.released = true
      releaseRealm(state.realm)
    }
  }
}

export type { Realm }
