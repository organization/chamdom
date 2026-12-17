import { cePop, cePush } from './impl/custom-elements';
import { reflect } from './impl/reflect';
import { Platform, bufferKind, proxyOf, sharedView } from './platform';

export const H = {
  target: (value: unknown, start: number, end: number): Platform | null => Platform.target(value, start, end),
  proxyOf,
  bufferKind,
  sharedView,
  reflect,
  cePush,
  cePop,
};
