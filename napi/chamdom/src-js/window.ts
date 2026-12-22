import { type Blob as HostBlob, Buffer } from 'node:buffer';
import { IFACE } from './generated/ids';
import { decode, decodeWithEncoding, sniffHtmlEncoding, streamingEncoding, textDecoder, toBytes } from './encoding';
import { openElementsParsedInDocument } from './impl/dialog';
import {
  baseURL,
  documentState,
  fontSet,
  originOf,
  parseURL,
  registerDocument,
  syncDocumentBase,
} from './impl/document';
import { getAttributeValue } from './impl/element';
import { asciiLowercase } from './impl/node';
import { fire, noteRealmOpened, noteRealmClosed, trackRejections } from './impl/events';
import { metrics } from './impl/geometry';
import { noteResize, now, paintTimes, scheduleRendering } from './impl/rendering';
import { createObjectURL, resolveObjectURL, revokeObjectURL } from './impl/file';
import { hooks } from './impl/hooks';
import { releaseRealm } from './impl';
import { appendParserError } from './impl/parsing';
import {
  closeWindow,
  consumeUserActivation,
  hasTransientActivation,
  installNamedProperties,
  windowObject,
  newRuntime,
  percentDecodeText,
  scheduleInitialLoad,
} from './impl/window';
import {
  NamespaceCode,
  NodeField,
  NodeFlag,
  NodeType,
  binding,
  elementLocalName,
  framesVersion,
  namespaceOf,
  read,
} from './native';
import { forEachDescendant, kindOf, parentOf, topRealm } from './impl/tree';
import { isBeingRendered } from './impl/html';
import { WindowImpl, EventTargetStateImpl } from './objects';
import { Platform, create, registerProxy } from './platform';
import { createRealm } from './realm';
import { buffered, cancelBody, createCookieStore, fetchWithModes, readBody, resourceHeader } from './redirects';
import { onNodesFreed } from './impl/release';
import { documentRealm, ownerDocumentOf, registerRealmCleanup, setDocumentRealm, wrap } from './wrap';
import {
  consumingPreloads,
  delayLoad,
  documentOrigin,
  feedParser,
  isActive,
  loadDocument,
  runScript,
  startParser,
  syncResources,
  whenLoaded,
} from './loader';
import { decodeDataUrl, fetchFromMarkup, fetchGlobals } from './impl/fetch';
import { deferUntilVisible, isLazy, scriptingEnabled, svgNatural } from './impl/image';
import { applyCallable, isCallable, protoMethod } from './schemas';
import type { Callable, WindowState } from './types/common';
import type { FormRequest } from './types/html';
import type { ResourceBody, ResourceFetcher } from './types/network';
import type { EmbeddedResource, Embedding, FrameNavigation, Realm, WindowOptions } from './types/realm';

const JS_GLOBALS = [
  'Object',
  'Function',
  'Array',
  'Number',
  'parseFloat',
  'parseInt',
  'Infinity',
  'NaN',
  'undefined',
  'Boolean',
  'String',
  'Symbol',
  'Date',
  'Promise',
  'RegExp',
  'Error',
  'AggregateError',
  'EvalError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'TypeError',
  'URIError',
  'JSON',
  'Math',
  'Intl',
  'ArrayBuffer',
  'Atomics',
  'Uint8Array',
  'Int8Array',
  'Uint16Array',
  'Int16Array',
  'Uint32Array',
  'Int32Array',
  'BigUint64Array',
  'BigInt64Array',
  'Uint8ClampedArray',
  'Float32Array',
  'Float64Array',
  'Float16Array',
  'DataView',
  'Map',
  'BigInt',
  'Set',
  'Iterator',
  'WeakMap',
  'WeakSet',
  'Proxy',
  'Reflect',
  'FinalizationRegistry',
  'WeakRef',
  'decodeURI',
  'decodeURIComponent',
  'encodeURI',
  'encodeURIComponent',
  'escape',
  'unescape',
  'eval',
  'isFinite',
  'isNaN',
  'Temporal',
  'SuppressedError',
  'DisposableStack',
  'AsyncDisposableStack',
  'SharedArrayBuffer',
  'WebAssembly',
];

const XML_TYPES = /^(application|text)\/([a-z0-9.+-]*\+)?xml$|^image\/svg\+xml$/i;

const JS_GLOBAL_DESCRIPTORS: PropertyDescriptorMap = {};
for (const name of JS_GLOBALS) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
  if (descriptor !== undefined) {
    JS_GLOBAL_DESCRIPTORS[name] = descriptor;
  }
}

const frameAllowsScripts = (element: number): boolean => {
  const sandbox = elementLocalName(element) === 'iframe' ? getAttributeValue(element, 'sandbox') : null;
  return (
    (sandbox === null ||
      asciiLowercase(sandbox)
        .split(/[\t\n\f\r ]+/)
        .includes('allow-scripts')) &&
    scriptingEnabled(element)
  );
};

const blobResources =
  (fetchResource: ResourceFetcher): ResourceFetcher =>
  (url, element, signal, request) => {
    if (!url.startsWith('blob:')) {
      return fetchResource(url, element, signal, request);
    }
    const blob = resolveObjectURL(url);
    return blob === undefined
      ? Promise.resolve(null)
      : blob.arrayBuffer().then((buffer) => ({ body: new Uint8Array(buffer), contentType: blob.type }));
  };

const paintTimingToken = Symbol('paint timing');

class PerformancePaintTiming {
  readonly #name: string;
  readonly #startTime: number;

  constructor(token: symbol, name: string, startTime: number) {
    if (token !== paintTimingToken) {
      throw new TypeError('Illegal constructor');
    }
    this.#name = name;
    this.#startTime = startTime;
  }

  get name(): string {
    return this.#name;
  }

  get entryType(): string {
    return 'paint';
  }

  get startTime(): number {
    return this.#startTime;
  }

  get duration(): number {
    return 0;
  }

  toJSON(): object {
    return { name: this.#name, entryType: 'paint', startTime: this.#startTime, duration: 0 };
  }
}

const paintEntries = (R: Realm, name?: string): PerformancePaintTiming[] => {
  const time = paintTimes(R);
  return time === undefined
    ? []
    : ['first-paint', 'first-contentful-paint']
        .filter((entry) => name === undefined || entry === name)
        .map((entry) => new PerformancePaintTiming(paintTimingToken, entry, time));
};

const realmPerformance = (R: Realm): Performance =>
  new Proxy(performance, {
    get(target, key) {
      if (key === 'now') {
        return () => now(R);
      }
      if (key === 'timeOrigin') {
        return R.timeOrigin;
      }
      if (key === 'getEntriesByType') {
        return (type: string) => (type === 'paint' ? paintEntries(R) : target.getEntriesByType(type));
      }
      if (key === 'getEntriesByName') {
        return (name: string, type?: string) =>
          type === 'paint'
            ? paintEntries(R, name)
            : [...target.getEntriesByName(name, type), ...(type === undefined ? paintEntries(R, name) : [])];
      }
      if (key === 'getEntries') {
        return () => [...target.getEntries(), ...paintEntries(R)];
      }
      const value: unknown = Reflect.get(target, key, target);
      return isCallable(value) ? (applyCallable(bindMethod, value, [target]) as Callable) : value;
    },
  });

const realmURL = (R: Realm): typeof URL => {
  return class URL extends globalThis.URL {
    static override createObjectURL(object: Blob): string {
      const { origin, url } = documentState(R.document);
      return createObjectURL(R, origin ?? new globalThis.URL(url).origin, object);
    }

    static override revokeObjectURL(url: string): void {
      revokeObjectURL(String(url));
    }
  };
};

const DEFAULT_USER_AGENT = `Mozilla/5.0 (${process.platform}) AppleWebKit/537.36 (KHTML, like Gecko) chamdom/0.1.6`;

hooks.registerRealm = (document, R) => {
  if (documentRealm(document) === undefined) {
    setDocumentRealm(document, R);
  }
};

const realmTextEncoder = (R: Realm): typeof TextEncoder => {
  return class TextEncoder extends globalThis.TextEncoder {
    override encode(input?: string): Uint8Array<ArrayBuffer> {
      const bytes = super.encode(input);
      const result = new R.intrinsics.Uint8Array(bytes.length);
      result.set(bytes);
      return result;
    }
  };
};

const hideVisualApis = (global: Record<PropertyKey, unknown>): void => {
  const document = global.document as object;
  Object.defineProperty(document, 'hidden', { get: () => true, configurable: true });
  Object.defineProperty(document, 'visibilityState', { get: () => 'prerender', configurable: true });
  for (const name of ['requestAnimationFrame', 'cancelAnimationFrame']) {
    Object.defineProperty(global, name, { value: undefined, writable: true, configurable: true, enumerable: false });
  }
};

export const defineLazy = (target: object, name: string, get: () => unknown): void => {
  Object.defineProperty(target, name, {
    get() {
      const value = get();
      Object.defineProperty(target, name, { value, writable: true, enumerable: false, configurable: true });
      return value;
    },
    set(value: unknown) {
      Object.defineProperty(target, name, { value, writable: true, enumerable: false, configurable: true });
    },
    enumerable: false,
    configurable: true,
  });
};

export const createWindow = (
  options: WindowOptions = {},
): Window & typeof globalThis & { [Symbol.dispose](): void } => {
  const window = openWindow(options, undefined);
  hooks.reconcileFrames();
  return window;
};

const attachAbortSignal = (R: Realm, windowImpl: WindowImpl, state: WindowState, signal: AbortSignal): void => {
  const ref = new WeakRef(windowImpl);
  const onAbort = (): void => {
    const target = ref.deref();
    if (target !== undefined) {
      closeChamdomWindow(target);
    }
  };
  const detach = (): void => signal.removeEventListener('abort', onAbort);
  signal.addEventListener('abort', onAbort, { once: true });
  state.abortCleanup = detach;
  registerRealmCleanup(R, detach);
};

const frameSandbox = (element: number): string[] | undefined => {
  const sandbox = elementLocalName(element) === 'iframe' ? getAttributeValue(element, 'sandbox') : null;
  const own = sandbox === null ? undefined : asciiLowercase(sandbox).split(/[\t\n\f\r ]+/);
  const inherited = documentState(ownerDocumentOf(element)).sandbox;
  return inherited === undefined ? own : (own?.filter((token) => inherited.includes(token)) ?? inherited);
};

const releaseActiveRealm =
  (token: { closed: boolean }): (() => void) =>
  () =>
    noteRealmClosed(token);

const openWindow = (
  options: WindowOptions,
  frame: Realm['frame'],
  fireLoad = true,
  pinned = true,
): Window & typeof globalThis & { [Symbol.dispose](): void } => {
  const isolated = frame !== undefined || options.isolated === true || options.runScripts === true;
  const url = new URL(options.url ?? 'about:blank').href;
  const R = createRealm(isolated);
  const activeToken = noteRealmOpened();
  R.activeToken = activeToken;
  registerRealmCleanup(R, releaseActiveRealm(activeToken));
  R.fonts = frame === undefined ? options.fonts : frame.parent.fonts;
  fontSet(R.fonts);
  const runScripts = options.runScripts === true;
  const locations = options.locations === true && frame === undefined;
  const streaming = (runScripts || locations) && frame === undefined;
  const contentType = (options.contentType ?? 'text/html').split(';')[0].trim().toLowerCase();
  const xml = XML_TYPES.test(contentType);
  const bytes = toBytes(options.html);
  let document: number;
  let encoding = 'UTF-8';
  let streamingHtml = '';
  if (xml) {
    const decoded =
      bytes === undefined
        ? { text: typeof options.html === 'string' ? options.html : '', encoding: 'UTF-8' }
        : decode(bytes, options.contentType ?? '', true);
    encoding = decoded.encoding;
    const parsed = binding.parseXml(decoded.text);
    if (typeof parsed !== 'number') {
      throw new SyntaxError(`XML parsing error: ${parsed}`);
    }
    document = parsed;
  } else if (streaming) {
    if (bytes === undefined) {
      streamingHtml = typeof options.html === 'string' ? options.html : '';
    } else {
      const decoded = decode(bytes, options.contentType ?? '', false);
      streamingHtml = decoded.text;
      encoding = decoded.encoding;
    }
    document = binding.createDocument(false);
  } else if (bytes !== undefined) {
    encoding = sniffHtmlEncoding(bytes, options.contentType ?? '');
    document =
      encoding === 'UTF-8'
        ? binding.parseHtmlBytes(bytes, false)
        : binding.parseHtml(decodeWithEncoding(bytes, encoding), false);
  } else {
    document = binding.parseHtml(typeof options.html === 'string' ? options.html : '', false);
  }
  binding.setScripting(document, runScripts && (frame === undefined || frameAllowsScripts(frame.element)));
  binding.setDeclarativeShadowRoots(document, true);
  if (streaming && !xml) {
    startParser(document, streamingHtml, runScripts, locations);
  } else if (!xml) {
    hooks.registerParsedShadowRoots(document);
  }
  registerDocument(
    R,
    document,
    {
      url,
      contentType,
      encoding,
      readyState: 'complete',
      browsingContext: pinned,
      referrer: options.referrer ?? '',
    },
    xml ? IFACE.XMLDocument : undefined,
  );
  documentState(document).browsingContext = true;
  if (frame !== undefined) {
    documentState(document).sandbox = frameSandbox(frame.element);
  }
  R.document = document;
  const width = options.width ?? 1024;
  const height = options.height ?? 768;
  const [screenWidth, screenHeight] = frame === undefined ? [width, height] : screenSize(frame.parent);
  binding.setViewport(document, width, height, screenWidth, screenHeight);
  R.notImplemented = options.onNotImplemented;
  R.runScripts = runScripts;
  R.loadResource = options.loadResource;
  R.loadBinary = options.loadBinary;
  R.fetcher = options.fetchResource;
  if (options.fetchResource !== undefined) {
    R.fetchStream = fetchWithModes(blobResources(options.fetchResource), () => documentOrigin(R.document));
    R.fetchResource = consumingPreloads(R, buffered(R.fetchStream));
  }
  R.fetchNetwork = options.fetchNetwork;
  R.openSocket = options.openSocket;
  R.loadSubresources = options.loadSubresources !== false;
  R.allowFileUrls = options.allowFileUrls;
  R.storageQuota = options.storageQuota ?? 5_000_000;
  R.visual = options.visual !== false;
  R.layout = options.layout !== false;
  R.cookies = options.cookies ?? createCookieStore();
  R.onError = options.onError;
  R.onCSSError = options.onCSSError;
  R.urlOnlyNavigation = options.urlOnlyNavigation === true;
  R.frame = frame;
  realmOptions.set(R, options);
  frame?.parent.children.push(R);
  const state: WindowState = {
    realm: R,
    document,
    currentEvent: undefined,
    closed: false,
    name: '',
    runtime: newRuntime(url, options.userAgent ?? DEFAULT_USER_AGENT, options.width ?? 1024, options.height ?? 768),
    global: undefined,
  };
  const windowImpl = Platform.unwrap(create(R, IFACE.Window, WindowImpl, [state])) as WindowImpl;
  const global = (R.context ?? windowImpl) as Record<PropertyKey, unknown>;
  if (R.context !== undefined) {
    registerProxy(global, windowImpl);
    Object.setPrototypeOf(global, R.classes[IFACE.Window].prototype);
  }
  state.global = global;
  R.global = global;
  R.window = windowImpl;
  if (R.context !== undefined) {
    trackRejections();
  }
  if (!streaming && !xml) {
    openElementsParsedInDocument(document);
  }
  installNamedProperties(R);
  // HACK: switches the global to dictionary properties before it gets a thousand members, as the generated
  // interfaces do for prototypes; V8 would otherwise copy its property table for each one.
  const dictionaryKey = Symbol('dictionary');
  global[dictionaryKey] = 0;
  delete global[dictionaryKey];
  for (const [name, value] of Object.entries(R.exposed)) {
    Object.defineProperty(global, name, { value, writable: true, enumerable: false, configurable: true });
  }
  if (R.context === undefined) {
    for (const [name, get] of Object.entries(R.lazyExposed)) {
      if (!(name in R.exposed)) {
        defineLazy(global, name, get);
      }
    }
    defineLazy(global, 'HTMLDocument', () => R.classes[IFACE.Document] ?? R.ensureClass(IFACE.Document));
  }
  if (R.globalDescriptors !== undefined) {
    Object.defineProperties(global, Object.getOwnPropertyDescriptors(R.globalDescriptors));
  }
  const unforgeable = R.unforgeable[IFACE.Window];
  if (unforgeable !== undefined && R.context !== undefined) {
    Object.defineProperties(global, Object.getOwnPropertyDescriptors(unforgeable));
  }
  const extras: Record<string, unknown> = {
    console: options.console ?? console,
    performance: realmPerformance(R),
    PerformancePaintTiming,
    URL: realmURL(R),
    URLSearchParams,
    TextEncoder: realmTextEncoder(R),
    TextDecoder,
    TextEncoderStream,
    TextDecoderStream,
    ReadableStream,
    WritableStream,
    TransformStream,
    crypto: globalThis.crypto,
    ...fetchGlobals(R),
  };
  if (R.context !== undefined) {
    extras.HTMLDocument = R.exposed.Document;
  } else {
    Object.defineProperties(global, JS_GLOBAL_DESCRIPTORS);
    Object.defineProperty(global, 'globalThis', {
      value: global,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  }
  for (const [name, value] of Object.entries(extras)) {
    Object.defineProperty(global, name, { value, writable: true, enumerable: false, configurable: true });
  }
  defineLazy(global, 'Headers', () => Headers);
  if (!R.visual) {
    hideVisualApis(global);
  }
  const window = global as unknown as Window & typeof globalThis & { [Symbol.dispose](): void };
  Object.defineProperty(global, Symbol.dispose, {
    value: () => closeChamdomWindow(window),
    writable: true,
    enumerable: false,
    configurable: true,
  });
  options.beforeLoad?.(window);
  if (frame === undefined && options.signal !== undefined) {
    if (options.signal.aborted) {
      closeWindow(state);
      scheduleRelease(state);
      return window;
    }
    attachAbortSignal(R, windowImpl, state, options.signal);
  }
  if (streaming) {
    loadDocument(R);
  } else if (frame === undefined) {
    syncResources();
    if (!fireLoad) {
      return window;
    }
    if (R.fetchResource === undefined) {
      scheduleInitialLoad(R, document);
    } else {
      const release = delayLoad(document);
      whenLoaded(document, () => scheduleInitialLoad(R, document));
      hooks.setTimeout(R, release, 0);
    }
  }
  return window;
};

const frames = new Map<number, WeakRef<Realm>>();
let seenFrames = -1;

const frameRealm = (element: number): Realm | undefined => {
  const ref = frames.get(element);
  if (ref === undefined) {
    return undefined;
  }
  const realm = ref.deref();
  if (realm === undefined) {
    frames.delete(element);
  }
  return realm;
};

const liveFrames = (): [number, Realm][] => {
  const entries: [number, Realm][] = [];
  for (const [element, ref] of frames) {
    const realm = ref.deref();
    if (realm === undefined) {
      frames.delete(element);
      continue;
    }
    entries.push([element, realm]);
  }
  return entries;
};

const windowOf = (R: Realm): WindowState => EventTargetStateImpl.state(R.window!);

const realmOptions = new WeakMap<Realm, WindowOptions>();

const INHERITED = [
  'loadResource',
  'loadBinary',
  'fetchResource',
  'fetchNetwork',
  'openSocket',
  'loadSubresources',
  'allowFileUrls',
  'storageQuota',
  'onError',
  'onCSSError',
  'onNotImplemented',
  'visual',
  'fonts',
] as const;

const childOptions = (R: Realm, options: WindowOptions): WindowOptions => {
  const parent = realmOptions.get(R)!;
  return {
    ...(Object.fromEntries(INHERITED.map((key) => [key, parent[key]])) as WindowOptions),
    cookies: R.cookies,
    userAgent: (windowOf(R).runtime as { userAgent: string }).userAgent,
    console: Reflect.get(R.global, 'console') as Console,
    ...options,
  };
};

const referrerFor = (source: number, target: string): string => {
  const referrer = new URL(documentState(source).url);
  if (referrer.protocol === 'about:' || referrer.protocol === 'blob:' || referrer.protocol === 'data:') {
    return '';
  }
  referrer.username = '';
  referrer.password = '';
  referrer.hash = '';
  const url = new URL(target);
  if (url.protocol === 'about:' || url.origin === referrer.origin) {
    return referrer.href;
  }
  return referrer.protocol === 'https:' && url.protocol !== 'https:' ? '' : `${referrer.origin}/`;
};

const navigateStreaming = async (
  R: Realm,
  url: string,
  body: AsyncIterable<Uint8Array>,
  contentType: string,
  navigation: FrameNavigation,
): Promise<void> => {
  const host = (R.frame ?? R.auxiliary)!;
  const generation = host.navigation;
  const current = (): boolean => host.navigation === generation && !windowOf(R).closed;
  const iterator = body[Symbol.asyncIterator]();
  const read = (): Promise<Uint8Array | null> =>
    iterator.next().then(
      (step) => (step.done === true ? null : step.value),
      () => null,
    );
  const stop = (): void => {
    iterator.return?.()?.catch(() => {});
  };
  const html = contentType.split(';')[0].trim().toLowerCase() === 'text/html';
  const chunks: Uint8Array[] = [];
  let length = 0;
  let finished = false;
  const gather = async (limit: number): Promise<void> => {
    while (!finished && length < limit) {
      const chunk = await read();
      finished = chunk === null;
      if (chunk !== null) {
        chunks.push(chunk);
        length += chunk.length;
      }
    }
  };
  await gather(html ? 1024 : Infinity);
  if (!current()) {
    stop();
    return;
  }
  const encoding = finished ? undefined : streamingEncoding(Buffer.concat(chunks), contentType);
  if (encoding === undefined) {
    await gather(Infinity);
    if (current()) {
      navigateFrame(R, url, Buffer.concat(chunks), contentType, navigation);
    }
    return;
  }
  const decoder = textDecoder(encoding);
  navigateFrame(R, url, decoder.decode(Buffer.concat(chunks), { stream: true }), contentType, {
    ...navigation,
    encoding,
  });
  const document = R.document;
  for (;;) {
    const chunk = await read();
    const text = chunk === null ? decoder.decode() : decoder.decode(chunk, { stream: true });
    if (R.document !== document || !feedParser(R, document, text, chunk === null)) {
      stop();
      return;
    }
    if (chunk === null) {
      return;
    }
  }
};

const navigateFrame = (
  R: Realm,
  url: string,
  body: string | ResourceBody,
  contentType = frameContentType(url),
  navigation: FrameNavigation = {},
): void => {
  if (windowOf(R).closed) {
    return;
  }
  if (typeof body !== 'string' && !(body instanceof Uint8Array)) {
    navigateStreaming(R, url, body as AsyncIterable<Uint8Array>, contentType, navigation);
    return;
  }
  const element = R.frame?.element ?? 0;
  const source = element === 0 ? R.auxiliary!.creator : ownerDocumentOf(element);
  const parent = documentState(source);
  const sandboxFlags = element === 0 ? R.auxiliary!.sandbox : frameSandbox(element);
  const inherits = url === 'about:srcdoc' || /^about:blank(?:[?#]|$)/.test(url);
  const origin = new URL(url).origin;
  const { text: html, encoding } =
    typeof body === 'string'
      ? { text: body, encoding: navigation.encoding ?? 'UTF-8' }
      : decode(
          body,
          contentType,
          XML_TYPES.test(contentType),
          origin !== 'null' && origin === new URL(parent.url).origin ? parent.encoding : undefined,
        );
  const essence = contentType.split(';')[0].trim().toLowerCase();
  const plain = essence.startsWith('text/') && essence !== 'text/html' && !XML_TYPES.test(essence);
  const media = /^(image|video|audio)\//.test(essence) && !XML_TYPES.test(essence);
  const parsed = XML_TYPES.test(contentType) ? binding.parseXml(html) : undefined;
  const xml = parsed !== undefined;
  const document = typeof parsed === 'number' ? parsed : binding.createDocument(xml);
  registerDocument(
    R,
    document,
    {
      url,
      contentType: xml ? contentType : plain || media ? essence : 'text/html',
      encoding,
      readyState: 'loading',
      browsingContext: true,
      referrer: referrerFor(navigation.initiator ?? source, url),
      aboutBaseURL: baseURL(source),
      sandbox: sandboxFlags,
      origin:
        sandboxFlags !== undefined && !sandboxFlags.includes('allow-same-origin')
          ? 'about:blank'
          : inherits
            ? originOf(navigation.initiator ?? source)
            : undefined,
    },
    xml ? IFACE.XMLDocument : undefined,
  );
  R.document = document;
  R.runScripts =
    (R.frame?.parent.runScripts ?? R.auxiliary!.runScripts) &&
    (sandboxFlags === undefined || sandboxFlags.includes('allow-scripts'));
  windowOf(R).document = document;
  const scripting = R.runScripts && (element === 0 || frameAllowsScripts(element));
  binding.setScripting(document, scripting);
  binding.setDeclarativeShadowRoots(document, true);
  if (element === 0) {
    const runtime = windowOf(R).runtime as { innerWidth: number; innerHeight: number };
    binding.setViewport(document, runtime.innerWidth, runtime.innerHeight, ...screenSize(R));
  } else if (isEmbedding(element)) {
    const natural = essence === 'image/svg+xml' && typeof body !== 'string' ? svgNatural(body) : null;
    binding.setImageSize(element, [
      natural?.width ?? Number.NaN,
      natural?.height ?? Number.NaN,
      natural?.ratio ?? Number.NaN,
    ]);
  }
  if (element !== 0) {
    resizeFrame(R);
  }
  if (typeof parsed === 'string') {
    appendParserError(R, document, parsed);
  }
  if (navigation.refresh !== undefined) {
    hooks.declarativeRefresh(document, navigation.refresh, false);
  }
  if (!xml) {
    const source = url.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
    startParser(
      document,
      plain
        ? `<pre>\n${html.replaceAll('&', '&amp;').replaceAll('<', '&lt;')}</pre>`
        : media
          ? essence.startsWith('image/')
            ? `<body style="margin: 0px"><img src="${source}"></body>`
            : `<body><video controls autoplay name="media"><source src="${source}" type="${essence}"></video></body>`
          : html,
      scripting,
      false,
      navigation.encoding === undefined,
    );
  }
  loadDocument(R);
};

const FRAME_TYPES: Record<string, string> = {
  xml: 'application/xml',
  xhtml: 'application/xhtml+xml',
  xht: 'application/xhtml+xml',
  svg: 'image/svg+xml',
};

const frameContentType = (url: string): string => {
  if (url.startsWith('about:')) {
    return 'text/html';
  }
  const path = new URL(url).pathname;
  return FRAME_TYPES[path.slice(path.lastIndexOf('.') + 1).toLowerCase()] ?? 'text/html';
};

const resizeFrame = (R: Realm, notify = false): void => {
  const element = R.frame!.element;
  const box = metrics(element);
  const width =
    box === null
      ? frameSize(element, 'width', 300)
      : box.width - box.border[1] - box.border[3] - box.padding[1] - box.padding[3];
  const height =
    box === null
      ? frameSize(element, 'height', 150)
      : box.height - box.border[0] - box.border[2] - box.padding[0] - box.padding[2];
  const runtime = windowOf(R).runtime as { innerWidth: number; innerHeight: number };
  binding.setViewport(R.document, width, height, ...screenSize(R.frame!.parent));
  if (runtime.innerWidth !== width || runtime.innerHeight !== height) {
    runtime.innerWidth = width;
    runtime.innerHeight = height;
    if (notify) {
      noteResize(R);
    } else {
      scheduleRendering(R);
    }
    for (const [, child] of liveFrames()) {
      if (child.frame!.parent === R && !windowOf(child).closed) {
        resizeFrame(child, notify);
      }
    }
  }
};

const documentBlobs = new WeakMap<object, HostBlob>();

const blobEntry = (R: Realm, url: URL): HostBlob | undefined => {
  if (url.protocol !== 'blob:') {
    return undefined;
  }
  const state = documentState(R.document);
  return resolveObjectURL(url.href) ?? (state.url === url.href ? documentBlobs.get(state) : undefined);
};

const loadFrame = (
  R: Realm,
  url: URL,
  request: FormRequest | undefined,
  initiator?: number,
  entry = blobEntry(R, url),
): void => {
  const frame = (R.frame ?? R.auxiliary)!;
  const element = R.frame?.element ?? 0;
  const failed = (): void => {
    if (R.frame !== undefined) {
      fire(R.frame.parent, wrap(element)!, 'error');
    }
  };
  const navigation = (frame.navigation = (frame.navigation ?? 0) + 1);
  const current = (): boolean => frame.navigation === navigation;
  if (!/^about:blank(?:[?#]|$)/.test(documentState(R.document).url)) {
    fire(R, R.global, 'beforeunload', { cancelable: true }, IFACE.BeforeUnloadEvent);
  }
  if (url.protocol === 'data:') {
    const decoded = decodeDataUrl(url.href);
    navigateFrame(R, url.href, decoded?.bytes ?? '', decoded?.type, { initiator });
    return;
  }
  if (entry !== undefined && request === undefined) {
    entry.arrayBuffer().then((buffer) => {
      if (current()) {
        navigateFrame(R, url.href, new Uint8Array(buffer), entry.type === '' ? undefined : entry.type, { initiator });
        documentBlobs.set(documentState(R.document), entry);
      }
    });
    return;
  }
  if (request !== undefined) {
    const source = initiator ?? (element === 0 ? R.auxiliary!.creator : ownerDocumentOf(element));
    const signal = R.requests.signal;
    fetchFromMarkup(
      R,
      url.href,
      element === 0 ? null : wrap(element),
      {
        headers: { 'content-type': request.contentType },
        method: 'POST',
        body: request.body,
        mode: 'navigate',
        credentials: 'include',
        origin: documentOrigin(source),
      },
      signal,
    ).then(
      (result) => {
        if (result === null || signal.aborted || !current()) {
          if (result !== null) {
            cancelBody(result.body);
          } else if (!signal.aborted) {
            failed();
          }
          return;
        }
        const final = result.urls?.at(-1) ?? url.href;
        navigateFrame(R, final, result.body, resourceHeader(result, 'content-type') ?? frameContentType(final), {
          initiator,
        });
      },
      () => signal.aborted || failed(),
    );
    return;
  }
  if (R.fetchResource === undefined) {
    navigateFrame(R, url.href, R.loadBinary?.(url.href) ?? R.loadResource?.(url.href) ?? '', undefined, { initiator });
    return;
  }
  const signal = R.requests.signal;
  R.fetchStream!(url.href, element === 0 ? null : wrap(element), signal, { headers: {}, mode: 'navigate' }).then(
    (result) => {
      if (signal.aborted || !current()) {
        if (result !== null) {
          cancelBody(result.body);
        }
        return;
      }
      if (/^[\t ]*attachment/i.test(resourceHeader(result, 'content-disposition') ?? '')) {
        if (documentState(R.document).sandbox?.includes('allow-downloads') === false) {
          cancelBody(result!.body);
        } else {
          readBody(result!.body).catch(() => {});
        }
        frame.release?.();
        return;
      }
      const final = result?.urls?.at(-1) ?? url.href;
      navigateFrame(R, final, result?.body ?? '', result?.contentType ?? frameContentType(final), {
        initiator,
        refresh: resourceHeader(result, 'refresh'),
      });
    },
    () => {
      if (!signal.aborted) {
        failed();
      }
      frame.release?.();
    },
  );
};

const isWhitespace = (character: string | undefined): boolean =>
  character !== undefined && '\t\n\f\r '.includes(character);

const parseRefresh = (document: number, input: string): { seconds: number; url: string } | null => {
  let position = 0;
  const skipWhitespace = (): void => {
    while (isWhitespace(input[position])) {
      position++;
    }
  };
  const consume = (lower: string): boolean => {
    if (input[position] === lower || input[position] === lower.toUpperCase()) {
      position++;
      return true;
    }
    return false;
  };
  skipWhitespace();
  const time = /^\d*/.exec(input.slice(position))![0];
  position += time.length;
  if (time === '' && input[position] !== '.') {
    return null;
  }
  position += /^[\d.]*/.exec(input.slice(position))![0].length;
  if (position < input.length) {
    if (!isWhitespace(input[position]) && input[position] !== ';' && input[position] !== ',') {
      return null;
    }
    skipWhitespace();
    if (input[position] === ';' || input[position] === ',') {
      position++;
    }
    skipWhitespace();
  }
  let url = documentState(document).url;
  if (position < input.length) {
    let urlString = input.slice(position);
    const keyed = (): boolean => {
      if (!consume('u')) {
        return true;
      }
      if (!consume('r') || !consume('l')) {
        return false;
      }
      skipWhitespace();
      return consume('=');
    };
    if (keyed()) {
      skipWhitespace();
      const quote = input[position] === "'" || input[position] === '"' ? input[position++] : '';
      urlString = input.slice(position);
      if (quote !== '' && urlString.includes(quote)) {
        urlString = urlString.slice(0, urlString.indexOf(quote));
      }
    }
    const parsed = parseURL(document, urlString);
    if (parsed === null) {
      return null;
    }
    url = parsed.href;
  }
  return { seconds: time === '' ? 0 : Number.parseInt(time, 10), url };
};

hooks.declarativeRefresh = (document, input, meta) => {
  const state = documentState(document);
  const R = documentRealm(document);
  if (state.willRefresh === true || !isActive(R, document)) {
    return;
  }
  const refresh = parseRefresh(document, input);
  if (refresh === null) {
    return;
  }
  state.willRefresh = true;
  const frame = R.frame;
  if (frame === undefined) {
    R.notImplemented?.(`navigation to ${refresh.url}`);
    return;
  }
  const delay = refresh.seconds * 1000;
  const navigate = (): void => {
    if (isActive(R, document) && !(meta && state.sandbox !== undefined && !state.sandbox.includes('allow-scripts'))) {
      loadFrame(R, new URL(refresh.url), undefined, document);
    }
  };
  const afterLoad = (): void => {
    const completed = state.completed ?? (state.readyState === 'complete' ? 0 : undefined);
    if (completed === undefined) {
      (state.afterCompleted ??= []).push(afterLoad);
    } else {
      hooks.setTimeout(R, navigate, Math.max(0, completed + delay - performance.now()));
    }
  };
  hooks.setTimeout(R, afterLoad, meta ? delay : 0);
};

const isAncestorRealm = (ancestor: Realm, R: Realm): boolean => {
  for (let current = R.frame?.parent; current !== undefined; current = current.frame?.parent) {
    if (current === ancestor) {
      return true;
    }
  }
  return false;
};

hooks.allowedToNavigate = (source, target) => {
  const flags = documentState(source.document).sandbox;
  if (flags === undefined || source === target || isAncestorRealm(source, target)) {
    return true;
  }
  if (target.frame === undefined && isAncestorRealm(target, source)) {
    return (
      flags.includes('allow-top-navigation') ||
      (flags.includes('allow-top-navigation-by-user-activation') && hasTransientActivation(source))
    );
  }
  return target.auxiliary?.navigator === source;
};

const chooseNavigable = (R: Realm, target: string): Realm | null => {
  const name = target.toLowerCase();
  if (name === '' || name === '_self') {
    return R;
  }
  if (name === '_parent') {
    return R.frame?.parent ?? R;
  }
  if (name === '_top') {
    return topRealm(R);
  }
  if (name === '_blank') {
    return null;
  }
  const top = topRealm(R);
  for (const [, child] of liveFrames()) {
    if (!windowOf(child).closed && windowOf(child).name === target && topRealm(child) === top) {
      return child;
    }
  }
  for (const ref of auxiliaries) {
    const popup = ref.deref();
    if (popup === undefined || windowOf(popup).closed) {
      auxiliaries.delete(ref);
    } else if (windowOf(popup).name === target && openerRoot(popup) === openerRoot(R)) {
      return popup;
    }
  }
  return null;
};

const openerRoot = (R: Realm): Realm => {
  const top = topRealm(R);
  return top.auxiliary === undefined ? top : openerRoot(top.auxiliary.navigator);
};

const auxiliaries = new Set<WeakRef<Realm>>();

const removeAuxiliary = (R: Realm): void => {
  for (const ref of auxiliaries) {
    const popup = ref.deref();
    if (popup === undefined || popup === R) {
      auxiliaries.delete(ref);
    }
  }
};

const openAuxiliary = (R: Realm, target: string, noopener: boolean): Realm | null => {
  const flags = documentState(R.document).sandbox;
  if (flags !== undefined && !flags.includes('allow-popups')) {
    return null;
  }
  if (hasTransientActivation(R)) {
    consumeUserActivation(R);
  }
  const top = topRealm(R);
  const runtime = windowOf(top).runtime as { innerWidth: number; innerHeight: number; userAgent: string };
  const runScripts = top.auxiliary?.runScripts ?? top.runScripts;
  const window = openWindow(
    childOptions(R, {
      width: runtime.innerWidth,
      height: runtime.innerHeight,
      isolated: true,
      userAgent: runtime.userAgent,
    }),
    undefined,
    false,
  );
  const popup = EventTargetStateImpl.state(Platform.unwrap(window) as WindowImpl).realm;
  popup.runScripts = runScripts;
  const sandbox = flags?.includes('allow-popups-to-escape-sandbox') === false ? flags : undefined;
  popup.auxiliary = { creator: R.document, navigator: R, runScripts, sandbox };
  const state = windowOf(popup);
  state.name = target.toLowerCase() === '_blank' ? '' : target;
  state.opener = noopener ? null : R.global;
  Object.assign(documentState(popup.document), {
    referrer: documentState(R.document).url,
    aboutBaseURL: baseURL(R.document),
    origin: sandbox !== undefined && !sandbox.includes('allow-same-origin') ? 'about:blank' : originOf(R.document),
    sandbox,
  });
  syncDocumentBase(popup.document);
  top.children.push(popup);
  auxiliaries.add(new WeakRef(popup));
  return popup;
};

const navigateRealm = (R: Realm, navigable: Realm, url: string, request?: FormRequest): void => {
  const host = navigable.frame ?? navigable.auxiliary;
  if (host === undefined) {
    R.notImplemented?.('navigating a top-level window');
    return;
  }
  const parent = navigable.frame?.parent ?? navigable;
  if (url.startsWith('javascript:')) {
    const navigation = host.navigation;
    hooks.setTimeout(parent, () => navigateToJavaScriptURL(navigable, new URL(url), false, navigation), 0);
  } else if (parent.loadSubresources || url.startsWith('data:')) {
    host.release?.();
    loadFrame(navigable, new URL(url), request, R.document);
  }
};

const navigateNew = (R: Realm, target: string, url: string, noopener: boolean, request?: FormRequest): Realm | null => {
  const popup = openAuxiliary(R, target, noopener);
  if (popup !== null && url !== '' && !/^about:blank(?:[?#]|$)/.test(url)) {
    navigateRealm(R, popup, url, request);
  }
  return popup;
};

hooks.navigateForm = (document, target, url, request, noopener = false) => {
  const R = documentRealm(document);
  if (R === undefined || !isActive(R, document)) {
    return;
  }
  const navigable = chooseNavigable(R, target);
  if (navigable === null) {
    navigateNew(R, target, url, noopener, request);
  } else if (hooks.allowedToNavigate(R, navigable)) {
    navigateRealm(R, navigable, url, request);
  }
};

hooks.navigateDocument = (document, url) => {
  const R = documentRealm(document);
  if (isActive(R, document)) {
    navigateRealm(R, R, url);
  }
};

hooks.followHyperlink = (document, target, url, noopener) => {
  const R = documentRealm(document);
  if (!isActive(R, document)) {
    return;
  }
  const navigable = chooseNavigable(R, target);
  if (navigable === null) {
    navigateNew(R, target, url, noopener);
  } else if (hooks.allowedToNavigate(R, navigable)) {
    Reflect.set(Reflect.get(windowObject(navigable.window!), 'location') as object, 'href', url);
  }
};

const booleanFeature = (value: string | undefined): boolean => {
  if (value === undefined) {
    return false;
  }
  if (value === '' || value === 'yes' || value === 'true') {
    return true;
  }
  const number = Number.parseInt(value, 10);
  return Number.isFinite(number) && number !== 0;
};

hooks.openWindow = (R, url, target, features) => {
  const tokens = new Map<string, string>();
  for (const token of features.split(/[\t\n\f\r ,]+/)) {
    const [name, ...value] = token.split('=');
    if (name !== '') {
      tokens.set(asciiLowercase(name), value.join('=').trim().toLowerCase());
    }
  }
  const noopener = booleanFeature(tokens.get('noopener')) || booleanFeature(tokens.get('noreferrer'));
  const existing = chooseNavigable(R, target);
  if (existing !== null) {
    if (url !== '' && hooks.allowedToNavigate(R, existing)) {
      navigateRealm(R, existing, url);
    }
    return noopener ? null : existing.global;
  }
  const popup = navigateNew(R, target, url, noopener);
  return popup === null || noopener ? null : popup.global;
};

hooks.downloadHyperlink = (document, url) => {
  const R = documentRealm(document);
  const sandbox = documentState(document).sandbox;
  if (isActive(R, document) && (sandbox === undefined || sandbox.includes('allow-downloads'))) {
    R.fetchResource?.(url, null, R.requests.signal).catch(() => null);
  }
};

hooks.planFormNavigation = (document, target) => {
  const R = documentRealm(document);
  const frame = R === undefined ? undefined : chooseNavigable(R, target)?.frame;
  if (frame !== undefined) {
    frame.navigation = (frame.navigation ?? 0) + 1;
  }
};

const processFrameAttributes = (element: number, R: Realm, initial: boolean): void => {
  const parent = R.frame!.parent;
  const srcdoc = getAttributeValue(element, 'srcdoc');
  if (srcdoc !== null) {
    if (initial && !isLazy(element)) {
      delayParentLoad(R, element);
    }
    const load = (): void => navigateFrame(R, 'about:srcdoc', srcdoc);
    hooks.setTimeout(parent, () => deferUntilVisible(parent, element, load) || load(), 0);
    return;
  }
  const source = getAttributeValue(element, 'src');
  const url = source === null || source === '' ? null : parseURL(ownerDocumentOf(element), source);
  const withoutFragment = (href: string): string => href.split('#')[0];
  for (
    let ancestor: Realm | undefined = url?.protocol === 'about:' ? undefined : parent;
    url !== null && ancestor !== undefined;
    ancestor = ancestor.frame?.parent
  ) {
    if (withoutFragment(documentState(ancestor.document).url) === withoutFragment(url.href)) {
      return;
    }
  }
  if (url?.protocol === 'javascript:') {
    const release = initial && !isLazy(element) ? delayLoad(ownerDocumentOf(element)) : undefined;
    const navigation = R.frame!.navigation;
    hooks.setTimeout(
      parent,
      () => {
        if (deferUntilVisible(parent, element, () => navigateToJavaScriptURL(R, url, initial, navigation))) {
          release?.();
        } else {
          navigateToJavaScriptURL(R, url, initial, navigation, release);
        }
      },
      0,
    );
    return;
  }
  if (url === null || url.href === 'about:blank') {
    if (initial) {
      fire(parent, wrap(element)!, 'load');
    } else {
      hooks.setTimeout(parent, () => navigateFrame(R, 'about:blank', ''), 0);
    }
    return;
  }
  if (!parent.loadSubresources) {
    return;
  }
  const frame = R.frame!;
  frame.release?.();
  if (!isLazy(element)) {
    delayParentLoad(R, element);
  }
  const navigation = frame.navigation;
  const entry = url.protocol === 'blob:' ? resolveObjectURL(url.href) : undefined;
  const load = (): void => {
    if (frame.navigation === navigation) {
      loadFrame(R, url, undefined, undefined, entry);
    }
  };
  hooks.setTimeout(
    parent,
    () => {
      if (deferUntilVisible(parent, element, load)) {
        frame.release?.();
      } else {
        load();
      }
    },
    0,
  );
};

const delayParentLoad = (R: Realm, element: number): void => {
  const frame = R.frame!;
  frame.release?.();
  const release = delayLoad(ownerDocumentOf(element));
  frame.release = () => {
    frame.release = undefined;
    release();
  };
};

const navigateToJavaScriptURL = (
  R: Realm,
  url: URL,
  initial: boolean,
  navigation: number | undefined,
  release?: () => void,
): void => {
  const host = (R.frame ?? R.auxiliary)!;
  try {
    if (windowOf(R).closed || host.navigation !== navigation) {
      return;
    }
    const result =
      R.context === undefined || !R.runScripts
        ? undefined
        : runScript(R, percentDecodeText(url.href.slice('javascript:'.length)), url.href);
    if (typeof result === 'string' && !windowOf(R).closed && host.navigation === navigation) {
      navigateFrame(R, documentState(R.document).url, result, 'text/html');
    } else if (initial && !windowOf(R).closed && R.frame !== undefined) {
      fire(R.frame.parent, wrap(R.frame.element)!, 'load');
    }
  } finally {
    release?.();
  }
};

const screenSize = (R: Realm): [number, number] => {
  let top = R;
  while (top.frame !== undefined) {
    top = top.frame.parent;
  }
  const runtime = windowOf(top).runtime as { innerWidth: number; innerHeight: number };
  return [runtime.innerWidth, runtime.innerHeight];
};

const frameSize = (element: number, name: string, fallback: number): number => {
  const value = Number.parseInt(getAttributeValue(element, name) ?? '', 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

const MAX_FRAMES = 1000;

const openFrame = (parent: Realm, element: number): Realm | undefined => {
  const top = topRealm(parent);
  if (liveFrames().filter(([, child]) => topRealm(child) === top).length >= MAX_FRAMES) {
    return undefined;
  }
  const window = openWindow(
    childOptions(parent, {
      width: frameSize(element, 'width', 300),
      height: frameSize(element, 'height', 150),
      runScripts: parent.runScripts,
    }),
    { element, parent },
  );
  const R = EventTargetStateImpl.state(Platform.unwrap(window) as WindowImpl).realm;
  windowOf(R).name = getAttributeValue(element, 'name') ?? '';
  const creator = ownerDocumentOf(element);
  Object.assign(documentState(R.document), {
    referrer: documentState(creator).url,
    aboutBaseURL: baseURL(creator),
    origin: originOf(creator),
  });
  syncDocumentBase(R.document);
  return R;
};

const frameList = (R: Realm): Realm[] =>
  R.children.length === 0
    ? []
    : Array.from(binding.querySelectorAll(R.document, 'iframe,frame,object,embed') ?? [])
        .map((element) => frameRealm(element))
        .filter((child): child is Realm => child !== undefined && !windowOf(child).closed);

const refreshFrameIndices = (R: Realm): void => {
  const list = frameList(R);
  const global = R.global;
  for (let index = 0; ; index++) {
    const key = `${index}`;
    if (index < list.length) {
      const child = list[index];
      Object.defineProperty(global, key, { get: () => child.global, enumerable: true, configurable: true });
    } else if (Object.hasOwn(global, key)) {
      delete global[key];
    } else {
      break;
    }
  }
};

const embeddings = new Map<number, Embedding>();

const isEmbedding = (element: number): boolean =>
  elementLocalName(element) === 'object' || elementLocalName(element) === 'embed';

const closeFrame = (element: number, touched: Set<Realm>): void => {
  const child = frameRealm(element);
  if (child === undefined) {
    return;
  }
  frames.delete(element);
  closeWindow(windowOf(child));
  touched.add(child.frame!.parent);
  for (const [nested, realm] of liveFrames()) {
    if (realm.frame!.parent === child) {
      closeFrame(nested, touched);
    }
  }
};

const blockedByAncestor = (element: number): boolean => {
  for (let node = parentOf(element); node !== 0 && kindOf(node) === NodeType.ELEMENT; node = parentOf(node)) {
    const name = namespaceOf(node) === NamespaceCode.HTML ? elementLocalName(node) : '';
    if (name === 'audio' || name === 'video' || (name === 'object' && embeddings.get(node)?.shows !== 'fallback')) {
      return true;
    }
  }
  return false;
};

const queueEmbedding = (element: number): void => {
  const state = embeddings.get(element);
  const document = ownerDocumentOf(element);
  const R = documentRealm(document);
  if (state === undefined || !isActive(R, document)) {
    return;
  }
  const token = ++state.token;
  const release = delayLoad(document);
  hooks.setTimeout(
    R,
    () => {
      if (state.token === token && embeddings.get(element) === state && isActive(R, document)) {
        (elementLocalName(element) === 'object' ? determineObject : setUpEmbed)(R, element, state, token);
      }
      release();
    },
    0,
  );
};

const represent = (R: Realm, element: number, state: Embedding, shows: NonNullable<Embedding['shows']>): void => {
  const fallback = state.shows === 'fallback';
  state.shows = shows;
  if (shows !== 'navigable' && (shows !== 'loading' || elementLocalName(element) === 'object')) {
    const touched = new Set<Realm>();
    closeFrame(element, touched);
    touched.forEach(refreshFrameIndices);
  }
  if (shows === 'fallback' || shows === 'nothing') {
    binding.setImageSize(element, null);
  }
  if (elementLocalName(element) === 'object' && fallback !== (shows === 'fallback')) {
    forEachDescendant(element, (id) => {
      if (embeddings.has(id)) {
        queueEmbedding(id);
      }
      return false;
    });
  }
};

const fetchEmbedded = async (R: Realm, element: number, url: URL): Promise<EmbeddedResource | null> => {
  if (url.protocol === 'about:') {
    return url.href === 'about:blank' ? { body: new Uint8Array(), contentType: 'text/html', url: url.href } : null;
  }
  if (url.protocol === 'data:') {
    const decoded = decodeDataUrl(url.href);
    return decoded === null ? null : { body: decoded.bytes, contentType: decoded.type, url: url.href };
  }
  if (url.protocol === 'javascript:' || !R.loadSubresources) {
    return null;
  }
  if (R.fetchResource === undefined) {
    const bytes = R.loadBinary?.(url.href) ?? R.loadResource?.(url.href) ?? null;
    return bytes === null
      ? null
      : { body: typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes, url: url.href };
  }
  const result = await R.fetchResource(url.href, wrap(element), R.requests.signal).catch(() => null);
  if (result === null || result instanceof Uint8Array) {
    return result === null ? null : { body: result, url: url.href };
  }
  return {
    body: result.body,
    contentType: result.contentType,
    url: result.urls?.at(-1) ?? url.href,
    status: result.status,
  };
};

const IMAGE_SIGNATURES: [string, number[]][] = [
  ['image/png', [0x89, 0x50, 0x4e, 0x47]],
  ['image/gif', [0x47, 0x49, 0x46, 0x38]],
  ['image/jpeg', [0xff, 0xd8, 0xff]],
  ['image/bmp', [0x42, 0x4d]],
  ['image/x-icon', [0x00, 0x00, 0x01, 0x00]],
];

const sniffType = (body: Uint8Array): string => {
  const ascii = (start: number, end: number): string => String.fromCharCode(...body.subarray(start, end));
  for (const [type, signature] of IMAGE_SIGNATURES) {
    if (signature.every((byte, index) => body[index] === byte)) {
      return type;
    }
  }
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') {
    return 'image/webp';
  }
  const text = asciiLowercase(ascii(0, 512).replace(/^[\t\n\f\r ]+/, ''));
  if (/^<(!doctype html|html|head|script|iframe|h1|div|font|table|a|style|title|b|body|br|p|!--)[ >]/.test(text)) {
    return 'text/html';
  }
  if (text.startsWith('<?xml')) {
    return 'text/xml';
  }
  return body.some((byte) => byte < 0x09 || byte === 0x0b || (byte > 0x0d && byte < 0x20 && byte !== 0x1b))
    ? 'application/octet-stream'
    : 'text/plain';
};

const essenceOf = (type: string): string => asciiLowercase(type.split(';')[0].trim());

const objectType = (element: number, resource: EmbeddedResource): string | null => {
  const attribute = getAttributeValue(element, 'type');
  if (resource.contentType !== undefined && resource.contentType !== '') {
    const essence = essenceOf(resource.contentType);
    const binary =
      essence === 'application/octet-stream' || (essence === 'text/plain' && sniffType(resource.body) !== 'text/plain');
    if (!binary) {
      return resource.contentType;
    }
    return attribute !== null && essenceOf(attribute).startsWith('image/') && !XML_TYPES.test(essenceOf(attribute))
      ? attribute
      : null;
  }
  const tentative = attribute ?? sniffType(resource.body);
  return essenceOf(tentative) === 'application/octet-stream' ? null : tentative;
};

const NAVIGABLE_TYPES =
  /^(text\/[!#$%&'*+.^_`|~0-9a-z-]+|application\/(xhtml\+xml|xml|json|[a-z0-9.+-]*\+xml)|image\/svg\+xml)$/;

const navigateEmbedded = (
  R: Realm,
  element: number,
  state: Embedding,
  resource: EmbeddedResource,
  type: string,
): void => {
  let child = frameRealm(element);
  if (child === undefined || windowOf(child).closed) {
    child = openFrame(R, element);
    if (child === undefined) {
      represent(R, element, state, 'fallback');
      return;
    }
    frames.set(element, new WeakRef(child));
    refreshFrameIndices(R);
    resizeFrame(child);
  }
  represent(R, element, state, 'navigable');
  if (/^about:blank(?:[?#]|$)/.test(resource.url)) {
    binding.setImageSize(element, [Number.NaN, Number.NaN, Number.NaN]);
    const token = state.token;
    hooks.setTimeout(R, () => state.token === token && fire(R, wrap(element)!, 'load'), 0);
    return;
  }
  const frame = child.frame!;
  frame.navigation = (frame.navigation ?? 0) + 1;
  delayParentLoad(child, element);
  navigateFrame(child, resource.url, resource.body, type);
};

const determineObject = (R: Realm, element: number, state: Embedding, token: number): void => {
  const data = getAttributeValue(element, 'data');
  if (
    (read(element, NodeField.KIND) & NodeFlag.CONNECTED) === 0 ||
    data === null ||
    data === '' ||
    blockedByAncestor(element) ||
    !isBeingRendered(element)
  ) {
    represent(R, element, state, 'fallback');
    return;
  }
  const url = parseURL(ownerDocumentOf(element), data);
  if (url === null) {
    fire(R, wrap(element)!, 'error');
    represent(R, element, state, 'fallback');
    return;
  }
  represent(R, element, state, 'loading');
  const release = delayLoad(ownerDocumentOf(element));
  fetchEmbedded(R, element, url).then((resource) => {
    try {
      if (state.token !== token || embeddings.get(element) !== state) {
        return;
      }
      if (resource === null || (resource.status !== undefined && (resource.status < 200 || resource.status > 299))) {
        fire(R, wrap(element)!, 'error');
        represent(R, element, state, 'fallback');
        return;
      }
      const type = objectType(element, resource);
      const essence = type === null ? '' : essenceOf(type);
      if (essence.startsWith('image/') && !XML_TYPES.test(essence)) {
        const decoded = binding.imageDecode(resource.body);
        if (decoded.length < 3) {
          represent(R, element, state, 'fallback');
          return;
        }
        binding.imageRelease(decoded[0]);
        represent(R, element, state, 'image');
        binding.setImageSize(element, [decoded[1], decoded[2], decoded[2] > 0 ? decoded[1] / decoded[2] : Number.NaN]);
        hooks.setTimeout(R, () => state.token === token && fire(R, wrap(element)!, 'load'), 0);
      } else if (type !== null && NAVIGABLE_TYPES.test(essence)) {
        navigateEmbedded(R, element, state, resource, type);
      } else {
        represent(R, element, state, 'fallback');
      }
    } finally {
      release();
    }
  });
};

const setUpEmbed = (R: Realm, element: number, state: Embedding, token: number): void => {
  const src = getAttributeValue(element, 'src');
  const type = getAttributeValue(element, 'type');
  if (
    (read(element, NodeField.KIND) & NodeFlag.CONNECTED) === 0 ||
    src === null ||
    src === '' ||
    blockedByAncestor(element) ||
    !isBeingRendered(element)
  ) {
    represent(R, element, state, 'nothing');
    return;
  }
  const url = parseURL(ownerDocumentOf(element), src);
  if (url === null || url.protocol === 'javascript:') {
    return;
  }
  const release = delayLoad(ownerDocumentOf(element));
  fetchEmbedded(R, element, url).then((resource) => {
    try {
      if (state.token !== token || embeddings.get(element) !== state) {
        return;
      }
      if (resource === null) {
        fire(R, wrap(element)!, 'load');
        return;
      }
      navigateEmbedded(R, element, state, resource, type ?? resource.contentType ?? sniffType(resource.body));
    } finally {
      release();
    }
  });
};

hooks.reconcileFrames = () => {
  const version = framesVersion();
  if (version === seenFrames) {
    return;
  }
  seenFrames = version;
  const touched = new Set<Realm>();
  for (const element of binding.takeRemovedFrames()) {
    closeFrame(element, touched);
    if (embeddings.delete(element)) {
      binding.setImageSize(element, null);
    }
  }
  const connected = new Set(binding.connectedFrames());
  const opened: Realm[] = [];
  for (const [element] of liveFrames()) {
    if (!connected.has(element)) {
      closeFrame(element, touched);
    }
  }
  for (const element of connected) {
    const document = ownerDocumentOf(element);
    const parent = documentRealm(document);
    if (isEmbedding(element)) {
      if (!embeddings.has(element) && namespaceOf(element) === NamespaceCode.HTML && isActive(parent, document)) {
        embeddings.set(element, { token: 0 });
        queueEmbedding(element);
      }
      continue;
    }
    if (frameRealm(element) !== undefined || !isActive(parent, document)) {
      continue;
    }
    const child = openFrame(parent, element);
    if (child === undefined) {
      continue;
    }
    frames.set(element, new WeakRef(child));
    touched.add(parent);
    refreshFrameIndices(parent);
    processFrameAttributes(element, child, true);
    opened.push(child);
  }
  for (const child of opened) {
    if (!windowOf(child).closed) {
      resizeFrame(child);
    }
  }
  for (const R of touched) {
    if (R.window !== undefined && !windowOf(R).closed) {
      refreshFrameIndices(R);
    }
  }
};

hooks.contentWindow = (element) => {
  const child = frameRealm(element);
  return child === undefined || windowOf(child).closed ? null : child.global;
};

hooks.frameAttributeChanged = (element) => {
  if (embeddings.has(element)) {
    queueEmbedding(element);
    return;
  }
  const child = frameRealm(element);
  if (child !== undefined) {
    processFrameAttributes(element, child, false);
  }
};

hooks.frameResized = (element) => {
  const child = frameRealm(element);
  if (child !== undefined && !windowOf(child).closed) {
    resizeFrame(child, true);
  }
};

hooks.forgetFrames = (R) => {
  for (const [element, child] of liveFrames()) {
    if (child.frame!.parent === R) {
      frames.delete(element);
    }
  }
  for (const element of embeddings.keys()) {
    if (documentRealm(ownerDocumentOf(element)) === R) {
      embeddings.delete(element);
    }
  }
  removeAuxiliary(R);
};

hooks.frames = frameList;

onNodesFreed((ids) => {
  if (frames.size === 0 && embeddings.size === 0) {
    return;
  }
  for (let index = 0; index < ids.length; index++) {
    const id = ids[index];
    frames.delete(id);
    embeddings.delete(id);
  }
});

const scheduleRelease = (state: WindowState): void => {
  if (state.released !== true) {
    state.released = true;
    setImmediate(() => releaseRealm(state.realm));
  }
};

const SELF = new Set<PropertyKey>(['window', 'self', 'globalThis', 'frames']);

const bindMethod = protoMethod(Function.prototype, 'bind');

export const createCollectableWindow = (
  options: WindowOptions,
): Window & typeof globalThis & { [Symbol.dispose](): void } => {
  const window = openWindow(options, undefined, true, true);
  const document = window.document;
  const methods = new WeakMap<Callable, Callable>();
  const view: object = new Proxy(window, {
    get(target, key) {
      if (key === 'document') {
        return document;
      }
      if (SELF.has(key)) {
        return view;
      }
      const value: unknown = Reflect.get(target, key, target);
      if (!isCallable(value) || (typeof key === 'string' && /^[A-Z]/.test(key))) {
        return value;
      }
      let bound = methods.get(value);
      if (bound === undefined) {
        const boundRaw = applyCallable(bindMethod, value, [target]);
        if (!isCallable(boundRaw)) {
          return value;
        }
        bound = boundRaw;
        methods.set(value, bound);
      }
      return bound;
    },
    set: (target, key, value) => Reflect.set(target, key, value, target),
  });
  return view as Window & typeof globalThis & { [Symbol.dispose](): void };
};

export const closeChamdomWindow = (window: object): void => {
  const target = Platform.unwrap(window);
  if (target instanceof WindowImpl) {
    const state = EventTargetStateImpl.state(target);
    closeWindow(state);
    scheduleRelease(state);
  }
};

export type { CookieStore } from './types/network';
export type { WindowOptions } from './types/realm';
