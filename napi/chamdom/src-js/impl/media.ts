import { MIMEType } from 'node:util'

import { IFACE } from '../generated/ids.ts'
import { domException } from '../errors.ts'
import { delayLoad, potentialCORS, resourceRequest } from '../loader.ts'
import { NS_HTML, binding, elementLocalName, isConnected, namespaceOf } from '../native.ts'
import { EventTargetStateImpl, NodeImpl, StateImpl } from '../objects.ts'
import { Platform, create, proxyOf } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { cancelBody, resourceBody, resourceHeader } from '../redirects.ts'
import { ownerDocumentOf, realmOfNode, wrap } from '../wrap.ts'
import { originOf, parseURL } from './document.ts'
import { getAttributeValue, removeAttributeValue, setAttributeValue, tokenList } from './element.ts'
import { fire } from './events.ts'
import { decodeDataUrl } from './fetch.ts'
import { BlobImpl, hostBlobOf, resolveObjectURL } from './file.ts'
import { metrics } from './geometry.ts'
import { isBeingRendered } from './html.ts'
import { deferUntilVisible, isLazy, lazyAttribute } from './image.ts'
import { asciiLowercase, idOfSelf } from './node.ts'
import { enableMutationLog } from './observers.ts'
import { noteStateChange } from './states.ts'
import {
  addResourceTextTracks,
  deactivateCues,
  forgetResourceTextTracks,
  honorTextTrackPreferences,
  nextCueTime,
  populatePendingTextTracks,
  textTrackList,
  textTracksReady,
  timeMarchesOn,
  trackAttributeChanged,
  trackChildInserted,
  trackChildRemoved,
  trackChildrenConnected,
} from './text-tracks.ts'
import {
  firstChildOf,
  firstElementChildOf,
  forEachDescendant,
  isElementId,
  isInclusiveAncestor,
  nextElementSiblingOf,
  nextSiblingOf,
  parentOf,
} from './tree.ts'
import { queueTask } from './window.ts'

const NETWORK_EMPTY = 0
const NETWORK_IDLE = 1
const NETWORK_LOADING = 2
const NETWORK_NO_SOURCE = 3
const HAVE_NOTHING = 0
const HAVE_METADATA = 1
const HAVE_CURRENT_DATA = 2
const HAVE_FUTURE_DATA = 3
const HAVE_ENOUGH_DATA = 4
const MEDIA_ERR_NETWORK = 2
const MEDIA_ERR_SRC_NOT_SUPPORTED = 4
const TIMEUPDATE_INTERVAL = 250
const PROGRESS_INTERVAL = 350
const STALL_TIMEOUT = 3000

interface Pending {
  resolve: (value: undefined) => void
  reject: (error: unknown) => void
}

interface Settle {
  done: boolean
  run: () => void
}

export interface MediaState {
  id: number
  muted: boolean | null
  volume: number
  playbackRate: number
  defaultPlaybackRate: number
  preservesPitch: boolean
  paused: boolean
  seeking: boolean
  readyState: number
  networkState: number
  error: object | null
  currentSrc: string
  srcObject: object | null
  duration: number
  videoWidth: number
  videoHeight: number
  loaded: boolean
  position: number
  since: number | null
  playedFrom: number | null
  played: [number, number][]
  defaultStart: number
  fragmentStart: number
  plays: Pending[]
  settles: Settle[]
  tasks: number
  seeks: number
  clock: number
  canAutoplay: boolean
  showPoster: boolean
  loadedData: boolean
  lastTimeupdate: number
  lists: Record<number, object>
  poster: [number, number] | null
  parserCreated: boolean
  parserBlocked: boolean
  posterLoads: number
  audioTracks: object[]
  videoTracks: object[]
  pointer: number
  waiting: (() => void) | null
  resume: (() => void) | null
  release: (() => void) | null
  started: boolean
  stalled: boolean
  received: number
  total: number
  cancel: (() => void) | null
}

interface AvTrackState {
  media: number
  id: string
  kind: string
  enabled: boolean
}

interface AvListState {
  media: number
  video: boolean
}

class MediaErrorImpl extends StateImpl<{ code: number; message: string }> {}
class TimeRangesImpl extends StateImpl<[number, number][]> {}
class AvTrackImpl extends StateImpl<AvTrackState> {}
class AvListImpl extends EventTargetStateImpl<AvListState> {}

export function mediaState(self: Platform): MediaState {
  const extra = NodeImpl.extra(self as NodeImpl)
  if (extra.media === undefined) {
    const id = idOfSelf(self)
    const state: MediaState = {
      id,
      muted: null,
      volume: 1,
      playbackRate: 1,
      defaultPlaybackRate: 1,
      preservesPitch: true,
      paused: true,
      seeking: false,
      readyState: HAVE_NOTHING,
      networkState: NETWORK_EMPTY,
      error: null,
      currentSrc: '',
      srcObject: null,
      duration: Number.NaN,
      videoWidth: 0,
      videoHeight: 0,
      loaded: false,
      position: 0,
      since: null,
      playedFrom: null,
      played: [],
      defaultStart: 0,
      fragmentStart: 0,
      plays: [],
      settles: [],
      tasks: 0,
      seeks: 0,
      clock: 0,
      canAutoplay: true,
      showPoster: true,
      loadedData: false,
      lastTimeupdate: 0,
      lists: {},
      poster: null,
      parserCreated: false,
      parserBlocked: false,
      posterLoads: 0,
      audioTracks: [],
      videoTracks: [],
      pointer: 0,
      waiting: null,
      resume: null,
      release: null,
      started: false,
      stalled: false,
      received: 0,
      total: 0,
      cancel: null,
    }
    extra.media = state
  }
  return extra.media as MediaState
}

const selfOf = (id: number): Platform => Platform.unwrap(wrap(id)!)!

export const mediaStateOf = (id: number): MediaState => mediaState(selfOf(id))

const activeMedia = new WeakMap<Realm, Set<object>>()

function setFlag<K extends 'networkState' | 'paused' | 'muted' | 'seeking' | 'readyState'>(
  state: MediaState,
  key: K,
  value: MediaState[K],
): void {
  state[key] = value
  noteStateChange()
  if (key === 'paused' || key === 'networkState') {
    const R = realmOfNode(state.id)
    const active = activeMedia.get(R) ?? new Set()
    activeMedia.set(R, active)
    if (!state.paused || state.networkState === NETWORK_LOADING) {
      active.add(target(state))
    } else {
      active.delete(target(state))
    }
  }
}

const stableStates: (() => void)[] = []

export function awaitStableState(steps: () => void): void {
  stableStates.push(steps)
  if (stableStates.length === 1) {
    queueMicrotask(provideStableState)
  }
}

export function provideStableState(): void {
  for (let steps = stableStates.shift(); steps !== undefined; steps = stableStates.shift()) {
    steps()
  }
}

export function queueMediaTask(R: Realm, state: MediaState, steps: () => void, settle?: () => void): void {
  const tasks = state.tasks
  const entry = settle === undefined ? null : { done: false, run: settle }
  if (entry !== null) {
    state.settles.push(entry)
  }
  queueTask(
    R,
    () => {
      if (entry !== null) {
        state.settles.splice(state.settles.indexOf(entry), 1)
      }
      if (state.tasks === tasks) {
        steps()
      }
      if (entry !== null && !entry.done) {
        entry.done = true
        entry.run()
      }
    },
    0,
  )
}

const target = (state: MediaState): object => wrap(state.id)!

const queueEvent = (R: Realm, state: MediaState, type: string): void =>
  queueMediaTask(R, state, () => fire(R, target(state), type))

const CORS_SETTINGS = new Map([
  ['', 'anonymous'],
  ['anonymous', 'anonymous'],
  ['use-credentials', 'use-credentials'],
])
const PRELOAD = new Map([
  ['', 'auto'],
  ['none', 'none'],
  ['metadata', 'metadata'],
  ['auto', 'auto'],
])
const CONTROLS_LIST = ['nodownload', 'nofullscreen', 'noplaybackrate', 'noremoteplayback']

export function enumerated(
  id: number,
  name: string,
  states: Map<string, string>,
  missing: string | null,
  invalid: string | null,
): string | null {
  const value = getAttributeValue(id, name)
  return value === null ? missing : (states.get(asciiLowercase(value)) ?? invalid)
}

const isMuted = (state: MediaState): boolean => state.muted ?? getAttributeValue(state.id, 'muted') !== null

const hasAttribute = (state: MediaState, name: string): boolean => getAttributeValue(state.id, name) !== null

const now = (): number => performance.now()

const endOf = (state: MediaState): number => (Number.isNaN(state.duration) ? 0 : state.duration)

const clampPosition = (state: MediaState, position: number): number => Math.min(Math.max(position, 0), endOf(state))

export function currentPosition(state: MediaState): number {
  if (state.since === null) {
    return state.position
  }
  return clampPosition(state, state.position + ((now() - state.since) / 1000) * state.playbackRate)
}

function endedPlayback(state: MediaState, position = currentPosition(state)): boolean {
  if (state.readyState < HAVE_METADATA) {
    return false
  }
  if (state.playbackRate >= 0) {
    return position >= endOf(state) && !hasAttribute(state, 'loop')
  }
  return position <= 0
}

const potentiallyPlaying = (state: MediaState): boolean =>
  !state.paused && !endedPlayback(state) && state.error === null && state.readyState >= HAVE_FUTURE_DATA

function addPlayed(state: MediaState, from: number, to: number): void {
  const range: [number, number] = [Math.min(from, to), Math.max(from, to)]
  state.played = normalize([...state.played, range])
}

function normalize(ranges: [number, number][]): [number, number][] {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0])
  const merged: [number, number][] = []
  for (const range of sorted) {
    const last = merged.at(-1)
    if (last !== undefined && range[0] <= last[1]) {
      last[1] = Math.max(last[1], range[1])
    } else {
      merged.push([range[0], range[1]])
    }
  }
  return merged
}

function stopClock(state: MediaState): void {
  if (state.since !== null) {
    state.position = currentPosition(state)
    state.since = null
  }
  if (state.playedFrom !== null) {
    addPlayed(state, state.playedFrom, state.position)
    state.playedFrom = null
  }
  state.clock++
}

function sync(R: Realm, state: MediaState): void {
  stopClock(state)
  if (!potentiallyPlaying(state)) {
    return
  }
  state.since = now()
  state.playedFrom = state.position
  schedule(R, state)
}

function schedule(R: Realm, state: MediaState): void {
  const clock = state.clock
  const position = currentPosition(state)
  const rate = state.playbackRate
  const toEnd = rate > 0 ? (endOf(state) - position) / rate : rate < 0 ? position / -rate : Infinity
  const cue = nextCueTime(state, position, rate)
  const toCue = cue === null || rate === 0 ? Infinity : (cue - position) / rate
  const toUpdate = Math.max(0, state.lastTimeupdate + TIMEUPDATE_INTERVAL - now()) / 1000
  const delay = Math.max(0, Math.min(toEnd, toCue, Math.max(toUpdate, 0.015)))
  queueTask(R, () => state.clock === clock && tick(R, state), delay * 1000)
}

function tick(R: Realm, state: MediaState): void {
  if (!allowedToPlay(state)) {
    internalPause(R, state)
    return
  }
  const position = currentPosition(state)
  const forwards = state.playbackRate >= 0
  if (forwards ? position >= endOf(state) : position <= 0) {
    reachedEnd(R, state, forwards)
    return
  }
  timeMarchesOn(R, state, true)
  if (state.since !== null) {
    schedule(R, state)
  }
}

function reachedEnd(R: Realm, state: MediaState, forwards: boolean): void {
  stopClock(state)
  state.position = forwards ? endOf(state) : 0
  if (forwards && hasAttribute(state, 'loop')) {
    seek(R, state, 0)
    return
  }
  timeMarchesOn(R, state, false)
  if (!forwards) {
    if (!state.paused) {
      internalPause(R, state)
    }
    return
  }
  queueMediaTask(R, state, () => {
    fire(R, target(state), 'timeupdate')
    if (endedPlayback(state) && state.playbackRate >= 0 && !state.paused) {
      setFlag(state, 'paused', true)
      fire(R, target(state), 'pause')
      rejectPlays(R, state.plays.splice(0), 'AbortError', 'The play() request was interrupted because the media ended.')
    }
    fire(R, target(state), 'ended')
  })
}

function rejectPlays(R: Realm, plays: Pending[], name: string, message: string): void {
  for (const play of plays) {
    play.reject(domException(R, name, message))
  }
}

export function fireTimeupdate(R: Realm, state: MediaState): void {
  state.lastTimeupdate = now()
  queueEvent(R, state, 'timeupdate')
}

function seek(R: Realm, state: MediaState, time: number): void {
  hidePoster(state)
  if (state.readyState === HAVE_NOTHING) {
    return
  }
  const generation = ++state.seeks
  setFlag(state, 'seeking', true)
  stopClock(state)
  state.position = clampPosition(state, time)
  queueEvent(R, state, 'seeking')
  const tasks = state.tasks
  queueTask(
    R,
    () => {
      if (state.seeks !== generation || state.tasks !== tasks) {
        return
      }
      setFlag(state, 'seeking', false)
      advanceReadyState(R, state)
      timeMarchesOn(R, state, false)
      fireTimeupdate(R, state)
      queueEvent(R, state, 'seeked')
      sync(R, state)
    },
    0,
  )
}

function notifyAboutPlaying(R: Realm, state: MediaState): void {
  const plays = state.plays.splice(0)
  queueMediaTask(
    R,
    state,
    () => fire(R, target(state), 'playing'),
    () => {
      for (const play of plays) {
        play.resolve(undefined)
      }
    },
  )
}

function setReadyState(R: Realm, state: MediaState, value: number): void {
  const previous = state.readyState
  if (previous === value) {
    return
  }
  setFlag(state, 'readyState', value)
  if (state.networkState === NETWORK_EMPTY) {
    return
  }
  if (previous === HAVE_NOTHING && value >= HAVE_METADATA) {
    queueEvent(R, state, 'loadedmetadata')
  }
  if (previous >= HAVE_FUTURE_DATA && value <= HAVE_CURRENT_DATA) {
    if (!state.paused && !endedPlayback(state)) {
      fireTimeupdate(R, state)
      queueEvent(R, state, 'waiting')
    }
  }
  if (value >= HAVE_CURRENT_DATA && !state.loadedData) {
    state.loadedData = true
    queueMediaTask(R, state, () => {
      fire(R, target(state), 'loadeddata')
      delayLoadEvent(state, false)
    })
  }
  if (value === HAVE_FUTURE_DATA && previous <= HAVE_CURRENT_DATA) {
    queueEvent(R, state, 'canplay')
    if (!state.paused) {
      notifyAboutPlaying(R, state)
    }
  }
  if (value === HAVE_ENOUGH_DATA) {
    if (previous <= HAVE_CURRENT_DATA) {
      queueEvent(R, state, 'canplay')
      if (!state.paused) {
        notifyAboutPlaying(R, state)
      }
    }
    if (eligibleForAutoplay(state)) {
      setFlag(state, 'paused', false)
      if (state.showPoster) {
        hidePoster(state)
        timeMarchesOn(R, state, false)
      }
      queueEvent(R, state, 'play')
      notifyAboutPlaying(R, state)
    }
    queueEvent(R, state, 'canplaythrough')
  }
  sync(R, state)
}

function sandboxedAutomaticFeatures(id: number): boolean {
  for (let R = realmOfNode(id); R.frame !== undefined; R = R.frame.parent) {
    const sandbox = getAttributeValue(R.frame.element, 'sandbox')
    if (sandbox !== null && !/(?:^|[\t\n\f\r ])allow-scripts(?:$|[\t\n\f\r ])/i.test(sandbox)) {
      return true
    }
  }
  return false
}

const PLAYBACK_WHILE_NOT_VISIBLE = 'media-playback-while-not-visible'

const originString = (document: number): string => URL.parse(originOf(document))?.origin ?? 'null'

function containerAllows(frame: number, feature: string, origin: string): boolean {
  for (const directive of (getAttributeValue(frame, 'allow') ?? '').split(';')) {
    const [name, ...allowlist] = directive.trim().split(/[\t\n\f\r ]+/)
    if (name !== feature) {
      continue
    }
    const src = getAttributeValue(frame, 'src')
    const srcOrigin = src === null ? null : (parseURL(ownerDocumentOf(frame), src)?.origin ?? null)
    return (allowlist.length === 0 ? ["'src'"] : allowlist).some(
      (item) =>
        item === '*' ||
        (item === "'src'" && srcOrigin === origin) ||
        (item === "'self'" && originString(ownerDocumentOf(frame)) === origin) ||
        item === origin,
    )
  }
  return true
}

const shown = (frame: number): boolean => {
  const box = metrics(frame)
  return (
    isBeingRendered(frame) &&
    binding.computedValue(frame, 'visibility') === 'visible' &&
    box !== null &&
    box.width - box.border[1] - box.border[3] - box.padding[1] - box.padding[3] > 0 &&
    box.height - box.border[0] - box.border[2] - box.padding[0] - box.padding[2] > 0
  )
}

function allowedToPlay(state: MediaState): boolean {
  let hidden = false
  let disabled = false
  for (let R = realmOfNode(state.id); R.frame !== undefined; R = R.frame.parent) {
    hidden ||= !shown(R.frame.element)
    disabled ||= !containerAllows(R.frame.element, PLAYBACK_WHILE_NOT_VISIBLE, originString(R.document))
  }
  return !(hidden && disabled)
}

const eligibleForAutoplay = (state: MediaState): boolean =>
  state.canAutoplay &&
  state.paused &&
  hasAttribute(state, 'autoplay') &&
  !sandboxedAutomaticFeatures(state.id) &&
  allowedToPlay(state)

function delayLoadEvent(state: MediaState, delaying: boolean): void {
  if (delaying && !isLazy(state.id)) {
    state.release ??= delayLoad(ownerDocumentOf(state.id))
  } else {
    state.release?.()
    state.release = null
  }
}

async function fetchBytes(R: Realm, id: number, source: URL | object): Promise<Uint8Array | null> {
  if (!(source instanceof URL)) {
    return new Uint8Array(await hostBlobOf(source).arrayBuffer())
  }
  if (source.protocol === 'data:') {
    return decodeDataUrl(source.href)?.bytes ?? null
  }
  if (source.protocol === 'blob:') {
    const blob = resolveObjectURL(source.href)
    return blob === undefined ? null : new Uint8Array(await blob.arrayBuffer())
  }
  const local = R.loadBinary?.(source.href)
  if (local !== undefined && local !== null) {
    return local
  }
  if (R.fetchResource === undefined || !R.loadSubresources || !/^https?:$/.test(source.protocol)) {
    return null
  }
  return R.fetchResource(source.href, wrap(id), R.requests.signal).then(resourceBody, () => null)
}

function sourceFailure(R: Realm, state: MediaState): void {
  const plays = state.plays.splice(0)
  state.error = create(R, IFACE.MediaError, MediaErrorImpl, [
    { code: MEDIA_ERR_SRC_NOT_SUPPORTED, message: 'The media resource is not supported.' },
  ])
  forgetResourceTracks(state)
  setFlag(state, 'networkState', NETWORK_NO_SOURCE)
  state.showPoster = true
  queueMediaTask(
    R,
    state,
    () => {
      fire(R, target(state), 'error')
      delayLoadEvent(state, false)
    },
    () => rejectPlays(R, plays, 'NotSupportedError', 'The media resource is not supported.'),
  )
}

function forgetResourceTracks(state: MediaState): void {
  state.audioTracks = []
  state.videoTracks = []
  forgetResourceTextTracks(state)
}

function parseNpt(value: string): number | null {
  const match = /^(?:(\d+):)?(?:(\d{1,2}):)?(\d+(?:\.\d*)?)$/.exec(value)
  if (match === null) {
    return null
  }
  if (match[1] !== undefined && match[2] === undefined) {
    return Number(match[1]) * 60 + Number(match[3])
  }
  return Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3])
}

function fragmentStart(url: string): number {
  const hash = url.indexOf('#')
  if (hash === -1) {
    return 0
  }
  let start = 0
  for (const pair of url.slice(hash + 1).split('&')) {
    const equals = pair.indexOf('=')
    if (equals === -1) {
      continue
    }
    let name: string
    let value: string
    try {
      name = decodeURIComponent(pair.slice(0, equals))
      value = decodeURIComponent(pair.slice(equals + 1))
    } catch {
      continue
    }
    if (name !== 't') {
      continue
    }
    const time = value.startsWith('npt:') ? value.slice(4) : value
    const parsed = parseNpt(time.split(',')[0])
    if (parsed !== null) {
      start = parsed
    }
  }
  return start
}

function loadResource(R: Realm, state: MediaState, source: URL | object, failed: () => void): void {
  const tasks = state.tasks
  const current = (): boolean => state.tasks === tasks
  state.fragmentStart = source instanceof URL ? fragmentStart(source.href) : 0
  const start = (): void => {
    if (
      source instanceof URL &&
      /^https?:$/.test(source.protocol) &&
      R.fetchStream !== undefined &&
      R.loadSubresources &&
      R.loadBinary === undefined
    ) {
      streamResource(R, state, source, failed)
      return
    }
    void fetchBytes(R, state.id, source).then(
      (bytes) => {
        if (!current()) {
          return
        }
        const info = bytes === null || bytes.length === 0 ? [] : binding.mediaProbe(bytes)
        if (info.length < 5) {
          failed()
          return
        }
        queueMediaTask(R, state, () => {
          metadata(R, state, info)
          fetched(R, state)
        })
      },
      () => current() && failed(),
    )
  }
  if (
    enumerated(state.id, 'preload', PRELOAD, 'metadata', 'metadata') === 'none' &&
    !hasAttribute(state, 'autoplay') &&
    state.paused
  ) {
    setFlag(state, 'networkState', NETWORK_IDLE)
    queueEvent(R, state, 'suspend')
    queueMediaTask(R, state, () => delayLoadEvent(state, false))
    state.resume = () => {
      state.resume = null
      if (current()) {
        delayLoadEvent(state, true)
        setFlag(state, 'networkState', NETWORK_LOADING)
        start()
      }
    }
    return
  }
  start()
}

function streamResource(R: Realm, state: MediaState, url: URL, failed: () => void): void {
  const tasks = state.tasks
  const current = (): boolean => state.tasks === tasks
  const controller = new AbortController()
  state.cancel = () => controller.abort()
  state.received = 0
  state.total = 0
  const signal = AbortSignal.any([R.requests.signal, controller.signal])
  const document = ownerDocumentOf(state.id)
  const cors = potentialCORS(getAttributeValue(state.id, 'crossorigin'))
  const request = resourceRequest(document, url.href, '', undefined, undefined, cors)
  let stall: ReturnType<typeof setTimeout> | undefined
  const waitForData = (): void => {
    clearTimeout(stall)
    stall = setTimeout(
      () =>
        queueMediaTask(R, state, () => {
          state.stalled = true
          noteStateChange()
          fire(R, target(state), 'stalled')
        }),
      STALL_TIMEOUT,
    )
  }
  const read = async (body: AsyncIterable<Uint8Array> | Iterable<Uint8Array>): Promise<void> => {
    const chunks: Uint8Array[] = []
    let probed = 0
    let previous = ''
    let info: number[] | null = null
    let progressed = now()
    waitForData()
    try {
      for await (const chunk of body) {
        if (!current()) {
          return
        }
        waitForData()
        chunks.push(chunk)
        state.received += chunk.length
        if (info === null && state.received >= probed * 2) {
          probed = state.received
          const found = binding.mediaProbe(Buffer.concat(chunks))
          if (found.length >= 5 && found.join() === previous) {
            info = found
            queueMediaTask(R, state, () => metadata(R, state, found))
          }
          previous = found.join()
        }
        if (info !== null) {
          queueMediaTask(R, state, () => advanceReadyState(R, state))
        }
        if (now() - progressed >= PROGRESS_INTERVAL) {
          progressed = now()
          queueMediaTask(R, state, () => {
            state.stalled = false
            noteStateChange()
            fire(R, target(state), 'progress')
          })
        }
      }
    } catch {
      if (current()) {
        if (info === null) {
          failed()
        } else {
          networkError(R, state)
        }
      }
      return
    } finally {
      clearTimeout(stall)
    }
    if (!current()) {
      return
    }
    if (info === null) {
      const found = binding.mediaProbe(Buffer.concat(chunks))
      if (found.length < 5) {
        failed()
        return
      }
      queueMediaTask(R, state, () => metadata(R, state, found))
    }
    queueMediaTask(R, state, () => fetched(R, state))
  }
  void R.fetchStream!(url.href, wrap(state.id), signal, request).then(
    (result) => {
      if (!current()) {
        if (result !== null) {
          cancelBody(result.body)
        }
        return
      }
      if (result === null) {
        failed()
        return
      }
      state.total = Number(resourceHeader(result, 'content-length') ?? 0) || 0
      const body = result.body instanceof Uint8Array ? [result.body] : (result.body as AsyncIterable<Uint8Array>)
      return read(body)
    },
    () => current() && failed(),
  )
}

function networkError(R: Realm, state: MediaState): void {
  state.error = create(R, IFACE.MediaError, MediaErrorImpl, [
    { code: MEDIA_ERR_NETWORK, message: 'The media resource could not be fetched.' },
  ])
  setFlag(state, 'networkState', NETWORK_IDLE)
  queueMediaTask(R, state, () => {
    delayLoadEvent(state, false)
    fire(R, target(state), 'error')
  })
}

function createAvTracks(R: Realm, state: MediaState, count: number, video: boolean): void {
  const tracks = video ? state.videoTracks : state.audioTracks
  for (let index = 0; index < count; index++) {
    const track = create(R, video ? IFACE.VideoTrack : IFACE.AudioTrack, AvTrackImpl, [
      { media: state.id, id: String(index + 1), kind: index === 0 ? 'main' : '', enabled: index === 0 },
    ])
    tracks.push(track)
    const list = avList(R, state, video)
    queueMediaTask(R, state, () => fire(R, list, 'addtrack', { track }, IFACE.TrackEvent))
  }
}

function naturalSize(state: MediaState): void {
  if (elementLocalName(state.id) !== 'video') {
    return
  }
  const [width, height] =
    state.poster !== null && (state.showPoster || state.videoWidth === 0)
      ? state.poster
      : [state.videoWidth, state.videoHeight]
  binding.setImageSize(
    state.id,
    width === 0 && height === 0 ? undefined : [width, height, height > 0 ? width / height : Number.NaN],
  )
}

function hidePoster(state: MediaState): void {
  if (state.showPoster) {
    state.showPoster = false
    naturalSize(state)
  }
}

function loadPoster(R: Realm, state: MediaState): void {
  const generation = ++state.posterLoads
  state.poster = null
  const src = getAttributeValue(state.id, 'poster')
  const url = src === null || src === '' ? null : parseURL(ownerDocumentOf(state.id), src)
  if (url === null) {
    naturalSize(state)
    return
  }
  if (
    deferUntilVisible(R, state.id, () => generation === state.posterLoads && fetchPoster(R, state, url, generation))
  ) {
    return
  }
  fetchPoster(R, state, url, generation)
}

function fetchPoster(R: Realm, state: MediaState, url: URL, generation: number): void {
  const release = delayLoad(ownerDocumentOf(state.id))
  void fetchBytes(R, state.id, url)
    .then(
      (bytes) => {
        if (generation !== state.posterLoads || bytes === null) {
          return
        }
        const decoded = binding.imageDecode(bytes)
        if (decoded.length >= 3) {
          binding.imageRelease(decoded[0])
          state.poster = [decoded[1], decoded[2]]
          naturalSize(state)
        }
      },
      () => {},
    )
    .finally(release)
}

function metadata(R: Realm, state: MediaState, info: number[]): void {
  const [duration, width, height, audio, video, ...text] = info
  createAvTracks(R, state, audio, false)
  createAvTracks(R, state, video, true)
  addResourceTextTracks(R, state, text)
  state.position = 0
  const length = Number.isNaN(duration) ? Infinity : duration
  if (!Object.is(state.duration, length)) {
    state.duration = length
    queueEvent(R, state, 'durationchange')
  }
  if (elementLocalName(state.id) === 'video') {
    state.videoWidth = width
    state.videoHeight = height
    naturalSize(state)
    queueEvent(R, state, 'resize')
  }
  setReadyState(R, state, HAVE_METADATA)
  let jumped = false
  if (state.defaultStart > 0) {
    seek(R, state, state.defaultStart)
    jumped = true
  }
  state.defaultStart = 0
  if (!jumped && state.fragmentStart > 0) {
    seek(R, state, state.fragmentStart)
  }
  advanceReadyState(R, state)
}

function fetched(R: Realm, state: MediaState): void {
  state.loaded = true
  state.cancel = null
  advanceReadyState(R, state)
  queueMediaTask(R, state, () => {
    state.stalled = false
    noteStateChange()
    fire(R, target(state), 'progress')
    setFlag(state, 'networkState', NETWORK_IDLE)
    fire(R, target(state), 'suspend')
  })
}

function bufferedEnd(state: MediaState): number {
  if (state.loaded) {
    return endOf(state)
  }
  return state.total > 0 && Number.isFinite(state.duration)
    ? state.duration * Math.min(1, state.received / state.total)
    : 0
}

function dataReadyState(state: MediaState): number {
  if (state.loaded) {
    return HAVE_ENOUGH_DATA
  }
  // HACK: without decoding, the buffered range is the share of the bytes received, and a second ahead of the current position counts as future data.
  const lead = bufferedEnd(state) - currentPosition(state)
  return lead >= 1 ? HAVE_FUTURE_DATA : lead > 0 ? HAVE_CURRENT_DATA : HAVE_METADATA
}

export function advanceReadyState(R: Realm, state: MediaState): void {
  if (state.readyState === HAVE_NOTHING) {
    return
  }
  setReadyState(
    R,
    state,
    Math.min(dataReadyState(state), textTracksReady(state) ? HAVE_ENOUGH_DATA : HAVE_CURRENT_DATA),
  )
}

function selectResource(R: Realm, state: MediaState): void {
  const id = state.id
  const tasks = state.tasks
  const current = (): boolean => state.tasks === tasks
  setFlag(state, 'networkState', NETWORK_NO_SOURCE)
  state.showPoster = true
  state.waiting = null
  delayLoadEvent(state, true)
  enableMutationLog()
  const attribute = (): void => {
    const src = getAttributeValue(id, 'src') ?? ''
    const url = src === '' ? null : parseURL(ownerDocumentOf(id), src)
    if (url === null) {
      sourceFailure(R, state)
      return
    }
    state.currentSrc = url.href
    loadResource(R, state, url, () => current() && sourceFailure(R, state))
  }
  const process = (candidate: number): void => {
    const src = getAttributeValue(candidate, 'src') ?? ''
    const media = getAttributeValue(candidate, 'media')
    const type = getAttributeValue(candidate, 'type')
    const url = src === '' ? null : parseURL(ownerDocumentOf(candidate), src)
    if (
      url === null ||
      (media !== null && !binding.matchMedia(ownerDocumentOf(id), media)) ||
      (type !== null && canPlayType(type) === '')
    ) {
      failed(candidate)
      return
    }
    state.currentSrc = url.href
    loadResource(R, state, url, () => current() && failed(candidate))
  }
  const failed = (candidate: number): void => {
    if (parentOf(candidate) === id) {
      queueMediaTask(R, state, () => fire(R, wrap(candidate)!, 'error'))
    }
    awaitStableState(() => current() && next())
  }
  const next = (): void => {
    for (let node = afterPointer(state, id); node !== 0; node = afterPointer(state, id)) {
      state.pointer = node
      if (isSource(node)) {
        process(node)
        return
      }
    }
    setFlag(state, 'networkState', NETWORK_NO_SOURCE)
    state.showPoster = true
    queueMediaTask(R, state, () => state.waiting !== null && delayLoadEvent(state, false))
    state.waiting = () => {
      state.waiting = null
      awaitStableState(() => {
        if (current()) {
          delayLoadEvent(state, true)
          setFlag(state, 'networkState', NETWORK_LOADING)
          next()
        }
      })
    }
  }
  const select = (): void => {
    if (!current()) {
      return
    }
    if (!state.parserBlocked) {
      populatePendingTextTracks(state)
    }
    if (state.srcObject !== null) {
      setFlag(state, 'networkState', NETWORK_LOADING)
      queueEvent(R, state, 'loadstart')
      state.currentSrc = ''
      loadResource(R, state, state.srcObject, () => current() && sourceFailure(R, state))
      return
    }
    const children = getAttributeValue(id, 'src') === null
    const candidate = children ? firstSourceChild(id) : 0
    if (children && candidate === 0) {
      setFlag(state, 'networkState', NETWORK_EMPTY)
      delayLoadEvent(state, false)
      return
    }
    setFlag(state, 'networkState', NETWORK_LOADING)
    queueEvent(R, state, 'loadstart')
    if (children) {
      state.pointer = candidate
      process(candidate)
    } else {
      attribute()
    }
  }
  awaitStableState(() => {
    if (!current()) {
      return
    }
    if (deferUntilVisible(R, id, select)) {
      delayLoadEvent(state, false)
    } else {
      select()
    }
  })
}

const isSource = (id: number): boolean => namespaceOf(id) === NS_HTML && elementLocalName(id) === 'source'

export const isMediaElement = (id: number): boolean =>
  namespaceOf(id) === NS_HTML && (elementLocalName(id) === 'audio' || elementLocalName(id) === 'video')

export function mediaFlags(id: number): {
  paused: boolean
  seeking: boolean
  buffering: boolean
  stalled: boolean
  muted: boolean
} {
  const state = mediaStateOf(id)
  const buffering = !state.paused && state.networkState === NETWORK_LOADING && state.readyState <= HAVE_CURRENT_DATA
  return {
    paused: state.paused,
    seeking: state.seeking,
    buffering,
    stalled: buffering && state.stalled,
    muted: isMuted(state),
  }
}

function firstSourceChild(id: number): number {
  for (let child = firstElementChildOf(id); child !== 0; child = nextElementSiblingOf(child)) {
    if (isSource(child)) {
      return child
    }
  }
  return 0
}

const afterPointer = (state: MediaState, id: number): number =>
  state.pointer === 0 ? firstChildOf(id) : nextSiblingOf(state.pointer)

export function mediaChildInserted(node: number): void {
  const parent = parentOf(node)
  if (!isMediaElement(parent)) {
    return
  }
  const state = mediaStateOf(parent)
  if (isSource(node) && getAttributeValue(parent, 'src') === null && state.networkState === NETWORK_EMPTY) {
    selectResource(realmOfNode(parent), state)
  }
  if (state.waiting !== null && afterPointer(state, parent) !== 0) {
    state.waiting()
  }
  trackChildInserted(node, parent)
}

export function mediaChildRemoved(node: number, parent: number, previous: number): void {
  if (isMediaElement(parent)) {
    const state = mediaStateOf(parent)
    if (state.pointer === node) {
      state.pointer = previous
    }
    trackChildRemoved(node, parent)
  }
}

export function mediaRemoved(node: number): void {
  const removed: number[] = isMediaElement(node) ? [node] : []
  if (isElementId(node)) {
    forEachDescendant(node, (id) => {
      if (isMediaElement(id)) {
        removed.push(id)
      }
    })
  }
  for (const id of removed) {
    awaitStableState(() => {
      if (!isConnected(id)) {
        internalPause(realmOfNode(id), mediaStateOf(id))
      }
    })
  }
}

const parserOpen = new Set<MediaState>()

export function mediaParserProgress(document: number, step: number): void {
  for (const state of parserOpen) {
    if (ownerDocumentOf(state.id) === document && (step < 0 || (step > 0 && !isInclusiveAncestor(state.id, step)))) {
      parserOpen.delete(state)
      const R = realmOfNode(state.id)
      state.parserBlocked = false
      trackChildrenConnected(state.id)
      honorTextTrackPreferences(R, state)
      populatePendingTextTracks(state)
      advanceReadyState(R, state)
    }
  }
}

export function mediaConnected(id: number, parserCreated = false): void {
  if (realmOfNode(id).document !== ownerDocumentOf(id)) {
    return
  }
  if (isMediaElement(id)) {
    enableMutationLog()
    const state = mediaStateOf(id)
    if (parserCreated && !state.parserCreated) {
      state.parserCreated = true
      state.parserBlocked = true
      parserOpen.add(state)
    }
    trackChildrenConnected(id)
    if (state.posterLoads === 0 && getAttributeValue(id, 'poster') !== null) {
      loadPoster(realmOfNode(id), state)
    }
    if (getAttributeValue(id, 'src') !== null && state.networkState === NETWORK_EMPTY && !state.started) {
      load(realmOfNode(id), state)
    }
  } else if (isSource(id) && isMediaElement(parentOf(id))) {
    enableMutationLog()
    mediaChildInserted(id)
  }
}

export function mediaAttributeChanged(
  R: Realm,
  id: number,
  localName: string,
  oldValue: string | null,
  value: string | null,
): void {
  if (namespaceOf(id) === NS_HTML && elementLocalName(id) === 'track') {
    trackAttributeChanged(R, id, localName, oldValue, value)
    return
  }
  if (!isMediaElement(id)) {
    return
  }
  if (localName === 'src' && value !== null) {
    load(R, mediaStateOf(id))
  } else if (localName === 'preload' && value !== null && asciiLowercase(value) !== 'none') {
    mediaStateOf(id).resume?.()
  } else if (localName === 'poster' && elementLocalName(id) === 'video') {
    loadPoster(R, mediaStateOf(id))
  } else if (localName === 'loop') {
    sync(R, mediaStateOf(id))
  }
}

const MEDIA_CODECS = new Map([
  ['audio/flac', /^flac$/],
  ['audio/mp4', /^(?:mp4a\.40\.(?:2|5|29)|mp4a\.6[9b]|opus|flac|iamf\.\d{3}\.\d{3}\.(?:opus|mp4a\.40\.2|flac|ipcm))$/i],
  ['audio/mpeg', /^(?:mp3|mp4a\.6[9b])$/],
  ['audio/ogg', /^(?:opus|vorbis|flac)$/],
  ['audio/wav', /^1$/],
  ['audio/webm', /^(?:opus|vorbis)$/],
  ['video/3gpp', /^(?:samr|mp4v\.20\.8|mp4a\.40\.2|avc1\.[\da-f]{6})$/i],
  ['video/mp4', /^(?:mp4a\.40\.(?:2|5|29)|avc[13]\.[\da-f]{6}|mp4v\.20\.(?:8|240)|opus|flac)$/i],
  ['video/ogg', /^(?:opus|vorbis|theora)$/],
  ['video/webm', /^(?:opus|vorbis|vp8(?:\.0)?|vp9(?:\.0)?)$/],
])

function canPlayType(type: string): string {
  let mime: MIMEType
  try {
    mime = new MIMEType(type)
  } catch {
    return ''
  }
  const codecs = MEDIA_CODECS.get(mime.essence)
  const parameter = mime.params.get('codecs')
  if (codecs === undefined) {
    return ''
  }
  if (parameter === null) {
    return 'maybe'
  }
  return parameter.split(',').every((codec) => codecs.test(codec.trim())) ? 'probably' : ''
}

function load(R: Realm, state: MediaState): void {
  state.started = true
  state.cancel?.()
  state.cancel = null
  state.stalled = false
  noteStateChange()
  state.tasks++
  state.seeks++
  for (const settle of state.settles.splice(0)) {
    settle.done = true
    settle.run()
  }
  state.resume = null
  if (state.networkState === NETWORK_LOADING || state.networkState === NETWORK_IDLE) {
    queueEvent(R, state, 'abort')
  }
  if (state.networkState !== NETWORK_EMPTY) {
    queueEvent(R, state, 'emptied')
    forgetResourceTracks(state)
    deactivateCues(state)
    setFlag(state, 'readyState', HAVE_NOTHING)
    stopClock(state)
    if (!state.paused) {
      setFlag(state, 'paused', true)
      rejectPlays(R, state.plays.splice(0), 'AbortError', 'The play() request was interrupted by a call to load().')
    }
    if (state.seeking) {
      setFlag(state, 'seeking', false)
    }
    const moved = state.position !== 0
    state.position = 0
    if (moved) {
      fireTimeupdate(R, state)
    }
    state.duration = Number.NaN
    state.loaded = false
    state.loadedData = false
    state.played = []
    if (state.videoWidth !== 0 || state.videoHeight !== 0) {
      state.videoWidth = 0
      state.videoHeight = 0
    }
    naturalSize(state)
    setFlag(state, 'networkState', NETWORK_EMPTY)
  }
  state.playbackRate = state.defaultPlaybackRate
  state.error = null
  state.canAutoplay = true
  selectResource(R, state)
}

function internalPlay(R: Realm, state: MediaState): void {
  if (state.networkState === NETWORK_EMPTY) {
    selectResource(R, state)
  }
  if (endedPlayback(state) && state.playbackRate >= 0) {
    seek(R, state, 0)
  }
  if (state.paused) {
    setFlag(state, 'paused', false)
    if (state.showPoster) {
      hidePoster(state)
      timeMarchesOn(R, state, false)
    }
    queueEvent(R, state, 'play')
    if (state.readyState <= HAVE_CURRENT_DATA) {
      queueEvent(R, state, 'waiting')
    } else {
      notifyAboutPlaying(R, state)
    }
  } else if (state.readyState >= HAVE_FUTURE_DATA) {
    const plays = state.plays.splice(0)
    queueMediaTask(
      R,
      state,
      () => {},
      () => {
        for (const play of plays) {
          play.resolve(undefined)
        }
      },
    )
  }
  state.canAutoplay = false
  state.resume?.()
  sync(R, state)
}

function internalPause(R: Realm, state: MediaState): void {
  state.canAutoplay = false
  if (state.networkState === NETWORK_EMPTY) {
    selectResource(R, state)
  }
  if (state.paused) {
    return
  }
  stopClock(state)
  setFlag(state, 'paused', true)
  const plays = state.plays.splice(0)
  queueMediaTask(
    R,
    state,
    () => {
      fire(R, target(state), 'timeupdate')
      fire(R, target(state), 'pause')
    },
    () => rejectPlays(R, plays, 'AbortError', 'The play() request was interrupted by a call to pause().'),
  )
}

function timeRanges(R: Realm, ranges: [number, number][]): object {
  return create(R, IFACE.TimeRanges, TimeRangesImpl, [ranges])
}

function setRate(R: Realm, state: MediaState, key: 'playbackRate' | 'defaultPlaybackRate', value: number): void {
  if (state[key] === value) {
    return
  }
  if (key === 'playbackRate') {
    stopClock(state)
  }
  state[key] = value
  queueEvent(R, state, 'ratechange')
  if (key === 'playbackRate') {
    sync(R, state)
  }
}

function avList(R: Realm, state: MediaState, video: boolean): object {
  const iface = video ? IFACE.VideoTrackList : IFACE.AudioTrackList
  return (state.lists[iface] ??= create(R, iface, AvListImpl, [{ media: state.id, video }]))
}

const avListTracks = (self: Platform): object[] => {
  const list = EventTargetStateImpl.state(self as AvListImpl)
  const state = mediaStateOf(list.media)
  return list.video ? state.videoTracks : state.audioTracks
}

const avTrack = (self: Platform): AvTrackState => StateImpl.state(self as AvTrackImpl)

function setAvTrack(R: Realm, self: Platform, value: boolean, video: boolean): void {
  const track = avTrack(self)
  if (track.enabled === value) {
    return
  }
  track.enabled = value
  const state = mediaStateOf(track.media)
  const tracks = video ? state.videoTracks : state.audioTracks
  if (video && value) {
    for (const other of tracks) {
      if (other !== proxyOf(self)) {
        avTrack(Platform.unwrap(other)!).enabled = false
      }
    }
  }
  if (tracks.includes(proxyOf(self))) {
    const list = avList(R, state, video)
    queueMediaTask(R, state, () => fire(R, list, 'change'))
  }
}

const rangesOf = (self: Platform): [number, number][] => StateImpl.state(self as TimeRangesImpl)

const outOfRange = (R: Realm): never => {
  throw domException(R, 'IndexSizeError', 'The index is not in the allowed range.')
}

const self$ = (self: Platform): MediaState => mediaState(self)

const HTMLMediaElement = {
  get_error: (_: Realm, self: Platform) => self$(self).error,
  get_srcObject: (_: Realm, self: Platform) => self$(self).srcObject,
  set_srcObject(R: Realm, self: Platform, value: object | null): void {
    const state = self$(self)
    if (value !== null && !(Platform.unwrap(value) instanceof BlobImpl)) {
      throw domException(R, 'NotSupportedError', 'Only Blob media provider objects are supported.')
    }
    state.srcObject = value
    load(R, state)
  },
  get_currentSrc: (_: Realm, self: Platform) => self$(self).currentSrc,
  get_crossOrigin: (_: Realm, self: Platform) =>
    enumerated(idOfSelf(self), 'crossorigin', CORS_SETTINGS, null, 'anonymous'),
  set_crossOrigin(R: Realm, self: Platform, value: string | null): void {
    if (value === null) {
      removeAttributeValue(R, idOfSelf(self), 'crossorigin')
    } else {
      setAttributeValue(R, idOfSelf(self), 'crossorigin', value)
    }
  },
  get_networkState: (_: Realm, self: Platform) => self$(self).networkState,
  get_preload: (_: Realm, self: Platform) => enumerated(idOfSelf(self), 'preload', PRELOAD, 'metadata', 'metadata'),
  set_preload: (R: Realm, self: Platform, value: string) => setAttributeValue(R, idOfSelf(self), 'preload', value),
  get_buffered(R: Realm, self: Platform): object {
    const end = bufferedEnd(self$(self))
    return timeRanges(R, end > 0 ? [[0, end]] : [])
  },
  load: (R: Realm, self: Platform) => load(R, self$(self)),
  canPlayType: (_: Realm, _self: Platform, type: string) => canPlayType(type),
  get_readyState: (_: Realm, self: Platform) => self$(self).readyState,
  get_seeking: (_: Realm, self: Platform) => self$(self).seeking,
  get_currentTime(_: Realm, self: Platform): number {
    const state = self$(self)
    return state.readyState === HAVE_NOTHING ? state.defaultStart : currentPosition(state)
  },
  set_currentTime(R: Realm, self: Platform, value: number): void {
    const state = self$(self)
    if (state.readyState === HAVE_NOTHING) {
      state.defaultStart = value
    } else {
      seek(R, state, value)
    }
  },
  fastSeek: (R: Realm, self: Platform, value: number) => seek(R, self$(self), value),
  get_duration: (_: Realm, self: Platform) => self$(self).duration,
  getStartDate: (R: Realm) => new R.intrinsics.Date(Number.NaN),
  get_paused: (_: Realm, self: Platform) => self$(self).paused,
  get_defaultPlaybackRate: (_: Realm, self: Platform) => self$(self).defaultPlaybackRate,
  set_defaultPlaybackRate: (R: Realm, self: Platform, value: number) =>
    setRate(R, self$(self), 'defaultPlaybackRate', value),
  get_playbackRate: (_: Realm, self: Platform) => self$(self).playbackRate,
  set_playbackRate: (R: Realm, self: Platform, value: number) => setRate(R, self$(self), 'playbackRate', value),
  get_preservesPitch: (_: Realm, self: Platform) => self$(self).preservesPitch,
  set_preservesPitch(_: Realm, self: Platform, value: boolean): void {
    self$(self).preservesPitch = value
  },
  get_played(R: Realm, self: Platform): object {
    const state = self$(self)
    const ranges = [...state.played]
    if (state.playedFrom !== null) {
      ranges.push([
        Math.min(state.playedFrom, currentPosition(state)),
        Math.max(state.playedFrom, currentPosition(state)),
      ])
    }
    return timeRanges(R, normalize(ranges))
  },
  get_seekable(R: Realm, self: Platform): object {
    const state = self$(self)
    return timeRanges(R, state.readyState >= HAVE_METADATA && state.duration > 0 ? [[0, state.duration]] : [])
  },
  get_ended(_: Realm, self: Platform): boolean {
    const state = self$(self)
    return endedPlayback(state) && state.playbackRate >= 0
  },
  play(R: Realm, self: Platform): Promise<undefined> {
    const state = self$(self)
    if (!allowedToPlay(state)) {
      return R.intrinsics.Promise.reject(
        domException(R, 'NotAllowedError', 'The media element is not allowed to play.'),
      )
    }
    const error = state.error === null ? null : StateImpl.state(Platform.unwrap(state.error) as MediaErrorImpl)
    if (error?.code === MEDIA_ERR_SRC_NOT_SUPPORTED) {
      return R.intrinsics.Promise.reject(domException(R, 'NotSupportedError', 'The media resource is not supported.'))
    }
    const promise = new R.intrinsics.Promise<undefined>((resolve, reject) => state.plays.push({ resolve, reject }))
    internalPlay(R, state)
    return promise
  },
  pause: (R: Realm, self: Platform) => internalPause(R, self$(self)),
  get_volume: (_: Realm, self: Platform) => self$(self).volume,
  set_volume(R: Realm, self: Platform, value: number): void {
    if (value < 0 || value > 1) {
      throw domException(R, 'IndexSizeError', `The volume provided (${value}) is outside the range [0, 1].`)
    }
    const state = self$(self)
    if (state.volume !== value) {
      state.volume = value
      queueEvent(R, state, 'volumechange')
    }
  },
  get_muted: (_: Realm, self: Platform) => isMuted(self$(self)),
  set_muted(R: Realm, self: Platform, value: boolean): void {
    const state = self$(self)
    const before = isMuted(state)
    setFlag(state, 'muted', value)
    if (before !== value) {
      queueEvent(R, state, 'volumechange')
    }
  },
  get_loading: (_: Realm, self: Platform) => (lazyAttribute(idOfSelf(self)) ? 'lazy' : 'eager'),
  set_loading: (R: Realm, self: Platform, value: string) => setAttributeValue(R, idOfSelf(self), 'loading', value),
  get_controlsList: (R: Realm, self: Platform) => tokenList(R, self, 'controlslist', CONTROLS_LIST),
  get_audioTracks: (R: Realm, self: Platform) => avList(R, self$(self), false),
  get_videoTracks: (R: Realm, self: Platform) => avList(R, self$(self), true),
  get_textTracks: (R: Realm, self: Platform) => textTrackList(R, self$(self)),
}

const avListImplementation = {
  get_length: (_: Realm, self: Platform) => avListTracks(self).length,
  indexedGetter: (_: Realm, self: Platform, index: number) => avListTracks(self)[index],
  getTrackById: (_: Realm, self: Platform, id: string) =>
    avListTracks(self).find((track) => avTrack(Platform.unwrap(track)!).id === id) ?? null,
}

const avTrackImplementation = {
  get_id: (_: Realm, self: Platform) => avTrack(self).id,
  get_kind: (_: Realm, self: Platform) => avTrack(self).kind,
  get_label: () => '',
  get_language: () => '',
}

export const mediaImplementations = {
  HTMLMediaElement,
  HTMLAudioElement: {
    factory_Audio(R: Realm, _newTarget: Function, src?: string): object {
      const id = binding.createElement(R.document, 'audio')
      setAttributeValue(R, id, 'preload', 'auto')
      if (src !== undefined) {
        setAttributeValue(R, id, 'src', src)
      }
      return wrap(id)!
    },
  },
  HTMLVideoElement: {
    get_videoWidth: (_: Realm, self: Platform) => self$(self).videoWidth,
    get_videoHeight: (_: Realm, self: Platform) => self$(self).videoHeight,
  },
  MediaError: {
    get_code: (_: Realm, self: Platform) => StateImpl.state(self as MediaErrorImpl).code,
    get_message: (_: Realm, self: Platform) => StateImpl.state(self as MediaErrorImpl).message,
  },
  TimeRanges: {
    get_length: (_: Realm, self: Platform) => rangesOf(self).length,
    start: (R: Realm, self: Platform, index: number) => rangesOf(self)[index]?.[0] ?? outOfRange(R),
    end: (R: Realm, self: Platform, index: number) => rangesOf(self)[index]?.[1] ?? outOfRange(R),
  },
  AudioTrackList: avListImplementation,
  VideoTrackList: {
    ...avListImplementation,
    get_selectedIndex: (_: Realm, self: Platform) =>
      avListTracks(self).findIndex((track) => avTrack(Platform.unwrap(track)!).enabled),
  },
  AudioTrack: {
    ...avTrackImplementation,
    get_enabled: (_: Realm, self: Platform) => avTrack(self).enabled,
    set_enabled: (R: Realm, self: Platform, value: boolean) => setAvTrack(R, self, value, false),
  },
  VideoTrack: {
    ...avTrackImplementation,
    get_selected: (_: Realm, self: Platform) => avTrack(self).enabled,
    set_selected: (R: Realm, self: Platform, value: boolean) => setAvTrack(R, self, value, true),
  },
}

export { internalPause }
