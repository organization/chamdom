import { Buffer, Blob as HostBlob } from 'node:buffer';
import { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { isAnyArrayBuffer } from 'node:util/types';

import { documentOrigin } from '../loader';
import { Platform } from '../platform';
import { baseURL, documentState } from './document';
import { abortState } from './events';
import { stripAsciiWhitespace } from './node';
import { IFACE } from '../generated/ids';
import { createBlob, hostBlobOf, resolveObjectURL } from './file';
import { formBoundary, multipartBlob } from './form-encoding';
import { formDataEntries } from './submission';
import { cancelBody, fetchWithModes, networkFetcher, readBody, responseHeaders, siteOf } from '../redirects';
import { topRealm } from './tree';
import { queueTask } from './window';
import { abortReason } from '../schemas';
import type {
  CookieContext,
  ExtractedBody,
  FetchRequest,
  FetchResponseInit as ResponseInit,
  RequestLike,
  ResourceBody,
  StreamedResource,
} from '../types/network';
import type { Realm } from '../types/realm';

const cookieOrigin = (document: number): string =>
  document === 0 || documentState(document).sandbox?.includes('allow-same-origin') === false
    ? 'null'
    : documentOrigin(document);

const siteForCookies = (R: Realm): string | null => {
  const site = siteOf(cookieOrigin(topRealm(R).document));
  for (let frame: Realm | undefined = R; frame !== undefined; frame = frame.frame?.parent) {
    if (siteOf(cookieOrigin(frame.document)) !== site) {
      return null;
    }
  }
  return site;
};

export const cookieContext = (
  R: Realm,
  url: string,
  method = 'GET',
  navigation = false,
  initiator = cookieOrigin(R.document),
): CookieContext => {
  const site = siteOf(url);
  const parent = navigation ? R.frame?.parent : R;
  const forCookies = parent === undefined ? site : siteForCookies(parent);
  const top = parent === undefined ? site : siteOf(cookieOrigin(topRealm(parent).document));
  const sameSite =
    site === null || forCookies !== site
      ? 'none'
      : siteOf(initiator) === site
        ? 'strict'
        : parent !== undefined
          ? 'none'
          : method === 'GET' || method === 'HEAD'
            ? 'lax'
            : 'lax-unsafe';
  return top === null
    ? { sameSite }
    : { sameSite, partitionKey: { topLevelSite: top, crossSiteAncestor: forCookies !== site } };
};

export const fetchNetwork = (
  R: Realm,
  url: string,
  request: FetchRequest,
  signal: AbortSignal,
): Promise<StreamedResource | null> =>
  fetchWithModes(
    networkFetcher(R.fetchNetwork, R.cookies, (target, method) =>
      cookieContext(R, target, method, request.mode === 'navigate', request.origin),
    ),
    () => (R.document === 0 ? 'null' : documentOrigin(R.document)),
  )(url, null, signal, request);

export const fetchFromMarkup = (
  R: Realm,
  url: string,
  element: object | null,
  request: FetchRequest,
  signal: AbortSignal,
): Promise<StreamedResource | null> =>
  !R.loadSubresources
    ? Promise.resolve(null)
    : R.fetchNetwork !== undefined
      ? fetchNetwork(R, url, request, signal)
      : (R.fetchStream?.(url, element, signal, request) ?? Promise.resolve(null));

const TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  css: 'text/css',
  js: 'text/javascript',
  json: 'application/json',
  txt: 'text/plain',
  html: 'text/html',
  xml: 'application/xml',
  ttf: 'font/ttf',
  otf: 'font/otf',
  woff: 'font/woff',
  woff2: 'font/woff2',
};

export const decodeDataUrl = (url: string): { bytes: Uint8Array; type: string } | null => {
  const comma = url.indexOf(',');
  if (comma === -1) {
    return null;
  }
  const header = stripAsciiWhitespace(url.slice(5, comma));
  const body = url.slice(comma + 1);
  const base64 = /; *base64$/i.test(header);
  let type = base64 ? header.replace(/; *base64$/i, '') : header;
  if (type.startsWith(';')) {
    type = `text/plain${type}`;
  }
  if (!/^[!#$%&'*+.^_`|~0-9a-z-]+\/[!#$%&'*+.^_`|~0-9a-z-]+[\t\n\f\r ]*(;|$)/i.test(type)) {
    type = 'text/plain;charset=US-ASCII';
  }
  const bytes = percentDecode(body);
  return { bytes: base64 ? Buffer.from(Buffer.from(bytes).toString('latin1'), 'base64') : bytes, type };
};

export const percentDecode = (value: string): Uint8Array => {
  const input = Buffer.from(value);
  const bytes: number[] = [];
  for (let index = 0; index < input.length; index++) {
    const hex = input[index] === 0x25 ? input.subarray(index + 1, index + 3).toString() : '';
    if (/^[\da-f]{2}$/i.test(hex)) {
      bytes.push(Number.parseInt(hex, 16));
      index += 2;
    } else {
      bytes.push(input[index]);
    }
  }
  return Uint8Array.from(bytes);
};

export const contentTypeOf = (url: URL): string | undefined => {
  return TYPES[url.pathname.split('.').pop()?.toLowerCase() ?? ''];
};

const extracted = (bytes: Uint8Array, type: string | null = null): ExtractedBody => ({
  bytes: Promise.resolve(bytes),
  type,
});

const extractBody = (body: unknown): ExtractedBody => {
  if (body === null || body === undefined) {
    return extracted(new Uint8Array());
  }
  if (typeof body === 'string') {
    return extracted(Buffer.from(body, 'utf8'), 'text/plain;charset=UTF-8');
  }
  if (isAnyArrayBuffer(body)) {
    return extracted(new Uint8Array(body.slice(0)));
  }
  if (ArrayBuffer.isView(body)) {
    return extracted(new Uint8Array(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)));
  }
  if (body instanceof URLSearchParams) {
    return extracted(Buffer.from(body.toString(), 'utf8'), 'application/x-www-form-urlencoded;charset=UTF-8');
  }
  if (body instanceof ReadableStream) {
    return { bytes: readBody(body as ReadableStream<Uint8Array>), type: null };
  }
  const target = typeof body === 'object' ? Platform.unwrap(body) : null;
  const entries = target === null ? null : formDataEntries(target);
  const boundary = formBoundary();
  const blob = entries === null ? hostBlobOf(body) : multipartBlob(entries, 'UTF-8', boundary);
  return {
    bytes: blob.arrayBuffer().then((buffer) => new Uint8Array(buffer)),
    type: entries !== null ? `multipart/form-data; boundary=${boundary}` : blob.type === '' ? null : blob.type,
  };
};

const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);
const NORMALIZED_METHODS = new Set(['DELETE', 'GET', 'HEAD', 'OPTIONS', 'POST', 'PUT']);

const streamOf = (body: ResourceBody): ReadableStream<Uint8Array> =>
  body instanceof ReadableStream
    ? body
    : (NodeReadableStream.from(body instanceof Uint8Array ? [body] : body) as ReadableStream<Uint8Array>);

const followSignal = (value: unknown, controller: AbortController): void => {
  const target = typeof value === 'object' && value !== null ? Platform.unwrap(value) : null;
  if (target !== null && Platform.iface(target) === IFACE.AbortSignal) {
    const state = abortState(target);
    if (state.aborted) {
      controller.abort(state.reason);
    } else {
      state.algorithms.add(() => controller.abort(state.reason));
    }
  } else if (value instanceof AbortSignal) {
    if (value.aborted) {
      controller.abort(value.reason);
    } else {
      value.addEventListener('abort', () => controller.abort(value.reason), { once: true });
    }
  }
};

export const fetchGlobals = (R: Realm): Record<string, unknown> => {
  let fromResource!: (resource: StreamedResource, credentials: string, method: string) => Response;

  class Response {
    #stream: ReadableStream<Uint8Array> | null = null;
    #type = 'default';
    #url = '';
    #redirected = false;
    #status: number;
    #statusText: string;
    #headers: Headers;
    #used = false;
    #owner: { response?: Response } = {};

    static {
      fromResource = (resource, credentials, method) => {
        const response = new Response();
        const opaque = resource.tainting === 'opaque';
        const status = opaque ? 0 : (resource.status ?? 200);
        response.#type = resource.tainting ?? 'basic';
        response.#url = opaque ? '' : (resource.urls?.at(-1) ?? '').replace(/#.*$/, '');
        response.#redirected = !opaque && (resource.urls?.length ?? 1) > 1;
        response.#status = status;
        response.#statusText = opaque ? '' : (resource.statusText ?? '');
        response.#headers = new Headers(responseHeaders(resource.headers ?? [], resource.tainting, credentials));
        if (opaque || method === 'HEAD' || NULL_BODY_STATUSES.has(status)) {
          cancelBody(resource.body);
        } else {
          response.#watch(streamOf(resource.body));
        }
        return response;
      };
    }

    constructor(body: unknown = null, init: ResponseInit = {}) {
      const status = init.status ?? 200;
      if (status < 200 || status > 599) {
        throw new R.intrinsics.RangeError(`The status ${status} is outside the range [200, 599].`);
      }
      this.#headers = new Headers(init.headers);
      this.#status = status;
      this.#statusText = init.statusText ?? '';
      if (body === null || body === undefined) {
        return;
      }
      const extractedBody = extractBody(body);
      if (extractedBody.type !== null && !this.#headers.has('content-type')) {
        this.#headers.set('content-type', extractedBody.type);
      }
      this.#watch(
        body instanceof ReadableStream
          ? (body as ReadableStream<Uint8Array>)
          : new ReadableStream<Uint8Array>(
              {
                pull: async (controller) => {
                  controller.enqueue(await extractedBody.bytes);
                  controller.close();
                },
              },
              { highWaterMark: 0 },
            ),
      );
    }

    #watch(source: ReadableStream<Uint8Array>): void {
      const owner: { response?: Response } = { response: this };
      const disturb = (): void => {
        if (owner.response !== undefined) {
          owner.response.#used = true;
        }
      };
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      this.#owner = owner;
      this.#stream = new ReadableStream<Uint8Array>(
        {
          pull: async (controller) => {
            disturb();
            reader ??= source.getReader();
            const { done, value } = await reader.read();
            if (done) {
              controller.close();
            } else {
              controller.enqueue(value);
            }
          },
          cancel: (reason) => {
            disturb();
            return (reader ?? source).cancel(reason);
          },
        },
        { highWaterMark: 0 },
      );
    }

    get ok(): boolean {
      return this.#status >= 200 && this.#status < 300;
    }

    get status(): number {
      return this.#status;
    }

    get statusText(): string {
      return this.#statusText;
    }

    get url(): string {
      return this.#url;
    }

    get headers(): Headers {
      return this.#headers;
    }

    get type(): string {
      return this.#type;
    }

    get redirected(): boolean {
      return this.#redirected;
    }

    get body(): ReadableStream<Uint8Array> | null {
      return this.#stream;
    }

    get bodyUsed(): boolean {
      return this.#used;
    }

    #consume(): Promise<Uint8Array> {
      if (this.#used) {
        return R.intrinsics.Promise.reject(new R.intrinsics.TypeError('The body has already been used.'));
      }
      return R.intrinsics.Promise.resolve(this.#stream === null ? new Uint8Array() : readBody(this.#stream));
    }

    arrayBuffer(): Promise<ArrayBuffer> {
      return this.#consume().then((bytes) => new R.intrinsics.Uint8Array(bytes).buffer);
    }

    bytes(): Promise<Uint8Array> {
      return this.#consume().then((bytes) => new R.intrinsics.Uint8Array(bytes));
    }

    text(): Promise<string> {
      return this.#consume().then((bytes) => new TextDecoder().decode(bytes));
    }

    json(): Promise<unknown> {
      return this.text().then((text) => R.intrinsics.JSON.parse(text) as unknown);
    }

    blob(): Promise<object> {
      return this.#consume().then((bytes) =>
        createBlob(R, new HostBlob([Buffer.from(bytes)], { type: this.#headers.get('content-type') ?? '' })),
      );
    }

    clone(): Response {
      if (this.#used) {
        throw new R.intrinsics.TypeError('The body has already been used.');
      }
      const copy = new Response();
      copy.#type = this.#type;
      copy.#url = this.#url;
      copy.#redirected = this.#redirected;
      copy.#status = this.#status;
      copy.#statusText = this.#statusText;
      copy.#headers = new Headers(this.#headers);
      if (this.#stream !== null) {
        this.#owner.response = undefined;
        const [original, branch] = this.#stream.tee();
        this.#watch(original);
        copy.#watch(branch);
      }
      return copy;
    }
  }

  const local = (url: string, body: Uint8Array | null, headers: [string, string][] = []): Response =>
    fromResource(
      body === null
        ? { body: new Uint8Array(), status: 404, statusText: 'Not Found', urls: [url] }
        : { body, status: 200, statusText: 'OK', headers, urls: [url] },
      'omit',
      'GET',
    );

  const fetch = (input: unknown, init: RequestInit = {}): Promise<Response> => {
    return new R.intrinsics.Promise<Response>((resolve, reject) => {
      const source = typeof input === 'object' && input !== null && 'url' in input ? (input as RequestLike) : undefined;
      const given = init.method ?? source?.method ?? 'GET';
      const method = NORMALIZED_METHODS.has(given.toUpperCase()) ? given.toUpperCase() : given;
      const mode = init.mode ?? source?.mode ?? 'cors';
      const credentials = init.credentials ?? source?.credentials ?? 'same-origin';
      const headers = new Headers(init.headers ?? source?.headers);
      const fail = (message = 'Failed to fetch'): void => reject(new R.intrinsics.TypeError(message));
      let url: URL;
      try {
        url = new URL(String(source?.url ?? input), R.document === 0 ? undefined : baseURL(R.document));
      } catch {
        fail(`Failed to parse URL from ${String(source?.url ?? input)}`);
        return;
      }
      if (
        url.username !== '' ||
        url.password !== '' ||
        mode === 'navigate' ||
        (mode === 'no-cors' && method !== 'GET' && method !== 'HEAD' && method !== 'POST') ||
        ((method === 'GET' || method === 'HEAD') && init.body !== undefined && init.body !== null)
      ) {
        fail(`Failed to execute 'fetch': the request is not valid.`);
        return;
      }
      const controller = new AbortController();
      followSignal(init.signal ?? source?.signal, controller);
      if (controller.signal.aborted) {
        reject(abortReason(controller.signal));
        return;
      }
      const signal = AbortSignal.any([controller.signal, R.requests.signal]);
      const aborted = (): void => {
        if (controller.signal.aborted) {
          reject(abortReason(controller.signal));
        }
      };
      const blob = url.protocol === 'blob:' ? resolveObjectURL(url.href) : undefined;
      const body =
        init.body !== undefined && init.body !== null
          ? extractBody(init.body)
          : source?.body !== undefined && source.body !== null && source.arrayBuffer !== undefined
            ? { bytes: source.arrayBuffer().then((buffer) => new Uint8Array(buffer)), type: null }
            : null;
      queueTask(
        R,
        () => {
          if (signal.aborted) {
            aborted();
          } else if (url.protocol === 'data:') {
            const decoded = decodeDataUrl(url.href);
            if (decoded === null) {
              fail();
            } else {
              resolve(local(url.href, decoded.bytes, [['content-type', decoded.type]]));
            }
          } else if (url.protocol === 'blob:') {
            if (blob === undefined || method !== 'GET') {
              fail();
              return;
            }
            const type: [string, string][] = [
              ['content-type', blob.type],
              ['content-length', String(blob.size)],
            ];
            blob.arrayBuffer().then((buffer) => resolve(local(url.href, new Uint8Array(buffer), type)));
          } else if (R.loadBinary === undefined && (url.protocol === 'http:' || url.protocol === 'https:')) {
            if (body?.type != null && !headers.has('content-type')) {
              headers.set('content-type', body.type);
            }
            Promise.resolve(body?.bytes)
              .then((bytes) =>
                fetchNetwork(
                  R,
                  url.href,
                  { headers: Object.fromEntries(headers), method, body: bytes, mode, credentials },
                  signal,
                ),
              )
              .then(
                (resource) => (resource === null ? fail() : resolve(fromResource(resource, credentials, method))),
                () => (signal.aborted ? aborted() : fail()),
              );
          } else {
            const extension = url.pathname.split('.').pop()?.toLowerCase() ?? '';
            const type: [string, string][] = TYPES[extension] === undefined ? [] : [['content-type', TYPES[extension]]];
            resolve(local(url.href, R.loadBinary?.(url.href) ?? null, type));
          }
        },
        0,
      );
    });
  };

  return { fetch, Response };
};
