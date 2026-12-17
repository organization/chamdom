export interface RectState {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Viewport {
  innerWidth: number;
  innerHeight: number;
  scrollX: number;
  scrollY: number;
}

export interface Metrics {
  x: number;
  y: number;
  width: number;
  height: number;
  border: [number, number, number, number];
  padding: [number, number, number, number];
  margin: [number, number, number, number];
  scrollWidth: number;
  scrollHeight: number;
  scrollFromEnd: [boolean, boolean];
  inline: boolean;
}

export interface ScrollPosition {
  left: number;
  top: number;
}

export interface SmoothScroll {
  frame: number;
  to: ScrollPosition;
  done: ((interrupted: boolean) => void)[];
}

export interface ScrollPort {
  offset: [number, number];
  max: [number, number];
  client: [number, number];
  origin: [number, number, number, number];
  fromEnd: [boolean, boolean];
}

export interface PointInit {
  x?: number;
  y?: number;
  z?: number;
  w?: number;
}

export interface QuadInit {
  p1?: PointInit;
  p2?: PointInit;
  p3?: PointInit;
  p4?: PointInit;
}

export type BoxType = 'margin' | 'border' | 'padding' | 'content';

export interface ConvertOptions {
  fromBox?: BoxType;
  toBox?: BoxType;
}
