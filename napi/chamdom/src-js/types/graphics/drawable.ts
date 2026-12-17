import type { Realm } from '../realm';
import type { MatrixState } from './matrix';

export interface DrawableSnapshot {
  handle: number;
  width: number;
  height: number;
  fingerprint: number;
  canvases: number[];
}

export interface CanvasPaintState {
  realm: Realm;
  requested: boolean;
  snapshots: Map<number, DrawableSnapshot>;
  generations: Map<number, number>;
}

export interface ElementImageState {
  canvas: number;
  element: number;
  handle: number;
  width: number;
  height: number;
}

export interface Geometry {
  preserve: boolean;
  transform?: MatrixState;
  clip?: [number, number, number, number];
}

export interface GeometryUpdate {
  element: number;
  apply: () => void;
}

export interface PaintEvent {
  realm: Realm;
  canvas: number;
  changed: number[];
}
