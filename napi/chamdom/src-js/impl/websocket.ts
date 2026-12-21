import { Buffer, Blob as HostBlob } from 'node:buffer';
import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';

import { domException } from '../errors';
import { IFACE } from '../generated/ids';
import { documentOrigin } from '../loader';
import { binding } from '../native';
import { EventTargetStateImpl } from '../objects';
import { Platform, create } from '../platform';
import { BAD_PORTS, storeCookies, trustworthy } from '../redirects';
import { baseURL } from './document';
import { cookieContext } from './fetch';
import { fire } from './events';
import { BlobImpl, createBlob, hostBlobOf } from './file';
import { queueTask } from './window';
import type { AnyConstructor } from '../types/common';
import type { CookieStore, SocketOpener, SocketState } from '../types/network';
import type { Realm } from '../types/realm';

const ReadyState = {
  CONNECTING: 0,
  OPEN: 1,
  CLOSING: 2,
  CLOSED: 3,
} as const;

const CloseCode = {
  ABNORMAL_CLOSURE: 1006,
} as const;
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

class WebSocketImpl extends EventTargetStateImpl<SocketState> {}

const stateOf = (self: Platform): SocketState => EventTargetStateImpl.state(self as WebSocketImpl);

const live = new WeakMap<Realm, Set<SocketState>>();
const handshakes = new Map<string, Promise<void>>();

export const closeSockets = (R: Realm): void => {
  for (const state of live.get(R) ?? []) {
    state.finish(true);
  }
};

const pairs = (raw: string[]): [string, string][] =>
  Array.from({ length: raw.length / 2 }, (_, index) => [raw[index * 2], raw[index * 2 + 1]]);

const upgrade: SocketOpener = (url, headers, signal) =>
  new Promise((resolve, reject) => {
    const request = process.getBuiltinModule(url.startsWith('https:') ? 'node:https' : 'node:http').request(url, {
      headers: Object.fromEntries(headers),
      signal,
    });
    const respond = (response: IncomingMessage, socket: Socket | null): void => {
      resolve({ status: response.statusCode ?? 0, headers: pairs(response.rawHeaders), socket });
    };
    request.once('upgrade', (response, socket, head) => {
      socket.unshift(head);
      respond(response, socket);
    });
    request.once('response', (response) => {
      response.destroy();
      respond(response, null);
    });
    request.once('error', reject);
    request.end();
  });

const credentials = (url: URL): string => {
  const decoded = [url.username, url.password].map((value) => {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  });
  return `Basic ${Buffer.from(decoded.join(':')).toString('base64')}`;
};

const deliver = (R: Realm, target: object, state: SocketState, message: string | Uint8Array): void => {
  if (state.readyState !== ReadyState.OPEN) {
    return;
  }
  let data: unknown = message;
  if (typeof message !== 'string') {
    if (state.binaryType === 'blob') {
      data = createBlob(R, new HostBlob([Buffer.from(message)]));
    } else {
      const bytes = new R.intrinsics.Uint8Array(message.length);
      bytes.set(message);
      data = bytes.buffer;
    }
  }
  fire(R, target, 'message', { data, origin: state.origin }, IFACE.MessageEvent);
};

const receive = (R: Realm, target: object, state: SocketState, chunk: Uint8Array): void => {
  const progress = binding.webSocketReceive(state.handle, chunk);
  if (progress === null) {
    return;
  }
  for (const message of progress.messages) {
    queueTask(R, () => deliver(R, target, state, message), 0);
  }
  if (progress.output.length > 0) {
    state.socket!.write(progress.output);
  }
  if (progress.failed) {
    state.finish(true);
  } else if (progress.close != null) {
    state.received = progress.close;
    queueTask(
      R,
      () => {
        if (state.readyState === ReadyState.OPEN) {
          state.readyState = ReadyState.CLOSING;
        }
      },
      0,
    );
    state.socket!.end();
  }
};

const connect = (R: Realm, target: object, state: SocketState, url: URL, protocols: string[]): void => {
  const destination = new URL(url.href);
  destination.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
  destination.username = '';
  destination.password = '';
  const origin = documentOrigin(R.document);
  const blocked =
    (destination.port !== '' && BAD_PORTS.has(Number(destination.port))) ||
    (origin.startsWith('https:') && url.protocol === 'ws:' && !trustworthy(url));
  const request = blocked ? null : binding.webSocketConnect(destination.href.replace(/^http/, 'ws'), protocols);
  if (request === null) {
    state.finish(true);
    return;
  }
  state.handle = request.handle;
  const headers = [...(request.headers as [string, string][]), ['origin', origin] as [string, string]];
  if (url.username !== '' || url.password !== '') {
    headers.push(['authorization', credentials(url)]);
  }
  const context = cookieContext(R, destination.href);
  const cookies: CookieStore | undefined = R.cookies;
  const cookie = cookies?.get(destination.href, true, context) ?? '';
  if (cookie !== '') {
    headers.push(['cookie', cookie]);
  }
  const open = R.openSocket ?? upgrade;
  const { signal } = state.handshake;
  const response = Promise.resolve(handshakes.get(destination.host)).then(() => {
    signal.throwIfAborted();
    return open(destination.href, headers, signal);
  });
  const settled = response.then(
    () => {},
    () => {},
  );
  handshakes.set(destination.host, settled);
  settled.then(() => {
    if (handshakes.get(destination.host) === settled) {
      handshakes.delete(destination.host);
    }
  });
  response.then(
    ({ status, headers, socket }) => {
      storeCookies(cookies, destination.href, headers, context);
      const protocol = state.handle === 0 ? null : binding.webSocketUpgrade(state.handle, status, headers);
      if (socket === null || protocol === null) {
        socket?.destroy();
        state.finish(true);
        return;
      }
      state.socket = socket;
      socket.on('error', () => {});
      socket.on('data', (chunk: Uint8Array) => receive(R, target, state, chunk));
      socket.on('close', () => state.finish(false));
      queueTask(
        R,
        () => {
          if (state.readyState === ReadyState.CONNECTING) {
            state.readyState = ReadyState.OPEN;
            state.protocol = protocol;
            fire(R, target, 'open');
          }
        },
        0,
      );
    },
    () => state.finish(true),
  );
};

const transmit = (state: SocketState, data: string | Uint8Array, length: number): void => {
  const frame = binding.webSocketSend(state.handle, data);
  if (frame !== null) {
    state.socket!.write(frame, (error) => {
      if (error == null) {
        state.bufferedAmount -= length;
      }
    });
  }
};

const enqueue = (state: SocketState, job: () => void): void => {
  if (state.pending === undefined) {
    job();
  } else {
    state.pending = state.pending.then(job);
  }
};

const WebSocket = {
  construct(R: Realm, newTarget: AnyConstructor, input: string, requested: string | string[]): object {
    let url: URL;
    try {
      url = new URL(input, R.document === 0 ? undefined : baseURL(R.document));
    } catch {
      throw domException(R, 'SyntaxError', `The URL '${input}' is invalid.`);
    }
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    }
    if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
      throw domException(R, 'SyntaxError', `The URL's scheme must be 'ws' or 'wss', not '${url.protocol}'.`);
    }
    if (url.href.includes('#')) {
      throw domException(R, 'SyntaxError', 'The URL contains a fragment identifier.');
    }
    const protocols = typeof requested === 'string' ? [requested] : [...requested];
    const distinct = new Set(protocols.map((protocol) => protocol.toLowerCase()));
    if (distinct.size !== protocols.length || !protocols.every((protocol) => TOKEN.test(protocol))) {
      throw domException(R, 'SyntaxError', `The subprotocols '${protocols.join(', ')}' are invalid.`);
    }
    const state: SocketState = {
      url: url.href,
      origin: url.origin,
      readyState: ReadyState.CONNECTING,
      bufferedAmount: 0,
      binaryType: 'blob',
      protocol: '',
      handle: 0,
      socket: undefined,
      handshake: new AbortController(),
      received: undefined,
      pending: undefined,
      finish(failed) {
        if (!sockets.delete(state)) {
          return;
        }
        binding.webSocketRelease(state.handle);
        state.handle = 0;
        state.handshake.abort();
        state.socket?.destroy();
        const received = failed ? undefined : state.received;
        queueTask(
          R,
          () => {
            state.readyState = ReadyState.CLOSED;
            if (failed) {
              fire(R, target, 'error');
            }
            fire(
              R,
              target,
              'close',
              {
                wasClean: received !== undefined,
                code: received?.code ?? CloseCode.ABNORMAL_CLOSURE,
                reason: received?.reason ?? '',
              },
              IFACE.CloseEvent,
            );
          },
          0,
        );
      },
    };
    const target = create(R, IFACE.WebSocket, WebSocketImpl, [state], newTarget);
    const sockets = live.get(R) ?? new Set();
    live.set(R, sockets.add(state));
    connect(R, target, state, url, protocols);
    return target;
  },
  get_url: (_: Realm, self: Platform) => stateOf(self).url,
  get_readyState: (_: Realm, self: Platform) => stateOf(self).readyState,
  get_bufferedAmount: (_: Realm, self: Platform) => stateOf(self).bufferedAmount,
  get_extensions: () => '',
  get_protocol: (_: Realm, self: Platform) => stateOf(self).protocol,
  get_binaryType: (_: Realm, self: Platform) => stateOf(self).binaryType,
  set_binaryType(_: Realm, self: Platform, value: string): void {
    stateOf(self).binaryType = value;
  },
  close(R: Realm, self: Platform, code?: number, reason?: string): void {
    if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) {
      throw domException(R, 'InvalidAccessError', `The close code must be 1000 or from 3000 to 4999, not ${code}.`);
    }
    if (reason !== undefined && Buffer.byteLength(reason) > 123) {
      throw domException(R, 'SyntaxError', 'The close reason must not be longer than 123 bytes.');
    }
    const state = stateOf(self);
    if (state.readyState === ReadyState.CONNECTING) {
      state.readyState = ReadyState.CLOSING;
      state.finish(true);
    } else if (state.readyState === ReadyState.OPEN) {
      state.readyState = ReadyState.CLOSING;
      enqueue(state, () => {
        const frame = binding.webSocketClose(
          state.handle,
          code ?? (reason === undefined ? undefined : 1000),
          reason ?? '',
        );
        if (frame !== null) {
          state.socket!.write(frame);
        }
      });
    }
  },
  send(R: Realm, self: Platform, data: string | ArrayBuffer | ArrayBufferView | object): void {
    const state = stateOf(self);
    if (state.readyState === ReadyState.CONNECTING) {
      throw domException(R, 'InvalidStateError', 'The connection is not open yet.');
    }
    const open = state.readyState === ReadyState.OPEN;
    if (typeof data === 'string') {
      const length = Buffer.byteLength(data);
      state.bufferedAmount += length;
      if (open) {
        enqueue(state, () => transmit(state, data, length));
      }
    } else if (Platform.unwrap(data) instanceof BlobImpl) {
      const blob = hostBlobOf(data);
      state.bufferedAmount += blob.size;
      if (open) {
        state.pending = Promise.all([blob.arrayBuffer(), state.pending]).then(
          ([buffer]) => transmit(state, new Uint8Array(buffer), blob.size),
          () => {},
        );
      }
    } else {
      const view = ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data as ArrayBuffer);
      const bytes = Buffer.from(view);
      state.bufferedAmount += bytes.length;
      if (open) {
        enqueue(state, () => transmit(state, bytes, bytes.length));
      }
    }
  },
};

export const webSocketImplementations = { WebSocket };
