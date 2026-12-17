export interface Pending {
  resolve: (value: undefined) => void;
  reject: (error: unknown) => void;
}

export interface Settle {
  done: boolean;
  run: () => void;
}

export interface MediaState {
  id: number;
  muted: boolean | null;
  volume: number;
  playbackRate: number;
  defaultPlaybackRate: number;
  preservesPitch: boolean;
  paused: boolean;
  seeking: boolean;
  readyState: number;
  networkState: number;
  error: object | null;
  currentSrc: string;
  srcObject: object | null;
  duration: number;
  videoWidth: number;
  videoHeight: number;
  loaded: boolean;
  position: number;
  since: number | null;
  playedFrom: number | null;
  played: [number, number][];
  defaultStart: number;
  fragmentStart: number;
  plays: Pending[];
  settles: Settle[];
  tasks: number;
  seeks: number;
  clock: number;
  canAutoplay: boolean;
  showPoster: boolean;
  loadedData: boolean;
  lastTimeupdate: number;
  lists: Record<number, object>;
  poster: [number, number] | null;
  parserCreated: boolean;
  parserBlocked: boolean;
  posterLoads: number;
  audioTracks: object[];
  videoTracks: object[];
  pointer: number;
  waiting: (() => void) | null;
  resume: (() => void) | null;
  release: (() => void) | null;
  started: boolean;
  stalled: boolean;
  received: number;
  total: number;
  cancel: (() => void) | null;
}

export interface AvTrackState {
  media: number;
  id: string;
  kind: string;
  enabled: boolean;
}

export interface AvListState {
  media: number;
  video: boolean;
}
