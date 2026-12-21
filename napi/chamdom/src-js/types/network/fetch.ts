import type { Blob as HostBlob } from 'node:buffer';

export type ResourceBody = Uint8Array | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>;

export type Tainting = 'basic' | 'cors' | 'opaque';

export interface FetchedResource {
  body: Uint8Array;
  contentType?: string;
  urls?: string[];
  headers?: Iterable<[string, string]>;
  status?: number;
  statusText?: string;
  tainting?: Tainting;
}

export interface StreamedResource extends Omit<FetchedResource, 'body'> {
  body: ResourceBody;
}

export type RequestBody = Uint8Array | HostBlob;

export interface ResourceRequest {
  headers: Record<string, string>;
  credentials: 'include' | 'omit';
  redirect: 'manual';
  method?: string;
  body?: RequestBody;
}

export type ResourceFetcher = (
  url: string,
  element: object | null,
  signal: AbortSignal,
  request: ResourceRequest,
) => Promise<Uint8Array | StreamedResource | null>;

export interface FetchRequest {
  headers: Record<string, string>;
  mode?: 'navigate' | 'same-origin' | 'no-cors' | 'cors';
  credentials?: 'omit' | 'same-origin' | 'include';
  origin?: string;
  method?: string;
  body?: RequestBody;
}

export type StreamFetcher = (
  url: string,
  element: object | null,
  signal: AbortSignal,
  request?: FetchRequest,
) => Promise<StreamedResource | null>;

export type BufferedFetcher = (
  url: string,
  element: object | null,
  signal: AbortSignal,
  request?: FetchRequest,
) => Promise<Uint8Array | FetchedResource | null>;

export interface CookiePartitionKey {
  topLevelSite: string;
  crossSiteAncestor: boolean;
}

export interface CookieContext {
  sameSite: 'strict' | 'lax' | 'lax-unsafe' | 'none';
  partitionKey?: CookiePartitionKey;
}

export interface CookieStore {
  get(url: string, http?: boolean, context?: CookieContext): string;
  set(url: string, value: string, http?: boolean, context?: CookieContext): void;
}

export interface NetworkResponse {
  status: number;
  statusText: string;
  headers: Iterable<[string, string]>;
  body: ReadableStream<Uint8Array> | null;
}

export type NetworkFetcher = (url: string, init: RequestInit) => Promise<NetworkResponse>;

export type FetchStep = [url: string, request: ResourceRequest];

export interface Cookie {
  name: string;
  value: string;
  domain: string;
  hostOnly: boolean;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: 'none' | 'lax' | 'strict' | undefined;
  priority: number;
  partition: string | undefined;
  group: string;
  expires: number;
  creation: number;
  access: number;
}

export interface FetchResponseInit {
  status?: number;
  statusText?: string;
  headers?: HeadersInit;
}

export interface ExtractedBody {
  bytes: Promise<Uint8Array>;
  type: string | null;
}

export interface RequestLike {
  url?: unknown;
  method?: string;
  headers?: HeadersInit;
  mode?: RequestMode;
  credentials?: RequestCredentials;
  signal?: unknown;
  body?: unknown;
  arrayBuffer?: () => Promise<ArrayBuffer>;
}

export interface RawResponse {
  status: number;
  statusText: string;
  url: string;
  headers: [string, string][];
  chunks: Uint8Array[];
  length: number;
  stream?: ResourceBody;
}
