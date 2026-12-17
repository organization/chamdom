import type { Realm } from '../realm';
import type { RangeSpec } from './scroll-timelines';

export interface Deferred {
  promise: Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  settled: boolean;
}

export interface TimelineOffset {
  name: string;
  pct: number;
}

export interface Keyframe {
  offset: number | null;
  range?: TimelineOffset | null;
  computedOffset: number;
  easing: string;
  composite: string;
  properties: [string, string][];
}

export interface EffectState {
  realm: Realm;
  rust: number;
  target: number;
  keep: object | undefined;
  pseudo: string | null;
  composite: string;
  iterationComposite: string;
  keyframes: Keyframe[];
  css: boolean;
  animation: AnimationState | null;
}

export interface AnimationState {
  realm: Realm;
  rust: number;
  kind: number;
  self: object;
  effect: object | null;
  timeline: object | null;
  startTime: number | null;
  holdTime: number | null;
  playbackRate: number;
  pendingPlaybackRate: number | null;
  pendingPlay: boolean;
  pendingPause: boolean;
  ready: Deferred;
  finished: Deferred;
  previousCurrentTime: number | null;
  finishPending: boolean;
  replaceState: string;
  id: string;
  name: string;
  owner: number;
  ownerKeep: object | undefined;
  lastOwner: number;
  pseudo: string;
  styleOverride: boolean;
  sequence: number;
  phase: number;
  iteration: number | null;
  cancelElapsed: number;
  autoAlign: boolean;
  rangeStart: RangeSpec;
  rangeEnd: RangeSpec;
  range: [number, number] | null;
  timelineSpec: string[] | null;
  timelineOverride: boolean;
  rangeOverride: [boolean, boolean];
  named: number[];
}

export type CompositeKey = Pick<AnimationState, 'owner' | 'kind' | 'sequence' | 'pseudo' | 'name' | 'rust'> & {
  position?: number;
};

export interface QueuedEvent {
  time: number;
  css: boolean;
  key: CompositeKey;
  order: number;
  run: () => void;
}

export interface ComputedTiming {
  endTime: number;
  activeDuration: number;
  activeTime: number | null;
  progress: number | null;
  iteration: number | null;
  phase: number;
  duration: number;
}

export interface Timing {
  delay: number;
  endDelay: number;
  fill: string;
  iterationStart: number;
  iterations: number;
  duration: number | string;
  direction: string;
  easing: string;
}
