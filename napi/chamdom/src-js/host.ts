import { cePop, cePush } from './impl/custom-elements';
import { reflect } from './impl/reflect';
import { Platform, bufferKind, proxyOf, reflectGetProxy, sharedView, targetOf } from './platform';

const HostAbortSignal = globalThis.AbortSignal;

export const H = {
  target: targetOf,
  targetId: Platform.targetId,
  reflectGetProxy,
  isHostAbortSignal: (value: unknown): value is globalThis.AbortSignal =>
    HostAbortSignal !== undefined && value instanceof HostAbortSignal,
  proxyOf,
  bufferKind,
  sharedView,
  reflect,
  cePush,
  cePop,
};
