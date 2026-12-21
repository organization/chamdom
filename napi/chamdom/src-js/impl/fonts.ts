import { IFACE } from '../generated/ids';
import { domException } from '../errors';
import { attributeVersion, binding, treeVersion } from '../native';
import { EventTargetStateImpl, StateImpl } from '../objects';
import { type Platform, create, proxyOf } from '../platform';
import { documentRealm } from '../wrap';
import { delayLoad } from '../loader';
import { documentState, fontSet } from './document';
import { idOfSelf } from './node';
import { onNodesFreed } from './release';
import { loadSubresource } from './subresource';
import { queueTask } from './window';
import type { AnyConstructor } from '../types/common';
import type { FaceState, FontDescriptorKey as Descriptor, SetState } from '../types/css';
import type { Realm } from '../types/realm';

const DESCRIPTORS: readonly Descriptor[] = [
  'style',
  'weight',
  'stretch',
  'unicodeRange',
  'variant',
  'featureSettings',
  'variationSettings',
  'display',
  'ascentOverride',
  'descentOverride',
  'lineGapOverride',
  'sizeAdjust',
];

class FontFaceImpl extends StateImpl<FaceState> {}
class FontFaceSetImpl extends EventTargetStateImpl<SetState> {}

const faceState = (self: Platform): FaceState => StateImpl.state(self as FontFaceImpl);
const setState = (self: Platform): SetState => EventTargetStateImpl.state(self as FontFaceSetImpl);

const defaults: Record<Descriptor, string> = {
  style: 'normal',
  weight: 'normal',
  stretch: 'normal',
  unicodeRange: 'U+0-10FFFF',
  variant: 'normal',
  featureSettings: 'normal',
  variationSettings: 'normal',
  display: 'auto',
  ascentOverride: 'normal',
  descentOverride: 'normal',
  lineGapOverride: 'normal',
  sizeAdjust: '100%',
};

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
};

export const fontAttributes = (weight: string, style: string, stretch: string): [number, number, number] => {
  const weightText = weight.trim().split(/\s+/)[0];
  const styleText = style.trim();
  const stretchText = stretch.trim().split(/\s+/)[0];
  return [
    weightText === 'bold' || weightText === 'bolder' ? 700 : weightText === 'lighter' ? 100 : Number(weightText) || 400,
    styleText === 'italic' ? 1 : styleText.startsWith('oblique') ? 2 : 0,
    STRETCH[stretchText] ?? (Number.parseFloat(stretchText) || 100),
  ];
};

const numericDescriptors = ({ weight, style, stretch }: Record<Descriptor, string>): [number, number, number] =>
  fontAttributes(weight, style, stretch);

const unquote = (value: string): string => {
  const trimmed = value.trim();
  return /^(['"]).*\1$/.test(trimmed) ? trimmed.slice(1, -1) : trimmed;
};

const sourceUrls = (source: string): string[] => {
  const urls: string[] = [];
  for (const match of source.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)/g)) {
    urls.push(match[1] ?? match[2] ?? match[3] ?? '');
  }
  return urls;
};

const finishLoading = (set: SetState): void => {
  set.pending--;
  if (set.pending === 0 && set.resolveReady !== null && set.self !== null) {
    const resolveReady = set.resolveReady;
    set.resolveReady = null;
    resolveReady(proxyOf(set.self));
  }
};

const settle = (state: FaceState, face: object, ok: boolean): void => {
  state.status = ok ? 'loaded' : 'error';
  state.release?.();
  state.release = null;
  if (ok) {
    state.resolve(face);
  } else {
    state.reject(domException(state.realm, 'NetworkError', `The font '${state.family}' could not be loaded.`));
  }
  for (const set of state.sets) {
    applyFaces(set);
    finishLoading(set);
  }
};

const detach = (set: SetState, face: object): void => {
  const state = faceState(face as Platform);
  if (state.sets.delete(set) && state.status === 'loading') {
    finishLoading(set);
  }
};

const applyFaces = (set: SetState): void => {
  const handles = [...set.order, ...set.added].flatMap((face) => faceState(face as Platform).handle ?? []);
  if (set.fonts === 0) {
    if (handles.length === 0) {
      return;
    }
    set.fonts = binding.deriveFontSet(fontSet(documentRealm(set.document)?.fonts));
    fontSetHandles.set(set.document, set.fonts);
    binding.setDocumentFonts(set.document, set.fonts);
  }
  binding.setFontFaces(set.fonts, handles);
};

const WOFF = 0x774f4646;
const MAX_FONT_BYTES = 128 * 1024 * 1024;

const sfntOf = (bytes: Uint8Array): Uint8Array | null => {
  if (bytes.length > MAX_FONT_BYTES) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 44 || view.getUint32(0) !== WOFF) {
    return bytes;
  }
  const count = view.getUint16(12);
  if (count === 0 || bytes.length < 44 + count * 20) {
    return null;
  }
  let declared = 0;
  for (let index = 0; index < count; index++) {
    declared += view.getUint32(44 + index * 20 + 12);
  }
  if (declared > MAX_FONT_BYTES) {
    return null;
  }
  const tables: { tag: number; checksum: number; data: Uint8Array }[] = [];
  for (let index = 0; index < count; index++) {
    const at = 44 + index * 20;
    const offset = view.getUint32(at + 4);
    const compressed = view.getUint32(at + 8);
    const length = view.getUint32(at + 12);
    const raw = bytes.subarray(offset, offset + compressed);
    let data: Uint8Array;
    try {
      data =
        compressed < length ? process.getBuiltinModule('node:zlib').inflateSync(raw, { maxOutputLength: length }) : raw;
    } catch {
      return null;
    }
    if (data.length !== length) {
      return null;
    }
    tables.push({ tag: view.getUint32(at), checksum: view.getUint32(at + 16), data });
  }
  const padded = (length: number): number => (length + 3) & ~3;
  let offset = 12 + count * 16;
  const sfnt = new Uint8Array(tables.reduce((size, table) => size + padded(table.data.length), offset));
  const out = new DataView(sfnt.buffer);
  const power = 2 ** Math.floor(Math.log2(count));
  out.setUint32(0, view.getUint32(4));
  out.setUint16(4, count);
  out.setUint16(6, power * 16);
  out.setUint16(8, Math.log2(power));
  out.setUint16(10, (count - power) * 16);
  tables.forEach((table, index) => {
    out.setUint32(12 + index * 16, table.tag);
    out.setUint32(16 + index * 16, table.checksum);
    out.setUint32(20 + index * 16, offset);
    out.setUint32(24 + index * 16, table.data.length);
    sfnt.set(table.data, offset);
    offset += padded(table.data.length);
  });
  return sfnt;
};

const faceKey = (state: FaceState): string => JSON.stringify([state.family, ...numericDescriptors(state.descriptors)]);

const releasedFaces = new FinalizationRegistry<number>((handle) => binding.releaseFont(handle));

const register = (face: object, bytes: Uint8Array | null): boolean => {
  const font = bytes === null ? null : sfntOf(bytes);
  if (font === null) {
    return false;
  }
  const state = faceState(face as Platform);
  const handle = binding.registerFont(state.family, font, ...numericDescriptors(state.descriptors));
  if (handle === null) {
    return false;
  }
  state.handle = handle;
  releasedFaces.register(face, handle, state);
  return true;
};

const freeFace = (state: FaceState): void => {
  if (state.handle !== null) {
    releasedFaces.unregister(state);
    binding.releaseFont(state.handle);
    state.handle = null;
  }
};

const startLoad = (face: object, document = 0): void => {
  const state = faceState(face as Platform);
  if (state.status !== 'unloaded') {
    return;
  }
  state.status = 'loading';
  if (document !== 0) {
    state.release = delayLoad(document);
  }
  for (const set of state.sets) {
    beginLoading(set);
  }
  const R = state.realm;
  const load = async (source: string): Promise<boolean> => {
    for (const candidate of sourceUrls(source)) {
      let url: string;
      try {
        url = new URL(candidate, state.base).href;
      } catch {
        continue;
      }
      if (register(face, (await loadSubresource(R, url, 0))?.body ?? null)) {
        return true;
      }
    }
    return false;
  };
  queueTask(
    R,
    () => {
      if (typeof state.source !== 'string') {
        settle(state, face, register(face, state.source));
        return;
      }
      load(state.source).then(
        (ok) => settle(state, face, ok),
        () => settle(state, face, false),
      );
    },
    0,
  );
};

const beginLoading = (set: SetState): void => {
  set.pending++;
  if (set.resolveReady === null) {
    set.ready = new set.realm.intrinsics.Promise<object>((resolve) => {
      set.resolveReady = resolve;
    });
  }
};

const createFace = (
  R: Realm,
  family: string,
  source: string | Uint8Array,
  descriptors: Partial<Record<Descriptor, string>>,
  base: string,
  css: boolean,
  newTarget?: AnyConstructor,
): object => {
  let resolve!: (face: object) => void;
  let reject!: (error: unknown) => void;
  const loaded = new R.intrinsics.Promise<object>((accept, refuse) => {
    resolve = accept;
    reject = refuse;
  });
  loaded.catch(() => {});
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
    handle: null,
    release: null,
  };
  return create(R, IFACE.FontFace, FontFaceImpl, [state], newTarget);
};

const parseRule = (
  text: string,
): { family: string; src: string; descriptors: Partial<Record<Descriptor, string>> } | null => {
  const body = text.slice(text.indexOf('{') + 1, text.lastIndexOf('}'));
  const values: Record<string, string> = {};
  for (const match of body.matchAll(/([a-z-]+)\s*:\s*((?:[^;"']|"[^"]*"|'[^']*')*)/gi)) {
    values[match[1].toLowerCase()] = match[2].trim();
  }
  if (values['font-family'] === undefined || values.src === undefined) {
    return null;
  }
  return {
    family: values['font-family'],
    src: values.src,
    descriptors: {
      style: values['font-style'] ?? 'normal',
      weight: values['font-weight'] ?? 'normal',
      stretch: values['font-width'] ?? values['font-stretch'] ?? 'normal',
    },
  };
};

const sets = new WeakMap<Realm, Map<number, object>>();
const fontSetHandles = new Map<number, number>();

const peekSet = (document: number): object | undefined => {
  const R = documentRealm(document);
  return R === undefined ? undefined : sets.get(R)?.get(document);
};

const sheetBase = (document: number): string => {
  return documentState(document).url;
};

export const syncFontFaces = (document: number): void => {
  const set = peekSet(document);
  const stamp = `${treeVersion()}:${attributeVersion()}`;
  if (set !== undefined && setState(set as Platform).stamp === stamp) {
    return;
  }
  const R = documentRealm(document);
  if (R === undefined) {
    return;
  }
  const state = setState((set ?? fontsOf(R, document)) as Platform);
  state.stamp = stamp;
  state.order = [];
  state.winners = new Map();
  const css = new Map<string, object>();
  for (const rule of binding.fontFaces(document)) {
    const key = `${rule.sheet}\u0000${rule.text}`;
    let face = css.get(key) ?? state.css.get(key);
    if (face === undefined) {
      const parsed = parseRule(rule.text);
      if (parsed === null) {
        continue;
      }
      face = createFace(R, parsed.family, parsed.src, parsed.descriptors, sheetBase(document), true);
      faceState(face as Platform).sets.add(state);
    }
    css.set(key, face);
    state.order.push(face);
    state.winners.delete(faceKey(faceState(face as Platform)));
    state.winners.set(faceKey(faceState(face as Platform)), face);
  }
  for (const [key, face] of state.css) {
    if (!css.has(key)) {
      detach(state, face);
    }
  }
  state.css = css;
  for (const face of state.winners.values()) {
    startLoad(face, document);
  }
  applyFaces(state);
};

const syncing = new Set<number>();

export const scheduleFontSync = (document: number): void => {
  const R = documentRealm(document);
  if (R === undefined || R.document !== document || syncing.has(document)) {
    return;
  }
  syncing.add(document);
  const release = delayLoad(document);
  queueTask(
    R,
    () => {
      syncing.delete(document);
      try {
        syncFontFaces(document);
      } finally {
        release();
      }
    },
    0,
  );
};

export const fontSetOf = (R: Realm, document: number): number => {
  if (document !== 0) {
    syncFontFaces(document);
  }
  const set = document === 0 ? undefined : (sets.get(documentRealm(document) ?? R)?.get(document) ?? peekSet(document));
  const fonts = set === undefined ? (fontSetHandles.get(document) ?? 0) : setState(set as Platform).fonts;
  return fonts === 0 ? fontSet(R.fonts) : fonts;
};

export const fontsOf = (R: Realm, document: number): object => {
  let map = sets.get(R);
  let set = map?.get(document);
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
      fonts: 0,
    };
    set = create(R, IFACE.FontFaceSet, FontFaceSetImpl, [state]);
    state.self = set as Platform;
    if (map === undefined) {
      map = new Map();
      sets.set(R, map);
    }
    map.set(document, set);
  }
  return set;
};

onNodesFreed((ids, realms) => {
  const fontSetMaps =
    realms === undefined || realms.size === 0
      ? []
      : Array.from(realms, (R) => sets.get(R)).filter(
          (map): map is Map<number, object> => map !== undefined && map.size > 0,
        );
  if (fontSetHandles.size === 0 && syncing.size === 0 && fontSetMaps.length === 0) {
    return;
  }
  for (let index = 0; index < ids.length; index++) {
    const id = ids[index];
    syncing.delete(id);
    const handle = fontSetHandles.get(id);
    if (handle !== undefined) {
      fontSetHandles.delete(id);
      binding.releaseFontSet(handle);
    }
    for (const map of fontSetMaps) {
      const set = map.get(id);
      if (set === undefined) {
        continue;
      }
      map.delete(id);
      const state = setState(set as Platform);
      state.fonts = 0;
      for (const face of state.added) {
        detach(state, face);
      }
      for (const face of state.css.values()) {
        detach(state, face);
        freeFace(faceState(face as Platform));
      }
    }
  }
});

const descriptorAccessors = Object.fromEntries(
  DESCRIPTORS.flatMap((name) => [
    [`get_${name}`, (_: Realm, self: Platform) => faceState(self).descriptors[name]],
    [
      `set_${name}`,
      (_: Realm, self: Platform, value: string) => {
        faceState(self).descriptors[name] = value;
      },
    ],
  ]),
);

const FontFace = {
  construct(
    R: Realm,
    newTarget: AnyConstructor,
    family: string,
    source: unknown,
    { width, ...descriptors }: Partial<Record<Descriptor | 'width', string>> = {},
  ): object {
    const bytes =
      typeof source === 'string'
        ? source
        : ArrayBuffer.isView(source)
          ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength).slice()
          : new Uint8Array(source as ArrayBuffer).slice();
    const base = R.document === 0 ? 'about:blank' : documentState(R.document).url;
    const face = createFace(
      R,
      family,
      bytes,
      width === undefined ? descriptors : { ...descriptors, stretch: width },
      base,
      false,
      newTarget,
    );
    if (typeof bytes !== 'string') {
      startLoad(face);
    }
    return face;
  },
  get_family: (_: Realm, self: Platform) => faceState(self).family,
  set_family: (_: Realm, self: Platform, value: string) => {
    faceState(self).family = value;
  },
  ...descriptorAccessors,
  get_width: (_: Realm, self: Platform) => faceState(self).descriptors.stretch,
  set_width: (_: Realm, self: Platform, value: string) => {
    faceState(self).descriptors.stretch = value;
  },
  get_status: (_: Realm, self: Platform) => faceState(self).status,
  get_loaded: (_: Realm, self: Platform) => faceState(self).loaded,
  load(_: Realm, self: Platform): Promise<object> {
    startLoad(proxyOf(self));
    return faceState(self).loaded;
  },
};

const familiesOf = (R: Realm, font: string): string[] | null => {
  const document = R.document;
  if (document === 0) {
    return null;
  }
  const block = binding.styleSet(document, 0, '', 'font', font, false);
  if (block === null) {
    return null;
  }
  return binding
    .styleValue(document, block, 'font-family')
    .split(',')
    .map((name) => unquote(name));
};

const members = (self: Platform): object[] => {
  const state = setState(self);
  syncFontFaces(state.document);
  return [...state.order, ...state.added];
};

const matchingFaces = (self: Platform, families: string[]): object[] => {
  const winners = new Map<string, object>();
  for (const face of members(self)) {
    const state = faceState(face as Platform);
    if (families.includes(state.family)) {
      winners.delete(faceKey(state));
      winners.set(faceKey(state), face);
    }
  }
  return [...winners.values()];
};

const FontFaceSet = {
  values: (_: Realm, self: Platform) => members(self),
  add(R: Realm, self: Platform, face: object): object {
    const state = setState(self);
    const added = faceState(face as Platform);
    if (added.css) {
      throw domException(R, 'InvalidModificationError', 'CSS-connected font faces cannot be added.');
    }
    if (!state.added.includes(face)) {
      state.added.push(face);
      added.sets.add(state);
      if (added.status === 'loading') {
        beginLoading(state);
      }
      applyFaces(state);
    }
    return proxyOf(self);
  },
  delete(_: Realm, self: Platform, face: object): boolean {
    const state = setState(self);
    const index = state.added.indexOf(face);
    if (index === -1 || faceState(face as Platform).css) {
      return false;
    }
    state.added.splice(index, 1);
    detach(state, face);
    applyFaces(state);
    return true;
  },
  clear(_: Realm, self: Platform): void {
    const state = setState(self);
    for (const face of state.added.splice(0)) {
      detach(state, face);
    }
    applyFaces(state);
  },
  get_ready(R: Realm, self: Platform): Promise<object> {
    const state = setState(self);
    syncFontFaces(state.document);
    state.ready ??= R.intrinsics.Promise.resolve(proxyOf(self));
    return state.ready;
  },
  get_status(_: Realm, self: Platform): string {
    const state = setState(self);
    syncFontFaces(state.document);
    return state.pending > 0 ? 'loading' : 'loaded';
  },
  load(R: Realm, self: Platform, font: string): Promise<object[]> {
    const families = familiesOf(R, font);
    if (families === null) {
      return R.intrinsics.Promise.reject(domException(R, 'SyntaxError', `'${font}' is not a valid font.`));
    }
    const matching = matchingFaces(self, families);
    for (const face of matching) {
      startLoad(face);
    }
    return R.intrinsics.Promise.all(matching.map((face) => faceState(face as Platform).loaded)).then((faces) =>
      R.intrinsics.Array.from(faces),
    );
  },
  check(R: Realm, self: Platform, font: string): boolean {
    const families = familiesOf(R, font);
    if (families === null) {
      throw domException(R, 'SyntaxError', `'${font}' is not a valid font.`);
    }
    return matchingFaces(self, families).every((face) => faceState(face as Platform).status === 'loaded');
  },
};

export const fontImplementations = (): Record<string, Record<string, unknown>> => ({
  FontFace,
  FontFaceSet,
  Document: { get_fonts: (R: Realm, self: Platform) => fontsOf(R, idOfSelf(self)) },
});
