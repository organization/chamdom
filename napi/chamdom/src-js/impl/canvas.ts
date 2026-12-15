import { Buffer, Blob as HostBlob } from 'node:buffer'

import { IFACE } from '../generated/ids.ts'
import { domException, typeError } from '../errors.ts'
import { CONNECTED, KIND, NS_HTML, binding, elementLocalName, namespaceOf, read } from '../native.ts'
import { NodeImpl, StateImpl } from '../objects.ts'
import { Platform, create, proxyOf } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { ownerDocumentOf, peekWrapper } from '../wrap.ts'
import { getAttributeValue, setAttributeValue } from './element.ts'
import { createBlob, hostBlobOf } from './file.ts'
import { type MatrixInit, createMatrix, fixup2D, from2D, initValues } from './matrix.ts'
import { rect } from './geometry.ts'
import { syncFontFaces } from './fonts.ts'
import { imageHandle, isImage } from './image.ts'
import { callUserObject, callbackRealm, reportException } from './events.ts'
import { noteDrawableCanvas } from './drawable.ts'
import { idOfSelf } from './node.ts'
import { parseNonNegativeInteger } from './reflect.ts'
import { documentState, fontSet } from './document.ts'
import { parentOf } from './tree.ts'
import { queueTask } from './window.ts'
import { type Serialized, serializableInterfaces } from '../structured-clone.ts'

const PATH_FLAG = 0x80000000
const MAX_BITMAP_AREA = 268_435_456
const COLOR_SPACES = ['srgb', 'srgb-linear', 'display-p3', 'display-p3-linear']

const colorSpaceIndex = (colorSpace: string): number => Math.max(0, COLOR_SPACES.indexOf(colorSpace))

const NUMBER = {
  lineWidth: 0,
  miterLimit: 1,
  globalAlpha: 2,
  shadowOffsetX: 3,
  shadowOffsetY: 4,
  shadowBlur: 5,
  lineDashOffset: 6,
  imageSmoothingEnabled: 7,
} as const

const STRING = {
  lineCap: 0,
  lineJoin: 1,
  globalCompositeOperation: 2,
  shadowColor: 3,
  imageSmoothingQuality: 4,
} as const

interface TextState {
  font: string
  textAlign: string
  textBaseline: string
  direction: string
  letterSpacing: string
  wordSpacing: string
  fontKerning: string
  fontStretch: string
  fontVariantCaps: string
  textRendering: string
  lang: string
}

const defaultText = (): TextState => ({
  font: '10px sans-serif',
  textAlign: 'start',
  textBaseline: 'alphabetic',
  direction: 'inherit',
  letterSpacing: '0px',
  wordSpacing: '0px',
  fontKerning: 'auto',
  fontStretch: 'normal',
  fontVariantCaps: 'normal',
  textRendering: 'auto',
  lang: 'inherit',
})

interface Styles {
  fill: object | null
  stroke: object | null
  filter: string | object
  text: TextState
}

interface ContextSettings {
  alpha: boolean
  colorSpace: string
  colorType: string
  desynchronized: boolean
  willReadFrequently: boolean
  toneMapping: { mode: string }
}

interface ContextState {
  realm: Realm
  handle: number
  canvas: object
  element: number
  styles: Styles
  stack: Styles[]
  layers: number[]
  settings: ContextSettings
}

class Context2DImpl extends StateImpl<ContextState> {}
class GradientImpl extends StateImpl<{ handle: number }> {}
class PatternImpl extends StateImpl<{ handle: number; clean: boolean }> {}
class Path2DImpl extends StateImpl<{ handle: number }> {}

interface ImageDataState {
  width: number
  height: number
  data: Uint8ClampedArray | Float16Array
  colorSpace: string
  pixelFormat: string
}

const isFloat16 = (state: ImageDataState): boolean => state.pixelFormat === 'rgba-float16'

class ImageDataImpl extends StateImpl<ImageDataState> {}

const released = new FinalizationRegistry<() => void>((release) => release())

const contextHandles = new Map<number, number>()
const tainted = new Set<number>()
const openLayers = new Set<number>()

function taint(handle: number): void {
  tainted.add(handle)
  for (const [element, owned] of contextHandles) {
    if (owned === handle) {
      binding.drawableSetContext(element, handle, false)
    }
  }
}

function untaint(handle: number): void {
  if (!tainted.delete(handle)) {
    return
  }
  for (const [element, owned] of contextHandles) {
    if (owned === handle) {
      binding.drawableSetContext(element, handle, true)
    }
  }
}

function releaseCanvas(handle: number): void {
  tainted.delete(handle)
  openLayers.delete(handle)
  binding.canvasRelease(handle)
}

function assertOriginClean(R: Realm, handle: number | undefined): void {
  if (handle !== undefined && tainted.has(handle)) {
    throw domException(R, 'SecurityError', 'The canvas has been tainted by cross-origin data.')
  }
}

export function canvasGeneration(element: number): number {
  const handle = contextHandles.get(element)
  return handle === undefined ? 0 : binding.canvasGeneration(handle)
}

export const contextState = (self: Platform): ContextState => StateImpl.state(self as Context2DImpl)
const handleOf = (self: Platform): number => contextState(self).handle

const isCanvasElement = (id: number): boolean => namespaceOf(id) === NS_HTML && elementLocalName(id) === 'canvas'

function parseDimension(value: string | null, fallback: number): number {
  if (value === null) {
    return fallback
  }
  const parsed = parseNonNegativeInteger(value)
  return parsed === null || parsed > 0x7fffffff ? fallback : parsed
}

export const canvasWidth = (id: number): number => parseDimension(getAttributeValue(id, 'width'), 300)
export const canvasHeight = (id: number): number => parseDimension(getAttributeValue(id, 'height'), 150)

const freshStyles = (): Styles => ({ fill: null, stroke: null, filter: 'none', text: defaultText() })

export function canvasAttributeChanged(id: number, localName: string): void {
  if (localName === 'content') {
    noteDrawableCanvas(id)
  }
  if ((localName !== 'width' && localName !== 'height') || !isCanvasElement(id)) {
    return
  }
  const handle = contextHandles.get(id)
  if (handle === undefined) {
    return
  }
  binding.canvasResize(handle, canvasWidth(id), canvasHeight(id))
  untaint(handle)
  const element = peekWrapper(id)
  const context =
    element === undefined
      ? undefined
      : (NodeImpl.extra(Platform.unwrap(element) as NodeImpl).context2d as object | undefined)
  if (context !== undefined) {
    clearStack(contextState(Platform.unwrap(context)!))
  }
}

function clearStack(state: ContextState): void {
  untaint(state.handle)
  state.styles = freshStyles()
  state.stack = []
  state.layers = []
  openLayers.delete(state.handle)
}

function assertNoLayers(R: Realm, handle: number | undefined): void {
  if (handle !== undefined && openLayers.has(handle)) {
    throw domException(R, 'InvalidStateError', 'The canvas has open layers.')
  }
}

export function forgetCanvases(ids: Uint32Array): void {
  forgetPlaceholders(ids)
  if (contextHandles.size === 0) {
    return
  }
  for (const id of ids) {
    const handle = contextHandles.get(id)
    if (handle !== undefined) {
      contextHandles.delete(id)
      releaseCanvas(handle)
    }
  }
}

function createContext(
  R: Realm,
  canvas: object,
  element: number,
  width: number,
  height: number,
  settings: ContextSettings,
  iface: number = IFACE.CanvasRenderingContext2D,
): object {
  const handle = binding.canvasCreate(
    width,
    height,
    colorSpaceIndex(settings.colorSpace),
    settings.colorType === 'float16',
  )
  if (!settings.alpha) {
    binding.canvasSetOpaque(handle)
  }
  if (element !== 0) {
    contextHandles.set(element, handle)
    binding.drawableSetContext(element, handle, true)
  }
  const context = create(R, iface, Context2DImpl, [
    { realm: R, handle, canvas, element, styles: freshStyles(), stack: [], layers: [], settings },
  ])
  if (element === 0) {
    released.register(context, () => releaseCanvas(handle))
  }
  return context
}

function contextSettings(R: Realm, options: unknown): ContextSettings {
  const value = (options ?? {}) as Record<string, unknown>
  const alpha = value.alpha
  const enumeration = (member: unknown, fallback: string, values: string[], type: string): string => {
    const text = member === undefined ? fallback : String(member)
    if (!values.includes(text)) {
      throw typeError(R, `'${text}' is not a valid enum value of type ${type}.`)
    }
    return text
  }
  const colorSpace = enumeration(value.colorSpace, 'srgb', COLOR_SPACES, 'PredefinedColorSpace')
  const colorType = enumeration(value.colorType, 'unorm8', ['unorm8', 'float16'], 'CanvasColorType')
  const toneMapping = (value.toneMapping ?? {}) as Record<string, unknown>
  const mode = enumeration(toneMapping.mode, 'standard', ['standard', 'extended'], 'CanvasToneMappingMode')
  return {
    alpha: alpha === undefined ? true : Boolean(alpha),
    colorSpace,
    colorType,
    desynchronized: Boolean(value.desynchronized),
    willReadFrequently: Boolean(value.willReadFrequently),
    toneMapping: { mode },
  }
}

function pngBytes(id: number): Uint8Array {
  const handle = contextHandles.get(id)
  if (handle !== undefined) {
    return binding.canvasPng(handle)
  }
  const temporary = binding.canvasCreate(canvasWidth(id), canvasHeight(id), 0)
  try {
    return binding.canvasPng(temporary)
  } finally {
    binding.canvasRelease(temporary)
  }
}

const placeholders = new Map<number, { realm: Realm; state: OffscreenState }>()

export function commitPlaceholders(R: Realm): void {
  for (const [id, { realm, state }] of placeholders) {
    if (realm !== R || state.detached) {
      continue
    }
    if (canvasWidth(id) !== state.width) {
      setAttributeValue(R, id, 'width', String(state.width))
    }
    if (canvasHeight(id) !== state.height) {
      setAttributeValue(R, id, 'height', String(state.height))
    }
    if (state.handle === 0 || state.width === 0 || state.height === 0) {
      continue
    }
    let target = contextHandles.get(id)
    if (target === undefined) {
      target = binding.canvasCreate(state.width, state.height, 0)
      contextHandles.set(id, target)
      binding.drawableSetContext(id, target, true)
    }
    const image = binding.imageFromCanvas(state.handle)
    binding.canvasClearBitmap(target)
    const { width, height } = state
    binding.canvasDrawImage(target, image, new Float64Array([0, 0, width, height, 0, 0, width, height]))
    binding.imageRelease(image)
    if (tainted.has(state.handle)) {
      taint(target)
    } else {
      untaint(target)
    }
  }
}

export function forgetPlaceholders(ids: Uint32Array): void {
  if (placeholders.size === 0) {
    return
  }
  for (const id of ids) {
    placeholders.delete(id)
  }
}

function assertNotPlaceholder(R: Realm, self: Platform): void {
  if (NodeImpl.extra(self as NodeImpl).offscreen !== undefined) {
    throw domException(R, 'InvalidStateError', 'The canvas has transferred its control to an OffscreenCanvas.')
  }
}

const HTMLCanvasElement = {
  get_width: (_: Realm, self: Platform) => canvasWidth(idOfSelf(self)),
  set_width(R: Realm, self: Platform, value: number): void {
    assertNotPlaceholder(R, self)
    setAttributeValue(R, idOfSelf(self), 'width', String(value > 0x7fffffff ? 300 : value))
  },
  get_height: (_: Realm, self: Platform) => canvasHeight(idOfSelf(self)),
  set_height(R: Realm, self: Platform, value: number): void {
    assertNotPlaceholder(R, self)
    setAttributeValue(R, idOfSelf(self), 'height', String(value > 0x7fffffff ? 150 : value))
  },
  transferControlToOffscreen(R: Realm, self: Platform): object {
    const extra = NodeImpl.extra(self as NodeImpl)
    if (extra.context2d !== undefined || extra.bitmapContext !== undefined || extra.offscreen !== undefined) {
      throw domException(R, 'InvalidStateError', 'The canvas already has a rendering context.')
    }
    const id = idOfSelf(self)
    const state: OffscreenState = {
      width: canvasWidth(id),
      height: canvasHeight(id),
      context: null,
      handle: 0,
      detached: false,
      placeholder: id,
    }
    const offscreen = create(R, IFACE.OffscreenCanvas, OffscreenImpl, [state])
    extra.offscreen = offscreen
    placeholders.set(id, { realm: R, state })
    return offscreen
  },
  getContext(R: Realm, self: Platform, contextId: string, options: unknown): object | null {
    assertNotPlaceholder(R, self)
    const extra = NodeImpl.extra(self as NodeImpl)
    const id = idOfSelf(self)
    if (contextId === 'bitmaprenderer') {
      if (extra.context2d !== undefined) {
        return null
      }
      return (extra.bitmapContext ??= create(R, IFACE.ImageBitmapRenderingContext, BitmapContextImpl, [
        { canvas: proxyOf(self), element: id },
      ])) as object
    }
    if (contextId !== '2d' || extra.bitmapContext !== undefined) {
      return null
    }
    const settings = contextSettings(R, options)
    if (extra.context2d !== undefined) {
      return extra.context2d as object
    }
    const context = createContext(R, proxyOf(self), id, canvasWidth(id), canvasHeight(id), settings)
    extra.context2d = context
    return context
  },
  toDataURL(R: Realm, self: Platform): string {
    const id = idOfSelf(self)
    assertOriginClean(R, contextHandles.get(id))
    assertNoLayers(R, contextHandles.get(id))
    const bytes = canvasWidth(id) === 0 || canvasHeight(id) === 0 ? null : pngBytes(id)
    return bytes === null || bytes.length === 0
      ? 'data:,'
      : `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`
  },
  toBlob(R: Realm, self: Platform, callback: Function): void {
    const id = idOfSelf(self)
    assertOriginClean(R, contextHandles.get(id))
    assertNoLayers(R, contextHandles.get(id))
    const bytes = canvasWidth(id) === 0 || canvasHeight(id) === 0 ? null : pngBytes(id)
    queueTask(
      R,
      () => {
        const blob =
          bytes === null || bytes.length === 0
            ? null
            : createBlob(R, new HostBlob([Buffer.from(bytes)], { type: 'image/png' }))
        try {
          callUserObject(R, callback, 'handleEvent', undefined, [blob])
        } catch (error) {
          reportException(callbackRealm(callback) ?? R, error)
        }
      },
      0,
    )
  },
}

const finite = (...values: number[]): boolean => values.every((value) => Number.isFinite(value))

function pathMethods(target: (self: Platform) => number) {
  return {
    closePath: (_: Realm, self: Platform) => binding.pathClose(target(self)),
    moveTo: (_: Realm, self: Platform, x: number, y: number) => binding.pathMoveTo(target(self), x, y),
    lineTo: (_: Realm, self: Platform, x: number, y: number) => binding.pathLineTo(target(self), x, y),
    quadraticCurveTo: (_: Realm, self: Platform, cpx: number, cpy: number, x: number, y: number) =>
      binding.pathQuadraticCurveTo(target(self), cpx, cpy, x, y),
    bezierCurveTo: (
      _: Realm,
      self: Platform,
      cp1x: number,
      cp1y: number,
      cp2x: number,
      cp2y: number,
      x: number,
      y: number,
    ) => binding.pathBezierCurveTo(target(self), new Float64Array([cp1x, cp1y, cp2x, cp2y]), x, y),
    arcTo(R: Realm, self: Platform, x1: number, y1: number, x2: number, y2: number, radius: number): void {
      if (binding.pathArcTo(target(self), x1, y1, x2, y2, radius) === 1) {
        throw domException(R, 'IndexSizeError', 'The radius provided is negative.')
      }
    },
    rect: (_: Realm, self: Platform, x: number, y: number, width: number, height: number) =>
      binding.pathRect(target(self), x, y, width, height),
    roundRect(R: Realm, self: Platform, x: number, y: number, width: number, height: number, radii: unknown = 0): void {
      const list = Array.isArray(radii) ? radii : [radii]
      if (list.length < 1 || list.length > 4) {
        throw new R.intrinsics.RangeError(`${list.length} radii provided. Between one and four radii are necessary.`)
      }
      const points = list.map((radius) => {
        if (typeof radius === 'object' && radius !== null) {
          const point = radius as { x?: number; y?: number }
          return [Number(point.x ?? 0), Number(point.y ?? 0)]
        }
        return [Number(radius), Number(radius)]
      })
      if (!finite(x, y, width, height) || !points.flat().every((value) => Number.isFinite(value))) {
        return
      }
      if (points.flat().some((value) => value < 0)) {
        throw new R.intrinsics.RangeError('Radii must be non-negative.')
      }
      const [first, second = first, third = first, fourth = second] = points
      const corners =
        points.length === 1
          ? [first, first, first, first]
          : points.length === 2
            ? [first, second, first, second]
            : points.length === 3
              ? [first, second, third, second]
              : [first, second, third, fourth]
      const status = binding.pathRoundRect(
        target(self),
        new Float64Array([x, y, width, height]),
        new Float64Array(corners.flat()),
      )
      if (status === 2) {
        throw new R.intrinsics.RangeError('Radii must be non-negative.')
      }
    },
    arc(
      R: Realm,
      self: Platform,
      x: number,
      y: number,
      radius: number,
      start: number,
      end: number,
      anticlockwise = false,
    ): void {
      if (
        binding.pathEllipse(target(self), new Float64Array([x, y, radius, radius, 0, start, end]), anticlockwise) === 1
      ) {
        throw domException(R, 'IndexSizeError', 'The radius provided is negative.')
      }
    },
    ellipse(
      R: Realm,
      self: Platform,
      x: number,
      y: number,
      radiusX: number,
      radiusY: number,
      rotation: number,
      start: number,
      end: number,
      anticlockwise = false,
    ): void {
      if (
        binding.pathEllipse(
          target(self),
          new Float64Array([x, y, radiusX, radiusY, rotation, start, end]),
          anticlockwise,
        ) === 1
      ) {
        throw domException(R, 'IndexSizeError', 'The radius provided is negative.')
      }
    },
  }
}

const path2DHandle = (self: Platform): number => StateImpl.state(self as Path2DImpl).handle

const implOf = (value: unknown, iface: number): Platform | null => {
  const impl = typeof value === 'object' && value !== null ? Platform.unwrap(value) : null
  return impl !== null && Platform.iface(impl) === iface ? impl : null
}

const pathTargetOf = (value: unknown): number => {
  const impl = implOf(value, IFACE.Path2D)
  return impl === null ? 0 : StateImpl.state(impl as Path2DImpl).handle
}

function matrixArray(R: Realm, init: MatrixInit | undefined): Float64Array | null {
  const values = initValues(fixup2D(R, init ?? {}))
  const m = values.m
  const result = new Float64Array([m[0], m[1], m[4], m[5], m[12], m[13]])
  return result.every((value) => Number.isFinite(value)) ? result : null
}

const Path2D = {
  construct(R: Realm, newTarget: Function, path?: unknown): object {
    const source = pathTargetOf(path)
    const handle = binding.path2DCreate(source, source === 0 && typeof path === 'string' ? path : undefined)
    const object = create(R, IFACE.Path2D, Path2DImpl, [{ handle }], newTarget)
    released.register(object, () => binding.path2DRelease(handle))
    return object
  },
  ...pathMethods(path2DHandle),
  addPath(R: Realm, self: Platform, path: object, transform?: MatrixInit): void {
    const matrix = matrixArray(R, transform)
    if (matrix === null) {
      return
    }
    binding.path2DAddPath(path2DHandle(self), pathTargetOf(path), matrix)
  },
}

const CanvasGradient = {
  addColorStop(R: Realm, self: Platform, offset: number, color: string): void {
    if (offset < 0 || offset > 1) {
      throw domException(R, 'IndexSizeError', 'The offset must be between 0 and 1.')
    }
    if (!binding.gradientAddStop(StateImpl.state(self as GradientImpl).handle, offset, color, 0)) {
      throw domException(R, 'SyntaxError', `'${color}' is not a valid color.`)
    }
  },
}

const CanvasPattern = {
  setTransform(R: Realm, self: Platform, transform?: MatrixInit): void {
    const matrix = matrixArray(R, transform)
    if (matrix !== null) {
      binding.patternSetTransform(StateImpl.state(self as PatternImpl).handle, matrix)
    }
  },
}

function gradient(R: Realm, kind: number, values: number[]): object {
  const handle = binding.gradientCreate(kind, new Float64Array(values))
  const object = create(R, IFACE.CanvasGradient, GradientImpl, [{ handle }])
  released.register(object, () => binding.gradientRelease(handle))
  return object
}

interface ImageSource {
  handle: number
  width: number
  height: number
  release: boolean
  clean: boolean
  decoded?: boolean
}

function imageSource(R: Realm, image: unknown): ImageSource | null {
  const impl = typeof image === 'object' && image !== null ? Platform.unwrap(image) : null
  if (impl === null) {
    throw typeError(R, 'The image argument is not a supported image source.')
  }
  if (NodeImpl.isNode(impl)) {
    const id = NodeImpl.id(impl as NodeImpl)
    if (isCanvasElement(id)) {
      const width = canvasWidth(id)
      const height = canvasHeight(id)
      if (width === 0 || height === 0) {
        throw domException(R, 'InvalidStateError', 'The canvas has no pixels.')
      }
      const existing = contextHandles.get(id)
      assertNoLayers(R, existing)
      const context = existing ?? binding.canvasCreate(width, height, 0)
      const handle = binding.imageFromCanvas(context)
      if (existing === undefined) {
        binding.canvasRelease(context)
      }
      return { handle, width, height, release: true, clean: existing === undefined || !tainted.has(existing) }
    }
    if (isImage(id)) {
      const image = imageHandle(id)
      if (image === 'broken') {
        throw domException(R, 'InvalidStateError', 'The image is in the broken state.')
      }
      return image === null || image.width === 0 || image.height === 0
        ? null
        : { ...image, release: false, decoded: true }
    }
    return null
  }
  const offscreen = implOf(image, IFACE.OffscreenCanvas)
  if (offscreen !== null) {
    const state = offscreenState(offscreen)
    if (state.detached) {
      throw domException(R, 'InvalidStateError', 'The OffscreenCanvas has been detached.')
    }
    if (state.width === 0 || state.height === 0) {
      throw domException(R, 'InvalidStateError', 'The canvas has no pixels.')
    }
    assertNoLayers(R, state.handle)
    return {
      handle: snapshot(state),
      width: state.width,
      height: state.height,
      release: true,
      clean: !tainted.has(state.handle),
    }
  }
  const bitmap = implOf(image, IFACE.ImageBitmap)
  if (bitmap !== null) {
    const state = bitmapState(bitmap)
    if (state.handle === 0) {
      throw domException(R, 'InvalidStateError', 'The ImageBitmap has been closed.')
    }
    return { handle: state.handle, width: state.width, height: state.height, release: false, clean: state.clean }
  }
  return null
}

interface OffscreenState {
  width: number
  height: number
  context: object | null
  handle: number
  detached: boolean
  placeholder?: number
}

interface BitmapState {
  handle: number
  width: number
  height: number
  clean: boolean
}

class OffscreenImpl extends StateImpl<OffscreenState> {}
class BitmapContextImpl extends StateImpl<{ canvas: object; element: number }> {}
class BitmapImpl extends StateImpl<BitmapState> {}

export const offscreenState = (self: Platform): OffscreenState => StateImpl.state(self as OffscreenImpl)
const bitmapState = (self: Platform): BitmapState => StateImpl.state(self as BitmapImpl)

function snapshot(state: OffscreenState): number {
  if (state.handle !== 0) {
    return binding.imageFromCanvas(state.handle)
  }
  const temporary = binding.canvasCreate(state.width, state.height, 0)
  try {
    return binding.imageFromCanvas(temporary)
  } finally {
    binding.canvasRelease(temporary)
  }
}

function createBitmap(R: Realm, handle: number, width: number, height: number, clean: boolean): object {
  const state: BitmapState = { handle, width, height, clean }
  const object = create(R, IFACE.ImageBitmap, BitmapImpl, [state])
  released.register(object, () => {
    if (state.handle !== 0) {
      binding.imageRelease(state.handle)
    }
  })
  return object
}

function resizeOffscreen(state: OffscreenState): void {
  if (state.handle === 0) {
    return
  }
  binding.canvasResize(state.handle, state.width, state.height)
  clearStack(contextState(Platform.unwrap(state.context!)!))
}

const OffscreenCanvas = {
  construct(R: Realm, newTarget: Function, width: number, height: number): object {
    return create(
      R,
      IFACE.OffscreenCanvas,
      OffscreenImpl,
      [{ width, height, context: null, handle: 0, detached: false }],
      newTarget,
    )
  },
  get_width: (_: Realm, self: Platform) => offscreenState(self).width,
  set_width(R: Realm, self: Platform, value: number): void {
    const state = offscreenState(self)
    if (state.detached) {
      throw domException(R, 'InvalidStateError', 'The OffscreenCanvas has been detached.')
    }
    state.width = value
    resizeOffscreen(state)
  },
  get_height: (_: Realm, self: Platform) => offscreenState(self).height,
  set_height(R: Realm, self: Platform, value: number): void {
    const state = offscreenState(self)
    if (state.detached) {
      throw domException(R, 'InvalidStateError', 'The OffscreenCanvas has been detached.')
    }
    state.height = value
    resizeOffscreen(state)
  },
  getContext(R: Realm, self: Platform, contextId: string, options: unknown): object | null {
    const state = offscreenState(self)
    if (state.detached) {
      throw domException(R, 'InvalidStateError', 'The OffscreenCanvas has been detached.')
    }
    if (!['2d', 'webgl', 'webgl2', 'webgpu', 'bitmaprenderer'].includes(contextId)) {
      throw typeError(R, `'${contextId}' is not a valid context type.`)
    }
    if (contextId !== '2d') {
      return null
    }
    if (state.context === null) {
      state.context = createContext(
        R,
        proxyOf(self),
        0,
        state.width,
        state.height,
        contextSettings(R, options),
        IFACE.OffscreenCanvasRenderingContext2D,
      )
      state.handle = contextState(Platform.unwrap(state.context)!).handle
    }
    return state.context
  },
  transferToImageBitmap(R: Realm, self: Platform): object {
    const state = offscreenState(self)
    if (state.detached) {
      throw domException(R, 'InvalidStateError', 'The OffscreenCanvas has been detached.')
    }
    if (state.context === null) {
      throw domException(R, 'InvalidStateError', 'The OffscreenCanvas has no rendering context.')
    }
    assertNoLayers(R, state.handle)
    const bitmap = createBitmap(R, snapshot(state), state.width, state.height, !tainted.has(state.handle))
    binding.canvasClearBitmap(state.handle)
    return bitmap
  },
  convertToBlob(R: Realm, self: Platform): Promise<object> {
    const state = offscreenState(self)
    return new R.intrinsics.Promise((resolve, reject) => {
      if (state.detached) {
        reject(domException(R, 'InvalidStateError', 'The OffscreenCanvas has been detached.'))
        return
      }
      if (state.width === 0 || state.height === 0) {
        reject(domException(R, 'IndexSizeError', 'The canvas has no pixels.'))
        return
      }
      if (tainted.has(state.handle)) {
        reject(domException(R, 'SecurityError', 'The canvas has been tainted by cross-origin data.'))
        return
      }
      if (openLayers.has(state.handle)) {
        reject(domException(R, 'InvalidStateError', 'The canvas has open layers.'))
        return
      }
      const handle = state.handle !== 0 ? state.handle : binding.canvasCreate(state.width, state.height, 0)
      const bytes = binding.canvasPng(handle)
      if (state.handle === 0) {
        binding.canvasRelease(handle)
      }
      if (bytes.length === 0) {
        reject(domException(R, 'IndexSizeError', 'The canvas has no pixels.'))
        return
      }
      queueTask(R, () => resolve(createBlob(R, new HostBlob([Buffer.from(bytes)], { type: 'image/png' }))), 0)
    })
  },
}

const ImageBitmap = {
  get_width: (_: Realm, self: Platform) => bitmapState(self).width,
  get_height: (_: Realm, self: Platform) => bitmapState(self).height,
  close(_: Realm, self: Platform): void {
    const state = bitmapState(self)
    if (state.handle !== 0) {
      binding.imageRelease(state.handle)
    }
    state.handle = 0
    state.width = 0
    state.height = 0
  },
}

const ImageBitmapRenderingContext = {
  get_canvas: (_: Realm, self: Platform) => StateImpl.state(self as BitmapContextImpl).canvas,
  transferFromImageBitmap(R: Realm, self: Platform, bitmap: object | null): void {
    const id = StateImpl.state(self as BitmapContextImpl).element
    let source: BitmapState = { handle: 0, width: canvasWidth(id), height: canvasHeight(id), clean: true }
    if (bitmap !== null) {
      const state = bitmapState(Platform.unwrap(bitmap)!)
      if (state.handle === 0) {
        throw domException(R, 'InvalidStateError', 'The ImageBitmap has been detached.')
      }
      source = { ...state }
      state.handle = 0
      state.width = 0
      state.height = 0
    }
    const previous = contextHandles.get(id)
    if (previous !== undefined) {
      releaseCanvas(previous)
    }
    const handle = binding.canvasCreate(source.width, source.height, 0)
    contextHandles.set(id, handle)
    binding.drawableSetContext(id, handle, true)
    if (source.handle !== 0) {
      const { width, height } = source
      binding.canvasDrawImage(handle, source.handle, new Float64Array([0, 0, width, height, 0, 0, width, height]))
      binding.imageRelease(source.handle)
    }
    if (!source.clean) {
      taint(handle)
    }
  },
}

interface BitmapOptions {
  imageOrientation?: string
  premultiplyAlpha?: string
  colorSpaceConversion?: string
  resizeWidth?: number
  resizeHeight?: number
  resizeQuality?: string
}

async function bitmapSource(R: Realm, image: unknown): Promise<ImageSource> {
  const data = implOf(image, IFACE.ImageData)
  if (data !== null) {
    const state = imageDataState(data)
    if (state.data.length === 0) {
      throw domException(R, 'InvalidStateError', 'The image data has been detached.')
    }
    const handle = isFloat16(state)
      ? binding.imageFromRgbaF32(
          Float32Array.from(state.data),
          state.width,
          state.height,
          colorSpaceIndex(state.colorSpace),
        )
      : binding.imageFromRgba(
          new Uint8Array(state.data.buffer, state.data.byteOffset, state.data.byteLength),
          state.width,
          state.height,
          colorSpaceIndex(state.colorSpace),
        )
    return { handle, width: state.width, height: state.height, release: true, clean: true }
  }
  const blob = implOf(image, IFACE.Blob)
  if (blob !== null) {
    const bytes = new Uint8Array(await hostBlobOf(image as object).arrayBuffer())
    const decoded = binding.imageDecode(bytes)
    if (decoded.length < 3) {
      throw domException(R, 'InvalidStateError', 'The blob could not be decoded as an image.')
    }
    return { handle: decoded[0], width: decoded[1], height: decoded[2], release: true, clean: true, decoded: true }
  }
  const source = imageSource(R, image)
  if (source === null) {
    throw domException(R, 'InvalidStateError', 'The image is not fully decoded.')
  }
  return source
}

export function createImageBitmap(R: Realm, _self: Platform, image: unknown, ...rest: unknown[]): Promise<object> {
  const crop = rest.length >= 4 ? rest.slice(0, 4).map((value) => Number(value) | 0) : null
  const options = ((crop === null ? rest[0] : rest[4]) ?? {}) as BitmapOptions
  return new R.intrinsics.Promise<object>((resolve, reject) => {
    if (crop !== null && (crop[2] === 0 || crop[3] === 0)) {
      reject(new R.intrinsics.RangeError('The crop width and height must be non-zero.'))
      return
    }
    if (options.resizeWidth === 0 || options.resizeHeight === 0) {
      reject(domException(R, 'InvalidStateError', 'The resize width and height must be non-zero.'))
      return
    }
    bitmapSource(R, image).then((source) => {
      try {
        if (source.width === 0 || source.height === 0) {
          reject(domException(R, 'InvalidStateError', 'The image has no pixels.'))
          return
        }
        let [sx, sy, sw, sh] = crop ?? [0, 0, source.width, source.height]
        ;[sx, sy, sw, sh] = normalizeRect(sx, sy, sw, sh)
        let width = options.resizeWidth ?? 0
        let height = options.resizeHeight ?? 0
        if (width === 0 && height === 0) {
          width = sw
          height = sh
        } else if (width === 0) {
          width = Math.ceil((sw * height) / sh)
        } else if (height === 0) {
          height = Math.ceil((sh * width) / sw)
        }
        if (width * height > MAX_BITMAP_AREA) {
          reject(domException(R, 'InvalidStateError', 'The image bitmap is too large.'))
          return
        }
        const handle = binding.imageBitmap(
          source.handle,
          new Float64Array([sx, sy, sw, sh, width, height]),
          options.imageOrientation === 'flipY',
          options.resizeQuality !== 'pixelated',
          source.decoded === true && options.colorSpaceConversion === 'none',
        )
        queueTask(R, () => resolve(createBitmap(R, handle, width, height, source.clean)), 0)
      } catch (error) {
        reject(error)
      } finally {
        if (source.release) {
          binding.imageRelease(source.handle)
        }
      }
    }, reject)
  })
}

function withImage<T>(R: Realm, image: unknown, use: (source: ImageSource) => T): T | undefined {
  const source = imageSource(R, image)
  if (source === null) {
    return undefined
  }
  try {
    return use(source)
  } finally {
    if (source.release) {
      binding.imageRelease(source.handle)
    }
  }
}

const imageDataState = (self: Platform): ImageDataState => StateImpl.state(self as ImageDataImpl)

interface ImageDataSettings {
  colorSpace?: string
  pixelFormat?: string
}

function createImageData(
  R: Realm,
  width: number,
  height: number,
  settings: { colorSpace: string; pixelFormat: string },
  data?: Uint8ClampedArray | Float16Array,
  newTarget?: Function,
): object {
  const { colorSpace, pixelFormat } = settings
  const pixels =
    data ??
    (pixelFormat === 'rgba-float16'
      ? new R.intrinsics.Float16Array(width * height * 4)
      : new R.intrinsics.Uint8ClampedArray(width * height * 4))
  return create(
    R,
    IFACE.ImageData,
    ImageDataImpl,
    [{ width, height, data: pixels, colorSpace, pixelFormat }],
    newTarget,
  )
}

const imageDataSettings = (settings: ImageDataSettings | undefined, colorSpace = 'srgb') => ({
  colorSpace: settings?.colorSpace ?? colorSpace,
  pixelFormat: settings?.pixelFormat ?? 'rgba-unorm8',
})

const ImageData = {
  construct(
    R: Realm,
    newTarget: Function,
    first: unknown,
    second: number,
    third?: unknown,
    fourth?: ImageDataSettings,
  ): object {
    if (typeof first === 'number') {
      const width = first
      const height = second
      if (width === 0 || height === 0) {
        throw domException(R, 'IndexSizeError', 'The source width and height must be non-zero.')
      }
      if (width * height * 4 > 0x7fffffff) {
        throw domException(R, 'IndexSizeError', 'The requested image is too large.')
      }
      return createImageData(R, width, height, imageDataSettings(third as ImageDataSettings), undefined, newTarget)
    }
    const data = first as Uint8ClampedArray | Float16Array
    const settings = imageDataSettings(fourth)
    const float = Object.prototype.toString.call(data) === '[object Float16Array]'
    if (float !== (settings.pixelFormat === 'rgba-float16')) {
      throw domException(R, 'InvalidStateError', 'The data type does not match the pixel format.')
    }
    const length = data.length
    if (length === 0 || length % 4 !== 0) {
      throw domException(R, 'InvalidStateError', 'The data length must be a non-zero multiple of 4.')
    }
    const width = second
    if (width === 0 || (length / 4) % width !== 0) {
      throw domException(R, 'IndexSizeError', 'The data length is not a multiple of the width.')
    }
    const height = length / 4 / width
    if (typeof third === 'number' && third !== height) {
      throw domException(R, 'IndexSizeError', 'The height does not match the data length.')
    }
    return createImageData(R, width, height, settings, data, newTarget)
  },
  get_width: (_: Realm, self: Platform) => imageDataState(self).width,
  get_height: (_: Realm, self: Platform) => imageDataState(self).height,
  get_data: (_: Realm, self: Platform) => imageDataState(self).data,
  get_colorSpace: (_: Realm, self: Platform) => imageDataState(self).colorSpace,
  get_pixelFormat: (_: Realm, self: Platform) => imageDataState(self).pixelFormat,
}

function assertBitmapClean(R: Realm, state: BitmapState): void {
  if (!state.clean) {
    throw domException(R, 'DataCloneError', 'An ImageBitmap with cross-origin data cannot be cloned.')
  }
}

serializableInterfaces.set(IFACE.ImageBitmap, {
  serialize(R: Realm, value: Platform): BitmapState {
    const state = bitmapState(value)
    assertBitmapClean(R, state)
    return { ...state, handle: binding.imageClone(state.handle) }
  },
  deserialize(R: Realm, data: unknown): object {
    const { handle, width, height, clean } = data as BitmapState
    return createBitmap(R, handle, width, height, clean)
  },
  isDetached: (value: Platform) => bitmapState(value).handle === 0,
  transfer(R: Realm, value: Platform): BitmapState {
    const state = bitmapState(value)
    assertBitmapClean(R, state)
    const data = { ...state }
    state.handle = 0
    state.width = 0
    state.height = 0
    return data
  },
})

serializableInterfaces.set(IFACE.ImageData, {
  serialize(_: Realm, value: Platform, serialize: (value: unknown) => Serialized): object {
    const { width, height, data, colorSpace, pixelFormat } = imageDataState(value)
    return { width, height, colorSpace, pixelFormat, data: serialize(data) }
  },
  deserialize(R: Realm, record: unknown, deserialize: (serialized: Serialized) => unknown): object {
    const { width, height, data, ...settings } = record as Omit<ImageDataState, 'data'> & { data: Serialized }
    return createImageData(R, width, height, settings, deserialize(data) as Uint8ClampedArray)
  },
})

function setStyle(self: Platform, stroke: boolean, value: unknown): void {
  const state = contextState(self)
  const gradientImpl = implOf(value, IFACE.CanvasGradient)
  const patternImpl = implOf(value, IFACE.CanvasPattern)
  if (gradientImpl !== null) {
    binding.canvasSetGradient(state.handle, stroke, StateImpl.state(gradientImpl as GradientImpl).handle)
  } else if (patternImpl !== null) {
    const pattern = StateImpl.state(patternImpl as PatternImpl)
    if (!pattern.clean) {
      taint(state.handle)
    }
    binding.canvasSetPattern(state.handle, stroke, pattern.handle)
  } else {
    if (binding.canvasSetColor(state.handle, stroke, String(value), state.element)) {
      state.styles[stroke ? 'stroke' : 'fill'] = null
    }
    return
  }
  state.styles[stroke ? 'stroke' : 'fill'] = value as object
}

const getStyle = (self: Platform, stroke: boolean): unknown => {
  const state = contextState(self)
  return state.styles[stroke ? 'stroke' : 'fill'] ?? binding.canvasPaintColor(state.handle, stroke)
}

const numberAccessors = Object.fromEntries(
  Object.entries(NUMBER).flatMap(([name, index]) => [
    [
      `get_${name}`,
      (_: Realm, self: Platform) => {
        const value = binding.canvasNumber(handleOf(self), index)
        return name === 'imageSmoothingEnabled' ? value !== 0 : value
      },
    ],
    [
      `set_${name}`,
      (_: Realm, self: Platform, value: number | boolean) =>
        binding.canvasSetNumber(handleOf(self), index, typeof value === 'boolean' ? Number(value) : value),
    ],
  ]),
)

const stringAccessors = Object.fromEntries(
  Object.entries(STRING).flatMap(([name, index]) => [
    [`get_${name}`, (_: Realm, self: Platform) => binding.canvasString(handleOf(self), index)],
    [
      `set_${name}`,
      (_: Realm, self: Platform, value: string) =>
        binding.canvasSetString(handleOf(self), index, value, contextState(self).element),
    ],
  ]),
)

const TEXT_ENUMS: Partial<Record<keyof TextState, readonly string[]>> = {
  textAlign: ['start', 'end', 'left', 'right', 'center'],
  textBaseline: ['top', 'hanging', 'middle', 'alphabetic', 'ideographic', 'bottom'],
  direction: ['ltr', 'rtl', 'inherit'],
  fontKerning: ['auto', 'normal', 'none'],
  fontStretch: [
    'ultra-condensed',
    'extra-condensed',
    'condensed',
    'semi-condensed',
    'normal',
    'semi-expanded',
    'expanded',
    'extra-expanded',
    'ultra-expanded',
  ],
  fontVariantCaps: [
    'normal',
    'small-caps',
    'all-small-caps',
    'petite-caps',
    'all-petite-caps',
    'unicase',
    'titling-caps',
  ],
  textRendering: ['auto', 'optimizeSpeed', 'optimizeLegibility', 'geometricPrecision'],
}

const textAccessors = Object.fromEntries(
  (Object.keys(defaultText()) as (keyof TextState)[])
    .filter((name) => name !== 'font')
    .flatMap((name) => [
      [`get_${name}`, (_: Realm, self: Platform) => contextState(self).styles.text[name]],
      [
        `set_${name}`,
        (_: Realm, self: Platform, value: string) => {
          const allowed = TEXT_ENUMS[name]
          if (allowed !== undefined && !allowed.includes(value)) {
            return
          }
          if (name === 'letterSpacing' || name === 'wordSpacing') {
            const state = contextState(self)
            const context = state.element === 0 ? state.realm.document : state.element
            const block = context === 0 ? null : binding.styleSet(context, 0, '', 'letter-spacing', value, false)
            const normalized = block === null ? '' : binding.styleValue(context, block, 'letter-spacing')
            if (normalized !== '' && normalized !== 'normal' && !/^(inherit|initial|unset|revert)/.test(normalized)) {
              state.styles.text[name] = normalized
            }
            return
          }
          contextState(self).styles.text[name] = value
        },
      ],
    ]),
)

function filterLength(token: string): number | null {
  return /^[+-]?0+(\.0*)?$/.test(token) ? 0 : resolveSize(token, 10)
}

function splitTopLevel(value: string): string[] {
  const tokens: string[] = []
  let depth = 0
  let current = ''
  for (const character of value) {
    depth += character === '(' ? 1 : character === ')' ? -1 : 0
    if (depth === 0 && /\s/.test(character)) {
      if (current !== '') {
        tokens.push(current)
      }
      current = ''
    } else {
      current += character
    }
  }
  return current === '' ? tokens : [...tokens, current]
}

interface CompiledFilter {
  ops: number[]
  colors: string[]
}

class CanvasFilterImpl extends StateImpl<CompiledFilter> {}

const LUMA = [0.2126, 0.7152, 0.0722]

const colorMatrix = (rows: number[][]): number[] => [...rows.flatMap((row) => [...row, 0, 0]), 0, 0, 0, 1, 0]

function grayscaleMatrix(amount: number): number[] {
  const s = 1 - Math.min(amount, 1)
  return colorMatrix([
    [LUMA[0] + 0.7874 * s, LUMA[1] - LUMA[1] * s, LUMA[2] - LUMA[2] * s],
    [LUMA[0] - LUMA[0] * s, LUMA[1] + 0.2848 * s, LUMA[2] - LUMA[2] * s],
    [LUMA[0] - LUMA[0] * s, LUMA[1] - LUMA[1] * s, LUMA[2] + 0.9278 * s],
  ])
}

function sepiaMatrix(amount: number): number[] {
  const s = 1 - Math.min(amount, 1)
  return colorMatrix([
    [0.393 + 0.607 * s, 0.769 - 0.769 * s, 0.189 - 0.189 * s],
    [0.349 - 0.349 * s, 0.686 + 0.314 * s, 0.168 - 0.168 * s],
    [0.272 - 0.272 * s, 0.534 - 0.534 * s, 0.131 + 0.869 * s],
  ])
}

function saturateMatrix(s: number): number[] {
  return colorMatrix([
    [0.213 + 0.787 * s, 0.715 - 0.715 * s, 0.072 - 0.072 * s],
    [0.213 - 0.213 * s, 0.715 + 0.285 * s, 0.072 - 0.072 * s],
    [0.213 - 0.213 * s, 0.715 - 0.715 * s, 0.072 + 0.928 * s],
  ])
}

function hueRotateMatrix(degrees: number): number[] {
  const cos = Math.cos((degrees * Math.PI) / 180)
  const sin = Math.sin((degrees * Math.PI) / 180)
  return colorMatrix([
    [0.213 + cos * 0.787 - sin * 0.213, 0.715 - cos * 0.715 - sin * 0.715, 0.072 - cos * 0.072 + sin * 0.928],
    [0.213 - cos * 0.213 + sin * 0.143, 0.715 + cos * 0.285 + sin * 0.14, 0.072 - cos * 0.072 - sin * 0.283],
    [0.213 - cos * 0.213 - sin * 0.787, 0.715 - cos * 0.715 + sin * 0.715, 0.072 + cos * 0.928 + sin * 0.072],
  ])
}

const LUMINANCE_TO_ALPHA = [...Array(15).fill(0), 0.2125, 0.7154, 0.0721, 0, 0]

const NO_TRANSFER = [0]
const linearTransfer = (slope: number, intercept: number): number[] => [4, slope, intercept]
const tableTransfer = (values: number[]): number[] => [2, values.length, ...values]
const rgbTransfer = (transfer: number[]): number[] => [4, ...transfer, ...transfer, ...transfer, ...NO_TRANSFER]

function filterAmount(argument: string, fallback: number): number | null {
  if (argument === '') {
    return fallback
  }
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(%?)$/i.exec(argument)
  return match === null ? null : Number(match[1]) / (match[2] === '' ? 1 : 100)
}

const ANGLE_UNITS: Record<string, number> = { deg: 1, rad: 180 / Math.PI, grad: 0.9, turn: 360, '': 1 }

function filterAngle(argument: string): number | null {
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(deg|rad|grad|turn)?$/i.exec(argument === '' ? '0' : argument)
  if (match === null || (match[2] === undefined && Number(match[1]) !== 0)) {
    return null
  }
  return Number(match[1]) * ANGLE_UNITS[(match[2] ?? '').toLowerCase()]
}

function cssFilterFunction(name: string, argument: string, filter: CompiledFilter): boolean {
  const amount = (fallback: number) => filterAmount(argument, fallback)
  switch (name) {
    case 'blur': {
      const radius = argument === '' ? 0 : filterLength(argument)
      return radius !== null && filter.ops.push(1, radius) > 0
    }
    case 'drop-shadow': {
      const lengths: number[] = []
      const color: string[] = []
      for (const token of splitTopLevel(argument)) {
        const length = filterLength(token)
        if (length === null) {
          color.push(token)
        } else {
          lengths.push(length)
        }
      }
      if (lengths.length < 2) {
        return false
      }
      filter.colors.push(color.length === 0 ? 'currentcolor' : color.join(' '))
      filter.ops.push(2, lengths[0], lengths[1], (lengths[2] ?? 0) / 2, filter.colors.length - 1, 1)
      return true
    }
    case 'hue-rotate': {
      const angle = filterAngle(argument)
      return angle !== null && filter.ops.push(3, ...hueRotateMatrix(angle)) > 0
    }
    default: {
      const value = amount(1)
      if (value === null) {
        return false
      }
      const clamped = Math.min(value, 1)
      const ops: Record<string, number[]> = {
        grayscale: [3, ...grayscaleMatrix(value)],
        sepia: [3, ...sepiaMatrix(value)],
        saturate: [3, ...saturateMatrix(value)],
        brightness: rgbTransfer(linearTransfer(value, 0)),
        contrast: rgbTransfer(linearTransfer(value, 0.5 - 0.5 * value)),
        invert: rgbTransfer(tableTransfer([clamped, 1 - clamped])),
        opacity: [4, ...NO_TRANSFER, ...NO_TRANSFER, ...NO_TRANSFER, ...tableTransfer([0, clamped])],
      }
      const compiled = ops[name]
      return compiled !== undefined && filter.ops.push(...compiled) > 0
    }
  }
}

function cssFilter(value: string): CompiledFilter {
  const filter: CompiledFilter = { ops: [], colors: [] }
  if (/^none$/i.test(value)) {
    return filter
  }
  for (const token of splitTopLevel(value)) {
    const match = /^([a-z-]+)\((.*)\)$/is.exec(token)
    if (match === null || !cssFilterFunction(match[1].toLowerCase(), match[2].trim(), filter)) {
      return { ops: [], colors: [] }
    }
  }
  return filter
}

function finiteNumber(R: Realm, value: unknown, name: string): number {
  const number = Number(value)
  if (!Number.isFinite(number)) {
    throw typeError(R, `The ${name} of a filter must be a finite number.`)
  }
  return number
}

function numberSequence(R: Realm, value: unknown, name: string): number[] {
  if (
    typeof value !== 'object' ||
    value === null ||
    typeof (value as Iterable<unknown>)[Symbol.iterator] !== 'function'
  ) {
    throw typeError(R, `The ${name} of a filter must be a sequence.`)
  }
  return Array.from(value as Iterable<unknown>, (item) => finiteNumber(R, item, name))
}

function numberPair(R: Realm, value: unknown, name: string): [number, number] {
  if (!Array.isArray(value)) {
    const number = finiteNumber(R, value, name)
    return [number, number]
  }
  if (value.length > 2) {
    throw typeError(R, `The ${name} of a filter takes at most two numbers.`)
  }
  const [x = 0, y = x] = value.map((item) => finiteNumber(R, item, name))
  return [x, y]
}

function filterEnum(R: Realm, value: unknown, values: string[], name: string): string {
  const text = String(value)
  if (!values.includes(text)) {
    throw typeError(R, `'${text}' is not a valid ${name}.`)
  }
  return text
}

type FilterDictionary = Record<string, unknown>

const option = <T>(dictionary: FilterDictionary, key: string, convert: (value: unknown) => T, fallback: T): T =>
  key in dictionary ? convert(dictionary[key]) : fallback

function transferFunction(R: Realm, value: unknown): number[] {
  if (value === undefined) {
    return NO_TRANSFER
  }
  const dictionary = (value ?? {}) as FilterDictionary
  const number = (key: string, fallback: number) =>
    option(dictionary, key, (item) => finiteNumber(R, item, key), fallback)
  const type = filterEnum(R, dictionary.type, ['identity', 'table', 'discrete', 'linear', 'gamma'], 'transfer type')
  const table = () => option(dictionary, 'tableValues', (item) => numberSequence(R, item, 'tableValues'), [])
  switch (type) {
    case 'table':
      return tableTransfer(table())
    case 'discrete': {
      const values = table()
      return [3, values.length, ...values]
    }
    case 'linear':
      return linearTransfer(number('slope', 1), number('intercept', 0))
    case 'gamma':
      return [5, number('amplitude', 1), number('exponent', 1), number('offset', 0)]
    default:
      return [1]
  }
}

function filterPrimitive(R: Realm, primitive: FilterDictionary, filter: CompiledFilter): void {
  const number = (key: string, fallback: number) =>
    option(primitive, key, (item) => finiteNumber(R, item, key), fallback)
  switch (primitive.name) {
    case 'gaussianBlur': {
      if (!('stdDeviation' in primitive)) {
        throw typeError(R, 'gaussianBlur needs a stdDeviation.')
      }
      const [x, y] = numberPair(R, primitive.stdDeviation, 'stdDeviation')
      filter.ops.push(1, Math.max(x, y, 0))
      return
    }
    case 'dropShadow': {
      const [x, y] = option(primitive, 'stdDeviation', (item) => numberPair(R, item, 'stdDeviation'), [2, 2])
      const color = option(
        primitive,
        'floodColor',
        (item) => {
          if (typeof item !== 'string' || !binding.cssSupportsDeclaration('color', item)) {
            throw typeError(R, 'floodColor must be a CSS color.')
          }
          return item
        },
        'black',
      )
      filter.colors.push(color)
      const [dx, dy, opacity] = [number('dx', 2), number('dy', 2), number('floodOpacity', 1)]
      filter.ops.push(2, dx, dy, Math.max(x, y, 0), filter.colors.length - 1, opacity)
      return
    }
    case 'colorMatrix': {
      const type = option(
        primitive,
        'type',
        (item) => filterEnum(R, item, ['matrix', 'saturate', 'hueRotate', 'luminanceToAlpha'], 'colorMatrix type'),
        'matrix',
      )
      if (type === 'luminanceToAlpha') {
        filter.ops.push(3, ...LUMINANCE_TO_ALPHA)
      } else if (type === 'matrix') {
        const values = numberSequence(R, primitive.values, 'values')
        if (values.length !== 20) {
          throw typeError(R, 'A colorMatrix needs 20 values.')
        }
        filter.ops.push(3, ...values)
      } else {
        const value = finiteNumber(R, primitive.values, 'values')
        filter.ops.push(3, ...(type === 'saturate' ? saturateMatrix(value) : hueRotateMatrix(value)))
      }
      return
    }
    case 'componentTransfer':
      filter.ops.push(4, ...['funcR', 'funcG', 'funcB', 'funcA'].flatMap((key) => transferFunction(R, primitive[key])))
      return
    case 'convolveMatrix': {
      const matrix = primitive.kernelMatrix
      if (typeof matrix !== 'object' || matrix === null || !(Symbol.iterator in matrix)) {
        throw typeError(R, 'kernelMatrix must be a sequence of sequences.')
      }
      const kernel = Array.from(matrix as Iterable<unknown>, (row) => numberSequence(R, row, 'kernelMatrix'))
      const width = kernel[0]?.length ?? 0
      if (kernel.length === 0 || kernel.some((row) => row.length !== width) || (width === 0 && kernel.length > 1)) {
        throw typeError(R, 'kernelMatrix must be a non-empty rectangular matrix.')
      }
      const values = kernel.flat()
      const sum = values.reduce((total, value) => total + value, 0)
      const divisor = number('divisor', sum === 0 ? 1 : sum)
      const preserve = option(primitive, 'preserveAlpha', Boolean, false)
      if (width !== 0 && width === kernel.length) {
        filter.ops.push(5, width, divisor, number('bias', 0), preserve ? 1 : 0, ...values)
      }
      return
    }
    case 'turbulence': {
      const [x, y] = option(primitive, 'baseFrequency', (item) => numberPair(R, item, 'baseFrequency'), [0, 0])
      const octaves = number('numOctaves', 1)
      if (x < 0 || y < 0 || octaves < 0) {
        throw typeError(R, 'turbulence takes non-negative frequencies and octaves.')
      }
      number('seed', 0)
      option(primitive, 'stitchTiles', (item) => filterEnum(R, item, ['stitch', 'noStitch'], 'stitchTiles'), '')
      option(primitive, 'type', (item) => filterEnum(R, item, ['fractalNoise', 'turbulence'], 'turbulence type'), '')
      return
    }
  }
}

export function compileCanvasFilter(R: Realm, input: unknown): CompiledFilter {
  const filter: CompiledFilter = { ops: [], colors: [] }
  const primitives = Array.isArray(input) ? input : [input]
  for (const primitive of primitives) {
    if (typeof primitive !== 'object' || primitive === null) {
      throw typeError(R, 'A filter primitive must be an object.')
    }
    filterPrimitive(R, primitive as FilterDictionary, filter)
  }
  return filter
}

const CanvasFilter = {
  construct: (R: Realm, newTarget: Function, init: unknown = {}) =>
    create(R, IFACE.CanvasFilter, CanvasFilterImpl, [compileCanvasFilter(R, init)], newTarget),
}

function applyFilter(self: Platform, filter: CompiledFilter): void {
  const state = contextState(self)
  binding.canvasSetFilter(state.handle, new Float64Array(filter.ops), filter.colors, state.element)
}

function setFilter(self: Platform, value: unknown): void {
  const object = implOf(value, IFACE.CanvasFilter)
  const state = contextState(self)
  if (object !== null) {
    state.styles.filter = value as object
    applyFilter(self, StateImpl.state(object as CanvasFilterImpl))
    return
  }
  const text = String(value)
  const trimmed = text.trim()
  if (
    trimmed === '' ||
    /^(inherit|initial|unset|revert|revert-layer)$/i.test(trimmed) ||
    !binding.cssSupportsDeclaration('filter', text)
  ) {
    return
  }
  state.styles.filter = text
  applyFilter(self, cssFilter(trimmed))
}

function normalizeRect(x: number, y: number, width: number, height: number): [number, number, number, number] {
  return [width < 0 ? x + width : x, height < 0 ? y + height : y, Math.abs(width), Math.abs(height)]
}

function fillRule(value: unknown): number {
  return value === 'evenodd' ? 1 : 0
}

const LENGTH_UNITS: Record<string, number> = {
  px: 1,
  pt: 4 / 3,
  pc: 16,
  in: 96,
  cm: 96 / 2.54,
  mm: 96 / 25.4,
  q: 96 / 101.6,
}

const SIZE_KEYWORDS: Record<string, number> = {
  'xx-small': 9,
  'x-small': 10,
  small: 13,
  medium: 16,
  large: 18,
  'x-large': 24,
  'xx-large': 32,
  'xxx-large': 48,
}

const STRETCH_KEYWORDS: Record<string, number> = {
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

interface ResolvedFont {
  family: string
  size: number
  weight: number
  style: number
  stretch: number
  serialized: string
}

function baseFontSize(element: number): number {
  if (element === 0 || (read(element, KIND) & CONNECTED) === 0) {
    return 10
  }
  const computed = binding.computedValue(element, 'font-size', undefined)
  const parsed = computed === null || computed === undefined ? Number.NaN : Number.parseFloat(computed)
  return Number.isFinite(parsed) ? parsed : 10
}

function baseLineHeight(element: number, size: number): number {
  if (element === 0 || (read(element, KIND) & CONNECTED) === 0) {
    return size * 1.2
  }
  const parsed = Number.parseFloat(binding.computedValue(element, 'line-height', undefined) ?? '')
  return Number.isFinite(parsed) ? parsed : size * 1.2
}

function resolveSize(value: string, base: number, lineHeight = base * 1.2): number | null {
  const keyword = SIZE_KEYWORDS[value]
  if (keyword !== undefined) {
    return keyword
  }
  if (value === 'smaller') {
    return base / 1.2
  }
  if (value === 'larger') {
    return base * 1.2
  }
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)([a-z%]*)$/i.exec(value)
  if (match === null) {
    return null
  }
  const number = Number(match[1])
  const unit = match[2].toLowerCase()
  if (unit === '%') {
    return (number / 100) * base
  }
  if (unit === 'em') {
    return number * base
  }
  if (unit === 'ex' || unit === 'ch') {
    return number * base * 0.5
  }
  if (unit === 'rem') {
    return number * 16
  }
  if (unit === 'lh') {
    return number * lineHeight
  }
  if (unit === 'rlh') {
    return number * 16 * 1.2
  }
  const factor = LENGTH_UNITS[unit]
  return factor === undefined ? null : number * factor
}

function resolveFont(context: number, element: number, value: string): ResolvedFont | null {
  if (/^\s*(inherit|initial|unset|revert|revert-layer)\s*$/i.test(value)) {
    return null
  }
  const block = binding.styleSet(context, 0, '', 'font', value, false)
  if (block === null) {
    return null
  }
  const longhand = (name: string): string => binding.styleValue(context, block, name)
  const base = baseFontSize(element)
  const size = resolveSize(longhand('font-size'), base, baseLineHeight(element, base))
  if (size === null || !Number.isFinite(size)) {
    return null
  }
  const family = longhand('font-family')
  const weightText = longhand('font-weight')
  const weight =
    weightText === 'bold' || weightText === 'bolder'
      ? 700
      : weightText === 'lighter'
        ? 100
        : weightText === 'normal' || weightText === ''
          ? 400
          : Number(weightText)
  const styleText = longhand('font-style')
  const style = styleText === 'italic' ? 1 : styleText.startsWith('oblique') ? 2 : 0
  const stretchText = longhand('font-stretch')
  const stretch = STRETCH_KEYWORDS[stretchText] ?? (Number.parseFloat(stretchText) || 100)
  const caps = longhand('font-variant-caps')
  const parts = [
    style === 0 ? '' : styleText,
    caps === 'normal' || caps === '' ? '' : caps,
    weight === 400 ? '' : weightText,
    stretchText === 'normal' || stretchText === '' || stretchText === '100%' ? '' : stretchText,
    `${Number(size.toFixed(6))}px`,
    family,
  ]
  return { family, size, weight, style, stretch, serialized: parts.filter((part) => part !== '').join(' ') }
}

const fontCache = new Map<string, ResolvedFont | null>()

function currentFont(R: Realm, state: ContextState): ResolvedFont {
  const key = `${state.element}\u0000${state.styles.text.font}`
  let font = fontCache.get(key)
  if (font === undefined) {
    font = resolveFont(state.element === 0 ? R.document : state.element, state.element, state.styles.text.font)
    if (fontCache.size > 256) {
      fontCache.clear()
    }
    fontCache.set(key, font)
  }
  return font ?? { family: 'sans-serif', size: 10, weight: 400, style: 0, stretch: 100, serialized: '10px sans-serif' }
}

const ALIGN = ['start', 'end', 'left', 'right', 'center']
const BASELINE = ['top', 'hanging', 'middle', 'alphabetic', 'ideographic', 'bottom']

function spacing(value: string, size: number): number {
  const parsed = resolveSize(value, size)
  return parsed ?? 0
}

function textValues(R: Realm, state: ContextState): { family: string; values: Float64Array } {
  if (R.document !== 0) {
    syncFontFaces(R.document)
  }
  const font = currentFont(R, state)
  const text = state.styles.text
  let rtl = text.direction === 'rtl'
  if (text.direction === 'inherit' && state.element !== 0) {
    rtl = binding.computedValue(state.element, 'direction', undefined) === 'rtl'
  }
  return {
    family: font.family,
    values: new Float64Array([
      font.size,
      font.weight,
      font.style,
      font.stretch,
      ALIGN.indexOf(text.textAlign),
      BASELINE.indexOf(text.textBaseline),
      rtl ? 1 : 0,
      spacing(text.letterSpacing, font.size),
      spacing(text.wordSpacing, font.size),
      text.fontKerning === 'none' ? 1 : 0,
      fontSet(R.fonts),
    ]),
  }
}

interface MetricsState {
  values: number[]
  text: string
  family: string
  settings: Float64Array
}

interface ClusterState {
  metrics: MetricsState
  start: number
  end: number
  x: number
  y: number
  align: string
  baseline: string
}

class TextMetricsImpl extends StateImpl<MetricsState> {}
class TextClusterImpl extends StateImpl<ClusterState> {}

const METRICS = [
  'width',
  'actualBoundingBoxLeft',
  'actualBoundingBoxRight',
  'actualBoundingBoxAscent',
  'actualBoundingBoxDescent',
  'fontBoundingBoxAscent',
  'fontBoundingBoxDescent',
  'emHeightAscent',
  'emHeightDescent',
  'hangingBaseline',
  'alphabeticBaseline',
  'ideographicBaseline',
]

interface ClusterOptions {
  align?: string
  baseline?: string
  x?: number
  y?: number
}

const metricsState = (self: Platform): MetricsState => StateImpl.state(self as TextMetricsImpl)

const queryText = (state: MetricsState, kind: number, first: number, second = 0): Float64Array | number[] =>
  binding.canvasQueryText(state.text, state.family, state.settings, kind, first, second)

function checkIndices(R: Realm, state: MetricsState, start: number, end: number, limit: number): void {
  if (start > limit || end > state.text.length) {
    throw domException(R, 'IndexSizeError', 'The index is outside the text.')
  }
}

function baselineOffset(state: MetricsState, baseline: string): number {
  const ascent = state.values[5] - state.values[10]
  const descent = state.values[6] + state.values[10]
  switch (baseline) {
    case 'top':
      return ascent
    case 'hanging':
      return ascent * 0.8
    case 'middle':
      return (ascent - descent) / 2
    case 'ideographic':
    case 'bottom':
      return -descent
    default:
      return 0
  }
}

function alignFraction(align: string, rtl: boolean): number {
  if (align === 'center') {
    return 0.5
  }
  const right = align === 'right' || (align === 'end' && !rtl) || (align === 'start' && rtl)
  return right ? 1 : 0
}

const TextMetrics = {
  ...Object.fromEntries(
    METRICS.map((name, index) => [`get_${name}`, (_: Realm, self: Platform) => metricsState(self).values[index]]),
  ),
  getIndexFromOffset: (_: Realm, self: Platform, offset: number) => queryText(metricsState(self), 0, offset)[0],
  getSelectionRects(R: Realm, self: Platform, start: number, end: number): object[] {
    const state = metricsState(self)
    checkIndices(R, state, start, end, state.text.length)
    const values = queryText(state, 1, Math.min(start, end), end)
    const rects: object[] = []
    for (let index = 0; index + 3 < values.length; index += 4) {
      rects.push(rect(R, values[index], values[index + 1], values[index + 2], values[index + 3], IFACE.DOMRectReadOnly))
    }
    return rects
  },
  getActualBoundingBox(R: Realm, self: Platform, start: number, end: number): object {
    const state = metricsState(self)
    checkIndices(R, state, start, end, state.text.length - 1)
    const [x, y, width, height] = queryText(state, 2, start, end)
    return rect(R, x, y, width, height, IFACE.DOMRectReadOnly)
  },
  getTextClusters(R: Realm, self: Platform, ...args: unknown[]): object[] {
    const state = metricsState(self)
    const ranged = typeof args[0] === 'number'
    const [start, end] = ranged ? (args as number[]) : [0, state.text.length]
    const options = ((ranged ? args[2] : args[0]) ?? {}) as ClusterOptions
    checkIndices(R, state, start, end, state.text.length - 1)
    const align = options.align ?? ALIGN[state.settings[4]]
    const baseline = options.baseline ?? BASELINE[state.settings[5]]
    const rtl = state.settings[6] === 1
    const y = -state.values[10] - baselineOffset(state, baseline) + (options.y ?? 0)
    const values = queryText(state, 3, start, end)
    const clusters: object[] = []
    for (let index = 0; index + 3 < values.length; index += 4) {
      const x = values[index + 2] + values[index + 3] * alignFraction(align, rtl) + (options.x ?? 0)
      clusters.push(
        create(R, IFACE.TextCluster, TextClusterImpl, [
          { metrics: state, start: values[index], end: values[index + 1], x, y, align, baseline },
        ]),
      )
    }
    return clusters
  },
}

const clusterState = (self: Platform): ClusterState => StateImpl.state(self as TextClusterImpl)

const TextCluster = Object.fromEntries(
  (['x', 'y', 'start', 'end', 'align', 'baseline'] as const).map((name) => [
    `get_${name}`,
    (_: Realm, self: Platform) => clusterState(self)[name],
  ]),
)

function drawCluster(
  self: Platform,
  cluster: object,
  x: number,
  y: number,
  options: ClusterOptions,
  stroke: boolean,
): void {
  const state = clusterState(Platform.unwrap(cluster)!)
  const settings = new Float64Array(13)
  settings.set(state.metrics.settings.subarray(0, 11))
  settings[4] = ALIGN.indexOf(options.align ?? state.align)
  settings[5] = BASELINE.indexOf(options.baseline ?? state.baseline)
  settings[11] = state.start
  settings[12] = state.end
  const position = new Float64Array([x + (options.x ?? state.x), y + (options.y ?? state.y), Number.NaN])
  binding.canvasFillText(
    contextState(self).handle,
    state.metrics.text,
    position,
    state.metrics.family,
    settings,
    stroke,
  )
}

function drawText(
  R: Realm,
  self: Platform,
  text: string,
  x: number,
  y: number,
  maxWidth: number | undefined,
  stroke: boolean,
): void {
  if (maxWidth !== undefined && !(maxWidth > 0)) {
    return
  }
  const state = contextState(self)
  const { family, values } = textValues(R, state)
  binding.canvasFillText(state.handle, text, new Float64Array([x, y, maxWidth ?? Number.NaN]), family, values, stroke)
}

const CanvasRenderingContext2D = {
  get_canvas: (_: Realm, self: Platform) => contextState(self).canvas,
  getContextAttributes(_: Realm, self: Platform): ContextSettings {
    const settings = contextState(self).settings
    return { ...settings, toneMapping: { ...settings.toneMapping } }
  },
  isContextLost: () => false,
  save(_: Realm, self: Platform): void {
    const state = contextState(self)
    state.stack.push({ ...state.styles, text: { ...state.styles.text } })
    binding.canvasSave(state.handle)
  },
  restore(R: Realm, self: Platform): void {
    const state = contextState(self)
    if (state.layers.at(-1) === state.stack.length) {
      throw domException(R, 'InvalidStateError', 'restore() cannot close a layer; call endLayer().')
    }
    const saved = state.stack.pop()
    if (saved !== undefined) {
      state.styles = saved
    }
    binding.canvasRestore(state.handle)
  },
  reset(_: Realm, self: Platform): void {
    const state = contextState(self)
    clearStack(state)
    binding.canvasReset(state.handle)
  },
  beginLayer(R: Realm, self: Platform, options: { filter?: unknown } = {}): void {
    const state = contextState(self)
    const input = options.filter
    const filter =
      input === null || input === undefined
        ? { ops: [], colors: [] }
        : typeof input === 'string'
          ? cssFilter(input.trim())
          : compileCanvasFilter(R, input)
    state.stack.push({ ...state.styles, text: { ...state.styles.text } })
    state.layers.push(state.stack.length)
    state.styles.filter = 'none'
    openLayers.add(state.handle)
    binding.canvasBeginLayer(state.handle, new Float64Array(filter.ops), filter.colors, state.element)
  },
  endLayer(R: Realm, self: Platform): void {
    const state = contextState(self)
    if (state.layers.length === 0 || state.layers.at(-1) !== state.stack.length) {
      throw domException(R, 'InvalidStateError', 'There is no layer to end at the top of the state stack.')
    }
    state.layers.pop()
    state.styles = state.stack.pop()!
    if (state.layers.length === 0) {
      openLayers.delete(state.handle)
    }
    binding.canvasEndLayer(state.handle)
  },
  scale(_: Realm, self: Platform, x: number, y: number): void {
    if (finite(x, y)) {
      binding.canvasTransform(handleOf(self), x, 0, 0, y, 0, 0)
    }
  },
  rotate(_: Realm, self: Platform, angle: number): void {
    if (finite(angle)) {
      const cos = Math.cos(angle)
      const sin = Math.sin(angle)
      binding.canvasTransform(handleOf(self), cos, sin, -sin, cos, 0, 0)
    }
  },
  translate(_: Realm, self: Platform, x: number, y: number): void {
    if (finite(x, y)) {
      binding.canvasTransform(handleOf(self), 1, 0, 0, 1, x, y)
    }
  },
  transform(_: Realm, self: Platform, a: number, b: number, c: number, d: number, e: number, f: number): void {
    binding.canvasTransform(handleOf(self), a, b, c, d, e, f)
  },
  setTransform(R: Realm, self: Platform, ...args: unknown[]): void {
    if (args.length >= 6) {
      const [a, b, c, d, e, f] = args as number[]
      binding.canvasSetTransform(handleOf(self), a, b, c, d, e, f)
      return
    }
    const matrix = matrixArray(R, args[0] as MatrixInit | undefined)
    if (matrix !== null) {
      binding.canvasSetTransform(handleOf(self), matrix[0], matrix[1], matrix[2], matrix[3], matrix[4], matrix[5])
    }
  },
  getTransform(R: Realm, self: Platform): object {
    const values = new Float64Array(6)
    binding.canvasGetTransform(handleOf(self), values)
    return createMatrix(R, { m: from2D(values[0], values[1], values[2], values[3], values[4], values[5]), is2D: true })
  },
  resetTransform: (_: Realm, self: Platform) => binding.canvasSetTransform(handleOf(self), 1, 0, 0, 1, 0, 0),
  ...numberAccessors,
  ...stringAccessors,
  ...textAccessors,
  get_filter: (_: Realm, self: Platform) => contextState(self).styles.filter,
  set_filter: (_: Realm, self: Platform, value: unknown) => setFilter(self, value),
  get_font: (R: Realm, self: Platform) => currentFont(R, contextState(self)).serialized,
  set_font(R: Realm, self: Platform, value: string): void {
    const state = contextState(self)
    const font = resolveFont(state.element === 0 ? R.document : state.element, state.element, value)
    if (font !== null) {
      state.styles.text.font = font.serialized
    }
  },
  fillText: (R: Realm, self: Platform, text: string, x: number, y: number, maxWidth?: number) =>
    drawText(R, self, text, x, y, maxWidth, false),
  strokeText: (R: Realm, self: Platform, text: string, x: number, y: number, maxWidth?: number) =>
    drawText(R, self, text, x, y, maxWidth, true),
  measureText(R: Realm, self: Platform, text: string): object {
    const { family, values } = textValues(R, contextState(self))
    return create(R, IFACE.TextMetrics, TextMetricsImpl, [
      { values: binding.canvasMeasureText(text, family, values), text, family, settings: values },
    ])
  },
  fillTextCluster: (_: Realm, self: Platform, cluster: object, x: number, y: number, options: ClusterOptions) =>
    drawCluster(self, cluster, x, y, options, false),
  strokeTextCluster: (_: Realm, self: Platform, cluster: object, x: number, y: number, options: ClusterOptions) =>
    drawCluster(self, cluster, x, y, options, true),
  get_fillStyle: (_: Realm, self: Platform) => getStyle(self, false),
  set_fillStyle: (_: Realm, self: Platform, value: unknown) => setStyle(self, false, value),
  get_strokeStyle: (_: Realm, self: Platform) => getStyle(self, true),
  set_strokeStyle: (_: Realm, self: Platform, value: unknown) => setStyle(self, true, value),
  createLinearGradient: (R: Realm, _: Platform, x0: number, y0: number, x1: number, y1: number) =>
    gradient(R, 0, [x0, y0, x1, y1]),
  createRadialGradient(
    R: Realm,
    _: Platform,
    x0: number,
    y0: number,
    r0: number,
    x1: number,
    y1: number,
    r1: number,
  ): object {
    if (r0 < 0 || r1 < 0) {
      throw domException(R, 'IndexSizeError', 'The radius provided is negative.')
    }
    return gradient(R, 1, [x0, y0, r0, x1, y1, r1])
  },
  createConicGradient: (R: Realm, _: Platform, angle: number, x: number, y: number) => gradient(R, 2, [angle, x, y]),
  createPattern(R: Realm, _: Platform, image: unknown, repetition: string | null): object | null {
    const mode = repetition === null || repetition === '' ? 'repeat' : repetition
    if (!['repeat', 'repeat-x', 'repeat-y', 'no-repeat'].includes(mode)) {
      throw domException(R, 'SyntaxError', `'${mode}' is not a valid repetition.`)
    }
    const pattern = withImage(R, image, (source) => ({
      handle: binding.patternCreate(source.handle, mode),
      clean: source.clean,
    }))
    if (pattern === undefined || pattern.handle === 0) {
      return null
    }
    const { handle } = pattern
    const object = create(R, IFACE.CanvasPattern, PatternImpl, [pattern])
    released.register(object, () => binding.patternRelease(handle))
    return object
  },
  getLineDash: (R: Realm, self: Platform) => R.intrinsics.Array.from(binding.canvasLineDash(handleOf(self))),
  setLineDash(_: Realm, self: Platform, segments: number[]): void {
    binding.canvasSetLineDash(handleOf(self), new Float64Array(segments))
  },
  beginPath: (_: Realm, self: Platform) => binding.canvasBeginPath(handleOf(self)),
  ...pathMethods(handleOf),
  fill(_: Realm, self: Platform, first?: unknown, second?: unknown): void {
    const path = pathTargetOf(first)
    binding.canvasFill(handleOf(self), path, fillRule(path === 0 ? first : second))
  },
  stroke(_: Realm, self: Platform, path?: unknown): void {
    binding.canvasStroke(handleOf(self), pathTargetOf(path))
  },
  clip(_: Realm, self: Platform, first?: unknown, second?: unknown): void {
    const path = pathTargetOf(first)
    binding.canvasClip(handleOf(self), path, fillRule(path === 0 ? first : second))
  },
  isPointInPath(_: Realm, self: Platform, ...args: unknown[]): boolean {
    const path = pathTargetOf(args[0])
    const [x, y, rule] = (path === 0 ? args : args.slice(1)) as [number, number, unknown]
    return binding.canvasIsPointInPath(handleOf(self), path, x, y, fillRule(rule))
  },
  isPointInStroke(_: Realm, self: Platform, ...args: unknown[]): boolean {
    const path = pathTargetOf(args[0])
    const [x, y] = (path === 0 ? args : args.slice(1)) as [number, number]
    return binding.canvasIsPointInStroke(handleOf(self), path, x, y)
  },
  drawFocusIfNeeded(_: Realm, self: Platform, first: unknown, second?: unknown): void {
    const state = contextState(self)
    const path = pathTargetOf(first)
    const target = Platform.unwrap((path === 0 ? first : second) as object)
    if (state.element === 0 || target === null || !NodeImpl.isNode(target)) {
      return
    }
    const id = NodeImpl.id(target as NodeImpl)
    if (documentState(ownerDocumentOf(id)).activeElement !== id) {
      return
    }
    let ancestor = parentOf(id)
    while (ancestor !== 0 && ancestor !== state.element) {
      ancestor = parentOf(ancestor)
    }
    if (ancestor === 0) {
      return
    }
    const handle = state.handle
    binding.canvasSave(handle)
    binding.canvasSetColor(handle, true, '#005fcc', 0)
    binding.canvasSetNumber(handle, NUMBER.lineWidth, 2)
    binding.canvasSetNumber(handle, NUMBER.globalAlpha, 1)
    binding.canvasSetNumber(handle, NUMBER.shadowBlur, 0)
    binding.canvasSetString(handle, STRING.shadowColor, 'transparent', 0)
    binding.canvasSetString(handle, STRING.globalCompositeOperation, 'source-over', 0)
    binding.canvasSetLineDash(handle, new Float64Array())
    binding.canvasStroke(handle, path)
    binding.canvasRestore(handle)
  },
  fillRect: (_: Realm, self: Platform, x: number, y: number, width: number, height: number) =>
    binding.canvasRect(handleOf(self), 0, x, y, width, height),
  strokeRect: (_: Realm, self: Platform, x: number, y: number, width: number, height: number) =>
    binding.canvasRect(handleOf(self), 1, x, y, width, height),
  clearRect: (_: Realm, self: Platform, x: number, y: number, width: number, height: number) =>
    binding.canvasRect(handleOf(self), 2, x, y, width, height),
  drawImage(R: Realm, self: Platform, image: unknown, ...values: number[]): void {
    withImage(R, image, (source) => {
      let [sx, sy, sw, sh, dx, dy, dw, dh] = [0, 0, source.width, source.height, 0, 0, source.width, source.height]
      if (values.length === 2) {
        ;[dx, dy] = values
      } else if (values.length === 4) {
        ;[dx, dy, dw, dh] = values
      } else {
        ;[sx, sy, sw, sh, dx, dy, dw, dh] = values
      }
      if (!finite(sx, sy, sw, sh, dx, dy, dw, dh) || sw === 0 || sh === 0) {
        return
      }
      ;[sx, sy, sw, sh] = normalizeRect(sx, sy, sw, sh)
      ;[dx, dy, dw, dh] = normalizeRect(dx, dy, dw, dh)
      if (!source.clean) {
        taint(handleOf(self))
      }
      binding.canvasDrawImage(handleOf(self), source.handle, new Float64Array([sx, sy, sw, sh, dx, dy, dw, dh]))
    })
  },
  createImageData(R: Realm, self: Platform, first: unknown, height?: number, settings: ImageDataSettings = {}): object {
    if (typeof first === 'number') {
      if (first === 0 || height === 0) {
        throw domException(R, 'IndexSizeError', 'The source width and height must be non-zero.')
      }
      const resolved = imageDataSettings(settings, contextState(self).settings.colorSpace)
      return createImageData(R, Math.abs(first), Math.abs(height!), resolved)
    }
    const source = imageDataState(Platform.unwrap(first as object)!)
    return createImageData(R, source.width, source.height, source)
  },
  getImageData(
    R: Realm,
    self: Platform,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    settings: ImageDataSettings = {},
  ): object {
    if (sw === 0 || sh === 0) {
      throw domException(R, 'IndexSizeError', 'The source width and height must be non-zero.')
    }
    assertOriginClean(R, handleOf(self))
    assertNoLayers(R, handleOf(self))
    const [x, y, width, height] = normalizeRect(sx, sy, sw, sh)
    const resolved = imageDataSettings(settings, contextState(self).settings.colorSpace)
    const imageData = createImageData(R, width, height, resolved)
    const state = imageDataState(Platform.unwrap(imageData)!)
    const space = colorSpaceIndex(resolved.colorSpace)
    if (isFloat16(state)) {
      const pixels = new Float32Array(state.data.length)
      binding.canvasGetImageDataF32(handleOf(self), x, y, pixels, width, space)
      state.data.set(pixels)
    } else {
      binding.canvasGetImageData(handleOf(self), x, y, state.data as Uint8ClampedArray, width, space)
    }
    return imageData
  },
  putImageData(
    R: Realm,
    self: Platform,
    imageData: object,
    dx: number,
    dy: number,
    dirtyX = 0,
    dirtyY = 0,
    dirtyWidth?: number,
    dirtyHeight?: number,
  ): void {
    const source = imageDataState(Platform.unwrap(imageData)!)
    assertNoLayers(R, handleOf(self))
    if (source.data.buffer.byteLength === 0 && source.data.length === 0) {
      throw domException(R, 'InvalidStateError', 'The image data has been detached.')
    }
    let [x, y, width, height] = [dirtyX, dirtyY, dirtyWidth ?? source.width, dirtyHeight ?? source.height]
    if (width < 0) {
      x += width
      width = -width
    }
    if (height < 0) {
      y += height
      height = -height
    }
    if (x < 0) {
      width += x
      x = 0
    }
    if (y < 0) {
      height += y
      y = 0
    }
    width = Math.min(width, source.width - x)
    height = Math.min(height, source.height - y)
    if (width <= 0 || height <= 0) {
      return
    }
    const rect = new Float64Array([dx, dy, x, y, width, height])
    const space = colorSpaceIndex(source.colorSpace)
    if (isFloat16(source)) {
      binding.canvasPutImageDataF32(handleOf(self), Float32Array.from(source.data), source.width, space, rect)
    } else {
      binding.canvasPutImageData(handleOf(self), source.data as Uint8ClampedArray, source.width, space, rect)
    }
  },
}

export const canvasImplementations = (): Record<string, Record<string, unknown>> => ({
  HTMLCanvasElement,
  CanvasRenderingContext2D,
  CanvasGradient,
  CanvasPattern,
  Path2D,
  ImageData,
  TextMetrics,
  TextCluster,
  CanvasFilter,
  OffscreenCanvas,
  OffscreenCanvasRenderingContext2D: CanvasRenderingContext2D,
  ImageBitmap,
  ImageBitmapRenderingContext,
})
