import type { Realm } from '../realm';

export interface TextState {
  font: string;
  textAlign: string;
  textBaseline: string;
  direction: string;
  letterSpacing: string;
  wordSpacing: string;
  fontKerning: string;
  fontStretch: string;
  fontVariantCaps: string;
  textRendering: string;
  lang: string;
}

export interface Styles {
  fill: object | null;
  stroke: object | null;
  filter: string | object;
  text: TextState;
}

export interface ContextSettings {
  alpha: boolean;
  colorSpace: string;
  colorType: string;
  desynchronized: boolean;
  willReadFrequently: boolean;
  toneMapping: { mode: string };
}

export interface ContextState {
  realm: Realm;
  handle: number;
  canvas: object;
  element: number;
  styles: Styles;
  stack: Styles[];
  layers: number[];
  settings: ContextSettings;
}

export interface ImageDataState {
  width: number;
  height: number;
  data: Uint8ClampedArray | Float16Array;
  colorSpace: string;
  pixelFormat: string;
}

export interface CanvasImageSource {
  handle: number;
  width: number;
  height: number;
  release: boolean;
  clean: boolean;
  decoded?: boolean;
}

export interface OffscreenState {
  width: number;
  height: number;
  context: object | null;
  handle: number;
  placeholder?: number;
}

export interface BitmapState {
  handle: number;
  width: number;
  height: number;
  clean: boolean;
}

export interface BitmapOptions {
  imageOrientation?: string;
  premultiplyAlpha?: string;
  colorSpaceConversion?: string;
  resizeWidth?: number;
  resizeHeight?: number;
  resizeQuality?: string;
}

export interface ImageDataSettings {
  colorSpace?: string;
  pixelFormat?: string;
}

export interface CompiledFilter {
  ops: number[];
  colors: string[];
}

export type FilterDictionary = Record<string, unknown>;

export interface ResolvedFont {
  family: string;
  size: number;
  weight: number;
  style: number;
  stretch: number;
  serialized: string;
}

export type FontLonghands = Record<'family' | 'size' | 'weight' | 'style' | 'stretch' | 'caps', string>;

export interface MetricsState {
  values: number[];
  text: string;
  family: string;
  settings: Float64Array;
}

export interface ClusterState {
  metrics: MetricsState;
  start: number;
  end: number;
  x: number;
  y: number;
  align: string;
  baseline: string;
}

export interface ClusterOptions {
  align?: string;
  baseline?: string;
  x?: number;
  y?: number;
}
