import { cePop, cePush } from './impl/custom-elements';
import { reflect } from './impl/reflect';
import { bufferKind, proxyOf, sharedView, targetOf } from './platform';

const HostAbortSignal = globalThis.AbortSignal;

export const H = {
  target: targetOf,
  isHostAbortSignal: (value: unknown): value is globalThis.AbortSignal =>
    HostAbortSignal !== undefined && value instanceof HostAbortSignal,
  proxyOf,
  bufferKind,
  sharedView,
  reflect,
  cePush,
  cePop,
};
