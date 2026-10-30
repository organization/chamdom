import { types } from 'node:util'

import { domException } from './errors.ts'
import { Platform } from './platform.ts'
import type { Realm } from './realm.ts'

export interface Serialized {
  type: string
  [field: string]: unknown
}

export interface SerializableInterface {
  serialize(R: Realm, value: Platform, serialize: (value: unknown) => Serialized): unknown
  deserialize(R: Realm, data: unknown, deserialize: (serialized: Serialized) => unknown): object
  isDetached?(value: Platform): boolean
  transfer?(R: Realm, value: Platform): unknown
}

export const serializableInterfaces = new Map<number, SerializableInterface>()

const ERROR_NAMES = new Set([
  'Error',
  'EvalError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'TypeError',
  'URIError',
])
const REGEXP_FLAGS = [
  ['hasIndices', 'd'],
  ['global', 'g'],
  ['ignoreCase', 'i'],
  ['multiline', 'm'],
  ['dotAll', 's'],
  ['unicode', 'u'],
  ['unicodeSets', 'v'],
  ['sticky', 'y'],
] as const

const getter = (prototype: object, name: string | symbol): ((this: unknown) => unknown) =>
  Object.getOwnPropertyDescriptor(prototype, name)!.get!
const TypedArray = Object.getPrototypeOf(Uint8Array) as { prototype: object }
const intrinsic = {
  boolean: Boolean.prototype.valueOf,
  number: Number.prototype.valueOf,
  bigint: BigInt.prototype.valueOf,
  string: String.prototype.valueOf,
  time: Date.prototype.getTime,
  source: getter(RegExp.prototype, 'source'),
  byteLength: getter(ArrayBuffer.prototype, 'byteLength'),
  resizable: getter(ArrayBuffer.prototype, 'resizable'),
  maxByteLength: getter(ArrayBuffer.prototype, 'maxByteLength'),
  detached: getter(ArrayBuffer.prototype, 'detached'),
  transfer: ArrayBuffer.prototype.transfer,
  viewBuffer: getter(DataView.prototype, 'buffer'),
  viewByteOffset: getter(DataView.prototype, 'byteOffset'),
  viewByteLength: getter(DataView.prototype, 'byteLength'),
  arrayBuffer: getter(TypedArray.prototype, 'buffer'),
  arrayByteOffset: getter(TypedArray.prototype, 'byteOffset'),
  arrayLength: getter(TypedArray.prototype, 'length'),
  arrayName: getter(TypedArray.prototype, Symbol.toStringTag),
  mapForEach: Map.prototype.forEach,
  mapSet: Map.prototype.set,
  setForEach: Set.prototype.forEach,
  setAdd: Set.prototype.add,
}

const call = <T>(method: (this: unknown, ...args: never[]) => unknown, target: unknown, ...args: unknown[]): T =>
  Reflect.apply(method, target, args) as T

const dataCloneError = (R: Realm, message: string): Error => domException(R, 'DataCloneError', message)

function hasOtherInternalSlots(value: object): boolean {
  return (
    types.isProxy(value) ||
    types.isPromise(value) ||
    types.isWeakMap(value) ||
    types.isWeakSet(value) ||
    types.isGeneratorObject(value) ||
    types.isBoxedPrimitive(value) ||
    types.isModuleNamespaceObject(value) ||
    types.isMapIterator(value) ||
    types.isSetIterator(value) ||
    types.isExternal(value)
  )
}

function copyBuffer(buffer: ArrayBuffer, length: number): ArrayBuffer {
  const copy = new ArrayBuffer(length)
  new Uint8Array(copy).set(new Uint8Array(buffer, 0, length))
  return copy
}

function serializeShallow(R: Realm, value: object, serialize: (value: unknown) => Serialized): Serialized {
  if (types.isBooleanObject(value)) {
    return { type: 'Boolean', value: call(intrinsic.boolean, value) }
  }
  if (types.isNumberObject(value)) {
    return { type: 'Number', value: call(intrinsic.number, value) }
  }
  if (types.isBigIntObject(value)) {
    return { type: 'BigInt', value: call(intrinsic.bigint, value) }
  }
  if (types.isStringObject(value)) {
    return { type: 'String', value: call(intrinsic.string, value) }
  }
  if (types.isDate(value)) {
    return { type: 'Date', value: call(intrinsic.time, value) }
  }
  if (types.isRegExp(value)) {
    const flags = REGEXP_FLAGS.filter(([name]) => call(getter(RegExp.prototype, name), value))
      .map(([, flag]) => flag)
      .join('')
    return { type: 'RegExp', source: call(intrinsic.source, value), flags }
  }
  if (types.isSharedArrayBuffer(value)) {
    throw dataCloneError(R, 'A SharedArrayBuffer cannot be cloned without cross-origin isolation.')
  }
  if (types.isArrayBuffer(value)) {
    if (call(intrinsic.detached, value)) {
      throw dataCloneError(R, 'A detached ArrayBuffer cannot be cloned.')
    }
    const length = call<number>(intrinsic.byteLength, value)
    const resizable = call<boolean>(intrinsic.resizable, value)
    return {
      type: 'ArrayBuffer',
      data: copyBuffer(value, length),
      maxByteLength: resizable ? call(intrinsic.maxByteLength, value) : undefined,
    }
  }
  if (types.isDataView(value)) {
    return {
      type: 'ArrayBufferView',
      name: 'DataView',
      buffer: serialize(call(intrinsic.viewBuffer, value)),
      byteOffset: call(intrinsic.viewByteOffset, value),
      length: call(intrinsic.viewByteLength, value),
    }
  }
  if (types.isTypedArray(value)) {
    return {
      type: 'ArrayBufferView',
      name: call(intrinsic.arrayName, value),
      buffer: serialize(call(intrinsic.arrayBuffer, value)),
      byteOffset: call(intrinsic.arrayByteOffset, value),
      length: call(intrinsic.arrayLength, value),
    }
  }
  if (types.isMap(value)) {
    return { type: 'Map', entries: [] }
  }
  if (types.isSet(value)) {
    return { type: 'Set', members: [] }
  }
  if (types.isNativeError(value) && !Platform.is(value)) {
    const name: unknown = (value as Error).name
    const descriptor = Object.getOwnPropertyDescriptor(value, 'message')
    return {
      type: 'Error',
      name: ERROR_NAMES.has(name as string) ? name : 'Error',
      message: descriptor !== undefined && 'value' in descriptor ? `${descriptor.value}` : undefined,
    }
  }
  if (Array.isArray(value) && !types.isProxy(value)) {
    return { type: 'Array', length: value.length, properties: [] }
  }
  if (Platform.is(value)) {
    const target = Platform.unwrap(value)!
    const iface = Platform.iface(target)
    const steps = serializableInterfaces.get(iface)
    if (steps === undefined) {
      throw dataCloneError(R, `${Object.prototype.toString.call(value)} could not be cloned.`)
    }
    if (steps.isDetached?.(target) === true) {
      throw dataCloneError(R, 'A detached object cannot be cloned.')
    }
    return { type: 'Platform', iface }
  }
  if (typeof value === 'function' || hasOtherInternalSlots(value)) {
    throw dataCloneError(R, `${Object.prototype.toString.call(value)} could not be cloned.`)
  }
  return { type: 'Object', properties: [] }
}

function serializeInternal(R: Realm, value: unknown, memory: Map<unknown, Serialized>): Serialized {
  const existing = memory.get(value)
  if (existing !== undefined) {
    return existing
  }
  if (typeof value === 'symbol') {
    throw dataCloneError(R, 'A symbol could not be cloned.')
  }
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
    return { type: 'primitive', value }
  }
  const serialize = (inner: unknown): Serialized => serializeInternal(R, inner, memory)
  const serialized = serializeShallow(R, value, serialize)
  memory.set(value, serialized)
  if (serialized.type === 'Map') {
    const copied: [unknown, unknown][] = []
    call(intrinsic.mapForEach, value, (entry: unknown, key: unknown) => copied.push([key, entry]))
    serialized.entries = copied.map(([key, entry]) => [serialize(key), serialize(entry)])
  } else if (serialized.type === 'Set') {
    const copied: unknown[] = []
    call(intrinsic.setForEach, value, (member: unknown) => copied.push(member))
    serialized.members = copied.map(serialize)
  } else if (serialized.type === 'Platform') {
    const steps = serializableInterfaces.get(serialized.iface as number)!
    serialized.data = steps.serialize(R, Platform.unwrap(value)!, serialize)
  } else if (serialized.type === 'Array' || serialized.type === 'Object') {
    const properties = serialized.properties as [string, Serialized][]
    for (const key of Object.keys(value)) {
      if (Object.hasOwn(value, key)) {
        properties.push([key, serialize((value as Record<string, unknown>)[key])])
      }
    }
  }
  return serialized
}

export interface SerializedWithTransfer {
  serialized: Serialized
  transferred: Serialized[]
}

export function structuredSerializeWithTransfer(
  R: Realm,
  value: unknown,
  transferList: readonly object[],
): SerializedWithTransfer {
  const memory = new Map<unknown, Serialized>()
  const transferSteps = (transferable: object): SerializableInterface | undefined =>
    Platform.is(transferable) ? serializableInterfaces.get(Platform.iface(Platform.unwrap(transferable)!)) : undefined
  for (const transferable of transferList) {
    if (!types.isArrayBuffer(transferable) && transferSteps(transferable)?.transfer === undefined) {
      throw dataCloneError(R, `${Object.prototype.toString.call(transferable)} is not transferable.`)
    }
    if (memory.has(transferable)) {
      throw dataCloneError(R, 'An object appears more than once in the transfer list.')
    }
    memory.set(transferable, { type: 'uninitialized' })
  }
  const serialized = serializeInternal(R, value, memory)
  const transferred = transferList.map((transferable) => {
    const holder = memory.get(transferable)!
    if (types.isArrayBuffer(transferable)) {
      if (call(intrinsic.detached, transferable)) {
        throw dataCloneError(R, 'A detached ArrayBuffer cannot be transferred.')
      }
      return Object.assign(holder, { type: 'ArrayBuffer', data: call(intrinsic.transfer, transferable), moved: true })
    }
    const target = Platform.unwrap(transferable)!
    const steps = transferSteps(transferable)!
    if (steps.isDetached?.(target) === true) {
      throw dataCloneError(R, 'A detached object cannot be transferred.')
    }
    return Object.assign(holder, { type: 'Platform', iface: Platform.iface(target), data: steps.transfer!(R, target) })
  })
  return { serialized, transferred }
}

function deserializeShallow(R: Realm, serialized: Serialized, deserialize: (inner: Serialized) => unknown): unknown {
  const realm = R.intrinsics
  switch (serialized.type) {
    case 'Boolean':
    case 'Number':
    case 'BigInt':
    case 'String':
      return realm.Object(serialized.value)
    case 'Date':
      return new realm.Date(serialized.value as number)
    case 'RegExp':
      return new realm.RegExp(serialized.source as string, serialized.flags as string)
    case 'ArrayBuffer': {
      const data = serialized.data as ArrayBuffer
      if (serialized.moved === true) {
        return call(realm.ArrayBuffer.prototype.transfer, data)
      }
      const length = data.byteLength
      const maxByteLength = serialized.maxByteLength as number | undefined
      const buffer =
        maxByteLength === undefined ? new realm.ArrayBuffer(length) : new realm.ArrayBuffer(length, { maxByteLength })
      new Uint8Array(buffer).set(new Uint8Array(data))
      return buffer
    }
    case 'ArrayBufferView': {
      const constructor = (realm as Record<string, unknown>)[serialized.name as string] as
        | (new (buffer: unknown, byteOffset: number, length: number) => object)
        | undefined
      if (constructor === undefined) {
        throw dataCloneError(R, `${serialized.name as string} could not be deserialized.`)
      }
      return new constructor(
        deserialize(serialized.buffer as Serialized),
        serialized.byteOffset as number,
        serialized.length as number,
      )
    }
    case 'Map':
      return new realm.Map()
    case 'Set':
      return new realm.Set()
    case 'Error': {
      const constructor = (realm as Record<string, unknown>)[serialized.name as string] as ErrorConstructor
      return serialized.message === undefined ? new constructor() : new constructor(serialized.message as string)
    }
    case 'Array':
      return new realm.Array(serialized.length as number)
    case 'Object':
      return new realm.Object()
    case 'Platform':
      return serializableInterfaces.get(serialized.iface as number)!.deserialize(R, serialized.data, deserialize)
    default:
      return serialized.value
  }
}

function deserializeInternal(R: Realm, serialized: Serialized, memory: Map<Serialized, unknown>): unknown {
  if (memory.has(serialized)) {
    return memory.get(serialized)
  }
  const deserialize = (inner: Serialized): unknown => deserializeInternal(R, inner, memory)
  const value = deserializeShallow(R, serialized, deserialize)
  if (serialized.type !== 'primitive') {
    memory.set(serialized, value)
  }
  if (serialized.type === 'Map') {
    for (const [key, entry] of serialized.entries as [Serialized, Serialized][]) {
      call(intrinsic.mapSet, value, deserialize(key), deserialize(entry))
    }
  } else if (serialized.type === 'Set') {
    for (const member of serialized.members as Serialized[]) {
      call(intrinsic.setAdd, value, deserialize(member))
    }
  } else if (serialized.type === 'Array' || serialized.type === 'Object') {
    for (const [key, inner] of serialized.properties as [string, Serialized][]) {
      Object.defineProperty(value, key, {
        value: deserialize(inner),
        writable: true,
        enumerable: true,
        configurable: true,
      })
    }
  }
  return value
}

export function structuredDeserializeWithTransfer(
  R: Realm,
  { serialized, transferred }: SerializedWithTransfer,
): unknown {
  const memory = new Map<Serialized, unknown>()
  for (const holder of transferred) {
    deserializeInternal(R, holder, memory)
  }
  return deserializeInternal(R, serialized, memory)
}

export const structuredClone = (R: Realm, value: unknown, transfer: readonly object[] = []): unknown =>
  structuredDeserializeWithTransfer(R, structuredSerializeWithTransfer(R, value, transfer))
