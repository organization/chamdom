import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';

import source, { hash } from './generated/interfaces';
import { END } from './generated/ids';
import { H } from './host';
import { implementations } from './impl';
import { contextOptions, scriptOptions } from './modules';
import { noteIsolatedRealm, proxyRealms, realmsByPrototype } from './platform';
import type { Factory, Realm } from './types/realm';

const INTRINSICS = [
  'Array',
  'Promise',
  'Object',
  'Reflect',
  'JSON',
  'Date',
  'RegExp',
  'Map',
  'Set',
  'Error',
  'EvalError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'TypeError',
  'URIError',
  'ArrayBuffer',
  'DataView',
  'Int8Array',
  'Uint8Array',
  'Uint8ClampedArray',
  'Int16Array',
  'Uint16Array',
  'Int32Array',
  'Uint32Array',
  'Float16Array',
  'Float32Array',
  'Float64Array',
  'BigInt64Array',
  'BigUint64Array',
] as const;

let script: vm.Script | undefined;
let sharedFactory: Factory | undefined;
let sharedIntrinsics: Realm['intrinsics'] | undefined;
let cacheFile: string | undefined;
let cacheWritten = false;

const privateDirectory = (): string | undefined => {
  const uid = process.getuid?.();
  if (uid === undefined) {
    return tmpdir();
  }
  const directory = join(tmpdir(), `chamdom-${uid}`);
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = lstatSync(directory);
    return stat.isDirectory() && stat.uid === uid && (stat.mode & 0o077) === 0 ? directory : undefined;
  } catch {
    return undefined;
  }
};

const readCache = (): Buffer | undefined => {
  const directory = privateDirectory();
  if (directory === undefined) {
    return undefined;
  }
  cacheFile = join(directory, `chamdom-${hash}-${process.version}-${process.arch}.v8cache`);
  try {
    return readFileSync(cacheFile);
  } catch {
    return undefined;
  }
};

const compiled = (): vm.Script => {
  if (script === undefined) {
    const cachedData = readCache();
    script = new vm.Script(source, { filename: 'chamdom:interfaces.js', cachedData });
    cacheWritten = cacheFile === undefined || (cachedData !== undefined && !script.cachedDataRejected);
  }
  return script;
};

const writeCache = (): void => {
  cacheWritten = true;
  const temporary = `${cacheFile}.${process.pid}`;
  try {
    writeFileSync(temporary, script!.createCachedData(), { flag: 'wx' });
    renameSync(temporary, cacheFile!);
  } catch {
    rmSync(temporary, { force: true });
  }
};

const evalThis = (code: string): unknown => vm.runInThisContext(code);

export const createRealm = (isolated: boolean): Realm => {
  const context = isolated
    ? vm.createContext(
        vm.constants.DONT_CONTEXTIFY,
        contextOptions(() => realm),
      )
    : undefined;
  if (context !== undefined) {
    noteIsolatedRealm();
  }
  const factory =
    context === undefined
      ? (sharedFactory ??= compiled().runInThisContext() as Factory)
      : (compiled().runInContext(context) as Factory);
  const intrinsics =
    context === undefined
      ? (sharedIntrinsics ??= Object.fromEntries(
          INTRINSICS.map((name) => [name, globalThis[name]]),
        ) as Realm['intrinsics'])
      : (Object.fromEntries(
          INTRINSICS.map((name) => [name, (vm.runInContext('globalThis', context) as typeof globalThis)[name]]),
        ) as Realm['intrinsics']);
  const global = context === undefined ? globalThis : (vm.runInContext('globalThis', context) as typeof globalThis);
  const realm: Realm = {
    classes: [],
    exposed: {},
    lazyExposed: {},
    ensureClass: (iface) => realm.classes[iface],
    materializeAll: () => {},
    unforgeable: {},
    unforgeableDescriptors: {},
    unforgeableEntries: {},
    legacy: {},
    globalDescriptors: undefined,
    global: (context ?? {}) as Record<PropertyKey, unknown>,
    window: undefined,
    document: 0,
    context,
    timeOrigin: performance.timeOrigin + performance.now(),
    notImplemented: undefined,
    runScripts: false,
    frame: undefined,
    children: [],
    loadResource: undefined,
    loadBinary: undefined,
    fetcher: undefined,
    fetchResource: undefined,
    fetchStream: undefined,
    fetchNetwork: undefined,
    openSocket: undefined,
    requests: new AbortController(),
    loadSubresources: true,
    allowFileUrls: undefined,
    storageQuota: 5_000_000,
    visual: true,
    layout: true,
    styleAccessorsInstalled: false,
    textCacheId: 0,
    textCacheTree: -1,
    textCacheData: -1,
    textCacheValue: null,
    cookies: undefined,
    onError: undefined,
    onCSSError: undefined,
    top: undefined,
    urlOnlyNavigation: false,
    fonts: undefined,
    evaluate:
      context === undefined ? evalThis : (code): unknown => vm.runInContext(code, context, scriptOptions(realm)),
    intrinsics,
  };
  const R = realm;
  if (context !== undefined) {
    realmsByPrototype.set(vm.runInContext('Function.prototype', context) as object, R);
    realmsByPrototype.set(intrinsics.Object.prototype, R);
    const revocable = global.Proxy.revocable;
    global.Proxy.revocable = new Proxy(revocable, {
      apply(target, thisArg, args) {
        const result = Reflect.apply(target, thisArg, args) as { proxy: object; revoke: () => void };
        proxyRealms.set(result.proxy, R);
        return result;
      },
    });
  }
  factory(implementations, H, R);
  if (context !== undefined) {
    R.materializeAll();
  }
  if (!cacheWritten) {
    writeCache();
  }
  return R;
};

export const isInstance = (iface: number, candidate: number): boolean => candidate >= iface && candidate < END[iface];
