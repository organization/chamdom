import vm from 'node:vm'

import { IFACE } from '../generated/ids.ts'
import { domException } from '../errors.ts'
import { modulesSupported } from '../modules.ts'
import { StateImpl } from '../objects.ts'
import { type Platform, create } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { resourceBody } from '../redirects.ts'
import { baseURL } from './document.ts'

interface PaintDefinition {
  inputProperties: string[]
  inputArguments: string[]
  alpha: boolean
}

interface WorkletState {
  realm: Realm
  scope: vm.Context | null
  paints: Map<string, PaintDefinition>
}

class WorkletImpl extends StateImpl<WorkletState> {}

const workletState = (self: Platform): WorkletState => StateImpl.state(self as WorkletImpl)

const paintWorklets = new WeakMap<Realm, object>()

function isConstructor(value: unknown): boolean {
  if (typeof value !== 'function') {
    return false
  }
  try {
    Reflect.construct(function () {}, [], value)
    return true
  } catch {
    return false
  }
}

const strings = (value: unknown): string[] =>
  value === undefined ? [] : Array.from(value as Iterable<unknown>, String)

function paintScope(state: WorkletState): vm.Context {
  if (state.scope !== null) {
    return state.scope
  }
  const scope = vm.createContext({ devicePixelRatio: 1 })
  const ScopeTypeError = vm.runInContext('TypeError', scope) as TypeErrorConstructor
  scope.registerPaint = (name: unknown, paintCtor: unknown): void => {
    const text = String(name)
    if (text === '') {
      throw new ScopeTypeError('The paint name cannot be empty.')
    }
    if (state.paints.has(text)) {
      throw domException(state.realm, 'InvalidModificationError', `'${text}' is already registered.`)
    }
    const ctor = paintCtor as { inputProperties?: unknown; inputArguments?: unknown; contextOptions?: unknown }
    const inputProperties = strings(ctor.inputProperties)
    const inputArguments = strings(ctor.inputArguments)
    const options = ctor.contextOptions as { alpha?: unknown } | undefined
    if (!isConstructor(paintCtor)) {
      throw new ScopeTypeError('The paint class must be a constructor.')
    }
    const prototype = (paintCtor as { prototype?: unknown }).prototype
    if (typeof prototype !== 'object' || prototype === null) {
      throw new ScopeTypeError('The paint class must have a prototype object.')
    }
    if (typeof (prototype as { paint?: unknown }).paint !== 'function') {
      throw new ScopeTypeError('The paint class must have a paint method.')
    }
    state.paints.set(text, { inputProperties, inputArguments, alpha: options?.alpha !== false })
  }
  state.scope = scope
  return scope
}

async function moduleSource(R: Realm, url: string): Promise<string | null> {
  if (R.fetchResource === undefined) {
    return R.loadResource?.(url) ?? null
  }
  const result = await R.fetchResource(url, null, R.requests.signal).catch(() => null)
  const body = resourceBody(result)
  return body === null ? null : new TextDecoder().decode(body)
}

async function evaluate(scope: vm.Context, source: string, url: string): Promise<void> {
  if (!modulesSupported) {
    new vm.Script(source, { filename: url }).runInContext(scope)
    return
  }
  const module = new vm.SourceTextModule(source, { identifier: url, context: scope })
  if (module.moduleRequests.length > 0) {
    throw new (vm.runInContext('TypeError', scope) as TypeErrorConstructor)('Worklet modules cannot import.')
  }
  module.linkRequests([])
  module.instantiate()
  await module.evaluate()
}

const Worklet = {
  addModule(R: Realm, self: Platform, moduleURL: string): Promise<undefined> {
    const state = workletState(self)
    let url: string
    try {
      url = new URL(moduleURL, R.document === 0 ? undefined : baseURL(R.document)).href
    } catch {
      return R.intrinsics.Promise.reject(domException(R, 'SyntaxError', `'${moduleURL}' is not a valid URL.`))
    }
    return new R.intrinsics.Promise<undefined>((resolve, reject) => {
      void moduleSource(R, url).then(async (source) => {
        if (source === null) {
          reject(domException(R, 'AbortError', `The module '${url}' could not be loaded.`))
          return
        }
        try {
          await evaluate(paintScope(state), source, url)
          resolve(undefined)
        } catch (error) {
          reject(error)
        }
      })
    })
  },
}

export const workletImplementations = {
  Worklet,
  CSS: {
    get_paintWorklet(R: Realm): object {
      let worklet = paintWorklets.get(R)
      if (worklet === undefined) {
        worklet = create(R, IFACE.Worklet, WorkletImpl, [{ realm: R, scope: null, paints: new Map() }])
        paintWorklets.set(R, worklet)
      }
      return worklet
    },
  },
}
