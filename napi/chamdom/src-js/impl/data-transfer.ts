import { IFACE } from '../generated/ids.ts'
import { domException } from '../errors.ts'
import { StateImpl } from '../objects.ts'
import { Platform, create } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { createFileList, hostBlobOf } from './file.ts'
import { reportException } from './events.ts'
import { asciiLowercase } from './node.ts'
import { queueTask } from './window.ts'

interface Item {
  kind: 'string' | 'file'
  type: string
  data: string | object
  wrapper?: object
}

interface DataTransferState {
  dropEffect: string
  effectAllowed: string
  items: Item[]
  version: number
  list?: object
  types?: [number, readonly string[]]
  files?: [number, object]
}

class DataTransferImpl extends StateImpl<DataTransferState> {}
class ItemListImpl extends StateImpl<DataTransferState> {}
class ItemImpl extends StateImpl<Item> {}

const DROP_EFFECTS = new Set(['none', 'copy', 'link', 'move'])
const EFFECTS_ALLOWED = new Set([
  'none',
  'copy',
  'copyLink',
  'copyMove',
  'link',
  'linkMove',
  'move',
  'all',
  'uninitialized',
])

const transferState = (self: Platform): DataTransferState => StateImpl.state(self as DataTransferImpl)

function format(value: string): string {
  const lowered = asciiLowercase(value)
  return lowered === 'text' ? 'text/plain' : lowered === 'url' ? 'text/uri-list' : lowered
}

function changed(state: DataTransferState, items: Item[]): void {
  state.items = items
  state.version++
}

function wrapItem(R: Realm, item: Item): object {
  return (item.wrapper ??= create(R, IFACE.DataTransferItem, ItemImpl, [item]))
}

const DataTransfer = {
  construct: (R: Realm, newTarget: Function) =>
    create(
      R,
      IFACE.DataTransfer,
      DataTransferImpl,
      [{ dropEffect: 'none', effectAllowed: 'none', items: [], version: 0 }],
      newTarget,
    ),
  get_dropEffect: (_: Realm, self: Platform) => transferState(self).dropEffect,
  set_dropEffect(_: Realm, self: Platform, value: string): void {
    if (DROP_EFFECTS.has(value)) {
      transferState(self).dropEffect = value
    }
  },
  get_effectAllowed: (_: Realm, self: Platform) => transferState(self).effectAllowed,
  set_effectAllowed(_: Realm, self: Platform, value: string): void {
    if (EFFECTS_ALLOWED.has(value)) {
      transferState(self).effectAllowed = value
    }
  },
  get_items(R: Realm, self: Platform): object {
    const state = transferState(self)
    return (state.list ??= create(R, IFACE.DataTransferItemList, ItemListImpl, [state]))
  },
  setDragImage: () => {},
  get_types(R: Realm, self: Platform): readonly string[] {
    const state = transferState(self)
    if (state.types?.[0] !== state.version) {
      const types = state.items.filter((item) => item.kind === 'string').map((item) => item.type)
      if (state.items.some((item) => item.kind === 'file')) {
        types.push('Files')
      }
      state.types = [state.version, Object.freeze(R.intrinsics.Array.from(types) as string[])]
    }
    return state.types[1]
  },
  getData(_: Realm, self: Platform, type: string): string {
    const wanted = format(type)
    const item = transferState(self).items.find((entry) => entry.kind === 'string' && entry.type === wanted)
    if (item === undefined) {
      return ''
    }
    const data = item.data as string
    if (asciiLowercase(type) !== 'url') {
      return data
    }
    return data.split(/\r\n|\r|\n/).find((line) => line !== '' && !line.startsWith('#')) ?? ''
  },
  setData(_: Realm, self: Platform, type: string, data: string): void {
    const state = transferState(self)
    const wanted = format(type)
    changed(state, [
      ...state.items.filter((entry) => !(entry.kind === 'string' && entry.type === wanted)),
      { kind: 'string', type: wanted, data },
    ])
  },
  clearData(_: Realm, self: Platform, type?: string): void {
    const state = transferState(self)
    const wanted = type === undefined ? undefined : format(type)
    changed(
      state,
      state.items.filter((entry) => entry.kind !== 'string' || (wanted !== undefined && entry.type !== wanted)),
    )
  },
  get_files(R: Realm, self: Platform): object {
    const state = transferState(self)
    if (state.files?.[0] !== state.version) {
      const files = state.items.filter((item) => item.kind === 'file').map((item) => item.data as object)
      state.files = [state.version, createFileList(R, files)]
    }
    return state.files[1]
  },
}

const listState = (self: Platform): DataTransferState => StateImpl.state(self as ItemListImpl)

const DataTransferItemList = {
  get_length: (_: Realm, self: Platform) => listState(self).items.length,
  indexedGetter(R: Realm, self: Platform, index: number): object | undefined {
    const item = listState(self).items[index]
    return item === undefined ? undefined : wrapItem(R, item)
  },
  add(R: Realm, self: Platform, data: string | object, type?: string): object | null {
    const state = listState(self)
    let item: Item
    if (typeof data === 'string') {
      const lowered = asciiLowercase(type ?? '')
      if (state.items.some((entry) => entry.kind === 'string' && entry.type === lowered)) {
        throw domException(R, 'NotSupportedError', `An item of type ${lowered} already exists.`)
      }
      item = { kind: 'string', type: lowered, data }
    } else {
      item = { kind: 'file', type: asciiLowercase(hostBlobOf(data).type), data }
    }
    changed(state, [...state.items, item])
    return wrapItem(R, item)
  },
  remove(_: Realm, self: Platform, index: number): void {
    const state = listState(self)
    if (index < state.items.length) {
      changed(
        state,
        state.items.filter((_, position) => position !== index),
      )
    }
  },
  clear: (_: Realm, self: Platform) => changed(listState(self), []),
}

const itemState = (self: Platform): Item => StateImpl.state(self as ItemImpl)

const DataTransferItem = {
  get_kind: (_: Realm, self: Platform) => itemState(self).kind,
  get_type: (_: Realm, self: Platform) => itemState(self).type,
  getAsString(R: Realm, self: Platform, callback: Function | null): void {
    const item = itemState(self)
    if (callback === null || item.kind !== 'string') {
      return
    }
    queueTask(
      R,
      () => {
        try {
          Reflect.apply(callback, undefined, [item.data])
        } catch (error) {
          reportException(R, error)
        }
      },
      0,
    )
  },
  getAsFile: (_: Realm, self: Platform) => (itemState(self).kind === 'file' ? itemState(self).data : null),
}

export const dataTransferImplementations = { DataTransfer, DataTransferItemList, DataTransferItem }
