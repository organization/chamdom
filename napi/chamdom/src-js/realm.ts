import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'

import source, { hash } from './generated/interfaces.ts'
import { END, IFACE, PARENT } from './generated/ids.ts'
import { H } from './host.ts'
import { implementations } from './impl/index.ts'
import type { WindowImpl } from './objects.ts'
import { contextOptions, scriptOptions } from './modules.ts'
import { realmsByPrototype } from './platform.ts'
import type { FetchedResource, NetworkFetcher } from './redirects.ts'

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
  children: Realm[]
  loadResource: ((url: string) => string | null) | undefined
  loadBinary: ((url: string) => Uint8Array | null) | undefined
  fetchResource:
    | ((url: string, element: object | null, signal: AbortSignal) => Promise<Uint8Array | FetchedResource | null>)
    | undefined
  fetchNetwork: NetworkFetcher | undefined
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
  evaluate: (code: string) => unknown
  intrinsics: {
    Array: ArrayConstructor
    Promise: PromiseConstructor
    Object: ObjectConstructor
    Error: ErrorConstructor
    TypeError: TypeErrorConstructor
    RangeError: RangeErrorConstructor
    Reflect: typeof Reflect
    Uint8ClampedArray: Uint8ClampedArrayConstructor
    Uint8Array: Uint8ArrayConstructor
    ArrayBuffer: ArrayBufferConstructor
    Float32Array: Float32ArrayConstructor
    Float64Array: Float64ArrayConstructor
    SyntaxError: SyntaxErrorConstructor
    JSON: JSON
  }
}

let script: vm.Script | undefined
let cacheWritten = false

const cacheFile = join(tmpdir(), `chamdom-${hash}-${process.version}-${process.arch}.v8cache`)

function readCache(): Buffer | undefined {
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
    cacheWritten = cachedData !== undefined && !script.cachedDataRejected
  }
  return script
}

function writeCache(): void {
  cacheWritten = true
  const temporary = `${cacheFile}.${process.pid}`
  try {
    writeFileSync(temporary, script!.createCachedData())
    renameSync(temporary, cacheFile)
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
  const intrinsics =
    context === undefined
      ? {
          Array,
          Promise,
          Object,
          Error,
          TypeError,
          RangeError,
          Reflect,
          Uint8ClampedArray,
          Uint8Array,
          ArrayBuffer,
          Float32Array,
          Float64Array,
          SyntaxError,
          JSON,
        }
      : (vm.runInContext(
          '({ Array, Promise, Object, Error, TypeError, RangeError, Reflect, Uint8ClampedArray, Uint8Array, ArrayBuffer, Float32Array, Float64Array, SyntaxError, JSON })',
          context,
        ) as Realm['intrinsics'])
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
    fetchResource: undefined,
    fetchNetwork: undefined,
    requests: new AbortController(),
    loadSubresources: true,
    storageQuota: 5_000_000,
    visual: true,
    cookies: undefined,
    onError: undefined,
    onCSSError: undefined,
    top: undefined,
    urlOnlyNavigation: false,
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
