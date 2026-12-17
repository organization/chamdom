import { IFACE } from '../generated/ids';
import { domException } from '../errors';
import { NamespaceCode, NodeType, binding, namespaceOf } from '../native';
import { EventTargetStateImpl, NodeImpl, StateImpl } from '../objects';
import { Platform, create } from '../platform';
import { documentRealm, nodeId, ownerDocumentOf, retain, wrap } from '../wrap';
import { fire } from './events';
import { getAttributeValue, setAttributeValue } from './element';
import { cePop, cePush } from './custom-elements';
import { hooks } from './hooks';
import { onRealmReleased } from './release';
import { syncStates } from './states';
import { indexOf, isShadowRootId, kindOf, parentOf } from './tree';
import { afterMicrotasks, documentTimeline, renderingTime, scheduleRendering, timelineState } from './rendering';
import {
  cssTimeline,
  isProgressTimeline,
  parseRange,
  progressTime,
  rangeFrom,
  rangeValue,
  resolveRange,
  sharingTimelineLookups,
  unresolvedTimeline,
  updateProgressTimelines,
} from './scroll-timelines';
import { numericParts, unitValue } from './typed-om';
import { parseNumber } from './units';
import { coerceString, setProperty } from '../schemas';
import type { AnyConstructor } from '../types/common';
import type {
  AnimationState,
  CompositeKey,
  ComputedTiming as Computed,
  Deferred,
  EffectState,
  Keyframe,
  QueuedEvent,
  TimelineOffset,
  Timing,
} from '../types/css';
import type { Realm } from '../types/realm';

const AnimationKind = {
  SCRIPT: 0,
  CSS_ANIMATION: 1,
  CSS_TRANSITION: 2,
} as const;

const EffectPhase = {
  BEFORE: 0,
  ACTIVE: 1,
  AFTER: 2,
  IDLE: 3,
} as const;

const FILLS = ['none', 'forwards', 'backwards', 'both', 'auto'];
const DIRECTIONS = ['normal', 'reverse', 'alternate', 'alternate-reverse'];
const COMPOSITES = ['replace', 'add', 'accumulate', 'auto'];

class AnimationImpl extends EventTargetStateImpl<AnimationState> {}
class KeyframeEffectImpl extends StateImpl<EffectState> {}

const animationOf = (self: Platform): AnimationState => EventTargetStateImpl.state(self as AnimationImpl);
const effectOf = (self: Platform): EffectState => StateImpl.state(self as KeyframeEffectImpl);
const effectState = (effect: object | null): EffectState | null =>
  effect === null ? null : effectOf(Platform.unwrap(effect)!);

const byRust = new Map<number, WeakRef<object>>();
const live = new WeakMap<Realm, Set<AnimationState>>();
const liveRealms = new Set<WeakRef<Realm>>();
const liveRealmRefs = new WeakMap<Realm, WeakRef<Realm>>();

const pendingEvents = new WeakMap<Realm, QueuedEvent[]>();
let sequence = 0;
let eventOrder = 0;

const dropped = new FinalizationRegistry<{ animation: number; effect: number }>(({ animation, effect }) => {
  byRust.delete(animation);
  binding.animationDrop(animation);
  if (effect !== 0) {
    binding.effectDrop(effect);
  }
});

const effectDropped = new FinalizationRegistry<number>((effect) => binding.effectDrop(effect));

onRealmReleased((R) => {
  live.delete(R);
  const ref = liveRealmRefs.get(R);
  if (ref !== undefined) {
    liveRealms.delete(ref);
    liveRealmRefs.delete(R);
  }
  pendingEvents.delete(R);
});

const liveOf = (R: Realm): Set<AnimationState> => {
  let set = live.get(R);
  if (set === undefined) {
    set = new Set();
    live.set(R, set);
    const ref = new WeakRef(R);
    liveRealmRefs.set(R, ref);
    liveRealms.add(ref);
  }
  return set;
};

const deferred = (R: Realm, resolved?: unknown): Deferred => {
  let resolve!: (value: unknown) => void;
  let reject!: (reason: unknown) => void;
  const promise = new R.intrinsics.Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  promise.catch(() => {});
  const result: Deferred = { promise, resolve, reject, settled: false };
  if (resolved !== undefined) {
    resolve(resolved);
    result.settled = true;
  }
  return result;
};

const settle = (value: Deferred, result: unknown): void => {
  if (!value.settled) {
    value.settled = true;
    value.resolve(result);
  }
};

const abort = (state: AnimationState, value: Deferred): void => {
  if (!value.settled) {
    value.settled = true;
    value.reject(domException(state.realm, 'AbortError', 'The animation was aborted.'));
  }
};

const nullable = (value: number): number | null => (Number.isNaN(value) ? null : value);

const isProgress = (state: AnimationState): boolean => isProgressTimeline(state.timeline);

const timelineTime = (state: AnimationState): number | null => {
  if (state.timeline === null) {
    return null;
  }
  const timeline = timelineState(state.timeline);
  if (timeline.progress !== null) {
    return progressTime(timeline);
  }
  const realm = documentRealm(timeline.document);
  if (realm === undefined || realm.document !== timeline.document || realm.window === undefined) {
    return null;
  }
  if (EventTargetStateImpl.state(realm.window).closed) {
    return null;
  }
  return renderingTime(realm) - timeline.origin;
};

const currentTime = (state: AnimationState, ignoreHold = false): number | null => {
  if (state.holdTime !== null && !ignoreHold) {
    return state.holdTime;
  }
  const time = timelineTime(state);
  if (time === null || state.startTime === null) {
    return null;
  }
  return (time - state.startTime) * state.playbackRate;
};

const rangeLength = (state: AnimationState | null): number =>
  state === null || !isProgress(state) ? Number.NaN : state.range === null ? 100 : state.range[1] - state.range[0];

const atBoundary = (state: AnimationState | null): boolean => {
  if (state === null || !isProgress(state)) {
    return false;
  }
  const time = timelineTime(state);
  return time !== null && (Math.abs(time - 100) < 1e-7 || Math.abs(time) < 1e-7);
};

const computed = (effect: EffectState, local: number | null, rate: number): Computed => {
  const values = binding.effectComputedTiming(
    effect.rust,
    local ?? Number.NaN,
    rate,
    rangeLength(effect.animation),
    atBoundary(effect.animation),
  );
  return {
    endTime: values[0],
    activeDuration: values[1],
    activeTime: nullable(values[2]),
    progress: nullable(values[3]),
    iteration: nullable(values[4]),
    phase: values[5],
    duration: values[6],
  };
};

const timingOf = (effect: EffectState): Timing => {
  const values = binding.effectTiming(effect.rust) ?? [];
  const number = (index: number): number => values[index] as number;
  return {
    delay: number(0),
    endDelay: number(1),
    fill: FILLS[number(2)],
    iterationStart: number(3),
    iterations: number(4),
    duration: Number.isNaN(number(5)) ? 'auto' : number(5),
    direction: DIRECTIONS[number(6)],
    easing: values[7] as string,
  };
};

const pushTiming = (effect: EffectState, timing: Timing, overridden = 0): void => {
  binding.effectSetTiming(
    effect.rust,
    [
      timing.delay,
      timing.endDelay,
      FILLS.indexOf(timing.fill),
      timing.iterationStart,
      timing.iterations,
      timing.duration === 'auto' ? Number.NaN : (timing.duration as number),
      DIRECTIONS.indexOf(timing.direction),
    ],
    timing.easing,
    overridden,
  );
};

const effectEnd = (state: AnimationState): number => {
  const effect = effectState(state.effect);
  return effect === null ? 0 : computed(effect, null, 1).endTime;
};

const effectiveRate = (state: AnimationState): number => state.pendingPlaybackRate ?? state.playbackRate;

const playState = (state: AnimationState): string => {
  const current = currentTime(state);
  if (current === null && state.startTime === null && !state.pendingPlay && !state.pendingPause) {
    return 'idle';
  }
  if (state.pendingPause || (state.startTime === null && !state.pendingPlay)) {
    return 'paused';
  }
  if (
    current !== null &&
    ((effectiveRate(state) > 0 && current >= effectEnd(state)) || (effectiveRate(state) < 0 && current <= 0))
  ) {
    return 'finished';
  }
  return 'running';
};

const push = (state: AnimationState): void => {
  binding.animationSetTiming(
    state.rust,
    state.startTime ?? Number.NaN,
    state.holdTime ?? Number.NaN,
    state.playbackRate,
  );
  const set = liveOf(state.realm);
  if (state.owner !== 0 || state.pendingPlay || state.pendingPause || playState(state) !== 'idle') {
    set.add(state);
    if (state.pendingPlay || state.pendingPause || playState(state) === 'running') {
      scheduleRendering(state.realm);
    }
  }
};

const pushTimeline = (state: AnimationState): void => {
  if (state.timeline === null) {
    binding.animationSetTimeline(state.rust, 0, 0, 0, Number.NaN, Number.NaN);
    return;
  }
  const timeline = timelineState(state.timeline);
  const range = timeline.progress === null ? null : (state.range ?? [0, 100]);
  binding.animationSetTimeline(
    state.rust,
    timeline.document,
    timeline.key,
    timeline.origin,
    range?.[0] ?? Number.NaN,
    range?.[1] ?? Number.NaN,
  );
};

const updateRange = (state: AnimationState): void => {
  if (state.timeline === null || !isProgress(state)) {
    return;
  }
  const timeline = timelineState(state.timeline);
  const start = resolveRange(timeline, state.rangeStart, false);
  const end = resolveRange(timeline, state.rangeEnd, true);
  if (start === null || end === null) {
    return;
  }
  const range: [number, number] = [start, Math.max(start, end)];
  if (state.range === null || state.range[0] !== range[0] || state.range[1] !== range[1]) {
    state.range = range;
    pushTimeline(state);
  }
  updateNamedRanges(state);
};

const autoAlignStart = (state: AnimationState): void => {
  if (!state.autoAlign || timelineTime(state) === null) {
    return;
  }
  const current = playState(state);
  if (current === 'idle' || (current === 'paused' && state.holdTime !== null)) {
    return;
  }
  updateRange(state);
  const range = state.range ?? [0, 100];
  state.startTime = effectiveRate(state) >= 0 ? range[0] : range[1];
  applyPendingRate(state);
  state.holdTime = null;
  push(state);
};

const applyPendingRate = (state: AnimationState): void => {
  if (state.pendingPlaybackRate !== null) {
    state.playbackRate = state.pendingPlaybackRate;
    state.pendingPlaybackRate = null;
  }
};

const queueEvent = (state: AnimationState, css: boolean, time: number | null, run: () => void): void => {
  const R = state.realm;
  let queue = pendingEvents.get(R);
  if (queue === undefined) {
    queue = [];
    pendingEvents.set(R, queue);
  }
  const scheduled = time === null ? Number.NEGATIVE_INFINITY : Math.round(time * 1000) / 1000;
  const { kind, sequence, pseudo, name, rust } = state;
  const owner = state.owner === 0 ? state.lastOwner : state.owner;
  const key = { owner, kind, sequence, pseudo, name, rust, position: binding.animationCssIndex(rust) };
  queue.push({ time: scheduled, css, key, order: eventOrder++, run });
  scheduleRendering(R);
};

const playbackEvent = (state: AnimationState, type: string, current: number | null, time: number | null): void => {
  const timeline = timelineTime(state);
  const init = { currentTime: numberish(state, current), timelineTime: numberish(state, timeline) };
  queueEvent(state, false, isProgress(state) ? renderingTime(state.realm) : time, () => {
    fire(state.realm, state.self, type, init, IFACE.AnimationPlaybackEvent);
  });
};

const numberish = (state: AnimationState, value: number | null): unknown =>
  value === null ? null : isProgress(state) ? unitValue(state.realm, value, 'percent') : value;

const timeFrom = (state: AnimationState, value: unknown): number | null => {
  if (value === null) {
    return null;
  }
  const R = state.realm;
  const parts = numericParts(value);
  if (isProgress(state)) {
    if (parts === null || parts.unit !== 'percent') {
      throw new R.intrinsics.TypeError('A time on a progress-based timeline must be a percentage.');
    }
    return parts.value;
  }
  if (parts === null) {
    return value as number;
  }
  if (parts.unit === 'ms' || parts.unit === 's' || parts.unit === 'number') {
    return parts.unit === 's' ? parts.value * 1000 : parts.value;
  }
  throw new R.intrinsics.TypeError('A time on a monotonic timeline must be a number or a time value.');
};

const finishNotification = (state: AnimationState): void => {
  state.finishPending = false;
  if (playState(state) !== 'finished') {
    return;
  }
  settle(state.finished, state.self);
  const end = effectEnd(state);
  const scheduled =
    state.startTime === null || state.playbackRate === 0
      ? timelineTime(state)
      : state.startTime + end / state.playbackRate;
  playbackEvent(state, 'finish', currentTime(state), scheduled);
};

const updateFinished = (state: AnimationState, didSeek: boolean, synchronous: boolean): void => {
  const unconstrained = didSeek ? currentTime(state) : currentTime(state, true);
  if (unconstrained !== null && state.startTime !== null && !state.pendingPlay && !state.pendingPause) {
    const end = effectEnd(state);
    if (state.playbackRate > 0 && unconstrained >= end) {
      state.holdTime = didSeek ? unconstrained : Math.max(state.previousCurrentTime ?? end, end);
    } else if (state.playbackRate < 0 && unconstrained <= 0) {
      state.holdTime = didSeek ? unconstrained : Math.min(state.previousCurrentTime ?? 0, 0);
    } else if (state.playbackRate !== 0 && timelineTime(state) !== null) {
      if (didSeek && state.holdTime !== null) {
        state.startTime = timelineTime(state)! - state.holdTime / state.playbackRate;
      }
      state.holdTime = null;
    }
  }
  push(state);
  state.previousCurrentTime = currentTime(state);
  const finished = playState(state) === 'finished';
  if (finished && !state.finished.settled) {
    if (synchronous) {
      finishNotification(state);
    } else if (!state.finishPending) {
      state.finishPending = true;
      queueMicrotask(() => {
        if (state.finishPending) {
          finishNotification(state);
        }
      });
    }
  }
  if (!finished && state.finished.settled) {
    state.finished = deferred(state.realm);
    state.finishPending = false;
  }
};

const silentlySetCurrentTime = (state: AnimationState, seek: number | null): void => {
  if (seek === null) {
    if (currentTime(state) !== null) {
      throw new state.realm.intrinsics.TypeError('The current time cannot be set to null.');
    }
    return;
  }
  state.autoAlign = false;
  const time = timelineTime(state);
  if (state.holdTime !== null || state.startTime === null || time === null || state.playbackRate === 0) {
    state.holdTime = seek;
  } else {
    state.startTime = time - seek / state.playbackRate;
  }
  if (time === null) {
    state.startTime = null;
  }
  state.previousCurrentTime = null;
};

const setCurrentTime = (state: AnimationState, seek: number | null): void => {
  silentlySetCurrentTime(state, seek);
  if (state.pendingPause) {
    state.holdTime = seek;
    applyPendingRate(state);
    state.startTime = null;
    state.pendingPause = false;
    settle(state.ready, state.self);
  }
  updateFinished(state, true, false);
};

const setStartTime = (state: AnimationState, start: number | null): void => {
  state.autoAlign = false;
  const time = timelineTime(state);
  if (time === null && start !== null) {
    state.holdTime = null;
  }
  const previous = currentTime(state);
  applyPendingRate(state);
  state.startTime = start;
  if (start !== null) {
    if (state.playbackRate !== 0) {
      state.holdTime = null;
    }
  } else {
    state.holdTime = previous;
  }
  if (state.pendingPlay || state.pendingPause) {
    state.pendingPlay = false;
    state.pendingPause = false;
    settle(state.ready, state.self);
  }
  updateFinished(state, true, false);
};

const play = (state: AnimationState, autoRewind: boolean): void => {
  const abortedPause = state.pendingPause;
  let pendingReady = false;
  const finite = isProgress(state);
  const previous = currentTime(state);
  const end = effectEnd(state);
  const seek = autoRewind && !finite;
  const rate = effectiveRate(state);
  if (rate > 0 && seek && (previous === null || previous < 0 || previous >= end)) {
    state.holdTime = 0;
  } else if (rate < 0 && seek && (previous === null || previous <= 0 || previous > end)) {
    if (end === Number.POSITIVE_INFINITY) {
      throw domException(state.realm, 'InvalidStateError', 'The animation has an infinite end time.');
    }
    state.holdTime = end;
  } else if (rate === 0 && previous === null) {
    state.holdTime = 0;
  }
  if (finite && autoRewind) {
    state.autoAlign = true;
    state.holdTime = previous;
  }
  if (state.holdTime !== null) {
    state.startTime = null;
  }
  if (state.pendingPlay || state.pendingPause) {
    state.pendingPlay = false;
    state.pendingPause = false;
    pendingReady = true;
  }
  if (state.holdTime === null && !abortedPause && state.pendingPlaybackRate === null && !state.autoAlign) {
    return;
  }
  if (!pendingReady) {
    state.ready = deferred(state.realm);
  }
  state.pendingPlay = true;
  updateFinished(state, false, false);
};

const pause = (state: AnimationState): void => {
  if (state.pendingPause || playState(state) === 'paused') {
    return;
  }
  const finite = isProgress(state);
  if (currentTime(state) === null && !finite) {
    if (state.playbackRate >= 0) {
      state.holdTime = 0;
    } else {
      const end = effectEnd(state);
      if (end === Number.POSITIVE_INFINITY) {
        throw domException(state.realm, 'InvalidStateError', 'The animation has an infinite end time.');
      }
      state.holdTime = end;
    }
  }
  if (finite && currentTime(state) === null) {
    state.autoAlign = true;
  }
  let pendingReady = false;
  if (state.pendingPlay) {
    state.pendingPlay = false;
    pendingReady = true;
  }
  if (!pendingReady) {
    state.ready = deferred(state.realm);
  }
  state.pendingPause = true;
  updateFinished(state, false, false);
};

const resetPendingTasks = (state: AnimationState): void => {
  if (!state.pendingPlay && !state.pendingPause) {
    return;
  }
  state.pendingPlay = false;
  state.pendingPause = false;
  applyPendingRate(state);
  abort(state, state.ready);
  state.ready = deferred(state.realm, state.self);
};

const activeTimeNow = (state: AnimationState): number => {
  const effect = effectState(state.effect);
  const current = currentTime(state);
  if (effect === null || current === null) {
    return 0;
  }
  return computed(effect, current, state.playbackRate).activeTime ?? 0;
};

const cancel = (state: AnimationState): void => {
  state.styleOverride = true;
  if (playState(state) !== 'idle') {
    state.cancelElapsed = activeTimeNow(state);
    resetPendingTasks(state);
    abort(state, state.finished);
    state.finished = deferred(state.realm);
    state.finishPending = false;
    playbackEvent(state, 'cancel', null, timelineTime(state));
  }
  state.holdTime = null;
  state.startTime = null;
  push(state);
  cssEvents(state);
};

const finish = (state: AnimationState): void => {
  const rate = effectiveRate(state);
  const end = effectEnd(state);
  if (rate === 0 || (rate > 0 && end === Number.POSITIVE_INFINITY)) {
    throw domException(state.realm, 'InvalidStateError', 'The animation cannot be finished.');
  }
  applyPendingRate(state);
  const limit = state.playbackRate > 0 ? end : 0;
  silentlySetCurrentTime(state, limit);
  const time = timelineTime(state);
  if (state.startTime === null && time !== null) {
    state.startTime = time - limit / state.playbackRate;
  }
  if (state.pendingPause && state.startTime !== null) {
    state.holdTime = null;
    state.pendingPause = false;
    settle(state.ready, state.self);
  }
  if (state.pendingPlay && state.startTime !== null) {
    state.pendingPlay = false;
    settle(state.ready, state.self);
  }
  updateFinished(state, true, true);
};

const runPending = (state: AnimationState): void => {
  const ready = timelineTime(state);
  if (ready === null || (state.startTime === null && state.holdTime === null)) {
    return;
  }
  if (state.pendingPlay) {
    state.pendingPlay = false;
    if (state.holdTime !== null) {
      applyPendingRate(state);
      state.startTime = state.playbackRate === 0 ? ready : ready - state.holdTime / state.playbackRate;
      if (state.playbackRate !== 0) {
        state.holdTime = null;
      }
    } else if (state.startTime !== null && state.pendingPlaybackRate !== null) {
      const match = (ready - state.startTime) * state.playbackRate;
      applyPendingRate(state);
      if (state.playbackRate === 0) {
        state.holdTime = match;
      } else {
        state.startTime = ready - match / state.playbackRate;
      }
    }
    settle(state.ready, state.self);
    updateFinished(state, false, false);
  } else if (state.pendingPause) {
    state.pendingPause = false;
    if (state.startTime !== null && state.holdTime === null) {
      state.holdTime = (ready - state.startTime) * state.playbackRate;
    }
    applyPendingRate(state);
    state.startTime = null;
    settle(state.ready, state.self);
    updateFinished(state, false, false);
  }
};

const rangeChanged = (state: AnimationState): void => {
  if (!isProgress(state)) {
    return;
  }
  updateRange(state);
  if (state.autoAlign) {
    autoAlignStart(state);
  }
  updateFinished(state, false, false);
};

const setTimeline = (state: AnimationState, timeline: object | null): void => {
  if (timeline === state.timeline) {
    return;
  }
  const previousState = playState(state);
  const previous = currentTime(state);
  const end = effectEnd(state);
  const progress = previous === null ? null : end === 0 ? 0 : previous / end;
  const fromFinite = isProgress(state);
  state.cancelElapsed = activeTimeNow(state);
  state.timeline = timeline;
  state.range = null;
  const toFinite = isProgress(state);
  if (toFinite) {
    updateRange(state);
  }
  pushTimeline(state);
  if (toFinite) {
    applyPendingRate(state);
    state.autoAlign = true;
    state.startTime = null;
    state.holdTime = null;
    if (previousState === 'finished' || previousState === 'running') {
      if (!state.pendingPlay) {
        state.ready = deferred(state.realm);
      }
      state.pendingPlay = true;
    } else if (previousState === 'paused' && progress !== null) {
      state.holdTime = progress * effectEnd(state);
    }
  } else {
    state.autoAlign = false;
    if (fromFinite && progress !== null) {
      setCurrentTime(state, progress * effectEnd(state));
    } else if (state.pendingPlay && state.startTime === null && state.holdTime === null) {
      state.holdTime = 0;
    }
  }
  if (state.startTime !== null) {
    state.holdTime = null;
  }
  updateFinished(state, false, false);
};

const setEffect = (state: AnimationState, effect: object | null): void => {
  if (effect === state.effect) {
    return;
  }
  const next = effectState(effect);
  if (next?.animation !== null && next?.animation !== undefined) {
    setEffect(next.animation, null);
  }
  const previous = effectState(state.effect);
  if (previous !== null) {
    previous.animation = null;
  }
  state.effect = effect;
  if (next !== null) {
    next.animation = state;
  }
  binding.animationSetEffect(state.rust, next?.rust ?? 0);
  updateFinished(state, false, false);
};

const newAnimation = (R: Realm, rust: number, kind: number, newTarget?: AnyConstructor): AnimationState => {
  const iface =
    kind === AnimationKind.CSS_ANIMATION
      ? IFACE.CSSAnimation
      : kind === AnimationKind.CSS_TRANSITION
        ? IFACE.CSSTransition
        : IFACE.Animation;
  const state = {
    realm: R,
    rust,
    kind,
    effect: null,
    timeline: null,
    startTime: null,
    holdTime: null,
    playbackRate: 1,
    pendingPlaybackRate: null,
    pendingPlay: false,
    pendingPause: false,
    previousCurrentTime: null,
    finishPending: false,
    replaceState: 'active',
    id: '',
    name: '',
    owner: 0,
    ownerKeep: undefined,
    lastOwner: 0,
    pseudo: '',
    styleOverride: false,
    sequence: ++sequence,
    phase: EffectPhase.IDLE,
    iteration: null,
    cancelElapsed: 0,
    autoAlign: false,
    rangeStart: 'normal',
    rangeEnd: 'normal',
    range: null,
    timelineSpec: null,
    timelineOverride: false,
    rangeOverride: [false, false],
    named: [],
  } as unknown as AnimationState;
  const self = create(R, iface, AnimationImpl, [state], newTarget);
  state.self = self;
  state.ready = deferred(R, self);
  state.finished = deferred(R);
  byRust.set(rust, new WeakRef(self));
  return state;
};

const newEffect = (
  R: Realm,
  rust: number,
  target: number,
  pseudo: string | null,
  newTarget?: AnyConstructor,
): object => {
  const effect = create(
    R,
    IFACE.KeyframeEffect,
    KeyframeEffectImpl,
    [
      {
        realm: R,
        rust,
        target,
        keep: target === 0 ? undefined : retain(target),
        pseudo,
        composite: 'replace',
        iterationComposite: 'replace',
        keyframes: [],
        css: false,
        animation: null,
      },
    ],
    newTarget,
  );
  return effect;
};

const track = (state: AnimationState): void => {
  const effect = effectState(state.effect);
  dropped.register(state.self, { animation: state.rust, effect: effect?.rust ?? 0 }, state.self);
};

const sync = (): void => {
  if (!binding.hasAnimationChanges()) {
    return;
  }
  for (const change of binding.takeAnimationChanges()) {
    if (change.kind === 0 || change.kind === 1) {
      const document = ownerDocumentOf(change.element);
      const R = documentRealm(document);
      if (R === undefined) {
        binding.animationDrop(change.id);
        continue;
      }
      const kind = change.kind === 0 ? AnimationKind.CSS_ANIMATION : AnimationKind.CSS_TRANSITION;
      const state = newAnimation(R, change.id, kind);
      state.name = change.name;
      state.owner = change.element;
      state.ownerKeep = retain(change.element);
      state.pseudo = change.pseudo ?? '';
      const effect = newEffect(R, change.effect, change.element, change.pseudo ?? null);
      const effectData = effectOf(Platform.unwrap(effect)!);
      effectData.css = true;
      effectData.animation = state;
      state.effect = effect;
      state.timeline = documentTimeline(R, document);
      state.holdTime = 0;
      if (change.paused) {
        state.pendingPause = true;
      } else {
        state.pendingPlay = true;
      }
      state.ready = deferred(R);
      track(state);
      push(state);
    } else {
      const self = byRust.get(change.id)?.deref();
      if (self === undefined) {
        continue;
      }
      const state = animationOf(Platform.unwrap(self)!);
      if (change.kind === 2) {
        if (!state.styleOverride) {
          if (change.paused) {
            pause(state);
          } else {
            play(state, false);
          }
        }
      } else if (change.kind === 4) {
        state.timelineSpec = change.values;
        applyCssTimeline(state);
      } else if (change.kind === 3) {
        state.lastOwner = state.owner;
        state.owner = 0;
        if (playState(state) !== 'idle') {
          state.cancelElapsed = activeTimeNow(state);
          resetPendingTasks(state);
          abort(state, state.finished);
          state.finished = deferred(state.realm);
          playbackEvent(state, 'cancel', null, timelineTime(state));
        }
        state.holdTime = null;
        state.startTime = null;
        push(state);
      }
    }
  }
};

const applyCssTimeline = (state: AnimationState): void => {
  const spec = state.timelineSpec;
  if (spec === null || state.owner === 0) {
    return;
  }
  if (!state.rangeOverride[0]) {
    state.rangeStart = parseRange(spec[1], false) ?? 'normal';
  }
  if (!state.rangeOverride[1]) {
    state.rangeEnd = parseRange(spec[2], true) ?? 'normal';
  }
  if (!state.timelineOverride) {
    const found = cssTimeline(state.realm, state.owner, spec[0]);
    setTimeline(state, found === undefined ? documentTimeline(state.realm, ownerDocumentOf(state.owner)) : found);
  }
  updateRange(state);
};

const fill = (value: string): string => (value === 'auto' ? 'none' : value);

const checkTiming = (R: Realm, timing: Record<string, unknown>): void => {
  if ('duration' in timing && timing.duration !== undefined) {
    const duration = timing.duration;
    if (typeof duration === 'string') {
      if (duration !== 'auto') {
        throw new R.intrinsics.TypeError(`Invalid duration '${duration}'.`);
      }
    } else if (!((duration as number) >= 0)) {
      throw new R.intrinsics.TypeError('The duration must be a non-negative number.');
    }
  }
  if (timing.iterations !== undefined && !((timing.iterations as number) >= 0)) {
    throw new R.intrinsics.TypeError('The iteration count must be a non-negative number.');
  }
  if (timing.iterationStart !== undefined && !((timing.iterationStart as number) >= 0)) {
    throw new R.intrinsics.TypeError('The iteration start must be a non-negative number.');
  }
  if (timing.easing !== undefined && binding.parseEasing(timing.easing as string) === null) {
    throw new R.intrinsics.TypeError(`Invalid easing '${coerceString(timing.easing)}'.`);
  }
};

const timingFrom = (R: Realm, options: unknown): Timing => {
  const base: Timing = {
    delay: 0,
    endDelay: 0,
    fill: 'auto',
    iterationStart: 0,
    iterations: 1,
    duration: 'auto',
    direction: 'normal',
    easing: 'linear',
  };
  if (typeof options === 'number') {
    if (!(options >= 0)) {
      throw new R.intrinsics.TypeError('The duration must be a non-negative number.');
    }
    base.duration = options;
    return base;
  }
  if (options === undefined || options === null) {
    return base;
  }
  const timing = options as Record<string, unknown>;
  checkTiming(R, timing);
  for (const key of Object.keys(base) as (keyof Timing)[]) {
    if (timing[key] !== undefined) {
      setProperty(base, key, timing[key]);
    }
  }
  base.easing = binding.parseEasing(base.easing) ?? 'linear';
  return base;
};

const idlName = (property: string): string => {
  if (property.startsWith('--')) {
    return property;
  }
  if (property === 'float') {
    return 'cssFloat';
  }
  if (property === 'offset') {
    return 'cssOffset';
  }
  return property.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
};

const cssName = (attribute: string): string | null => {
  if (attribute.startsWith('--')) {
    return attribute;
  }
  if (attribute === 'cssFloat') {
    return 'float';
  }
  if (attribute === 'cssOffset') {
    return 'offset';
  }
  if (attribute === 'float' || attribute === 'offset' || attribute.includes('-')) {
    return null;
  }
  const name = attribute.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
  const canonical = binding.animatableProperty(name);
  return canonical !== null && idlName(name) === attribute ? canonical : null;
};

const BASE_KEYS = new Set(['offset', 'easing', 'composite']);

const animationProperties = (object: object): [string, string][] => {
  const result: [string, string][] = [];
  for (const key of Object.keys(object)) {
    if (BASE_KEYS.has(key)) {
      continue;
    }
    const name = cssName(key);
    if (name !== null) {
      result.push([key, name]);
    }
  }
  return result.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
};

const toOffset = (R: Realm, value: unknown): number | null => {
  if (value === null || value === undefined) {
    return null;
  }
  const number = Number(value);
  if (!Number.isFinite(number)) {
    throw new R.intrinsics.TypeError('Keyframe offsets must be finite numbers.');
  }
  return number;
};

const toComposite = (R: Realm, value: unknown): string => {
  if (value === undefined) {
    return 'auto';
  }
  const text = coerceString(value);
  if (!COMPOSITES.includes(text)) {
    throw new R.intrinsics.TypeError(`Invalid composite operation '${text}'.`);
  }
  return text;
};

const computeOffsets = (keyframes: Keyframe[]): void => {
  if (keyframes.length === 0) {
    return;
  }
  for (const keyframe of keyframes) {
    keyframe.computedOffset = keyframe.offset ?? Number.NaN;
  }
  if (keyframes.length > 1 && Number.isNaN(keyframes[0].computedOffset)) {
    keyframes[0].computedOffset = 0;
  }
  const last = keyframes.length - 1;
  if (Number.isNaN(keyframes[last].computedOffset)) {
    keyframes[last].computedOffset = 1;
  }
  let previous = 0;
  for (let index = 1; index < keyframes.length; index++) {
    if (Number.isNaN(keyframes[index].computedOffset)) {
      continue;
    }
    const gap = index - previous;
    for (let inner = previous + 1; inner < index; inner++) {
      const start = keyframes[previous].computedOffset;
      keyframes[inner].computedOffset = start + ((keyframes[index].computedOffset - start) * (inner - previous)) / gap;
    }
    previous = index;
  }
};

const processKeyframes = (R: Realm, input: object | null): Keyframe[] => {
  if (input === null) {
    return [];
  }
  const method = (input as Record<symbol, unknown>)[Symbol.iterator];
  let keyframes: Keyframe[];
  if (method !== undefined && method !== null) {
    if (typeof method !== 'function') {
      throw new R.intrinsics.TypeError('The keyframes iterator must be callable.');
    }
    keyframes = Array.from(input as Iterable<unknown>).map((item) => {
      if (item !== null && item !== undefined && typeof item !== 'object' && typeof item !== 'function') {
        throw new R.intrinsics.TypeError('Each keyframe must be an object.');
      }
      const object = (item ?? {}) as Record<string, unknown>;
      const range = timelineOffset(R, object.offset);
      const offset = range === null ? toOffset(R, numericOffset(object.offset)) : null;
      const easing = object.easing === undefined ? 'linear' : coerceString(object.easing);
      const composite = toComposite(R, object.composite);
      const properties: [string, string][] = animationProperties(object).map(([key, name]) => [
        name,
        String(object[key]),
      ]);
      return { offset, range, computedOffset: 0, easing, composite, properties };
    });
    let last = Number.NEGATIVE_INFINITY;
    for (const keyframe of keyframes) {
      if (keyframe.offset === null) {
        continue;
      }
      if (keyframe.offset < 0 || keyframe.offset > 1) {
        throw new R.intrinsics.TypeError('Keyframe offsets must be between 0 and 1.');
      }
      if (keyframe.offset < last) {
        throw new R.intrinsics.TypeError('Keyframe offsets must be sorted.');
      }
      last = keyframe.offset;
    }
  } else {
    keyframes = propertyIndexed(R, input as Record<string, unknown>);
  }
  for (const keyframe of keyframes) {
    const parsed = binding.parseEasing(keyframe.easing);
    if (parsed === null) {
      throw new R.intrinsics.TypeError(`Invalid easing '${keyframe.easing}'.`);
    }
    keyframe.easing = parsed;
  }
  computeOffsets(keyframes.filter((keyframe) => (keyframe.range ?? null) === null));
  return keyframes;
};

const timelineOffset = (R: Realm, value: unknown): TimelineOffset | null => {
  if (typeof value === 'string' && parseNumber(value) === null) {
    const parsed = parseRange(value, false);
    if (parsed === null || parsed === 'normal' || parsed.offset.px !== 0 || !value.includes('%')) {
      throw new R.intrinsics.TypeError(`'${value}' is not a valid keyframe offset.`);
    }
    return parsed.name === null ? null : { name: parsed.name, pct: parsed.offset.pct };
  }
  if (value !== null && typeof value === 'object' && numericParts(value) === null) {
    const parsed = rangeFrom(R, value, false);
    const unit = numericParts((value as { offset?: unknown }).offset)?.unit;
    if (parsed === 'normal' || parsed.name === null || unit !== 'percent') {
      throw new R.intrinsics.TypeError('A keyframe offset needs a timeline range name and a percentage.');
    }
    return { name: parsed.name, pct: parsed.offset.pct };
  }
  return null;
};

const numericOffset = (value: unknown): unknown => {
  if (typeof value !== 'string') {
    return value;
  }
  const number = parseNumber(value);
  if (number !== null) {
    return number;
  }
  const parsed = parseRange(value, false);
  return parsed !== null && parsed !== 'normal' && parsed.name === null ? parsed.offset.pct / 100 : value;
};

const NAMED_RANGES = ['cover', 'contain', 'entry', 'exit', 'entry-crossing', 'exit-crossing', 'scroll'];

const updateNamedRanges = (state: AnimationState): void => {
  let named: number[] = [];
  if (state.timeline !== null && isProgress(state) && state.range !== null) {
    const timeline = timelineState(state.timeline);
    const [start, end] = state.range;
    named = NAMED_RANGES.flatMap((name) => {
      const from = resolveRange(timeline, { name, offset: { pct: 0, px: 0 } }, false, true);
      const to = resolveRange(timeline, { name, offset: { pct: 100, px: 0 } }, true, true);
      return from === null || to === null || end === start
        ? [Number.NaN, Number.NaN]
        : [(from - start) / (end - start), (to - start) / (end - start)];
    });
  }
  if (named.length !== state.named.length || named.some((value, index) => !Object.is(value, state.named[index]))) {
    state.named = named;
    binding.animationSetNamedRanges(state.rust, named);
  }
};

const computedTimelineOffset = (effect: EffectState, range: TimelineOffset): number | null => {
  const named = effect.animation?.named ?? [];
  const index = NAMED_RANGES.indexOf(range.name);
  if (named.length === 0 || index === -1) {
    return null;
  }
  const [from, to] = [named[index * 2], named[index * 2 + 1]];
  return from + (range.pct / 100) * (to - from);
};

const listOf = (value: unknown): unknown[] | null => {
  if (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as Record<symbol, unknown>)[Symbol.iterator] === 'function'
  ) {
    return Array.from(value as Iterable<unknown>);
  }
  return null;
};

const propertyIndexed = (R: Realm, object: Record<string, unknown>): Keyframe[] => {
  const offsetValue = object.offset;
  const easingValue = object.easing;
  const compositeValue = object.composite;
  const byOffset = new Map<number, [string, string][]>();
  for (const [key, name] of animationProperties(object)) {
    const raw = object[key];
    const values = (listOf(raw) ?? [raw]).map(String);
    values.forEach((value, index) => {
      const offset = values.length === 1 ? 1 : index / (values.length - 1);
      let entry = byOffset.get(offset);
      if (entry === undefined) {
        entry = [];
        byOffset.set(offset, entry);
      }
      entry.push([name, value]);
    });
  }
  const keyframes: Keyframe[] = [...byOffset.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([offset, properties]) => ({
      offset: null,
      computedOffset: offset,
      easing: 'linear',
      composite: 'auto',
      properties,
    }));
  const offsets = listOf(offsetValue) ?? (offsetValue === undefined || offsetValue === null ? [] : [offsetValue]);
  if (offsets.length > keyframes.length) {
    throw new R.intrinsics.TypeError('Too many keyframe offsets.');
  }
  offsets.forEach((offset, index) => {
    const range = timelineOffset(R, offset);
    keyframes[index].range = range;
    keyframes[index].offset = range === null ? toOffset(R, numericOffset(offset)) : null;
  });
  let last = Number.NEGATIVE_INFINITY;
  for (const keyframe of keyframes) {
    if (keyframe.offset === null) {
      continue;
    }
    if (keyframe.offset < 0 || keyframe.offset > 1) {
      throw new R.intrinsics.TypeError('Keyframe offsets must be between 0 and 1.');
    }
    if (keyframe.offset < last) {
      throw new R.intrinsics.TypeError('Keyframe offsets must be sorted.');
    }
    last = keyframe.offset;
  }
  const easings = (listOf(easingValue) ?? (easingValue === undefined ? [] : [easingValue])).map(String);
  for (const easing of easings) {
    if (binding.parseEasing(easing) === null) {
      throw new R.intrinsics.TypeError(`Invalid easing '${easing}'.`);
    }
  }
  if (easings.length > 0) {
    keyframes.forEach((keyframe, index) => {
      keyframe.easing = easings[index % easings.length];
    });
  }
  const composites = (listOf(compositeValue) ?? (compositeValue === undefined ? [] : [compositeValue])).map((value) =>
    toComposite(R, value),
  );
  if (composites.length > 0) {
    keyframes.forEach((keyframe, index) => {
      keyframe.composite = composites[index % composites.length];
    });
  }
  for (const keyframe of keyframes) {
    if (keyframe.offset !== null) {
      keyframe.computedOffset = keyframe.offset;
    }
  }
  return keyframes;
};

const pushKeyframes = (effect: EffectState): void => {
  binding.effectSetKeyframes(
    effect.rust,
    effect.keyframes.map((keyframe) => ({
      offset: keyframe.computedOffset,
      range: keyframe.range?.name ?? '',
      rangeOffset: keyframe.range?.pct ?? Number.NaN,
      easing: keyframe.easing,
      composite: COMPOSITES.indexOf(keyframe.composite),
      properties: keyframe.properties.map(([name]) => name),
      values: keyframe.properties.map(([, value]) => value),
    })),
  );
};

const checkPseudo = (R: Realm, pseudo: string | null | undefined): string | null => {
  if (pseudo === null || pseudo === undefined) {
    return null;
  }
  const name = binding.pseudoElementName(pseudo);
  if (name === null) {
    throw domException(R, 'SyntaxError', `'${pseudo}' is not a valid pseudo-element selector.`);
  }
  return name;
};

const pushTarget = (effect: EffectState): void => {
  binding.effectSetTarget(effect.rust, effect.target, effect.pseudo ?? undefined);
};

const makeEffect = (
  R: Realm,
  target: object | null,
  keyframes: object | null,
  options: unknown,
  newTarget?: AnyConstructor,
): object => {
  const timing = timingFrom(R, options);
  const record = typeof options === 'object' && options !== null ? (options as Record<string, unknown>) : {};
  const pseudo = checkPseudo(R, record.pseudoElement as string | null | undefined);
  const processed = processKeyframes(R, keyframes);
  const rust = binding.effectCreate();
  const effect = newEffect(R, rust, target === null ? 0 : nodeId(target), pseudo, newTarget);
  effectDropped.register(effect, rust);
  const state = effectOf(Platform.unwrap(effect)!);
  state.composite = record.composite === undefined ? 'replace' : coerceString(record.composite);
  state.iterationComposite = record.iterationComposite === 'accumulate' ? 'accumulate' : 'replace';
  binding.effectSetIterationComposite(rust, state.iterationComposite === 'accumulate');
  state.keyframes = processed;
  pushTiming(state, timing);
  pushKeyframes(state);
  binding.effectSetComposite(rust, COMPOSITES.indexOf(state.composite));
  pushTarget(state);
  return effect;
};

const constructAnimation = (
  R: Realm,
  effect: object | null,
  timeline: object | null | undefined,
  newTarget?: AnyConstructor,
): object => {
  sync();
  const rust = binding.animationCreate();
  const state = newAnimation(R, rust, AnimationKind.SCRIPT, newTarget);
  state.timeline = timeline === undefined ? documentTimeline(R, R.document) : timeline;
  pushTimeline(state);
  if (effect !== null) {
    setEffect(state, effect);
  }
  track(state);
  return state.self;
};

const PSEUDO_ORDER = ['', '::marker', '::before', '::after'];

const pseudoRank = (pseudo: string): number => {
  const index = PSEUDO_ORDER.indexOf(pseudo);
  return index === -1 ? 2.5 : index;
};

const treePath = (id: number): number[] => {
  const path: number[] = [];
  for (let node = id; node !== 0;) {
    const parent = parentOf(node);
    if (parent === 0) {
      break;
    }
    if (isShadowRootId(parent)) {
      path.push(-1);
      node = hooks.shadowHost(parent);
      continue;
    }
    path.push(indexOf(node));
    node = parent;
  }
  return path.reverse();
};

const compareTree = (a: number, b: number): number => {
  if (a === b) {
    return 0;
  }
  const left = treePath(a);
  const right = treePath(b);
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    if (left[index] !== right[index]) {
      return left[index] - right[index];
    }
  }
  return left.length - right.length;
};

const compareComposite = (a: CompositeKey, b: CompositeKey): number => {
  const rank = (state: CompositeKey): number =>
    state.owner === 0
      ? 2
      : state.kind === AnimationKind.CSS_TRANSITION
        ? 0
        : state.kind === AnimationKind.CSS_ANIMATION
          ? 1
          : 2;
  const difference = rank(a) - rank(b);
  if (difference !== 0) {
    return difference;
  }
  if (rank(a) === 2) {
    return a.sequence - b.sequence;
  }
  const tree = compareTree(a.owner, b.owner);
  if (tree !== 0) {
    return tree;
  }
  const pseudo = pseudoRank(a.pseudo) - pseudoRank(b.pseudo);
  if (pseudo !== 0) {
    return pseudo;
  }
  const position =
    (a.position ?? binding.animationCssIndex(a.rust)) - (b.position ?? binding.animationCssIndex(b.rust));
  if (position !== 0) {
    return position;
  }
  if (a.kind === AnimationKind.CSS_TRANSITION) {
    return a.name < b.name ? -1 : a.name > b.name ? 1 : a.sequence - b.sequence;
  }
  return a.sequence - b.sequence;
};

const relevant = (state: AnimationState): boolean => {
  const effect = effectState(state.effect);
  if (effect === null || state.replaceState === 'removed') {
    return false;
  }
  const current = currentTime(state);
  if (current === null && isProgress(state)) {
    return playState(state) !== 'idle';
  }
  const result = computed(effect, current, state.playbackRate);
  if (result.activeTime !== null) {
    return true;
  }
  const rate = state.playbackRate;
  const finished = playState(state) === 'finished';
  return (
    (result.phase === EffectPhase.ACTIVE && !finished) ||
    (rate > 0 && result.phase === EffectPhase.BEFORE) ||
    (rate < 0 && result.phase === EffectPhase.AFTER)
  );
};

const flush = (document: number): void => {
  syncStates(document);
  sync();
  binding.flushAnimations(document);
  sync();
};

const flushed = (state: AnimationState): AnimationState => {
  if (state.kind !== AnimationKind.SCRIPT && state.owner !== 0) {
    flush(ownerDocumentOf(state.owner));
  } else {
    sync();
  }
  return state;
};

const animationsIn = (include: (target: number, pseudo: string | null) => boolean): object[] => {
  const result: AnimationState[] = [];
  for (const ref of liveRealms) {
    const realm = ref.deref();
    const states = realm === undefined ? undefined : live.get(realm);
    if (realm === undefined || states === undefined) {
      liveRealms.delete(ref);
      continue;
    }
    if (realm.window !== undefined && EventTargetStateImpl.state(realm.window).closed) {
      continue;
    }
    for (const state of states) {
      const effect = effectState(state.effect);
      if (effect === null || effect.target === 0 || !include(effect.target, effect.pseudo)) {
        continue;
      }
      if (relevant(state)) {
        result.push(state);
      }
    }
  }
  return result.sort(compareComposite).map((state) => state.self);
};

const isDescendantOf = (node: number, root: number): boolean => {
  for (let current = node; current !== 0; current = parentOf(current)) {
    if (current === root) {
      return true;
    }
  }
  return false;
};

const commitStyles = (state: AnimationState): void => {
  const effect = effectState(state.effect);
  if (effect === null || effect.target === 0) {
    throw domException(state.realm, 'NoModificationAllowedError', 'The animation has no target element.');
  }
  const namespace = namespaceOf(effect.target);
  if (
    effect.pseudo !== null ||
    (namespace !== NamespaceCode.HTML && namespace !== NamespaceCode.SVG && namespace !== NamespaceCode.MATHML)
  ) {
    throw domException(state.realm, 'NoModificationAllowedError', 'The target cannot have a style attribute.');
  }
  flush(ownerDocumentOf(effect.target));
  const values = binding.animationCommitValues(state.rust);
  if (values === null) {
    throw domException(state.realm, 'InvalidStateError', 'The target element is not being rendered.');
  }
  const element = effect.target;
  const previous = getAttributeValue(element, 'style');
  let text = previous ?? '';
  for (let index = 0; index < values.length; index += 2) {
    const next = binding.styleSet(element, element, text, values[index], values[index + 1], false);
    if (next !== null) {
      text = next;
    }
  }
  if (text === previous) {
    return;
  }
  cePush();
  try {
    setAttributeValue(state.realm, element, 'style', text);
  } finally {
    cePop();
  }
};

const Animation = {
  construct(R: Realm, newTarget: AnyConstructor, effect: object | null = null, timeline?: object | null): object {
    return constructAnimation(R, effect, timeline, newTarget);
  },
  get_id: (_: Realm, self: Platform) => animationOf(self).id,
  set_id(_: Realm, self: Platform, value: string): void {
    animationOf(self).id = value;
  },
  get_effect: (_: Realm, self: Platform) => animationOf(self).effect,
  set_effect(_: Realm, self: Platform, effect: object | null): void {
    sync();
    setEffect(animationOf(self), effect);
  },
  get_timeline(_: Realm, self: Platform): object | null {
    const state = animationOf(self);
    return state.timeline !== null && state.timeline === unresolvedTimeline(state.realm) ? null : state.timeline;
  },
  set_timeline(_: Realm, self: Platform, timeline: object | null): void {
    sync();
    const state = animationOf(self);
    state.timelineOverride = true;
    setTimeline(state, timeline);
  },
  get_playbackRate: (_: Realm, self: Platform) => animationOf(self).playbackRate,
  set_playbackRate(_: Realm, self: Platform, rate: number): void {
    sync();
    const state = animationOf(self);
    state.pendingPlaybackRate = null;
    const previous = currentTime(state);
    const previousRate = state.playbackRate;
    state.playbackRate = rate;
    if (isProgress(state) && state.startTime !== null) {
      if (previousRate < 0 !== rate < 0) {
        const [start, end] = state.range ?? [0, 100];
        state.startTime = start + end - state.startTime;
      }
      updateFinished(state, true, false);
    } else if (previous !== null) {
      setCurrentTime(state, previous);
    } else {
      push(state);
    }
  },
  get_playState(_: Realm, self: Platform): string {
    return playState(flushed(animationOf(self)));
  },
  get_replaceState: (_: Realm, self: Platform) => animationOf(self).replaceState,
  get_pending(_: Realm, self: Platform): boolean {
    const state = flushed(animationOf(self));
    return state.pendingPlay || state.pendingPause;
  },
  get_ready: (_: Realm, self: Platform): Promise<unknown> => flushed(animationOf(self)).ready.promise,
  get_finished(_: Realm, self: Platform): Promise<unknown> {
    sync();
    return animationOf(self).finished.promise;
  },
  get_startTime(_: Realm, self: Platform): unknown {
    sync();
    const state = animationOf(self);
    return numberish(state, state.startTime);
  },
  set_startTime(_: Realm, self: Platform, value: unknown): void {
    sync();
    const state = animationOf(self);
    setStartTime(state, timeFrom(state, value));
  },
  get_currentTime(_: Realm, self: Platform): unknown {
    sync();
    const state = animationOf(self);
    return numberish(state, currentTime(state));
  },
  set_currentTime(_: Realm, self: Platform, value: unknown): void {
    sync();
    const state = animationOf(self);
    setCurrentTime(state, timeFrom(state, value));
  },
  get_overallProgress(_: Realm, self: Platform): number | null {
    sync();
    const state = animationOf(self);
    const current = currentTime(state);
    if (state.effect === null || current === null) {
      return null;
    }
    const end = effectEnd(state);
    if (end === 0) {
      return current < 0 ? 0 : 1;
    }
    return Math.min(Math.max(current / end, 0), 1);
  },
  get_rangeStart: (R: Realm, self: Platform) => rangeValue(R, animationOf(self).rangeStart),
  set_rangeStart(R: Realm, self: Platform, value: unknown): void {
    const state = animationOf(self);
    state.rangeStart = rangeFrom(R, value, false);
    state.rangeOverride[0] = true;
    rangeChanged(state);
  },
  get_rangeEnd: (R: Realm, self: Platform) => rangeValue(R, animationOf(self).rangeEnd),
  set_rangeEnd(R: Realm, self: Platform, value: unknown): void {
    const state = animationOf(self);
    state.rangeEnd = rangeFrom(R, value, true);
    state.rangeOverride[1] = true;
    rangeChanged(state);
  },
  cancel(_: Realm, self: Platform): void {
    sync();
    cancel(animationOf(self));
  },
  finish(_: Realm, self: Platform): void {
    sync();
    finish(animationOf(self));
  },
  play(_: Realm, self: Platform): void {
    const state = flushed(animationOf(self));
    state.styleOverride = true;
    play(state, true);
  },
  pause(_: Realm, self: Platform): void {
    const state = flushed(animationOf(self));
    state.styleOverride = true;
    pause(state);
  },
  updatePlaybackRate(_: Realm, self: Platform, rate: number): void {
    sync();
    const state = animationOf(self);
    const previous = playState(state);
    state.pendingPlaybackRate = rate;
    if (state.pendingPlay || state.pendingPause) {
      return;
    }
    if (previous === 'idle' || previous === 'paused') {
      applyPendingRate(state);
      push(state);
    } else if (previous === 'finished') {
      const unconstrained = currentTime(state, true);
      const time = timelineTime(state);
      if (unconstrained !== null && time !== null) {
        state.startTime = rate === 0 ? time : time - unconstrained / rate;
      }
      applyPendingRate(state);
      updateFinished(state, false, false);
    } else {
      play(state, false);
    }
  },
  reverse(_: Realm, self: Platform): void {
    sync();
    const state = animationOf(self);
    if (timelineTime(state) === null) {
      throw domException(state.realm, 'InvalidStateError', 'The animation has no active timeline.');
    }
    const original = state.pendingPlaybackRate;
    state.pendingPlaybackRate = effectiveRate(state) === 0 ? 0 : -effectiveRate(state);
    try {
      play(state, true);
    } catch (error) {
      state.pendingPlaybackRate = original;
      throw error;
    }
  },
  persist(_: Realm, self: Platform): void {
    const state = animationOf(self);
    state.replaceState = 'persisted';
    binding.animationSetRemoved(state.rust, false);
    liveOf(state.realm).add(state);
  },
  commitStyles(_: Realm, self: Platform): void {
    sync();
    commitStyles(animationOf(self));
  },
};

const CSSAnimation = {
  get_animationName: (_: Realm, self: Platform) => animationOf(self).name,
};

const CSSTransition = {
  get_transitionProperty: (_: Realm, self: Platform) => animationOf(self).name,
};

const localTime = (effect: EffectState): { local: number | null; rate: number } => {
  const animation = effect.animation;
  if (animation === null) {
    return { local: null, rate: 1 };
  }
  return { local: currentTime(animation), rate: animation.playbackRate };
};

const AnimationEffect = {
  getTiming(R: Realm, self: Platform): object {
    const effect = effectOf(self);
    if (effect.animation !== null) {
      flushed(effect.animation);
    } else {
      sync();
    }
    const timing = timingOf(effect);
    return Object.assign(new R.intrinsics.Object(), timing);
  },
  getComputedTiming(R: Realm, self: Platform): object {
    sync();
    const effect = effectOf(self);
    const timing = timingOf(effect);
    const { local, rate } = localTime(effect);
    const result = computed(effect, local, rate);
    const progress = effect.animation !== null && isProgress(effect.animation);
    const time = (value: number | null): unknown =>
      value === null ? null : progress ? unitValue(R, value, 'percent') : value;
    return Object.assign(new R.intrinsics.Object(), {
      ...timing,
      fill: fill(timing.fill),
      duration: time(Number.isNaN(result.duration) ? 0 : result.duration),
      startTime: time(0),
      endTime: time(result.endTime),
      activeDuration: time(result.activeDuration),
      localTime: time(local),
      progress: result.progress,
      currentIteration: result.iteration,
    });
  },
  updateTiming(R: Realm, self: Platform, input: Record<string, unknown> = {}): void {
    sync();
    const effect = effectOf(self);
    checkTiming(R, input);
    const timing = timingOf(effect);
    const bits: Record<string, number> = {
      delay: 1,
      endDelay: 2,
      fill: 4,
      iterationStart: 8,
      iterations: 16,
      duration: 32,
      direction: 64,
      easing: 128,
    };
    let overridden = 0;
    for (const key of Object.keys(bits)) {
      if (input[key] !== undefined) {
        setProperty(timing, key, input[key]);
        overridden |= bits[key];
      }
    }
    timing.easing = binding.parseEasing(timing.easing) ?? 'linear';
    pushTiming(effect, timing, effect.css ? overridden : 0);
    if (effect.animation !== null) {
      updateFinished(effect.animation, false, false);
    }
  },
};

const KeyframeEffect = {
  construct(R: Realm, newTarget: AnyConstructor, ...args: unknown[]): object {
    if (args.length === 1) {
      const source = effectOf(Platform.unwrap(args[0] as object)!);
      const keyframes = source.css ? cssKeyframes(source) : source.keyframes;
      const effect = makeEffect(
        R,
        source.target === 0 ? null : wrap(source.target),
        null,
        {
          ...timingOf(source),
          composite: source.composite,
          iterationComposite: source.iterationComposite,
          pseudoElement: source.pseudo,
        },
        newTarget,
      );
      const state = effectOf(Platform.unwrap(effect)!);
      state.keyframes = keyframes.map((keyframe) => ({ ...keyframe, properties: [...keyframe.properties] }));
      pushKeyframes(state);
      return effect;
    }
    return makeEffect(R, args[0] as object | null, args[1] as object | null, args[2], newTarget);
  },
  get_target(_: Realm, self: Platform): object | null {
    const effect = effectOf(self);
    return effect.target === 0 ? null : wrap(effect.target);
  },
  set_target(_: Realm, self: Platform, target: object | null): void {
    const effect = effectOf(self);
    effect.target = target === null ? 0 : nodeId(target);
    effect.keep = effect.target === 0 ? undefined : retain(effect.target);
    pushTarget(effect);
  },
  get_pseudoElement: (_: Realm, self: Platform) => effectOf(self).pseudo,
  set_pseudoElement(R: Realm, self: Platform, value: string | null): void {
    const effect = effectOf(self);
    effect.pseudo = checkPseudo(R, value);
    pushTarget(effect);
  },
  get_iterationComposite: (_: Realm, self: Platform) => effectOf(self).iterationComposite,
  set_iterationComposite(_: Realm, self: Platform, value: string): void {
    const effect = effectOf(self);
    effect.iterationComposite = value;
    binding.effectSetIterationComposite(effect.rust, value === 'accumulate');
  },
  get_composite: (_: Realm, self: Platform) => effectOf(self).composite,
  set_composite(_: Realm, self: Platform, value: string): void {
    const effect = effectOf(self);
    effect.composite = value;
    binding.effectSetComposite(effect.rust, COMPOSITES.indexOf(value));
  },
  getKeyframes(R: Realm, self: Platform): object[] {
    sync();
    const effect = effectOf(self);
    const keyframes = effect.css ? cssKeyframes(effect) : effect.keyframes;
    return keyframes.map((keyframe) => {
      const range = keyframe.range ?? null;
      const result = Object.assign(new R.intrinsics.Object(), {
        offset:
          range === null ? keyframe.offset : rangeValue(R, { name: range.name, offset: { pct: range.pct, px: 0 } }),
        computedOffset:
          range === null
            ? keyframe.computedOffset
            : effect.css
              ? effect.animation !== null && effect.animation.named.length > 0
                ? keyframe.computedOffset
                : null
              : computedTimelineOffset(effect, range),
        easing: keyframe.easing,
        composite: keyframe.composite,
      });
      for (const [name, value] of keyframe.properties) {
        setProperty(result, idlName(name), value);
      }
      return result;
    });
  },
  setKeyframes(R: Realm, self: Platform, keyframes: object | null): void {
    sync();
    const effect = effectOf(self);
    effect.keyframes = processKeyframes(R, keyframes);
    effect.css = false;
    pushKeyframes(effect);
  },
};

const cssKeyframes = (effect: EffectState): Keyframe[] => {
  return binding.effectKeyframes(effect.rust).map((keyframe) => ({
    offset: keyframe.offset,
    range: keyframe.range === '' ? null : { name: keyframe.range, pct: keyframe.rangeOffset },
    computedOffset: keyframe.offset,
    easing: keyframe.easing,
    composite: COMPOSITES[keyframe.composite] ?? 'auto',
    properties: keyframe.properties.map((name, index): [string, string] => [name, keyframe.values[index]]),
  }));
};

const Animatable = {
  animate(R: Realm, self: Platform, keyframes: object | null, options: unknown): object {
    sync();
    const target = wrap(NodeImpl.id(self as NodeImpl))!;
    const effect = makeEffect(R, target, keyframes, options);
    const record = typeof options === 'object' && options !== null ? (options as Record<string, unknown>) : {};
    const timeline = 'timeline' in record && record.timeline !== undefined ? record.timeline : undefined;
    const animation = constructAnimation(R, effect, timeline);
    const state = animationOf(Platform.unwrap(animation)!);
    state.id = record.id === undefined ? '' : coerceString(record.id);
    state.rangeStart = rangeFrom(R, record.rangeStart, false);
    state.rangeEnd = rangeFrom(R, record.rangeEnd, true);
    updateRange(state);
    play(state, true);
    return animation;
  },
  getAnimations(
    R: Realm,
    self: Platform,
    options: { subtree?: boolean; pseudoElement?: string | null } = {},
  ): object[] {
    const id = NodeImpl.id(self as NodeImpl);
    flush(ownerDocumentOf(id));
    const subtree = options.subtree === true;
    let pseudo: string | null = null;
    if (options.pseudoElement !== undefined && options.pseudoElement !== null) {
      pseudo = binding.pseudoElementName(options.pseudoElement);
      if (pseudo === null) {
        throw domException(R, 'SyntaxError', `'${options.pseudoElement}' is not a valid pseudo-element selector.`);
      }
    }
    return animationsIn((target, effectPseudo) => {
      if (subtree) {
        return isDescendantOf(target, id) && (pseudo === null || effectPseudo === pseudo);
      }
      return target === id && effectPseudo === pseudo;
    });
  },
};

const DocumentOrShadowRoot = {
  getAnimations(R: Realm, self: Platform): object[] {
    const id = NodeImpl.id(self as NodeImpl);
    flush(ownerDocumentOf(id));
    return animationsIn((target) => target !== id && isDescendantOf(target, id));
  },
};

const cssEvents = (state: AnimationState): void => {
  if (state.kind === AnimationKind.SCRIPT) {
    return;
  }
  const effect = effectState(state.effect);
  const current = currentTime(state);
  const idle = playState(state) === 'idle';
  let phase: number =
    idle || current === null ? EffectPhase.IDLE : current < 0 ? EffectPhase.BEFORE : EffectPhase.AFTER;
  let iteration: number | null = null;
  let delay = 0;
  let duration = 0;
  let iterationStart = 0;
  let start = 0;
  let end = 0;
  if (effect !== null) {
    const result = computed(effect, idle ? null : current, state.playbackRate);
    const timing = timingOf(effect);
    phase = idle ? EffectPhase.IDLE : result.phase;
    iteration = result.iteration;
    delay = timing.delay;
    duration = timing.duration === 'auto' ? 0 : (timing.duration as number);
    iterationStart = timing.iterationStart;
    start = Math.max(Math.min(-delay, result.activeDuration), 0);
    end = Math.max(Math.min(result.endTime - delay, result.activeDuration), 0);
  }
  const previous = state.phase;
  state.phase = phase;
  const previousIteration = state.iteration;
  state.iteration = iteration;
  const target = state.owner !== 0 ? state.owner : phase === EffectPhase.IDLE ? state.lastOwner : 0;
  if (target === 0) {
    return;
  }
  const scheduled = (elapsed: number): number | null => {
    if (isProgress(state)) {
      return renderingTime(state.realm);
    }
    if (state.startTime === null || state.playbackRate === 0) {
      return timelineTime(state);
    }
    return state.startTime + (delay + elapsed) / state.playbackRate;
  };
  const boundary =
    iteration !== null && previousIteration !== null && iteration < previousIteration
      ? iteration + 1
      : (iteration ?? 0);
  const events: [string, number][] = [];
  if (state.kind === AnimationKind.CSS_ANIMATION) {
    if ((previous === EffectPhase.IDLE || previous === EffectPhase.BEFORE) && phase === EffectPhase.ACTIVE) {
      events.push(['animationstart', start]);
    } else if ((previous === EffectPhase.IDLE || previous === EffectPhase.BEFORE) && phase === EffectPhase.AFTER) {
      events.push(['animationstart', start], ['animationend', end]);
    } else if (previous === EffectPhase.ACTIVE && phase === EffectPhase.BEFORE) {
      events.push(['animationend', start]);
    } else if (
      previous === EffectPhase.ACTIVE &&
      phase === EffectPhase.ACTIVE &&
      iteration !== previousIteration &&
      iteration !== null
    ) {
      events.push(['animationiteration', (boundary - iterationStart) * duration]);
    } else if (previous === EffectPhase.ACTIVE && phase === EffectPhase.AFTER) {
      events.push(['animationend', end]);
    } else if (previous === EffectPhase.AFTER && phase === EffectPhase.ACTIVE) {
      events.push(['animationstart', end]);
    } else if (previous === EffectPhase.AFTER && phase === EffectPhase.BEFORE) {
      events.push(['animationstart', end], ['animationend', start]);
    } else if (previous !== EffectPhase.IDLE && previous !== EffectPhase.AFTER && phase === EffectPhase.IDLE) {
      events.push(['animationcancel', state.cancelElapsed]);
    }
  } else {
    if (previous === EffectPhase.IDLE && phase === EffectPhase.BEFORE) {
      events.push(['transitionrun', start]);
    } else if (previous === EffectPhase.IDLE && phase === EffectPhase.ACTIVE) {
      events.push(['transitionrun', start], ['transitionstart', start]);
    } else if (previous === EffectPhase.IDLE && phase === EffectPhase.AFTER) {
      events.push(['transitionrun', start], ['transitionstart', start], ['transitionend', end]);
    } else if (previous === EffectPhase.BEFORE && phase === EffectPhase.ACTIVE) {
      events.push(['transitionstart', start]);
    } else if (previous === EffectPhase.BEFORE && phase === EffectPhase.AFTER) {
      events.push(['transitionstart', start], ['transitionend', end]);
    } else if (previous === EffectPhase.ACTIVE && phase === EffectPhase.AFTER) {
      events.push(['transitionend', end]);
    } else if (previous === EffectPhase.ACTIVE && phase === EffectPhase.BEFORE) {
      events.push(['transitionend', start]);
    } else if (previous === EffectPhase.AFTER && phase === EffectPhase.ACTIVE) {
      events.push(['transitionstart', end]);
    } else if (previous === EffectPhase.AFTER && phase === EffectPhase.BEFORE) {
      events.push(['transitionstart', end], ['transitionend', start]);
    } else if (previous !== EffectPhase.IDLE && previous !== EffectPhase.AFTER && phase === EffectPhase.IDLE) {
      events.push(['transitioncancel', state.cancelElapsed]);
    }
  }
  let time: number | null = Number.NEGATIVE_INFINITY;
  for (const [type, elapsed] of events) {
    const own = scheduled(elapsed);
    time = own === null || time === null ? null : Math.max(own, time);
    const init =
      state.kind === AnimationKind.CSS_ANIMATION
        ? { animationName: state.name, elapsedTime: elapsed / 1000, pseudoElement: state.pseudo, animation: state.self }
        : { propertyName: state.name, elapsedTime: elapsed / 1000, pseudoElement: state.pseudo, animation: state.self };
    const iface = state.kind === AnimationKind.CSS_ANIMATION ? IFACE.AnimationEvent : IFACE.TransitionEvent;
    queueEvent(state, true, time, () => {
      const object = wrap(target);
      if (object !== null) {
        fire(state.realm, object, type, { bubbles: true, ...init }, iface);
      }
    });
  }
};

const needsFrames = (state: AnimationState): boolean => {
  if (state.pendingPlay || state.pendingPause) {
    return true;
  }
  return !isProgress(state) && playState(state) === 'running';
};

const replaceable = (state: AnimationState): boolean => {
  const effect = effectState(state.effect);
  return (
    state.owner === 0 &&
    state.replaceState !== 'removed' &&
    effect !== null &&
    effect.target !== 0 &&
    state.timeline !== null &&
    !isProgress(state) &&
    playState(state) === 'finished' &&
    computed(effect, currentTime(state), state.playbackRate).activeTime !== null
  );
};

const removeReplaced = (states: AnimationState[]): void => {
  const candidates = states.filter(replaceable);
  if (candidates.length < 2) {
    return;
  }
  candidates.sort(compareComposite);
  const covered = new Map<string, Set<string>>();
  for (let index = candidates.length - 1; index >= 0; index--) {
    const state = candidates[index];
    const effect = effectState(state.effect)!;
    const key = `${effect.target}${effect.pseudo ?? ''}`;
    let properties = covered.get(key);
    if (properties === undefined) {
      properties = new Set();
      covered.set(key, properties);
    }
    const targeted = binding.effectTargetProperties(effect.rust);
    if (state.replaceState === 'active' && properties.size > 0 && targeted.every((name) => properties.has(name))) {
      state.replaceState = 'removed';
      binding.animationSetRemoved(state.rust, true);
      playbackEvent(state, 'remove', currentTime(state), timelineTime(state));
    }
    for (const name of targeted) {
      properties.add(name);
    }
  }
};

export const updateAnimations = (R: Realm): boolean => {
  const document = R.document;
  sync();
  if (binding.mayAnimate(document)) {
    flush(document);
  }
  const states = [...(live.get(R) ?? [])];
  sharingTimelineLookups(() => {
    for (const state of states) {
      if (state.timelineSpec !== null && state.timelineSpec[0] !== 'auto') {
        applyCssTimeline(state);
      }
    }
  });
  updateProgressTimelines(R);
  for (const state of states) {
    if (isProgress(state)) {
      updateRange(state);
      autoAlignStart(state);
    }
  }
  for (const state of states) {
    if (state.pendingPlay || state.pendingPause) {
      runPending(state);
    }
  }
  for (const state of states) {
    updateFinished(state, false, false);
  }
  for (const state of states) {
    cssEvents(state);
  }
  removeReplaced(states);
  const set = live.get(R) ?? new Set();
  for (const state of states) {
    const finishedTransition =
      state.kind === AnimationKind.CSS_TRANSITION &&
      state.phase === EffectPhase.AFTER &&
      playState(state) === 'finished';
    if (
      (state.owner === 0 || finishedTransition) &&
      !needsFrames(state) &&
      !relevant(state) &&
      (state.phase === EffectPhase.IDLE || finishedTransition)
    ) {
      set.delete(state);
    } else if (state.owner === 0 && playState(state) === 'idle' && state.phase === EffectPhase.IDLE) {
      set.delete(state);
    }
  }
  if (set.size === 0) {
    live.delete(R);
  }
  if ([...set].some(needsFrames) || (pendingEvents.get(R)?.length ?? 0) > 0) {
    scheduleRendering(R);
  }
  return states.length > 0 || (pendingEvents.get(R)?.length ?? 0) > 0;
};

const compareEvents = (a: QueuedEvent, b: QueuedEvent): number =>
  a.time - b.time ||
  Number(a.css) - Number(b.css) ||
  (a.key.sequence === b.key.sequence ? 0 : compareComposite(a.key, b.key)) ||
  a.order - b.order;

export const dispatchAnimationEvents = (R: Realm, done: () => void): void => {
  const queue = pendingEvents.get(R) ?? [];
  pendingEvents.delete(R);
  queue.sort(compareEvents);
  let index = 0;
  const next = (): void => {
    if (R.window !== undefined && EventTargetStateImpl.state(R.window).closed) {
      return;
    }
    if (index === queue.length) {
      done();
      return;
    }
    queue[index++].run();
    afterMicrotasks(next);
  };
  next();
};

export const animationsWanted = (R: Realm): boolean => {
  const set = live.get(R);
  if (set !== undefined && [...set].some(needsFrames)) {
    return true;
  }
  return R.window !== undefined && binding.mayAnimate(R.document);
};

export const noteStyleAttribute = (element: number, value: string | null): void => {
  if (value !== null && kindOf(element) === NodeType.ELEMENT && /anim|transition/i.test(value)) {
    binding.noteMayAnimate(ownerDocumentOf(element));
  }
};

export const animationImplementations: Record<string, Record<string, unknown>> = {
  Animation,
  CSSAnimation,
  CSSTransition,
  AnimationEffect,
  KeyframeEffect,
  Element: Animatable,
  Document: DocumentOrShadowRoot,
  ShadowRoot: DocumentOrShadowRoot,
};
