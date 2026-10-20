import { cePop, cePush } from './impl/custom-elements.ts'
import { reflect } from './impl/reflect.ts'
import { Platform, proxyOf } from './platform.ts'

export const H = {
  target: Platform.target,
  proxyOf,
  reflect,
  cePush,
  cePop,
}
