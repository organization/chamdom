import type { Realm } from '../realm';
import type { Length } from './units';

export type Inset = Length | 'auto';
export type RangeSpec = 'normal' | { name: string | null; offset: Length };

export interface TimelineSnapshot {
  offset: number;
  start: number;
  end: number;
  ranges: Map<string, [number, number]>;
}

export interface ProgressState {
  realm: Realm;
  view: boolean;
  source: number;
  subject: number;
  axis: string;
  inset: [Inset, Inset];
  scroller: string;
  owner: number;
  declared: number;
  name: string;
  resolved: number;
  snapshot: TimelineSnapshot | null;
  taken: boolean;
  keep: (object | undefined)[];
}
