import type { EventTargetImpl } from '../../objects';
import type { AbortSignalImpl } from '../../impl/events';
import type { Listener } from '../common';
import type { Realm } from '../realm';

export interface PathEntry {
  invocationTarget: object;
  invocationId: number;
  targetImpl: EventTargetImpl | null | undefined;
  inShadowTree: boolean;
  shadowAdjustedTarget: object | null;
  effectiveTarget: object | null;
  relatedTarget: object | null;
  rootOfClosedTree: boolean;
  slotInClosedTree: boolean;
}

export interface EventState {
  type: string;
  init: Record<string, unknown>;
  target: object | null;
  relatedTarget: object | null;
  currentTarget: object | null;
  phase: number;
  flags: number;
  trusted: boolean;
  timeStamp: number;
  path: PathEntry[];
  realm: Realm;
}

export interface EventHandlerEntry {
  value: unknown;
  listener?: Listener;
}

export interface AbortState {
  aborted: boolean;
  reason: unknown;
  algorithms: Set<() => void>;
  dependent: boolean;
  sourceSignals: Set<AbortSignalImpl>;
  dependentSignals: Set<WeakRef<AbortSignalImpl>>;
  held: Set<AbortSignalImpl>;
  self?: WeakRef<AbortSignalImpl>;
  realm: Realm;
}

export interface AbortControllerState {
  signal: AbortSignalImpl;
}
