import { Platform } from './platform.ts'
import type { Realm } from './realm.ts'

export interface Listener {
  type: string
  callback: object
  capture: boolean
  passive: boolean
  once: boolean
  removed: boolean
}

export class EventTargetImpl extends Platform {
  #listeners: Map<string, Listener[]> | undefined
  #handlers: Map<string, { value: unknown; listener: Listener }> | undefined

  static listeners(target: EventTargetImpl): Map<string, Listener[]> {
    return (target.#listeners ??= new Map())
  }

  static peekListeners(target: EventTargetImpl): Map<string, Listener[]> | undefined {
    return target.#listeners
  }

  static handlers(target: EventTargetImpl): Map<string, { value: unknown; listener: Listener }> {
    return (target.#handlers ??= new Map())
  }

  static peekHandlers(target: EventTargetImpl): Map<string, { value: unknown; listener: Listener }> | undefined {
    return target.#handlers
  }

  static isEventTarget(value: unknown): value is EventTargetImpl {
    return typeof value === 'object' && value !== null && #listeners in value
  }
}

export interface NodeExtra {
  childNodes?: object
  children?: object
  classList?: object
  dataset?: object
  style?: object
  attributes?: object
  collections?: Map<string, object>
  attr?: AttrState
  [key: string]: unknown
}

export interface AttrState {
  element: number
  namespace: string | null
  prefix: string | null
  localName: string
  value: string
  document: number
}

export class NodeImpl extends EventTargetImpl {
  #id: number
  #extra: NodeExtra | undefined

  constructor(iface: number, id: number) {
    super(iface)
    this.#id = id
  }

  static id(node: NodeImpl): number {
    return node.#id
  }

  static extra(node: NodeImpl): NodeExtra {
    return (node.#extra ??= {})
  }

  static isNode(value: unknown): value is NodeImpl {
    return typeof value === 'object' && value !== null && #id in value
  }
}

export class StateImpl<S> extends Platform {
  #state: S

  constructor(iface: number, state: S) {
    super(iface)
    this.#state = state
  }

  static state<S>(value: StateImpl<S>): S {
    return value.#state
  }
}

export class EventTargetStateImpl<S> extends EventTargetImpl {
  #state: S

  constructor(iface: number, state: S) {
    super(iface)
    this.#state = state
  }

  static state<S>(value: EventTargetStateImpl<S>): S {
    return value.#state
  }
}

export interface WindowState {
  realm: Realm
  document: number
  currentEvent: unknown
  closed: boolean
  name: string
  [key: string]: unknown
}

export class WindowImpl extends EventTargetStateImpl<WindowState> {
  #window = true

  static [Symbol.hasInstance](value: unknown): boolean {
    return typeof value === 'object' && value !== null && #window in value && value.#window
  }
}
