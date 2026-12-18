import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import vm from 'node:vm';

import * as toughCookie from 'tough-cookie';

import { documentState, originOf, syncDocumentBase } from '../impl/document';
import { toBytes } from '../encoding';
import { fetchWithModes, readBody, resourceHeader } from '../redirects';
import { binding, isXMLDocument } from '../native';
import {
  createDispatch,
  dispatchFetcher,
  hasHeader,
  headerPairs,
  requestInterceptor,
  send,
  upgrade,
} from './jsdom-resources';
import { documentRealm, nodeId, ownerDocumentOf } from '../wrap';
import { closeChamdomWindow, createWindow } from '../window';
import { applyCallable, isCallable, nullRecord } from '../schemas';
import type { ConstructorOptions, Dispatch, JSDOMError } from '../types/compat';
import type { CookieStore, NetworkFetcher, RequestBody, ResourceFetcher } from '../types/network';
import type { FileUrlAccess, Realm, WindowOptions } from '../types/realm';

export class CookieJar extends toughCookie.CookieJar {
  constructor(store?: toughCookie.Store | null, options?: toughCookie.CreateCookieJarOptions) {
    super(store ?? undefined, { looseMode: true, ...options });
  }
}

const jsdomError = (type: string, message: string, extra: Record<string, unknown> = {}): JSDOMError => {
  return Object.assign(new Error(message), { type, ...extra }) as JSDOMError;
};

const uncaught = (error: unknown): JSDOMError => {
  const value = error as Error | null | undefined;
  const text =
    value?.name && value.message !== undefined && value.stack ? `[${value.name}: ${value.message}]` : inspect(error);
  return jsdomError('unhandled-exception', `Uncaught ${text}`, { cause: error });
};

export class VirtualConsole extends EventEmitter {
  constructor() {
    super();
    this.on('error', () => {});
  }

  forwardTo(anyConsole: Console, { jsdomErrors }: { jsdomErrors?: 'none' | string[] } = {}): this {
    for (const method of Object.keys(anyConsole) as (keyof Console)[]) {
      const value = anyConsole[method];
      if (isCallable(value)) {
        this.on(method, (...args: unknown[]): unknown => applyCallable(value, anyConsole, args));
      }
    }
    const forward = (error: JSDOMError): void => {
      if (error.type === 'unhandled-exception') {
        anyConsole.error((error.cause as Error | undefined)?.stack);
      } else {
        anyConsole.error(error.message);
      }
    };
    if (jsdomErrors === undefined) {
      this.on('jsdomError', forward);
    } else if (Array.isArray(jsdomErrors)) {
      this.on('jsdomError', (error: JSDOMError) => {
        if (jsdomErrors.includes(error.type)) {
          forward(error);
        }
      });
    } else if (jsdomErrors !== 'none') {
      throw new TypeError('Invalid jsdomErrors option');
    }
    return this;
  }
}

const CONSOLE_METHODS = [
  'assert',
  'clear',
  'count',
  'countReset',
  'debug',
  'dir',
  'dirxml',
  'error',
  'group',
  'groupCollapsed',
  'groupEnd',
  'info',
  'log',
  'table',
  'time',
  'timeEnd',
  'timeLog',
  'trace',
  'warn',
] as const;

const consoleFor = (virtualConsole: VirtualConsole): Console => {
  const target: Record<string, unknown> = {};
  for (const method of CONSOLE_METHODS) {
    target[method] = (...args: unknown[]) => virtualConsole.emit(method, ...args);
  }
  return target as unknown as Console;
};

const jarStore = (jar: CookieJar): CookieStore => ({
  get: (url, http) => jar.getCookieStringSync(url, { http: http === true }),
  set: (url, value, http) => {
    try {
      jar.setCookieSync(value, url, { http: http === true, ignoreError: true });
    } catch {}
  },
});

const DEFAULT_USER_AGENT = `Mozilla/5.0 (${process.platform || 'unknown OS'}) AppleWebKit/537.36 (KHTML, like Gecko) jsdom/30.1.3`;

const documentFileOrigin = (document: number): string | undefined => {
  if (document === 0) {
    return undefined;
  }
  const state = documentState(document);
  if (state.sandbox !== undefined && !state.sandbox.includes('allow-same-origin')) {
    return undefined;
  }
  return originOf(document);
};

const resourceDispatch = (
  resources: ConstructorOptions['resources'],
  allowFileUrls?: FileUrlAccess,
  documentUrl?: (element: object | null) => string | undefined,
): Dispatch => {
  const options = resources === undefined || resources === 'usable' ? {} : resources;
  if (typeof options !== 'object' || options === null) {
    throw new TypeError('resources must be undefined, "usable", or an object');
  }
  return createDispatch(
    options.dispatcher,
    options.userAgent ?? DEFAULT_USER_AGENT,
    options.interceptors ?? [],
    allowFileUrls,
    documentUrl,
  );
};

const resourceFetcher = (
  dispatch: Dispatch,
  cookies: CookieStore,
  virtualConsole: VirtualConsole,
  referrer: () => string,
): ResourceFetcher => {
  const fetcher = dispatchFetcher(dispatch, cookies);
  return async (url, element, signal, request) => {
    const frame = element !== null && /^i?frame$/.test((element as Element).localName);
    try {
      const headers = { ...request.headers };
      if (!hasHeader(headers, 'referer') && referrer() !== '') {
        headers.Referer = referrer();
      }
      const result = await fetcher(url, element, signal, { ...request, headers });
      const status = result.status ?? 200;
      if (status >= 300 && status < 400 && resourceHeader(result, 'location') !== undefined) {
        return result;
      }
      const body = await readBody(result.body);
      if ((status < 200 || status > 299) && !frame) {
        throw new Error(`Resource was not loaded. Status: ${status}`);
      }
      return { ...result, body };
    } catch (cause) {
      if (element !== null && !signal.aborted) {
        const name = (element as Element).localName;
        virtualConsole.emit(
          'jsdomError',
          jsdomError('resource-loading', `Could not load ${name}: "${url}"`, { cause, url }),
        );
      }
      if (frame) {
        throw cause;
      }
      return null;
    }
  };
};

const networkFetcher =
  (dispatch: Dispatch): NetworkFetcher =>
  async (url, init) => {
    const response = await send(dispatch, url, {
      method: init.method,
      headers: Object.fromEntries(new Headers(init.headers)),
      body: init.body as RequestBody | undefined,
      signal: init.signal,
    });
    return { ...response, headers: headerPairs(response.headers) };
  };

const HTML_TYPES = new Set(['text/html']);
const XML_TYPE = /^(application|text)\/([a-z0-9.+-]*\+)?xml$|^image\/svg\+xml$/i;

const essence = (contentType: string): string => {
  return contentType.split(';')[0].trim().toLowerCase();
};

const realmOfWindow = (window: object): Realm | undefined => {
  const document = nodeId((window as { document: object }).document);
  return documentRealm(document);
};

const kWindow = Symbol('window');
const kOptions = Symbol('options');
let sharedFragmentDocument: Document | undefined;

export class JSDOM {
  [kWindow]: Window & typeof globalThis;
  [kOptions]: { virtualConsole: VirtualConsole; cookieJar: CookieJar; includeNodeLocations: boolean };

  constructor(input: unknown = '', options: ConstructorOptions = {}) {
    const contentType = options.contentType === undefined ? 'text/html' : String(options.contentType);
    const type = essence(contentType);
    const xml = XML_TYPE.test(type);
    if (!HTML_TYPES.has(type) && !xml) {
      throw new RangeError(`The given content type of "${contentType}" was not a HTML or XML content type`);
    }
    const url = options.url === undefined ? 'about:blank' : new URL(options.url).href;
    const referrer = options.referrer === undefined ? '' : new URL(options.referrer).href;
    const includeNodeLocations = Boolean(options.includeNodeLocations);
    if (includeNodeLocations && xml) {
      throw new TypeError('Cannot set includeNodeLocations to true with an XML content type');
    }
    const cookieJar = options.cookieJar ?? new CookieJar();
    const virtualConsole = options.virtualConsole ?? new VirtualConsole().forwardTo(console);
    if (!(virtualConsole instanceof VirtualConsole)) {
      throw new TypeError('virtualConsole must be an instance of VirtualConsole');
    }
    const dispatch = resourceDispatch(options.resources, options.allowFileUrls, (element) => {
      if (element !== null) {
        const id = nodeId(element);
        if (id !== 0) {
          return documentFileOrigin(ownerDocumentOf(id));
        }
      }
      const window = this[kWindow];
      return window === undefined ? url : documentFileOrigin(nodeId(window.document));
    });
    const cookies = jarStore(cookieJar);
    const runScripts = options.runScripts === undefined ? undefined : String(options.runScripts);
    if (runScripts !== undefined && runScripts !== 'dangerously' && runScripts !== 'outside-only') {
      throw new RangeError('runScripts must be undefined, "dangerously", or "outside-only"');
    }
    const pretendToBeVisual = Boolean(options.pretendToBeVisual);
    const windowOptions: WindowOptions = {
      url,
      referrer,
      html: toBytes(input) ?? String(input),
      contentType,
      isolated: runScripts !== undefined,
      runScripts: runScripts === 'dangerously',
      console: consoleFor(virtualConsole),
      cookies,
      loadSubresources: options.resources !== undefined,
      allowFileUrls: options.allowFileUrls,
      storageQuota: options.storageQuota === undefined ? undefined : Number(options.storageQuota),
      fetchResource:
        options.resources === undefined
          ? undefined
          : resourceFetcher(dispatch, cookies, virtualConsole, () => this[kWindow]?.document.URL ?? ''),
      fetchNetwork: networkFetcher(dispatch),
      openSocket: (target, headers, signal) => upgrade(dispatch, target, headers, signal),
      userAgent:
        typeof options.resources === 'object' && options.resources.userAgent !== undefined
          ? options.resources.userAgent
          : DEFAULT_USER_AGENT,
      onError: (error) => virtualConsole.emit('jsdomError', uncaught(error)),
      onCSSError: (error) =>
        virtualConsole.emit(
          'jsdomError',
          'sheetText' in error
            ? jsdomError('css-parsing', 'Could not parse CSS stylesheet', error)
            : jsdomError(
                'resource-loading',
                `Could not parse CSS @import URL "${error.url}" relative to base URL "${error.base}"`,
                { url: error.url, cause: error.cause },
              ),
        ),
      onNotImplemented: (message) =>
        virtualConsole.emit('jsdomError', jsdomError('not-implemented', `Not implemented: ${message}`)),
      visual: pretendToBeVisual,
      locations: includeNodeLocations,
      beforeLoad: (window) => options.beforeParse?.(window),
    };
    this[kOptions] = { virtualConsole, cookieJar, includeNodeLocations };
    this[kWindow] = createWindow(windowOptions);
  }

  get window(): Window & typeof globalThis {
    return this[kWindow];
  }

  get virtualConsole(): VirtualConsole {
    return this[kOptions].virtualConsole;
  }

  get cookieJar(): CookieJar {
    return this[kOptions].cookieJar;
  }

  [Symbol.dispose](): void {
    closeChamdomWindow(this[kWindow]);
  }

  serialize(): string {
    const document = nodeId(this[kWindow].document);
    if (isXMLDocument(document)) {
      const result = binding.serializeXmlChildren(document, false);
      return typeof result === 'string' ? result : '';
    }
    return binding.innerHtml(document);
  }

  nodeLocation(node: Node): unknown {
    if (!this[kOptions].includeNodeLocations) {
      throw new Error('Location information was not saved for this jsdom. Use includeNodeLocations during creation.');
    }
    const location = binding.nodeLocation(nodeId(node));
    if (location == null) {
      return undefined;
    }
    let attrs: Record<string, unknown> | undefined;
    if (location.attributes.length > 0) {
      attrs = nullRecord();
      for (const { name, span } of location.attributes) {
        attrs[name] = span;
      }
    }
    return {
      ...location.span,
      ...(attrs && { attrs }),
      ...(location.startTag && { startTag: { ...location.startTag, ...(attrs && { attrs }) } }),
      ...(location.endTag && { endTag: location.endTag }),
    };
  }

  getInternalVMContext(): vm.Context {
    const window = this[kWindow];
    if (!vm.isContext(window)) {
      throw new TypeError(
        'This jsdom was not configured to allow script running. Use the runScripts option during creation.',
      );
    }
    return window;
  }

  reconfigure(settings: { windowTop?: unknown; url?: string }): void {
    const R = realmOfWindow(this[kWindow]);
    if ('windowTop' in settings && R !== undefined) {
      R.top = { value: settings.windowTop };
    }
    if ('url' in settings) {
      let url: URL;
      try {
        url = new URL(String(settings.url));
      } catch {
        throw new TypeError(`Could not parse "${settings.url}" as a URL`);
      }
      const document = nodeId(this[kWindow].document);
      documentState(document).url = url.href;
      syncDocumentBase(document);
    }
  }

  static fragment(html = ''): DocumentFragment {
    sharedFragmentDocument ??= new JSDOM().window.document;
    const template = sharedFragmentDocument.createElement('template');
    template.innerHTML = html;
    return template.content;
  }

  static async fromFile(filename: string, options: ConstructorOptions = {}): Promise<JSDOM> {
    const normalized: ConstructorOptions = { ...options };
    if (normalized.contentType === undefined) {
      const extension = extname(filename);
      if (extension === '.xhtml' || extension === '.xht' || extension === '.xml') {
        normalized.contentType = 'application/xhtml+xml';
      }
    }
    normalized.url ??= pathToFileURL(resolve(filename)).href;
    return new JSDOM(await readFile(filename), normalized);
  }

  static async fromURL(url: string, options: ConstructorOptions = {}): Promise<JSDOM> {
    if (options.url !== undefined) {
      throw new TypeError('Cannot supply a url option when using fromURL');
    }
    if (options.contentType !== undefined) {
      throw new TypeError('Cannot supply a contentType option when using fromURL');
    }
    const requested = new URL(url);
    const normalized: ConstructorOptions = { ...options };
    if (options.referrer !== undefined) {
      normalized.referrer = new URL(options.referrer).href;
    }
    normalized.cookieJar ??= new CookieJar();
    const fetcher = dispatchFetcher(
      resourceDispatch(options.resources ?? 'usable', options.allowFileUrls, () => requested.href),
      jarStore(normalized.cookieJar),
    );
    const headers: Record<string, string> = {
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    };
    if (normalized.referrer !== undefined) {
      headers.Referer = normalized.referrer;
    }
    const response = await fetchWithModes(fetcher, () => 'null')(requested.href, null, new AbortController().signal, {
      headers,
      mode: 'navigate',
      credentials: 'include',
    });
    if (response === null) {
      throw new Error(`Could not load ${requested.href}`);
    }
    const body = await readBody(response.body);
    const status = response.status ?? 200;
    if (status < 200 || status > 299) {
      throw new Error(`Resource was not loaded. Status: ${status}`);
    }
    return new JSDOM(body, {
      ...normalized,
      url: response.urls?.at(-1) ?? requested.href,
      contentType: resourceHeader(response, 'content-type'),
    });
  }
}

export { requestInterceptor, toughCookie };
export type { ConstructorOptions } from '../types/compat';
