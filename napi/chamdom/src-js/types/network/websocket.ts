import type { Socket } from 'node:net';

export interface SocketResponse {
  status: number;
  headers: [string, string][];
  socket: Socket | null;
}

export type SocketOpener = (url: string, headers: [string, string][], signal: AbortSignal) => Promise<SocketResponse>;

export interface SocketState {
  url: string;
  origin: string;
  readyState: number;
  bufferedAmount: number;
  binaryType: string;
  protocol: string;
  handle: number;
  socket: Socket | undefined;
  handshake: AbortController;
  received: { code: number; reason: string } | undefined;
  pending: Promise<unknown> | undefined;
  finish: (failed: boolean) => void;
}
