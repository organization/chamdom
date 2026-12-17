import type { Blob as HostBlob } from 'node:buffer';

import type { Realm } from '../realm';

export interface BlobState {
  blob: HostBlob;
  name: string;
  lastModified: number;
  realm: Realm;
}

export interface ReaderState {
  realm: Realm;
  readyState: number;
  result: string | ArrayBuffer | null;
  error: unknown;
  generation: number;
}
