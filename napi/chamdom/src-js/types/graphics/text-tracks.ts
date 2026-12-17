import type { MediaState } from './media';
import type { CueSettings } from './webvtt';

export interface TrackState {
  kind: string;
  label: string;
  language: string;
  mode: string;
  cues: CueState[];
  readiness: number;
  media: MediaState | null;
  element: number;
  parent: number;
  object: object | null;
  cueList: object | null;
  activeList: object | null;
  processing: boolean;
  topPending: boolean;
  url: string | null;
  loads: number;
}

export interface CueState {
  track: TrackState | null;
  id: string;
  startTime: number;
  endTime: number;
  pauseOnExit: boolean;
  text: string;
  settings: CueSettings;
  order: number;
  active: boolean;
  object: object | null;
}

export interface MediaTracks {
  api: TrackState[];
  resource: TrackState[];
  list: object | null;
  pending: TrackState[];
  selected: boolean;
  changeQueued: boolean;
  lastTime: number | null;
  introduced: Set<CueState>;
}

export interface CueEvent {
  time: number;
  cue: CueState;
  type: 'enter' | 'exit';
}
