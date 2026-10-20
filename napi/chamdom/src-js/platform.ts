import type { Realm } from './realm.ts'

const proxied = new WeakMap<object, Platform>()
const proxies = new WeakMap<Platform, object>()
const kept = new WeakMap<Platform, object>()

export class Platform {
  #iface: number

  constructor(iface: number) {
    this.#iface = iface
  }

  static keep(target: Platform, value: object | undefined): void {
    if (value === undefined) {
      kept.delete(target)
    } else {
      kept.set(target, value)
    }
  }

  static target(value: unknown, start: number, end: number): Platform | null {
    if (typeof value !== 'object' || value === null) {
      return typeof value === 'function' ? Platform.targetOfProxy(value, start, end) : null
    }
    if (#iface in value) {
      const iface = value.#iface
      return iface >= start && iface < end ? value : null
    }
    return Platform.targetOfProxy(value, start, end)
  }

  static targetOfProxy(value: object, start: number, end: number): Platform | null {
    const target = proxied.get(value)
    if (target === undefined) {
      return null
    }
    const iface = target.#iface
    return iface >= start && iface < end ? target : null
  }

  static unwrap(value: object): Platform | null {
    if (#iface in value) {
      return value
    }
    return proxied.get(value) ?? null
  }

  static iface(value: Platform): number {
    return value.#iface
  }

  static is(value: unknown): value is Platform {
    return typeof value === 'object' && value !== null && (#iface in value || proxied.has(value))
  }
}

export const proxyOf = (target: Platform): object => proxies.get(target) ?? target

export const registerProxy = (proxy: object, target: Platform): void => {
  proxied.set(proxy, target)
  proxies.set(target, proxy)
}

export function create<T extends Platform>(
  R: Realm,
  iface: number,
  Impl: new (iface: number, ...args: never[]) => T,
  args: unknown[] = [],
  newTarget?: Function,
): T {
  const target = Reflect.construct(Impl, [iface, ...args], newTarget ?? R.classes[iface]) as T
  const unforgeable = R.unforgeable[iface]
  if (unforgeable !== undefined) {
    Object.defineProperties(target, Object.getOwnPropertyDescriptors(unforgeable))
  }
  const handler = R.legacy[iface]
  if (handler !== undefined) {
    const proxy = new Proxy(target, handler)
    registerProxy(proxy, target)
    return proxy as unknown as T
  }
  return target
}
