import type { WindowImpl } from '../../objects';
import type { AnyConstructor } from '../common';
import type { BufferedFetcher, NetworkFetcher, ResourceFetcher, SocketOpener, StreamFetcher } from '../network';

export type IntrinsicName =
  | 'Array'
  | 'Promise'
  | 'Object'
  | 'Reflect'
  | 'JSON'
  | 'Date'
  | 'RegExp'
  | 'Map'
  | 'Set'
  | 'Error'
  | 'EvalError'
  | 'RangeError'
  | 'ReferenceError'
  | 'SyntaxError'
  | 'TypeError'
  | 'URIError'
  | 'ArrayBuffer'
  | 'DataView'
  | 'Int8Array'
  | 'Uint8Array'
  | 'Uint8ClampedArray'
  | 'Int16Array'
  | 'Uint16Array'
  | 'Int32Array'
  | 'Uint32Array'
  | 'Float16Array'
  | 'Float32Array'
  | 'Float64Array'
  | 'BigInt64Array'
  | 'BigUint64Array';

export type FileUrlAccess = boolean | string;

export interface FontOptions {
  system?: boolean;
  faces?: (string | ArrayBuffer | ArrayBufferView)[];
  generic?: Record<string, string[]>;
}

export type CSSError = { sheetText: string; cause: SyntaxError } | { url: string; base: string; cause: TypeError };

export interface Realm {
  classes: AnyConstructor[];
  exposed: Record<string, AnyConstructor>;
  lazyExposed: Record<string, () => AnyConstructor>;
  ensureClass: (iface: number) => AnyConstructor | undefined;
  materializeAll: () => void;
  unforgeable: Record<number, object>;
  unforgeableDescriptors: Record<number, PropertyDescriptorMap>;
  unforgeableEntries: Record<number, [PropertyKey, PropertyDescriptor][]>;
  legacy: Record<number, ProxyHandler<object>>;
  globalDescriptors: Record<string, PropertyDescriptor> | undefined;
  global: Record<PropertyKey, unknown>;
  window: WindowImpl | undefined;
  document: number;
  context: object | undefined;
  timeOrigin: number;
  notImplemented: ((message: string) => void) | undefined;
  runScripts: boolean;
  frame: { element: number; parent: Realm; release?: () => void; navigation?: number } | undefined;
  auxiliary?: {
    creator: number;
    navigator: Realm;
    sandbox?: string[];
    runScripts: boolean;
    navigation?: number;
    release?: () => void;
  };
  children: Realm[];
  loadResource: ((url: string) => string | null) | undefined;
  loadBinary: ((url: string) => Uint8Array | null) | undefined;
  fetcher: ResourceFetcher | undefined;
  fetchResource: BufferedFetcher | undefined;
  fetchStream: StreamFetcher | undefined;
  fetchNetwork: NetworkFetcher | undefined;
  openSocket: SocketOpener | undefined;
  requests: AbortController;
  loadSubresources: boolean;
  allowFileUrls: FileUrlAccess | undefined;
  storageQuota: number;
  visual: boolean;
  layout: boolean;
  styleAccessorsInstalled?: boolean;
  textCacheId: number;
  textCacheTree: number;
  textCacheData: number;
  textCacheValue: string | null;
  activeToken?: { closed: boolean };
  cookies:
    | { get(url: string, http?: boolean): string; set(url: string, value: string, http?: boolean): void }
    | undefined;
  onError: ((error: unknown) => void) | undefined;
  onCSSError: ((error: CSSError) => void) | undefined;
  top: { value: unknown } | undefined;
  urlOnlyNavigation: boolean;
  fonts: FontOptions | undefined;
  evaluate: (code: string) => unknown;
  intrinsics: Pick<typeof globalThis, IntrinsicName>;
}

export type Factory = (I: unknown, host: unknown, realm: Realm) => Realm;
