import { MIMEType } from 'node:util'

import { IFACE } from '../generated/ids.ts'
import { domException } from '../errors.ts'
import { delayLoad } from '../loader.ts'
import { NS_HTML, binding, elementLocalName, namespaceOf } from '../native.ts'
import { EventTargetImpl, NodeImpl, StateImpl } from '../objects.ts'
import { Platform, create } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { ownerDocumentOf, realmOfNode, wrap } from '../wrap.ts'
import { parseURL } from './document.ts'
import { getAttributeValue, removeAttributeValue, setAttributeValue, tokenList } from './element.ts'
import { fire } from './events.ts'
import { deferUntilVisible, lazyAttribute } from './image.ts'
import { asciiLowercase, idOfSelf } from './node.ts'
import { enableMutationLog } from './observers.ts'
import { noteStateChange } from './states.ts'
import { firstChildOf, firstElementChildOf, nextElementSiblingOf, nextSiblingOf, parentOf } from './tree.ts'
import { queueTask } from './window.ts'

const NETWORK_EMPTY = 0
const NETWORK_LOADING = 2
const NETWORK_NO_SOURCE = 3
const MEDIA_ERR_SRC_NOT_SUPPORTED = 4

interface MediaState {
  muted: boolean | null
  volume: number
  playbackRate: number
  defaultPlaybackRate: number
  preservesPitch: boolean
  paused: boolean
  startPosition: number
  plays: { resolve: (value: undefined) => void; reject: (error: unknown) => void }[]
  tasks: number
  lists: Record<number, object>
  networkState: number
  error: object | null
  currentSrc: string
  pointer: number
  waiting: (() => void) | null
  release: (() => void) | null
  started: boolean
}

class MediaErrorImpl extends StateImpl<{ code: number; message: string }> {}

function mediaState(self: Platform): MediaState {
  const extra = NodeImpl.extra(self as NodeImpl)
  return (extra.media ??= {
    muted: null,
    volume: 1,
    playbackRate: 1,
    defaultPlaybackRate: 1,
    preservesPitch: true,
    paused: true,
    startPosition: 0,
    plays: [],
    tasks: 0,
    lists: {},
    networkState: NETWORK_EMPTY,
    error: null,
    currentSrc: '',
    pointer: 0,
    waiting: null,
    release: null,
    started: false,
  }) as MediaState
}

function setMediaState<K extends 'networkState' | 'paused' | 'muted'>(
  state: MediaState,
  key: K,
  value: MediaState[K],
): void {
  state[key] = value
  noteStateChange()
}

function queueMediaTask(R: Realm, self: Platform, steps: (target: object, current: boolean) => void): void {
  const state = mediaState(self)
  const tasks = state.tasks
  const target = wrap(idOfSelf(self))!
  queueTask(R, () => steps(target, state.tasks === tasks), 0)
}

const queueEvent = (R: Realm, self: Platform, type: string): void =>
  queueMediaTask(R, self, (target, current) => current && fire(R, target, type))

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
const TRACK_KINDS = new Map(
  ['subtitles', 'captions', 'descriptions', 'chapters', 'metadata'].map((kind) => [kind, kind]),
)

function enumerated(
  self: Platform,
  name: string,
  states: Map<string, string>,
  missing: string | null,
  invalid: string | null,
): string | null {
  const value = getAttributeValue(idOfSelf(self), name)
  return value === null ? missing : (states.get(asciiLowercase(value)) ?? invalid)
}

const isMuted = (self: Platform, state: MediaState): boolean =>
  state.muted ?? getAttributeValue(idOfSelf(self), 'muted') !== null

function setRate(R: Realm, self: Platform, key: 'playbackRate' | 'defaultPlaybackRate', value: number): void {
  const state = mediaState(self)
  if (state[key] !== value) {
    state[key] = value
    queueEvent(R, self, 'ratechange')
  }
}

const seek = (_: Realm, self: Platform, time: number): void => {
  mediaState(self).startPosition = time
}

const timeRanges = (R: Realm): object => create(R, IFACE.TimeRanges, Platform)

const trackList = (R: Realm, self: Platform, iface: number): object =>
  (mediaState(self).lists[iface] ??= create(R, iface, EventTargetImpl))

const emptyTrackList = {
  get_length: () => 0,
  indexedGetter: () => undefined,
  getTrackById: () => null,
}

const isSource = (id: number): boolean => namespaceOf(id) === NS_HTML && elementLocalName(id) === 'source'

export const isMediaElement = (id: number): boolean =>
  namespaceOf(id) === NS_HTML && (elementLocalName(id) === 'audio' || elementLocalName(id) === 'video')

const selfOf = (id: number): Platform => Platform.unwrap(wrap(id)!)!

export function mediaFlags(id: number): { paused: boolean; buffering: boolean; muted: boolean } {
  const self = selfOf(id)
  const state = mediaState(self)
  return {
    paused: state.paused,
    buffering: !state.paused && state.networkState === NETWORK_LOADING,
    muted: isMuted(self, state),
  }
}

function delayLoadEvent(state: MediaState, id: number, delaying: boolean): void {
  if (delaying) {
    state.release ??= delayLoad(ownerDocumentOf(id))
  } else {
    state.release?.()
    state.release = null
  }
}

function fetchMedia(R: Realm, id: number, url: URL): Promise<unknown> {
  const fetched =
    R.fetchResource === undefined || !R.loadSubresources || !/^https?:$/.test(url.protocol)
      ? Promise.resolve(null)
      : R.fetchResource(url.href, wrap(id), R.requests.signal).catch(() => null)
  return fetched.then(() => new Promise((resolve) => queueTask(R, () => resolve(null), 0)))
}

function sourceFailure(R: Realm, self: Platform): void {
  const state = mediaState(self)
  const plays = state.plays.splice(0)
  state.error = create(R, IFACE.MediaError, MediaErrorImpl, [
    { code: MEDIA_ERR_SRC_NOT_SUPPORTED, message: 'The media resource is not supported.' },
  ])
  setMediaState(state, 'networkState', NETWORK_NO_SOURCE)
  queueMediaTask(R, self, (target, current) => {
    if (current) {
      fire(R, target, 'error')
    }
    for (const play of plays) {
      play.reject(domException(R, 'NotSupportedError', 'The media resource is not supported.'))
    }
    if (current) {
      delayLoadEvent(state, idOfSelf(self), false)
    }
  })
}

function selectResource(R: Realm, self: Platform): void {
  const state = mediaState(self)
  const id = idOfSelf(self)
  const tasks = state.tasks
  const current = (): boolean => state.tasks === tasks
  setMediaState(state, 'networkState', NETWORK_NO_SOURCE)
  state.waiting = null
  delayLoadEvent(state, id, true)
  enableMutationLog()
  const attribute = (): void => {
    const src = getAttributeValue(id, 'src') ?? ''
    const url = src === '' ? null : parseURL(ownerDocumentOf(id), src)
    if (url === null) {
      sourceFailure(R, self)
      return
    }
    state.currentSrc = url.href
    void fetchMedia(R, id, url).then(() => current() && sourceFailure(R, self))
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
    void fetchMedia(R, id, url).then(() => current() && failed(candidate))
  }
  const failed = (candidate: number): void => {
    if (parentOf(candidate) === id) {
      queueMediaTask(R, self, (_, live) => live && fire(R, wrap(candidate)!, 'error'))
    }
    queueMicrotask(() => current() && next())
  }
  const next = (): void => {
    for (let node = afterPointer(state, id); node !== 0; node = afterPointer(state, id)) {
      state.pointer = node
      if (isSource(node)) {
        process(node)
        return
      }
    }
    setMediaState(state, 'networkState', NETWORK_NO_SOURCE)
    queueMediaTask(R, self, (_, live) => live && state.waiting !== null && delayLoadEvent(state, id, false))
    state.waiting = () => {
      state.waiting = null
      queueMicrotask(() => {
        if (current()) {
          delayLoadEvent(state, id, true)
          setMediaState(state, 'networkState', NETWORK_LOADING)
          next()
        }
      })
    }
  }
  const select = (): void => {
    if (!current()) {
      return
    }
    const children = getAttributeValue(id, 'src') === null
    const candidate = children ? firstSourceChild(id) : 0
    if (children && candidate === 0) {
      setMediaState(state, 'networkState', NETWORK_EMPTY)
      delayLoadEvent(state, id, false)
      return
    }
    setMediaState(state, 'networkState', NETWORK_LOADING)
    queueEvent(R, self, 'loadstart')
    if (children) {
      state.pointer = candidate
      process(candidate)
    } else {
      attribute()
    }
  }
  queueMicrotask(() => {
    if (!current()) {
      return
    }
    if (deferUntilVisible(R, id, select)) {
      delayLoadEvent(state, id, false)
    } else {
      select()
    }
  })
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

function sourceInserted(R: Realm, media: number): void {
  const state = mediaState(selfOf(media))
  if (getAttributeValue(media, 'src') === null && state.networkState === NETWORK_EMPTY) {
    selectResource(R, selfOf(media))
  }
}

export function mediaChildInserted(node: number): void {
  const parent = parentOf(node)
  if (!isMediaElement(parent)) {
    return
  }
  const state = mediaState(selfOf(parent))
  if (isSource(node)) {
    sourceInserted(realmOfNode(parent), parent)
  }
  if (state.waiting !== null && afterPointer(state, parent) !== 0) {
    state.waiting()
  }
}

export function mediaChildRemoved(node: number, parent: number, previous: number): void {
  if (isMediaElement(parent)) {
    const state = mediaState(selfOf(parent))
    if (state.pointer === node) {
      state.pointer = previous
    }
  }
}

export function mediaConnected(id: number): void {
  if (realmOfNode(id).document !== ownerDocumentOf(id)) {
    return
  }
  if (isMediaElement(id)) {
    enableMutationLog()
    const state = mediaState(selfOf(id))
    if (getAttributeValue(id, 'src') !== null && state.networkState === NETWORK_EMPTY && !state.started) {
      HTMLMediaElement.load(realmOfNode(id), selfOf(id))
    }
  } else if (isSource(id) && isMediaElement(parentOf(id))) {
    enableMutationLog()
    mediaChildInserted(id)
  }
}

export function mediaAttributeChanged(R: Realm, id: number, localName: string, value: string | null): void {
  if (localName === 'src' && value !== null && isMediaElement(id)) {
    HTMLMediaElement.load(R, selfOf(id))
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

const outOfRange = (R: Realm): never => {
  throw domException(R, 'IndexSizeError', 'The index is not in the allowed range.')
}

const HTMLMediaElement = {
  get_error: (_: Realm, self: Platform) => mediaState(self).error,
  get_currentSrc: (_: Realm, self: Platform) => mediaState(self).currentSrc,
  get_crossOrigin: (_: Realm, self: Platform) => enumerated(self, 'crossorigin', CORS_SETTINGS, null, 'anonymous'),
  set_crossOrigin(R: Realm, self: Platform, value: string | null): void {
    if (value === null) {
      removeAttributeValue(R, idOfSelf(self), 'crossorigin')
    } else {
      setAttributeValue(R, idOfSelf(self), 'crossorigin', value)
    }
  },
  get_networkState: (_: Realm, self: Platform) => mediaState(self).networkState,
  get_preload: (_: Realm, self: Platform) => enumerated(self, 'preload', PRELOAD, 'metadata', 'metadata'),
  set_preload: (R: Realm, self: Platform, value: string) => setAttributeValue(R, idOfSelf(self), 'preload', value),
  get_buffered: timeRanges,
  load(R: Realm, self: Platform): void {
    const state = mediaState(self)
    state.started = true
    state.tasks++
    if (state.networkState === NETWORK_LOADING) {
      queueEvent(R, self, 'abort')
    }
    if (state.networkState !== NETWORK_EMPTY) {
      queueEvent(R, self, 'emptied')
      setMediaState(state, 'networkState', NETWORK_EMPTY)
      if (state.startPosition !== 0) {
        state.startPosition = 0
        queueEvent(R, self, 'timeupdate')
      }
    }
    if (!state.paused) {
      setMediaState(state, 'paused', true)
      for (const play of state.plays.splice(0)) {
        play.reject(domException(R, 'AbortError', 'The play() request was interrupted by a call to load().'))
      }
    }
    state.playbackRate = state.defaultPlaybackRate
    state.error = null
    selectResource(R, self)
  },
  canPlayType: (_: Realm, _self: Platform, type: string) => canPlayType(type),
  get_readyState: () => 0,
  get_seeking: () => false,
  get_currentTime: (_: Realm, self: Platform) => mediaState(self).startPosition,
  set_currentTime: seek,
  fastSeek: seek,
  get_duration: () => Number.NaN,
  get_paused: (_: Realm, self: Platform) => mediaState(self).paused,
  get_defaultPlaybackRate: (_: Realm, self: Platform) => mediaState(self).defaultPlaybackRate,
  set_defaultPlaybackRate: (R: Realm, self: Platform, value: number) => setRate(R, self, 'defaultPlaybackRate', value),
  get_playbackRate: (_: Realm, self: Platform) => mediaState(self).playbackRate,
  set_playbackRate: (R: Realm, self: Platform, value: number) => setRate(R, self, 'playbackRate', value),
  get_preservesPitch: (_: Realm, self: Platform) => mediaState(self).preservesPitch,
  set_preservesPitch(_: Realm, self: Platform, value: boolean): void {
    mediaState(self).preservesPitch = value
  },
  get_played: timeRanges,
  get_seekable: timeRanges,
  get_ended: () => false,
  play(R: Realm, self: Platform): Promise<undefined> {
    const state = mediaState(self)
    if (state.error !== null) {
      return R.intrinsics.Promise.reject(domException(R, 'NotSupportedError', 'The media resource is not supported.'))
    }
    if (state.networkState === NETWORK_EMPTY) {
      selectResource(R, self)
    }
    const promise = new R.intrinsics.Promise<undefined>((resolve, reject) => state.plays.push({ resolve, reject }))
    if (state.networkState === NETWORK_EMPTY) {
      selectResource(R, self)
    }
    if (state.paused) {
      setMediaState(state, 'paused', false)
      queueEvent(R, self, 'play')
      queueEvent(R, self, 'waiting')
    }
    return promise
  },
  pause(R: Realm, self: Platform): void {
    const state = mediaState(self)
    if (state.networkState === NETWORK_EMPTY) {
      selectResource(R, self)
    }
    if (state.paused) {
      return
    }
    setMediaState(state, 'paused', true)
    const plays = state.plays.splice(0)
    queueMediaTask(R, self, (target, current) => {
      if (current) {
        fire(R, target, 'timeupdate')
        fire(R, target, 'pause')
      }
      for (const play of plays) {
        play.reject(domException(R, 'AbortError', 'The play() request was interrupted by a call to pause().'))
      }
    })
  },
  get_volume: (_: Realm, self: Platform) => mediaState(self).volume,
  set_volume(R: Realm, self: Platform, value: number): void {
    if (value < 0 || value > 1) {
      throw domException(R, 'IndexSizeError', `The volume provided (${value}) is outside the range [0, 1].`)
    }
    const state = mediaState(self)
    if (state.volume !== value) {
      state.volume = value
      queueEvent(R, self, 'volumechange')
    }
  },
  get_muted: (_: Realm, self: Platform) => isMuted(self, mediaState(self)),
  set_muted(R: Realm, self: Platform, value: boolean): void {
    const state = mediaState(self)
    const before = isMuted(self, state)
    setMediaState(state, 'muted', value)
    if (before !== value) {
      queueEvent(R, self, 'volumechange')
    }
  },
  get_loading: (_: Realm, self: Platform) => (lazyAttribute(idOfSelf(self)) ? 'lazy' : 'eager'),
  set_loading: (R: Realm, self: Platform, value: string) => setAttributeValue(R, idOfSelf(self), 'loading', value),
  get_audioTracks: (R: Realm, self: Platform) => trackList(R, self, IFACE.AudioTrackList),
  get_videoTracks: (R: Realm, self: Platform) => trackList(R, self, IFACE.VideoTrackList),
  get_textTracks: (R: Realm, self: Platform) => trackList(R, self, IFACE.TextTrackList),
}

const SANDBOX_TOKENS = [
  'allow-downloads',
  'allow-forms',
  'allow-modals',
  'allow-orientation-lock',
  'allow-pointer-lock',
  'allow-popups',
  'allow-popups-to-escape-sandbox',
  'allow-presentation',
  'allow-same-origin',
  'allow-scripts',
  'allow-top-navigation',
  'allow-top-navigation-by-user-activation',
  'allow-top-navigation-to-custom-protocols',
]

export const embeddedImplementations = {
  HTMLIFrameElement: {
    get_sandbox: (R: Realm, self: Platform) => tokenList(R, self, 'sandbox', SANDBOX_TOKENS),
  },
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
    get_videoWidth: () => 0,
    get_videoHeight: () => 0,
  },
  HTMLTrackElement: {
    get_kind: (_: Realm, self: Platform) => enumerated(self, 'kind', TRACK_KINDS, 'subtitles', 'metadata'),
    set_kind: (R: Realm, self: Platform, value: string) => setAttributeValue(R, idOfSelf(self), 'kind', value),
    get_readyState: () => 0,
  },
  HTMLObjectElement: {
    get_contentDocument: () => null,
    get_contentWindow: () => null,
    getSVGDocument: () => null,
  },
  HTMLEmbedElement: {
    getSVGDocument: () => null,
  },
  MediaError: {
    get_code: (_: Realm, self: Platform) => StateImpl.state(self as MediaErrorImpl).code,
    get_message: (_: Realm, self: Platform) => StateImpl.state(self as MediaErrorImpl).message,
  },
  TimeRanges: {
    get_length: () => 0,
    start: outOfRange,
    end: outOfRange,
  },
  AudioTrackList: emptyTrackList,
  VideoTrackList: { ...emptyTrackList, get_selectedIndex: () => -1 },
  TextTrackList: emptyTrackList,
}
