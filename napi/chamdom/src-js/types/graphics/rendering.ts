import type { IntersectionObserverImpl, ResizeObserverImpl } from '../../impl/rendering';
import type { Callable } from '../common';
import type { ProgressState } from '../css/scroll-timelines';
import type { Realm } from '../realm';

export interface ResizeObservation {
  target: number;
  keep: object | undefined;
  box: string;
  inline: number;
  block: number;
}

export interface ResizeState {
  realm: Realm;
  callback: Callable;
  observations: Map<number, ResizeObservation>;
  active: ResizeObservation[];
  skipped: boolean;
}

export interface IntersectionTarget {
  keep: object | undefined;
  index: number;
  intersecting: boolean;
}

export interface IntersectionState {
  realm: Realm;
  callback: Callable;
  root: object | null;
  margin: string[];
  scrollMargin: string[];
  thresholds: readonly number[];
  targets: Map<number, IntersectionTarget>;
  queue: object[];
}

export interface Rendering {
  scheduled: boolean;
  frames: Map<number, Callable>;
  nextFrame: number;
  resize: Set<WeakRef<ResizeObserverImpl>>;
  intersection: Set<WeakRef<IntersectionObserverImpl>>;
  notifying: boolean;
  scrolled: object[];
  scrollEnded: object[];
  time: number | undefined;
}

export interface Boxes {
  content: [number, number];
  border: [number, number];
  offset: [number, number];
  vertical: boolean;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RenderBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface Clip {
  x: boolean;
  y: boolean;
  scroll: boolean;
  area: RenderBox | null;
}

export interface FrameCache {
  containers: Map<number, number>;
  clips: Map<number, Clip>;
}

export interface IntersectionInit {
  root?: object | null;
  rootMargin?: string;
  scrollMargin?: string;
  threshold?: number | number[];
}

export interface EntryInit {
  time: number;
  rootBounds: Rect | null;
  boundingClientRect: Rect;
  intersectionRect: Rect;
  isIntersecting: boolean;
  isVisible: boolean;
  intersectionRatio: number;
  target: object;
}

export interface TimelineState {
  document: number;
  origin: number;
  key: number;
  progress: ProgressState | null;
}
