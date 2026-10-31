import { inflateSync } from 'node:zlib'

import { IFACE } from '../generated/ids.ts'
import { domException } from '../errors.ts'
import { attributeVersion, binding, treeVersion } from '../native.ts'
import { EventTargetStateImpl, StateImpl } from '../objects.ts'
import { type Platform, create, proxyOf } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { resourceBody } from '../redirects.ts'
import { documentRealms } from '../wrap.ts'
import { documentState } from './document.ts'
import { decodeDataUrl } from './fetch.ts'
import { idOfSelf } from './node.ts'
import { queueTask } from './window.ts'

const DESCRIPTORS = [
  'style',
  'weight',
  'stretch',
  'unicodeRange',
  'featureSettings',
  'variationSettings',
  'display',
  'ascentOverride',
  'descentOverride',
  'lineGapOverride',
] as const

type Descriptor = (typeof DESCRIPTORS)[number]

interface FaceState {
  realm: Realm
  family: string
  descriptors: Record<Descriptor, string>
  status: 'unloaded' | 'loading' | 'loaded' | 'error'
  source: string | Uint8Array
  base: string
  css: boolean
  loaded: Promise<object>
  resolve: (face: object) => void
  reject: (error: unknown) => void
  sets: Set<SetState>
  font: Uint8Array | null
}

interface SetState {
  realm: Realm
  document: number
  added: object[]
  css: Map<string, object>
  order: object[]
  winners: Map<string, object>
  pending: number
  ready: Promise<object> | null
  resolveReady: ((value: object) => void) | null
  self: Platform | null
  stamp: string
}

class FontFaceImpl extends StateImpl<FaceState> {}
class FontFaceSetImpl extends EventTargetStateImpl<SetState> {}

const faceState = (self: Platform): FaceState => StateImpl.state(self as FontFaceImpl)
const setState = (self: Platform): SetState => EventTargetStateImpl.state(self as FontFaceSetImpl)

const defaults: Record<Descriptor, string> = {
  style: 'normal',
  weight: 'normal',
  stretch: 'normal',
  unicodeRange: 'U+0-10FFFF',
  featureSettings: 'normal',
  variationSettings: 'normal',
  display: 'auto',
  ascentOverride: 'normal',
  descentOverride: 'normal',
  lineGapOverride: 'normal',
}

const STRETCH: Record<string, number> = {
  'ultra-condensed': 50,
  'extra-condensed': 62.5,
  condensed: 75,
  'semi-condensed': 87.5,
  normal: 100,
  'semi-expanded': 112.5,
  expanded: 125,
  'extra-expanded': 150,
  'ultra-expanded': 200,
}

function numericDescriptors(descriptors: Record<Descriptor, string>): [number, number, number] {
  const weightText = descriptors.weight.trim().split(/\s+/)[0]
  const weight = weightText === 'bold' ? 700 : weightText === 'normal' ? 400 : Number(weightText) || 400
  const styleText = descriptors.style.trim()
  const style = styleText === 'italic' ? 1 : styleText.startsWith('oblique') ? 2 : 0
  const stretchText = descriptors.stretch.trim().split(/\s+/)[0]
  const stretch = STRETCH[stretchText] ?? (Number.parseFloat(stretchText) || 100)
  return [weight, style, stretch]
}

const unquote = (value: string): string => {
  const trimmed = value.trim()
  return /^(['"]).*\1$/.test(trimmed) ? trimmed.slice(1, -1) : trimmed
}

function sourceUrls(source: string): string[] {
  const urls: string[] = []
  for (const match of source.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)/g)) {
    urls.push(match[1] ?? match[2] ?? match[3] ?? '')
  }
  return urls
}

function readBytes(R: Realm, url: string): Uint8Array | null {
  return url.startsWith('data:') ? (decodeDataUrl(url)?.bytes ?? null) : (R.loadBinary?.(url) ?? null)
}

async function fetchFont(R: Realm, url: string): Promise<Uint8Array | null> {
  const bytes = readBytes(R, url)
  if (bytes !== null || url.startsWith('data:') || R.fetchResource === undefined) {
    return bytes
  }
  return R.fetchResource(url, null, R.requests.signal).then(resourceBody, () => null)
}

function settle(state: FaceState, face: object, ok: boolean): void {
  state.status = ok ? 'loaded' : 'error'
  if (ok) {
    state.resolve(face)
  } else {
    state.reject(domException(state.realm, 'NetworkError', `The font '${state.family}' could not be loaded.`))
  }
  for (const set of state.sets) {
    restoreWinners(set)
    set.pending--
    if (set.pending === 0 && set.resolveReady !== null && set.self !== null) {
      const resolveReady = set.resolveReady
      set.resolveReady = null
      resolveReady(proxyOf(set.self))
    }
  }
}

const WOFF = 0x774f4646

function sfntOf(bytes: Uint8Array): Uint8Array | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.length < 44 || view.getUint32(0) !== WOFF) {
    return bytes
  }
  const count = view.getUint16(12)
  if (count === 0 || bytes.length < 44 + count * 20) {
    return null
  }
  const tables: { tag: number; checksum: number; data: Uint8Array }[] = []
  for (let index = 0; index < count; index++) {
    const at = 44 + index * 20
    const offset = view.getUint32(at + 4)
    const compressed = view.getUint32(at + 8)
    const length = view.getUint32(at + 12)
    const raw = bytes.subarray(offset, offset + compressed)
    let data: Uint8Array
    try {
      data = compressed < length ? inflateSync(raw) : raw
    } catch {
      return null
    }
    if (data.length !== length) {
      return null
    }
    tables.push({ tag: view.getUint32(at), checksum: view.getUint32(at + 16), data })
  }
  const padded = (length: number): number => (length + 3) & ~3
  let offset = 12 + count * 16
  const sfnt = new Uint8Array(tables.reduce((size, table) => size + padded(table.data.length), offset))
  const out = new DataView(sfnt.buffer)
  const power = 2 ** Math.floor(Math.log2(count))
  out.setUint32(0, view.getUint32(4))
  out.setUint16(4, count)
  out.setUint16(6, power * 16)
  out.setUint16(8, Math.log2(power))
  out.setUint16(10, (count - power) * 16)
  tables.forEach((table, index) => {
    out.setUint32(12 + index * 16, table.tag)
    out.setUint32(16 + index * 16, table.checksum)
    out.setUint32(20 + index * 16, offset)
    out.setUint32(24 + index * 16, table.data.length)
    sfnt.set(table.data, offset)
    offset += padded(table.data.length)
  })
  return sfnt
}

const registered = new Map<string, object>()

const faceKey = (state: FaceState): string => JSON.stringify([state.family, ...numericDescriptors(state.descriptors)])

function registerFace(face: object, font: Uint8Array): boolean {
  const state = faceState(face as Platform)
  const [weight, style, stretch] = numericDescriptors(state.descriptors)
  if (!binding.registerFont(state.family, font, weight, style, stretch)) {
    return false
  }
  state.font = font
  registered.set(faceKey(state), face)
  return true
}

function register(face: object, bytes: Uint8Array | null): boolean {
  const font = bytes === null ? null : sfntOf(bytes)
  return font !== null && registerFace(face, font)
}

function restoreWinners(set: SetState): void {
  for (const [key, face] of set.winners) {
    const font = faceState(face as Platform).font
    if (font !== null && registered.get(key) !== face) {
      registerFace(face, font)
    }
  }
}

function startLoad(face: object): void {
  const state = faceState(face as Platform)
  if (state.status !== 'unloaded') {
    return
  }
  state.status = 'loading'
  for (const set of state.sets) {
    beginLoading(set)
  }
  const R = state.realm
  const load = async (source: string): Promise<boolean> => {
    for (const candidate of sourceUrls(source)) {
      let url: string
      try {
        url = new URL(candidate, state.base).href
      } catch {
        continue
      }
      if (register(face, await fetchFont(R, url))) {
        return true
      }
    }
    return false
  }
  queueTask(
    R,
    () => {
      if (typeof state.source !== 'string') {
        settle(state, face, register(face, state.source))
        return
      }
      void load(state.source).then((ok) => settle(state, face, ok))
    },
    0,
  )
}

function beginLoading(set: SetState): void {
  set.pending++
  if (set.resolveReady === null) {
    set.ready = new set.realm.intrinsics.Promise<object>((resolve) => {
      set.resolveReady = resolve
    })
  }
}

function createFace(
  R: Realm,
  family: string,
  source: string | Uint8Array,
  descriptors: Partial<Record<Descriptor, string>>,
  base: string,
  css: boolean,
  newTarget?: Function,
): object {
  let resolve!: (face: object) => void
  let reject!: (error: unknown) => void
  const loaded = new R.intrinsics.Promise<object>((accept, refuse) => {
    resolve = accept
    reject = refuse
  })
  loaded.catch(() => {})
  const state: FaceState = {
    realm: R,
    family: unquote(family),
    descriptors: { ...defaults, ...descriptors },
    status: 'unloaded',
    source,
    base,
    css,
    loaded,
    resolve,
    reject,
    sets: new Set(),
    font: null,
  }
  return create(R, IFACE.FontFace, FontFaceImpl, [state], newTarget)
}

function parseRule(
  text: string,
): { family: string; src: string; descriptors: Partial<Record<Descriptor, string>> } | null {
  const body = text.slice(text.indexOf('{') + 1, text.lastIndexOf('}'))
  const values: Record<string, string> = {}
  for (const match of body.matchAll(/([a-z-]+)\s*:\s*((?:[^;"']|"[^"]*"|'[^']*')*)/gi)) {
    values[match[1].toLowerCase()] = match[2].trim()
  }
  if (values['font-family'] === undefined || values.src === undefined) {
    return null
  }
  return {
    family: values['font-family'],
    src: values.src,
    descriptors: {
      style: values['font-style'] ?? 'normal',
      weight: values['font-weight'] ?? 'normal',
      stretch: values['font-width'] ?? values['font-stretch'] ?? 'normal',
    },
  }
}

const sets = new Map<number, object>()

function sheetBase(document: number): string {
  return documentState(document).url
}

export function syncFontFaces(document: number): void {
  const set = sets.get(document)
  const stamp = `${treeVersion()}:${attributeVersion()}`
  if (set !== undefined && setState(set as Platform).stamp === stamp) {
    return
  }
  const R = documentRealms[document]
  if (R === undefined) {
    return
  }
  const state = setState((set ?? fontsOf(R, document)) as Platform)
  state.stamp = stamp
  state.order = []
  state.winners = new Map()
  for (const rule of binding.fontFaces(document)) {
    const key = `${rule.sheet}\u0000${rule.text}`
    let face = state.css.get(key)
    if (face === undefined) {
      const parsed = parseRule(rule.text)
      if (parsed === null) {
        continue
      }
      face = createFace(R, parsed.family, parsed.src, parsed.descriptors, sheetBase(document), true)
      faceState(face as Platform).sets.add(state)
      state.css.set(key, face)
    }
    state.order.push(face)
    state.winners.delete(faceKey(faceState(face as Platform)))
    state.winners.set(faceKey(faceState(face as Platform)), face)
  }
  for (const face of state.winners.values()) {
    startLoad(face)
  }
  restoreWinners(state)
}

export function fontsOf(R: Realm, document: number): object {
  let set = sets.get(document)
  if (set === undefined) {
    const state: SetState = {
      realm: R,
      document,
      added: [],
      css: new Map(),
      order: [],
      winners: new Map(),
      pending: 0,
      ready: null,
      resolveReady: null,
      self: null,
      stamp: '',
    }
    set = create(R, IFACE.FontFaceSet, FontFaceSetImpl, [state])
    state.self = set as Platform
    sets.set(document, set)
    syncFontFaces(document)
  }
  return set
}

export function forgetFonts(documents: Iterable<number>): void {
  for (const document of documents) {
    sets.delete(document)
  }
}

const descriptorAccessors = Object.fromEntries(
  DESCRIPTORS.flatMap((name) => [
    [`get_${name}`, (_: Realm, self: Platform) => faceState(self).descriptors[name]],
    [
      `set_${name}`,
      (_: Realm, self: Platform, value: string) => {
        faceState(self).descriptors[name] = value
      },
    ],
  ]),
)

const FontFace = {
  construct(
    R: Realm,
    newTarget: Function,
    family: string,
    source: unknown,
    descriptors: Partial<Record<Descriptor, string>> = {},
  ): object {
    const bytes =
      typeof source === 'string'
        ? source
        : ArrayBuffer.isView(source)
          ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength).slice()
          : new Uint8Array(source as ArrayBuffer).slice()
    const base = R.document === 0 ? 'about:blank' : documentState(R.document).url
    const face = createFace(R, family, bytes, descriptors, base, false, newTarget)
    if (typeof bytes !== 'string') {
      startLoad(face)
    }
    return face
  },
  get_family: (_: Realm, self: Platform) => faceState(self).family,
  set_family: (_: Realm, self: Platform, value: string) => {
    faceState(self).family = value
  },
  ...descriptorAccessors,
  get_status: (_: Realm, self: Platform) => faceState(self).status,
  get_loaded: (_: Realm, self: Platform) => faceState(self).loaded,
  load(_: Realm, self: Platform): Promise<object> {
    startLoad(proxyOf(self))
    return faceState(self).loaded
  },
}

function familiesOf(R: Realm, font: string): string[] | null {
  const document = R.document
  if (document === 0) {
    return null
  }
  const block = binding.styleSet(document, 0, '', 'font', font, false)
  if (block === null) {
    return null
  }
  return binding
    .styleValue(document, block, 'font-family')
    .split(',')
    .map((name) => unquote(name))
}

function members(self: Platform): object[] {
  const state = setState(self)
  syncFontFaces(state.document)
  return [...state.order, ...state.added]
}

function matchingFaces(self: Platform, families: string[]): object[] {
  const winners = new Map<string, object>()
  for (const face of members(self)) {
    const state = faceState(face as Platform)
    if (families.includes(state.family)) {
      winners.delete(faceKey(state))
      winners.set(faceKey(state), face)
    }
  }
  return [...winners.values()]
}

const FontFaceSet = {
  values: (_: Realm, self: Platform) => members(self),
  add(R: Realm, self: Platform, face: object): object {
    const state = setState(self)
    const added = faceState(face as Platform)
    if (added.css) {
      throw domException(R, 'InvalidModificationError', 'CSS-connected font faces cannot be added.')
    }
    if (!state.added.includes(face)) {
      state.added.push(face)
      added.sets.add(state)
      if (added.status === 'loading') {
        beginLoading(state)
      }
    }
    return proxyOf(self)
  },
  delete(_: Realm, self: Platform, face: object): boolean {
    const state = setState(self)
    const index = state.added.indexOf(face)
    if (index === -1 || faceState(face as Platform).css) {
      return false
    }
    state.added.splice(index, 1)
    faceState(face as Platform).sets.delete(state)
    return true
  },
  clear(_: Realm, self: Platform): void {
    const state = setState(self)
    for (const face of state.added) {
      faceState(face as Platform).sets.delete(state)
    }
    state.added = []
  },
  get_ready(R: Realm, self: Platform): Promise<object> {
    const state = setState(self)
    syncFontFaces(state.document)
    state.ready ??= R.intrinsics.Promise.resolve(proxyOf(self))
    return state.ready
  },
  get_status(_: Realm, self: Platform): string {
    const state = setState(self)
    syncFontFaces(state.document)
    return state.pending > 0 ? 'loading' : 'loaded'
  },
  load(R: Realm, self: Platform, font: string): Promise<object[]> {
    const families = familiesOf(R, font)
    if (families === null) {
      return R.intrinsics.Promise.reject(domException(R, 'SyntaxError', `'${font}' is not a valid font.`))
    }
    const matching = matchingFaces(self, families)
    for (const face of matching) {
      startLoad(face)
    }
    return R.intrinsics.Promise.all(matching.map((face) => faceState(face as Platform).loaded)).then((faces) =>
      R.intrinsics.Array.from(faces),
    )
  },
  check(R: Realm, self: Platform, font: string): boolean {
    const families = familiesOf(R, font)
    if (families === null) {
      throw domException(R, 'SyntaxError', `'${font}' is not a valid font.`)
    }
    return matchingFaces(self, families).every((face) => faceState(face as Platform).status === 'loaded')
  },
}

export const fontImplementations = (): Record<string, Record<string, unknown>> => ({
  FontFace,
  FontFaceSet,
  Document: { get_fonts: (R: Realm, self: Platform) => fontsOf(R, idOfSelf(self)) },
})
