import { isPromise } from 'node:util/types';

import { IFACE } from '../generated/ids';
import { type EventTargetImpl, EventTargetStateImpl, StateImpl } from '../objects';
import { Platform, create, proxyOf } from '../platform';
import {
  type AbortSignalImpl,
  abortState,
  addAbortAlgorithm,
  addEventListener,
  createAbortSignal,
  createDependentAbortSignal,
  removeAbortAlgorithm,
  reportException,
  resolveAbortSignal,
  signalAbort,
} from './events';
import { getProperty, isCallable, isObject } from '../schemas';
import type { AnyConstructor, Callable } from '../types/common';
import type {
  FlatMapState,
  InspectorDictionary,
  InternalObserver,
  IteratorRecord,
  ObservableState,
  ObserverDictionary,
  PromiseCapability,
  SubscribeOptions,
  SubscriberState,
  SwitchMapState,
} from '../types/dom';
import type { Realm } from '../types/realm';

export class SubscriberImpl extends StateImpl<SubscriberState> {}

class ObservableImpl extends StateImpl<ObservableState> {
  #observable = true;

  static [Symbol.hasInstance](value: unknown): boolean {
    return typeof value === 'object' && value !== null && #observable in value && value.#observable;
  }
}

const subscriberState = (subscriber: Platform): SubscriberState => StateImpl.state(subscriber as SubscriberImpl);
const observableState = (observable: Platform): ObservableState => StateImpl.state(observable as ObservableImpl);

const fullyActive = (R: Realm): boolean => R.window === undefined || !EventTargetStateImpl.state(R.window).closed;

const aborted = (signal: AbortSignalImpl): boolean => abortState(signal).aborted;

const optionsSignal = (R: Realm, options: SubscribeOptions): AbortSignalImpl | null =>
  options.signal === undefined ? null : resolveAbortSignal(R, options.signal);

const subscriberSignals = new WeakMap<SubscriberImpl, [AbortSignalImpl, () => void][]>();

const invokeReporting = (R: Realm, callback: Callable, args: unknown[]): void => {
  try {
    Reflect.apply(callback, undefined, args);
  } catch (error) {
    reportException(R, error);
  }
};

const removeFrom = <T>(list: T[], item: T): void => {
  const index = list.indexOf(item);
  if (index !== -1) {
    list.splice(index, 1);
  }
};

const closeSubscription = (subscriber: SubscriberImpl, reason?: unknown): void => {
  const state = subscriberState(subscriber);
  if (!state.active) {
    return;
  }
  state.active = false;
  const attached = subscriberSignals.get(subscriber);
  if (attached !== undefined) {
    subscriberSignals.delete(subscriber);
    for (const [signal, algorithm] of attached) {
      removeAbortAlgorithm(signal, algorithm);
    }
  }
  signalAbort(state.realm, state.signal, reason);
  for (const teardown of [...state.teardowns].reverse()) {
    if (!fullyActive(state.realm)) {
      return;
    }
    invokeReporting(state.realm, teardown, []);
  }
};

const subscriberNext = (subscriber: SubscriberImpl, value: unknown): void => {
  const state = subscriberState(subscriber);
  if (!state.active || !fullyActive(state.realm)) {
    return;
  }
  for (const observer of state.observers.slice()) {
    observer.next(value);
  }
};

const subscriberError = (subscriber: SubscriberImpl, error: unknown): void => {
  const state = subscriberState(subscriber);
  if (!state.active) {
    reportException(state.realm, error);
    return;
  }
  if (!fullyActive(state.realm)) {
    return;
  }
  closeSubscription(subscriber, error);
  for (const observer of state.observers.slice()) {
    observer.error(error);
  }
};

const subscriberComplete = (subscriber: SubscriberImpl): void => {
  const state = subscriberState(subscriber);
  if (!state.active || !fullyActive(state.realm)) {
    return;
  }
  closeSubscription(subscriber);
  for (const observer of state.observers.slice()) {
    observer.complete();
  }
};

const observeSignal = (subscriber: SubscriberImpl, observer: InternalObserver, signal: AbortSignalImpl): void => {
  const state = subscriberState(subscriber);
  const algorithm = (): void => {
    if (!state.active) {
      return;
    }
    removeFrom(state.observers, observer);
    if (state.observers.length === 0) {
      closeSubscription(subscriber, abortState(signal).reason);
    }
  };
  let attached = subscriberSignals.get(subscriber);
  if (attached === undefined) {
    attached = [];
    subscriberSignals.set(subscriber, attached);
  }
  attached.push([signal, algorithm]);
  addAbortAlgorithm(signal, algorithm);
};

const subscribeTo = (observable: ObservableImpl, observer: InternalObserver, signal: AbortSignalImpl | null): void => {
  const state = observableState(observable);
  if (!fullyActive(state.realm)) {
    return;
  }
  const existing = state.subscriber;
  if (existing !== null && subscriberState(existing).active) {
    subscriberState(existing).observers.push(observer);
    if (signal !== null) {
      if (aborted(signal)) {
        removeFrom(subscriberState(existing).observers, observer);
      } else {
        observeSignal(existing, observer, signal);
      }
    }
    return;
  }
  const subscriber = create(state.realm, IFACE.Subscriber, SubscriberImpl, [
    { realm: state.realm, observers: [observer], teardowns: [], signal: createAbortSignal(state.realm), active: true },
  ]);
  state.subscriber = subscriber;
  if (signal !== null) {
    if (aborted(signal)) {
      closeSubscription(subscriber, abortState(signal).reason);
    } else {
      observeSignal(subscriber, observer, signal);
    }
  }
  if (state.callback !== null) {
    try {
      Reflect.apply(state.callback, undefined, [proxyOf(subscriber)]);
    } catch (error) {
      subscriberError(subscriber, error);
    }
  } else {
    state.steps!(subscriber);
  }
};

const internalObserver = (R: Realm, observer: Callable | ObserverDictionary): InternalObserver => {
  if (isCallable(observer)) {
    return {
      next: (value) => invokeReporting(R, observer, [value]),
      error: (error) => reportException(R, error),
      complete: () => {},
    };
  }
  const { next, error, complete } = observer;
  return {
    next: next === undefined ? () => {} : (value) => invokeReporting(R, next, [value]),
    error:
      error === undefined ? (reason) => reportException(R, reason) : (reason) => invokeReporting(R, error, [reason]),
    complete: complete === undefined ? () => {} : () => invokeReporting(R, complete, []),
  };
};

const createObservable = (R: Realm, steps: (subscriber: SubscriberImpl) => void): ObservableImpl =>
  create(R, IFACE.Observable, ObservableImpl, [{ realm: R, callback: null, steps, subscriber: null }]);

const forwardTo = (subscriber: SubscriberImpl, next: (value: unknown) => void): InternalObserver => ({
  next,
  error: (error) => subscriberError(subscriber, error),
  complete: () => subscriberComplete(subscriber),
});

const mirror = (subscriber: SubscriberImpl): InternalObserver =>
  forwardTo(subscriber, (value) => subscriberNext(subscriber, value));

const getMethod = (R: Realm, value: object, key: PropertyKey): Callable | undefined => {
  const method = getProperty(value, key);
  if (method === undefined || method === null) {
    return undefined;
  }
  if (!isCallable(method)) {
    throw new R.intrinsics.TypeError(`${String(key)} is not a function.`);
  }
  return method;
};

const LAZY_NEXT = Symbol('next');

const iteratorFromMethod = (R: Realm, value: object, method: Callable, lazy = false): IteratorRecord => {
  const iterator: unknown = Reflect.apply(method, value, []);
  if (!isObject(iterator)) {
    throw new R.intrinsics.TypeError('The iterator method did not return an object.');
  }
  return { iterator, next: lazy ? LAZY_NEXT : (iterator as { next: unknown }).next, done: false };
};

const iteratorNext = (R: Realm, record: IteratorRecord): object => {
  let result: unknown;
  try {
    const next = record.next === LAZY_NEXT ? (record.iterator as { next: unknown }).next : record.next;
    if (typeof next !== 'function') {
      throw new R.intrinsics.TypeError('The iterator has no callable next() method.');
    }
    result = Reflect.apply(next, record.iterator, []);
  } catch (error) {
    record.done = true;
    throw error;
  }
  if (!isObject(result)) {
    record.done = true;
    throw new R.intrinsics.TypeError('The iterator result is not an object.');
  }
  return result;
};

const asyncFromSyncIterator = (R: Realm, sync: IteratorRecord): IteratorRecord => {
  const continuation = (result: object): Promise<unknown> => {
    const done = Boolean((result as { done: unknown }).done);
    return R.intrinsics.Promise.resolve((result as { value: unknown }).value).then((value) => ({ value, done }));
  };
  const iterator = {
    next: (): Promise<unknown> => {
      try {
        return continuation(iteratorNext(R, sync));
      } catch (error) {
        return R.intrinsics.Promise.reject(error);
      }
    },
    return: (value: unknown): Promise<unknown> => {
      try {
        const method = getMethod(R, sync.iterator, 'return');
        if (method === undefined) {
          return R.intrinsics.Promise.resolve({ value, done: true });
        }
        const result: unknown = Reflect.apply(method, sync.iterator, [value]);
        if (!isObject(result)) {
          throw new R.intrinsics.TypeError('The iterator return() method must return an Object.');
        }
        return continuation(result);
      } catch (error) {
        return R.intrinsics.Promise.reject(error);
      }
    },
  };
  return { iterator, next: iterator.next, done: false };
};

const getIterator = (R: Realm, value: object, kind: 'sync' | 'async'): IteratorRecord => {
  if (kind === 'async') {
    const method = getMethod(R, value, Symbol.asyncIterator);
    if (method !== undefined) {
      return iteratorFromMethod(R, value, method, true);
    }
  }
  const method = getMethod(R, value, Symbol.iterator);
  if (method === undefined) {
    throw new R.intrinsics.TypeError('The value is not iterable.');
  }
  const record = iteratorFromMethod(R, value, method);
  return kind === 'async' ? asyncFromSyncIterator(R, record) : record;
};

const iteratorClose = (R: Realm, record: IteratorRecord): void => {
  const method = getMethod(R, record.iterator, 'return');
  if (method === undefined) {
    return;
  }
  const result: unknown = Reflect.apply(method, record.iterator, []);
  if (!isObject(result)) {
    throw new R.intrinsics.TypeError('The iterator return() method must return an Object.');
  }
};

const asyncIteratorClose = (R: Realm, record: IteratorRecord, reason: unknown): void => {
  try {
    const method = getMethod(R, record.iterator, 'return');
    if (method === undefined) {
      return;
    }
    R.intrinsics.Promise.resolve(Reflect.apply(method, record.iterator, [reason])).then((result) => {
      if (!isObject(result)) {
        throw new R.intrinsics.TypeError('The iterator return() method must return an Object.');
      }
    });
  } catch (error) {
    R.intrinsics.Promise.reject(error);
  }
};

const nextFromAsyncIterator = (R: Realm, subscriber: SubscriberImpl, record: IteratorRecord): void => {
  if (aborted(subscriberState(subscriber).signal)) {
    return;
  }
  let nextPromise: Promise<unknown>;
  try {
    nextPromise = R.intrinsics.Promise.resolve(iteratorNext(R, record));
  } catch (error) {
    nextPromise = R.intrinsics.Promise.reject(error);
  }
  R.intrinsics.Promise.prototype.then.call(
    nextPromise,
    (result: unknown) => {
      if (!isObject(result)) {
        record.done = true;
        subscriberError(subscriber, new R.intrinsics.TypeError('The iterator result is not an object.'));
        return;
      }
      let value: unknown;
      try {
        if ((result as { done: unknown }).done) {
          record.done = true;
          subscriberComplete(subscriber);
          return;
        }
        value = (result as { value: unknown }).value;
      } catch (error) {
        record.done = true;
        subscriberError(subscriber, error);
        return;
      }
      subscriberNext(subscriber, value);
      nextFromAsyncIterator(R, subscriber, record);
    },
    (reason: unknown) => {
      record.done = true;
      subscriberError(subscriber, reason);
    },
  );
};

const fromIterable = (R: Realm, value: object, kind: 'sync' | 'async'): ObservableImpl => {
  return createObservable(R, (subscriber) => {
    const signal = subscriberState(subscriber).signal;
    if (aborted(signal)) {
      return;
    }
    let record: IteratorRecord;
    try {
      record = getIterator(R, value, kind);
    } catch (error) {
      subscriberError(subscriber, error);
      return;
    }
    if (aborted(signal)) {
      return;
    }
    addAbortAlgorithm(signal, () => {
      if (record.done) {
        return;
      }
      if (kind === 'async') {
        asyncIteratorClose(R, record, abortState(signal).reason);
      } else {
        iteratorClose(R, record);
      }
    });
    if (kind === 'async') {
      nextFromAsyncIterator(R, subscriber, record);
      return;
    }
    for (;;) {
      let next: unknown;
      try {
        const result = iteratorNext(R, record);
        if ((result as { done: unknown }).done) {
          record.done = true;
          subscriberComplete(subscriber);
          return;
        }
        next = (result as { value: unknown }).value;
      } catch (error) {
        record.done = true;
        subscriberError(subscriber, error);
        return;
      }
      subscriberNext(subscriber, next);
      if (aborted(signal)) {
        return;
      }
    }
  });
};

const toObservable = (R: Realm, value: unknown): ObservableImpl => {
  if (!isObject(value)) {
    throw new R.intrinsics.TypeError('Cannot convert a primitive value to an Observable.');
  }
  const target = Platform.unwrap(value);
  if (target instanceof ObservableImpl) {
    return target;
  }
  if (getMethod(R, value, Symbol.asyncIterator) !== undefined) {
    return fromIterable(R, value, 'async');
  }
  if (getMethod(R, value, Symbol.iterator) !== undefined) {
    return fromIterable(R, value, 'sync');
  }
  if (isPromise(value)) {
    return createObservable(R, (subscriber) => {
      R.intrinsics.Promise.prototype.then.call(
        value,
        (fulfilled: unknown) => {
          subscriberNext(subscriber, fulfilled);
          subscriberComplete(subscriber);
        },
        (reason: unknown) => subscriberError(subscriber, reason),
      );
    });
  }
  throw new R.intrinsics.TypeError('The value cannot be converted to an Observable.');
};

const switchMapNext = (
  R: Realm,
  value: unknown,
  subscriber: SubscriberImpl,
  mapper: Callable,
  state: SwitchMapState,
  controller: AbortSignalImpl,
): void => {
  let inner: ObservableImpl;
  try {
    const mapped: unknown = Reflect.apply(mapper, undefined, [value, state.index]);
    state.index++;
    inner = toObservable(R, mapped);
  } catch (error) {
    subscriberError(subscriber, error);
    return;
  }
  subscribeTo(
    inner,
    {
      next: (item) => subscriberNext(subscriber, item),
      error: (error) => subscriberError(subscriber, error),
      complete: () => {
        if (state.outerCompleted) {
          subscriberComplete(subscriber);
        } else {
          state.inner = null;
        }
      },
    },
    createDependentAbortSignal(R, [controller, subscriberState(subscriber).signal]),
  );
};

const promiseCapability = (R: Realm): PromiseCapability => {
  let resolve!: (value: unknown) => void;
  let reject!: (reason: unknown) => void;
  const promise = new R.intrinsics.Promise<unknown>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
};

const consume = (
  R: Realm,
  self: Platform,
  options: SubscribeOptions,
  observer: (capability: PromiseCapability, controller: AbortSignalImpl) => InternalObserver,
): Promise<unknown> => {
  const capability = promiseCapability(R);
  const controller = createAbortSignal(R);
  const outer = optionsSignal(R, options);
  const signal = createDependentAbortSignal(R, outer === null ? [controller] : [controller, outer]);
  if (aborted(signal)) {
    capability.reject(abortState(signal).reason);
    return capability.promise;
  }
  addAbortAlgorithm(signal, () => capability.reject(abortState(signal).reason));
  subscribeTo(self as ObservableImpl, observer(capability, controller), signal);
  return capability.promise;
};

const consumeWithoutController = (
  R: Realm,
  self: Platform,
  options: SubscribeOptions,
  observer: (capability: PromiseCapability) => InternalObserver,
): Promise<unknown> => {
  const capability = promiseCapability(R);
  const signal = optionsSignal(R, options);
  if (signal !== null) {
    if (aborted(signal)) {
      capability.reject(abortState(signal).reason);
      return capability.promise;
    }
    addAbortAlgorithm(signal, () => capability.reject(abortState(signal).reason));
  }
  subscribeTo(self as ObservableImpl, observer(capability), signal);
  return capability.promise;
};

const Observable = {
  construct(R: Realm, newTarget: AnyConstructor, callback: Callable): object {
    return create(
      R,
      IFACE.Observable,
      ObservableImpl,
      [{ realm: R, callback, steps: null, subscriber: null }],
      newTarget,
    );
  },
  subscribe(R: Realm, self: Platform, observer: Callable | ObserverDictionary, options: SubscribeOptions): void {
    subscribeTo(self as ObservableImpl, internalObserver(R, observer), optionsSignal(R, options));
  },
  static_from: (R: Realm, value: unknown) => toObservable(R, value),
  takeUntil(R: Realm, self: Platform, value: unknown): object {
    const notifier = toObservable(R, value);
    return createObservable(R, (subscriber) => {
      const signal = subscriberState(subscriber).signal;
      subscribeTo(
        notifier,
        {
          next: () => subscriberComplete(subscriber),
          error: () => subscriberComplete(subscriber),
          complete: () => {},
        },
        signal,
      );
      if (subscriberState(subscriber).active) {
        subscribeTo(self as ObservableImpl, mirror(subscriber), signal);
      }
    });
  },
  map(R: Realm, self: Platform, mapper: Callable): object {
    return createObservable(R, (subscriber) => {
      let index = 0;
      const observer = forwardTo(subscriber, (value) => {
        let mapped: unknown;
        try {
          mapped = Reflect.apply(mapper, undefined, [value, index]);
        } catch (error) {
          subscriberError(subscriber, error);
          return;
        }
        index++;
        subscriberNext(subscriber, mapped);
      });
      subscribeTo(self as ObservableImpl, observer, subscriberState(subscriber).signal);
    });
  },
  filter(R: Realm, self: Platform, predicate: Callable): object {
    return createObservable(R, (subscriber) => {
      let index = 0;
      const observer = forwardTo(subscriber, (value) => {
        let matches: boolean;
        try {
          matches = Boolean(Reflect.apply(predicate, undefined, [value, index]));
        } catch (error) {
          subscriberError(subscriber, error);
          return;
        }
        index++;
        if (matches) {
          subscriberNext(subscriber, value);
        }
      });
      subscribeTo(self as ObservableImpl, observer, subscriberState(subscriber).signal);
    });
  },
  take(R: Realm, self: Platform, amount: number): object {
    return createObservable(R, (subscriber) => {
      let remaining = amount;
      if (remaining === 0) {
        subscriberComplete(subscriber);
        return;
      }
      const observer = forwardTo(subscriber, (value) => {
        subscriberNext(subscriber, value);
        remaining--;
        if (remaining === 0) {
          subscriberComplete(subscriber);
        }
      });
      subscribeTo(self as ObservableImpl, observer, subscriberState(subscriber).signal);
    });
  },
  drop(R: Realm, self: Platform, amount: number): object {
    return createObservable(R, (subscriber) => {
      let remaining = amount;
      const observer = forwardTo(subscriber, (value) => {
        if (remaining > 0) {
          remaining--;
          return;
        }
        subscriberNext(subscriber, value);
      });
      subscribeTo(self as ObservableImpl, observer, subscriberState(subscriber).signal);
    });
  },
  flatMap(R: Realm, self: Platform, mapper: Callable): object {
    return createObservable(R, (subscriber) => {
      const state: FlatMapState = { index: 0, outerCompleted: false, queue: [], innerActive: false };
      const process = (value: unknown): void => {
        let inner: ObservableImpl;
        try {
          const mapped: unknown = Reflect.apply(mapper, undefined, [value, state.index]);
          state.index++;
          inner = toObservable(R, mapped);
        } catch (error) {
          subscriberError(subscriber, error);
          return;
        }
        subscribeTo(
          inner,
          {
            next: (item) => subscriberNext(subscriber, item),
            error: (error) => subscriberError(subscriber, error),
            complete: () => {
              if (state.queue.length > 0) {
                process(state.queue.shift());
                return;
              }
              state.innerActive = false;
              if (state.outerCompleted) {
                subscriberComplete(subscriber);
              }
            },
          },
          subscriberState(subscriber).signal,
        );
      };
      subscribeTo(
        self as ObservableImpl,
        {
          next: (value) => {
            if (state.innerActive) {
              state.queue.push(value);
              return;
            }
            state.innerActive = true;
            process(value);
          },
          error: (error) => subscriberError(subscriber, error),
          complete: () => {
            state.outerCompleted = true;
            if (!state.innerActive && state.queue.length === 0) {
              subscriberComplete(subscriber);
            }
          },
        },
        subscriberState(subscriber).signal,
      );
    });
  },
  switchMap(R: Realm, self: Platform, mapper: Callable): object {
    return createObservable(R, (subscriber) => {
      const state: SwitchMapState = { index: 0, outerCompleted: false, inner: null };
      subscribeTo(
        self as ObservableImpl,
        {
          next: (value) => {
            if (state.inner !== null) {
              signalAbort(R, state.inner, undefined);
            }
            const controller = createAbortSignal(R);
            state.inner = controller;
            switchMapNext(R, value, subscriber, mapper, state, controller);
          },
          error: (error) => subscriberError(subscriber, error),
          complete: () => {
            state.outerCompleted = true;
            if (state.inner === null) {
              subscriberComplete(subscriber);
            }
          },
        },
        subscriberState(subscriber).signal,
      );
    });
  },
  inspect(R: Realm, self: Platform, inspector: Callable | InspectorDictionary): object {
    const callbacks: InspectorDictionary = isCallable(inspector) ? { next: inspector } : inspector;
    return createObservable(R, (subscriber) => {
      if (callbacks.subscribe !== undefined) {
        try {
          Reflect.apply(callbacks.subscribe, undefined, []);
        } catch (error) {
          subscriberError(subscriber, error);
          return;
        }
      }
      const signal = subscriberState(subscriber).signal;
      const abort = callbacks.abort;
      const onAbort = abort === undefined ? null : (): void => invokeReporting(R, abort, [abortState(signal).reason]);
      if (onAbort !== null) {
        addAbortAlgorithm(signal, onAbort);
      }
      const removeAbort = (): void => {
        if (onAbort !== null) {
          removeAbortAlgorithm(signal, onAbort);
        }
      };
      const run = (callback: Callable | undefined, args: unknown[]): boolean => {
        if (callback === undefined) {
          return true;
        }
        try {
          Reflect.apply(callback, undefined, args);
          return true;
        } catch (error) {
          subscriberError(subscriber, error);
          return false;
        }
      };
      subscribeTo(
        self as ObservableImpl,
        {
          next: (value) => {
            if (callbacks.next !== undefined) {
              try {
                Reflect.apply(callbacks.next, undefined, [value]);
              } catch (error) {
                removeAbort();
                subscriberError(subscriber, error);
                return;
              }
            }
            subscriberNext(subscriber, value);
          },
          error: (error) => {
            removeAbort();
            if (run(callbacks.error, [error])) {
              subscriberError(subscriber, error);
            }
          },
          complete: () => {
            removeAbort();
            if (run(callbacks.complete, [])) {
              subscriberComplete(subscriber);
            }
          },
        },
        signal,
      );
    });
  },
  catch(R: Realm, self: Platform, callback: Callable): object {
    return createObservable(R, (subscriber) => {
      const signal = subscriberState(subscriber).signal;
      subscribeTo(
        self as ObservableImpl,
        {
          next: (value) => subscriberNext(subscriber, value),
          error: (error) => {
            let inner: ObservableImpl;
            try {
              inner = toObservable(R, Reflect.apply(callback, undefined, [error]));
            } catch (thrown) {
              subscriberError(subscriber, thrown);
              return;
            }
            subscribeTo(inner, mirror(subscriber), signal);
          },
          complete: () => subscriberComplete(subscriber),
        },
        signal,
      );
    });
  },
  finally(R: Realm, self: Platform, callback: Callable): object {
    return createObservable(R, (subscriber) => {
      addTeardown(subscriber, callback);
      subscribeTo(self as ObservableImpl, mirror(subscriber), subscriberState(subscriber).signal);
    });
  },
  toArray: (R: Realm, self: Platform, options: SubscribeOptions) =>
    consumeWithoutController(R, self, options, ({ resolve, reject }) => {
      const values = new R.intrinsics.Array();
      return {
        next: (value) => values.push(value),
        error: reject,
        complete: () => resolve(values),
      };
    }),
  forEach: (R: Realm, self: Platform, callback: Callable, options: SubscribeOptions) =>
    consume(R, self, options, ({ resolve, reject }, controller) => {
      let index = 0;
      return {
        next: (value) => {
          try {
            Reflect.apply(callback, undefined, [value, index]);
          } catch (error) {
            reject(error);
            signalAbort(R, controller, error);
          }
          index++;
        },
        error: reject,
        complete: () => resolve(undefined),
      };
    }),
  every: (R: Realm, self: Platform, predicate: Callable, options: SubscribeOptions) =>
    consume(R, self, options, ({ resolve, reject }, controller) => {
      let index = 0;
      return {
        next: (value) => {
          let passed: boolean;
          try {
            passed = Boolean(Reflect.apply(predicate, undefined, [value, index]));
          } catch (error) {
            reject(error);
            signalAbort(R, controller, error);
            return;
          }
          index++;
          if (!passed) {
            resolve(false);
            signalAbort(R, controller, undefined);
          }
        },
        error: reject,
        complete: () => resolve(true),
      };
    }),
  first: (R: Realm, self: Platform, options: SubscribeOptions) =>
    consume(R, self, options, ({ resolve, reject }, controller) => ({
      next: (value) => {
        resolve(value);
        signalAbort(R, controller, undefined);
      },
      error: reject,
      complete: () => reject(new R.intrinsics.RangeError('The Observable completed without emitting a value.')),
    })),
  last: (R: Realm, self: Platform, options: SubscribeOptions) =>
    consumeWithoutController(R, self, options, ({ resolve, reject }) => {
      let hasValue = false;
      let last: unknown;
      return {
        next: (value) => {
          hasValue = true;
          last = value;
        },
        error: reject,
        complete: () => {
          if (hasValue) {
            resolve(last);
          } else {
            reject(new R.intrinsics.RangeError('The Observable completed without emitting a value.'));
          }
        },
      };
    }),
  find: (R: Realm, self: Platform, predicate: Callable, options: SubscribeOptions) =>
    consume(R, self, options, ({ resolve, reject }, controller) => {
      let index = 0;
      return {
        next: (value) => {
          let passed: boolean;
          try {
            passed = Boolean(Reflect.apply(predicate, undefined, [value, index]));
          } catch (error) {
            reject(error);
            signalAbort(R, controller, error);
            return;
          }
          index++;
          if (passed) {
            resolve(value);
            signalAbort(R, controller, undefined);
          }
        },
        error: reject,
        complete: () => resolve(undefined),
      };
    }),
  some: (R: Realm, self: Platform, predicate: Callable, options: SubscribeOptions) =>
    consume(R, self, options, ({ resolve, reject }, controller) => {
      let index = 0;
      return {
        next: (value) => {
          let passed: boolean;
          try {
            passed = Boolean(Reflect.apply(predicate, undefined, [value, index]));
          } catch (error) {
            reject(error);
            signalAbort(R, controller, error);
            return;
          }
          index++;
          if (passed) {
            resolve(true);
            signalAbort(R, controller, undefined);
          }
        },
        error: reject,
        complete: () => resolve(false),
      };
    }),
  reduce: (R: Realm, self: Platform, reducer: Callable, initialValue: unknown, options: SubscribeOptions) =>
    consume(R, self, options, ({ resolve, reject }, controller) => {
      let index = 0;
      let seeded = initialValue !== undefined;
      let accumulator = initialValue;
      return {
        next: (value) => {
          if (!seeded) {
            seeded = true;
            accumulator = value;
            index++;
            return;
          }
          try {
            accumulator = Reflect.apply(reducer, undefined, [accumulator, value, index]);
          } catch (error) {
            reject(error);
            signalAbort(R, controller, error);
            return;
          }
          index++;
        },
        error: reject,
        complete: () => {
          if (seeded) {
            resolve(accumulator);
          } else {
            reject(new R.intrinsics.TypeError('Reduce of an empty Observable with no initial value.'));
          }
        },
      };
    }),
};

const addTeardown = (subscriber: SubscriberImpl, teardown: Callable): void => {
  const state = subscriberState(subscriber);
  if (!fullyActive(state.realm)) {
    return;
  }
  if (state.active) {
    state.teardowns.push(teardown);
  } else {
    invokeReporting(state.realm, teardown, []);
  }
};

const Subscriber = {
  next: (_: Realm, self: Platform, value: unknown) => subscriberNext(self as SubscriberImpl, value),
  error: (_: Realm, self: Platform, error: unknown) => subscriberError(self as SubscriberImpl, error),
  complete: (_: Realm, self: Platform) => subscriberComplete(self as SubscriberImpl),
  addTeardown: (_: Realm, self: Platform, teardown: Callable) => addTeardown(self as SubscriberImpl, teardown),
  get_active: (_: Realm, self: Platform) => subscriberState(self).active,
  get_signal: (_: Realm, self: Platform) => subscriberState(self).signal,
};

const ObservableEventTarget = {
  when(R: Realm, self: EventTargetImpl, type: string, options: { capture: boolean; passive?: boolean }): object {
    return createObservable(R, (subscriber) => {
      const signal = subscriberState(subscriber).signal;
      if (aborted(signal)) {
        return;
      }
      addEventListener(R, self, type, (event: unknown) => subscriberNext(subscriber, event), {
        capture: options.capture,
        passive: options.passive,
        once: false,
        signal,
      });
    });
  },
};

export const observableImplementations = { Observable, Subscriber };

export { ObservableEventTarget };
