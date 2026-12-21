import { domException } from '../errors';
import {
  Namespace,
  NamespaceCode,
  binding,
  elementLocalName,
  isConnected,
  isHTMLElement,
  namespaceOf,
} from '../native';
import type { Platform } from '../platform';
import { documentRealm, ownerDocumentOf, realmOfNode, wrap } from '../wrap';
import { parseURL } from './document';
import { getAttributeValue, setAttributeValue } from './element';
import { fire } from './events';
import { metrics } from './geometry';
import { asciiLowercase, idOfSelf, stripAsciiWhitespace } from './node';
import { hooks } from './hooks';
import { delayLoad, potentialCORS } from '../loader';
import { enableMutationLog } from './observers';
import { parseFloatingPoint, parseNonNegativeInteger } from './reflect';
import { scheduleRendering } from './rendering';
import { onNodesFreed } from './release';
import { loadSubresource } from './subresource';
import { firstElementChildOf, forEachDescendant, nextElementSiblingOf, nextSiblingOf, parentOf, rootOf } from './tree';
import { queueTask } from './window';
import type { AnyConstructor } from '../types/common';
import type { AvailableImage, ImageSource, ImageState, Metrics, Natural, SourceSize } from '../types/graphics';
import type { Realm } from '../types/realm';

const images = new Map<number, ImageState>();

const isSVGImage = (id: number): boolean => namespaceOf(id) === NamespaceCode.SVG && elementLocalName(id) === 'image';

const isImageInput = (id: number): boolean =>
  namespaceOf(id) === NamespaceCode.HTML &&
  elementLocalName(id) === 'input' &&
  asciiLowercase(getAttributeValue(id, 'type') ?? '') === 'image';

export const isImage = (id: number): boolean =>
  (namespaceOf(id) === NamespaceCode.HTML && elementLocalName(id) === 'img') || isSVGImage(id) || isImageInput(id);

const imageState = (id: number): ImageState => {
  let state = images.get(id);
  if (state === undefined) {
    state = {
      id,
      handle: 0,
      width: 0,
      height: 0,
      natural: null,
      density: 1,
      state: 'unavailable',
      url: '',
      source: null,
      generation: 0,
      pending: false,
      clean: true,
      decodes: [],
    };
    images.set(id, state);
  }
  return state;
};

export const imageHandle = (
  id: number,
): { handle: number; width: number; height: number; clean: boolean } | 'broken' | null => {
  const state = images.get(id);
  if (state === undefined || state.state === 'unavailable') {
    return null;
  }
  if (state.state === 'broken') {
    return 'broken';
  }
  if (state.handle === 0) {
    return null;
  }
  return { handle: state.handle, width: state.width, height: state.height, clean: state.clean };
};

const clearImage = (state: ImageState): void => {
  if (state.handle !== 0) {
    binding.imageRelease(state.handle);
    binding.drawableSetImage(state.id, 0, false);
  }
  if (state.natural !== null) {
    binding.setImageSize(state.id, null);
  }
  state.handle = 0;
  state.width = 0;
  state.height = 0;
  state.natural = null;
};

const naturalDimensions = (state: ImageState): [number, number] => {
  const { width, height, ratio } = state.natural!;
  const density = state.density;
  if (width !== null && height !== null) {
    return [width / density, height / density];
  }
  if (width !== null) {
    return [width / density, ratio === null ? 150 : width / ratio / density];
  }
  if (height !== null) {
    return [ratio === null ? 300 : (height * ratio) / density, height / density];
  }
  if (ratio === null) {
    return [300, 150];
  }
  return ratio > 2 ? [300, 300 / ratio] : [150 * ratio, 150];
};

const SVG_UNITS: Record<string, number> = {
  '': 1,
  px: 1,
  in: 96,
  cm: 96 / 2.54,
  mm: 96 / 25.4,
  q: 96 / 101.6,
  pt: 4 / 3,
  pc: 16,
  em: 16,
  rem: 16,
  ex: 8,
  ch: 8,
};

const SVG_NUMBER = /^[-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][-+]?\d+)?/;

const svgLength = (value: string | null): number | null => {
  const trimmed = stripAsciiWhitespace(value ?? '');
  const number = SVG_NUMBER.exec(trimmed)?.[0];
  const scale = number === undefined ? undefined : SVG_UNITS[asciiLowercase(trimmed.slice(number.length))];
  const length = scale === undefined ? Number.NaN : Number(number) * scale;
  return length >= 0 ? length : null;
};

const viewBoxRatio = (value: string | null): number | null => {
  const parts = value?.trim().split(/[\t\n\f\r ]*,[\t\n\f\r ]*|[\t\n\f\r ]+/) ?? [];
  if (parts.length !== 4 || !parts.every((part) => SVG_NUMBER.exec(part)?.[0] === part)) {
    return null;
  }
  const width = Number(parts[2]);
  const height = Number(parts[3]);
  return width > 0 && height > 0 ? width / height : null;
};

export const svgNatural = (bytes: Uint8Array): Natural | null => {
  const document = binding.parseXml(new TextDecoder().decode(bytes));
  if (typeof document !== 'number') {
    return null;
  }
  try {
    const root = firstElementChildOf(document);
    if (root === 0 || namespaceOf(root) !== NamespaceCode.SVG || elementLocalName(root) !== 'svg') {
      return null;
    }
    const width = svgLength(getAttributeValue(root, 'width'));
    let height = svgLength(getAttributeValue(root, 'height'));
    const viewBox = viewBoxRatio(getAttributeValue(root, 'viewBox'));
    if (width !== null && width > 0 && height === 0 && viewBox !== null) {
      height = null;
    }
    const ratio = width !== null && height !== null ? (width > 0 && height > 0 ? width / height : null) : viewBox;
    return { width, height, ratio };
  } finally {
    binding.releaseDocuments([document]);
  }
};

const MAX_AVAILABLE_IMAGES = 64;
const MAX_AVAILABLE_IMAGE_BYTES = 64 * 1024 * 1024;

const availableImages = new Map<number, Map<string, AvailableImage>>();

const decodeImage = (bytes: Uint8Array, clean: boolean): AvailableImage | null => {
  const decoded = binding.imageDecode(bytes);
  const svg = bytes[bytes.findIndex((byte) => byte > 0x20)] === 0x3c ? svgNatural(bytes) : null;
  const natural: Natural | null =
    svg ??
    (decoded.length >= 3
      ? { width: decoded[1], height: decoded[2], ratio: decoded[2] > 0 ? decoded[1] / decoded[2] : null }
      : null);
  if (natural === null) {
    return null;
  }
  return { handle: decoded[0] ?? 0, width: decoded[1] ?? 0, height: decoded[2] ?? 0, natural, clean };
};

const forgetAvailable = (image: AvailableImage | undefined): void => {
  if (image !== undefined && image.handle !== 0) {
    binding.imageRelease(image.handle);
  }
};

const remember = (document: number, key: string, image: AvailableImage): void => {
  let available = availableImages.get(document);
  if (available === undefined) {
    available = new Map();
    availableImages.set(document, available);
  }
  forgetAvailable(available.get(key));
  available.delete(key);
  available.set(key, image);
  let bytes = 0;
  for (const entry of available.values()) {
    bytes += entry.width * entry.height * 4;
  }
  for (const [oldest, entry] of available) {
    if (available.size <= MAX_AVAILABLE_IMAGES && bytes <= MAX_AVAILABLE_IMAGE_BYTES) {
      break;
    }
    forgetAvailable(entry);
    available.delete(oldest);
    bytes -= entry.width * entry.height * 4;
  }
};

onNodesFreed((ids) => {
  if (availableImages.size === 0) {
    return;
  }
  for (let index = 0; index < ids.length; index++) {
    const available = availableImages.get(ids[index]);
    if (available !== undefined) {
      available.forEach(forgetAvailable);
      availableImages.delete(ids[index]);
    }
  }
});

const settleDecodes = (R: Realm, state: ImageState, ok: boolean): void => {
  const pending = state.decodes.splice(0);
  for (const decode of pending) {
    if (ok) {
      decode.resolve();
    } else {
      decode.reject(domException(R, 'EncodingError', 'The image could not be decoded.'));
    }
  }
};

const CONTAIN = 1;

const isSpace = (c: string | undefined): boolean => c === ' ' || c === '\t' || c === '\n' || c === '\f' || c === '\r';

const tokenizeDescriptors = (input: string, start: number, descriptors: string[]): number => {
  let position = start;
  while (isSpace(input[position])) {
    position++;
  }
  let current = '';
  let state: 'descriptor' | 'parens' | 'after' = 'descriptor';
  for (; ; position++) {
    const c = input[position] as string | undefined;
    if (state === 'descriptor') {
      if (isSpace(c)) {
        if (current !== '') {
          descriptors.push(current);
          current = '';
        }
        state = 'after';
      } else if (c === ',' || c === undefined) {
        if (current !== '') {
          descriptors.push(current);
        }
        return c === undefined ? position : position + 1;
      } else {
        current += c;
        if (c === '(') {
          state = 'parens';
        }
      }
    } else if (state === 'parens') {
      if (c === undefined) {
        descriptors.push(current);
        return position;
      }
      current += c;
      if (c === ')') {
        state = 'descriptor';
      }
    } else if (c === undefined) {
      return position;
    } else if (!isSpace(c)) {
      state = 'descriptor';
      position--;
    }
  }
};

const VALID_INTEGER = /^\d+$/;
const VALID_FLOAT = /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][-+]?\d+)?$/;

const parseDescriptors = (url: string, descriptors: string[]): ImageSource | null => {
  let width: number | undefined;
  let density: number | undefined;
  let height: number | undefined;
  let error = false;
  for (const descriptor of descriptors) {
    const value = descriptor.slice(0, -1);
    const suffix = descriptor.at(-1);
    if (suffix === 'w' && VALID_INTEGER.test(value)) {
      error ||= width !== undefined || density !== undefined;
      width = Number(value);
      error ||= width === 0;
    } else if (suffix === 'x' && VALID_FLOAT.test(value)) {
      error ||= width !== undefined || density !== undefined || height !== undefined;
      density = Number(value);
      error ||= density < 0;
    } else if (suffix === 'h' && VALID_INTEGER.test(value)) {
      error ||= height !== undefined || density !== undefined;
      height = Number(value);
      error ||= height === 0;
    } else {
      error = true;
    }
  }
  if (error || (height !== undefined && width === undefined)) {
    return null;
  }
  return { url, width, height, density };
};

const parseSrcset = (input: string): ImageSource[] => {
  const candidates: ImageSource[] = [];
  let position = 0;
  for (;;) {
    while (isSpace(input[position]) || input[position] === ',') {
      position++;
    }
    if (position >= input.length) {
      return candidates;
    }
    const start = position;
    while (position < input.length && !isSpace(input[position])) {
      position++;
    }
    let url = input.slice(start, position);
    const descriptors: string[] = [];
    if (url.endsWith(',')) {
      url = url.replace(/(?<!,),+$/, '');
    } else {
      position = tokenizeDescriptors(input, position, descriptors);
    }
    const candidate = parseDescriptors(url, descriptors);
    if (candidate !== null) {
      candidates.push(candidate);
    }
  }
};

const SUPPORTED_IMAGE_TYPES = new Set([
  'image/apng',
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/svg+xml',
  'image/vnd.microsoft.icon',
  'image/webp',
  'image/x-icon',
]);

const AUTO_SIZES = /^[\t\n\f\r ]*auto[\t\n\f\r ]*(?:,|$)/i;

const autoSizes = (id: number): string => {
  const sizes = getAttributeValue(id, 'sizes') ?? '';
  return AUTO_SIZES.test(sizes) ? sizes : '';
};

const sourceSize = (id: number, sizes: string): SourceSize => {
  if (lazyAttribute(id) && AUTO_SIZES.test(sizes) && AUTO_SIZES.test(getAttributeValue(id, 'sizes') ?? '')) {
    const state = imageState(id);
    const box = metrics(id);
    if (box !== null) {
      state.autoWidth = contentSize(box, 'width');
    }
    if (box !== null || (isConnected(id) && state.autoWidth !== undefined)) {
      return { width: state.autoWidth!, height: Number.NaN, fit: 0 };
    }
  }
  const [width, height, fit] = binding.sourceSize(ownerDocumentOf(id), sizes);
  return { width, height, fit };
};

const displayedWidth = (size: SourceSize, width: number, height: number | undefined): number => {
  if (size.fit === 0 || height === undefined) {
    return size.width;
  }
  const fitted = (size.height * width) / height;
  return size.fit === CONTAIN ? Math.min(size.width, fitted) : Math.max(size.width, fitted);
};

const sourceSet = (id: number): { url: string; density: number }[] => {
  const document = ownerDocumentOf(id);
  const parent = parentOf(id);
  const inPicture = isHTMLElement(parent) && elementLocalName(parent) === 'picture';
  for (let child = inPicture ? firstElementChildOf(parent) : id; child !== 0; child = nextElementSiblingOf(child)) {
    let candidates: ImageSource[];
    if (child === id) {
      const srcset = getAttributeValue(id, 'srcset');
      candidates = srcset === null ? [] : parseSrcset(srcset);
      const source = getAttributeValue(id, 'src');
      if (
        source !== null &&
        source !== '' &&
        !candidates.some((candidate) => candidate.density === 1 || candidate.width !== undefined)
      ) {
        candidates.push({ url: source });
      }
    } else {
      const srcset = getAttributeValue(child, 'srcset');
      if (!isHTMLElement(child) || elementLocalName(child) !== 'source' || srcset === null) {
        continue;
      }
      candidates = parseSrcset(srcset);
      const media = getAttributeValue(child, 'media');
      const type = getAttributeValue(child, 'type')?.split(';')[0].trim().toLowerCase();
      if (
        candidates.length === 0 ||
        (media !== null && !binding.matchMedia(document, media)) ||
        (type !== undefined && type !== '' && !SUPPORTED_IMAGE_TYPES.has(type))
      ) {
        continue;
      }
    }
    const size = candidates.some((candidate) => candidate.width !== undefined)
      ? sourceSize(id, getAttributeValue(child, 'sizes') ?? autoSizes(id))
      : null;
    return candidates.map(({ url, width, height, density }) => ({
      url,
      density: density ?? (width === undefined ? 1 : width / displayedWidth(size!, width, height)),
    }));
  }
  return [];
};

export const selectSource = (id: number): { url: string; density: number } | null => {
  if (isSVGImage(id) || isImageInput(id)) {
    const url = isImageInput(id)
      ? getAttributeValue(id, 'src')
      : (getAttributeValue(id, 'href') ?? binding.getAttributeNs(id, Namespace.XLINK, 'href'));
    return url === null ? null : { url, density: 1 };
  }
  let selected: { url: string; density: number } | null = null;
  for (const candidate of sourceSet(id)) {
    if (
      selected === null ||
      (candidate.density >= 1
        ? selected.density < 1 || candidate.density < selected.density
        : selected.density < 1 && candidate.density > selected.density)
    ) {
      selected = candidate;
    }
  }
  return selected;
};

export const updateImageData = (id: number): void => {
  if (!isImage(id)) {
    const state = images.get(id);
    if (state !== undefined && namespaceOf(id) === NamespaceCode.HTML && elementLocalName(id) === 'input') {
      state.generation++;
      clearImage(state);
      state.state = 'unavailable';
    }
    return;
  }
  if (documentRealm(ownerDocumentOf(id)) === undefined) {
    return;
  }
  enableMutationLog();
  const R = realmOfNode(id);
  const state = imageState(id);
  const generation = ++state.generation;
  const selected = selectSource(id);
  const source = selected?.url ?? null;
  state.source = source;
  deferred.delete(id);
  if (!isActive(R, id)) {
    clearImage(state);
    state.state = 'unavailable';
    settleDecodes(R, state, false);
    return;
  }
  const fail = (): void => {
    clearImage(state);
    state.state = 'broken';
    settleDecodes(R, state, false);
    queueTask(R, () => fire(R, wrap(id)!, 'error'), 0);
  };
  const failSoon = (current: string): void => {
    state.url = current;
    clearImage(state);
    state.state = 'unavailable';
    queueMicrotask(() => {
      if (state.generation === generation) {
        fail();
      }
    });
  };
  if (source === null) {
    if (getAttributeValue(id, 'src') !== null) {
      failSoon('');
      return;
    }
    clearImage(state);
    state.state = 'unavailable';
    state.url = '';
    settleDecodes(R, state, false);
    return;
  }
  const url = parseURL(ownerDocumentOf(id), source);
  if (url === null) {
    failSoon(source);
    return;
  }
  state.url = url.href;
  clearImage(state);
  state.state = 'unavailable';
  settleDecodes(R, state, false);
  const cors = getAttributeValue(id, 'crossorigin');
  const key = `${corsState(cors)} ${url.href}`;
  const load = (): void => {
    if (state.generation !== generation) {
      return;
    }
    state.pending = false;
    if (!R.loadSubresources) {
      return;
    }
    if (!isActive(realmOfNode(id), id)) {
      settleDecodes(R, state, false);
      return;
    }
    const available = availableImages.get(ownerDocumentOf(id))?.get(key);
    if (available !== undefined) {
      present(available);
      loaded();
      return;
    }
    if (isLazy(id) && !nearViewport(id)) {
      deferred.set(id, load);
      scheduleRendering(R);
      return;
    }
    const release = delayLoad(ownerDocumentOf(id));
    const signal = R.requests.signal;
    loadSubresource(R, url.href, id, { headers: {}, ...potentialCORS(cors) })
      .then((loaded) => signal.aborted || decode(loaded?.body ?? null, loaded?.clean ?? false))
      .finally(release);
  };
  const present = (image: AvailableImage): void => {
    const { natural, clean } = image;
    state.handle = image.handle === 0 ? 0 : binding.imageClone(image.handle);
    state.width = image.width;
    state.height = image.height;
    state.natural = natural;
    state.density = selected!.density;
    state.state = 'available';
    state.clean = clean;
    binding.drawableSetImage(id, state.handle, clean);
    const density = state.density;
    binding.setImageSize(id, [
      (natural.width ?? Number.NaN) / density,
      (natural.height ?? Number.NaN) / density,
      natural.ratio ?? Number.NaN,
    ]);
  };
  const loaded = (): void => {
    settleDecodes(R, state, true);
    fire(R, wrap(id)!, 'load');
  };
  const decode = (bytes: Uint8Array | null, clean: boolean): void => {
    if (state.generation !== generation) {
      return;
    }
    const image = bytes === null ? null : decodeImage(bytes, clean);
    if (image === null) {
      fail();
      return;
    }
    remember(ownerDocumentOf(id), key, image);
    present(image);
    loaded();
  };
  const available = availableImages.get(ownerDocumentOf(id))?.get(key);
  if (available !== undefined && R.loadSubresources && !usesSourceSet(id)) {
    present(available);
    queueTask(R, loaded, 0);
    return;
  }
  state.pending = true;
  queueTask(R, load, 0);
};

const usesSourceSet = (id: number): boolean =>
  getAttributeValue(id, 'srcset') !== null || isHTML(parentOf(id), 'picture');

const isActive = (R: Realm, id: number): boolean => R.window !== undefined && R.document === ownerDocumentOf(id);

const deferred = new Map<number, () => void>();

export const scriptingEnabled = (id: number): boolean => binding.documentScripting(ownerDocumentOf(id));

export const lazyAttribute = (id: number): boolean => getAttributeValue(id, 'loading')?.toLowerCase() === 'lazy';

export const isLazy = (id: number): boolean => lazyAttribute(id) && scriptingEnabled(id);

const nearViewport = (id: number): boolean => {
  const box = metrics(id);
  if (box === null) {
    return false;
  }
  const view = hooks.defaultView(ownerDocumentOf(id)) as {
    scrollX: number;
    scrollY: number;
    innerWidth: number;
    innerHeight: number;
  } | null;
  if (view === null) {
    return false;
  }
  const left = box.x - view.scrollX;
  const top = box.y - view.scrollY;
  const frame = realmOfNode(id).frame;
  return (
    left <= view.innerWidth &&
    top <= view.innerHeight &&
    left + box.width >= 0 &&
    top + box.height >= 0 &&
    (frame === undefined || nearViewport(frame.element))
  );
};

export const deferUntilVisible = (R: Realm, id: number, load: () => void): boolean => {
  if (!isLazy(id) || nearViewport(id)) {
    return false;
  }
  const previous = deferred.get(id);
  deferred.set(
    id,
    previous === undefined
      ? load
      : () => {
          previous();
          load();
        },
  );
  scheduleRendering(R);
  return true;
};

export const hasDeferredImages = (R: Realm): boolean => {
  for (const id of deferred.keys()) {
    if (ownerDocumentOf(id) === R.document) {
      return true;
    }
  }
  return false;
};

export const loadVisibleImages = (R: Realm): void => {
  for (const [id, load] of Array.from(deferred)) {
    if (ownerDocumentOf(id) === R.document && (!isLazy(id) || nearViewport(id))) {
      deferred.delete(id);
      load();
    }
  }
};

export const SOURCE_ATTRIBUTES = new Set(['srcset', 'sizes', 'media', 'type', 'width', 'height']);

const REFERRER_POLICIES = new Set([
  'no-referrer',
  'no-referrer-when-downgrade',
  'same-origin',
  'origin',
  'strict-origin',
  'origin-when-cross-origin',
  'strict-origin-when-cross-origin',
  'unsafe-url',
]);

const corsState = (value: string | null): string =>
  value === null ? 'no-cors' : asciiLowercase(value) === 'use-credentials' ? 'use-credentials' : 'anonymous';

const referrerPolicyState = (value: string | null): string => {
  const policy = asciiLowercase(value ?? '');
  return REFERRER_POLICIES.has(policy) ? policy : '';
};

const isHTML = (id: number, name: string): boolean => isHTMLElement(id) && elementLocalName(id) === name;

const updateFollowingImages = (source: number, picture: number): void => {
  if (!isHTML(picture, 'picture')) {
    return;
  }
  for (let next = nextElementSiblingOf(source); next !== 0; next = nextElementSiblingOf(next)) {
    updateImageData(next);
  }
};

export const imageAttributeChanged = (
  id: number,
  localName: string,
  oldValue: string | null,
  value: string | null,
): void => {
  if (
    localName === 'src' ||
    (localName === 'type' && namespaceOf(id) === NamespaceCode.HTML && elementLocalName(id) === 'input') ||
    localName === 'srcset' ||
    localName === 'sizes' ||
    (localName === 'crossorigin' && corsState(oldValue) !== corsState(value)) ||
    (localName === 'referrerpolicy' && referrerPolicyState(oldValue) !== referrerPolicyState(value)) ||
    (localName === 'href' && isSVGImage(id))
  ) {
    updateImageData(id);
  }
  if (SOURCE_ATTRIBUTES.has(localName) && isHTML(id, 'source')) {
    updateFollowingImages(id, parentOf(id));
  } else if (localName === 'loading' && !isLazy(id)) {
    const load = deferred.get(id);
    if (load !== undefined) {
      deferred.delete(id);
      load();
    }
  }
};

export const pictureChildInserted = (id: number): void => {
  const parent = parentOf(id);
  if (isHTML(id, 'img') && isHTML(parent, 'picture')) {
    updateImageData(id);
  } else if (isHTML(id, 'source')) {
    updateFollowingImages(id, parent);
  }
};

export const pictureChildRemoved = (id: number, parent: number, next: number): void => {
  if (!isHTML(parent, 'picture')) {
    return;
  }
  if (isHTML(id, 'img')) {
    updateImageData(id);
  } else if (isHTML(id, 'source') && next !== 0 && parentOf(next) === parent) {
    for (let child = next; child !== 0; child = nextSiblingOf(child)) {
      updateImageData(child);
    }
  }
};

export const imagesAdopted = (root: number): void => {
  if (isImage(root)) {
    updateImageData(root);
  }
  forEachDescendant(root, (id) => {
    if (isImage(id)) {
      updateImageData(id);
    }
  });
};

const imageMap = (id: number): number => {
  const usemap = getAttributeValue(id, 'usemap') ?? '';
  const hash = usemap.indexOf('#');
  if (hash === -1 || hash === usemap.length - 1) {
    return 0;
  }
  const name = usemap.slice(hash + 1);
  let map = 0;
  forEachDescendant(rootOf(id), (candidate) => {
    if (
      isHTML(candidate, 'map') &&
      (getAttributeValue(candidate, 'id') === name || getAttributeValue(candidate, 'name') === name)
    ) {
      map = candidate;
      return true;
    }
  });
  return map;
};

const AREA_SHAPES = new Map([
  ['circle', 'circle'],
  ['circ', 'circle'],
  ['default', 'default'],
  ['poly', 'poly'],
  ['polygon', 'poly'],
  ['rect', 'rect'],
  ['rectangle', 'rect'],
]);

const coordinates = (value: string): number[] =>
  value
    .split(/[\t\n\f\r ,;]+/)
    .filter((token) => token !== '')
    .map((token) => parseFloatingPoint(token.replace(/^[^\d.-]+/, '')) ?? 0);

const insidePolygon = (points: number[], x: number, y: number): boolean => {
  let inside = false;
  const count = Math.floor(points.length / 2);
  for (let index = 0, previous = count - 1; index < count; previous = index++) {
    const [x1, y1, x2, y2] = [points[2 * index], points[2 * index + 1], points[2 * previous], points[2 * previous + 1]];
    if (
      (x - x1) * (y2 - y1) === (y - y1) * (x2 - x1) &&
      x >= Math.min(x1, x2) &&
      x <= Math.max(x1, x2) &&
      y >= Math.min(y1, y2) &&
      y <= Math.max(y1, y2)
    ) {
      return true;
    }
    if (y1 > y !== y2 > y && x < ((x2 - x1) * (y - y1)) / (y2 - y1) + x1) {
      inside = !inside;
    }
  }
  return inside;
};

const areaContains = (area: number, x: number, y: number): boolean => {
  const shape = AREA_SHAPES.get(asciiLowercase(getAttributeValue(area, 'shape') ?? '')) ?? 'rect';
  const c = coordinates(getAttributeValue(area, 'coords') ?? '');
  switch (shape) {
    case 'default':
      return true;
    case 'circle':
      return c.length >= 3 && c[2] > 0 && (x - c[0]) ** 2 + (y - c[1]) ** 2 < c[2] ** 2;
    case 'poly':
      return c.length >= 6 && insidePolygon(c, x, y);
    default:
      return (
        c.length >= 4 &&
        x >= Math.min(c[0], c[2]) &&
        x < Math.max(c[0], c[2]) &&
        y >= Math.min(c[1], c[3]) &&
        y < Math.max(c[1], c[3])
      );
  }
};

export const imageMapAreaAt = (id: number, x: number, y: number): number => {
  const map = isHTML(id, 'img') ? imageMap(id) : 0;
  const box = map === 0 ? null : metrics(id);
  if (box === null) {
    return 0;
  }
  const left = x - box.x - box.border[3] - box.padding[3];
  const top = y - box.y - box.border[0] - box.padding[0];
  let found = 0;
  forEachDescendant(map, (area) => {
    if (isHTML(area, 'area') && areaContains(area, left, top)) {
      found = area;
      return true;
    }
  });
  return found;
};

export const imageInserted = (id: number): void => {
  const state = images.get(id);
  if (
    state === undefined ||
    state.source !== (selectSource(id)?.url ?? null) ||
    (state.state === 'unavailable' && !state.pending && !deferred.has(id) && state.source !== null)
  ) {
    updateImageData(id);
  } else if (deferred.has(id) && isConnected(id)) {
    scheduleRendering(realmOfNode(id));
  }
};

onNodesFreed((ids) => {
  if (images.size === 0 && deferred.size === 0) {
    return;
  }
  for (let index = 0; index < ids.length; index++) {
    const id = ids[index];
    deferred.delete(id);
    const state = images.get(id);
    if (state !== undefined) {
      if (state.handle !== 0) {
        binding.imageRelease(state.handle);
      }
      images.delete(id);
    }
  }
});

export const contentSize = (box: Metrics, name: 'width' | 'height'): number =>
  name === 'width'
    ? box.width - box.border[1] - box.border[3] - box.padding[1] - box.padding[3]
    : box.height - box.border[0] - box.border[2] - box.padding[0] - box.padding[2];

const naturalDimension = (id: number, name: 'width' | 'height'): number => {
  const state = images.get(id);
  return state?.state === 'available' ? Math.trunc(naturalDimensions(state)[name === 'width' ? 0 : 1]) : 0;
};

const dimension = (self: Platform, name: 'width' | 'height'): number => imageDimension(idOfSelf(self), name);

export const imageDimension = (id: number, name: 'width' | 'height'): number => {
  const box = metrics(id);
  if (box !== null) {
    return Math.max(0, Math.round(contentSize(box, name)));
  }
  return parseNonNegativeInteger(getAttributeValue(id, name) ?? '') ?? naturalDimension(id, name);
};

export const HTMLImageElement = {
  factory_Image(R: Realm, _newTarget: AnyConstructor, width?: number, height?: number): object {
    const document = R.document;
    const id = binding.createElement(document, 'img');
    if (width !== undefined) {
      setAttributeValue(R, id, 'width', String(width));
    }
    if (height !== undefined) {
      setAttributeValue(R, id, 'height', String(height));
    }
    return wrap(id)!;
  },
  get_width: (_: Realm, self: Platform) => dimension(self, 'width'),
  set_width: (R: Realm, self: Platform, value: number) =>
    setAttributeValue(R, idOfSelf(self), 'width', String(value > 0x7fffffff ? 0 : value)),
  get_height: (_: Realm, self: Platform) => dimension(self, 'height'),
  set_height: (R: Realm, self: Platform, value: number) =>
    setAttributeValue(R, idOfSelf(self), 'height', String(value > 0x7fffffff ? 0 : value)),
  get_naturalWidth: (_: Realm, self: Platform) => naturalDimension(idOfSelf(self), 'width'),
  get_naturalHeight: (_: Realm, self: Platform) => naturalDimension(idOfSelf(self), 'height'),
  get_complete(_: Realm, self: Platform): boolean {
    const id = idOfSelf(self);
    const source = selectSource(id)?.url ?? null;
    if (source === null || source === '') {
      return true;
    }
    const state = images.get(id);
    return state !== undefined && state.state !== 'unavailable';
  },
  get_currentSrc: (_: Realm, self: Platform) => images.get(idOfSelf(self))?.url ?? '',
  get_x: (_: Realm, self: Platform) => metrics(idOfSelf(self))?.x ?? 0,
  get_y: (_: Realm, self: Platform) => metrics(idOfSelf(self))?.y ?? 0,
  decode: (R: Realm, self: Platform): Promise<void> => {
    const id = idOfSelf(self);
    const state = imageState(id);
    return new R.intrinsics.Promise<void>((resolve, reject) => {
      if (state.state === 'available') {
        queueTask(
          R,
          () =>
            isActive(realmOfNode(id), id)
              ? resolve()
              : reject(domException(R, 'EncodingError', 'The image could not be decoded.')),
          0,
        );
      } else if (state.state === 'broken' || selectSource(id) === null || !isActive(realmOfNode(id), id)) {
        queueTask(R, () => reject(domException(R, 'EncodingError', 'The image could not be decoded.')), 0);
      } else {
        state.decodes.push({ resolve, reject });
      }
    });
  },
};
