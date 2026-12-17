import { types } from 'node:util';
import { Blob as HostBlob, File as HostFile } from 'node:buffer';
import { TextDecoderStream } from 'node:stream/web';

import { IFACE } from '../generated/ids';
import { encodingName, textDecoder } from '../encoding';
import { domException } from '../errors';
import { EventTargetStateImpl, StateImpl } from '../objects';
import { Platform, create } from '../platform';
import { serializableInterfaces } from '../structured-clone';
import { fire, objectOf } from './events';
import { hooks } from './hooks';
import { registerRealmCleanup } from '../wrap';
import { coerceString } from '../schemas';
import type { AnyConstructor } from '../types/common';
import type { BlobState, ReaderState } from '../types/dom';
import type { Realm } from '../types/realm';

export class BlobImpl extends StateImpl<BlobState> {
  #blob = true;

  static [Symbol.hasInstance](value: unknown): boolean {
    return typeof value === 'object' && value !== null && #blob in value && value.#blob;
  }
}

const blobState = (self: Platform): BlobState => StateImpl.state(self as BlobImpl);

export const hostBlobOf = (value: object): HostBlob => {
  const target = Platform.unwrap(value);
  if (target !== null && target instanceof BlobImpl) {
    return blobState(target).blob;
  }
  return value as HostBlob;
};

const toParts = (parts: unknown[] | undefined): (HostBlob | Uint8Array<ArrayBuffer> | string)[] => {
  return (parts ?? []).map((part) => {
    if (ArrayBuffer.isView(part)) {
      if (types.isArrayBuffer(part.buffer)) {
        return part.buffer.detached ? new Uint8Array() : new Uint8Array(part.buffer, part.byteOffset, part.byteLength);
      }
      return new Uint8Array(new Uint8Array(part.buffer, part.byteOffset, part.byteLength));
    }
    if (types.isArrayBuffer(part)) {
      return part.detached ? new Uint8Array() : new Uint8Array(part);
    }
    if (typeof part === 'object' && part !== null) {
      return hostBlobOf(part);
    }
    return coerceString(part);
  });
};

export const blobNameOf = (value: object): string => {
  const target = Platform.unwrap(value);
  return target !== null && target instanceof BlobImpl ? blobState(target).name : '';
};

export const blobLastModifiedOf = (value: object): number | undefined => {
  const target = Platform.unwrap(value);
  return target !== null && target instanceof BlobImpl ? blobState(target).lastModified : undefined;
};

const blobURLStore = new Map<string, HostBlob>();

const revokeUrls =
  (urls: string[]): (() => void) =>
  () => {
    for (const url of urls) {
      blobURLStore.delete(url);
    }
    urls.length = 0;
  };

export const createObjectURL = (R: Realm, origin: string, object: object): string => {
  if (!(Platform.unwrap(object) instanceof BlobImpl)) {
    throw new R.intrinsics.TypeError('The object is not a Blob.');
  }
  const url = `blob:${origin}/${process.getBuiltinModule('node:crypto').randomUUID()}`;
  blobURLStore.set(url, hostBlobOf(object));
  let urls = realmURLs.get(R);
  if (urls === undefined) {
    urls = [];
    realmURLs.set(R, urls);
    registerRealmCleanup(R, revokeUrls(urls));
  }
  urls.push(url);
  return url;
};

const realmURLs = new WeakMap<Realm, string[]>();

export const revokeRealmURLs = (R: Realm): void => {
  const urls = realmURLs.get(R);
  if (urls !== undefined) {
    for (const url of urls) {
      blobURLStore.delete(url);
    }
    urls.length = 0;
    realmURLs.delete(R);
  }
};

export const revokeObjectURL = (url: string): void => {
  if (URL.canParse(url)) {
    blobURLStore.delete(new URL(url).href);
  }
};

export const resolveObjectURL = (url: string): HostBlob | undefined => {
  if (!URL.canParse(url)) {
    return undefined;
  }
  const parsed = new URL(url);
  parsed.hash = '';
  return blobURLStore.get(parsed.href);
};

export const createBlob = (R: Realm, blob: HostBlob, name?: string, lastModified?: number): object => {
  if (name !== undefined) {
    return create(R, IFACE.File, BlobImpl, [{ blob, name, lastModified: lastModified ?? Date.now(), realm: R }]);
  }
  return create(R, IFACE.Blob, BlobImpl, [{ blob, name: '', lastModified: 0, realm: R }]);
};

for (const iface of [IFACE.Blob, IFACE.File]) {
  serializableInterfaces.set(iface, {
    serialize(_: Realm, value: Platform) {
      const { blob, name, lastModified } = blobState(value);
      return { blob, name, lastModified, file: iface === IFACE.File };
    },
    deserialize(R: Realm, data: unknown): object {
      const { blob, name, lastModified, file } = data as Omit<BlobState, 'realm'> & { file: boolean };
      return createBlob(R, blob, file ? name : undefined, lastModified);
    },
  });
}

const Blob = {
  construct(
    R: Realm,
    newTarget: AnyConstructor,
    parts: unknown[] | undefined,
    options: { type: string; endings: string },
  ): object {
    const blob = new HostBlob(toParts(parts), {
      type: options.type,
      endings: options.endings === 'native' ? 'native' : 'transparent',
    });
    return create(R, IFACE.Blob, BlobImpl, [{ blob, name: '', lastModified: 0, realm: R }], newTarget);
  },
  get_size: (_: Realm, self: Platform) => blobState(self).blob.size,
  get_type: (_: Realm, self: Platform) => blobState(self).blob.type,
  slice(
    _R: Realm,
    self: Platform,
    start: number | undefined,
    end: number | undefined,
    contentType: string | undefined,
  ): object {
    const state = blobState(self);
    return createBlob(state.realm, state.blob.slice(start, end, contentType));
  },
  stream: (_: Realm, self: Platform) => blobState(self).blob.stream(),
  textStream: (_: Realm, self: Platform) => blobState(self).blob.stream().pipeThrough(new TextDecoderStream()),
  text: (R: Realm, self: Platform) => inRealm(R, blobState(self).blob.text()),
  arrayBuffer: (R: Realm, self: Platform) =>
    inRealm(
      R,
      blobState(self)
        .blob.arrayBuffer()
        .then((buffer) => realmBuffer(R, buffer)),
    ),
  bytes: (R: Realm, self: Platform) =>
    inRealm(
      R,
      blobState(self)
        .blob.arrayBuffer()
        .then((buffer) => new R.intrinsics.Uint8Array(realmBuffer(R, buffer))),
    ),
};

const inRealm = <T>(R: Realm, promise: Promise<T>): Promise<T> =>
  new R.intrinsics.Promise<T>((resolve, reject) => promise.then(resolve, reject));

const realmBuffer = (R: Realm, buffer: ArrayBuffer): ArrayBuffer => {
  const copy = new R.intrinsics.ArrayBuffer(buffer.byteLength);
  new R.intrinsics.Uint8Array(copy).set(new Uint8Array(buffer));
  return copy;
};

const File = {
  construct(
    R: Realm,
    newTarget: AnyConstructor,
    parts: unknown[],
    name: string,
    options: { type: string; endings: string; lastModified?: number },
  ): object {
    const blob = new HostFile(toParts(parts), name, {
      type: options.type,
      endings: options.endings === 'native' ? 'native' : 'transparent',
    });
    return create(
      R,
      IFACE.File,
      BlobImpl,
      [{ blob, name, lastModified: options.lastModified ?? Date.now(), realm: R }],
      newTarget,
    );
  },
  get_name: (_: Realm, self: Platform) => blobState(self).name,
  get_lastModified: (_: Realm, self: Platform) => blobState(self).lastModified,
  get_webkitRelativePath: () => '',
};

class FileListImpl extends StateImpl<{ files: object[] }> {}

export const createFileList = (R: Realm, files: object[]): object =>
  create(R, IFACE.FileList, FileListImpl, [{ files }]);

const FileList = {
  item: (_: Realm, self: Platform, index: number) => StateImpl.state(self as FileListImpl).files[index] ?? null,
  get_length: (_: Realm, self: Platform) => StateImpl.state(self as FileListImpl).files.length,
};

const decodeText = (bytes: Uint8Array, label: string | undefined, type: string): string => {
  const charset = /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(type)?.[1];
  let encoding =
    (label === undefined ? undefined : encodingName(label)) ??
    (charset === undefined ? undefined : encodingName(charset)) ??
    'UTF-8';
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    encoding = 'utf-8';
  } else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    encoding = 'utf-16be';
  } else if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    encoding = 'utf-16le';
  }
  return textDecoder(encoding).decode(bytes);
};

class FileReaderImpl extends EventTargetStateImpl<ReaderState> {}

const readerState = (self: Platform): ReaderState => EventTargetStateImpl.state(self as FileReaderImpl);

const read = (
  R: Realm,
  self: Platform,
  blob: object,
  kind: 'buffer' | 'binary' | 'text' | 'url',
  encoding?: string,
): void => {
  const state = readerState(self);
  if (state.readyState === 1) {
    throw domException(R, 'InvalidStateError', 'The reader is already loading.');
  }
  state.readyState = 1;
  state.result = null;
  state.error = null;
  const generation = ++state.generation;
  const target = objectOf(self as FileReaderImpl);
  const host = hostBlobOf(blob);
  hooks.setTimeout(
    R,
    () => {
      if (state.generation === generation) {
        fire(R, target, 'loadstart', {}, IFACE.ProgressEvent);
      }
    },
    0,
  );
  const settle = (buffer: ArrayBuffer): void => {
    if (state.generation !== generation) {
      return;
    }
    const bytes = Buffer.from(buffer);
    const progress = { lengthComputable: true, loaded: bytes.length, total: bytes.length };
    if (bytes.length > 0) {
      fire(R, target, 'progress', progress, IFACE.ProgressEvent);
    }
    hooks.setTimeout(R, () => finish(buffer, bytes, progress), 0);
  };
  const finish = (buffer: ArrayBuffer, bytes: Buffer, progress: Record<string, unknown>): void => {
    if (state.generation !== generation) {
      return;
    }
    switch (kind) {
      case 'buffer':
        state.result = realmBuffer(R, buffer);
        break;
      case 'binary':
        state.result = bytes.toString('latin1');
        break;
      case 'text':
        state.result = decodeText(bytes, encoding, host.type);
        break;
      default:
        state.result = `data:${host.type === '' ? 'application/octet-stream' : host.type};base64,${bytes.toString('base64')}`;
    }
    state.readyState = 2;
    fire(R, target, 'load', progress, IFACE.ProgressEvent);
    if (state.readyState !== 1) {
      hooks.setTimeout(R, () => fire(R, target, 'loadend', progress, IFACE.ProgressEvent), 0);
    }
  };
  const fail = (error: unknown): void => {
    if (state.generation !== generation) {
      return;
    }
    state.readyState = 2;
    state.error = domException(R, 'NotReadableError', String(error));
    fire(R, target, 'error', {}, IFACE.ProgressEvent);
    fire(R, target, 'loadend', {}, IFACE.ProgressEvent);
  };
  host.arrayBuffer().then(
    (buffer) => hooks.setTimeout(R, () => settle(buffer), 0),
    (error: unknown) => hooks.setTimeout(R, () => fail(error), 0),
  );
};

const FileReader = {
  construct(R: Realm, newTarget: AnyConstructor): object {
    return create(
      R,
      IFACE.FileReader,
      FileReaderImpl,
      [{ realm: R, readyState: 0, result: null, error: null, generation: 0 }],
      newTarget,
    );
  },
  readAsArrayBuffer: (R: Realm, self: Platform, blob: object) => read(R, self, blob, 'buffer'),
  readAsBinaryString: (R: Realm, self: Platform, blob: object) => read(R, self, blob, 'binary'),
  readAsText: (R: Realm, self: Platform, blob: object, encoding?: string) => read(R, self, blob, 'text', encoding),
  readAsDataURL: (R: Realm, self: Platform, blob: object) => read(R, self, blob, 'url'),
  abort(R: Realm, self: Platform): void {
    const state = readerState(self);
    if (state.readyState === 0 || state.readyState === 2) {
      state.result = null;
      return;
    }
    state.generation++;
    state.readyState = 2;
    state.result = null;
    const target = objectOf(self as FileReaderImpl);
    fire(R, target, 'abort', {}, IFACE.ProgressEvent);
    if (state.readyState !== 1) {
      fire(R, target, 'loadend', {}, IFACE.ProgressEvent);
    }
  },
  get_readyState: (_: Realm, self: Platform) => readerState(self).readyState,
  get_result: (_: Realm, self: Platform) => readerState(self).result,
  get_error: (_: Realm, self: Platform) => readerState(self).error,
};

export const fileImplementations = { Blob, File, FileList, FileReader };
