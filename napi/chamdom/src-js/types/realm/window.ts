import type { MessagePortImpl } from '../../impl/window';
import type { WindowImpl } from '../../objects';
import type { SerializedWithTransfer, WindowState } from '../common';
import type { CookieStore, NetworkFetcher, ResourceFetcher, SocketOpener } from '../network';
import type { ResourceLoader } from './loader';
import type { CSSError, FileUrlAccess, FontOptions, Realm } from './realm';

export interface WindowOptions {
  url?: string;
  html?: string | ArrayBufferView | ArrayBuffer;
  isolated?: boolean;
  userAgent?: string;
  width?: number;
  height?: number;
  referrer?: string;
  console?: Console;
  onNotImplemented?: (message: string) => void;
  runScripts?: boolean;
  loadResource?: ResourceLoader;
  loadBinary?: (url: string) => Uint8Array | null;
  fetchResource?: ResourceFetcher;
  fetchNetwork?: NetworkFetcher;
  openSocket?: SocketOpener;
  loadSubresources?: boolean;
  allowFileUrls?: FileUrlAccess;
  storageQuota?: number;
  visual?: boolean;
  layout?: boolean;
  contentType?: string;
  cookies?: CookieStore;
  onError?: (error: unknown) => void;
  onCSSError?: (error: CSSError) => void;
  locations?: boolean;
  urlOnlyNavigation?: boolean;
  beforeLoad?: (window: Window & typeof globalThis) => void;
  fonts?: FontOptions;
  signal?: AbortSignal;
}

export interface FrameNavigation {
  initiator?: number;
  refresh?: string;
  encoding?: string;
}

export interface Embedding {
  token: number;
  shows?: 'loading' | 'navigable' | 'image' | 'fallback' | 'nothing';
}

export interface EmbeddedResource {
  body: Uint8Array;
  contentType?: string;
  url: string;
  status?: number;
}

export interface Timer {
  handle: ReturnType<typeof setTimeout>;
  repeat: boolean;
}

export interface WindowRuntime {
  timers: Map<number, Timer>;
  nextTimer: number;
  location?: object;
  history?: object;
  navigator?: object;
  userActivation?: object;
  screen?: object;
  localStorage?: object;
  sessionStorage?: object;
  bars?: object;
  preferences?: object;
  innerWidth: number;
  innerHeight: number;
  scrollX: number;
  scrollY: number;
  entries: { url: string; state: unknown }[];
  index: number;
  userAgent: string;
}

export interface PreferenceState {
  window: WindowImpl;
  name: string;
  override: string | null;
  self?: object;
}

export interface StorageArea {
  map: Map<string, string>;
  keys?: string[];
  used: number;
  quota: number;
}

export interface StorageState {
  area: StorageArea;
  window: WindowState;
  kind: 'local' | 'session';
}

export interface MediaQueryListState {
  window: WindowImpl;
  media: string;
  matches: boolean;
}

export interface ChannelState {
  realm: Realm;
  name: string;
  key: string;
  closed: boolean;
}

export interface PortState {
  realm: Realm;
  entangled: PortState | undefined;
  messages: SerializedWithTransfer[];
  enabled: boolean;
  object: MessagePortImpl | undefined;
}
