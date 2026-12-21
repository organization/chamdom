import { availableParallelism } from 'node:os';
import vm from 'node:vm';

import { IFACE } from '../generated/ids';
import { domException } from '../errors';
import { EventTargetImpl, EventTargetStateImpl, StateImpl, WindowImpl } from '../objects';
import { Platform, create, proxyOf } from '../platform';
import { binding, isHTMLElement } from '../native';
import { wrap } from '../wrap';
import { createCollection } from './collections';
import { getAttributeValue } from './element';
import { hooks } from './hooks';
import { userActivationOf } from './popover';
import { revokeRealmURLs } from './file';
import { closeSockets } from './websocket';
import { cancelFrame, requestFrame } from './rendering';
import { checkSandboxedOrigin, documentState, originOf, parseURL, syncDocumentBase } from './document';
import {
  addEventListener,
  callUserObject,
  createEvent,
  dispatch,
  fire,
  incumbentRealm,
  noteRealmClosed,
  objectOf,
  removeEventListener,
  reportException,
  windowObject,
  withIncumbent,
} from './events';
import { abortSmoothScrolls, metrics, performScroll, scrollArguments } from './geometry';
import { noteStateChange } from './states';
import { documentElementOf } from './node';
import { runScript } from '../loader';
import { activeScript, scriptOptions } from '../modules';
import { onWindowClosed, runWindowClosed } from './release';
import { percentDecode } from './fetch';
import { trustworthy } from '../redirects';
import {
  serializableInterfaces,
  structuredClone,
  structuredDeserializeWithTransfer,
  structuredSerializeWithTransfer,
} from '../structured-clone';
import { getProperty, getPrototypeOf, nullRecord } from '../schemas';
import type { AnyConstructor, Callable, WindowState } from '../types/common';
import type {
  ActiveScript,
  ChannelState,
  MediaQueryListState,
  PortState,
  PreferenceState,
  Realm,
  StorageArea,
  StorageState,
  Timer,
  WindowRuntime,
} from '../types/realm';

const windowState = (self: Platform): WindowState => EventTargetStateImpl.state(self as WindowImpl);

const runtime = (state: WindowState): WindowRuntime => state.runtime as WindowRuntime;

const globalOf = (state: WindowState): object => state.global as object;

const runTimer = (R: Realm, state: WindowState, handler: unknown, args: unknown[], active?: ActiveScript): void => {
  if (state.closed) {
    return;
  }
  try {
    withIncumbent(R, () => {
      if (typeof handler === 'function') {
        Reflect.apply(handler, undefined, args);
      } else if (R.context !== undefined) {
        vm.runInContext(`${handler as string}`, R.context, scriptOptions(R, active?.base, 0, active?.options));
      }
    });
  } catch (error) {
    reportException(R, error);
  }
};

const timerInitialization = (
  R: Realm,
  self: Platform,
  handler: unknown,
  timeout: number,
  args: unknown[],
  repeat: boolean,
): number => {
  if (windowState(self).closed) {
    return 0;
  }
  const state = windowState(self);
  const timers = runtime(state).timers;
  const id = ++runtime(state).nextTimer;
  const delay = Math.max(0, timeout | 0);
  const base = typeof handler === 'function' ? undefined : activeScript();
  const timer: Timer = {
    handle: repeat
      ? setInterval(() => runTimer(R, state, handler, args, base), delay)
      : setTimeout(() => {
          timers.delete(id);
          runTimer(R, state, handler, args, base);
        }, delay),
    repeat,
  };
  timers.set(id, timer);
  return id;
};

const clearTimer = (self: Platform, id: number): void => {
  const timers = runtime(windowState(self)).timers;
  const timer = timers.get(id);
  if (timer !== undefined) {
    if (timer.repeat) {
      clearInterval(timer.handle);
    } else {
      clearTimeout(timer.handle);
    }
    timers.delete(id);
  }
};

const cssString = (value: string): string => `"${value.replace(/[\\"]/g, '\\$&').replace(/\n/g, '\\a ')}"`;

const namedProperty = (R: Realm, name: string): object | undefined => {
  const document = windowState(R.window!).document;
  const frame = hooks.frames(R).find((child) => getAttributeValue(child.frame!.element, 'name') === name);
  if (frame !== undefined) {
    return frame.global;
  }
  const quoted = cssString(name);
  const selector = `[id=${quoted}],:is(embed,form,img,object)[name=${quoted}]`;
  const named = (id: number): boolean => isHTMLElement(id) || getAttributeValue(id, 'id') === name;
  const matches = binding
    .namedCandidates(document, name)
    .filter((id) => binding.matches(id, selector) === 1 && named(id));
  if (matches.length === 0) {
    return undefined;
  }
  if (matches.length === 1) {
    return wrap(matches[0])!;
  }
  return createCollection(R, document, (id) => binding.matches(id, selector) === 1 && named(id), {
    attributeSensitive: true,
  });
};

export const installNamedProperties = (R: Realm): void => {
  const prototype = R.classes[IFACE.Window].prototype;
  const target: object = Object.assign(nullRecord(), {});
  Object.setPrototypeOf(target, getPrototypeOf(prototype));
  Object.defineProperty(target, Symbol.toStringTag, { value: 'WindowProperties', configurable: true });
  const lookup = (property: string | symbol): object | undefined =>
    typeof property === 'string' && !Object.hasOwn(target, property) ? namedProperty(R, property) : undefined;
  const properties = new Proxy(target, {
    getOwnPropertyDescriptor(object, property) {
      const value = lookup(property);
      return value === undefined
        ? Reflect.getOwnPropertyDescriptor(object, property)
        : { value, writable: true, enumerable: false, configurable: true };
    },
    get: (object, property, receiver) => lookup(property) ?? getProperty(object, property, receiver),
    has: (object, property) => lookup(property) !== undefined || Reflect.has(object, property),
    defineProperty: () => false,
    deleteProperty: (object, property) => lookup(property) === undefined && Reflect.deleteProperty(object, property),
    setPrototypeOf: (object, value) => Object.getPrototypeOf(object) === value,
  });
  Object.setPrototypeOf(prototype, properties);
};

let lastTask = 0;

export const queueTask = (R: Realm, callback: () => void, milliseconds: number): void => {
  if (R.window === undefined) {
    setTimeout(callback, milliseconds);
    return;
  }
  const state = windowState(R.window);
  if (state.closed) {
    return;
  }
  const timers = runtime(state).timers;
  const id = --lastTask;
  timers.set(id, {
    handle: setTimeout(() => {
      timers.delete(id);
      if (!state.closed) {
        callback();
      }
    }, milliseconds),
    repeat: false,
  });
};

export const scheduleInitialLoad = (R: Realm, document: number): void => {
  if (R.window === undefined) {
    return;
  }
  const state = windowState(R.window);
  if (state.closed) {
    return;
  }
  const hasLoad =
    EventTargetImpl.peekListeners(R.window)
      ?.get('load')
      ?.some((listener) => !listener.removed) === true;
  const timers = runtime(state).timers;
  const id = --lastTask;
  const ref = new WeakRef(R);
  let pinned: Realm | undefined = hasLoad ? R : undefined;
  const handle = setTimeout(() => {
    const realm = pinned ?? ref.deref();
    pinned = undefined;
    if (realm === undefined || realm.window === undefined) {
      return;
    }
    const current = windowState(realm.window);
    current.pinLoad = undefined;
    runtime(current).timers.delete(id);
    if (!current.closed && realm.document === document) {
      fire(realm, realm.global, 'load', {}, undefined, true);
    }
  }, 0);
  if (!hasLoad) {
    handle.unref?.();
  }
  state.pinLoad = () => {
    if (pinned === undefined) {
      pinned = ref.deref();
      handle.ref?.();
    }
  };
  timers.set(id, { handle, repeat: false });
};

hooks.loadListenerAdded = (target) => {
  if (target instanceof WindowImpl) {
    windowState(target).pinLoad?.();
  }
};

export const closeWindow = (state: WindowState): void => {
  if (state.closed) {
    return;
  }
  state.closed = true;
  noteRealmClosed(state.realm.activeToken);
  state.abortCleanup?.();
  state.abortCleanup = undefined;
  const children = [...state.realm.children];
  setImmediate(() => children.forEach((child) => closeWindow(windowState(child.window!))));
  abortSmoothScrolls(state.realm);
  revokeRealmURLs(state.realm);
  closeSockets(state.realm);
  state.realm.frame?.release?.();
  state.realm.requests.abort();
  clearTimers(state);
  runWindowClosed(state.realm);
};

export const clearTimers = (state: WindowState): void => {
  state.pinLoad = undefined;
  const data = runtime(state);
  for (const timer of data.timers.values()) {
    if (timer.repeat) {
      clearInterval(timer.handle);
    } else {
      clearTimeout(timer.handle);
    }
  }
  data.timers.clear();
};

export const pendingTimers = (state: WindowState): number => runtime(state).timers.size;

const forgivingBase64Decode = (R: Realm, data: string): string => {
  let input = data.replace(/[\t\n\f\r ]+/g, '');
  if (input.length % 4 === 0) {
    input = input.replace(/==?$/, '');
  }
  if (input.length % 4 === 1 || /[^+/0-9A-Za-z]/.test(input)) {
    throw domException(R, 'InvalidCharacterError', 'The string to be decoded is not correctly encoded.');
  }
  return Buffer.from(input, 'base64').toString('latin1');
};

class LocationImpl extends StateImpl<{ window: WindowImpl }> {}
class HistoryImpl extends StateImpl<{ window: WindowImpl }> {}
class NavigatorImpl extends StateImpl<{ window: WindowImpl }> {}
class ScreenImpl extends StateImpl<{ window: WindowImpl }> {}
class BarPropImpl extends StateImpl<{ window: WindowImpl }> {}

const ownerWindow = (self: Platform): WindowState => windowState(StateImpl.state(self as LocationImpl).window);

const documentURL = (state: WindowState): URL => new URL(documentState(state.document).url);

export const setDocumentURL = (state: WindowState, url: URL): void => {
  documentState(state.document).url = url.href;
  syncDocumentBase(state.document);
  noteStateChange();
};

export const percentDecodeText = (value: string): string => new TextDecoder().decode(percentDecode(value));

const navigate = (R: Realm, state: WindowState, url: URL, replace: boolean): void => {
  if (!hooks.allowedToNavigate(incumbentRealm(R), state.realm)) {
    throw domException(R, 'SecurityError', 'The navigation is blocked by the sandbox.');
  }
  if (url.protocol === 'javascript:' && state.realm.frame !== undefined) {
    hooks.navigateForm(state.document, '', url.href, undefined);
    return;
  }
  if (url.protocol === 'javascript:') {
    if (state.realm.runScripts && state.realm.context !== undefined) {
      const source = percentDecodeText(url.href.slice('javascript:'.length));
      queueTask(state.realm, () => runScript(state.realm, source, url.href), 0);
    }
    return;
  }
  const current = documentURL(state);
  const fragment = url.href.includes('#');
  const sameDocument = fragment && url.href.split('#')[0] === current.href.split('#')[0];
  const crossDocument = !sameDocument;
  if (crossDocument && !R.urlOnlyNavigation) {
    if (state.realm.frame !== undefined || state.realm.auxiliary !== undefined) {
      hooks.navigateDocument(state.document, url.href);
    } else {
      R.notImplemented?.(`navigation to ${url.href}`);
    }
    return;
  }
  const data = runtime(state);
  const oldURL = current.href;
  if (replace) {
    data.entries[data.index] = { url: url.href, state: null };
  } else {
    data.entries.splice(data.index + 1, Infinity, { url: url.href, state: null });
    data.index++;
  }
  setDocumentURL(state, url);
  if (sameDocument) {
    hooks.scrollToFragment(R, state.document, url.hash.slice(1));
  }
  if (oldURL !== url.href && !crossDocument) {
    queueMicrotask(() => {
      fire(R, globalOf(state), 'hashchange', { oldURL, newURL: url.href }, IFACE.HashChangeEvent);
    });
  }
};

const urlPart =
  (part: 'href' | 'origin' | 'protocol' | 'host' | 'hostname' | 'port' | 'pathname' | 'search' | 'hash') =>
  (_: Realm, self: Platform): string => {
    const url = documentURL(ownerWindow(self));
    if (part === 'hash') {
      return url.hash === '#' ? '' : url.hash;
    }
    if (part === 'search') {
      return url.search === '?' ? '' : url.search;
    }
    return url[part];
  };

const setURLPart =
  (part: 'protocol' | 'host' | 'hostname' | 'port' | 'pathname' | 'search' | 'hash') =>
  (R: Realm, self: Platform, value: string): void => {
    const state = ownerWindow(self);
    const url = documentURL(state);
    if (part === 'hash') {
      const fragment = value.startsWith('#') ? value.slice(1) : value;
      const next = new URL(`${url.href.split('#')[0]}#`);
      if (fragment !== '') {
        next.hash = fragment;
      }
      if (next.href !== url.href) {
        navigate(R, state, next, false);
      }
      return;
    }
    url[part] = value;
    navigate(R, state, url, false);
  };

const Location = {
  get_href: urlPart('href'),
  set_href(R: Realm, self: Platform, value: string): void {
    const state = ownerWindow(self);
    const url = parseURL(state.document, value);
    if (url === null) {
      throw new R.intrinsics.TypeError(`Invalid URL '${value}'.`);
    }
    navigate(R, state, url, false);
  },
  get_origin: urlPart('origin'),
  get_protocol: urlPart('protocol'),
  set_protocol: setURLPart('protocol'),
  get_host: urlPart('host'),
  set_host: setURLPart('host'),
  get_hostname: urlPart('hostname'),
  set_hostname: setURLPart('hostname'),
  get_port: urlPart('port'),
  set_port: setURLPart('port'),
  get_pathname: urlPart('pathname'),
  set_pathname: setURLPart('pathname'),
  get_search: urlPart('search'),
  set_search: setURLPart('search'),
  get_hash: urlPart('hash'),
  set_hash: setURLPart('hash'),
  assign(R: Realm, self: Platform, value: string): void {
    const state = ownerWindow(self);
    const url = parseURL(state.document, value);
    if (url === null) {
      throw domException(R, 'SyntaxError', `Invalid URL '${value}'.`);
    }
    navigate(R, state, url, false);
  },
  replace(R: Realm, self: Platform, value: string): void {
    const state = ownerWindow(self);
    const url = parseURL(state.document, value);
    if (url === null) {
      throw domException(R, 'SyntaxError', `Invalid URL '${value}'.`);
    }
    navigate(R, state, url, true);
  },
  reload(R: Realm, self: Platform): void {
    const state = ownerWindow(self);
    if (state.realm.frame === undefined && state.realm.auxiliary === undefined) {
      R.notImplemented?.('location.reload()');
    } else if (documentURL(state).href !== 'about:blank') {
      hooks.navigateDocument(state.document, documentURL(state).href);
    }
  },
};

const historyWindow = (self: Platform): WindowState => windowState(StateImpl.state(self as HistoryImpl).window);

const traverse = (R: Realm, state: WindowState, delta: number): void => {
  const data = runtime(state);
  setTimeout(() => {
    const target = data.index + delta;
    if (delta === 0 || target < 0 || target >= data.entries.length || state.closed) {
      return;
    }
    const oldURL = documentURL(state);
    data.index = target;
    const entry = data.entries[target];
    const newURL = new URL(entry.url);
    setDocumentURL(state, newURL);
    fire(R, globalOf(state), 'popstate', { state: entry.state }, IFACE.PopStateEvent);
    if (oldURL.hash !== newURL.hash) {
      fire(R, globalOf(state), 'hashchange', { oldURL: oldURL.href, newURL: newURL.href }, IFACE.HashChangeEvent);
    }
  }, 0);
};

const updateHistory = (
  R: Realm,
  self: Platform,
  data: unknown,
  url: string | null | undefined,
  replace: boolean,
): void => {
  const state = historyWindow(self);
  const records = runtime(state);
  let newURL = documentURL(state);
  if (url !== null && url !== undefined) {
    const parsed = parseURL(state.document, url);
    if (parsed === null) {
      throw domException(R, 'SyntaxError', `Invalid URL '${url}'.`);
    }
    if (parsed.origin !== newURL.origin && !(parsed.protocol === newURL.protocol && newURL.origin === 'null')) {
      throw domException(
        R,
        'SecurityError',
        `A history state object with URL '${parsed.href}' cannot be created in a document with origin '${newURL.origin}'.`,
      );
    }
    newURL = parsed;
  }
  const serialized = structuredClone(R, data);
  if (replace) {
    records.entries[records.index] = { url: newURL.href, state: serialized };
  } else {
    records.entries.splice(records.index + 1, Infinity, { url: newURL.href, state: serialized });
    records.index++;
  }
  setDocumentURL(state, newURL);
};

const History = {
  get_length: (_: Realm, self: Platform) => runtime(historyWindow(self)).entries.length,
  get_scrollRestoration: () => 'auto',
  set_scrollRestoration: () => {},
  get_state: (_: Realm, self: Platform) => {
    const data = runtime(historyWindow(self));
    return data.entries[data.index].state;
  },
  go: (R: Realm, self: Platform, delta: number) => traverse(R, historyWindow(self), delta),
  back: (R: Realm, self: Platform) => traverse(R, historyWindow(self), -1),
  forward: (R: Realm, self: Platform) => traverse(R, historyWindow(self), 1),
  pushState: (R: Realm, self: Platform, data: unknown, _unused: string, url: string | null) =>
    updateHistory(R, self, data, url, false),
  replaceState: (R: Realm, self: Platform, data: unknown, _unused: string, url: string | null) =>
    updateHistory(R, self, data, url, true),
};

const navigatorWindow = (self: Platform): WindowState => windowState(StateImpl.state(self as NavigatorImpl).window);

const Navigator = {
  get_userAgent: (_: Realm, self: Platform) => runtime(navigatorWindow(self)).userAgent,
  get_appCodeName: () => 'Mozilla',
  get_appName: () => 'Netscape',
  get_appVersion: (_: Realm, self: Platform) => runtime(navigatorWindow(self)).userAgent.replace(/^Mozilla\//, ''),
  get_platform: () => '',
  get_product: () => 'Gecko',
  get_productSub: () => '20030107',
  get_vendor: () => 'Apple Computer, Inc.',
  get_vendorSub: () => '',
  get_oscpu: () => '',
  taintEnabled: () => false,
  get_language: () => 'en-US',
  get_languages: () => ['en-US', 'en'],
  get_onLine: () => true,
  get_cookieEnabled: () => true,
  get_hardwareConcurrency: () => availableParallelism(),
  get_webdriver: () => false,
  get_pdfViewerEnabled: () => false,
  javaEnabled: () => false,
  get_maxTouchPoints: () => 0,
  get_userActivation: (_: Realm, self: Platform) => userActivationOf(navigatorWindow(self).realm),
  registerProtocolHandler: () => {},
  unregisterProtocolHandler: () => {},
  get_preferences: (R: Realm, self: Platform) =>
    cached(runtime(navigatorWindow(self)), 'preferences', () =>
      create(R, IFACE.PreferenceManager, PreferenceManagerImpl, [
        { window: StateImpl.state(self as NavigatorImpl).window, objects: new Map() },
      ]),
    ),
};

const PREFERENCES: Record<string, readonly string[]> = {
  colorScheme: ['light', 'dark'],
  contrast: ['no-preference', 'more', 'less'],
  reducedMotion: ['no-preference', 'reduce'],
  reducedTransparency: ['no-preference', 'reduce'],
  reducedData: ['no-preference', 'reduce'],
};

class PreferenceManagerImpl extends StateImpl<{ window: WindowImpl; objects: Map<string, object> }> {}
class PreferenceObjectImpl extends EventTargetStateImpl<PreferenceState> {}

const preferenceState = (self: Platform): PreferenceState => EventTargetStateImpl.state(self as PreferenceObjectImpl);

const preference = (R: Realm, self: Platform, name: string): object => {
  const { window, objects } = StateImpl.state(self as PreferenceManagerImpl);
  let object = objects.get(name);
  if (object === undefined) {
    const state: PreferenceState = { window, name, override: null };
    object = create(R, IFACE.PreferenceObject, PreferenceObjectImpl, [state]);
    state.self = object;
    objects.set(name, object);
  }
  return object;
};

const PreferenceManager = Object.fromEntries(
  Object.keys(PREFERENCES).map((name) => [`get_${name}`, (R: Realm, self: Platform) => preference(R, self, name)]),
);

const setOverride = (R: Realm, state: PreferenceState, value: string | null): void => {
  state.override = value;
  binding.setPreference(windowState(state.window).document, state.name, value ?? PREFERENCES[state.name][0]);
  fire(R, state.self!, 'change', {});
};

const PreferenceObject = {
  get_override: (_: Realm, self: Platform) => preferenceState(self).override,
  get_value(_: Realm, self: Platform): string {
    const state = preferenceState(self);
    return state.override ?? PREFERENCES[state.name][0];
  },
  get_validValues: (R: Realm, self: Platform) =>
    R.intrinsics.Object.freeze(R.intrinsics.Array.from(PREFERENCES[preferenceState(self).name])),
  clearOverride(R: Realm, self: Platform): void {
    setOverride(R, preferenceState(self), null);
  },
  requestOverride(R: Realm, self: Platform, value: string | null): Promise<undefined> {
    const state = preferenceState(self);
    if (value !== null && value !== '' && !PREFERENCES[state.name].includes(value)) {
      return R.intrinsics.Promise.reject(
        domException(R, 'TypeError', `'${value}' is not a valid value for this preference.`),
      );
    }
    setOverride(R, state, value === '' ? null : value);
    return R.intrinsics.Promise.resolve(undefined);
  },
};

const TRANSIENT_ACTIVATION_DURATION = 5000;
const lastActivation = new WeakMap<Realm, number>();

export const activationTimestamp = (R: Realm): number => lastActivation.get(R) ?? Infinity;

export const notifyActivation = (R: Realm): void => {
  const now = performance.now();
  for (let ancestor: Realm | undefined = R; ancestor !== undefined; ancestor = ancestor.frame?.parent) {
    lastActivation.set(ancestor, now);
  }
  if (R.window === undefined) {
    return;
  }
  const origin = storageOrigin(windowState(R.window));
  const visit = (parent: Realm): void => {
    for (const child of parent.children) {
      if (child.window !== undefined && storageOrigin(windowState(child.window)) === origin) {
        lastActivation.set(child, now);
      }
      visit(child);
    }
  };
  visit(R);
};

export const hasTransientActivation = (R: Realm): boolean => {
  const now = performance.now();
  const last = activationTimestamp(R);
  return now >= last && now < last + TRANSIENT_ACTIVATION_DURATION;
};

export const consumeUserActivation = (R: Realm): void => {
  if (R.window === undefined) {
    return;
  }
  let top = R;
  while (top.frame !== undefined) {
    top = top.frame.parent;
  }
  const visit = (realm: Realm): void => {
    if (activationTimestamp(realm) !== Infinity) {
      lastActivation.set(realm, -Infinity);
    }
    realm.children.forEach(visit);
  };
  visit(top);
};

export const sameOriginWithTop = (R: Realm): boolean => {
  let top = R;
  while (top.frame !== undefined) {
    top = top.frame.parent;
  }
  return (
    R.window === undefined ||
    top.window === undefined ||
    storageOrigin(windowState(R.window)) === storageOrigin(windowState(top.window))
  );
};

const topRuntime = (R: Realm): WindowRuntime => {
  let top = R;
  while (top.frame !== undefined) {
    top = top.frame.parent;
  }
  return runtime(windowState(top.window!));
};

const screenSize = (R: Realm, self: Platform, axis: 'innerWidth' | 'innerHeight'): number =>
  windowState(StateImpl.state(self as ScreenImpl).window).closed ? 0 : topRuntime(R)[axis];

const Screen = {
  get_availWidth: (R: Realm, self: Platform) => screenSize(R, self, 'innerWidth'),
  get_availHeight: (R: Realm, self: Platform) => screenSize(R, self, 'innerHeight'),
  get_width: (R: Realm, self: Platform) => screenSize(R, self, 'innerWidth'),
  get_height: (R: Realm, self: Platform) => screenSize(R, self, 'innerHeight'),
  get_colorDepth: () => 24,
  get_pixelDepth: () => 24,
};

const BarProp = {
  get_visible: () => true,
};

class StorageImpl extends StateImpl<StorageState> {}

const storageArea = (self: Platform): StorageArea => StateImpl.state(self as StorageImpl).area;
const storageMap = (self: Platform): Map<string, string> => storageArea(self).map;

const storageAreas = {
  local: new WeakMap<Realm, Map<string, StorageArea>>(),
  session: new WeakMap<Realm, Map<string, StorageArea>>(),
};

const areaFor = (R: Realm, kind: 'local' | 'session', origin: string): StorageArea => {
  let top = R;
  while (top.frame !== undefined) {
    top = top.frame.parent;
  }
  let areas = storageAreas[kind].get(top);
  if (areas === undefined) {
    areas = new Map();
    storageAreas[kind].set(top, areas);
  }
  let area = areas.get(origin);
  if (area === undefined) {
    area = { map: new Map(), used: 0, quota: top.storageQuota };
    areas.set(origin, area);
  }
  return area;
};

const storageObject = (R: Realm, window: WindowState, kind: 'local' | 'session'): object => {
  return create(R, IFACE.Storage, StorageImpl, [
    { area: areaFor(window.realm, kind, storageOrigin(window)), window, kind },
  ]);
};

const storageOrigin = (state: WindowState): string => {
  const url = documentURL(state);
  const frame = state.realm.frame;
  if (frame !== undefined && (url.href === 'about:blank' || url.href === 'about:srcdoc')) {
    return storageOrigin(windowState(frame.parent.window!));
  }
  return url.origin;
};

const broadcastStorage = (
  self: Platform,
  key: string | null,
  oldValue: string | null,
  newValue: string | null,
): void => {
  const source = StateImpl.state(self as StorageImpl);
  const url = documentURL(source.window).href;
  const origin = storageOrigin(source.window);
  let top = source.window.realm;
  while (top.frame !== undefined) {
    top = top.frame.parent;
  }
  const visit = (R: Realm): void => {
    for (const child of R.children) {
      visit(child);
    }
    if (R.window === undefined) {
      return;
    }
    const window = windowState(R.window);
    if (window === source.window || window.closed || storageOrigin(window) !== origin) {
      return;
    }
    const storageArea =
      source.kind === 'local' ? Window.get_localStorage(R, R.window) : Window.get_sessionStorage(R, R.window);
    queueTask(
      R,
      () => {
        if (!window.closed) {
          fire(R, globalOf(window), 'storage', { key, oldValue, newValue, url, storageArea }, IFACE.StorageEvent);
        }
      },
      0,
    );
  };
  visit(top);
};

const setStorageItem = (R: Realm, self: Platform, key: string, value: string): void => {
  const area = storageArea(self);
  const previous = area.map.get(key);
  if (previous === value) {
    return;
  }
  const used = area.used - (previous === undefined ? 0 : key.length + previous.length) + key.length + value.length;
  if (used > area.quota) {
    throw domException(R, 'QuotaExceededError', `Setting the value of '${key}' exceeded the storage quota.`);
  }
  area.map.set(key, value);
  area.keys = undefined;
  area.used = used;
  broadcastStorage(self, key, previous ?? null, value);
};

const removeStorageItem = (self: Platform, key: string): void => {
  const area = storageArea(self);
  const previous = area.map.get(key);
  if (previous !== undefined) {
    area.map.delete(key);
    area.keys = undefined;
    area.used -= key.length + previous.length;
    broadcastStorage(self, key, previous, null);
  }
};

const storageKeys = (self: Platform): string[] => {
  const area = storageArea(self);
  return (area.keys ??= Array.from(area.map.keys()));
};

const Storage = {
  get_length: (_: Realm, self: Platform) => storageMap(self).size,
  key: (_: Realm, self: Platform, index: number) => storageKeys(self)[index] ?? null,
  getItem: (_: Realm, self: Platform, key: string) => storageMap(self).get(key) ?? null,
  setItem: setStorageItem,
  removeItem: (_: Realm, self: Platform, key: string) => removeStorageItem(self, key),
  clear(_: Realm, self: Platform): void {
    const area = storageArea(self);
    if (area.map.size === 0) {
      return;
    }
    area.map.clear();
    area.keys = undefined;
    area.used = 0;
    broadcastStorage(self, null, null, null);
  },
  supportedPropertyNames: (_: Realm, self: Platform) => storageKeys(self),
  namedGetter: (_: Realm, self: Platform, key: string) => storageMap(self).get(key) ?? null,
  namedSetter: setStorageItem,
  namedDeleter: (_: Realm, self: Platform, key: string) => removeStorageItem(self, key),
};

const cached = <T extends object>(
  data: WindowRuntime,
  key: 'location' | 'history' | 'navigator' | 'screen' | 'bars' | 'preferences' | 'localStorage' | 'sessionStorage',
  build: () => T,
): T => (data[key] ??= build()) as T;

const Window = {
  get_window: (_: Realm, self: Platform) => globalOf(windowState(self)),
  get_self: (_: Realm, self: Platform) => globalOf(windowState(self)),
  get_frames: (_: Realm, self: Platform) => globalOf(windowState(self)),
  get_parent(_: Realm, self: Platform): object | null {
    const R = windowState(self).realm;
    if (windowState(self).closed) {
      return null;
    }
    return R.frame === undefined ? globalOf(windowState(self)) : R.frame.parent.global;
  },
  get_top(_: Realm, self: Platform): unknown {
    if (windowState(self).closed) {
      return null;
    }
    let R = windowState(self).realm;
    while (R.frame !== undefined) {
      R = R.frame.parent;
    }
    return R.top === undefined ? R.global : R.top.value;
  },
  get_document: (_: Realm, self: Platform) => wrap(windowState(self).document),
  get_name: (_: Realm, self: Platform) => windowState(self).name,
  set_name(_: Realm, self: Platform, value: string): void {
    windowState(self).name = value;
  },
  get_location: (R: Realm, self: Platform) =>
    cached(runtime(windowState(self)), 'location', () =>
      create(R, IFACE.Location, LocationImpl, [{ window: self as WindowImpl }]),
    ),
  get_history: (R: Realm, self: Platform) =>
    cached(runtime(windowState(self)), 'history', () =>
      create(R, IFACE.History, HistoryImpl, [{ window: self as WindowImpl }]),
    ),
  get_navigator: (R: Realm, self: Platform) =>
    cached(runtime(windowState(self)), 'navigator', () =>
      create(R, IFACE.Navigator, NavigatorImpl, [{ window: self as WindowImpl }]),
    ),
  get_clientInformation: (R: Realm, self: Platform) => Window.get_navigator(R, self),
  get_screen: (R: Realm, self: Platform) =>
    cached(runtime(windowState(self)), 'screen', () =>
      create(R, IFACE.Screen, ScreenImpl, [{ window: self as WindowImpl }]),
    ),
  get_locationbar: (R: Realm, self: Platform) => bar(R, self),
  get_menubar: (R: Realm, self: Platform) => bar(R, self),
  get_personalbar: (R: Realm, self: Platform) => bar(R, self),
  get_scrollbars: (R: Realm, self: Platform) => bar(R, self),
  get_statusbar: (R: Realm, self: Platform) => bar(R, self),
  get_toolbar: (R: Realm, self: Platform) => bar(R, self),
  get_status: () => '',
  set_status: () => {},
  close(R: Realm, self: Platform): void {
    const state = windowState(self);
    if (state.realm.frame === undefined && hooks.allowedToNavigate(incumbentRealm(R), state.realm)) {
      closeWindow(state);
    }
  },
  get_closed: (_: Realm, self: Platform) => windowState(self).closed,
  stop(_: Realm, self: Platform): void {
    const realm = windowState(self).realm;
    realm.requests.abort();
    realm.requests = new AbortController();
  },
  focus: () => {},
  blur: () => {},
  get_length: (_: Realm, self: Platform) => hooks.frames(windowState(self).realm).length,
  get_opener(_: Realm, self: Platform): unknown {
    const opener = windowState(self).opener;
    return opener === undefined ? null : opener;
  },
  set_opener(_: Realm, self: Platform, value: unknown): void {
    windowState(self).opener = value;
  },
  get_frameElement(_: Realm, self: Platform): object | null {
    const frame = windowState(self).realm.frame;
    return frame === undefined ? null : wrap(frame.element);
  },
  open(R: Realm, self: Platform, url = '', target = '', features = ''): object | null {
    const realm = windowState(self).realm;
    const parsed = url === '' ? null : parseURL(realm.document, url);
    if (url !== '' && parsed === null) {
      throw domException(R, 'SyntaxError', `'${url}' is not a valid URL.`);
    }
    return hooks.openWindow(realm, parsed?.href ?? '', target === '' ? '_blank' : target, features);
  },
  get_originAgentCluster: () => false,
  alert(R: Realm): void {
    R.notImplemented?.("Window's alert() method");
  },
  confirm(R: Realm): boolean {
    R.notImplemented?.("Window's confirm() method");
    return false;
  },
  prompt(R: Realm): string | null {
    R.notImplemented?.("Window's prompt() method");
    return null;
  },
  print(R: Realm): void {
    R.notImplemented?.('window.print');
  },
  postMessage(R: Realm, self: Platform, message: unknown, options: unknown, transfer: object[] = []): void {
    const state = windowState(self);
    const incumbent = incumbentRealm(R);
    const origin = new URL(originOf(windowState(incumbent.window!).document)).origin;
    let targetOrigin =
      typeof options === 'string' ? options : ((options as { targetOrigin?: string }).targetOrigin ?? '/');
    if (targetOrigin === '/') {
      targetOrigin = origin;
    } else if (targetOrigin !== '*') {
      const parsed = parseURL(state.document, targetOrigin);
      if (parsed === null) {
        throw domException(R, 'SyntaxError', `Invalid target origin '${targetOrigin}'.`);
      }
      targetOrigin = parsed.origin;
    }
    const transferList = typeof options === 'string' ? transfer : (options as StructuredSerializeOptions).transfer!;
    const serialized = structuredSerializeWithTransfer(R, message, transferList);
    const source = incumbent.global;
    setTimeout(() => {
      if (state.closed || (targetOrigin !== '*' && targetOrigin !== new URL(originOf(state.document)).origin)) {
        return;
      }
      let data: unknown = null;
      let type = 'message';
      receivedPorts.length = 0;
      try {
        data = structuredDeserializeWithTransfer(R, serialized);
      } catch {
        type = 'messageerror';
      }
      const ports = Object.freeze(receivedPorts.splice(0));
      fire(R, globalOf(state), type, { data, origin, source, lastEventId: '', ports }, IFACE.MessageEvent);
    }, 0);
  },
  captureEvents: () => {},
  releaseEvents: () => {},
  get_event: (_: Realm, self: Platform) => windowState(self).currentEvent,
  get_origin: (_: Realm, self: Platform) => new URL(originOf(windowState(self).document)).origin,
  get_isSecureContext(_: Realm, self: Platform): boolean {
    let top = windowState(self).realm;
    while (top.frame !== undefined) {
      top = top.frame.parent;
    }
    const url = new URL(documentState(top.document).url);
    const origin = URL.parse(originOf(top.document));
    return (
      url.protocol === 'data:' ||
      /^about:(blank|srcdoc)$/.test(url.href.replace(/[?#].*$/, '')) ||
      trustworthy(url) ||
      (origin !== null && trustworthy(origin))
    );
  },
  get_crossOriginIsolated: () => false,
  reportError: (R: Realm, _: Platform, error: unknown) => reportException(R, error),
  btoa(R: Realm, _: Platform, data: string): string {
    for (let i = 0; i < data.length; i++) {
      if (data.charCodeAt(i) > 0xff) {
        throw domException(
          R,
          'InvalidCharacterError',
          'The string to be encoded contains characters outside of the Latin1 range.',
        );
      }
    }
    return Buffer.from(data, 'latin1').toString('base64');
  },
  atob: (R: Realm, _: Platform, data: string) => forgivingBase64Decode(R, data),
  setTimeout: (R: Realm, self: Platform, handler: unknown, timeout = 0, ...args: unknown[]) =>
    timerInitialization(R, self, handler, timeout, args, false),
  clearTimeout: (_: Realm, self: Platform, id = 0) => clearTimer(self, id),
  setInterval: (R: Realm, self: Platform, handler: unknown, timeout = 0, ...args: unknown[]) =>
    timerInitialization(R, self, handler, timeout, args, true),
  clearInterval: (_: Realm, self: Platform, id = 0) => clearTimer(self, id),
  queueMicrotask(R: Realm, _: Platform, callback: Callable): void {
    queueMicrotask(() => {
      try {
        Reflect.apply(callback, undefined, []);
      } catch (error) {
        reportException(R, error);
      }
    });
  },
  structuredClone: (R: Realm, _: Platform, value: unknown, options: StructuredSerializeOptions) =>
    structuredClone(R, value, options.transfer),
  requestAnimationFrame: (R: Realm, self: Platform, callback: Callable) =>
    windowState(self).closed ? 0 : requestFrame(R, callback),
  cancelAnimationFrame: (R: Realm, _: Platform, id: number) => cancelFrame(R, id),
  get_localStorage(R: Realm, self: Platform): object {
    const state = windowState(self);
    checkSandboxedOrigin(R, state.document);
    return cached(runtime(state), 'localStorage', () => storageObject(R, state, 'local'));
  },
  get_sessionStorage(R: Realm, self: Platform): object {
    const state = windowState(self);
    checkSandboxedOrigin(R, state.document);
    return cached(runtime(state), 'sessionStorage', () => storageObject(R, state, 'session'));
  },
  get_innerWidth: (_: Realm, self: Platform) => runtime(windowState(self)).innerWidth,
  get_innerHeight: (_: Realm, self: Platform) => runtime(windowState(self)).innerHeight,
  get_outerWidth: (_: Realm, self: Platform) => runtime(windowState(self)).innerWidth,
  get_outerHeight: (_: Realm, self: Platform) => runtime(windowState(self)).innerHeight,
  get_scrollX: (_: Realm, self: Platform) => runtime(windowState(self)).scrollX,
  get_pageXOffset: (_: Realm, self: Platform) => runtime(windowState(self)).scrollX,
  get_scrollY: (_: Realm, self: Platform) => runtime(windowState(self)).scrollY,
  get_pageYOffset: (_: Realm, self: Platform) => runtime(windowState(self)).scrollY,
  get_screenX: () => 0,
  get_screenLeft: () => 0,
  get_screenY: () => 0,
  get_screenTop: () => 0,
  get_devicePixelRatio: () => 1,
  moveTo: () => {},
  moveBy: () => {},
  resizeTo: () => {},
  resizeBy: () => {},
  scroll: (R: Realm, self: Platform, ...args: unknown[]) => scrolled(R, scrollWindow(R, self, args, false)),
  scrollTo: (R: Realm, self: Platform, ...args: unknown[]) => scrolled(R, scrollWindow(R, self, args, false)),
  scrollBy: (R: Realm, self: Platform, ...args: unknown[]) => scrolled(R, scrollWindow(R, self, args, true)),
  matchMedia(R: Realm, self: Platform, query: string): object {
    const document = windowState(self).document;
    const media = binding.mediaText(document, query);
    const list = create(R, IFACE.MediaQueryList, MediaQueryListImpl, [
      { window: self as WindowImpl, media, matches: binding.matchMedia(document, media) },
    ]);
    let lists = mediaLists.get(R);
    if (lists === undefined) {
      lists = { all: new Set(), held: new Set() };
      mediaLists.set(R, lists);
    }
    const ref = new WeakRef(list);
    lists.all.add(ref);
    mediaListRegistry.register(list, { all: lists.all, ref });
    return list;
  },
};

export const scrolled = (R: Realm, promise: Promise<unknown> | undefined): Promise<unknown> => {
  if (promise !== undefined) {
    return promise;
  }
  const result = new R.intrinsics.Object() as { interrupted: boolean };
  result.interrupted = false;
  return R.intrinsics.Promise.resolve(result);
};

export const scrollWindow = (R: Realm, self: Platform, args: unknown[], relative: boolean): Promise<unknown> => {
  const data = runtime(windowState(self));
  const { left: x, top: y, behavior } = scrollArguments(args);
  const nextX = x === undefined ? data.scrollX : (relative ? data.scrollX : 0) + x;
  const nextY = y === undefined ? data.scrollY : (relative ? data.scrollY : 0) + y;
  const root = documentElementOf(windowState(self).document);
  const extent = root === 0 ? null : metrics(root);
  const maxX = extent === null ? 0 : Math.max(0, extent.scrollWidth - data.innerWidth);
  const maxY = extent === null ? 0 : Math.max(0, extent.scrollHeight - data.innerHeight);
  const to = { left: Math.min(Math.max(0, nextX), maxX), top: Math.min(Math.max(0, nextY), maxY) };
  const position = {
    get left() {
      return data.scrollX;
    },
    set left(value: number) {
      data.scrollX = value;
    },
    get top() {
      return data.scrollY;
    },
    set top(value: number) {
      data.scrollY = value;
    },
  };
  return performScroll(R, data, wrap(windowState(self).document)!, root, behavior, to, position, relative);
};

const mediaLists = new WeakMap<Realm, { all: Set<WeakRef<object>>; held: Set<object> }>();

const mediaListRegistry = new FinalizationRegistry<{ all: Set<WeakRef<object>>; ref: WeakRef<object> }>(
  ({ all, ref }) => {
    all.delete(ref);
  },
);

const listens = (target: Platform): boolean =>
  EventTargetImpl.peekListeners(target as EventTargetImpl)
    ?.get('change')
    ?.some((listener) => !listener.removed) === true;

hooks.mediaListenersChanged = (target) => {
  const lists = mediaLists.get(EventTargetStateImpl.state(mediaState(target).window).realm);
  if (lists === undefined) {
    return;
  }
  const object = proxyOf(target);
  if (listens(target)) {
    lists.held.add(object);
  } else {
    lists.held.delete(object);
  }
};

export const reportMediaChanges = (R: Realm): void => {
  const lists = mediaLists.get(R);
  if (lists === undefined) {
    return;
  }
  const results = new Map<string, boolean>();
  const changed: [object, MediaQueryListState][] = [];
  for (const ref of lists.all) {
    const list = ref.deref();
    if (list === undefined) {
      lists.all.delete(ref);
      continue;
    }
    const target = Platform.unwrap(list)!;
    if (listens(target)) {
      lists.held.add(list);
    } else {
      lists.held.delete(list);
    }
    const state = mediaState(target);
    let matches = results.get(state.media);
    if (matches === undefined) {
      matches = binding.matchMedia(windowState(state.window).document, state.media);
      results.set(state.media, matches);
    }
    if (matches !== state.matches) {
      state.matches = matches;
      changed.push([list, state]);
    }
  }
  for (const [list, state] of changed) {
    const event = createEvent(
      R,
      IFACE.MediaQueryListEvent,
      'change',
      { media: state.media, matches: state.matches },
      undefined,
      true,
    );
    dispatch(R, Platform.unwrap(event)!, list);
  }
};

class MediaQueryListImpl extends EventTargetStateImpl<MediaQueryListState> {}

const mediaState = (self: Platform): MediaQueryListState => EventTargetStateImpl.state(self as MediaQueryListImpl);

const MediaQueryList = {
  get_media: (_: Realm, self: Platform) => mediaState(self).media,
  get_matches(_: Realm, self: Platform): boolean {
    const state = mediaState(self);
    return binding.matchMedia(windowState(state.window).document, state.media);
  },
  addListener(R: Realm, self: Platform, callback: object | null): void {
    addEventListener(R, self as MediaQueryListImpl, 'change', callback, false);
  },
  removeListener(_: Realm, self: Platform, callback: object | null): void {
    removeEventListener(self as MediaQueryListImpl, 'change', callback, false);
  },
};

const bar = (R: Realm, self: Platform): object =>
  cached(runtime(windowState(self)), 'bars', () =>
    create(R, IFACE.BarProp, BarPropImpl, [{ window: self as WindowImpl }]),
  );

class BroadcastChannelImpl extends EventTargetStateImpl<ChannelState> {}

const channels = new Set<WeakRef<BroadcastChannelImpl>>();
const channelRefs = new WeakMap<BroadcastChannelImpl, WeakRef<BroadcastChannelImpl>>();
const heldChannels = new WeakMap<Realm, Set<BroadcastChannelImpl>>();
const channelRegistry = new FinalizationRegistry<WeakRef<BroadcastChannelImpl>>((ref) => {
  channels.delete(ref);
});

const dropChannel = (channel: BroadcastChannelImpl, state = channelState(channel)): void => {
  const ref = channelRefs.get(channel);
  if (ref !== undefined) {
    channels.delete(ref);
    channelRefs.delete(channel);
    channelRegistry.unregister(ref);
  }
  heldChannels.get(state.realm)?.delete(channel);
};

const listensMessages = (target: Platform): boolean =>
  EventTargetImpl.peekListeners(target as EventTargetImpl)
    ?.get('message')
    ?.some((listener) => !listener.removed) === true;

hooks.channelListenersChanged = (target) => {
  const channel = target as BroadcastChannelImpl;
  const state = channelState(channel);
  if (state.closed) {
    return;
  }
  if (listensMessages(target)) {
    let held = heldChannels.get(state.realm);
    if (held === undefined) {
      held = new Set();
      heldChannels.set(state.realm, held);
    }
    held.add(channel);
  } else {
    heldChannels.get(state.realm)?.delete(channel);
  }
};

onWindowClosed((R) => {
  const held = heldChannels.get(R);
  if (held !== undefined) {
    for (const channel of held) {
      dropChannel(channel);
    }
    held.clear();
    heldChannels.delete(R);
  }
  for (const ref of channels) {
    const channel = ref.deref();
    if (channel === undefined) {
      channels.delete(ref);
      continue;
    }
    if (EventTargetStateImpl.state(channel).realm === R) {
      dropChannel(channel);
    }
  }
});

const channelState = (self: Platform): ChannelState => EventTargetStateImpl.state(self as BroadcastChannelImpl);

const storageKey = (document: number): string => {
  const origin = new URL(originOf(document)).origin;
  return origin === 'null' ? `${origin} ${document}` : origin;
};

const BroadcastChannel = {
  construct(R: Realm, newTarget: AnyConstructor, name: string): object {
    const state = { realm: R, name, key: storageKey(R.document), closed: false };
    const object = create(R, IFACE.BroadcastChannel, BroadcastChannelImpl, [state], newTarget);
    const channel = Platform.unwrap(object) as BroadcastChannelImpl;
    const ref = new WeakRef(channel);
    channelRefs.set(channel, ref);
    channels.add(ref);
    channelRegistry.register(channel, ref, ref);
    return object;
  },
  get_name: (_: Realm, self: Platform) => channelState(self).name,
  postMessage(R: Realm, self: Platform, message: unknown): void {
    const state = channelState(self);
    if (state.closed) {
      throw domException(R, 'InvalidStateError', 'The channel is closed.');
    }
    const serialized = structuredSerializeWithTransfer(R, message, []);
    const origin = new URL(originOf(state.realm.document)).origin;
    for (const ref of channels) {
      const channel = ref.deref();
      if (channel === undefined) {
        channels.delete(ref);
        continue;
      }
      const target = EventTargetStateImpl.state(channel);
      const window = target.realm.window;
      if (window === undefined || windowState(window).closed) {
        dropChannel(channel, target);
        continue;
      }
      if (channel === self || target.name !== state.name || target.key !== state.key) {
        continue;
      }
      queueTask(
        target.realm,
        () => {
          if (target.closed) {
            return;
          }
          let data: unknown = null;
          let type = 'message';
          try {
            data = structuredDeserializeWithTransfer(target.realm, serialized);
          } catch {
            type = 'messageerror';
          }
          fire(target.realm, objectOf(channel), type, { data, origin }, IFACE.MessageEvent);
        },
        0,
      );
    }
  },
  close(_: Realm, self: Platform): void {
    const channel = self as BroadcastChannelImpl;
    const state = channelState(channel);
    state.closed = true;
    dropChannel(channel, state);
  },
};

export class MessagePortImpl extends EventTargetStateImpl<PortState> {}
class MessageChannelImpl extends StateImpl<{ port1: object; port2: object }> {}

const portState = (self: Platform): PortState => EventTargetStateImpl.state(self as MessagePortImpl);

const receivedPorts: object[] = [];

const createPort = (R: Realm, state: PortState): object => {
  const object = create(R, IFACE.MessagePort, MessagePortImpl, [state]);
  state.realm = R;
  state.object = Platform.unwrap(object) as MessagePortImpl;
  return object;
};

const deliverMessage = (state: PortState): void => {
  queueTask(
    state.realm,
    () => {
      const message = state.object === undefined ? undefined : state.messages.shift();
      if (message === undefined) {
        return;
      }
      let data: unknown = null;
      let type = 'message';
      receivedPorts.length = 0;
      try {
        data = structuredDeserializeWithTransfer(state.realm, message);
      } catch {
        type = 'messageerror';
      }
      const ports = Object.freeze(receivedPorts.splice(0));
      fire(
        state.realm,
        objectOf(state.object!),
        type,
        { data, origin: '', lastEventId: '', source: null, ports },
        IFACE.MessageEvent,
      );
    },
    0,
  );
};

const startPort = (state: PortState): void => {
  if (!state.enabled) {
    state.enabled = true;
    state.messages.forEach(() => deliverMessage(state));
  }
};

serializableInterfaces.set(IFACE.MessagePort, {
  serialize(R: Realm): never {
    throw domException(R, 'DataCloneError', 'A MessagePort can only be transferred.');
  },
  deserialize(R: Realm, data: unknown): object {
    const port = createPort(R, data as PortState);
    receivedPorts.push(port);
    return port;
  },
  isDetached: (value: Platform) => portState(value).object !== value,
  transfer(_: Realm, value: Platform): PortState {
    const state = portState(value);
    state.object = undefined;
    state.enabled = false;
    return state;
  },
});

hooks.eventHandlerSet = (target, type) => {
  if (type === 'message' && Platform.iface(target as Platform) === IFACE.MessagePort) {
    startPort(EventTargetStateImpl.state(target as MessagePortImpl));
  }
};

const MessageChannel = {
  construct(R: Realm, newTarget: AnyConstructor): object {
    const first: PortState = { realm: R, entangled: undefined, messages: [], enabled: false, object: undefined };
    const second: PortState = { ...first, messages: [], entangled: first };
    first.entangled = second;
    const ports = { port1: createPort(R, first), port2: createPort(R, second) };
    return create(R, IFACE.MessageChannel, MessageChannelImpl, [ports], newTarget);
  },
  get_port1: (_: Realm, self: Platform) => StateImpl.state(self as MessageChannelImpl).port1,
  get_port2: (_: Realm, self: Platform) => StateImpl.state(self as MessageChannelImpl).port2,
};

const MessagePort = {
  postMessage(R: Realm, self: Platform, message: unknown, options: unknown = []): void {
    const state = portState(self);
    const transfer = Array.isArray(options)
      ? (options as object[])
      : ((options as StructuredSerializeOptions | undefined)?.transfer ?? []);
    if (transfer.some((item) => Platform.unwrap(item) === self)) {
      throw domException(R, 'DataCloneError', 'A port cannot transfer itself.');
    }
    const serialized = structuredSerializeWithTransfer(R, message, transfer);
    const target = state.entangled;
    if (target !== undefined) {
      target.messages.push(serialized);
      if (target.enabled) {
        deliverMessage(target);
      }
    }
  },
  start: (_: Realm, self: Platform) => startPort(portState(self)),
  close(_: Realm, self: Platform): void {
    const state = portState(self);
    if (state.entangled !== undefined) {
      state.entangled.entangled = undefined;
      state.entangled = undefined;
    }
  },
};

export const windowImplementations = {
  BroadcastChannel,
  MessageChannel,
  MessagePort,
  Window,
  Location,
  History,
  Navigator,
  Screen,
  BarProp,
  Storage,
  MediaQueryList,
  PreferenceManager,
  PreferenceObject,
};

export const newRuntime = (url: string, userAgent: string, width: number, height: number): WindowRuntime => {
  return {
    timers: new Map(),
    nextTimer: 0,
    innerWidth: width,
    innerHeight: height,
    scrollX: 0,
    scrollY: 0,
    entries: [{ url, state: null }],
    index: 0,
    userAgent,
  };
};

export { windowObject, callUserObject, Platform };
