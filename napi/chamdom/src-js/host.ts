import { cePop, cePush } from './impl/custom-elements.ts'
import { reflect } from './impl/reflect.ts'
import { Platform, bufferKind, proxyOf, sharedView } from './platform.ts'

export const H = {
  target: Platform.target,
  proxyOf,
  bufferKind,
  sharedView,
  reflect,
  cePush,
  cePop,
}
