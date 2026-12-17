import type { Blob as HostBlob } from 'node:buffer';

import type { Realm } from '../realm';
import type { RawResponse, RequestBody } from './fetch';

export interface XHRRequest {
  method: string;
  url: URL;
  blob: HostBlob | undefined;
  headers: [string, string][];
  body: RequestBody | null;
  withCredentials: boolean;
}

export interface XHRState {
  realm: Realm;
  readyState: number;
  method: string;
  url: URL | null;
  blob: HostBlob | undefined;
  async: boolean;
  headers: [string, string][];
  timeout: number;
  withCredentials: boolean;
  upload: object | undefined;
  send: boolean;
  uploadComplete: boolean;
  uploadListener: boolean;
  responseType: string;
  overrideMime: string | null;
  response: RawResponse | null;
  cached: { value: unknown } | undefined;
  text: { response: RawResponse; length: number; value: string } | undefined;
  generation: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  controller?: AbortController;
}
