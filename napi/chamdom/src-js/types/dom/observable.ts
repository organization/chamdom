import type { AbortSignalImpl } from '../../impl/events';
import type { SubscriberImpl } from '../../impl/observable';
import type { Callable } from '../common';
import type { Realm } from '../realm';

export interface InternalObserver {
  next: (value: unknown) => void;
  error: (error: unknown) => void;
  complete: () => void;
}

export interface SubscriberState {
  realm: Realm;
  observers: InternalObserver[];
  teardowns: Callable[];
  signal: AbortSignalImpl;
  active: boolean;
}

export interface ObservableState {
  realm: Realm;
  callback: Callable | null;
  steps: ((subscriber: SubscriberImpl) => void) | null;
  subscriber: SubscriberImpl | null;
}

export interface SubscribeOptions {
  signal?: object;
}

export interface ObserverDictionary {
  next?: Callable;
  error?: Callable;
  complete?: Callable;
}

export interface InspectorDictionary extends ObserverDictionary {
  subscribe?: Callable;
  abort?: Callable;
}

export interface IteratorRecord {
  iterator: object;
  next: unknown;
  done: boolean;
}

export interface FlatMapState {
  index: number;
  outerCompleted: boolean;
  queue: unknown[];
  innerActive: boolean;
}

export interface SwitchMapState {
  index: number;
  outerCompleted: boolean;
  inner: AbortSignalImpl | null;
}

export interface PromiseCapability {
  promise: Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}
