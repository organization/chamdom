import { IFACE } from '../generated/ids';
import { domException } from '../errors';
import { NamespaceCode, NodeType, binding, elementLocalName, isConnected, namespaceOf } from '../native';
import { NodeImpl, StateImpl } from '../objects';
import { Platform, create, create1 } from '../platform';
import { serializableInterfaces } from '../structured-clone';
import { documentRealm, nodeId, ownerDocumentOf, peekWrapper, wrap } from '../wrap';
import { blockingDialog } from './dialog';
import { bodyOf, sameOriginDomain } from './document';
import { getAttributeValue } from './element';
import { frameOf, isInert } from './focus';
import { isEditingHost } from './html';
import { inTopLayer, topLayerPosition } from './top-layer';
import { hooks } from './hooks';
import { imageMapAreaAt } from './image';
import { eventState, retarget } from './events';
import { createPoint, invert, multiply, pointBounds, pointValues, rectCorners, translation } from './matrix';
import { documentElementOf, idOfSelf } from './node';
import { syncStates } from './states';
import { outerSvg, svgHits, svgLayout, svgTextRects } from './svg-layout';
import { loadImports } from './style';
import { cancelFrame, forgetScrollEnd, noteScroll, requestFrame } from './rendering';
import { onNodesFreed } from './release';
import { percentDecodeText, scrolled } from './window';
import {
  firstChildOf,
  following,
  followingSkippingChildren,
  indexOf,
  isShadowRootId,
  kindOf,
  nextSiblingOf,
  parentOf,
  parentOrHost,
  rootOf,
} from './tree';
import { type RangeImpl, collapsedRange, comparePoints, nodeLength } from './range';
import { isOpaqueRange, opaqueRangeText, textEntryValue } from './opaque-range';
import type { AnyConstructor } from '../types/common';
import type {
  BoxType,
  ConvertOptions,
  Metrics,
  PointInit,
  QuadInit,
  RectState,
  ScrollPort,
  ScrollPosition,
  SmoothScroll,
  SvgLayout,
  Viewport,
} from '../types/graphics';
import type { Realm } from '../types/realm';

class RectImpl extends StateImpl<RectState> {}
class RectListImpl extends StateImpl<{ rects: object[] }> {}

const rectState = (self: Platform): RectState => StateImpl.state(self as RectImpl);

export const rect = (
  R: Realm,
  x: number,
  y: number,
  width: number,
  height: number,
  iface: number = IFACE.DOMRect,
): object => {
  return create1(R, iface, RectImpl, { x, y, width, height });
};

const unrestricted = (value: unknown): number => (value === undefined ? 0 : Number(value));

const rectReadOnly = (iface: number) => ({
  construct: (R: Realm, newTarget: AnyConstructor, x?: number, y?: number, width?: number, height?: number) =>
    create(
      R,
      iface,
      RectImpl,
      [{ x: unrestricted(x), y: unrestricted(y), width: unrestricted(width), height: unrestricted(height) }],
      newTarget,
    ),
  static_fromRect: (R: Realm, other: Partial<RectState> = {}) =>
    rect(R, unrestricted(other.x), unrestricted(other.y), unrestricted(other.width), unrestricted(other.height), iface),
  get_x: (_: Realm, self: Platform) => rectState(self).x,
  get_y: (_: Realm, self: Platform) => rectState(self).y,
  get_width: (_: Realm, self: Platform) => rectState(self).width,
  get_height: (_: Realm, self: Platform) => rectState(self).height,
  get_top: (_: Realm, self: Platform) => Math.min(rectState(self).y, rectState(self).y + rectState(self).height),
  get_right: (_: Realm, self: Platform) => Math.max(rectState(self).x, rectState(self).x + rectState(self).width),
  get_bottom: (_: Realm, self: Platform) => Math.max(rectState(self).y, rectState(self).y + rectState(self).height),
  get_left: (_: Realm, self: Platform) => Math.min(rectState(self).x, rectState(self).x + rectState(self).width),
});

const DOMRect = {
  ...rectReadOnly(IFACE.DOMRect),
  set_x: (_: Realm, self: Platform, value: number) => {
    rectState(self).x = value;
  },
  set_y: (_: Realm, self: Platform, value: number) => {
    rectState(self).y = value;
  },
  set_width: (_: Realm, self: Platform, value: number) => {
    rectState(self).width = value;
  },
  set_height: (_: Realm, self: Platform, value: number) => {
    rectState(self).height = value;
  },
};

const listState = (self: Platform) => StateImpl.state(self as RectListImpl);

const DOMRectList = {
  get_length: (_: Realm, self: Platform) => listState(self).rects.length,
  item: (_: Realm, self: Platform, index: number) => listState(self).rects[index] ?? null,
  indexedGetter: (_: Realm, self: Platform, index: number) => listState(self).rects[index] ?? null,
};

const NO_VIEWPORT: Viewport = { innerWidth: 0, innerHeight: 0, scrollX: 0, scrollY: 0 };

export const viewOf = (document: number): Viewport | null => hooks.defaultView(document) as Viewport | null;

const viewport = (document: number): Viewport => viewOf(document) ?? NO_VIEWPORT;

const metricsBuffer = new Float64Array(21);
const boundingRectBuffer = new Float64Array(4);
const ZERO_SHIFT = { x: 0, y: 0 };

const layoutDisabled = (id: number): boolean => documentRealm(ownerDocumentOf(id))?.layout === false;

const readMetrics = (id: number, pseudo?: string): boolean => {
  if (layoutDisabled(id)) {
    return false;
  }
  syncStates(id);
  loadImports(id);
  return binding.layoutMetrics(id, metricsBuffer, pseudo);
};

export const metrics = (id: number, pseudo?: string): Metrics | null => {
  if (!readMetrics(id, pseudo)) {
    return null;
  }
  const values = metricsBuffer;
  return {
    x: values[0],
    y: values[1],
    width: values[2],
    height: values[3],
    border: [values[4], values[5], values[6], values[7]],
    padding: [values[8], values[9], values[10], values[11]],
    margin: [values[12], values[13], values[14], values[15]],
    scrollWidth: values[16],
    scrollHeight: values[17],
    scrollFromEnd: [values[18] === 1, values[19] === 1],
    inline: values[20] === 1,
  };
};

const isHTML = (id: number, name: string): boolean =>
  kindOf(id) === NodeType.ELEMENT && namespaceOf(id) === NamespaceCode.HTML && elementLocalName(id) === name;

const quirks = (document: number): boolean => binding.quirksMode(document) === 2;

const overflows = (id: number): string[] =>
  ['overflow-x', 'overflow-y'].map((property) => binding.computedValue(id, property) ?? 'visible');

const potentiallyScrollable = (body: number): boolean => {
  const parent = parentOf(body);
  return (
    metrics(body) !== null &&
    kindOf(parent) === NodeType.ELEMENT &&
    overflows(parent).some((value) => value !== 'visible') &&
    overflows(body).some((value) => value !== 'visible' && value !== 'clip')
  );
};

const scrollingElement = (document: number): number => {
  if (!quirks(document)) {
    return documentElementOf(document);
  }
  const body = bodyOf(document);
  return body !== 0 && !potentiallyScrollable(body) ? body : 0;
};

const isViewportElement = (id: number): boolean => id === scrollingElement(ownerDocumentOf(id));

const clientRects = (id: number): number[] => {
  if (layoutDisabled(id)) {
    return [];
  }
  syncStates(id);
  return binding.layoutClientRects(id);
};

const storedScroll = (id: number): { top: number; left: number } | undefined => {
  const wrapper = peekWrapper(id);
  const target = wrapper === undefined ? undefined : Platform.unwrap(wrapper);
  return target === undefined || target === null
    ? undefined
    : (NodeImpl.extra(target as NodeImpl).scroll as { top: number; left: number } | undefined);
};

export const scrollShift = (id: number): { x: number; y: number } => {
  if (scrolledElements.size === 0) {
    const view = viewport(ownerDocumentOf(id));
    if (view.scrollX === 0 && view.scrollY === 0) {
      return ZERO_SHIFT;
    }
  }
  const shift = { x: 0, y: 0 };
  let fixed = false;
  for (
    let node = kindOf(id) === NodeType.ELEMENT ? id : parentOrHost(id);
    node !== 0 && kindOf(node) === NodeType.ELEMENT;
  ) {
    const container = binding.containingBlock(node);
    if (container === 0) {
      fixed = position(node) === 'fixed';
      break;
    }
    const scroll = storedScroll(container);
    if (scroll !== undefined) {
      shift.x += scroll.left;
      shift.y += scroll.top;
    }
    node = container;
  }
  if (!fixed) {
    const view = viewport(ownerDocumentOf(id));
    shift.x += view.scrollX;
    shift.y += view.scrollY;
  }
  return shift;
};

const apply = (matrix: number[], x: number, y: number): [number, number] => {
  const w = matrix[3] * x + matrix[7] * y + matrix[15];
  return [(matrix[0] * x + matrix[4] * y + matrix[12]) / w, (matrix[1] * x + matrix[5] * y + matrix[13]) / w];
};

const toViewport = (
  id: number,
  transform = binding.layoutTransform(id),
): ((x: number, y: number, width: number, height: number) => RectState) => {
  const shift = scrollShift(id);
  return (x, y, width, height) => {
    const box =
      transform.length === 0
        ? { x, y, width, height }
        : pointBounds(rectCorners(x, y, width, height).map(([px, py]) => apply(transform, px, py)));
    return { x: box.x - shift.x, y: box.y - shift.y, width: box.width, height: box.height };
  };
};

export const viewportRect = (id: number, x: number, y: number, width: number, height: number): RectState =>
  toViewport(id)(x, y, width, height);

const viewportRects = (id: number, values: number[]): RectState[] => {
  if (values.length < 4) {
    return [];
  }
  const place = toViewport(id);
  const rects: RectState[] = [];
  for (let index = 0; index + 3 < values.length; index += 4) {
    rects.push(place(values[index], values[index + 1], values[index + 2], values[index + 3]));
  }
  return rects;
};

const nearViewport = (id: number): boolean => {
  const found = metrics(id);
  if (found === null) {
    return false;
  }
  const box = viewportRect(id, found.x, found.y, found.width, found.height);
  const view = viewport(ownerDocumentOf(id));
  return (
    box.x + box.width >= -view.innerWidth / 2 &&
    box.x <= view.innerWidth * 1.5 &&
    box.y + box.height >= -view.innerHeight / 2 &&
    box.y <= view.innerHeight * 1.5
  );
};

export const paddingOrigin = (id: number): [number, number] | null => {
  const found = metrics(id);
  if (found === null) {
    return null;
  }
  const shift = scrollShift(id);
  return [found.x + found.border[3] - shift.x, found.y + found.border[0] - shift.y];
};

export const svgRect = (id: number, given?: SvgLayout): RectState | null => {
  const layout = given ?? svgLayout(id);
  if (layout === null) {
    return null;
  }
  const { box, matrix } = layout;
  return toViewport(id, matrix)(box.x, box.y, box.width, box.height);
};

export const clientBox = (id: number, insetBorder = false): RectState | null => {
  const found = metrics(id);
  if (found === null) {
    return svgRect(id);
  }
  const [top, right, bottom, left] = insetBorder ? found.border : [0, 0, 0, 0];
  return viewportRect(id, found.x + left, found.y + top, found.width - left - right, found.height - top - bottom);
};

const getBoundingClientRect = (R: Realm, self: Platform): object => {
  const id = idOfSelf(self);
  if (layoutDisabled(id)) {
    return rect(R, 0, 0, 0, 0);
  }
  syncStates(id);
  loadImports(id);
  if (binding.layoutBoundingRect(id, boundingRectBuffer)) {
    const shift = scrollShift(id);
    return rect(
      R,
      boundingRectBuffer[0] - shift.x,
      boundingRectBuffer[1] - shift.y,
      boundingRectBuffer[2],
      boundingRectBuffer[3],
    );
  }
  const box = svgRect(id);
  return box === null ? rect(R, 0, 0, 0, 0) : rect(R, box.x, box.y, box.width, box.height);
};

const getClientRects = (R: Realm, self: Platform): object => {
  const id = idOfSelf(self);
  const values = clientRects(id);
  const rects = viewportRects(id, values).map((box) => rect(R, box.x, box.y, box.width, box.height));
  const svg = values.length === 0 ? svgRect(id) : null;
  if (svg !== null) {
    rects.push(rect(R, svg.x, svg.y, svg.width, svg.height));
  }
  return create(R, IFACE.DOMRectList, RectListImpl, [{ rects }]);
};

const position = (id: number): string => {
  syncStates(id);
  return binding.computedValue(id, 'position') ?? 'static';
};

const EFFECTS = ['transform', 'translate', 'rotate', 'scale', 'perspective', 'filter', 'backdrop-filter'];

const containsAbsolute = (id: number): boolean => {
  const value = (property: string): string => binding.computedValue(id, property) ?? 'none';
  return (
    EFFECTS.some((property) => value(property) !== 'none') ||
    value('transform-style') === 'preserve-3d' ||
    /\b(paint|layout|strict|content)\b/.test(value('contain')) ||
    /\b(transform|translate|rotate|scale|perspective|filter)\b/.test(value('will-change'))
  );
};

const TABLE_ROWS = new Set(['table-row', 'table-row-group', 'table-header-group', 'table-footer-group']);

const offsetParent = (id: number): number => {
  const document = ownerDocumentOf(id);
  const boxless =
    metrics(id) === null &&
    !(TABLE_ROWS.has(binding.computedValue(id, 'display') ?? '') && binding.isBeingRendered(id));
  if (boxless || id === documentElementOf(document) || isHTML(id, 'body')) {
    return 0;
  }
  const own = position(id);
  const viewportFixed = (element: number): boolean =>
    position(element) === 'fixed' && binding.containingBlock(element) === 0;
  if (viewportFixed(id)) {
    return 0;
  }
  if (inTopLayer(id)) {
    return bodyOf(document);
  }
  const hidden = (ancestor: number): boolean => {
    const root = rootOf(ancestor);
    if (!isShadowRootId(root)) {
      return false;
    }
    for (let node = id; node !== 0; node = isShadowRootId(node) ? hooks.shadowHost(node) : parentOf(node)) {
      if (node === root) {
        return false;
      }
    }
    return true;
  };
  const flatTreeParent = (node: number): number => hooks.assignedSlot(node) || parentOrHost(node);
  for (
    let ancestor = flatTreeParent(id);
    ancestor !== 0 && kindOf(ancestor) === NodeType.ELEMENT;
    ancestor = flatTreeParent(ancestor)
  ) {
    if (hidden(ancestor)) {
      if (viewportFixed(ancestor)) {
        return 0;
      }
      continue;
    }
    if (
      position(ancestor) !== 'static' ||
      containsAbsolute(ancestor) ||
      ancestor === bodyOf(document) ||
      (own === 'static' && (isHTML(ancestor, 'td') || isHTML(ancestor, 'th') || isHTML(ancestor, 'table')))
    ) {
      return ancestor;
    }
  }
  return 0;
};

const offsetEdge = (id: number, axis: 0 | 1): number => {
  const document = ownerDocumentOf(id);
  const found = metrics(id);
  if (found === null || id === bodyOf(document)) {
    return 0;
  }
  const own = axis === 0 ? found.x : found.y;
  const parent = offsetParent(id);
  const parentMetrics =
    parent === 0 || (parent === bodyOf(document) && position(parent) === 'static') ? null : metrics(parent);
  if (parentMetrics === null) {
    return Math.round(own);
  }
  const edge = axis === 0 ? parentMetrics.x + parentMetrics.border[3] : parentMetrics.y + parentMetrics.border[0];
  return Math.round(own - edge);
};

const scrollOffsets = (self: Platform): { top: number; left: number } => {
  const extra = NodeImpl.extra(self as NodeImpl);
  extra.scroll ??= { top: 0, left: 0 };
  return extra.scroll as { top: number; left: number };
};

const clientSize = (id: number, axis: 0 | 1): number => {
  if (isViewportElement(id)) {
    const view = viewport(ownerDocumentOf(id));
    return axis === 0 ? view.innerWidth : view.innerHeight;
  }
  const found = metrics(id);
  if (found === null || found.inline) {
    return 0;
  }
  const size =
    axis === 0 ? found.width - found.border[1] - found.border[3] : found.height - found.border[0] - found.border[2];
  return Math.round(Math.max(0, size));
};

const scrollSize = (id: number, axis: 0 | 1): number => {
  const found = metrics(id);
  if (found === null || found.inline) {
    return 0;
  }
  let size = axis === 0 ? found.scrollWidth : found.scrollHeight;
  const value = textEntryValue(id);
  if (value !== null && value !== '') {
    const scroll = storedScroll(id) ?? { left: 0, top: 0 };
    const rects = binding.controlTextRects(id, value, 0, value.length, isHTML(id, 'textarea'));
    for (let index = 0; index + 3 < rects.length; index += 4) {
      size = Math.max(
        size,
        axis === 0
          ? rects[index] + rects[index + 2] + scroll.left - found.x - found.border[3] + found.padding[1]
          : rects[index + 1] + rects[index + 3] + scroll.top - found.y - found.border[0] + found.padding[2],
      );
    }
  }
  size = Math.round(size);
  return isViewportElement(id) ? Math.max(size, clientSize(id, axis)) : size;
};

const ScrollStep = {
  SMOOTH_FRAMES: 10,
  PAGE: 0.875,
  LINE: 40,
} as const;

const smoothScrolls = new WeakMap<object, SmoothScroll>();
const realmScrolls = new WeakMap<Realm, Set<object>>();

export const abortSmoothScrolls = (R: Realm): void => {
  for (const key of realmScrolls.get(R) ?? []) {
    const pending = smoothScrolls.get(key);
    smoothScrolls.delete(key);
    for (const callback of pending?.done ?? []) {
      callback(true);
    }
  }
  realmScrolls.delete(R);
};
let gestureScrolls: Set<number> | null = null;

export const userScrollGesture = (active: boolean): void => {
  const scrolled = gestureScrolls;
  gestureScrolls = active ? (scrolled ?? new Set()) : null;
  if (!active && scrolled !== null) {
    for (const element of scrolled) {
      const target = wrap(element) as { scrollLeft: number; scrollTop: number; scrollTo(options: object): void };
      target.scrollTo({ left: target.scrollLeft, top: target.scrollTop, behavior: 'instant' });
    }
  }
};
const scrolledDirections = new WeakMap<object, number>();
const ScrollEdge = {
  TOP: 1,
  RIGHT: 2,
  BOTTOM: 4,
  LEFT: 8,
} as const;

const scrolledDirection = (previous: number, from: ScrollPosition, to: ScrollPosition): number => {
  let directions = previous;
  if (to.left !== from.left) {
    directions =
      (directions & ~(ScrollEdge.LEFT | ScrollEdge.RIGHT)) | (to.left > from.left ? ScrollEdge.RIGHT : ScrollEdge.LEFT);
  }
  if (to.top !== from.top) {
    directions =
      (directions & ~(ScrollEdge.TOP | ScrollEdge.BOTTOM)) | (to.top > from.top ? ScrollEdge.BOTTOM : ScrollEdge.TOP);
  }
  return directions;
};

export const performScroll = (
  R: Realm,
  key: object,
  target: object,
  element: number,
  behavior: unknown,
  to: ScrollPosition,
  position: ScrollPosition,
  relative = false,
): Promise<unknown> => {
  let finish: (interrupted: boolean) => void = () => {};
  const promise = new R.intrinsics.Promise<unknown>((resolve) => {
    finish = (interrupted: boolean): void => {
      const result = new R.intrinsics.Object() as { interrupted: boolean };
      result.interrupted = interrupted;
      resolve(result);
    };
  });
  const smooth =
    behavior === 'smooth' ||
    (behavior !== 'instant' && element !== 0 && binding.computedValue(element, 'scroll-behavior') === 'smooth');
  const pending = smoothScrolls.get(key);
  let moved = pending !== undefined;
  if (pending !== undefined) {
    if (smooth && pending.to.left === to.left && pending.to.top === to.top) {
      pending.done.push(finish);
      return promise;
    }
    cancelFrame(R, pending.frame);
    smoothScrolls.delete(key);
    for (const done of pending.done) {
      done(true);
    }
  }
  if (element !== 0 && gestureScrolls !== null) {
    gestureScrolls.add(element);
  } else if (element !== 0) {
    const [left, top] = binding.layoutSnapDestination(element, to.left, to.top);
    to = { left, top };
  }
  const from = { left: position.left, top: position.top };
  const directions = relative
    ? scrolledDirection(scrolledDirections.get(key) ?? 0, from, to)
    : (scrolledDirections.get(key) ?? 0);
  scrolledDirections.set(key, directions);
  const sync = (): void => {
    if (element !== 0) {
      binding.setScrollPosition(element, position.left, position.top, directions);
      if (position.left !== 0 || position.top !== 0) {
        scrolledElements.add(element);
      }
    }
  };
  sync();
  const move = (left: number, top: number): void => {
    if (position.left !== left || position.top !== top) {
      position.left = left;
      position.top = top;
      moved = true;
      sync();
      noteScroll(R, target, false);
    }
  };
  if (!smooth || (from.left === to.left && from.top === to.top)) {
    move(to.left, to.top);
    if (moved) {
      noteScroll(R, target, true);
    }
    finish(false);
    return promise;
  }
  forgetScrollEnd(R, target);
  let frame = 0;
  const done = [finish];
  let running = realmScrolls.get(R);
  if (running === undefined) {
    running = new Set();
    realmScrolls.set(R, running);
  }
  running.add(key);
  const step = (): void => {
    if (element !== 0 && !isConnected(element)) {
      smoothScrolls.delete(key);
      running.delete(key);
      for (const callback of done) {
        callback(true);
      }
      return;
    }
    frame++;
    const progress = frame / ScrollStep.SMOOTH_FRAMES;
    if (frame < ScrollStep.SMOOTH_FRAMES) {
      move(from.left + (to.left - from.left) * progress, from.top + (to.top - from.top) * progress);
      smoothScrolls.set(key, { frame: requestFrame(R, step), to, done });
    } else {
      move(to.left, to.top);
      smoothScrolls.delete(key);
      running.delete(key);
      noteScroll(R, target, true);
      for (const callback of done) {
        callback(false);
      }
    }
  };
  smoothScrolls.set(key, { frame: requestFrame(R, step), to, done });
  return promise;
};

const scrolledElements = new Set<number>();

onNodesFreed((ids) => {
  for (let index = 0; index < ids.length && scrolledElements.size > 0; index++) {
    scrolledElements.delete(ids[index]);
  }
});

export const clampScrollers = (R: Realm, document: number): void => {
  for (const id of scrolledElements) {
    if (!isConnected(id)) {
      scrolledElements.delete(id);
      continue;
    }
    const self = peekWrapper(id);
    const scroll = storedScroll(id);
    if (ownerDocumentOf(id) !== document || self === undefined || scroll === undefined || !hasScrollingBox(id)) {
      continue;
    }
    const left = clampScroll(id, 'left', scroll.left);
    const top = clampScroll(id, 'top', scroll.top);
    if (left !== scroll.left || top !== scroll.top) {
      scrollElementTo(R, Platform.unwrap(self)!, left, top, 'instant');
    }
  }
};

const clampScroll = (id: number, axis: 'top' | 'left', value: number): number => {
  const index = axis === 'top' ? 1 : 0;
  const limit = Math.max(0, scrollSize(id, index) - clientSize(id, index));
  const [min, max] = metrics(id)?.scrollFromEnd[index] ? [-limit, 0] : [0, limit];
  return Math.max(min, Math.min(Number.isFinite(value) ? value : 0, max));
};

export const boxOverflow = (id: number): string[] => {
  const document = ownerDocumentOf(id);
  const root = documentElementOf(document);
  const propagated = id === root || (id === bodyOf(document) && overflows(root).every((value) => value === 'visible'));
  return propagated ? ['visible', 'visible'] : overflows(id);
};

const hasScrollingBox = (id: number): boolean => boxOverflow(id).some((value) => SCROLLING.has(value));

export const isUserScrollable = (id: number): boolean => {
  if (isViewportElement(id) || !hasScrollingBox(id)) {
    return false;
  }
  return overflows(id).some(
    (value, axis) =>
      (value === 'auto' || value === 'scroll') && scrollSize(id, axis as 0 | 1) > clientSize(id, axis as 0 | 1),
  );
};

export const scrollPort = (id: number): ScrollPort | null => {
  const document = ownerDocumentOf(id);
  const isViewport = isViewportElement(id);
  if (!isViewport && !hasScrollingBox(id)) {
    return null;
  }
  const found = metrics(id);
  if (found === null || found.inline) {
    return null;
  }
  const client: [number, number] = [clientSize(id, 0), clientSize(id, 1)];
  const max: [number, number] = [
    Math.max(0, scrollSize(id, 0) - client[0]),
    Math.max(0, scrollSize(id, 1) - client[1]),
  ];
  let offset: [number, number];
  let origin: [number, number, number, number];
  if (isViewport) {
    const view = viewport(document);
    offset = [Math.abs(view.scrollX), Math.abs(view.scrollY)];
    origin = [0, 0, client[0], client[1]];
  } else {
    const stored = storedScroll(id) ?? { left: 0, top: 0 };
    offset = [Math.abs(stored.left), Math.abs(stored.top)];
    const left = found.x + found.border[3];
    const top = found.y + found.border[0];
    origin = [left, top, found.x + found.width - found.border[1], found.y + found.height - found.border[2]];
  }
  return { offset, max, client, origin, fromEnd: found.scrollFromEnd };
};

export const isScrollContainer = (id: number): boolean => isViewportElement(id) || hasScrollingBox(id);

export const scrollingElementOf = scrollingElement;

const scrollElementTo = (
  R: Realm,
  self: Platform,
  left: number | undefined,
  top: number | undefined,
  behavior?: unknown,
  relative = false,
): Promise<unknown> | undefined => {
  const id = idOfSelf(self);
  if (isViewportElement(id)) {
    const view = hooks.defaultView(ownerDocumentOf(id)) as {
      scroll(options: { left?: number; top?: number; behavior?: unknown }): Promise<unknown>;
      scrollBy(options: { left?: number; top?: number; behavior?: unknown }): Promise<unknown>;
    } | null;
    if (relative) {
      return view?.scrollBy({
        left: left === undefined ? undefined : left - scrollValue(self, 'left'),
        top: top === undefined ? undefined : top - scrollValue(self, 'top'),
        behavior,
      });
    }
    return view?.scroll({ left, top, behavior });
  }
  if (!hasScrollingBox(id)) {
    return undefined;
  }
  const current = scrollOffsets(self);
  const to = {
    left: left === undefined ? current.left : clampScroll(id, 'left', left),
    top: top === undefined ? current.top : clampScroll(id, 'top', top),
  };
  return performScroll(R, self, wrap(id)!, id, behavior, to, current, relative);
};

export const scrollByPage = (R: Realm, id: number, x: number, y: number): void => {
  const self = Platform.unwrap(wrap(id)!)!;
  const step = (axis: 0 | 1): number =>
    isViewportElement(id) ||
    !['visible', 'clip'].includes(binding.computedValue(id, axis === 0 ? 'overflow-x' : 'overflow-y') ?? 'visible')
      ? Math.max(1, clientSize(id, axis) * ScrollStep.PAGE)
      : 0;
  scrollElementTo(
    R,
    self,
    scrollValue(self, 'left') + x * step(0),
    scrollValue(self, 'top') + y * step(1),
    undefined,
    true,
  );
};

const KEY_SCROLLS: Record<string, [number, number, 'line' | 'page' | 'end']> = {
  ArrowDown: [0, 1, 'line'],
  ArrowUp: [0, -1, 'line'],
  ArrowRight: [1, 0, 'line'],
  ArrowLeft: [-1, 0, 'line'],
  PageDown: [0, 1, 'page'],
  PageUp: [0, -1, 'page'],
  ' ': [0, 1, 'page'],
  End: [0, 1, 'end'],
  Home: [0, -1, 'end'],
};

const editable = (id: number): boolean => {
  for (let node = id; node !== 0 && kindOf(node) === NodeType.ELEMENT; node = parentOrHost(node)) {
    if (isEditingHost(node)) {
      return true;
    }
  }
  return false;
};

const KEY_SCROLL_IGNORED = new Set(['input', 'textarea', 'select', 'button', 'summary', 'audio', 'video']);

export const keyboardScroll = (R: Realm, node: number, key: string, shift: boolean): void => {
  const scroll = KEY_SCROLLS[key];
  const start = kindOf(node) === NodeType.ELEMENT ? node : parentOrHost(node);
  if (
    scroll === undefined ||
    start === 0 ||
    (namespaceOf(start) === NamespaceCode.HTML && KEY_SCROLL_IGNORED.has(elementLocalName(start))) ||
    editable(start)
  ) {
    return;
  }
  const [x, y, unit] = scroll;
  const direction = key === ' ' && shift ? -1 : 1;
  const document = ownerDocumentOf(start);
  let scroller = scrollingElement(document) || documentElementOf(document);
  for (
    let element = start;
    element !== 0 && kindOf(element) === NodeType.ELEMENT;
    element = binding.containingBlock(element)
  ) {
    if (
      !isViewportElement(element) &&
      hasScrollingBox(element) &&
      scrollSize(element, y === 0 ? 0 : 1) > clientSize(element, y === 0 ? 0 : 1)
    ) {
      scroller = element;
      break;
    }
  }
  if (scroller === 0) {
    return;
  }
  const self = Platform.unwrap(wrap(scroller)!)!;
  const step = (axis: 0 | 1): number =>
    unit === 'line'
      ? ScrollStep.LINE
      : unit === 'page'
        ? Math.max(1, clientSize(scroller, axis) * ScrollStep.PAGE)
        : scrollSize(scroller, axis);
  scrollElementTo(
    R,
    self,
    scrollValue(self, 'left') + x * direction * step(0),
    scrollValue(self, 'top') + y * direction * step(1),
    undefined,
    unit !== 'end',
  );
};

const setScroll = (R: Realm, self: Platform, axis: 'top' | 'left', value: number): void => {
  if (axis === 'top') {
    scrollElementTo(R, self, undefined, value);
  } else {
    scrollElementTo(R, self, value, undefined);
  }
};

const finite = (value: unknown): number => {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
};

export const scrollArguments = (args: unknown[]): { left?: number; top?: number; behavior?: unknown } => {
  if (args.length >= 2) {
    return { left: finite(args[0]), top: finite(args[1]) };
  }
  if (typeof args[0] !== 'object' || args[0] === null) {
    return {};
  }
  const options = args[0] as { left?: unknown; top?: unknown; behavior?: unknown };
  return {
    left: options.left === undefined ? undefined : finite(options.left),
    top: options.top === undefined ? undefined : finite(options.top),
    behavior: options.behavior,
  };
};

const scrollElement = (R: Realm, self: Platform, args: unknown[], relative: boolean): Promise<unknown> | undefined => {
  const { left, top, behavior } = scrollArguments(args);
  const current = isViewportElement(idOfSelf(self))
    ? { left: scrollValue(self, 'left'), top: scrollValue(self, 'top') }
    : scrollOffsets(self);
  return scrollElementTo(
    R,
    self,
    left === undefined ? undefined : (relative ? current.left : 0) + left,
    top === undefined ? undefined : (relative ? current.top : 0) + top,
    behavior,
    relative,
  );
};

const scrollValue = (self: Platform, axis: 'top' | 'left'): number => {
  const id = idOfSelf(self);
  if (id === documentElementOf(ownerDocumentOf(id)) && quirks(ownerDocumentOf(id))) {
    return 0;
  }
  if (isViewportElement(id)) {
    const view = viewport(ownerDocumentOf(id));
    return axis === 'top' ? view.scrollY : view.scrollX;
  }
  return scrollOffsets(self)[axis];
};

const Element = {
  getBoundingClientRect,
  getClientRects,
  checkVisibility(
    _: Realm,
    self: Platform,
    options: {
      checkOpacity?: boolean;
      checkVisibilityCSS?: boolean;
      contentVisibilityAuto?: boolean;
      opacityProperty?: boolean;
      visibilityProperty?: boolean;
    } = {},
  ): boolean {
    const id = idOfSelf(self);
    if (metrics(id) === null && svgLayout(id) === null) {
      return false;
    }
    const opacity = options.checkOpacity || options.opacityProperty;
    if (opacity && binding.computedValue(id, 'opacity') === '0') {
      return false;
    }
    for (
      let ancestor = parentOrHost(id);
      ancestor !== 0 && kindOf(ancestor) === NodeType.ELEMENT;
      ancestor = parentOrHost(ancestor)
    ) {
      const contentVisibility = binding.computedValue(ancestor, 'content-visibility');
      if (
        contentVisibility === 'hidden' ||
        (contentVisibility === 'auto' && options.contentVisibilityAuto && !nearViewport(ancestor)) ||
        (opacity && binding.computedValue(ancestor, 'opacity') === '0')
      ) {
        return false;
      }
    }
    return !(
      (options.checkVisibilityCSS || options.visibilityProperty) &&
      binding.computedValue(id, 'visibility') !== 'visible'
    );
  },
  scrollIntoView: (R: Realm, self: Platform, arg: unknown) => scrolled(R, scrollIntoView(R, idOfSelf(self), arg)),
  scroll: (R: Realm, self: Platform, ...args: unknown[]) => scrolled(R, scrollElement(R, self, args, false)),
  scrollTo: (R: Realm, self: Platform, ...args: unknown[]) => scrolled(R, scrollElement(R, self, args, false)),
  scrollBy: (R: Realm, self: Platform, ...args: unknown[]) => scrolled(R, scrollElement(R, self, args, true)),
  get_scrollTop: (_: Realm, self: Platform) => scrollValue(self, 'top'),
  set_scrollTop: (R: Realm, self: Platform, value: number) => setScroll(R, self, 'top', value),
  get_scrollLeft: (_: Realm, self: Platform) => scrollValue(self, 'left'),
  set_scrollLeft: (R: Realm, self: Platform, value: number) => setScroll(R, self, 'left', value),
  get_scrollWidth: (_: Realm, self: Platform) => scrollSize(idOfSelf(self), 0),
  get_scrollHeight: (_: Realm, self: Platform) => scrollSize(idOfSelf(self), 1),
  get_clientTop: (_: Realm, self: Platform) => {
    const found = metrics(idOfSelf(self));
    return found === null || found.inline ? 0 : Math.round(found.border[0]);
  },
  get_clientLeft: (_: Realm, self: Platform) => {
    const found = metrics(idOfSelf(self));
    return found === null || found.inline ? 0 : Math.round(found.border[3]);
  },
  get_clientWidth: (_: Realm, self: Platform) => clientSize(idOfSelf(self), 0),
  get_clientHeight: (_: Realm, self: Platform) => clientSize(idOfSelf(self), 1),
  get_currentCSSZoom: () => 1,
};

const SCROLLING = new Set(['auto', 'scroll', 'hidden']);

const align = (position: string, start: number, size: number, current: number, client: number): number => {
  switch (position) {
    case 'end':
      return start + size - client;
    case 'center':
      return start + (size - client) / 2;
    case 'center-if-needed': {
      const before = start < current;
      const after = start + size > current + client;
      if ((before && after) || (!before && !after)) {
        return current;
      }
      return start + (size - client) / 2;
    }
    case 'nearest': {
      const before = start < current;
      const after = start + size > current + client;
      if (before && after) {
        return current;
      }
      if ((before && size <= client) || (after && size > client)) {
        return start;
      }
      return before || after ? start + size - client : current;
    }
    default:
      return start;
  }
};

const reverse = (position: string, reversed: boolean): string =>
  reversed && position === 'start' ? 'end' : reversed && position === 'end' ? 'start' : position;

const physicalAlignment = (id: number, block: string, inline: string): { x: string; y: string } => {
  const mode = binding.computedValue(id, 'writing-mode') ?? 'horizontal-tb';
  const rtl = binding.computedValue(id, 'direction') === 'rtl';
  if (mode === 'horizontal-tb') {
    return { x: reverse(inline, rtl), y: block };
  }
  return {
    x: reverse(block, mode === 'vertical-rl' || mode === 'sideways-rl'),
    y: reverse(inline, (mode === 'sideways-lr') !== rtl),
  };
};

const SIDES = ['top', 'right', 'bottom', 'left'] as const;

const scrollEdges = (id: number, property: string, basis: [number, number]): number[] => {
  return SIDES.map((side, index) => {
    const value = binding.computedValue(id, `${property}-${side}`) ?? '';
    const length = Number.parseFloat(value);
    if (!Number.isFinite(length)) {
      return 0;
    }
    return value.endsWith('%') ? (length * basis[index % 2 === 0 ? 1 : 0]) / 100 : length;
  });
};

const indicatedElement = (document: number, fragment: string): number => {
  const byId = fragment === '' ? 0 : binding.elementById(document, fragment);
  if (byId !== 0) {
    return byId;
  }
  for (let id = following(document, document); id !== 0; id = following(id, document)) {
    if (isHTML(id, 'a') && getAttributeValue(id, 'name') === fragment) {
      return id;
    }
  }
  return 0;
};

export const scrollToFragment = (R: Realm, document: number, fragment: string): void => {
  let target = indicatedElement(document, fragment);
  if (target === 0) {
    const decoded = percentDecodeText(fragment);
    target = decoded === fragment ? 0 : indicatedElement(document, decoded);
    if (target === 0 && (fragment === '' || decoded.toLowerCase() === 'top')) {
      (hooks.defaultView(document) as { scrollTo(x: number, y: number): void } | null)?.scrollTo(0, 0);
      return;
    }
  }
  if (target !== 0) {
    scrollIntoView(R, target, { block: 'start', inline: 'nearest' });
  }
};

export const scrollIntoView = (R: Realm, id: number, arg: unknown): Promise<unknown> | undefined => {
  const options =
    typeof arg === 'object' && arg !== null
      ? (arg as { block?: string; inline?: string; behavior?: unknown; container?: string })
      : {};
  const block = arg === false ? 'end' : (options.block ?? 'start');
  const inline = options.inline ?? 'nearest';
  const svg = metrics(id) === null ? svgRect(id) : null;
  const shift = svg === null ? null : scrollShift(id);
  const found =
    svg === null || shift === null
      ? metrics(id)
      : { x: svg.x + shift.x, y: svg.y + shift.y, width: svg.width, height: svg.height };
  if (found === null) {
    return undefined;
  }
  const scrolls: (Promise<unknown> | undefined)[] = [];
  const margin = scrollEdges(id, 'scroll-margin', [0, 0]);
  const target = {
    x: found.x - margin[3],
    y: found.y - margin[0],
    width: found.width + margin[1] + margin[3],
    height: found.height + margin[0] + margin[2],
  };
  scrollRectIntoView(R, id, target, block, inline, options, scrolls);
  return R.intrinsics.Promise.all(scrolls.filter((scroll): scroll is Promise<unknown> => scroll !== undefined)).then(
    (results) => {
      const result = new R.intrinsics.Object() as { interrupted: boolean };
      result.interrupted = results.some(
        (value) => (value as { interrupted?: boolean } | undefined)?.interrupted === true,
      );
      return result;
    },
  );
};

const scrollRectIntoView = (
  R: Realm,
  id: number,
  target: { x: number; y: number; width: number; height: number },
  block: string,
  inline: string,
  options: { behavior?: unknown; container?: string },
  scrolls: (Promise<unknown> | undefined)[],
): void => {
  let fixed = position(id) === 'fixed';
  const offset = { x: 0, y: 0 };
  for (
    let ancestor = binding.containingBlock(id);
    ancestor !== 0 && kindOf(ancestor) === NodeType.ELEMENT;
    ancestor = binding.containingBlock(ancestor)
  ) {
    if (isViewportElement(ancestor)) {
      break;
    }
    fixed ||= position(ancestor) === 'fixed';
    const [overflowX, overflowY] = boxOverflow(ancestor);
    const vertical = SCROLLING.has(overflowY);
    const horizontal = SCROLLING.has(overflowX);
    const box = metrics(ancestor);
    if ((!vertical && !horizontal) || box === null) {
      continue;
    }
    const wrapper = Platform.unwrap(wrap(ancestor)!)!;
    const current = scrollOffsets(wrapper);
    const edge = physicalAlignment(ancestor, block, inline);
    const width = clientSize(ancestor, 0);
    const height = clientSize(ancestor, 1);
    const padding = scrollEdges(ancestor, 'scroll-padding', [width, height]);
    const left = horizontal
      ? align(
          edge.x,
          target.x - offset.x - box.x - box.border[3] - padding[3],
          target.width,
          current.left,
          width - padding[1] - padding[3],
        )
      : undefined;
    const top = vertical
      ? align(
          edge.y,
          target.y - offset.y - box.y - box.border[0] - padding[0],
          target.height,
          current.top,
          height - padding[0] - padding[2],
        )
      : undefined;
    scrolls.push(scrollElementTo(R, wrapper, left, top, options.behavior));
    offset.x += left === undefined ? current.left : clampScroll(ancestor, 'left', left);
    offset.y += top === undefined ? current.top : clampScroll(ancestor, 'top', top);
    if (options.container === 'nearest') {
      return;
    }
  }
  const document = ownerDocumentOf(id);
  const view = hooks.defaultView(document) as
    | (Viewport & { scroll(options: { left: number; top: number; behavior?: unknown }): Promise<unknown> })
    | null;
  if (view === null) {
    return;
  }
  const scrolled = { x: 0, y: 0 };
  if (!fixed) {
    const left = Math.max(0, align(inline, target.x - offset.x, target.width, view.scrollX, view.innerWidth));
    const top = Math.max(0, align(block, target.y - offset.y, target.height, view.scrollY, view.innerHeight));
    scrolls.push(view.scroll({ left, top, behavior: options.behavior }));
    const root = documentElementOf(document);
    const extent = root === 0 ? null : metrics(root);
    scrolled.x = Math.min(left, Math.max(0, (extent?.scrollWidth ?? 0) - view.innerWidth));
    scrolled.y = Math.min(top, Math.max(0, (extent?.scrollHeight ?? 0) - view.innerHeight));
  }
  const frame = options.container === 'nearest' ? undefined : frameOf(document);
  const box = frame === undefined ? null : metrics(frame.element);
  const origin = frame === undefined ? null : paddingOrigin(frame.element);
  if (
    frame === undefined ||
    box === null ||
    origin === null ||
    !sameOriginDomain(ownerDocumentOf(frame.element), document)
  ) {
    return;
  }
  const shift = scrollShift(frame.element);
  const outer = {
    x: origin[0] + box.padding[3] + shift.x + target.x - offset.x - scrolled.x,
    y: origin[1] + box.padding[0] + shift.y + target.y - offset.y - scrolled.y,
    width: target.width,
    height: target.height,
  };
  scrollRectIntoView(R, frame.element, outer, block, inline, options, scrolls);
};

const closedShadowHidden = (a: number, b: number): boolean => {
  const root = rootOf(a);
  if (!isShadowRootId(root)) {
    return false;
  }
  for (let node = b; node !== 0; node = isShadowRootId(node) ? hooks.shadowHost(node) : parentOf(node)) {
    if (node === root) {
      return false;
    }
  }
  return hooks.shadowMode(root) === 'closed' || closedShadowHidden(hooks.shadowHost(root), b);
};

const scrollParent = (id: number): number => {
  const document = ownerDocumentOf(id);
  if (metrics(id) === null || id === documentElementOf(document) || id === scrollingElement(document)) {
    return 0;
  }
  for (let node = id; ;) {
    const container = binding.containingBlock(node);
    if (container === 0 || container === documentElementOf(document)) {
      if (container === 0 && position(node) === 'fixed') {
        return 0;
      }
      const root = scrollingElement(document);
      return root !== 0 && !closedShadowHidden(root, id) ? root : 0;
    }
    if (!closedShadowHidden(container, id) && hasScrollingBox(container)) {
      return container;
    }
    node = container;
  }
};

const HTMLElement = {
  get_scrollParent: (_: Realm, self: Platform) => wrap(scrollParent(idOfSelf(self))),
  get_offsetParent: (_: Realm, self: Platform) => wrap(offsetParent(idOfSelf(self))),
  get_offsetTop: (_: Realm, self: Platform) => offsetEdge(idOfSelf(self), 1),
  get_offsetLeft: (_: Realm, self: Platform) => offsetEdge(idOfSelf(self), 0),
  get_offsetWidth: (_: Realm, self: Platform) => (readMetrics(idOfSelf(self)) ? Math.round(metricsBuffer[2]) : 0),
  get_offsetHeight: (_: Realm, self: Platform) => (readMetrics(idOfSelf(self)) ? Math.round(metricsBuffer[3]) : 0),
};

const docId = (self: Platform): number => NodeImpl.id(self as NodeImpl);

const elementsAt = (self: Platform, x: number, y: number, all: boolean): object[] => {
  const context = docId(self);
  const document = isShadowRootId(context) ? ownerDocumentOf(context) : context;
  const view = viewport(document);
  if (
    hooks.defaultView(document) === null ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    x < 0 ||
    y < 0 ||
    x > view.innerWidth ||
    y > view.innerHeight
  ) {
    return [];
  }
  syncStates(document);
  const target = wrap(context);
  const result: object[] = [];
  const pageX = x + view.scrollX;
  const pageY = y + view.scrollY;
  const blocker = blockingDialog(document);
  const hits = binding
    .elementsFromPoint(document, pageX, pageY)
    .filter((id) => !isInert(id))
    .map((id) => ({ id, layer: topLayerPosition(id) }))
    .sort((a, b) => b.layer - a.layer)
    .map((hit) => hit.id);
  if (blocker !== 0 && !hits.includes(blocker) && binding.computedValue(blocker, 'display', '::backdrop') !== 'none') {
    hits.push(blocker);
  }
  for (const id of hits) {
    const shift = scrollShift(id);
    const area = imageMapAreaAt(id, x + shift.x, y + shift.y);
    for (const hit of area === 0 ? [...svgHits(id, x + shift.x, y + shift.y), id] : [area, id]) {
      const element = retarget(wrap(hit), target)!;
      if (result[result.length - 1] !== element) {
        result.push(element);
        if (!all) {
          return result;
        }
      }
    }
  }
  return result;
};

const DocumentOrShadowRoot = {
  elementFromPoint: (_: Realm, self: Platform, x: number, y: number) => elementsAt(self, x, y, false)[0] ?? null,
  elementsFromPoint: (_: Realm, self: Platform, x: number, y: number) => elementsAt(self, x, y, true),
};

const caretAt = (document: number, x: number, y: number): { node: number; offset: number } | null => {
  const view = viewport(document);
  if (hooks.defaultView(document) === null || x < 0 || y < 0 || x > view.innerWidth || y > view.innerHeight) {
    return null;
  }
  syncStates(document);
  const [node, offset] = binding.caretPositionFromPoint(document, x + view.scrollX, y + view.scrollY);
  if (node !== undefined) {
    return { node, offset };
  }
  const [hit] = binding.elementsFromPoint(document, x + view.scrollX, y + view.scrollY);
  if (hit === undefined) {
    return null;
  }
  const [element = hit] = svgHits(hit, x + view.scrollX, y + view.scrollY);
  const value =
    kindOf(element) === NodeType.ELEMENT && namespaceOf(element) === NamespaceCode.HTML
      ? textEntryValue(element)
      : null;
  if (value !== null) {
    const shift = scrollShift(element);
    return {
      node: element,
      offset: binding.controlIndexAt(element, value, x + shift.x, y + shift.y, isHTML(element, 'textarea')),
    };
  }
  const parent = parentOf(element);
  return (isHTML(element, 'audio') || isHTML(element, 'video')) && parent !== 0
    ? { node: parent, offset: indexOf(element) }
    : { node: element, offset: 0 };
};

const caretPositionFromPoint = (
  R: Realm,
  self: Platform,
  x: number,
  y: number,
  options: { shadowRoots?: object[] } | undefined,
): object | null => {
  const caret = caretAt(docId(self), x, y);
  if (caret === null) {
    return null;
  }
  let { node, offset } = caret;
  const exposed = new Set((options?.shadowRoots ?? []).map(nodeId));
  for (let root = rootOf(node); isShadowRootId(root) && !exposed.has(root); root = rootOf(node)) {
    const host = hooks.shadowHost(root);
    node = parentOf(host);
    offset = indexOf(host);
    if (node === 0) {
      return null;
    }
  }
  return create(R, IFACE.CaretPosition, CaretImpl, [{ node, offset }]);
};

const caretRangeFromPoint = (R: Realm, self: Platform, x = 0, y = 0): object | null => {
  const caret = caretAt(docId(self), x, y);
  return caret === null
    ? null
    : collapsedRange(R, caret.node, kindOf(caret.node) === NodeType.ELEMENT ? 0 : caret.offset);
};

const Document = {
  ...DocumentOrShadowRoot,
  caretPositionFromPoint,
  caretRangeFromPoint,
  get_scrollingElement(_: Realm, self: Platform): object | null {
    return wrap(scrollingElement(docId(self)));
  },
};

class QuadImpl extends StateImpl<{ points: object[] }> {}

const pointOf = (R: Realm, init: PointInit = {}): object =>
  createPoint(R, { x: init.x ?? 0, y: init.y ?? 0, z: init.z ?? 0, w: init.w ?? 1 });

const quad = (R: Realm, points: PointInit[], newTarget?: AnyConstructor): object =>
  create(R, IFACE.DOMQuad, QuadImpl, [{ points: points.map((point) => pointOf(R, point)) }], newTarget);

const rectQuad = (x: number, y: number, width: number, height: number): PointInit[] =>
  rectCorners(x, y, width, height).map(([px, py]) => ({ x: px, y: py }));

for (const iface of [IFACE.DOMRectReadOnly, IFACE.DOMRect]) {
  serializableInterfaces.set(iface, {
    serialize: (_: Realm, value: Platform) => ({ ...rectState(value) }),
    deserialize(R: Realm, data: unknown): object {
      const { x, y, width, height } = data as RectState;
      return rect(R, x, y, width, height, iface);
    },
  });
}

serializableInterfaces.set(IFACE.DOMQuad, {
  serialize: (_: Realm, value: Platform) =>
    StateImpl.state(value as QuadImpl).points.map((point) => ({ ...pointValues(point) })),
  deserialize: (R: Realm, data: unknown) => quad(R, data as PointInit[]),
});

const DOMQuad = {
  construct: (R: Realm, newTarget: AnyConstructor, p1?: PointInit, p2?: PointInit, p3?: PointInit, p4?: PointInit) =>
    quad(R, [p1 ?? {}, p2 ?? {}, p3 ?? {}, p4 ?? {}], newTarget),
  static_fromRect: (R: Realm, other: Partial<RectState> = {}) =>
    quad(R, rectQuad(other.x ?? 0, other.y ?? 0, other.width ?? 0, other.height ?? 0)),
  static_fromQuad: (R: Realm, other: QuadInit = {}) =>
    quad(R, [other.p1 ?? {}, other.p2 ?? {}, other.p3 ?? {}, other.p4 ?? {}]),
  get_p1: (_: Realm, self: Platform) => StateImpl.state(self as QuadImpl).points[0],
  get_p2: (_: Realm, self: Platform) => StateImpl.state(self as QuadImpl).points[1],
  get_p3: (_: Realm, self: Platform) => StateImpl.state(self as QuadImpl).points[2],
  get_p4: (_: Realm, self: Platform) => StateImpl.state(self as QuadImpl).points[3],
  getBounds(R: Realm, self: Platform): object {
    const box = pointBounds(
      StateImpl.state(self as QuadImpl).points.map((point): [number, number] => {
        const { x, y } = pointValues(point);
        return [x, y];
      }),
    );
    return rect(R, box.x, box.y, box.width, box.height);
  },
};

const IDENTITY = translation(0, 0, 0);

const localToViewport = (id: number): { matrix: number[]; box: Metrics | null } | null => {
  if (kindOf(id) === NodeType.DOCUMENT) {
    return { matrix: IDENTITY, box: null };
  }
  if (kindOf(id) !== NodeType.ELEMENT) {
    const parent = parentOrHost(id);
    const local = parent === 0 || kindOf(parent) !== NodeType.ELEMENT ? null : localToViewport(parent);
    return local === null ? null : { matrix: local.matrix, box: null };
  }
  const found = metrics(id);
  if (found === null) {
    const layout = svgLayout(id);
    if (layout === null) {
      return null;
    }
    const shift = scrollShift(id);
    return {
      matrix: multiply(
        translation(-shift.x, -shift.y, 0),
        multiply(layout.matrix, translation(layout.box.x, layout.box.y, 0)),
      ),
      box: null,
    };
  }
  const shift = scrollShift(id);
  const transform = binding.layoutTransform(id);
  const placed = translation(found.x, found.y, 0);
  return {
    matrix: multiply(translation(-shift.x, -shift.y, 0), transform.length === 0 ? placed : multiply(transform, placed)),
    box: found,
  };
};

const boxOffset = (box: Metrics | null, type: BoxType = 'border'): [number, number] => {
  if (box === null || type === 'border') {
    return [0, 0];
  }
  if (type === 'margin') {
    return [-box.margin[3], -box.margin[0]];
  }
  if (type === 'padding') {
    return [box.border[3], box.border[0]];
  }
  return [box.border[3] + box.padding[3], box.border[0] + box.padding[0]];
};

const converter = (R: Realm, self: Platform, from: object, options: ConvertOptions = {}) => {
  const source = localToViewport(nodeId(from));
  const target = localToViewport(docId(self));
  if (source === null || target === null) {
    throw domException(R, 'NotFoundError', 'The node has no box.');
  }
  const inverse = invert(target.matrix) ?? IDENTITY;
  const [fromX, fromY] = boxOffset(source.box, options.fromBox);
  const [toX, toY] = boxOffset(target.box, options.toBox);
  return (point: PointInit): PointInit => {
    const [x, y] = apply(inverse, ...apply(source.matrix, (point.x ?? 0) + fromX, (point.y ?? 0) + fromY));
    return { x: x - toX, y: y - toY };
  };
};

const convertQuad = (R: Realm, self: Platform, points: PointInit[], from: object, options?: ConvertOptions): object => {
  const convert = converter(R, self, from, options);
  return quad(R, points.map(convert));
};

const getBoxQuads = (R: Realm, self: Platform, options: { box?: BoxType; relativeTo?: object } = {}): object[] => {
  const id = docId(self);
  const document = kindOf(id) === NodeType.DOCUMENT ? id : ownerDocumentOf(id);
  const relativeTo = options.relativeTo ?? wrap(document)!;
  const target = Platform.unwrap(relativeTo)!;
  if (kindOf(id) === NodeType.DOCUMENT) {
    const view = viewport(document);
    return [convertQuad(R, target, rectQuad(0, 0, view.innerWidth, view.innerHeight), wrap(document)!)];
  }
  if (kindOf(id) !== NodeType.ELEMENT) {
    return viewportRects(id, clientRects(id)).map((box) =>
      convertQuad(R, target, rectQuad(box.x, box.y, box.width, box.height), wrap(document)!),
    );
  }
  const found = metrics(id);
  const node = wrap(id)!;
  if (found === null) {
    const layout = svgLayout(id);
    return layout === null ? [] : [convertQuad(R, target, rectQuad(0, 0, layout.box.width, layout.box.height), node)];
  }
  if (found.inline) {
    const values = clientRects(id);
    const result: object[] = [];
    for (let index = 0; index + 3 < values.length; index += 4) {
      const points = rectQuad(
        values[index] - found.x,
        values[index + 1] - found.y,
        values[index + 2],
        values[index + 3],
      );
      result.push(convertQuad(R, target, points, node));
    }
    return result;
  }
  const [x, y] = boxOffset(found, options.box);
  const [border, padding, margin] = [found.border, found.padding, found.margin];
  const inset =
    options.box === 'margin'
      ? [-margin[0], -margin[1], -margin[2], -margin[3]]
      : options.box === 'padding'
        ? border
        : options.box === 'content'
          ? border.map((value, side) => value + padding[side])
          : [0, 0, 0, 0];
  return [
    convertQuad(R, target, rectQuad(x, y, found.width - inset[1] - inset[3], found.height - inset[0] - inset[2]), node),
  ];
};

const GeometryUtils = {
  getBoxQuads,
  convertQuadFromNode: (R: Realm, self: Platform, init: QuadInit, from: object, options?: ConvertOptions) =>
    convertQuad(R, self, [init.p1 ?? {}, init.p2 ?? {}, init.p3 ?? {}, init.p4 ?? {}], from, options),
  convertRectFromNode: (R: Realm, self: Platform, other: object, from: object, options?: ConvertOptions) => {
    const state = rectState(Platform.unwrap(other)!);
    return convertQuad(R, self, rectQuad(state.x, state.y, state.width, state.height), from, options);
  },
  convertPointFromNode(R: Realm, self: Platform, point: PointInit, from: object, options?: ConvertOptions): object {
    return pointOf(R, converter(R, self, from, options)(point));
  },
};

const textRects = (id: number, start: number, end: number): RectState[] => {
  syncStates(id);
  return viewportRects(id, binding.layoutTextRects(id, start, end));
};

const controlRects = (element: number, value: string, start: number, end: number): RectState[] => {
  syncStates(element);
  return viewportRects(element, binding.controlTextRects(element, value, start, end, isHTML(element, 'textarea')));
};

const rangeRects = (self: Platform): RectState[] => {
  if (isOpaqueRange(self)) {
    const text = opaqueRangeText(self);
    return text === null ? [] : controlRects(text.element, text.value, text.start, text.end);
  }
  const { start, startOffset, end, endOffset } = StateImpl.state(self as RangeImpl);
  if (!isConnected(start)) {
    return [];
  }
  const isText = (id: number): boolean => kindOf(id) === NodeType.TEXT;
  const contained = (id: number): boolean =>
    id !== 0 &&
    comparePoints(id, 0, start, startOffset) === 1 &&
    comparePoints(id, nodeLength(id), end, endOffset) === -1;
  const rects: RectState[] = [];
  const root = rootOf(start);
  const boundary = (node: number, offset: number): number => {
    let child = firstChildOf(node);
    for (let index = 0; index < offset && child !== 0; index++) {
      child = nextSiblingOf(child);
    }
    return child !== 0 ? child : followingSkippingChildren(node, root);
  };
  const first = isText(start) ? start : boundary(start, startOffset);
  const stop = boundary(end, endOffset);
  for (let node = first; node !== 0 && node !== stop; node = following(node, root)) {
    if (isText(node) && (node === start || node === end || contained(node))) {
      const from = node === start ? startOffset : 0;
      const to = node === end ? endOffset : nodeLength(node);
      const found = textRects(node, from, to);
      rects.push(...found);
      if (found.length === 0) {
        for (const layout of svgTextRects(node, from, to)) {
          rects.push(svgRect(node, layout)!);
        }
      }
    } else if (kindOf(node) === NodeType.ELEMENT && contained(node) && !contained(parentOf(node))) {
      const values = clientRects(node);
      rects.push(...viewportRects(node, values));
      const svg = values.length === 0 ? svgRect(node) : null;
      if (svg !== null) {
        rects.push(svg);
      }
    }
  }
  return rects;
};

const Range = {
  getBoundingClientRect(R: Realm, self: Platform): object {
    const rects = rangeRects(self);
    const filled = rects.filter((box) => box.width !== 0 && box.height !== 0);
    if (filled.length === 0) {
      const [first = { x: 0, y: 0, width: 0, height: 0 }] = rects;
      return rect(R, first.x, first.y, first.width, first.height);
    }
    const left = Math.min(...filled.map((box) => box.x));
    const top = Math.min(...filled.map((box) => box.y));
    const right = Math.max(...filled.map((box) => box.x + box.width));
    const bottom = Math.max(...filled.map((box) => box.y + box.height));
    return rect(R, left, top, right - left, bottom - top);
  },
  getClientRects: (R: Realm, self: Platform) =>
    create(R, IFACE.DOMRectList, RectListImpl, [
      {
        rects: (isOpaqueRange(self) && opaqueRangeText(self)?.start === opaqueRangeText(self)?.end
          ? []
          : rangeRects(self)
        ).map((box) => rect(R, box.x, box.y, box.width, box.height)),
      },
    ]),
};

class CaretImpl extends StateImpl<{ node: number; offset: number }> {}

const caretState = (self: Platform): { node: number; offset: number } => StateImpl.state(self as CaretImpl);

const CaretPosition = {
  get_offsetNode: (_: Realm, self: Platform) => wrap(caretState(self).node),
  get_offset: (_: Realm, self: Platform) => caretState(self).offset,
  getClientRect(R: Realm, self: Platform): object | null {
    const { node, offset } = caretState(self);
    const [box] = kindOf(node) === NodeType.TEXT ? textRects(node, offset, offset) : [];
    return box === undefined ? null : rect(R, box.x, box.y, box.width, box.height);
  },
};

class HighlightImpl extends StateImpl<{ ranges: Set<object>; priority: number; type: string }> {}
class HighlightRegistryImpl extends StateImpl<{ map: Map<string, object>; realm: Realm }> {}

const highlightState = (self: Platform) => StateImpl.state(self as HighlightImpl);
const registryState = (self: Platform) => StateImpl.state(self as HighlightRegistryImpl);

const Highlight = {
  construct(R: Realm, newTarget: AnyConstructor, ...ranges: object[]): object {
    return create(
      R,
      IFACE.Highlight,
      HighlightImpl,
      [{ ranges: new Set(ranges), priority: 0, type: 'highlight' }],
      newTarget,
    );
  },
  backingSet: (_: Realm, self: Platform) => highlightState(self).ranges,
  values: (_: Realm, self: Platform) => [...highlightState(self).ranges],
  add(_: Realm, self: Platform, value: object): Platform {
    highlightState(self).ranges.add(value);
    return self;
  },
  delete: (_: Realm, self: Platform, value: object) => highlightState(self).ranges.delete(value),
  clear: (_: Realm, self: Platform) => highlightState(self).ranges.clear(),
  get_priority: (_: Realm, self: Platform) => highlightState(self).priority,
  set_priority: (_: Realm, self: Platform, value: number) => {
    highlightState(self).priority = value;
  },
  get_type: (_: Realm, self: Platform) => highlightState(self).type,
  set_type: (_: Realm, self: Platform, value: string) => {
    highlightState(self).type = value;
  },
};

const registries = new WeakMap<Realm, object>();

export const highlightRegistry = (R: Realm): object => {
  let registry = registries.get(R);
  if (registry === undefined) {
    registry = create(R, IFACE.HighlightRegistry, HighlightRegistryImpl, [{ map: new Map(), realm: R }]);
    registries.set(R, registry);
  }
  return registry;
};

const pointInRange = (range: object, x: number, y: number): boolean => {
  return rangeRects(Platform.unwrap(range)!).some(
    (box) => x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height,
  );
};

const HighlightRegistry = {
  pairs: (_: Realm, self: Platform) => [...registryState(self).map],
  set(_: Realm, self: Platform, key: string, value: object): Platform {
    const map = registryState(self).map;
    map.delete(key);
    map.set(key, value);
    return self;
  },
  delete: (_: Realm, self: Platform, key: string) => registryState(self).map.delete(key),
  clear: (_: Realm, self: Platform) => registryState(self).map.clear(),
  highlightsFromPoint(
    R: Realm,
    self: Platform,
    x: number,
    y: number,
    options: { shadowRoots?: object[] } | undefined,
  ): object[] {
    const document = registryState(self).realm.document;
    const view = viewport(document);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > view.innerWidth || y > view.innerHeight) {
      return [];
    }
    syncStates(document);
    const exposed = new Set((options?.shadowRoots ?? []).map(nodeId));
    const [hit] = binding.elementsFromPoint(document, x + view.scrollX, y + view.scrollY);
    for (let root = hit === undefined ? 0 : rootOf(hit); isShadowRootId(root); root = rootOf(hooks.shadowHost(root))) {
      if (!exposed.has(root)) {
        return [];
      }
    }
    const results: { highlight: object; ranges: object[]; priority: number }[] = [];
    for (const highlight of registryState(self).map.values()) {
      const state = highlightState(Platform.unwrap(highlight)!);
      const ranges = [...state.ranges].filter((range) => pointInRange(range, x, y));
      if (ranges.length > 0) {
        results.unshift({ highlight, ranges, priority: state.priority });
      }
    }
    return results
      .sort((a, b) => b.priority - a.priority)
      .map(({ highlight, ranges }) => {
        const result = new R.intrinsics.Object() as Record<string, unknown>;
        result.highlight = highlight;
        result.ranges = R.intrinsics.Array.from(ranges);
        return result;
      });
  },
};

const eventOrigin = (target: object | null, axis: 0 | 1): number | null => {
  const node = target === null ? null : Platform.unwrap(target);
  if (node === null || !NodeImpl.isNode(node)) {
    return null;
  }
  let id = NodeImpl.id(node);
  if (kindOf(id) !== NodeType.ELEMENT) {
    id = parentOrHost(id);
  }
  const outer = metrics(id) === null ? outerSvg(id) : 0;
  const found = metrics(outer === 0 ? id : outer);
  if (found === null) {
    return null;
  }
  const shift = scrollShift(outer === 0 ? id : outer);
  return axis === 0 ? found.x + found.border[3] - shift.x : found.y + found.border[0] - shift.y;
};

const pageCoordinate = (self: Platform, axis: 0 | 1): number => {
  const state = eventState(self);
  const client = Number(state.init[axis === 0 ? 'clientX' : 'clientY'] ?? 0);
  const view = viewport(state.realm.document);
  return client + (axis === 0 ? view.scrollX : view.scrollY);
};

const offsetCoordinate = (self: Platform, axis: 0 | 1): number => {
  const state = eventState(self);
  const origin = state.phase === 0 ? null : eventOrigin(state.target, axis);
  return origin === null
    ? pageCoordinate(self, axis)
    : Number(state.init[axis === 0 ? 'clientX' : 'clientY'] ?? 0) - origin;
};

const MouseEvent = {
  get_pageX: (_: Realm, self: Platform) => pageCoordinate(self, 0),
  get_pageY: (_: Realm, self: Platform) => pageCoordinate(self, 1),
  get_offsetX: (_: Realm, self: Platform) => offsetCoordinate(self, 0),
  get_offsetY: (_: Realm, self: Platform) => offsetCoordinate(self, 1),
};

export const geometryImplementations: Record<string, Record<string, unknown>> = {
  MouseEvent,
  DOMRectReadOnly: rectReadOnly(IFACE.DOMRectReadOnly),
  DOMRect,
  DOMRectList,
  DOMQuad,
  Element: { ...Element, ...GeometryUtils },
  Text: GeometryUtils,
  HTMLElement,
  Document: { ...Document, ...GeometryUtils },
  ShadowRoot: DocumentOrShadowRoot,
  Range,
  CaretPosition,
  OpaqueRange: Range,
  Highlight,
  HighlightRegistry,
};
