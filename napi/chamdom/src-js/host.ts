import { cePop, cePush } from './impl/custom-elements';
import { reflect } from './impl/reflect';
import { Platform, bufferKind, proxyOf, sharedView } from './platform';

const HostAbortSignal = globalThis.AbortSignal;

export const H = {
  target: (value: unknown, start: number, end: number): Platform | null => Platform.target(value, start, end),
  isHostAbortSignal: (value: unknown): value is globalThis.AbortSignal =>
    HostAbortSignal !== undefined && value instanceof HostAbortSignal,
  proxyOf,
  bufferKind,
  sharedView,
  reflect,
  cePush,
  cePop,
};
