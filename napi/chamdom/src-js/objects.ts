import { Platform } from './platform';
import type { Listener, NodeExtra, WindowState } from './types/common';

export class EventTargetImpl extends Platform {
  #listeners: Map<string, Listener[]> | undefined;
  #handlers: Map<string, { value: unknown; listener?: Listener }> | undefined;
  #captureCount = 0;

  static listeners(target: EventTargetImpl): Map<string, Listener[]> {
    return (target.#listeners ??= new Map<string, Listener[]>());
  }

  static peekListeners(target: EventTargetImpl): Map<string, Listener[]> | undefined {
    return target.#listeners;
  }

  static handlers(target: EventTargetImpl): Map<string, { value: unknown; listener?: Listener }> {
    return (target.#handlers ??= new Map<string, { value: unknown; listener?: Listener }>());
  }

  static peekHandlers(target: EventTargetImpl): Map<string, { value: unknown; listener?: Listener }> | undefined {
    return target.#handlers;
  }

  static captureCount(target: EventTargetImpl): number {
    return target.#captureCount;
  }

  static adjustCapture(target: EventTargetImpl, delta: number): void {
    target.#captureCount += delta;
  }

  static isEventTarget(value: unknown): value is EventTargetImpl {
    return typeof value === 'object' && value !== null && #listeners in value;
  }
}

export class NodeImpl extends EventTargetImpl {
  #extra: NodeExtra | undefined;
  #childNodes: object | undefined;

  constructor(iface: number, id: number) {
    super(iface, id);
  }

  static id(node: NodeImpl): number {
    return Platform.id(node);
  }

  static extra(node: NodeImpl): NodeExtra {
    return (node.#extra ??= {});
  }

  static childNodes(node: NodeImpl): object | undefined {
    return node.#childNodes;
  }

  static setChildNodes(node: NodeImpl, list: object): object {
    node.#childNodes = list;
    return list;
  }

  static isNode(value: unknown): value is NodeImpl {
    return Platform.isNode(value);
  }
}

export class StateImpl<S> extends Platform {
  #state: S;

  constructor(iface: number, state: S) {
    super(iface);
    this.#state = state;
  }

  static state<S>(value: StateImpl<S>): S {
    return value.#state;
  }
}

export class EventTargetStateImpl<S> extends EventTargetImpl {
  #state: S;

  constructor(iface: number, state: S) {
    super(iface);
    this.#state = state;
  }

  static state<S>(value: EventTargetStateImpl<S>): S {
    return value.#state;
  }
}

export class WindowImpl extends EventTargetStateImpl<WindowState> {
  #window = true;

  static [Symbol.hasInstance](value: unknown): boolean {
    return typeof value === 'object' && value !== null && #window in value && value.#window;
  }
}
