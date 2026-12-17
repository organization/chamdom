import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'

import source, { hash } from './generated/interfaces.ts'
import { END, IFACE, PARENT } from './generated/ids.ts'
import { H } from './host.ts'
import { implementations } from './impl/index.ts'
import type { SocketOpener } from './impl/websocket.ts'
import type { WindowImpl } from './objects.ts'
import { contextOptions, scriptOptions } from './modules.ts'
import { proxyRealms, realmsByPrototype } from './platform.ts'
import type { BufferedFetcher, NetworkFetcher, ResourceFetcher, StreamFetcher } from './redirects.ts'

export interface FontOptions {
  system?: boolean
  faces?: (string | ArrayBuffer | ArrayBufferView)[]
  generic?: Record<string, string[]>
}

export type CSSError = { sheetText: string; cause: SyntaxError } | { url: string; base: string; cause: TypeError }

export interface Realm {
  classes: Function[]
  exposed: Record<string, Function>
  unforgeable: Record<number, object>
  unforgeableDescriptors: Record<number, PropertyDescriptorMap>
  legacy: Record<number, ProxyHandler<object>>
  globalDescriptors: Record<string, PropertyDescriptor> | undefined
  global: Record<PropertyKey, unknown>
  window: WindowImpl | undefined
  document: number
  context: object | undefined
  timeOrigin: number
  notImplemented: ((message: string) => void) | undefined
  runScripts: boolean
  frame: { element: number; parent: Realm; release?: () => void; navigation?: number } | undefined
  auxiliary?: {
    creator: number
    navigator: Realm
    sandbox?: string[]
    runScripts: boolean
    navigation?: number
    release?: () => void
  }
  children: Realm[]
  loadResource: ((url: string) => string | null) | undefined
  loadBinary: ((url: string) => Uint8Array | null) | undefined
  fetcher: ResourceFetcher | undefined
  fetchResource: BufferedFetcher | undefined
  fetchStream: StreamFetcher | undefined
  fetchNetwork: NetworkFetcher | undefined
  openSocket: SocketOpener | undefined
  requests: AbortController
  loadSubresources: boolean
  storageQuota: number
  visual: boolean
  cookies:
    | { get(url: string, http?: boolean): string; set(url: string, value: string, http?: boolean): void }
    | undefined
  onError: ((error: unknown) => void) | undefined
  onCSSError: ((error: CSSError) => void) | undefined
  top: { value: unknown } | undefined
  urlOnlyNavigation: boolean
  fonts: FontOptions | undefined
  evaluate: (code: string) => unknown
  intrinsics: Pick<typeof globalThis, (typeof INTRINSICS)[number]>
}

const INTRINSICS = [
  'Array',
  'Promise',
  'Object',
  'Reflect',
  'JSON',
  'Date',
  'RegExp',
  'Map',
  'Set',
  'Error',
  'EvalError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'TypeError',
  'URIError',
  'ArrayBuffer',
  'DataView',
  'Int8Array',
  'Uint8Array',
  'Uint8ClampedArray',
  'Int16Array',
  'Uint16Array',
  'Int32Array',
  'Uint32Array',
  'Float16Array',
  'Float32Array',
  'Float64Array',
  'BigInt64Array',
  'BigUint64Array',
] as const

let script: vm.Script | undefined
let cacheFile: string | undefined
let cacheWritten = false

function privateDirectory(): string | undefined {
  const uid = process.getuid?.()
  if (uid === undefined) {
    return tmpdir()
  }
  const directory = join(tmpdir(), `chamdom-${uid}`)
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const stat = lstatSync(directory)
    return stat.isDirectory() && stat.uid === uid && (stat.mode & 0o077) === 0 ? directory : undefined
  } catch {
    return undefined
  }
}

function readCache(): Buffer | undefined {
  const directory = privateDirectory()
  if (directory === undefined) {
    return undefined
  }
  cacheFile = join(directory, `chamdom-${hash}-${process.version}-${process.arch}.v8cache`)
  try {
    return readFileSync(cacheFile)
  } catch {
    return undefined
  }
}

function compiled(): vm.Script {
  if (script === undefined) {
    const cachedData = readCache()
    script = new vm.Script(source, { filename: 'chamdom:interfaces.js', cachedData })
    cacheWritten = cacheFile === undefined || (cachedData !== undefined && !script.cachedDataRejected)
  }
  return script
}

function writeCache(): void {
  cacheWritten = true
  const temporary = `${cacheFile}.${process.pid}`
  try {
    writeFileSync(temporary, script!.createCachedData(), { flag: 'wx' })
    renameSync(temporary, cacheFile!)
  } catch {
    rmSync(temporary, { force: true })
  }
}

type Factory = (I: unknown, host: unknown, realm: Realm) => Realm

export function createRealm(isolated: boolean): Realm {
  const context = isolated
    ? vm.createContext(
        vm.constants.DONT_CONTEXTIFY,
        contextOptions(() => realm),
      )
    : undefined
  const factory = (context === undefined ? compiled().runInThisContext() : compiled().runInContext(context)) as Factory
  const global = (context === undefined ? globalThis : vm.runInContext('globalThis', context)) as typeof globalThis
  const intrinsics = Object.fromEntries(INTRINSICS.map((name) => [name, global[name]])) as Realm['intrinsics']
  const realm: Realm = {
    classes: [],
    exposed: {},
    unforgeable: {},
    unforgeableDescriptors: {},
    legacy: {},
    globalDescriptors: undefined,
    global: (context ?? {}) as Record<PropertyKey, unknown>,
    window: undefined,
    document: 0,
    context,
    timeOrigin: performance.timeOrigin + performance.now(),
    notImplemented: undefined,
    runScripts: false,
    frame: undefined,
    children: [],
    loadResource: undefined,
    loadBinary: undefined,
    fetcher: undefined,
    fetchResource: undefined,
    fetchStream: undefined,
    fetchNetwork: undefined,
    openSocket: undefined,
    requests: new AbortController(),
    loadSubresources: true,
    storageQuota: 5_000_000,
    visual: true,
    cookies: undefined,
    onError: undefined,
    onCSSError: undefined,
    top: undefined,
    urlOnlyNavigation: false,
    fonts: undefined,
    evaluate:
      context === undefined
        ? (code) => vm.runInThisContext(code)
        : (code) => vm.runInContext(code, context, scriptOptions(realm)),
    intrinsics,
  }
  const R = realm
  if (context !== undefined) {
    realmsByPrototype.set(vm.runInContext('Function.prototype', context) as object, R)
    realmsByPrototype.set(intrinsics.Object.prototype, R)
    const revocable = global.Proxy.revocable
    global.Proxy.revocable = new Proxy(revocable, {
      apply(target, thisArg, args) {
        const result = Reflect.apply(target, thisArg, args) as { proxy: object; revoke: () => void }
        proxyRealms.set(result.proxy, R)
        return result
      },
    })
  }
  factory(implementations, H, R)
  if (!cacheWritten) {
    writeCache()
  }
  for (let iface = 0; iface < END.length; iface++) {
    const own = R.unforgeable[iface]
    const inherited = PARENT[iface] === -1 ? undefined : R.unforgeable[PARENT[iface]]
    if (inherited !== undefined && iface > PARENT[iface]) {
      R.unforgeable[iface] =
        own === undefined
          ? inherited
          : Object.defineProperties(Object.create(null), {
              ...Object.getOwnPropertyDescriptors(inherited),
              ...Object.getOwnPropertyDescriptors(own),
            })
    }
  }
  for (const [iface, unforgeable] of Object.entries(R.unforgeable)) {
    R.unforgeableDescriptors[Number(iface)] = Object.getOwnPropertyDescriptors(unforgeable)
  }
  return R
}

export const isInstance = (iface: number, candidate: number): boolean => candidate >= iface && candidate < END[iface]

export { IFACE }
