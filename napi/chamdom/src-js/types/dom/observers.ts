import type { MutationObserverImpl } from '../../impl/observers';
import type { Callable } from '../common';
import type { Realm } from '../realm';

export interface LiveRange {
  start: number;
  startOffset: number;
  end: number;
  endOffset: number;
  keep?: object;
  holder?: RangeHolder;
}

export interface RangeHolder {
  ref: WeakRef<LiveRange>;
  document: number;
}

export interface ObserverOptions {
  childList: boolean;
  attributes: boolean;
  characterData: boolean;
  subtree: boolean;
  attributeOldValue: boolean;
  characterDataOldValue: boolean;
  attributeFilter: string[] | undefined;
}

export interface Registration {
  observer: MutationObserverImpl;
  options: ObserverOptions;
  source: Registration | null;
}

export interface ObserverState {
  realm: Realm;
  callback: Callable;
  queue: object[];
  nodes: Map<number, WeakRef<Realm>>;
  order: number;
}

export interface RecordInit {
  type: 'childList' | 'attributes' | 'characterData';
  target: number;
  name?: string | null;
  namespace?: string | null;
  oldValue?: string | null;
  added?: number[];
  removed?: number[];
  previous?: number;
  next?: number;
}
