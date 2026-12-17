import { IFACE } from '../generated/ids';
import { domException } from '../errors';
import { NamespaceCode, NodeType, binding, elementLocalName, isConnected, namespaceOf } from '../native';
import { EventTargetStateImpl, NodeImpl, StateImpl } from '../objects';
import { Platform, create } from '../platform';
import { documentRealm, nodeId, ownerDocumentOf, wrap } from '../wrap';
import { canvasGeneration, canvasHeight, canvasWidth, contextState, normalizeRect, offscreenState } from './canvas';
import { baseURL, originOf } from './document';
import { getAttributeValue } from './element';
import { createEvent, eventState, fire } from './events';
import { metrics } from './geometry';
import { contentSize } from './image';
import { createMatrix, fixup, initValues, multiply } from './matrix';
import { idOfSelf } from './node';
import { flatParent } from './popover';
import { enumeratedAttribute } from './reflect';
import { scheduleRendering } from './rendering';
import { hooks } from './hooks';
import { onDocumentsReleased, onNodesFreed, onRealmReleased, onWindowClosed } from './release';
import { loadSubresource } from './subresource';
import { forEachDescendant, indexOf, isShadowRootId, kindOf, parentOf } from './tree';
import { isStringRecord } from '../schemas';
import type { AnyConstructor } from '../types/common';
import type {
  CanvasPaintState,
  DrawableSnapshot as Snapshot,
  ElementImageState,
  Geometry,
  GeometryUpdate,
  MatrixInit,
  MatrixState,
  PaintEvent,
} from '../types/graphics';
import type { Realm } from '../types/realm';

class ElementImageImpl extends StateImpl<ElementImageState> {}

const paintStates = new Map<number, CanvasPaintState>();
const drawableCanvases = new WeakMap<Realm, Set<number>>();
const drawableRealms = new Set<WeakRef<Realm>>();
const realmDrawableRefs = new WeakMap<Realm, WeakRef<Realm>>();
const transforms = new Map<number, MatrixState>();
const released = new FinalizationRegistry<number>((handle) => binding.snapshotRelease(handle));
const loadingImages = new Map<number, Set<string>>();

const removeDrawableRealm = (R: Realm): void => {
  drawableCanvases.delete(R);
  const ref = realmDrawableRefs.get(R);
  if (ref !== undefined) {
    drawableRealms.delete(ref);
    realmDrawableRefs.delete(R);
  }
};

const liveDrawableRealms = (): Realm[] => {
  const realms: Realm[] = [];
  for (const ref of drawableRealms) {
    const realm = ref.deref();
    if (realm === undefined || (drawableCanvases.get(realm)?.size ?? 0) === 0) {
      drawableRealms.delete(ref);
      continue;
    }
    realms.push(realm);
  }
  return realms;
};

onDocumentsReleased((documents) => {
  for (const document of documents) {
    loadingImages.delete(document);
  }
});

onWindowClosed(removeDrawableRealm);
onRealmReleased(removeDrawableRealm);

const isCanvas = (id: number): boolean =>
  kindOf(id) === NodeType.ELEMENT && namespaceOf(id) === NamespaceCode.HTML && elementLocalName(id) === 'canvas';

const isDrawableCanvas = (id: number): boolean => getAttributeValue(id, 'content')?.toLowerCase() === 'drawable';

const paintStateOf = (_R: Realm, canvas: number): CanvasPaintState => {
  let state = paintStates.get(canvas);
  if (state === undefined) {
    state = { requested: false, snapshots: new Map(), generations: new Map() };
    paintStates.set(canvas, state);
  }
  return state;
};

const nearestCanvas = (element: number): number => {
  for (let node = flatParent(element); node !== 0; node = flatParent(node)) {
    if (isCanvas(node)) {
      return node;
    }
  }
  return 0;
};

const assertDrawable = (R: Realm, canvas: number, element: number): void => {
  if (
    !isDrawableCanvas(canvas) ||
    !isConnected(element) ||
    getAttributeValue(element, 'drawable') === null ||
    nearestCanvas(element) !== canvas
  ) {
    throw domException(R, 'InvalidStateError', 'The element is not a drawable child of this canvas.');
  }
};

const elementImageState = (value: object): ElementImageState | null => {
  const impl = Platform.unwrap(value);
  return impl !== null && Platform.iface(impl) === IFACE.ElementImage
    ? StateImpl.state(impl as ElementImageImpl)
    : null;
};

const nodeOf = (value: object): number => {
  const impl = Platform.unwrap(value);
  return impl !== null && NodeImpl.isNode(impl) ? NodeImpl.id(impl) : 0;
};

const latestSnapshot = (R: Realm, canvas: number, element: number): Snapshot => {
  assertDrawable(R, canvas, element);
  const snapshot = paintStates.get(canvas)?.snapshots.get(element);
  if (snapshot === undefined) {
    throw domException(R, 'InvalidStateError', 'The element has not been painted.');
  }
  return snapshot;
};

const imageSource = (R: Realm, canvas: number, value: object): ElementImageState => {
  const image = elementImageState(value);
  if (image !== null) {
    if (image.handle === 0) {
      throw domException(R, 'InvalidStateError', 'The ElementImage has been closed.');
    }
    if (image.canvas !== canvas) {
      throw domException(R, 'InvalidStateError', 'The ElementImage belongs to a different canvas.');
    }
    return image;
  }
  const element = nodeOf(value);
  if (canvas === 0) {
    throw domException(R, 'InvalidStateError', 'An OffscreenCanvas can only draw an ElementImage.');
  }
  const snapshot = latestSnapshot(R, canvas, element);
  return { canvas, element, handle: snapshot.handle, width: snapshot.width, height: snapshot.height };
};

const gridScale = (R: Realm, canvas: number): [number, number] => {
  if (canvas === 0) {
    return [1, 1];
  }
  const found = metrics(canvas);
  if (found === null) {
    throw domException(R, 'InvalidStateError', 'The canvas is not being rendered.');
  }
  const width = contentSize(found, 'width');
  const height = contentSize(found, 'height');
  return [width > 0 ? canvasWidth(canvas) / width : 1, height > 0 ? canvasHeight(canvas) / height : 1];
};

const defaultSize = (R: Realm, canvas: number, value: object): object => {
  if (canvas !== 0 && !isDrawableCanvas(canvas)) {
    throw domException(R, 'InvalidStateError', 'The canvas does not have drawable content.');
  }
  const image = imageSource(R, canvas, value);
  const [x, y] = gridScale(R, canvas);
  return { width: image.width * x, height: image.height * y };
};

const convertGeometry = (
  R: Realm,
  options: { preserveHitTestOrder?: boolean; canvasClip?: Record<string, number>; canvasTransform?: MatrixInit },
): Geometry => {
  const clip = options.canvasClip;
  return {
    preserve: options.preserveHitTestOrder === true,
    transform: options.canvasTransform === undefined ? undefined : initValues(fixup(R, options.canvasTransform)),
    clip: clip === undefined ? undefined : normalizeRect(clip.x ?? 0, clip.y ?? 0, clip.width ?? 0, clip.height ?? 0),
  };
};

const applyGeometry = (canvas: number, element: number, geometry: Geometry): void => {
  if (geometry.transform !== undefined) {
    transforms.set(element, geometry.transform);
    binding.drawableSetTransform(element, new Float64Array(geometry.transform.m));
  } else if (!transforms.has(element)) {
    binding.drawableSetTransform(element, new Float64Array(initValues({}).m));
  }
  if (geometry.clip !== undefined) {
    binding.drawableSetClip(element, new Float64Array(geometry.clip));
  }
  binding.drawableRaise(canvas, element, geometry.preserve);
};

const setGeometry = (
  R: Realm,
  canvas: number,
  element: number,
  options: { preserveHitTestOrder?: boolean; canvasClip?: Record<string, number>; canvasTransform?: MatrixInit },
): void => {
  applyGeometry(canvas, element, convertGeometry(R, options));
};

const clearGeometry = (canvas: number, element: number): void => {
  transforms.delete(element);
  binding.drawableSetTransform(element, null);
  binding.drawableSetClip(element, null);
  binding.drawableRemove(canvas, element);
};

const geometryTarget = (R: Realm, canvas: number, value: object): number => {
  const image = elementImageState(value);
  const element = image !== null ? image.element : nodeOf(value);
  assertDrawable(R, canvas, element);
  return element;
};

const captureElementImage = (R: Realm, canvas: number, element: number): object => {
  const snapshot = latestSnapshot(R, canvas, element);
  const handle = binding.snapshotClone(snapshot.handle);
  const state: ElementImageState = { canvas, element, handle, width: snapshot.width, height: snapshot.height };
  const object = create(R, IFACE.ElementImage, ElementImageImpl, [state]);
  released.register(object, handle, state);
  return object;
};

const HTMLCanvasElement = {
  ...enumeratedAttribute('content', 'content', ['fallback', 'drawable'], 'fallback', 'fallback'),
  requestPaint(R: Realm, self: Platform): void {
    paintStateOf(R, idOfSelf(self)).requested = true;
    scheduleRendering(R);
  },
  captureElementImage(R: Realm, self: Platform, element: object): object {
    return captureElementImage(R, idOfSelf(self), nodeOf(element));
  },
  updateElementGeometry(R: Realm, self: Platform, element: object, options: Record<string, unknown> = {}): void {
    const canvas = idOfSelf(self);
    setGeometry(R, canvas, geometryTarget(R, canvas, element), options);
  },
  clearElementGeometry(R: Realm, self: Platform, element: object): void {
    const canvas = idOfSelf(self);
    clearGeometry(canvas, geometryTarget(R, canvas, element));
  },
  getElementTransform(R: Realm, self: Platform, element: object): object {
    const target = nodeOf(element);
    assertDrawable(R, idOfSelf(self), target);
    const state = transforms.get(target);
    return createMatrix(R, state === undefined ? initValues({}) : { m: [...state.m], is2D: state.is2D });
  },
  getElementImageDefaultSize(R: Realm, self: Platform, element: object): object {
    return defaultSize(R, idOfSelf(self), element);
  },
};

const placeholderOf = (self: Platform): number => offscreenState(self).placeholder ?? 0;

const pendingGeometry = new Map<number, GeometryUpdate[]>();

const queueGeometry = (R: Realm, canvas: number, update: GeometryUpdate): void => {
  let pending = pendingGeometry.get(canvas);
  if (pending !== undefined) {
    pending.push(update);
    return;
  }
  pending = [update];
  pendingGeometry.set(canvas, pending);
  queueMicrotask(() => {
    pendingGeometry.delete(canvas);
    const elements: number[] = [];
    for (const { element, apply } of pending) {
      if (isConnected(element) && nearestCanvas(element) === canvas) {
        apply();
        if (!elements.includes(element)) {
          elements.push(element);
        }
      }
    }
    const target = wrap(canvas);
    if (target !== null) {
      fire(
        R,
        target,
        'elementgeometryupdate',
        { elements: elements.map((id) => wrap(id)) },
        IFACE.ElementGeometryUpdateEvent,
      );
    }
  });
};

const offscreenTarget = (R: Realm, self: Platform, element: object): [number, number] => {
  const canvas = placeholderOf(self);
  if (canvas === 0) {
    throw domException(R, 'InvalidStateError', 'The OffscreenCanvas has no placeholder canvas.');
  }
  return [canvas, geometryTarget(R, canvas, element)];
};

const OffscreenCanvas = {
  updateElementGeometry(R: Realm, self: Platform, element: object, options: Record<string, unknown> = {}): void {
    const [canvas, target] = offscreenTarget(R, self, element);
    const geometry = convertGeometry(R, options);
    queueGeometry(R, canvas, { element: target, apply: () => applyGeometry(canvas, target, geometry) });
  },
  clearElementGeometry(R: Realm, self: Platform, element: object): void {
    const [canvas, target] = offscreenTarget(R, self, element);
    queueGeometry(R, canvas, { element: target, apply: () => clearGeometry(canvas, target) });
  },
  getElementImageDefaultSize(R: Realm, self: Platform, element: object): object {
    if (elementImageState(element) === null) {
      throw domException(R, 'InvalidStateError', 'An OffscreenCanvas can only size an ElementImage.');
    }
    return defaultSize(R, placeholderOf(self), element);
  },
};

const drawElementImage = (R: Realm, self: Platform, element: object, ...rest: unknown[]): void => {
  const state = contextState(self);
  const values = rest.filter((value) => typeof value === 'number');
  const options = rest.find(isStringRecord);
  const canvas = state.element !== 0 ? state.element : placeholderOf(Platform.unwrap(state.canvas)!);
  const offscreen = state.element === 0;
  if (offscreen && elementImageState(element) === null) {
    throw domException(R, 'InvalidStateError', 'An OffscreenCanvas can only draw an ElementImage.');
  }
  if (!offscreen && !isDrawableCanvas(canvas)) {
    throw domException(R, 'InvalidStateError', 'The canvas does not have drawable content.');
  }
  const image = imageSource(R, canvas, element);
  const [scaleX, scaleY] = canvas === 0 ? [1, 1] : gridScale(R, canvas);
  const width = image.width * scaleX;
  const height = image.height * scaleY;
  let dx: number;
  let dy: number;
  let [sx, sy, sw, sh, dw, dh] = [0, 0, width, height, width, height];
  if (values.length === 2) {
    [dx, dy] = values;
  } else if (values.length === 4) {
    [dx, dy, dw, dh] = values;
  } else if (values.length === 6) {
    [sx, sy, sw, sh, dx, dy] = values;
    [dw, dh] = [sw, sh];
  } else {
    [sx, sy, sw, sh, dx, dy, dw, dh] = values;
  }
  if (![sx, sy, sw, sh, dx, dy, dw, dh].every(Number.isFinite)) {
    return;
  }
  [sx, sy, sw, sh] = normalizeRect(sx, sy, sw, sh);
  [dx, dy, dw, dh] = normalizeRect(dx, dy, dw, dh);
  if (sw === 0 || sh === 0) {
    return;
  }
  if (dw !== 0 && dh !== 0) {
    binding.canvasDrawSnapshot(
      state.handle,
      image.handle,
      new Float64Array([sx / scaleX, sy / scaleY, sw / scaleX, sh / scaleY, dx, dy, dw, dh]),
    );
  }
  if (options?.preserveElementGeometry === true || canvas === 0) {
    return;
  }
  const current = new Float64Array(6);
  binding.canvasGetTransform(state.handle, current);
  const [a, b, c, d, e, f] = current;
  const matrix = [
    [1 / scaleX, 0, 0, 0, 0, 1 / scaleY, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    [a, b, 0, 0, c, d, 0, 0, 0, 0, 1, 0, e, f, 0, 1],
    [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, dx, dy, 0, 1],
    [dw / sw, 0, 0, 0, 0, dh / sh, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -sx, -sy, 0, 1],
    [scaleX, 0, 0, 0, 0, scaleY, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  ].reduce((left, right) => multiply(left, right));
  const geometry: Geometry = {
    preserve: false,
    transform: { m: matrix, is2D: true },
    clip: [sx / scaleX, sy / scaleY, sw / scaleX, sh / scaleY],
  };
  if (offscreen) {
    queueGeometry(R, canvas, { element: image.element, apply: () => applyGeometry(canvas, image.element, geometry) });
  } else if (isConnected(image.element) && nearestCanvas(image.element) === canvas) {
    applyGeometry(canvas, image.element, geometry);
  }
};

const ElementImage = {
  close(_: Realm, self: Platform): void {
    const state = StateImpl.state(self as ElementImageImpl);
    if (state.handle !== 0) {
      released.unregister(state);
      binding.snapshotRelease(state.handle);
      state.handle = 0;
    }
  },
};

const frozen = (name: string) => (_: Realm, self: Platform) => {
  const init = eventState(self).init;
  const key = `$${name}`;
  if (!Object.hasOwn(init, key)) {
    init[key] = Object.freeze([...((init[name] as object[] | undefined) ?? [])]);
  }
  return init[key];
};

const eventConstructor =
  (iface: number) =>
  (R: Realm, newTarget: AnyConstructor, type: string, init: Record<string, unknown>): object =>
    createEvent(R, iface, type, init, newTarget);

const loadCssImages = (R: Realm, document: number, urls: string[]): void => {
  let loading = loadingImages.get(document);
  if (loading === undefined) {
    loading = new Set();
    loadingImages.set(document, loading);
  }
  for (const url of urls) {
    if (loading.has(url)) {
      continue;
    }
    loading.add(url);
    loadSubresource(R, url, document).then((resource) => {
      if (loadingImages.get(document)?.delete(url) !== true || isClosed(R)) {
        return;
      }
      const decoded = resource === null ? [] : binding.imageDecode(resource.body);
      binding.drawableSetCssImage(document, url, decoded[0] ?? 0, resource?.clean ?? false);
      if (decoded[0] !== undefined) {
        binding.imageRelease(decoded[0]);
      }
      scheduleRendering(R);
    });
  }
};

const treePath = (id: number): number[] => {
  const path: number[] = [];
  for (let node = id; node !== 0;) {
    const parent = parentOf(node);
    if (parent === 0) {
      if (!isShadowRootId(node)) {
        break;
      }
      path.push(-1);
      node = hooks.shadowHost(node);
      continue;
    }
    path.push(indexOf(node));
    node = parent;
  }
  return path.reverse();
};

const treeOrder = (a: number[], b: number[]): number => {
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    if (a[index] !== b[index]) {
      return a[index] - b[index];
    }
  }
  return a.length - b.length;
};

export const noteDrawableCanvas = (id: number): void => {
  if (!isCanvas(id) || !isDrawableCanvas(id) || !isConnected(id)) {
    return;
  }
  const R = documentRealm(ownerDocumentOf(id));
  if (R === undefined) {
    return;
  }
  let canvases = drawableCanvases.get(R);
  if (canvases === undefined) {
    canvases = new Set();
    drawableCanvases.set(R, canvases);
  }
  if (!realmDrawableRefs.has(R)) {
    const ref = new WeakRef(R);
    realmDrawableRefs.set(R, ref);
    drawableRealms.add(ref);
  } else {
    drawableRealms.add(realmDrawableRefs.get(R)!);
  }
  canvases.add(id);
  scheduleRendering(R);
};

const liveCanvases = (R: Realm): number[] => {
  const canvases = drawableCanvases.get(R);
  if (canvases === undefined) {
    return [];
  }
  for (const id of canvases) {
    if (!isCanvas(id) || !isConnected(id) || ownerDocumentOf(id) !== R.document) {
      canvases.delete(id);
    }
  }
  return [...canvases]
    .map((id) => ({ id, path: treePath(id) }))
    .sort((a, b) => treeOrder(a.path, b.path))
    .map(({ id }) => id);
};

const sameOrigin = (a: number, b: number): boolean => {
  try {
    return new URL(originOf(a)).origin === new URL(originOf(b)).origin;
  } catch {
    return false;
  }
};

const registerFrames = (R: Realm, root: number, depth = 0): void => {
  if (depth > 8) {
    return;
  }
  forEachDescendant(root, (id) => {
    if (kindOf(id) !== NodeType.ELEMENT || namespaceOf(id) !== NamespaceCode.HTML) {
      return;
    }
    const name = elementLocalName(id);
    const source = name === 'embed' ? 'src' : name === 'object' ? 'data' : null;
    if (source !== null) {
      const value = getAttributeValue(id, source);
      let url: string | null;
      try {
        url = value === null || value === '' ? null : new URL(value, baseURL(ownerDocumentOf(id))).href;
      } catch {
        url = null;
      }
      binding.drawableSetSource(id, url);
      return;
    }
    if (name !== 'iframe') {
      return;
    }
    const view = hooks.contentWindow(id);
    const document = view === null ? 0 : nodeId(hooks.windowDocument(view));
    binding.drawableSetFrame(id, document, document !== 0 && sameOrigin(R.document, document));
    if (document !== 0) {
      registerFrames(R, document, depth + 1);
    }
  });
};

export const noteDrawableChange = (R: Realm): void => {
  if (drawableRealms.size === 0) {
    return;
  }
  const top = topOpenRealm(R);
  if (hasDrawableCanvases(R) || liveDrawableRealms().some((realm) => topOpenRealm(realm) === top)) {
    scheduleRendering(top);
  }
};

export const hasDrawableCanvases = (R: Realm): boolean => (drawableCanvases.get(R)?.size ?? 0) > 0;

const isClosed = (R: Realm): boolean => R.window === undefined || EventTargetStateImpl.state(R.window).closed === true;

const topOpenRealm = (R: Realm): Realm => {
  let top = R;
  while (top.frame !== undefined && !isClosed(top.frame.parent)) {
    top = top.frame.parent;
  }
  return top;
};

const frameDepth = (R: Realm): number => {
  let depth = 0;
  for (let realm = R; realm.frame !== undefined; realm = realm.frame.parent) {
    depth++;
  }
  return depth;
};

export const paintCanvases = (R: Realm): void => {
  const top = topOpenRealm(R);
  if (top !== R) {
    if (hasDrawableCanvases(R)) {
      scheduleRendering(top);
    }
    return;
  }
  const realms = liveDrawableRealms()
    .filter((realm) => !isClosed(realm) && topOpenRealm(realm) === R)
    .sort((a, b) => frameDepth(b) - frameDepth(a));
  const events: PaintEvent[] = [];
  const repainted = new Set<number>();
  const states = realms.flatMap((realm) =>
    [...(drawableCanvases.get(realm) ?? [])].flatMap((canvas) => paintStates.get(canvas) ?? []),
  );
  for (const state of states) {
    for (const [nested, generation] of state.generations) {
      if (generation !== canvasGeneration(nested)) {
        repainted.add(nested);
      }
    }
  }
  for (const realm of realms) {
    paintRealm(realm, repainted, events);
  }
  const record = (state: CanvasPaintState, keep: boolean): void => {
    const generations = new Map<number, number>();
    for (const snapshot of state.snapshots.values()) {
      for (const nested of snapshot.canvases) {
        generations.set(
          nested,
          keep ? (state.generations.get(nested) ?? canvasGeneration(nested)) : canvasGeneration(nested),
        );
      }
    }
    state.generations = generations;
  };
  const fired = new Set<number>();
  for (const { realm, canvas, changed } of events) {
    const target = wrap(canvas);
    if (target !== null && !isClosed(realm)) {
      fire(realm, target, 'paint', { changedElements: changed.map((id) => wrap(id)) }, IFACE.CanvasPaintEvent);
    }
    fired.add(canvas);
    const state = paintStates.get(canvas);
    if (state !== undefined) {
      record(state, false);
    }
  }
  for (const realm of realms) {
    for (const canvas of drawableCanvases.get(realm) ?? []) {
      const state = paintStates.get(canvas);
      if (state !== undefined && !fired.has(canvas)) {
        record(state, true);
      }
    }
  }
};

const paintRealm = (R: Realm, repainted: Set<number>, events: PaintEvent[]): void => {
  const document = R.document;
  const canvases = liveCanvases(R);
  let waiting = false;
  for (const canvas of canvases.reverse()) {
    const state = paintStateOf(R, canvas);
    if (!isDrawableCanvas(canvas)) {
      for (const snapshot of state.snapshots.values()) {
        binding.snapshotRelease(snapshot.handle);
      }
      state.snapshots.clear();
      state.requested = false;
      continue;
    }
    const next = new Map<number, Snapshot>();
    const changed: number[] = [];
    let pending = false;
    registerFrames(R, canvas);
    for (const element of binding.canvasDrawables(canvas)) {
      const painted = binding.drawablePaint(element);
      if (painted === null) {
        continue;
      }
      if (painted.missing.length > 0) {
        loadCssImages(R, document, painted.missing);
        pending = true;
      }
      const previous = state.snapshots.get(element);
      if (
        previous === undefined ||
        previous.fingerprint !== painted.fingerprint ||
        painted.canvases.some((nested) => repainted.has(nested))
      ) {
        changed.push(element);
      }
      next.set(element, painted);
    }
    if (pending) {
      for (const snapshot of next.values()) {
        binding.snapshotRelease(snapshot.handle);
      }
      waiting = true;
      continue;
    }
    const removed = [...state.snapshots.keys()].some((element) => !next.has(element));
    for (const snapshot of state.snapshots.values()) {
      binding.snapshotRelease(snapshot.handle);
    }
    state.snapshots = next;
    if (changed.length > 0 || removed || state.requested) {
      events.push({ realm: R, canvas, changed });
      repainted.add(canvas);
    }
    state.requested = false;
  }
  if (waiting) {
    scheduleRendering(topOpenRealm(R));
  }
};

onNodesFreed((ids, realms) => {
  if (drawableRealms.size === 0 && paintStates.size === 0 && transforms.size === 0) {
    return;
  }
  for (let index = 0; index < ids.length; index++) {
    const id = ids[index];
    if (realms !== undefined) {
      for (const R of realms) {
        drawableCanvases.get(R)?.delete(id);
      }
    } else {
      for (const realm of liveDrawableRealms()) {
        drawableCanvases.get(realm)?.delete(id);
      }
    }
    const state = paintStates.get(id);
    if (state !== undefined) {
      for (const snapshot of state.snapshots.values()) {
        binding.snapshotRelease(snapshot.handle);
      }
      paintStates.delete(id);
    }
    transforms.delete(id);
  }
});

export const drawableImplementations = (): Record<string, Record<string, unknown>> => ({
  HTMLCanvasElement,
  OffscreenCanvas,
  CanvasRenderingContext2D: { drawElementImage },
  OffscreenCanvasRenderingContext2D: { drawElementImage },
  ElementImage,
  CanvasPaintEvent: {
    construct: eventConstructor(IFACE.CanvasPaintEvent),
    get_changedElements: frozen('changedElements'),
  },
  ElementGeometryUpdateEvent: {
    construct: eventConstructor(IFACE.ElementGeometryUpdateEvent),
    get_elements: frozen('elements'),
  },
});
