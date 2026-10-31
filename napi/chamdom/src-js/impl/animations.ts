import { IFACE } from '../generated/ids.ts'
import { domException } from '../errors.ts'
import { ELEMENT_NODE, binding } from '../native.ts'
import { EventTargetStateImpl, NodeImpl, StateImpl } from '../objects.ts'
import { Platform, create } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { documentRealms, nodeId, ownerDocumentOf, wrap } from '../wrap.ts'
import { fire } from './events.ts'
import { getAttributeValue, setAttributeValue } from './element.ts'
import { cePop, cePush } from './custom-elements.ts'
import { hooks } from './hooks.ts'
import { indexOf, isShadowRootId, kindOf, parentOf } from './tree.ts'
import { documentTimeline, renderingTime, scheduleRendering, timelineState } from './rendering.ts'

const SCRIPT = 0
const CSS_ANIMATION = 1
const CSS_TRANSITION = 2

const BEFORE = 0
const ACTIVE = 1
const AFTER = 2
const IDLE = 3

const FILLS = ['none', 'forwards', 'backwards', 'both', 'auto']
const DIRECTIONS = ['normal', 'reverse', 'alternate', 'alternate-reverse']
const COMPOSITES = ['replace', 'add', 'accumulate', 'auto']

interface Deferred {
  promise: Promise<unknown>
  resolve: (value: unknown) => void
  reject: (reason: unknown) => void
  settled: boolean
}

interface Keyframe {
  offset: number | null
  computedOffset: number
  easing: string
  composite: string
  properties: [string, string][]
}

interface EffectState {
  realm: Realm
  rust: number
  target: number
  pseudo: string | null
  composite: string
  keyframes: Keyframe[]
  css: boolean
  animation: AnimationState | null
}

interface AnimationState {
  realm: Realm
  rust: number
  kind: number
  self: object
  effect: object | null
  timeline: object | null
  startTime: number | null
  holdTime: number | null
  playbackRate: number
  pendingPlaybackRate: number | null
  pendingPlay: boolean
  pendingPause: boolean
  ready: Deferred
  finished: Deferred
  previousCurrentTime: number | null
  finishPending: boolean
  replaceState: string
  id: string
  name: string
  owner: number
  pseudo: string
  styleOverride: boolean
  sequence: number
  phase: number
  iteration: number | null
  cancelElapsed: number
}

class AnimationImpl extends EventTargetStateImpl<AnimationState> {}
class KeyframeEffectImpl extends StateImpl<EffectState> {}

const animationOf = (self: Platform): AnimationState => EventTargetStateImpl.state(self as AnimationImpl)
const effectOf = (self: Platform): EffectState => StateImpl.state(self as KeyframeEffectImpl)
const effectState = (effect: object | null): EffectState | null =>
  effect === null ? null : effectOf(Platform.unwrap(effect)!)

const byRust = new Map<number, WeakRef<object>>()
const live = new Map<Realm, Set<AnimationState>>()
const pendingEvents = new Map<Realm, { time: number; order: number; run: () => void }[]>()
let sequence = 0
let eventOrder = 0

const dropped = new FinalizationRegistry<{ animation: number; effect: number }>(({ animation, effect }) => {
  byRust.delete(animation)
  binding.animationDrop(animation)
  if (effect !== 0) {
    binding.effectDrop(effect)
  }
})

const effectDropped = new FinalizationRegistry<number>((effect) => binding.effectDrop(effect))

const liveOf = (R: Realm): Set<AnimationState> => {
  let set = live.get(R)
  if (set === undefined) {
    set = new Set()
    live.set(R, set)
  }
  return set
}

function deferred(R: Realm, resolved?: unknown): Deferred {
  let resolve!: (value: unknown) => void
  let reject!: (reason: unknown) => void
  const promise = new R.intrinsics.Promise((res, rej) => {
    resolve = res
    reject = rej
  }) as Promise<unknown>
  promise.catch(() => {})
  const result: Deferred = { promise, resolve, reject, settled: false }
  if (resolved !== undefined) {
    resolve(resolved)
    result.settled = true
  }
  return result
}

const settle = (value: Deferred, result: unknown): void => {
  if (!value.settled) {
    value.settled = true
    value.resolve(result)
  }
}

const abort = (state: AnimationState, value: Deferred): void => {
  if (!value.settled) {
    value.settled = true
    value.reject(domException(state.realm, 'AbortError', 'The animation was aborted.'))
  }
}

const nullable = (value: number): number | null => (Number.isNaN(value) ? null : value)

function timelineTime(state: AnimationState): number | null {
  if (state.timeline === null) {
    return null
  }
  const timeline = timelineState(state.timeline)
  const realm = documentRealms[timeline.document]
  if (realm === undefined || realm.document !== timeline.document || realm.window === undefined) {
    return null
  }
  if (EventTargetStateImpl.state(realm.window).closed) {
    return null
  }
  return renderingTime(realm) - timeline.origin
}

function currentTime(state: AnimationState, ignoreHold = false): number | null {
  if (state.holdTime !== null && !ignoreHold) {
    return state.holdTime
  }
  const time = timelineTime(state)
  if (time === null || state.startTime === null) {
    return null
  }
  return (time - state.startTime) * state.playbackRate
}

interface Computed {
  endTime: number
  activeDuration: number
  activeTime: number | null
  progress: number | null
  iteration: number | null
  phase: number
}

function computed(effect: EffectState, local: number | null, rate: number): Computed {
  const values = binding.effectComputedTiming(effect.rust, local ?? Number.NaN, rate)
  return {
    endTime: values[0],
    activeDuration: values[1],
    activeTime: nullable(values[2]),
    progress: nullable(values[3]),
    iteration: nullable(values[4]),
    phase: values[5],
  }
}

interface Timing {
  delay: number
  endDelay: number
  fill: string
  iterationStart: number
  iterations: number
  duration: number | string
  direction: string
  easing: string
}

function timingOf(effect: EffectState): Timing {
  const values = binding.effectTiming(effect.rust) ?? []
  const number = (index: number): number => values[index] as number
  return {
    delay: number(0),
    endDelay: number(1),
    fill: FILLS[number(2)],
    iterationStart: number(3),
    iterations: number(4),
    duration: Number.isNaN(number(5)) ? 'auto' : number(5),
    direction: DIRECTIONS[number(6)],
    easing: values[7] as string,
  }
}

function pushTiming(effect: EffectState, timing: Timing, overridden = 0): void {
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
  )
}

const effectEnd = (state: AnimationState): number => {
  const effect = effectState(state.effect)
  return effect === null ? 0 : computed(effect, null, 1).endTime
}

const effectiveRate = (state: AnimationState): number => state.pendingPlaybackRate ?? state.playbackRate

function playState(state: AnimationState): string {
  const current = currentTime(state)
  if (current === null && state.startTime === null && !state.pendingPlay && !state.pendingPause) {
    return 'idle'
  }
  if (state.pendingPause || (state.startTime === null && !state.pendingPlay)) {
    return 'paused'
  }
  if (
    current !== null &&
    ((effectiveRate(state) > 0 && current >= effectEnd(state)) || (effectiveRate(state) < 0 && current <= 0))
  ) {
    return 'finished'
  }
  return 'running'
}

function push(state: AnimationState): void {
  binding.animationSetTiming(
    state.rust,
    state.startTime ?? Number.NaN,
    state.holdTime ?? Number.NaN,
    state.playbackRate,
  )
  const set = liveOf(state.realm)
  if (state.owner !== 0 || state.pendingPlay || state.pendingPause || playState(state) !== 'idle') {
    set.add(state)
    if (state.pendingPlay || state.pendingPause || playState(state) === 'running') {
      scheduleRendering(state.realm)
    }
  }
}

function pushTimeline(state: AnimationState): void {
  if (state.timeline === null) {
    binding.animationSetTimeline(state.rust, 0, 0)
    return
  }
  const timeline = timelineState(state.timeline)
  binding.animationSetTimeline(state.rust, timeline.document, timeline.origin)
}

function applyPendingRate(state: AnimationState): void {
  if (state.pendingPlaybackRate !== null) {
    state.playbackRate = state.pendingPlaybackRate
    state.pendingPlaybackRate = null
  }
}

function queueEvent(R: Realm, time: number | null, run: () => void): void {
  let queue = pendingEvents.get(R)
  if (queue === undefined) {
    queue = []
    pendingEvents.set(R, queue)
  }
  queue.push({ time: time ?? Number.POSITIVE_INFINITY, order: eventOrder++, run })
  scheduleRendering(R)
}

function playbackEvent(state: AnimationState, type: string, current: number | null, time: number | null): void {
  const timeline = timelineTime(state)
  queueEvent(state.realm, time, () => {
    fire(state.realm, state.self, type, { currentTime: current, timelineTime: timeline }, IFACE.AnimationPlaybackEvent)
  })
}

function finishNotification(state: AnimationState): void {
  state.finishPending = false
  if (playState(state) !== 'finished') {
    return
  }
  settle(state.finished, state.self)
  const end = effectEnd(state)
  const scheduled =
    state.startTime === null || state.playbackRate === 0
      ? timelineTime(state)
      : state.startTime + end / state.playbackRate
  playbackEvent(state, 'finish', currentTime(state), scheduled)
}

function updateFinished(state: AnimationState, didSeek: boolean, synchronous: boolean): void {
  const unconstrained = didSeek ? currentTime(state) : currentTime(state, true)
  if (unconstrained !== null && state.startTime !== null && !state.pendingPlay && !state.pendingPause) {
    const end = effectEnd(state)
    if (state.playbackRate > 0 && unconstrained >= end) {
      state.holdTime = didSeek ? unconstrained : Math.max(state.previousCurrentTime ?? end, end)
    } else if (state.playbackRate < 0 && unconstrained <= 0) {
      state.holdTime = didSeek ? unconstrained : Math.min(state.previousCurrentTime ?? 0, 0)
    } else if (state.playbackRate !== 0 && timelineTime(state) !== null) {
      if (didSeek && state.holdTime !== null) {
        state.startTime = timelineTime(state)! - state.holdTime / state.playbackRate
      }
      state.holdTime = null
    }
  }
  push(state)
  state.previousCurrentTime = currentTime(state)
  const finished = playState(state) === 'finished'
  if (finished && !state.finished.settled) {
    if (synchronous) {
      finishNotification(state)
    } else if (!state.finishPending) {
      state.finishPending = true
      queueMicrotask(() => {
        if (state.finishPending) {
          finishNotification(state)
        }
      })
    }
  }
  if (!finished && state.finished.settled) {
    state.finished = deferred(state.realm)
    state.finishPending = false
  }
}

function silentlySetCurrentTime(state: AnimationState, seek: number | null): void {
  if (seek === null) {
    if (currentTime(state) !== null) {
      throw new state.realm.intrinsics.TypeError('The current time cannot be set to null.')
    }
    return
  }
  const time = timelineTime(state)
  if (state.holdTime !== null || state.startTime === null || time === null || state.playbackRate === 0) {
    state.holdTime = seek
  } else {
    state.startTime = time - seek / state.playbackRate
  }
  if (time === null) {
    state.startTime = null
  }
  state.previousCurrentTime = null
}

function setCurrentTime(state: AnimationState, seek: number | null): void {
  silentlySetCurrentTime(state, seek)
  if (state.pendingPause) {
    state.holdTime = seek
    applyPendingRate(state)
    state.startTime = null
    state.pendingPause = false
    settle(state.ready, state.self)
  }
  updateFinished(state, true, false)
}

function setStartTime(state: AnimationState, start: number | null): void {
  const time = timelineTime(state)
  if (time === null && start !== null) {
    state.holdTime = null
  }
  const previous = currentTime(state)
  applyPendingRate(state)
  state.startTime = start
  if (start !== null) {
    if (state.playbackRate !== 0) {
      state.holdTime = null
    }
  } else {
    state.holdTime = previous
  }
  if (state.pendingPlay || state.pendingPause) {
    state.pendingPlay = false
    state.pendingPause = false
    settle(state.ready, state.self)
  }
  updateFinished(state, true, false)
}

function play(state: AnimationState, autoRewind: boolean): void {
  const abortedPause = state.pendingPause
  let pendingReady = false
  let seek: number | null = null
  const current = currentTime(state)
  const end = effectEnd(state)
  if (autoRewind) {
    if (effectiveRate(state) >= 0 && (current === null || current < 0 || current >= end)) {
      seek = 0
    } else if (effectiveRate(state) < 0 && (current === null || current <= 0 || current > end)) {
      if (end === Number.POSITIVE_INFINITY) {
        throw domException(state.realm, 'InvalidStateError', 'The animation has an infinite end time.')
      }
      seek = end
    }
  }
  if (seek === null && state.startTime === null && current === null) {
    seek = 0
  }
  if (seek !== null) {
    state.holdTime = seek
  }
  if (state.holdTime !== null) {
    state.startTime = null
  }
  if (state.pendingPlay || state.pendingPause) {
    state.pendingPlay = false
    state.pendingPause = false
    pendingReady = true
  }
  if (state.holdTime === null && seek === null && !abortedPause && state.pendingPlaybackRate === null) {
    return
  }
  if (!pendingReady) {
    state.ready = deferred(state.realm)
  }
  state.pendingPlay = true
  updateFinished(state, false, false)
}

function pause(state: AnimationState): void {
  if (state.pendingPause || playState(state) === 'paused') {
    return
  }
  let seek: number | null = null
  if (currentTime(state) === null) {
    if (state.playbackRate >= 0) {
      seek = 0
    } else {
      const end = effectEnd(state)
      if (end === Number.POSITIVE_INFINITY) {
        throw domException(state.realm, 'InvalidStateError', 'The animation has an infinite end time.')
      }
      seek = end
    }
  }
  if (seek !== null) {
    state.holdTime = seek
  }
  let pendingReady = false
  if (state.pendingPlay) {
    state.pendingPlay = false
    pendingReady = true
  }
  if (!pendingReady) {
    state.ready = deferred(state.realm)
  }
  state.pendingPause = true
  updateFinished(state, false, false)
}

function resetPendingTasks(state: AnimationState): void {
  if (!state.pendingPlay && !state.pendingPause) {
    return
  }
  state.pendingPlay = false
  state.pendingPause = false
  applyPendingRate(state)
  abort(state, state.ready)
  state.ready = deferred(state.realm, state.self)
}

function activeTimeBoth(state: AnimationState): number {
  const effect = effectState(state.effect)
  const current = currentTime(state)
  if (effect === null || current === null) {
    return 0
  }
  const timing = timingOf(effect)
  const result = computed(effect, current, state.playbackRate)
  const delay = timing.delay
  return Math.max(Math.min(current - delay, result.activeDuration), 0)
}

function cancel(state: AnimationState): void {
  if (playState(state) !== 'idle') {
    state.cancelElapsed = activeTimeBoth(state)
    resetPendingTasks(state)
    abort(state, state.finished)
    state.finished = deferred(state.realm)
    state.finishPending = false
    playbackEvent(state, 'cancel', null, timelineTime(state))
  }
  state.holdTime = null
  state.startTime = null
  push(state)
}

function finish(state: AnimationState): void {
  const rate = effectiveRate(state)
  const end = effectEnd(state)
  if (rate === 0 || (rate > 0 && end === Number.POSITIVE_INFINITY)) {
    throw domException(state.realm, 'InvalidStateError', 'The animation cannot be finished.')
  }
  applyPendingRate(state)
  const limit = state.playbackRate > 0 ? end : 0
  silentlySetCurrentTime(state, limit)
  const time = timelineTime(state)
  if (state.startTime === null && time !== null) {
    state.startTime = time - limit / state.playbackRate
  }
  if (state.pendingPause && state.startTime !== null) {
    state.holdTime = null
    state.pendingPause = false
    settle(state.ready, state.self)
  }
  if (state.pendingPlay && state.startTime !== null) {
    state.pendingPlay = false
    settle(state.ready, state.self)
  }
  updateFinished(state, true, true)
}

function runPending(state: AnimationState): void {
  const ready = timelineTime(state)
  if (ready === null) {
    return
  }
  if (state.pendingPlay) {
    state.pendingPlay = false
    if (state.holdTime !== null) {
      applyPendingRate(state)
      state.startTime = state.playbackRate === 0 ? ready : ready - state.holdTime / state.playbackRate
      if (state.playbackRate !== 0) {
        state.holdTime = null
      }
    } else if (state.startTime !== null && state.pendingPlaybackRate !== null) {
      const match = (ready - state.startTime) * state.playbackRate
      applyPendingRate(state)
      if (state.playbackRate === 0) {
        state.holdTime = match
      } else {
        state.startTime = ready - match / state.playbackRate
      }
    }
    settle(state.ready, state.self)
    updateFinished(state, false, false)
  } else if (state.pendingPause) {
    state.pendingPause = false
    if (state.startTime !== null && state.holdTime === null) {
      state.holdTime = (ready - state.startTime) * state.playbackRate
    }
    applyPendingRate(state)
    state.startTime = null
    settle(state.ready, state.self)
    updateFinished(state, false, false)
  }
}

function setEffect(state: AnimationState, effect: object | null): void {
  if (effect === state.effect) {
    return
  }
  const next = effectState(effect)
  if (next?.animation !== null && next?.animation !== undefined) {
    setEffect(next.animation, null)
  }
  const previous = effectState(state.effect)
  if (previous !== null) {
    previous.animation = null
  }
  state.effect = effect
  if (next !== null) {
    next.animation = state
  }
  binding.animationSetEffect(state.rust, next?.rust ?? 0)
  updateFinished(state, false, false)
}

function newAnimation(R: Realm, rust: number, kind: number, newTarget?: Function): AnimationState {
  const iface =
    kind === CSS_ANIMATION ? IFACE.CSSAnimation : kind === CSS_TRANSITION ? IFACE.CSSTransition : IFACE.Animation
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
    pseudo: '',
    styleOverride: false,
    sequence: ++sequence,
    phase: IDLE,
    iteration: null,
    cancelElapsed: 0,
  } as unknown as AnimationState
  const self = create(R, iface, AnimationImpl, [state], newTarget)
  state.self = self
  state.ready = deferred(R, self)
  state.finished = deferred(R)
  byRust.set(rust, new WeakRef(self))
  return state
}

function newEffect(R: Realm, rust: number, target: number, pseudo: string | null, newTarget?: Function): object {
  const effect = create(
    R,
    IFACE.KeyframeEffect,
    KeyframeEffectImpl,
    [{ realm: R, rust, target, pseudo, composite: 'replace', keyframes: [], css: false, animation: null }],
    newTarget,
  )
  return effect
}

function track(state: AnimationState): void {
  const effect = effectState(state.effect)
  dropped.register(state.self, { animation: state.rust, effect: effect?.rust ?? 0 }, state.self)
}

function sync(): void {
  if (!binding.hasAnimationChanges()) {
    return
  }
  for (const change of binding.takeAnimationChanges()) {
    if (change.kind === 0 || change.kind === 1) {
      const document = ownerDocumentOf(change.element)
      const R = documentRealms[document]
      if (R === undefined) {
        binding.animationDrop(change.id)
        continue
      }
      const kind = change.kind === 0 ? CSS_ANIMATION : CSS_TRANSITION
      const state = newAnimation(R, change.id, kind)
      state.name = change.name
      state.owner = change.element
      state.pseudo = change.pseudo ?? ''
      const effect = newEffect(R, change.effect, change.element, change.pseudo ?? null)
      const effectData = effectOf(Platform.unwrap(effect)!)
      effectData.css = true
      effectData.animation = state
      state.effect = effect
      state.timeline = documentTimeline(R, document)
      state.holdTime = 0
      if (change.paused) {
        state.pendingPause = true
      } else {
        state.pendingPlay = true
      }
      state.ready = deferred(R)
      track(state)
      push(state)
    } else {
      const self = byRust.get(change.id)?.deref()
      if (self === undefined) {
        continue
      }
      const state = animationOf(Platform.unwrap(self)!)
      if (change.kind === 2) {
        if (!state.styleOverride) {
          if (change.paused) {
            pause(state)
          } else {
            play(state, false)
          }
        }
      } else if (change.kind === 3) {
        state.owner = 0
        if (playState(state) !== 'idle') {
          state.cancelElapsed = activeTimeBoth(state)
          resetPendingTasks(state)
          abort(state, state.finished)
          state.finished = deferred(state.realm)
          playbackEvent(state, 'cancel', null, timelineTime(state))
        }
        state.holdTime = null
        state.startTime = null
        push(state)
      }
    }
  }
}

export function syncAnimations(): void {
  sync()
}

const fill = (value: string): string => (value === 'auto' ? 'none' : value)

function checkTiming(R: Realm, timing: Record<string, unknown>): void {
  if ('duration' in timing && timing.duration !== undefined) {
    const duration = timing.duration
    if (typeof duration === 'string') {
      if (duration !== 'auto') {
        throw new R.intrinsics.TypeError(`Invalid duration '${duration}'.`)
      }
    } else if (!((duration as number) >= 0)) {
      throw new R.intrinsics.TypeError('The duration must be a non-negative number.')
    }
  }
  if (timing.iterations !== undefined && !((timing.iterations as number) >= 0)) {
    throw new R.intrinsics.TypeError('The iteration count must be a non-negative number.')
  }
  if (timing.iterationStart !== undefined && !((timing.iterationStart as number) >= 0)) {
    throw new R.intrinsics.TypeError('The iteration start must be a non-negative number.')
  }
  if (timing.easing !== undefined && binding.parseEasing(timing.easing as string) === null) {
    throw new R.intrinsics.TypeError(`Invalid easing '${String(timing.easing)}'.`)
  }
}

function timingFrom(R: Realm, options: unknown): Timing {
  const base: Timing = {
    delay: 0,
    endDelay: 0,
    fill: 'auto',
    iterationStart: 0,
    iterations: 1,
    duration: 'auto',
    direction: 'normal',
    easing: 'linear',
  }
  if (typeof options === 'number') {
    if (!(options >= 0)) {
      throw new R.intrinsics.TypeError('The duration must be a non-negative number.')
    }
    base.duration = options
    return base
  }
  if (options === undefined || options === null) {
    return base
  }
  const timing = options as Record<string, unknown>
  checkTiming(R, timing)
  for (const key of Object.keys(base) as (keyof Timing)[]) {
    if (timing[key] !== undefined) {
      ;(base as unknown as Record<string, unknown>)[key] = timing[key]
    }
  }
  base.easing = binding.parseEasing(base.easing) ?? 'linear'
  return base
}

const idlName = (property: string): string => {
  if (property.startsWith('--')) {
    return property
  }
  if (property === 'float') {
    return 'cssFloat'
  }
  if (property === 'offset') {
    return 'cssOffset'
  }
  return property.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())
}

function cssName(attribute: string): string | null {
  if (attribute.startsWith('--')) {
    return attribute
  }
  if (attribute === 'cssFloat') {
    return 'float'
  }
  if (attribute === 'cssOffset') {
    return 'offset'
  }
  if (attribute === 'float' || attribute === 'offset' || attribute.includes('-')) {
    return null
  }
  const name = attribute.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)
  const canonical = binding.animatableProperty(name)
  return canonical !== null && idlName(name) === attribute ? canonical : null
}

const BASE_KEYS = new Set(['offset', 'easing', 'composite'])

function animationProperties(object: object): [string, string][] {
  const result: [string, string][] = []
  for (const key of Object.keys(object)) {
    if (BASE_KEYS.has(key)) {
      continue
    }
    const name = cssName(key)
    if (name !== null) {
      result.push([key, name])
    }
  }
  return result.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
}

function toOffset(R: Realm, value: unknown): number | null {
  if (value === null || value === undefined) {
    return null
  }
  const number = Number(value)
  if (!Number.isFinite(number)) {
    throw new R.intrinsics.TypeError('Keyframe offsets must be finite numbers.')
  }
  return number
}

function toComposite(R: Realm, value: unknown): string {
  if (value === undefined) {
    return 'auto'
  }
  const text = String(value)
  if (!COMPOSITES.includes(text)) {
    throw new R.intrinsics.TypeError(`Invalid composite operation '${text}'.`)
  }
  return text
}

function computeOffsets(keyframes: Keyframe[]): void {
  if (keyframes.length === 0) {
    return
  }
  for (const keyframe of keyframes) {
    keyframe.computedOffset = keyframe.offset ?? Number.NaN
  }
  if (keyframes.length > 1 && Number.isNaN(keyframes[0].computedOffset)) {
    keyframes[0].computedOffset = 0
  }
  const last = keyframes.length - 1
  if (Number.isNaN(keyframes[last].computedOffset)) {
    keyframes[last].computedOffset = 1
  }
  let previous = 0
  for (let index = 1; index < keyframes.length; index++) {
    if (Number.isNaN(keyframes[index].computedOffset)) {
      continue
    }
    const gap = index - previous
    for (let inner = previous + 1; inner < index; inner++) {
      const start = keyframes[previous].computedOffset
      keyframes[inner].computedOffset = start + ((keyframes[index].computedOffset - start) * (inner - previous)) / gap
    }
    previous = index
  }
}

function iterate(R: Realm, value: object): unknown[] {
  return Array.from(value as Iterable<unknown>, (item) => item)
}

function processKeyframes(R: Realm, input: object | null): Keyframe[] {
  if (input === null) {
    return []
  }
  const method = (input as Record<symbol, unknown>)[Symbol.iterator]
  let keyframes: Keyframe[]
  if (method !== undefined && method !== null) {
    if (typeof method !== 'function') {
      throw new R.intrinsics.TypeError('The keyframes iterator must be callable.')
    }
    keyframes = iterate(R, input).map((item) => {
      if (item !== null && item !== undefined && typeof item !== 'object' && typeof item !== 'function') {
        throw new R.intrinsics.TypeError('Each keyframe must be an object.')
      }
      const object = (item ?? {}) as Record<string, unknown>
      const offset = toOffset(R, object.offset)
      const easing = object.easing === undefined ? 'linear' : String(object.easing)
      const composite = toComposite(R, object.composite)
      const properties: [string, string][] = animationProperties(object).map(([key, name]) => [
        name,
        String(object[key]),
      ])
      return { offset, computedOffset: 0, easing, composite, properties }
    })
    let last = Number.NEGATIVE_INFINITY
    for (const keyframe of keyframes) {
      if (keyframe.offset === null) {
        continue
      }
      if (keyframe.offset < 0 || keyframe.offset > 1) {
        throw new R.intrinsics.TypeError('Keyframe offsets must be between 0 and 1.')
      }
      if (keyframe.offset < last) {
        throw new R.intrinsics.TypeError('Keyframe offsets must be sorted.')
      }
      last = keyframe.offset
    }
  } else {
    keyframes = propertyIndexed(R, input as Record<string, unknown>)
  }
  for (const keyframe of keyframes) {
    const parsed = binding.parseEasing(keyframe.easing)
    if (parsed === null) {
      throw new R.intrinsics.TypeError(`Invalid easing '${keyframe.easing}'.`)
    }
    keyframe.easing = parsed
  }
  computeOffsets(keyframes)
  return keyframes
}

function listOf(value: unknown): unknown[] | null {
  if (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as Record<symbol, unknown>)[Symbol.iterator] === 'function'
  ) {
    return Array.from(value as Iterable<unknown>)
  }
  return null
}

function propertyIndexed(R: Realm, object: Record<string, unknown>): Keyframe[] {
  const offsetValue = object.offset
  const easingValue = object.easing
  const compositeValue = object.composite
  const byOffset = new Map<number, [string, string][]>()
  for (const [key, name] of animationProperties(object)) {
    const raw = object[key]
    const values = (listOf(raw) ?? [raw]).map(String)
    values.forEach((value, index) => {
      const offset = values.length === 1 ? 1 : index / (values.length - 1)
      let entry = byOffset.get(offset)
      if (entry === undefined) {
        entry = []
        byOffset.set(offset, entry)
      }
      entry.push([name, value])
    })
  }
  const keyframes: Keyframe[] = [...byOffset.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([offset, properties]) => ({
      offset: null,
      computedOffset: offset,
      easing: 'linear',
      composite: 'auto',
      properties,
    }))
  const offsets = listOf(offsetValue) ?? (offsetValue === undefined || offsetValue === null ? [] : [offsetValue])
  if (offsets.length > keyframes.length) {
    throw new R.intrinsics.TypeError('Too many keyframe offsets.')
  }
  offsets.forEach((offset, index) => {
    keyframes[index].offset = toOffset(R, offset)
  })
  let last = Number.NEGATIVE_INFINITY
  for (const keyframe of keyframes) {
    if (keyframe.offset === null) {
      continue
    }
    if (keyframe.offset < 0 || keyframe.offset > 1) {
      throw new R.intrinsics.TypeError('Keyframe offsets must be between 0 and 1.')
    }
    if (keyframe.offset < last) {
      throw new R.intrinsics.TypeError('Keyframe offsets must be sorted.')
    }
    last = keyframe.offset
  }
  const easings = (listOf(easingValue) ?? (easingValue === undefined ? [] : [easingValue])).map(String)
  for (const easing of easings) {
    if (binding.parseEasing(easing) === null) {
      throw new R.intrinsics.TypeError(`Invalid easing '${easing}'.`)
    }
  }
  if (easings.length > 0) {
    keyframes.forEach((keyframe, index) => {
      keyframe.easing = easings[index % easings.length]
    })
  }
  const composites = (listOf(compositeValue) ?? (compositeValue === undefined ? [] : [compositeValue])).map((value) =>
    toComposite(R, value),
  )
  if (composites.length > 0) {
    keyframes.forEach((keyframe, index) => {
      keyframe.composite = composites[index % composites.length]
    })
  }
  for (const keyframe of keyframes) {
    if (keyframe.offset !== null) {
      keyframe.computedOffset = keyframe.offset
    }
  }
  return keyframes
}

function pushKeyframes(effect: EffectState): void {
  binding.effectSetKeyframes(
    effect.rust,
    effect.keyframes.map((keyframe) => ({
      offset: keyframe.computedOffset,
      easing: keyframe.easing,
      composite: COMPOSITES.indexOf(keyframe.composite),
      properties: keyframe.properties.map(([name]) => name),
      values: keyframe.properties.map(([, value]) => value),
    })),
  )
}

function checkPseudo(R: Realm, pseudo: string | null | undefined): string | null {
  if (pseudo === null || pseudo === undefined) {
    return null
  }
  const name = binding.pseudoElementName(pseudo)
  if (name === null) {
    throw domException(R, 'SyntaxError', `'${pseudo}' is not a valid pseudo-element selector.`)
  }
  return name
}

function pushTarget(effect: EffectState): void {
  binding.effectSetTarget(effect.rust, effect.target, effect.pseudo ?? undefined)
}

function makeEffect(
  R: Realm,
  target: object | null,
  keyframes: object | null,
  options: unknown,
  newTarget?: Function,
): object {
  const timing = timingFrom(R, options)
  const record = typeof options === 'object' && options !== null ? (options as Record<string, unknown>) : {}
  const pseudo = checkPseudo(R, record.pseudoElement as string | null | undefined)
  const processed = processKeyframes(R, keyframes)
  const rust = binding.effectCreate()
  const effect = newEffect(R, rust, target === null ? 0 : nodeId(target), pseudo, newTarget)
  effectDropped.register(effect, rust)
  const state = effectOf(Platform.unwrap(effect)!)
  state.composite = record.composite === undefined ? 'replace' : String(record.composite)
  state.keyframes = processed
  pushTiming(state, timing)
  pushKeyframes(state)
  binding.effectSetComposite(rust, COMPOSITES.indexOf(state.composite))
  pushTarget(state)
  return effect
}

function constructAnimation(
  R: Realm,
  effect: object | null,
  timeline: object | null | undefined,
  newTarget?: Function,
): object {
  sync()
  const rust = binding.animationCreate()
  const state = newAnimation(R, rust, SCRIPT, newTarget)
  state.timeline = timeline === undefined ? documentTimeline(R, R.document) : timeline
  pushTimeline(state)
  if (effect !== null) {
    setEffect(state, effect)
  }
  track(state)
  return state.self
}

const PSEUDO_ORDER = ['', '::marker', '::before', '::after']

function pseudoRank(pseudo: string): number {
  const index = PSEUDO_ORDER.indexOf(pseudo)
  return index === -1 ? 2.5 : index
}

function treePath(id: number): number[] {
  const path: number[] = []
  for (let node = id; node !== 0;) {
    const parent = parentOf(node)
    if (parent === 0) {
      break
    }
    if (isShadowRootId(parent)) {
      path.push(-1)
      node = hooks.shadowHost(parent)
      continue
    }
    path.push(indexOf(node))
    node = parent
  }
  return path.reverse()
}

function compareTree(a: number, b: number): number {
  if (a === b) {
    return 0
  }
  const left = treePath(a)
  const right = treePath(b)
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    if (left[index] !== right[index]) {
      return left[index] - right[index]
    }
  }
  return left.length - right.length
}

function compareComposite(a: AnimationState, b: AnimationState): number {
  const rank = (state: AnimationState): number =>
    state.owner === 0 ? 2 : state.kind === CSS_TRANSITION ? 0 : state.kind === CSS_ANIMATION ? 1 : 2
  const difference = rank(a) - rank(b)
  if (difference !== 0) {
    return difference
  }
  if (rank(a) === 2) {
    return a.sequence - b.sequence
  }
  const tree = compareTree(a.owner, b.owner)
  if (tree !== 0) {
    return tree
  }
  const pseudo = pseudoRank(a.pseudo) - pseudoRank(b.pseudo)
  if (pseudo !== 0) {
    return pseudo
  }
  if (a.kind === CSS_TRANSITION) {
    if (a.sequence !== b.sequence) {
      return a.sequence - b.sequence
    }
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  }
  return a.sequence - b.sequence
}

function relevant(state: AnimationState): boolean {
  const effect = effectState(state.effect)
  if (effect === null || state.replaceState === 'removed') {
    return false
  }
  const current = currentTime(state)
  const result = computed(effect, current, state.playbackRate)
  if (result.activeTime !== null) {
    return true
  }
  const rate = state.playbackRate
  const finished = playState(state) === 'finished'
  return (
    (result.phase === ACTIVE && !finished) ||
    (rate > 0 && result.phase === BEFORE) ||
    (rate < 0 && result.phase === AFTER)
  )
}

function flush(document: number): void {
  sync()
  binding.flushAnimations(document)
  sync()
}

function animationsIn(R: Realm, include: (target: number, pseudo: string | null) => boolean): object[] {
  const result: AnimationState[] = []
  for (const states of live.values()) {
    for (const state of states) {
      const effect = effectState(state.effect)
      if (effect === null || effect.target === 0 || !include(effect.target, effect.pseudo)) {
        continue
      }
      if (relevant(state)) {
        result.push(state)
      }
    }
  }
  void R
  return result.sort(compareComposite).map((state) => state.self)
}

function isDescendantOf(node: number, root: number): boolean {
  for (let current = node; current !== 0; current = parentOf(current)) {
    if (current === root) {
      return true
    }
  }
  return false
}

function isShadowIncludingDescendantOf(node: number, root: number): boolean {
  for (let current = node; current !== 0;) {
    if (current === root) {
      return true
    }
    const parent = parentOf(current)
    current = parent !== 0 && isShadowRootId(parent) && parent !== root ? hooks.shadowHost(parent) : parent
  }
  return false
}

function commitStyles(state: AnimationState): void {
  const effect = effectState(state.effect)
  if (effect === null || effect.target === 0) {
    throw domException(state.realm, 'NoModificationAllowedError', 'The animation has no target element.')
  }
  if (effect.pseudo !== null) {
    throw domException(state.realm, 'NoModificationAllowedError', 'Styles cannot be committed to a pseudo-element.')
  }
  flush(ownerDocumentOf(effect.target))
  const values = binding.animationCommitValues(state.rust)
  if (values === null) {
    throw domException(state.realm, 'InvalidStateError', 'The target element is not being rendered.')
  }
  const element = effect.target
  let text = getAttributeValue(element, 'style') ?? ''
  for (let index = 0; index < values.length; index += 2) {
    const next = binding.styleSet(element, element, text, values[index], values[index + 1], false)
    if (next !== null) {
      text = next
    }
  }
  cePush()
  try {
    setAttributeValue(state.realm, element, 'style', text)
  } finally {
    cePop()
  }
}

const Animation = {
  construct(R: Realm, newTarget: Function, effect: object | null = null, timeline?: object | null): object {
    return constructAnimation(R, effect, timeline, newTarget)
  },
  get_id: (_: Realm, self: Platform) => animationOf(self).id,
  set_id(_: Realm, self: Platform, value: string): void {
    animationOf(self).id = value
  },
  get_effect: (_: Realm, self: Platform) => animationOf(self).effect,
  set_effect(_: Realm, self: Platform, effect: object | null): void {
    sync()
    setEffect(animationOf(self), effect)
  },
  get_timeline: (_: Realm, self: Platform) => animationOf(self).timeline,
  set_timeline(_: Realm, self: Platform, timeline: object | null): void {
    sync()
    const state = animationOf(self)
    if (timeline === state.timeline) {
      return
    }
    const previous = currentTime(state)
    state.timeline = timeline
    pushTimeline(state)
    if (state.startTime !== null) {
      state.holdTime = null
    }
    if (timeline === null && previous !== null && state.holdTime === null) {
      state.holdTime = previous
      state.startTime = null
    }
    updateFinished(state, false, false)
  },
  get_playbackRate: (_: Realm, self: Platform) => animationOf(self).playbackRate,
  set_playbackRate(_: Realm, self: Platform, rate: number): void {
    sync()
    const state = animationOf(self)
    state.pendingPlaybackRate = null
    const previous = currentTime(state)
    state.playbackRate = rate
    if (previous !== null) {
      setCurrentTime(state, previous)
    } else {
      push(state)
    }
  },
  get_playState(_: Realm, self: Platform): string {
    sync()
    return playState(animationOf(self))
  },
  get_replaceState: (_: Realm, self: Platform) => animationOf(self).replaceState,
  get_pending(_: Realm, self: Platform): boolean {
    sync()
    const state = animationOf(self)
    return state.pendingPlay || state.pendingPause
  },
  get_ready(_: Realm, self: Platform): Promise<unknown> {
    sync()
    return animationOf(self).ready.promise
  },
  get_finished(_: Realm, self: Platform): Promise<unknown> {
    sync()
    return animationOf(self).finished.promise
  },
  get_startTime(_: Realm, self: Platform): number | null {
    sync()
    return animationOf(self).startTime
  },
  set_startTime(_: Realm, self: Platform, value: number | null): void {
    sync()
    setStartTime(animationOf(self), value)
  },
  get_currentTime(_: Realm, self: Platform): number | null {
    sync()
    return currentTime(animationOf(self))
  },
  set_currentTime(_: Realm, self: Platform, value: number | null): void {
    sync()
    setCurrentTime(animationOf(self), value)
  },
  cancel(_: Realm, self: Platform): void {
    sync()
    cancel(animationOf(self))
  },
  finish(_: Realm, self: Platform): void {
    sync()
    finish(animationOf(self))
  },
  play(_: Realm, self: Platform): void {
    sync()
    const state = animationOf(self)
    state.styleOverride = true
    play(state, true)
  },
  pause(_: Realm, self: Platform): void {
    sync()
    const state = animationOf(self)
    state.styleOverride = true
    pause(state)
  },
  updatePlaybackRate(_: Realm, self: Platform, rate: number): void {
    sync()
    const state = animationOf(self)
    const previous = playState(state)
    state.pendingPlaybackRate = rate
    if (state.pendingPlay || state.pendingPause) {
      return
    }
    if (previous === 'idle' || previous === 'paused') {
      applyPendingRate(state)
      push(state)
    } else if (previous === 'finished') {
      const unconstrained = currentTime(state, true)
      const time = timelineTime(state)
      if (unconstrained !== null && time !== null) {
        state.startTime = rate === 0 ? time : time - unconstrained / rate
      }
      applyPendingRate(state)
      updateFinished(state, false, false)
    } else {
      play(state, false)
    }
  },
  reverse(_: Realm, self: Platform): void {
    sync()
    const state = animationOf(self)
    if (timelineTime(state) === null) {
      throw domException(state.realm, 'InvalidStateError', 'The animation has no active timeline.')
    }
    const original = state.pendingPlaybackRate
    state.pendingPlaybackRate = -effectiveRate(state)
    try {
      play(state, true)
    } catch (error) {
      state.pendingPlaybackRate = original
      throw error
    }
  },
  persist(_: Realm, self: Platform): void {
    animationOf(self).replaceState = 'persisted'
  },
  commitStyles(_: Realm, self: Platform): void {
    sync()
    commitStyles(animationOf(self))
  },
}

const CSSAnimation = {
  get_animationName: (_: Realm, self: Platform) => animationOf(self).name,
}

const CSSTransition = {
  get_transitionProperty: (_: Realm, self: Platform) => animationOf(self).name,
}

function localTime(effect: EffectState): { local: number | null; rate: number } {
  const animation = effect.animation
  if (animation === null) {
    return { local: null, rate: 1 }
  }
  return { local: currentTime(animation), rate: animation.playbackRate }
}

const AnimationEffect = {
  getTiming(R: Realm, self: Platform): object {
    sync()
    const timing = timingOf(effectOf(self))
    return Object.assign(new R.intrinsics.Object(), timing)
  },
  getComputedTiming(R: Realm, self: Platform): object {
    sync()
    const effect = effectOf(self)
    const timing = timingOf(effect)
    const { local, rate } = localTime(effect)
    const result = computed(effect, local, rate)
    return Object.assign(new R.intrinsics.Object(), {
      ...timing,
      fill: fill(timing.fill),
      duration: timing.duration === 'auto' ? 0 : timing.duration,
      endTime: result.endTime,
      activeDuration: result.activeDuration,
      localTime: local,
      progress: result.progress,
      currentIteration: result.iteration,
    })
  },
  updateTiming(R: Realm, self: Platform, input: Record<string, unknown> = {}): void {
    sync()
    const effect = effectOf(self)
    checkTiming(R, input)
    const timing = timingOf(effect)
    const bits: Record<string, number> = {
      delay: 1,
      endDelay: 2,
      fill: 4,
      iterationStart: 8,
      iterations: 16,
      duration: 32,
      direction: 64,
      easing: 128,
    }
    let overridden = 0
    for (const key of Object.keys(bits)) {
      if (input[key] !== undefined) {
        ;(timing as unknown as Record<string, unknown>)[key] = input[key]
        overridden |= bits[key]
      }
    }
    timing.easing = binding.parseEasing(timing.easing) ?? 'linear'
    pushTiming(effect, timing, effect.css ? overridden : 0)
    if (effect.animation !== null) {
      updateFinished(effect.animation, false, false)
    }
  },
}

const KeyframeEffect = {
  construct(R: Realm, newTarget: Function, ...args: unknown[]): object {
    if (args.length === 1) {
      const source = effectOf(Platform.unwrap(args[0] as object)!)
      const keyframes = source.css ? cssKeyframes(source) : source.keyframes
      const effect = makeEffect(
        R,
        source.target === 0 ? null : wrap(source.target),
        null,
        { ...timingOf(source), composite: source.composite, pseudoElement: source.pseudo },
        newTarget,
      )
      const state = effectOf(Platform.unwrap(effect)!)
      state.keyframes = keyframes.map((keyframe) => ({ ...keyframe, properties: [...keyframe.properties] }))
      pushKeyframes(state)
      return effect
    }
    return makeEffect(R, args[0] as object | null, args[1] as object | null, args[2], newTarget)
  },
  get_target(_: Realm, self: Platform): object | null {
    const effect = effectOf(self)
    return effect.target === 0 ? null : wrap(effect.target)
  },
  set_target(_: Realm, self: Platform, target: object | null): void {
    const effect = effectOf(self)
    effect.target = target === null ? 0 : nodeId(target)
    pushTarget(effect)
  },
  get_pseudoElement: (_: Realm, self: Platform) => effectOf(self).pseudo,
  set_pseudoElement(R: Realm, self: Platform, value: string | null): void {
    const effect = effectOf(self)
    effect.pseudo = checkPseudo(R, value)
    pushTarget(effect)
  },
  get_composite: (_: Realm, self: Platform) => effectOf(self).composite,
  set_composite(_: Realm, self: Platform, value: string): void {
    const effect = effectOf(self)
    effect.composite = value
    binding.effectSetComposite(effect.rust, COMPOSITES.indexOf(value))
  },
  getKeyframes(R: Realm, self: Platform): object[] {
    sync()
    const effect = effectOf(self)
    const keyframes = effect.css ? cssKeyframes(effect) : effect.keyframes
    return keyframes.map((keyframe) => {
      const result = Object.assign(new R.intrinsics.Object(), {
        offset: keyframe.offset,
        computedOffset: keyframe.computedOffset,
        easing: keyframe.easing,
        composite: keyframe.composite,
      }) as unknown as Record<string, unknown>
      for (const [name, value] of keyframe.properties) {
        result[idlName(name)] = value
      }
      return result
    })
  },
  setKeyframes(R: Realm, self: Platform, keyframes: object | null): void {
    sync()
    const effect = effectOf(self)
    effect.keyframes = processKeyframes(R, keyframes)
    effect.css = false
    pushKeyframes(effect)
  },
}

function cssKeyframes(effect: EffectState): Keyframe[] {
  return binding.effectKeyframes(effect.rust).map((keyframe) => ({
    offset: keyframe.offset,
    computedOffset: keyframe.offset,
    easing: keyframe.easing,
    composite: 'auto',
    properties: keyframe.properties.map((name, index): [string, string] => [name, keyframe.values[index]]),
  }))
}

const Animatable = {
  animate(R: Realm, self: Platform, keyframes: object | null, options: unknown): object {
    sync()
    const target = wrap(NodeImpl.id(self as NodeImpl))!
    const effect = makeEffect(R, target, keyframes, options)
    const record = typeof options === 'object' && options !== null ? (options as Record<string, unknown>) : {}
    const timeline =
      'timeline' in record && record.timeline !== undefined ? (record.timeline as object | null) : undefined
    const animation = constructAnimation(R, effect, timeline)
    const state = animationOf(Platform.unwrap(animation)!)
    state.id = record.id === undefined ? '' : String(record.id)
    play(state, true)
    return animation
  },
  getAnimations(
    R: Realm,
    self: Platform,
    options: { subtree?: boolean; pseudoElement?: string | null } = {},
  ): object[] {
    const id = NodeImpl.id(self as NodeImpl)
    flush(ownerDocumentOf(id))
    const subtree = options.subtree === true
    let pseudo: string | null = null
    if (options.pseudoElement !== undefined && options.pseudoElement !== null) {
      pseudo = binding.pseudoElementName(options.pseudoElement)
      if (pseudo === null) {
        throw domException(R, 'SyntaxError', `'${options.pseudoElement}' is not a valid pseudo-element selector.`)
      }
    }
    return animationsIn(R, (target, effectPseudo) => {
      if (subtree) {
        return isShadowIncludingDescendantOf(target, id) && (pseudo === null || effectPseudo === pseudo)
      }
      return target === id && effectPseudo === pseudo
    })
  },
}

const DocumentOrShadowRoot = {
  getAnimations(R: Realm, self: Platform): object[] {
    const id = NodeImpl.id(self as NodeImpl)
    flush(ownerDocumentOf(id))
    return animationsIn(R, (target) => target !== id && isDescendantOf(target, id))
  },
}

function cssEvents(state: AnimationState): void {
  const effect = effectState(state.effect)
  if (state.kind === SCRIPT || effect === null) {
    return
  }
  const current = currentTime(state)
  const idle = playState(state) === 'idle'
  const result = computed(effect, idle ? null : current, state.playbackRate)
  const phase = idle ? IDLE : result.phase
  const previous = state.phase
  const iteration = result.iteration
  const timing = timingOf(effect)
  const duration = timing.duration === 'auto' ? 0 : (timing.duration as number)
  const start = Math.max(Math.min(-timing.delay, result.activeDuration), 0)
  const end = Math.max(Math.min(result.endTime - timing.delay, result.activeDuration), 0)
  const target = state.owner
  state.phase = phase
  const previousIteration = state.iteration
  state.iteration = iteration
  if (target === 0 && phase !== IDLE) {
    return
  }
  const scheduled = (elapsed: number): number | null => {
    if (state.startTime === null || state.playbackRate === 0) {
      return timelineTime(state)
    }
    return state.startTime + (timing.delay + elapsed) / state.playbackRate
  }
  const events: [string, number][] = []
  if (state.kind === CSS_ANIMATION) {
    if ((previous === IDLE || previous === BEFORE) && phase === ACTIVE) {
      events.push(['animationstart', start])
    } else if ((previous === IDLE || previous === BEFORE) && phase === AFTER) {
      events.push(['animationstart', start], ['animationend', end])
    } else if (previous === ACTIVE && phase === BEFORE) {
      events.push(['animationend', start])
    } else if (previous === ACTIVE && phase === ACTIVE && iteration !== previousIteration && iteration !== null) {
      events.push(['animationiteration', (iteration - timing.iterationStart) * duration])
    } else if (previous === ACTIVE && phase === AFTER) {
      events.push(['animationend', end])
    } else if (previous === AFTER && phase === ACTIVE) {
      events.push(['animationstart', end])
    } else if (previous === AFTER && phase === BEFORE) {
      events.push(['animationstart', end], ['animationend', start])
    } else if (previous !== IDLE && previous !== AFTER && phase === IDLE) {
      events.push(['animationcancel', state.cancelElapsed])
    }
  } else {
    if (previous === IDLE && phase === BEFORE) {
      events.push(['transitionrun', start])
    } else if (previous === IDLE && phase === ACTIVE) {
      events.push(['transitionrun', start], ['transitionstart', start])
    } else if (previous === IDLE && phase === AFTER) {
      events.push(['transitionrun', start], ['transitionstart', start], ['transitionend', end])
    } else if (previous === BEFORE && phase === ACTIVE) {
      events.push(['transitionstart', start])
    } else if (previous === BEFORE && phase === AFTER) {
      events.push(['transitionstart', start], ['transitionend', end])
    } else if (previous === ACTIVE && phase === AFTER) {
      events.push(['transitionend', end])
    } else if (previous === ACTIVE && phase === BEFORE) {
      events.push(['transitionend', start])
    } else if (previous === AFTER && phase === ACTIVE) {
      events.push(['transitionstart', end])
    } else if (previous === AFTER && phase === BEFORE) {
      events.push(['transitionstart', end], ['transitionend', start])
    } else if (previous !== IDLE && phase === IDLE) {
      events.push(['transitioncancel', state.cancelElapsed])
    }
  }
  const element = target !== 0 ? target : effect.target
  if (element === 0) {
    return
  }
  for (const [type, elapsed] of events) {
    const init =
      state.kind === CSS_ANIMATION
        ? { animationName: state.name, elapsedTime: elapsed / 1000, pseudoElement: state.pseudo, animation: state.self }
        : { propertyName: state.name, elapsedTime: elapsed / 1000, pseudoElement: state.pseudo, animation: state.self }
    const iface = state.kind === CSS_ANIMATION ? IFACE.AnimationEvent : IFACE.TransitionEvent
    queueEvent(state.realm, scheduled(elapsed), () => {
      const object = wrap(element)
      if (object !== null) {
        fire(state.realm, object, type, { bubbles: true, ...init }, iface)
      }
    })
  }
}

function needsFrames(state: AnimationState): boolean {
  const current = playState(state)
  return state.pendingPlay || state.pendingPause || current === 'running'
}

export function updateAnimations(R: Realm): void {
  const document = R.document
  sync()
  if (binding.mayAnimate(document)) {
    flush(document)
  }
  const states = [...liveOf(R)]
  for (const state of states) {
    if (state.pendingPlay || state.pendingPause) {
      runPending(state)
    }
  }
  for (const state of states) {
    updateFinished(state, false, false)
  }
  for (const state of states) {
    cssEvents(state)
  }
  const set = liveOf(R)
  for (const state of states) {
    const finishedTransition = state.kind === CSS_TRANSITION && state.phase === AFTER && playState(state) === 'finished'
    if (
      (state.owner === 0 || finishedTransition) &&
      !needsFrames(state) &&
      !relevant(state) &&
      (state.phase === IDLE || finishedTransition)
    ) {
      set.delete(state)
    } else if (state.owner === 0 && playState(state) === 'idle' && state.phase === IDLE) {
      set.delete(state)
    }
  }
  const queue = pendingEvents.get(R)
  if (queue !== undefined && queue.length > 0) {
    pendingEvents.set(R, [])
    queue.sort((a, b) => a.time - b.time || a.order - b.order)
    for (const event of queue) {
      event.run()
    }
  }
  if ([...set].some(needsFrames) || (pendingEvents.get(R)?.length ?? 0) > 0) {
    scheduleRendering(R)
  }
}

export function animationsWanted(R: Realm): boolean {
  const set = live.get(R)
  if (set !== undefined && [...set].some(needsFrames)) {
    return true
  }
  return R.window !== undefined && binding.mayAnimate(R.document)
}

export function noteStyleAttribute(element: number, value: string | null): void {
  if (value !== null && kindOf(element) === ELEMENT_NODE && /anim|transition/i.test(value)) {
    binding.noteMayAnimate(ownerDocumentOf(element))
  }
}

export const animationImplementations: Record<string, Record<string, unknown>> = {
  Animation,
  CSSAnimation,
  CSSTransition,
  AnimationEffect,
  KeyframeEffect,
  Element: Animatable,
  Document: DocumentOrShadowRoot,
  ShadowRoot: DocumentOrShadowRoot,
}
