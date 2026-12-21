import { Buffer, Blob as HostBlob } from 'node:buffer';
import { readFile, readFileSync } from 'node:fs';

import { domException } from '../errors';
import { resolveAllowedFilePath, resolveAllowedFilePathSync } from '../file-url';
import { IFACE } from '../generated/ids';
import { documentOrigin } from '../loader';
import { NodeField, NodeType, binding, isXMLDocument, read } from '../native';
import { EventTargetImpl, EventTargetStateImpl, NodeImpl } from '../objects';
import { Platform, bufferKind, create } from '../platform';
import { decode } from '../encoding';
import { nodeId } from '../wrap';
import { baseURL, documentState, originOf } from './document';
import { contentTypeOf, cookieContext, decodeDataUrl, fetchNetwork } from './fetch';
import { createBlob, hostBlobOf, resolveObjectURL } from './file';
import { fire, objectOf } from './events';
import { formBoundary, multipartBlob } from './form-encoding';
import { formDataEntries } from './submission';
import { onWindowClosed } from './release';
import { queueTask } from './window';
import { cancelBody, fetchSteps, requestCookies, responseHeaders, storeCookies } from '../redirects';
import { coerceString } from '../schemas';
import type { AnyConstructor } from '../types/common';
import type {
  FetchRequest,
  FetchStep,
  RawResponse,
  RequestBody,
  ResourceRequest,
  StreamedResource,
  XHRRequest as Request,
  XHRState,
} from '../types/network';
import type { Realm } from '../types/realm';

const ReadyState = {
  UNSENT: 0,
  OPENED: 1,
  HEADERS_RECEIVED: 2,
  LOADING: 3,
  DONE: 4,
} as const;

const SYNC_LIMIT = 60_000;

class XHRImpl extends EventTargetStateImpl<XHRState> {}
class XHRUploadImpl extends EventTargetStateImpl<object> {}

const stateOf = (self: Platform): XHRState => EventTargetStateImpl.state(self as XHRImpl);

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const FORBIDDEN_METHODS = new Set(['CONNECT', 'TRACE', 'TRACK']);
const NORMALIZED_METHODS = new Set(['DELETE', 'GET', 'HEAD', 'OPTIONS', 'POST', 'PUT']);
const FORBIDDEN_HEADERS = new Set([
  'accept-charset',
  'accept-encoding',
  'access-control-request-headers',
  'access-control-request-method',
  'connection',
  'content-length',
  'cookie',
  'cookie2',
  'date',
  'dnt',
  'expect',
  'host',
  'keep-alive',
  'origin',
  'referer',
  'set-cookie',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'via',
]);

const isForbiddenHeader = (name: string): boolean => {
  const lower = name.toLowerCase();
  return FORBIDDEN_HEADERS.has(lower) || lower.startsWith('proxy-') || lower.startsWith('sec-');
};

const live = new WeakMap<Realm, Set<XHRState>>();

onWindowClosed((R) => {
  for (const state of live.get(R) ?? []) {
    terminate(state);
    state.send = false;
  }
});

const localResponse = (url: string, headers: [string, string][], body: Uint8Array): RawResponse => ({
  status: 200,
  statusText: 'OK',
  url,
  headers,
  chunks: [body],
  length: body.length,
});

const notFound = (url: string): RawResponse => {
  return { status: 404, statusText: 'Not Found', url, headers: [], chunks: [], length: 0 };
};

const fileDocumentUrl = (R: Realm): string | undefined => {
  if (R.document === 0) {
    return undefined;
  }
  const state = documentState(R.document);
  if (state.sandbox !== undefined && !state.sandbox.includes('allow-same-origin')) {
    return undefined;
  }
  return originOf(R.document);
};

const readLocal = (R: Realm, url: URL): RawResponse | null => {
  if (url.protocol === 'data:') {
    const decoded = decodeDataUrl(url.href);
    return decoded === null ? null : localResponse(url.href, [['content-type', decoded.type]], decoded.bytes);
  }
  const type = url.protocol === 'file:' ? undefined : contentTypeOf(url);
  const headers: [string, string][] = type === undefined ? [] : [['content-type', type]];
  if (R.loadBinary !== undefined) {
    const bytes = R.loadBinary(url.href);
    return bytes === null ? notFound(url.href) : localResponse(url.href, headers, bytes);
  }
  return null;
};

const isNetwork = (R: Realm, url: URL): boolean =>
  R.loadBinary === undefined && (url.protocol === 'http:' || url.protocol === 'https:');

const networkRequest = (request: Request): FetchRequest => ({
  headers: Object.fromEntries(request.headers),
  method: request.method,
  body: request.body ?? undefined,
  mode: 'cors',
  credentials: request.withCredentials ? 'include' : 'same-origin',
});

const networkResponse = (result: StreamedResource, request: Request): RawResponse => ({
  status: result.status ?? 200,
  statusText: result.statusText ?? '',
  url: result.urls?.at(-1) ?? request.url.href,
  headers: responseHeaders(result.headers ?? [], result.tainting, request.withCredentials ? 'include' : 'same-origin'),
  chunks: [],
  length: 0,
  stream: result.body,
});

const load = async (R: Realm, request: Request, signal: AbortSignal): Promise<RawResponse | null> => {
  const { url } = request;
  if (url.protocol === 'blob:') {
    const blob = request.blob;
    if (blob === undefined || request.method !== 'GET') {
      return null;
    }
    return localResponse(url.href, [['content-type', blob.type]], new Uint8Array(await blob.arrayBuffer()));
  }
  if (!isNetwork(R, url)) {
    if (url.protocol === 'file:' && R.loadBinary === undefined) {
      const path = await resolveAllowedFilePath(url, R.allowFileUrls, fileDocumentUrl(R));
      if (path === null) {
        return null;
      }
      return new Promise((resolve) => {
        readFile(path, (error, bytes) => {
          resolve(error === null ? localResponse(url.href, [], bytes) : null);
        });
      });
    }
    return readLocal(R, url);
  }
  const result = await fetchNetwork(R, url.href, networkRequest(request), signal);
  return result === null ? null : networkResponse(result, request);
};

const SYNC_FETCH = `
const { workerData } = require('node:worker_threads')
const { resolve } = require('node:path')
const { pathToFileURL } = require('node:url')
const { request, port, flag } = workerData
const wake = () => {
  Atomics.store(flag, 0, 1)
  Atomics.notify(flag, 0)
}
process.on('exit', wake)
const split = (text) => {
  const tokens = []
  let token = ''
  let started = false
  let quoted = false
  for (let index = 0; index < text.length; index++) {
    const character = text[index]
    if (quoted && character === '\\\\' && index + 1 < text.length) {
      token += text[++index]
    } else if (character === '"') {
      quoted = !quoted
      started = true
    } else if (!quoted && /\\s/.test(character)) {
      if (started) {
        tokens.push(token)
      }
      token = ''
      started = false
    } else {
      token += character
      started = true
    }
  }
  if (started) {
    tokens.push(token)
  }
  return tokens
}
const preload = async () => {
  const args = [...split(process.env.NODE_OPTIONS ?? ''), ...process.execArgv]
  for (let index = 0; index < args.length; index++) {
    const [flag, inline] = args[index].split(/=(.*)/s)
    if (flag !== '--import' && flag !== '--require' && flag !== '-r') {
      continue
    }
    const specifier = inline ?? args[++index]
    const local = /^(\\.{1,2}[\\\\/]|[\\\\/]|[a-zA-Z]:)/.test(specifier ?? '')
    try {
      if (flag === '--import') {
        await import(local ? pathToFileURL(resolve(specifier)).href : specifier)
      } else {
        require(local ? resolve(specifier) : specifier)
      }
    } catch {}
  }
}
const run = async () => {
  await preload()
  const { url, method, headers, body } = request
  const response = await fetch(url, { method, headers, body, redirect: 'manual' })
  const data = new Uint8Array(await response.arrayBuffer())
  return { status: response.status, statusText: response.statusText, headers: [...response.headers], body: data }
}
run().then(
  (result) => port.postMessage(result, [result.body.buffer]),
  () => port.postMessage({ error: true }),
).finally(wake)
`;

const fetchHopSync = (R: Realm, url: string, hop: ResourceRequest): StreamedResource | null => {
  const cookies = hop.credentials === 'include' ? R.cookies : undefined;
  const context = cookieContext(R, url, hop.method);
  const headers = { ...hop.headers };
  requestCookies(cookies, url, headers, context);
  const flag = new Int32Array(new SharedArrayBuffer(4));
  const { MessageChannel, Worker, receiveMessageOnPort } = process.getBuiltinModule('node:worker_threads');
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(SYNC_FETCH, {
    eval: true,
    workerData: { request: { url, method: hop.method, headers, body: hop.body }, port: port2, flag },
    transferList: [port2],
  });
  Atomics.wait(flag, 0, 0, SYNC_LIMIT);
  const message = receiveMessageOnPort(port1)?.message as
    | { status: number; statusText: string; headers: [string, string][]; body: Uint8Array }
    | { error: true }
    | undefined;
  port1.close();
  worker.terminate();
  if (message === undefined || 'error' in message) {
    return null;
  }
  storeCookies(cookies, url, message.headers, context);
  return { ...message, urls: [url] };
};

const loadSync = (R: Realm, request: Request): RawResponse | null => {
  const { url } = request;
  if (!isNetwork(R, url)) {
    if (url.protocol === 'file:' && R.loadBinary === undefined) {
      const path = resolveAllowedFilePathSync(url, R.allowFileUrls, fileDocumentUrl(R));
      if (path === null) {
        return null;
      }
      try {
        return localResponse(url.href, [], readFileSync(path));
      } catch {
        return null;
      }
    }
    return readLocal(R, url);
  }
  const steps = fetchSteps(url.href, networkRequest(request), documentOrigin(R.document));
  let step: IteratorResult<FetchStep, StreamedResource | null>;
  try {
    step = steps.next();
    while (step.done !== true) {
      step = steps.next(fetchHopSync(R, ...step.value));
    }
  } catch {
    return null;
  }
  if (step.value === null) {
    return null;
  }
  const response = networkResponse(step.value, request);
  const body = response.stream as Uint8Array;
  return { ...response, stream: undefined, chunks: [body], length: body.length };
};

const progress = (R: Realm, target: object, type: string, loaded: number, total: number): void => {
  fire(R, target, type, { lengthComputable: total !== 0, loaded, total }, IFACE.ProgressEvent);
};

const target = (self: Platform): object => objectOf(self as XHRImpl);
const uploadTarget = (state: XHRState): object => state.upload!;

const requestError = (R: Realm, self: Platform, event: 'error' | 'abort' | 'timeout'): void => {
  const state = stateOf(self);
  state.readyState = ReadyState.DONE;
  state.send = false;
  state.response = null;
  state.cached = undefined;
  settle(state);
  if (!state.async) {
    throw domException(
      R,
      event === 'timeout' ? 'TimeoutError' : event === 'abort' ? 'AbortError' : 'NetworkError',
      `XMLHttpRequest ${event}`,
    );
  }
  fire(R, target(self), 'readystatechange');
  if (!state.uploadComplete) {
    state.uploadComplete = true;
    if (state.uploadListener) {
      progress(R, uploadTarget(state), event, 0, 0);
      progress(R, uploadTarget(state), 'loadend', 0, 0);
    }
  }
  progress(R, target(self), event, 0, 0);
  progress(R, target(self), 'loadend', 0, 0);
};

const contentLength = (response: RawResponse): number => {
  const value = header(response.headers, 'content-length');
  const length = value === null ? Number.NaN : Number(value);
  return Number.isFinite(length) ? length : response.length;
};

const bodyOf = (response: RawResponse): Uint8Array => {
  if (response.chunks.length !== 1) {
    response.chunks = [Buffer.concat(response.chunks, response.length)];
  }
  return response.chunks[0];
};

const stale = (self: Platform, generation: number): boolean => stateOf(self).generation !== generation;

const receiveHeaders = (R: Realm, self: Platform, response: RawResponse): void => {
  const state = stateOf(self);
  if (state.async && !state.uploadComplete) {
    state.uploadComplete = true;
    if (state.uploadListener) {
      for (const type of ['progress', 'load', 'loadend']) {
        progress(R, uploadTarget(state), type, 0, 0);
      }
    }
  }
  state.response = response;
  state.cached = undefined;
  if (state.async) {
    state.readyState = ReadyState.HEADERS_RECEIVED;
    fire(R, target(self), 'readystatechange');
  }
};

const receiveBody = (R: Realm, self: Platform, chunk: Uint8Array): void => {
  const state = stateOf(self);
  const response = state.response!;
  response.chunks.push(chunk);
  response.length += chunk.length;
  state.cached = undefined;
  if (!state.async) {
    return;
  }
  if (state.readyState === ReadyState.HEADERS_RECEIVED) {
    state.readyState = ReadyState.LOADING;
    fire(R, target(self), 'readystatechange');
    if (state.readyState !== ReadyState.LOADING) {
      return;
    }
  }
  progress(R, target(self), 'progress', response.length, contentLength(response));
};

const finishResponse = (R: Realm, self: Platform): void => {
  const state = stateOf(self);
  settle(state);
  const response = state.response!;
  const length = response.length;
  const total = contentLength(response);
  state.readyState = ReadyState.DONE;
  state.send = false;
  fire(R, target(self), 'readystatechange');
  progress(R, target(self), 'load', length, total);
  progress(R, target(self), 'loadend', length, total);
};

const receive = (R: Realm, self: Platform, response: RawResponse): void => {
  const generation = stateOf(self).generation;
  receiveHeaders(R, self, { ...response, chunks: [], length: 0 });
  if (stale(self, generation) || stateOf(self).readyState === ReadyState.UNSENT) {
    return;
  }
  for (const chunk of response.chunks.filter((part) => part.length > 0)) {
    receiveBody(R, self, chunk);
    if (stale(self, generation)) {
      return;
    }
  }
  finishResponse(R, self);
};

const pump = async (
  self: Platform,
  generation: number,
  body: AsyncIterable<Uint8Array>,
  failed: () => void,
): Promise<void> => {
  const R = stateOf(self).realm;
  const iterator = body[Symbol.asyncIterator]();
  try {
    for (;;) {
      const step: IteratorResult<Uint8Array, unknown> = await iterator.next();
      if (stale(self, generation)) {
        await iterator.return?.()?.catch(() => {});
        return;
      }
      if (step.done) {
        break;
      }
      const chunk = step.value;
      queueTask(R, () => stale(self, generation) || receiveBody(R, self, chunk), 0);
    }
    queueTask(R, () => stale(self, generation) || finishResponse(R, self), 0);
  } catch {
    failed();
  }
};

const header = (headers: [string, string][], name: string): string | null => {
  const lower = name.toLowerCase();
  const values = headers.filter(([key]) => key.toLowerCase() === lower).map(([, value]) => value);
  return values.length === 0 ? null : values.join(', ');
};

const mimeOf = (state: XHRState): { essence: string; charset: string | undefined } => {
  const type = state.overrideMime ?? (state.response === null ? null : header(state.response.headers, 'content-type'));
  const value = type ?? 'text/xml';
  return {
    essence: value.split(';')[0].trim().toLowerCase(),
    charset: /;\s*charset\s*=\s*"?([^";]+)"?/i.exec(value)?.[1],
  };
};

const textOf = (state: XHRState): string => {
  const response = state.response;
  if (response === null) {
    return '';
  }
  if (state.text?.response !== response || state.text.length !== response.length) {
    const body = bodyOf(response);
    let value: string;
    try {
      value = new TextDecoder(mimeOf(state).charset ?? 'utf-8').decode(body);
    } catch {
      value = new TextDecoder().decode(body);
    }
    state.text = { response, length: response.length, value };
  }
  return state.text.value;
};

const isXMLType = (essence: string): boolean => /^(application|text)\/([a-z0-9.+-]*\+)?xml$/.test(essence);

const documentOf = (R: Realm, state: XHRState): unknown => {
  const { essence, charset } = mimeOf(state);
  const html = essence === 'text/html';
  if ((!html || state.responseType !== 'document') && !isXMLType(essence)) {
    return null;
  }
  const parser = new (R.global.DOMParser as new () => DOMParser)();
  const decoded = html
    ? decode(
        state.response === null ? new Uint8Array() : bodyOf(state.response),
        charset === undefined ? '' : `;charset=${charset}`,
        false,
        'UTF-8',
      )
    : undefined;
  const document = parser.parseFromString(decoded?.text ?? textOf(state), html ? 'text/html' : 'application/xml');
  if (
    !html &&
    document.getElementsByTagNameNS('http://www.mozilla.org/newlayout/xml/parsererror.xml', 'parsererror').length > 0
  ) {
    return null;
  }
  if (decoded !== undefined) {
    documentState(nodeId(document)).encoding = decoded.encoding;
  }
  return document;
};

const extractBody = (R: Realm, body: unknown): { bytes: RequestBody; type: string | null } | null => {
  if (body === null || body === undefined) {
    return null;
  }
  if (typeof body === 'string') {
    return { bytes: Buffer.from(body, 'utf8'), type: 'text/plain;charset=UTF-8' };
  }
  if (bufferKind(body) !== undefined) {
    const view = ArrayBuffer.isView(body) ? body : new Uint8Array(body as ArrayBuffer);
    return { bytes: new Uint8Array(view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength)), type: null };
  }
  if (body instanceof URLSearchParams) {
    return { bytes: Buffer.from(body.toString(), 'utf8'), type: 'application/x-www-form-urlencoded;charset=UTF-8' };
  }
  const unwrapped = typeof body === 'object' ? Platform.unwrap(body) : null;
  if (unwrapped !== null) {
    const entries = formDataEntries(unwrapped);
    if (entries !== null) {
      const boundary = formBoundary();
      return { bytes: multipartBlob(entries, 'UTF-8', boundary), type: `multipart/form-data; boundary=${boundary}` };
    }
    const iface = Platform.iface(unwrapped);
    if (iface >= IFACE.Blob && iface <= IFACE.File) {
      const blob = hostBlobOf(body);
      return { bytes: blob, type: blob.type === '' ? null : blob.type };
    }
    if (NodeImpl.isNode(unwrapped) && (read(NodeImpl.id(unwrapped), NodeField.KIND) & 0xf) === NodeType.DOCUMENT) {
      const document = NodeImpl.id(unwrapped);
      if (isXMLDocument(document)) {
        const serializer = new (R.global.XMLSerializer as new () => XMLSerializer)();
        return {
          bytes: Buffer.from(serializer.serializeToString(body as Node)),
          type: 'application/xml;charset=UTF-8',
        };
      }
      return { bytes: Buffer.from(binding.innerHtml(document)), type: 'text/html;charset=UTF-8' };
    }
  }
  return { bytes: Buffer.from(coerceString(body), 'utf8'), type: 'text/plain;charset=UTF-8' };
};

const addContentType = (request: Request, extracted: { type: string | null } | null): void => {
  if (extracted !== null && extracted.type !== null && header(request.headers, 'content-type') === null) {
    request.headers.push(['Content-Type', extracted.type]);
  }
};

const settle = (state: XHRState): void => {
  clearTimeout(state.timer);
  live.get(state.realm)?.delete(state);
};

const terminate = (state: XHRState): void => {
  state.generation++;
  settle(state);
  state.controller?.abort();
  state.controller = undefined;
};

const startTimer = (R: Realm, self: Platform, controller: AbortController): void => {
  const state = stateOf(self);
  if (state.timeout === 0) {
    return;
  }
  const generation = state.generation;
  state.timer = setTimeout(() => {
    if (state.generation === generation && state.send) {
      controller.abort();
      terminate(state);
      requestError(R, self, 'timeout');
    }
  }, state.timeout);
};

const sendAsync = (R: Realm, self: Platform, request: Request): void => {
  const state = stateOf(self);
  const generation = state.generation;
  const controller = new AbortController();
  state.controller = controller;
  live.set(R, (live.get(R) ?? new Set()).add(state));
  startTimer(R, self, controller);
  const stopped = R.requests.signal;
  const signal = AbortSignal.any([controller.signal, stopped]);
  const failed = (): void => {
    if (stopped.aborted) {
      if (!stale(self, generation)) {
        terminate(state);
        state.send = false;
      }
    } else {
      queueTask(R, () => stale(self, generation) || requestError(R, self, 'error'), 0);
    }
  };
  load(R, request, signal).then(
    (response) =>
      queueTask(
        R,
        () => {
          const stream = response?.stream;
          if (stale(self, generation)) {
            if (stream !== undefined) {
              cancelBody(stream);
            }
          } else if (response === null) {
            requestError(R, self, 'error');
          } else if (stream === undefined || stream instanceof Uint8Array) {
            receive(
              R,
              self,
              stream === undefined ? response : { ...response, chunks: [stream], length: stream.length },
            );
          } else {
            receiveHeaders(R, self, response);
            if (stale(self, generation)) {
              cancelBody(stream);
            } else {
              pump(self, generation, stream, failed);
            }
          }
        },
        0,
      ),
    failed,
  );
};

const XMLHttpRequest = {
  construct(R: Realm, newTarget: AnyConstructor): object {
    const state: XHRState = {
      realm: R,
      readyState: ReadyState.UNSENT,
      method: 'GET',
      url: null,
      blob: undefined,
      async: true,
      headers: [],
      timeout: 0,
      withCredentials: false,
      upload: undefined,
      send: false,
      uploadComplete: false,
      uploadListener: false,
      responseType: '',
      overrideMime: null,
      response: null,
      cached: undefined,
      text: undefined,
      generation: 0,
      timer: undefined,
    };
    return create(R, IFACE.XMLHttpRequest, XHRImpl, [state], newTarget);
  },
  get_readyState: (_: Realm, self: Platform) => stateOf(self).readyState,
  get_upload(R: Realm, self: Platform): object {
    const state = stateOf(self);
    return (state.upload ??= create(R, IFACE.XMLHttpRequestUpload, XHRUploadImpl, [{}]));
  },
  open(
    R: Realm,
    self: Platform,
    method: string,
    url: string,
    async?: boolean,
    username?: string | null,
    password?: string | null,
  ): void {
    if (!TOKEN.test(method)) {
      throw domException(R, 'SyntaxError', `"${method}" is not a valid HTTP method.`);
    }
    const upper = method.toUpperCase();
    if (FORBIDDEN_METHODS.has(upper)) {
      throw domException(R, 'SecurityError', `"${method}" HTTP method is unsupported.`);
    }
    let parsed: URL;
    try {
      parsed = new URL(url, R.document === 0 ? undefined : baseURL(R.document));
    } catch {
      throw domException(R, 'SyntaxError', `Invalid URL: ${url}`);
    }
    const isAsync = async ?? true;
    if (username !== undefined && username !== null && parsed.host !== '') {
      parsed.username = username;
    }
    if (password !== undefined && password !== null && parsed.host !== '') {
      parsed.password = password;
    }
    const state = stateOf(self);
    if (!isAsync && (state.timeout !== 0 || state.responseType !== '')) {
      throw domException(
        R,
        'InvalidAccessError',
        'Synchronous requests cannot have a timeout or a response type in a window.',
      );
    }
    terminate(state);
    state.send = false;
    state.uploadListener = false;
    state.method = NORMALIZED_METHODS.has(upper) ? upper : method;
    state.url = parsed;
    state.blob = parsed.protocol === 'blob:' ? resolveObjectURL(parsed.href) : undefined;
    state.async = isAsync;
    state.headers = [];
    state.response = null;
    state.cached = undefined;
    state.overrideMime = null;
    if (state.readyState !== ReadyState.OPENED) {
      state.readyState = ReadyState.OPENED;
      fire(R, target(self), 'readystatechange');
    }
  },
  setRequestHeader(R: Realm, self: Platform, name: string, value: string): void {
    const state = stateOf(self);
    if (state.readyState !== ReadyState.OPENED || state.send) {
      throw domException(R, 'InvalidStateError', 'The object state must be OPENED.');
    }
    const normalized = value.replace(/^[\t\n\r ]+/, '').replace(/(?<![\t\n\r ])[\t\n\r ]+$/, '');
    if (!TOKEN.test(name) || /[\0\r\n]/.test(normalized)) {
      throw domException(R, 'SyntaxError', `Invalid header ${name}.`);
    }
    if (isForbiddenHeader(name)) {
      return;
    }
    const existing = state.headers.find(([key]) => key.toLowerCase() === name.toLowerCase());
    if (existing === undefined) {
      state.headers.push([name, normalized]);
    } else {
      existing[1] = `${existing[1]}, ${normalized}`;
    }
  },
  get_timeout: (_: Realm, self: Platform) => stateOf(self).timeout,
  set_timeout(R: Realm, self: Platform, value: number): void {
    const state = stateOf(self);
    if (!state.async && state.readyState !== ReadyState.UNSENT) {
      throw domException(R, 'InvalidAccessError', 'Synchronous requests cannot have a timeout.');
    }
    state.timeout = value;
  },
  get_withCredentials: (_: Realm, self: Platform) => stateOf(self).withCredentials,
  set_withCredentials(R: Realm, self: Platform, value: boolean): void {
    const state = stateOf(self);
    if ((state.readyState !== ReadyState.UNSENT && state.readyState !== ReadyState.OPENED) || state.send) {
      throw domException(R, 'InvalidStateError', 'withCredentials can only be set before send().');
    }
    state.withCredentials = value;
  },
  send(R: Realm, self: Platform, body?: unknown): void {
    const state = stateOf(self);
    if (state.readyState !== ReadyState.OPENED || state.send) {
      throw domException(R, 'InvalidStateError', 'The object state must be OPENED.');
    }
    const payload = state.method === 'GET' || state.method === 'HEAD' ? null : (body ?? null);
    const extracted = extractBody(R, payload);
    const request: Request = {
      method: state.method,
      url: state.url!,
      blob: state.blob,
      headers: [...state.headers],
      body: extracted?.bytes ?? null,
      withCredentials: state.withCredentials,
    };
    addContentType(request, extracted);
    state.uploadComplete = payload === null;
    state.send = true;
    state.response = null;
    state.cached = undefined;
    const upload = state.upload === undefined ? undefined : Platform.unwrap(state.upload);
    state.uploadListener =
      upload !== null &&
      upload !== undefined &&
      (EventTargetImpl.peekListeners(upload as EventTargetImpl)?.size ?? 0) > 0;
    if (state.async) {
      progress(R, target(self), 'loadstart', 0, 0);
      if (!state.uploadComplete && state.uploadListener) {
        progress(R, uploadTarget(state), 'loadstart', 0, 0);
      }
      if (state.readyState !== ReadyState.OPENED || !state.send) {
        return;
      }
      sendAsync(R, self, request);
      return;
    }
    const response = loadSync(R, request);
    if (response === null) {
      requestError(R, self, 'error');
      return;
    }
    receive(R, self, response);
  },
  abort(R: Realm, self: Platform): void {
    const state = stateOf(self);
    terminate(state);
    if (
      (state.readyState === ReadyState.OPENED && state.send) ||
      state.readyState === ReadyState.HEADERS_RECEIVED ||
      state.readyState === ReadyState.LOADING
    ) {
      const async = state.async;
      state.async = true;
      requestError(R, self, 'abort');
      state.async = async;
    }
    if (state.readyState === ReadyState.DONE) {
      state.readyState = ReadyState.UNSENT;
      state.response = null;
      state.cached = undefined;
    }
  },
  get_responseURL: (_: Realm, self: Platform) => {
    const url = stateOf(self).response?.url ?? '';
    return url.replace(/#.*$/, '');
  },
  get_status: (_: Realm, self: Platform) => stateOf(self).response?.status ?? 0,
  get_statusText: (_: Realm, self: Platform) => stateOf(self).response?.statusText ?? '',
  getResponseHeader(_: Realm, self: Platform, name: string): string | null {
    const response = stateOf(self).response;
    return response === null ? null : header(response.headers, name);
  },
  getAllResponseHeaders(_: Realm, self: Platform): string {
    const response = stateOf(self).response;
    if (response === null) {
      return '';
    }
    const names = [...new Set(response.headers.map(([name]) => name.toLowerCase()))].sort();
    return names.map((name) => `${name}: ${header(response.headers, name)}\r\n`).join('');
  },
  overrideMimeType(R: Realm, self: Platform, mime: string): void {
    const state = stateOf(self);
    if (state.readyState === ReadyState.LOADING || state.readyState === ReadyState.DONE) {
      throw domException(R, 'InvalidStateError', 'The response is already loading.');
    }
    state.overrideMime = /^[^/\s;]+\/[^/\s;]+/.test(mime.trim()) ? mime.trim() : 'application/octet-stream';
  },
  get_responseType: (_: Realm, self: Platform) => stateOf(self).responseType,
  set_responseType(R: Realm, self: Platform, value: string): void {
    const state = stateOf(self);
    if (state.readyState === ReadyState.LOADING || state.readyState === ReadyState.DONE) {
      throw domException(R, 'InvalidStateError', 'The response is already loading.');
    }
    if (!state.async && state.readyState === ReadyState.OPENED) {
      throw domException(R, 'InvalidAccessError', 'Synchronous requests cannot have a response type.');
    }
    state.responseType = value;
  },
  get_response(R: Realm, self: Platform): unknown {
    const state = stateOf(self);
    if (state.responseType === '' || state.responseType === 'text') {
      return state.readyState === ReadyState.LOADING || state.readyState === ReadyState.DONE ? textOf(state) : '';
    }
    if (state.readyState !== ReadyState.DONE || state.response === null) {
      return null;
    }
    if (state.cached !== undefined) {
      return state.cached.value;
    }
    const body = bodyOf(state.response);
    let value: unknown = null;
    switch (state.responseType) {
      case 'arraybuffer': {
        const bytes = new (R.evaluate('Uint8Array') as Uint8ArrayConstructor)(body.length);
        bytes.set(body);
        value = bytes.buffer;
        break;
      }
      case 'blob':
        value = createBlob(R, new HostBlob([Buffer.from(body)], { type: mimeOf(state).essence }));
        break;
      case 'document':
        value = documentOf(R, state);
        break;
      case 'json':
        try {
          value = (R.evaluate('JSON') as JSON).parse(new TextDecoder().decode(body));
        } catch {
          value = null;
        }
        break;
    }
    state.cached = { value };
    return value;
  },
  get_responseText(R: Realm, self: Platform): string {
    const state = stateOf(self);
    if (state.responseType !== '' && state.responseType !== 'text') {
      throw domException(R, 'InvalidStateError', 'responseText is only available for text responses.');
    }
    return state.readyState === ReadyState.LOADING || state.readyState === ReadyState.DONE ? textOf(state) : '';
  },
  get_responseXML(R: Realm, self: Platform): unknown {
    const state = stateOf(self);
    if (state.responseType !== '' && state.responseType !== 'document') {
      throw domException(R, 'InvalidStateError', 'responseXML is only available for document responses.');
    }
    if (state.readyState !== ReadyState.DONE || state.response === null) {
      return null;
    }
    state.cached ??= { value: documentOf(R, state) };
    return state.cached.value;
  },
};

export const xhrImplementations = { XMLHttpRequestEventTarget: {}, XMLHttpRequestUpload: {}, XMLHttpRequest };
