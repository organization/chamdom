import { IFACE } from '../generated/ids';
import { domException } from '../errors';
import { potentialCORS, resourceRequest } from '../loader';
import { NamespaceCode, elementLocalName, namespaceOf } from '../native';
import { EventTargetStateImpl, NodeImpl, StateImpl } from '../objects';
import { Platform, create } from '../platform';
import { ownerDocumentOf, realmOfNode, wrap } from '../wrap';
import { parseURL } from './document';
import { getAttributeValue, setAttributeValue } from './element';
import { fire } from './events';
import {
  advanceReadyState,
  awaitStableState,
  currentPosition,
  enumerated,
  fireTimeupdate,
  internalPause,
  mediaState,
  mediaStateOf,
  queueMediaTask,
} from './media';
import { idOfSelf } from './node';
import { loadSubresource } from './subresource';
import { firstElementChildOf, nextElementSiblingOf, parentOf } from './tree';
import { cueFragment, defaultSettings, parseWebVTT } from './webvtt';
import { queueTask } from './window';
import type { AnyConstructor } from '../types/common';
import type { CueEvent, CueSettings, CueState, MediaState, MediaTracks, TrackState } from '../types/graphics';
import type { Realm } from '../types/realm';

const TrackReadyState = {
  NOT_LOADED: 0,
  LOADING: 1,
  LOADED: 2,
  FAILED: 3,
} as const;

const TRACK_KINDS = new Map(
  ['subtitles', 'captions', 'descriptions', 'chapters', 'metadata'].map((kind) => [kind, kind]),
);

class TextTrackImpl extends EventTargetStateImpl<TrackState> {}
class CueImpl extends EventTargetStateImpl<CueState> {}
class CueListImpl extends StateImpl<() => CueState[]> {}
class TrackListImpl extends EventTargetStateImpl<MediaState> {}

let cueOrder = 0;

const mediaTracksOf = new WeakMap<MediaState, MediaTracks>();

const tracksData = (media: MediaState): MediaTracks => {
  let data = mediaTracksOf.get(media);
  if (data === undefined) {
    data = {
      api: [],
      resource: [],
      list: null,
      pending: [],
      selected: false,
      changeQueued: false,
      lastTime: null,
      introduced: new Set(),
    };
    mediaTracksOf.set(media, data);
  }
  return data;
};

const trackState = (self: Platform): TrackState => EventTargetStateImpl.state(self as TextTrackImpl);
const cueState = (self: Platform): CueState => EventTargetStateImpl.state(self as CueImpl);

const isTrackElement = (id: number): boolean =>
  namespaceOf(id) === NamespaceCode.HTML && elementLocalName(id) === 'track';

const trackObject = (R: Realm, track: TrackState): object => {
  return (track.object ??= create(R, IFACE.TextTrack, TextTrackImpl, [track]));
};

const cueObject = (R: Realm, cue: CueState): object => {
  return (cue.object ??= create(R, IFACE.VTTCue, CueImpl, [cue]));
};

const newTrack = (kind: string, label: string, language: string, element: number): TrackState => {
  return {
    kind,
    label,
    language,
    mode: 'disabled',
    cues: [],
    readiness: TrackReadyState.NOT_LOADED,
    media: null,
    element,
    parent: 0,
    object: null,
    cueList: null,
    activeList: null,
    processing: false,
    topPending: false,
    url: null,
    loads: 0,
  };
};

const elementTrack = (id: number): TrackState => {
  const extra = NodeImpl.extra(Platform.unwrap(wrap(id)!) as NodeImpl);
  return (extra.textTrack ??= newTrack('', '', '', id)) as TrackState;
};

const kindOf = (track: TrackState): string =>
  track.element === 0 ? track.kind : enumerated(track.element, 'kind', TRACK_KINDS, 'subtitles', 'metadata')!;

const mediaOfTrack = (track: TrackState): MediaState | null => {
  if (track.element === 0) {
    return track.media;
  }
  return track.parent !== 0 && parentOf(track.element) === track.parent ? mediaStateOf(track.parent) : null;
};

export const textTracksOf = (media: MediaState): TrackState[] => {
  const tracks: TrackState[] = [];
  for (let child = firstElementChildOf(media.id); child !== 0; child = nextElementSiblingOf(child)) {
    if (isTrackElement(child)) {
      const track = elementTrack(child);
      if (track.parent === media.id) {
        tracks.push(track);
      }
    }
  }
  const data = tracksData(media);
  return [...tracks, ...data.api, ...data.resource];
};

const compareCues = (a: CueState, b: CueState): number =>
  a.startTime - b.startTime || b.endTime - a.endTime || a.order - b.order;

const sortCues = (track: TrackState): void => {
  track.cues.sort(compareCues);
};

const cueList = (R: Realm, cues: () => CueState[]): object => {
  return create(R, IFACE.TextTrackCueList, CueListImpl, [cues]);
};

const listOf = (R: Realm, media: MediaState): object => {
  const data = tracksData(media);
  return (data.list ??= create(R, IFACE.TextTrackList, TrackListImpl, [media]));
};

export const textTrackList = (R: Realm, media: MediaState): object => listOf(R, media);

const cuesChanged = (R: Realm, track: TrackState): void => {
  const media = mediaOfTrack(track);
  if (media !== null && !media.showPoster && track.mode !== 'disabled') {
    timeMarchesOn(R, media, false);
  }
};

const addCue = (R: Realm, track: TrackState, cue: CueState, sort = true): void => {
  if (cue.track !== null) {
    removeCue(cue.track, cue);
  }
  cue.track = track;
  cue.order = ++cueOrder;
  track.cues.push(cue);
  if (sort) {
    sortCues(track);
  }
  const media = mediaOfTrack(track);
  if (media !== null) {
    tracksData(media).introduced.add(cue);
  }
};

const removeCue = (track: TrackState, cue: CueState): void => {
  const index = track.cues.indexOf(cue);
  if (index !== -1) {
    track.cues.splice(index, 1);
  }
  cue.track = null;
  cue.active = false;
};

const emptyCues = (track: TrackState): void => {
  for (const cue of track.cues.splice(0)) {
    cue.track = null;
    cue.active = false;
  }
};

const setMode = (R: Realm, track: TrackState, mode: string): void => {
  if (track.mode === mode) {
    return;
  }
  track.mode = mode;
  if (mode === 'disabled') {
    for (const cue of track.cues) {
      cue.active = false;
    }
  }
  const media = mediaOfTrack(track);
  if (media !== null) {
    const data = tracksData(media);
    if (!data.changeQueued) {
      data.changeQueued = true;
      const list = listOf(R, media);
      queueMediaTask(R, media, () => {
        data.changeQueued = false;
        fire(R, list, 'change');
      });
    }
    if (!media.showPoster) {
      timeMarchesOn(R, media, false);
    }
  }
  if (track.element !== 0) {
    startProcessing(R, track);
  }
};

const trackURL = (element: number): string => {
  const src = getAttributeValue(element, 'src');
  if (src === null || src === '') {
    return '';
  }
  return parseURL(ownerDocumentOf(element), src)?.href ?? '';
};

const startProcessing = (R: Realm, track: TrackState): void => {
  if (track.mode === 'disabled' || mediaOfTrack(track) === null) {
    return;
  }
  if (track.processing) {
    if (trackURL(track.element) === track.url) {
      return;
    }
    if (track.readiness === TrackReadyState.LOADING) {
      abortLoad(R, track);
    } else {
      scheduleTop(R, track);
    }
    return;
  }
  track.processing = true;
  scheduleTop(R, track);
};

const scheduleTop = (R: Realm, track: TrackState): void => {
  if (!track.topPending) {
    track.topPending = true;
    awaitStableState(() => {
      track.topPending = false;
      top(R, track);
    });
  }
};

const abortLoad = (R: Realm, track: TrackState): void => {
  track.loads++;
  queueTask(R, () => settle(R, track, TrackReadyState.FAILED), 0);
};

const settle = (R: Realm, track: TrackState, readiness: number): void => {
  track.readiness = readiness;
  fire(R, wrap(track.element)!, readiness === TrackReadyState.LOADED ? 'load' : 'error');
  const media = mediaOfTrack(track);
  if (media !== null) {
    advanceReadyState(R, media);
  }
  if (track.mode !== 'disabled' && trackURL(track.element) !== track.url) {
    scheduleTop(R, track);
  }
};

const fetchText = async (R: Realm, element: number, url: string): Promise<string | null> => {
  const parent = parentOf(element);
  const cors = potentialCORS(parent === 0 ? null : getAttributeValue(parent, 'crossorigin'), true);
  const request = resourceRequest(ownerDocumentOf(element), url, '', undefined, undefined, cors);
  const loaded = await loadSubresource(R, url, element, request);
  return loaded === null ? null : new TextDecoder().decode(loaded.body);
};

const top = (R: Realm, track: TrackState): void => {
  track.readiness = TrackReadyState.LOADING;
  const url = trackURL(track.element);
  track.url = url;
  const generation = ++track.loads;
  if (url === '') {
    queueTask(R, () => generation === track.loads && settle(R, track, TrackReadyState.FAILED), 0);
    return;
  }
  fetchText(R, track.element, url).then((text) => {
    queueTask(
      R,
      () => {
        if (generation !== track.loads) {
          return;
        }
        const cues = text === null ? null : parseWebVTT(text);
        if (cues === null) {
          settle(R, track, TrackReadyState.FAILED);
          return;
        }
        for (const parsed of cues) {
          const { id, startTime, endTime, text: body, ...settings } = parsed;
          addCue(
            R,
            track,
            {
              track: null,
              id,
              startTime,
              endTime,
              pauseOnExit: false,
              text: body,
              settings,
              order: 0,
              active: false,
              object: null,
            },
            false,
          );
        }
        sortCues(track);
        cuesChanged(R, track);
        settle(R, track, TrackReadyState.LOADED);
      },
      0,
    );
  });
};

export const honorTextTrackPreferences = (R: Realm, media: MediaState): void => {
  const tracks = textTracksOf(media);
  const candidates = tracks.filter((track) => ['subtitles', 'captions'].includes(kindOf(track)));
  if (!candidates.some((track) => track.mode === 'showing')) {
    const chosen = candidates.find(
      (track) =>
        track.element !== 0 && getAttributeValue(track.element, 'default') !== null && track.mode === 'disabled',
    );
    if (chosen !== undefined) {
      setMode(R, chosen, 'showing');
    }
  }
  for (const track of tracks) {
    if (
      ['chapters', 'metadata'].includes(kindOf(track)) &&
      track.element !== 0 &&
      getAttributeValue(track.element, 'default') !== null &&
      track.mode === 'disabled'
    ) {
      setMode(R, track, 'hidden');
    }
  }
  tracksData(media).selected = true;
};

export const trackChildInserted = (node: number, parent: number): void => {
  if (!isTrackElement(node)) {
    return;
  }
  const track = elementTrack(node);
  if (track.parent === parent) {
    return;
  }
  track.parent = parent;
  const R = realmOfNode(parent);
  const media = mediaStateOf(parent);
  const list = listOf(R, media);
  const object = trackObject(R, track);
  queueMediaTask(R, media, () => fire(R, list, 'addtrack', { track: object }, IFACE.TrackEvent));
  queueMediaTask(R, media, () => {
    if (!media.parserBlocked && !tracksData(media).selected) {
      honorTextTrackPreferences(R, media);
    }
  });
  startProcessing(R, track);
};

export const trackChildRemoved = (node: number, parent: number): void => {
  if (!isTrackElement(node)) {
    return;
  }
  const track = elementTrack(node);
  if (track.parent !== parent) {
    return;
  }
  track.parent = 0;
  for (const cue of track.cues) {
    cue.active = false;
  }
  const R = realmOfNode(parent);
  const media = mediaStateOf(parent);
  const list = listOf(R, media);
  const object = trackObject(R, track);
  queueMediaTask(R, media, () => fire(R, list, 'removetrack', { track: object }, IFACE.TrackEvent));
};

export const trackChildrenConnected = (media: number): void => {
  for (let child = firstElementChildOf(media); child !== 0; child = nextElementSiblingOf(child)) {
    trackChildInserted(child, media);
  }
};

export const trackAttributeChanged = (
  R: Realm,
  id: number,
  localName: string,
  old: string | null,
  value: string | null,
): void => {
  if (localName !== 'src' || old === value) {
    return;
  }
  const track = elementTrack(id);
  emptyCues(track);
  if (!track.processing || track.mode === 'disabled') {
    return;
  }
  if (track.readiness === TrackReadyState.LOADING) {
    if (trackURL(id) !== track.url) {
      abortLoad(R, track);
    }
  } else if (trackURL(id) !== track.url) {
    scheduleTop(R, track);
  }
};

export const populatePendingTextTracks = (media: MediaState): void => {
  tracksData(media).pending = textTracksOf(media).filter(
    (track) =>
      track.mode !== 'disabled' &&
      (track.readiness === TrackReadyState.LOADING || track.readiness === TrackReadyState.NOT_LOADED),
  );
};

export const textTracksReady = (media: MediaState): boolean => {
  if (media.parserBlocked) {
    return false;
  }
  const tracks = textTracksOf(media);
  return tracksData(media).pending.every(
    (track) =>
      !tracks.includes(track) ||
      track.readiness === TrackReadyState.LOADED ||
      track.readiness === TrackReadyState.FAILED,
  );
};

const RESOURCE_KINDS = ['', 'subtitles', 'captions', 'descriptions', 'metadata'];

export const addResourceTextTracks = (R: Realm, media: MediaState, kinds: number[]): void => {
  const list = listOf(R, media);
  for (const kind of kinds) {
    const track = newTrack(RESOURCE_KINDS[kind], '', '', 0);
    track.readiness = TrackReadyState.LOADED;
    track.media = media;
    tracksData(media).resource.push(track);
    const object = trackObject(R, track);
    queueMediaTask(R, media, () => fire(R, list, 'addtrack', { track: object }, IFACE.TrackEvent));
  }
};

export const forgetResourceTextTracks = (media: MediaState): void => {
  tracksData(media).resource = [];
};

export const deactivateCues = (media: MediaState): void => {
  for (const track of textTracksOf(media)) {
    for (const cue of track.cues) {
      cue.active = false;
    }
  }
  tracksData(media).lastTime = null;
};

export const nextCueTime = (media: MediaState, position: number, rate: number): number | null => {
  let next: number | null = null;
  for (const track of textTracksOf(media)) {
    if (track.mode === 'disabled') {
      continue;
    }
    for (const cue of track.cues) {
      for (const time of [cue.startTime, cue.endTime]) {
        if (
          rate >= 0
            ? time > position && (next === null || time < next)
            : time < position && (next === null || time > next)
        ) {
          next = time;
        }
      }
    }
  }
  return next;
};

export const timeMarchesOn = (R: Realm, media: MediaState, monotonic: boolean): void => {
  const data = tracksData(media);
  const tracks = textTracksOf(media).filter((track) => track.mode !== 'disabled');
  const position = currentPosition(media);
  const current: CueState[] = [];
  const other: CueState[] = [];
  for (const track of tracks) {
    for (const cue of track.cues) {
      (cue.startTime <= position && cue.endTime > position ? current : other).push(cue);
    }
  }
  const last = data.lastTime;
  data.lastTime = position;
  const missed =
    monotonic && last !== null
      ? other.filter(
          (cue) =>
            cue.startTime >= last && Math.max(cue.startTime, cue.endTime) <= position && !data.introduced.has(cue),
        )
      : [];
  data.introduced.clear();
  if (monotonic && performance.now() - media.lastTimeupdate >= 15) {
    fireTimeupdate(R, media);
  }
  if (current.every((cue) => cue.active) && other.every((cue) => !cue.active) && missed.length === 0) {
    return;
  }
  if (monotonic && other.some((cue) => cue.pauseOnExit && (cue.active || missed.includes(cue)))) {
    internalPause(R, media);
  }
  const events: CueEvent[] = [];
  for (const cue of missed) {
    events.push({ time: cue.startTime, cue, type: 'enter' });
  }
  for (const cue of other) {
    if (cue.active || missed.includes(cue)) {
      events.push({ time: Math.max(cue.endTime, cue.startTime), cue, type: 'exit' });
    }
  }
  for (const cue of current) {
    if (!cue.active) {
      events.push({ time: cue.startTime, cue, type: 'enter' });
    }
  }
  const trackIndex = (cue: CueState): number => tracks.indexOf(cue.track!);
  events.sort(
    (a, b) =>
      a.time - b.time ||
      trackIndex(a.cue) - trackIndex(b.cue) ||
      compareCues(a.cue, b.cue) ||
      (a.type === b.type ? 0 : a.type === 'enter' ? -1 : 1),
  );
  const affected = new Set<TrackState>();
  for (const event of events) {
    const object = cueObject(R, event.cue);
    queueMediaTask(R, media, () => fire(R, object, event.type));
    affected.add(event.cue.track!);
  }
  for (const track of tracks.filter((track) => affected.has(track))) {
    const object = trackObject(R, track);
    queueMediaTask(R, media, () => {
      fire(R, object, 'cuechange');
      if (track.element !== 0) {
        fire(R, wrap(track.element)!, 'cuechange');
      }
    });
  }
  for (const cue of current) {
    cue.active = true;
  }
  for (const cue of other) {
    cue.active = false;
  }
};

const trackId = (track: TrackState): string =>
  track.element === 0 ? '' : (getAttributeValue(track.element, 'id') ?? '');

const checkEndTime = (R: Realm, value: number): void => {
  if (Number.isNaN(value) || value === -Infinity) {
    throw new R.intrinsics.TypeError('The end time must be a number or positive Infinity.');
  }
};

const listTracks = (self: Platform): TrackState[] => textTracksOf(EventTargetStateImpl.state(self as TrackListImpl));

const cueSetter = (R: Realm, self: Platform, update: (cue: CueState) => void): void => {
  const cue = cueState(self);
  update(cue);
  if (cue.track !== null) {
    sortCues(cue.track);
    cuesChanged(R, cue.track);
  }
};

const settingsOf = (self: Platform): CueSettings => cueState(self).settings;

const ALIGN = new Set(['start', 'center', 'end', 'left', 'right']);

export const textTrackImplementations = {
  TextTrackList: {
    get_length: (_: Realm, self: Platform) => listTracks(self).length,
    indexedGetter: (R: Realm, self: Platform, index: number) => {
      const track = listTracks(self)[index];
      return track === undefined ? undefined : trackObject(R, track);
    },
    getTrackById(R: Realm, self: Platform, id: string): object | null {
      const track = listTracks(self).find((track) => trackId(track) === id);
      return track === undefined ? null : trackObject(R, track);
    },
  },
  TextTrack: {
    get_kind: (_: Realm, self: Platform) => kindOf(trackState(self)),
    get_label(_: Realm, self: Platform): string {
      const track = trackState(self);
      return track.element === 0 ? track.label : (getAttributeValue(track.element, 'label') ?? '');
    },
    get_language(_: Realm, self: Platform): string {
      const track = trackState(self);
      return track.element === 0 ? track.language : (getAttributeValue(track.element, 'srclang') ?? '');
    },
    get_id: (_: Realm, self: Platform) => trackId(trackState(self)),
    get_inBandMetadataTrackDispatchType: () => '',
    get_mode: (_: Realm, self: Platform) => trackState(self).mode,
    set_mode: (R: Realm, self: Platform, value: string) => setMode(R, trackState(self), value),
    get_cues(R: Realm, self: Platform): object | null {
      const track = trackState(self);
      if (track.mode === 'disabled') {
        return null;
      }
      return (track.cueList ??= cueList(R, () => track.cues));
    },
    get_activeCues(R: Realm, self: Platform): object | null {
      const track = trackState(self);
      if (track.mode === 'disabled') {
        return null;
      }
      return (track.activeList ??= cueList(R, () => track.cues.filter((cue) => cue.active)));
    },
    addCue(R: Realm, self: Platform, cue: object): void {
      const track = trackState(self);
      addCue(R, track, cueState(Platform.unwrap(cue)!));
      cuesChanged(R, track);
    },
    removeCue(R: Realm, self: Platform, object: object): void {
      const track = trackState(self);
      const cue = cueState(Platform.unwrap(object)!);
      if (!track.cues.includes(cue)) {
        throw domException(R, 'NotFoundError', 'The cue is not in this track.');
      }
      removeCue(track, cue);
      cuesChanged(R, track);
    },
  },
  TextTrackCueList: {
    get_length: (_: Realm, self: Platform) => StateImpl.state(self as CueListImpl)().length,
    indexedGetter(R: Realm, self: Platform, index: number): object | undefined {
      const cue = StateImpl.state(self as CueListImpl)()[index];
      return cue === undefined ? undefined : cueObject(R, cue);
    },
    getCueById(R: Realm, self: Platform, id: string): object | null {
      const cue = id === '' ? undefined : StateImpl.state(self as CueListImpl)().find((cue) => cue.id === id);
      return cue === undefined ? null : cueObject(R, cue);
    },
  },
  TextTrackCue: {
    get_track(R: Realm, self: Platform): object | null {
      const track = cueState(self).track;
      return track === null ? null : trackObject(R, track);
    },
    get_id: (_: Realm, self: Platform) => cueState(self).id,
    set_id(_: Realm, self: Platform, value: string): void {
      cueState(self).id = value;
    },
    get_startTime: (_: Realm, self: Platform) => cueState(self).startTime,
    set_startTime: (R: Realm, self: Platform, value: number) =>
      cueSetter(R, self, (cue) => {
        cue.startTime = value;
      }),
    get_endTime: (_: Realm, self: Platform) => cueState(self).endTime,
    set_endTime: (R: Realm, self: Platform, value: number) =>
      cueSetter(R, self, (cue) => {
        checkEndTime(R, value);
        cue.endTime = value;
      }),
    get_pauseOnExit: (_: Realm, self: Platform) => cueState(self).pauseOnExit,
    set_pauseOnExit(_: Realm, self: Platform, value: boolean): void {
      cueState(self).pauseOnExit = value;
    },
  },
  VTTCue: {
    construct(R: Realm, newTarget: AnyConstructor, startTime: number, endTime: number, text: string): object {
      checkEndTime(R, endTime);
      const state: CueState = {
        track: null,
        id: '',
        startTime,
        endTime,
        pauseOnExit: false,
        text,
        settings: defaultSettings(),
        order: 0,
        active: false,
        object: null,
      };
      state.object = create(R, IFACE.VTTCue, CueImpl, [state], newTarget);
      return state.object;
    },
    get_region: () => null,
    set_region(): void {},
    get_vertical: (_: Realm, self: Platform) => settingsOf(self).vertical,
    set_vertical(_: Realm, self: Platform, value: string): void {
      settingsOf(self).vertical = value;
    },
    get_snapToLines: (_: Realm, self: Platform) => settingsOf(self).snapToLines,
    set_snapToLines(_: Realm, self: Platform, value: boolean): void {
      settingsOf(self).snapToLines = value;
    },
    get_line: (_: Realm, self: Platform) => settingsOf(self).line,
    set_line(_: Realm, self: Platform, value: number | string): void {
      settingsOf(self).line = typeof value === 'number' ? value : 'auto';
    },
    get_lineAlign: (_: Realm, self: Platform) => settingsOf(self).lineAlign,
    set_lineAlign(_: Realm, self: Platform, value: string): void {
      settingsOf(self).lineAlign = value;
    },
    get_position: (_: Realm, self: Platform) => settingsOf(self).position,
    set_position(R: Realm, self: Platform, value: number | string): void {
      if (typeof value === 'number' && (value < 0 || value > 100)) {
        throw domException(R, 'IndexSizeError', 'The position must be between 0 and 100.');
      }
      settingsOf(self).position = typeof value === 'number' ? value : 'auto';
    },
    get_positionAlign: (_: Realm, self: Platform) => settingsOf(self).positionAlign,
    set_positionAlign(_: Realm, self: Platform, value: string): void {
      settingsOf(self).positionAlign = value;
    },
    get_size: (_: Realm, self: Platform) => settingsOf(self).size,
    set_size(R: Realm, self: Platform, value: number): void {
      if (value < 0 || value > 100) {
        throw domException(R, 'IndexSizeError', 'The size must be between 0 and 100.');
      }
      settingsOf(self).size = value;
    },
    get_align: (_: Realm, self: Platform) => settingsOf(self).align,
    set_align(_: Realm, self: Platform, value: string): void {
      if (ALIGN.has(value)) {
        settingsOf(self).align = value;
      }
    },
    get_text: (_: Realm, self: Platform) => cueState(self).text,
    set_text(_: Realm, self: Platform, value: string): void {
      cueState(self).text = value;
    },
    getCueAsHTML: (R: Realm, self: Platform) => wrap(cueFragment(R.document, cueState(self).text))!,
  },
  HTMLTrackElement: {
    get_kind: (_: Realm, self: Platform) => enumerated(idOfSelf(self), 'kind', TRACK_KINDS, 'subtitles', 'metadata'),
    set_kind: (R: Realm, self: Platform, value: string) => setAttributeValue(R, idOfSelf(self), 'kind', value),
    get_readyState: (_: Realm, self: Platform) => elementTrack(idOfSelf(self)).readiness,
    get_track: (R: Realm, self: Platform) => trackObject(R, elementTrack(idOfSelf(self))),
  },
  HTMLMediaElement: {
    addTextTrack(R: Realm, self: Platform, kind: string, label: string, language: string): object {
      const media = mediaState(self);
      const track = newTrack(kind, label, language, 0);
      track.readiness = TrackReadyState.LOADED;
      track.mode = 'hidden';
      track.media = media;
      tracksData(media).api.push(track);
      const object = trackObject(R, track);
      const list = listOf(R, media);
      queueMediaTask(R, media, () => fire(R, list, 'addtrack', { track: object }, IFACE.TrackEvent));
      return object;
    },
  },
};
