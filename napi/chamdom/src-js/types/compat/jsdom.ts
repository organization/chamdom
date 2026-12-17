import type { Socket } from 'node:net';

import type { CookieJar, VirtualConsole } from '../../compat/jsdom';
import type { FileUrlAccess } from '../realm';

export type ResponseHeaders = Record<string, string | string[]>;

export interface Controller {
  abort(reason?: unknown): void;
  pause(): void;
  resume(): void;
  readonly paused: boolean;
  readonly aborted: boolean;
  readonly reason: unknown;
}

export interface Handler {
  onRequestStart?(controller: Controller, context: unknown): void;
  onRequestUpgrade?(controller: Controller, status: number, headers: ResponseHeaders, socket: Socket): void;
  onResponseStart?(controller: Controller, status: number, headers: ResponseHeaders, statusText: string): void;
  onResponseData?(controller: Controller, chunk: Uint8Array): void;
  onResponseEnd?(controller: Controller, trailers: object): void;
  onResponseError?(controller: Controller | null, error: unknown): void;
}

export interface DispatchOptions {
  origin?: string;
  path?: string;
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  opaque?: { element?: object | null; url?: string };
  [option: string]: unknown;
}

export type Dispatch = (options: DispatchOptions, handler: Handler) => boolean;
export type Interceptor = (dispatch: Dispatch) => Dispatch;

export interface Dispatcher {
  dispatch(options: DispatchOptions, handler: Handler): boolean;
}

export interface Fetched {
  status: number;
  statusText: string;
  url: string;
  headers: ResponseHeaders;
  body: ReadableStream<Uint8Array>;
}

export interface LegacyDispatcher {
  dispatch(options: DispatchOptions, handler: object): boolean;
}

export interface JSDOMError extends Error {
  type: string;
  cause?: unknown;
  url?: string;
}

export interface ResourceOptions {
  userAgent?: string;
  dispatcher?: Dispatcher;
  interceptors?: Interceptor[];
}

export interface ConstructorOptions {
  url?: string;
  referrer?: string;
  contentType?: string;
  includeNodeLocations?: boolean;
  storageQuota?: number;
  runScripts?: 'dangerously' | 'outside-only';
  resources?: 'usable' | ResourceOptions;
  allowFileUrls?: FileUrlAccess;
  virtualConsole?: VirtualConsole;
  cookieJar?: CookieJar;
  pretendToBeVisual?: boolean;
  beforeParse?: (window: Window & typeof globalThis) => void;
}
