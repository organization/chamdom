import vm from 'node:vm';

import { decodeSubresource, encodingName } from './encoding';
import { IFACE } from './generated/ids';
import { domException } from './errors';
import { baseURL, bodyOf, documentState, fallbackBaseURL, originOf, parseURL } from './impl/document';
import { cePop, cePush, inheritParsedRegistry, throwsOnDynamicMarkupInsertion } from './impl/custom-elements';
import { noteMarkup } from './impl/dialog';
import { getAttributeValue } from './impl/element';
import { eraseEventListeners, fire, reportException, withIncumbent } from './impl/events';
import { hooks } from './impl/hooks';
import { mutations } from './impl/mutations';
import { asciiLowercase, documentElementOf } from './impl/node';
import { processMutationLog } from './impl/observers';
import { decodeDataUrl } from './impl/fetch';
import { selectedContentConnected } from './impl/select';
import { imageInserted, isImage, lazyAttribute, selectSource } from './impl/image';
import { noteDrawableCanvas } from './impl/drawable';
import { mediaConnected, mediaParserProgress, provideStableState } from './impl/embedded';
import { capabilityConnected, isCapabilityElement } from './impl/capability';
import {
  fetchExternalModule,
  fetchInlineModule,
  fetchModulePreload,
  modulesSupported,
  parseImportMap,
  registerImportMap,
  runModuleScript,
  scriptOptions,
  withActiveBase,
} from './modules';
import {
  firstChildOf,
  forEachDescendant,
  following,
  isElementId,
  isShadowRootId,
  kindOf,
  nextSiblingOf,
  parentOf,
  rootOf,
} from './impl/tree';
import { loadImports, styleBlockFailed, styleSheetText, updateStyleBlock, whenImportsLoaded } from './impl/style';
import {
  Namespace,
  NamespaceCode,
  NodeField,
  NodeFlag,
  NodeType,
  binding,
  elementLocalName,
  isXMLDocument,
  namespaceOf,
  read,
  resourceCount,
  write,
} from './native';
import { type EventTargetImpl, EventTargetStateImpl } from './objects';
import { Platform } from './platform';
import { referrerFor, referrerPolicy, resourceBody } from './redirects';
import { onWindowClosed } from './impl/release';
import { documentRealm, ownerDocumentOf, peekWrapper, wrap } from './wrap';
import type { WindowState } from './types/common';
import type { DocumentState, SanitizerConfig } from './types/dom';
import type { BufferedFetcher, FetchedResource, FetchRequest } from './types/network';
import type {
  HTMLStream,
  LoadedResource as Fetched,
  ModuleScript,
  ParserInput,
  ParserSession,
  PreparedScript,
  Realm,
  ScriptResult,
} from './types/realm';

export const CANCELED = Symbol('canceled');

const documentPolicies = new WeakMap<DocumentState, string>();

export const documentReferrerPolicy = (document: number): string => documentPolicies.get(documentState(document)) ?? '';

export const documentOrigin = (document: number): string => {
  try {
    return new URL(originOf(document)).origin;
  } catch {
    return 'null';
  }
};

export const moduleCORS = (attribute: string | null): Pick<FetchRequest, 'mode' | 'credentials'> => ({
  mode: 'cors',
  credentials: attribute !== null && asciiLowercase(attribute) === 'use-credentials' ? 'include' : 'same-origin',
});

export const potentialCORS = (
  attribute: string | null,
  sameOriginFallback = false,
): Pick<FetchRequest, 'mode' | 'credentials'> => {
  const credentials = attribute !== null && asciiLowercase(attribute) !== 'use-credentials' ? 'same-origin' : 'include';
  return { mode: attribute !== null ? 'cors' : sameOriginFallback ? 'same-origin' : 'no-cors', credentials };
};

export const resourceRequest = (
  document: number,
  url: string,
  policy: string,
  referrer = documentState(document).url,
  accept?: string,
  cors: Pick<FetchRequest, 'mode' | 'credentials'> = {},
): FetchRequest => {
  const headers: Record<string, string> = {};
  if (accept !== undefined) {
    headers.accept = accept;
  }
  const value = referrerFor(referrer, url, policy || documentReferrerPolicy(document));
  if (value !== '') {
    headers.referer = value;
  }
  return { headers, ...cors, origin: documentOrigin(document) };
};

const classicRequest = (document: number, element: number, url: string): FetchRequest =>
  resourceRequest(
    document,
    url,
    referrerPolicy(getAttributeValue(element, 'referrerpolicy')),
    undefined,
    undefined,
    potentialCORS(getAttributeValue(element, 'crossorigin')),
  );

const fetchText = (
  R: Realm,
  job: { url: string; muted?: boolean; encoding?: string },
  element: number,
): Promise<Fetched> => {
  const signal = R.requests.signal;
  const document = ownerDocumentOf(element);
  return R.fetchResource!(job.url, wrap(element), signal, classicRequest(document, element, job.url)).then(
    (result) => {
      const bytes = resourceBody(result);
      if (signal.aborted || bytes === null) {
        return signal.aborted ? CANCELED : null;
      }
      job.muted = (result as FetchedResource).tainting === 'opaque';
      job.url = (result as FetchedResource).urls?.at(-1) ?? job.url;
      const contentType = result instanceof Uint8Array ? undefined : result!.contentType;
      return decodeSubresource(bytes, contentType, job.encoding ?? documentState(document).encoding);
    },
    () => (signal.aborted ? CANCELED : null),
  );
};

export const delayLoad = (document: number): (() => void) => {
  const state = documentState(document);
  state.loadDelay++;
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    state.loadDelay--;
    if (state.loadDelay === 0 && state.loadReady !== undefined) {
      const ready = state.loadReady;
      state.loadReady = undefined;
      ready();
    }
  };
};

export const whenLoaded = (document: number, callback: () => void): void => {
  const state = documentState(document);
  if (state.loadDelay === 0) {
    callback();
  } else {
    state.loadReady = callback;
  }
};

const prepared = new Map<number, PreparedScript>();
const blockingSheets = new Map<number, (() => void)[]>();
const loadingSheets = new Map<number, Set<number>>();
const sheetWaiters = new Map<number, (() => void)[]>();

const renderBlocking = new Map<number, Set<number>>();
const implicitlyBlocking = new Set<number>();
const expectLinks = new Map<number, Set<number>>();

const allowsRenderBlocking = (document: number): boolean =>
  !isXMLDocument(document) && bodyOf(document) === 0 && documentState(document).readyState === 'loading';

const blocksRender = (id: number): boolean =>
  asciiLowercase(getAttributeValue(id, 'blocking') ?? '')
    .split(/[\t\n\f\r ]+/)
    .includes('render');

const blockRendering = (document: number, id: number): void => {
  if (allowsRenderBlocking(document)) {
    const set = renderBlocking.get(document) ?? new Set<number>();
    set.add(id);
    renderBlocking.set(document, set);
  }
};

const unblockRendering = (document: number, id: number): void => {
  implicitlyBlocking.delete(id);
  const set = renderBlocking.get(document);
  if (set?.delete(id) && set.size === 0) {
    renderBlocking.delete(document);
  }
};

const expectedElementParsed = (document: number, fragment: string): boolean => {
  if (binding.elementById(document, fragment) !== 0) {
    return true;
  }
  for (let node = following(document, document); node !== 0; node = following(node, document)) {
    if (
      kindOf(node) === NodeType.ELEMENT &&
      elementLocalName(node) === 'a' &&
      getAttributeValue(node, 'name') === fragment
    ) {
      return true;
    }
  }
  return false;
};

const mediaMatches = (document: number, id: number): boolean => {
  const media = getAttributeValue(id, 'media');
  return media === null || binding.matchMedia(document, media);
};

const expectedFragment = (document: number, link: number): string | null => {
  const href = getAttributeValue(link, 'href');
  const target = href === null ? null : parseURL(document, href);
  return target !== null &&
    target.hash.length > 1 &&
    target.href.split('#')[0] === documentState(document).url.split('#')[0]
    ? decodeURIComponent(target.hash.slice(1))
    : null;
};

const expectLink = (document: number, link: number): void => {
  if (blocksRender(link) && mediaMatches(document, link) && expectedFragment(document, link) !== null) {
    const links = expectLinks.get(document) ?? new Set<number>();
    links.add(link);
    expectLinks.set(document, links);
    blockRendering(document, link);
  }
};

const collectExpectLinks = (document: number): void => {
  for (let node = following(document, document); node !== 0; node = following(node, document)) {
    if (
      kindOf(node) === NodeType.ELEMENT &&
      namespaceOf(node) === NamespaceCode.HTML &&
      elementLocalName(node) === 'link' &&
      asciiLowercase(getAttributeValue(node, 'rel') ?? '')
        .split(/[\t\n\f\r ]+/)
        .includes('expect')
    ) {
      expectLink(document, node);
    }
  }
};

const checkExpectLinks = (document: number): void => {
  for (const link of expectLinks.get(document) ?? []) {
    const fragment = expectedFragment(document, link);
    if (
      (read(link, NodeField.KIND) & NodeFlag.CONNECTED) === 0 ||
      !blocksRender(link) ||
      !mediaMatches(document, link) ||
      fragment === null ||
      expectedElementParsed(document, fragment)
    ) {
      expectLinks.get(document)!.delete(link);
      unblockRendering(document, link);
    }
  }
};

hooks.renderBlocked = (document) => {
  checkExpectLinks(document);
  for (const id of renderBlocking.get(document) ?? []) {
    if (
      (read(id, NodeField.KIND) & NodeFlag.CONNECTED) === 0 ||
      ownerDocumentOf(id) !== document ||
      (!implicitlyBlocking.has(id) && !blocksRender(id))
    ) {
      unblockRendering(document, id);
    }
  }
  return renderBlocking.has(document) || allowsRenderBlocking(document);
};

const afterBlockingSheets = (document: number, callback: () => void): boolean => {
  if ((loadingSheets.get(document)?.size ?? 0) === 0) {
    return false;
  }
  const waiters = sheetWaiters.get(document) ?? [];
  waiters.push(callback);
  sheetWaiters.set(document, waiters);
  return true;
};

const sheetSettled = (document: number, link: number): void => {
  const loading = loadingSheets.get(document);
  if (loading === undefined || !loading.delete(link) || loading.size > 0) {
    return;
  }
  loadingSheets.delete(document);
  const waiters = sheetWaiters.get(document) ?? [];
  sheetWaiters.delete(document);
  waiters.forEach((callback) => callback());
};
const linkURLs = new Map<number, string>();
const dirtyLinks = new Set<number>();
const enabledLinks = new Set<number>();

export const linkDisabledRemoved = (id: number): void => {
  enabledLinks.add(id);
};

const responseOriginClean = (result: Uint8Array | FetchedResource | null): boolean =>
  result === null || result instanceof Uint8Array || result.tainting !== 'opaque';
const requestedLinks = new Map<number, string>();
const preloadedLinks = new Map<number, string>();
const inOrderScripts = new Map<number, number[]>();
const asyncCleared = new Set<number>();

export const JAVASCRIPT_TYPES = new Set([
  'application/ecmascript',
  'application/javascript',
  'application/x-ecmascript',
  'application/x-javascript',
  'text/ecmascript',
  'text/javascript',
  'text/javascript1.0',
  'text/javascript1.1',
  'text/javascript1.2',
  'text/javascript1.3',
  'text/javascript1.4',
  'text/javascript1.5',
  'text/jscript',
  'text/livescript',
  'text/x-ecmascript',
  'text/x-javascript',
]);

const sessions = new WeakMap<DocumentState, ParserSession>();

const inputs = new WeakMap<DocumentState, ParserInput>();

const noteInput = (document: number, text: string): void => {
  noteMarkup(text);
  const state = documentState(document);
  const input = inputs.get(state) ?? { version: 0, speculated: -1, tail: '', shadowRoots: false };
  input.version++;
  input.shadowRoots ||= /shadowrootmode/i.test(input.tail + text);
  input.tail = text.slice(-13);
  inputs.set(state, input);
};

const stripWhitespace = (value: string): string => value.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '');

const isScript = (id: number): boolean =>
  (namespaceOf(id) === NamespaceCode.HTML || namespaceOf(id) === NamespaceCode.SVG) &&
  elementLocalName(id) === 'script';

const scriptSource = (id: number): string | null =>
  namespaceOf(id) === NamespaceCode.SVG
    ? (getAttributeValue(id, 'href') ?? binding.getAttributeNs(id, Namespace.XLINK, 'href'))
    : getAttributeValue(id, 'src');

const scriptType = (id: number): 'classic' | 'module' | 'importmap' | null => {
  const type = getAttributeValue(id, 'type');
  const language = getAttributeValue(id, 'language');
  if (type === '' || (type === null && (language === null || language === ''))) {
    return 'classic';
  }
  if (JAVASCRIPT_TYPES.has(asciiLowercase(type === null ? `text/${language}` : stripWhitespace(type)))) {
    return 'classic';
  }
  const block = asciiLowercase(type ?? '');
  return modulesSupported && namespaceOf(id) === NamespaceCode.HTML && (block === 'module' || block === 'importmap')
    ? block
    : null;
};

const runsForWindowLoad = (id: number): boolean => {
  const event = getAttributeValue(id, 'event');
  const target = getAttributeValue(id, 'for');
  if (event === null || target === null) {
    return true;
  }
  return (
    asciiLowercase(stripWhitespace(target)) === 'window' &&
    /^onload(?:\(\))?$/.test(asciiLowercase(stripWhitespace(event)))
  );
};

const childText = (id: number): string => {
  let text = '';
  for (let child = firstChildOf(id); child !== 0; child = nextSiblingOf(child)) {
    const kind = kindOf(child);
    if (kind === NodeType.TEXT || kind === NodeType.CDATA_SECTION) {
      text += binding.data(child);
    }
  }
  return text;
};

export const runScript = (
  R: Realm,
  code: string,
  filename: string,
  lineOffset = 0,
  base?: string,
  element = 0,
  muted = false,
): unknown => {
  if (R.context === undefined) {
    throw new Error('chamdom: scripts run only in isolated windows');
  }
  try {
    return withActiveBase(
      base ?? baseURL(R.document),
      () =>
        withIncumbent(R, (): unknown =>
          vm.runInContext(code, R.context!, { filename, lineOffset, ...scriptOptions(R, base, element) }),
        ),
      element,
    );
  } catch (error) {
    reportException(R, error, muted);
    return undefined;
  }
};

let executing = 0;

const evaluate = (
  R: Realm,
  document: number,
  script: number,
  code: string | ModuleScript,
  filename: string,
  lineOffset: number,
  session: ParserSession | undefined,
  external: boolean,
  muted = false,
): void => {
  if (session !== undefined) {
    const blocking = blockingSheets.get(document);
    blockingSheets.delete(document);
    blocking?.forEach((finish) => finish());
  }
  const state = documentState(document);
  const previous = state.currentScript;
  const module = typeof code !== 'string';
  state.currentScript = module || isShadowRootId(rootOf(script)) ? 0 : script;
  const ignoreWrites = external || module;
  if (ignoreWrites) {
    state.ignoreDestructiveWrites++;
  }
  const checkpoint = session !== undefined && executing === 0;
  if (checkpoint) {
    provideStableState();
  }
  executing++;
  try {
    if (module) {
      runModuleScript(code);
    } else {
      const base = external ? (muted ? 'about:blank' : filename) : baseURL(document);
      runScript(R, code, filename, lineOffset, base, script, muted);
    }
  } finally {
    executing--;
  }
  if (checkpoint) {
    provideStableState();
  }
  if (ignoreWrites) {
    state.ignoreDestructiveWrites--;
  }
  state.currentScript = previous;
  if (external) {
    fire(R, wrap(script)!, 'load');
  }
};

const executeScript = (R: Realm, script: number, session?: ParserSession): void => {
  const job = prepared.get(script);
  if (job === undefined) {
    return;
  }
  prepared.delete(script);
  try {
    if (
      job.code === CANCELED ||
      job.code === undefined ||
      ownerDocumentOf(script) !== job.document ||
      !isActive(R, job.document)
    ) {
      return;
    }
    if (job.code === null) {
      fire(R, wrap(script)!, 'error');
      return;
    }
    evaluate(R, job.document, script, job.code, job.url, job.line ?? 0, session, job.line === undefined, job.muted);
  } finally {
    unblockRendering(job.document, script);
    job.release?.();
  }
};

const loadScriptNow = (R: Realm, url: string): Fetched | undefined => {
  if (url.startsWith('data:')) {
    const decoded = decodeDataUrl(url);
    return decoded === null ? null : new TextDecoder().decode(decoded.bytes);
  }
  return R.fetchResource === undefined ? (R.loadResource?.(url) ?? null) : undefined;
};

const fetchScript = (R: Realm, script: number): Promise<ScriptResult> => {
  const job = prepared.get(script)!;
  if (job.module !== undefined) {
    return job.module;
  }
  const code = loadScriptNow(R, job.url);
  return code === undefined ? fetchText(R, job, script) : Promise.resolve(code);
};

const runInOrder = (R: Realm, document: number): void => {
  const list = inOrderScripts.get(document) ?? [];
  while (list.length > 0 && prepared.get(list[0])?.code !== undefined) {
    executeScript(R, list.shift()!);
  }
  if (list.length === 0) {
    inOrderScripts.delete(document);
  }
};

const scheduleScript = (R: Realm, document: number, script: number, inOrder: boolean): void => {
  const job = prepared.get(script)!;
  job.release = delayLoad(document);
  if (inOrder) {
    let list = inOrderScripts.get(document);
    if (list === undefined) {
      list = [];
      inOrderScripts.set(document, list);
    }
    list.push(script);
  }
  fetchScript(R, script).then((code) => {
    job.code = code;
    hooks.setTimeout(R, () => (inOrder ? runInOrder(R, document) : executeScript(R, script)), 0);
  });
};

const queueError = (R: Realm, script: number): void => {
  hooks.setTimeout(R, () => fire(R, wrap(script)!, 'error'), 0);
};

const prepareScript = (script: number, session?: ParserSession, parser = 0): void => {
  if ((read(script, NodeField.KIND) & NodeFlag.SCRIPT_STARTED) !== 0) {
    return;
  }
  if (session !== undefined && getAttributeValue(script, 'async') === null) {
    asyncCleared.delete(script);
  }
  const source = scriptSource(script);
  const text = childText(script);
  const type = scriptType(script);
  if ((source === null && text === '') || (read(script, NodeField.KIND) & NodeFlag.CONNECTED) === 0 || type === null) {
    return;
  }
  if (session !== undefined) {
    asyncCleared.add(script);
  }
  write(script, NodeField.KIND, read(script, NodeField.KIND) | NodeFlag.SCRIPT_STARTED);
  const document = ownerDocumentOf(script);
  if (parser !== 0 && parser !== document) {
    return;
  }
  const R = documentRealm(document);
  if (
    !isActive(R, document) ||
    !R.runScripts ||
    (type === 'classic' && (getAttributeValue(script, 'nomodule') !== null || !runsForWindowLoad(script)))
  ) {
    return;
  }
  if (type === 'importmap') {
    if (source === null) {
      registerImportMap(R, parseImportMap(R, text, baseURL(document)));
    } else {
      queueError(R, script);
    }
    return;
  }
  const lineOffset = session === undefined ? 0 : Math.max(0, binding.scriptLine(script) - 1);
  if (source === null && type === 'classic') {
    if (session !== undefined && (loadingSheets.get(document)?.size ?? 0) > 0) {
      prepared.set(script, {
        element: wrap(script)!,
        document,
        url: documentState(document).url,
        code: text,
        line: lineOffset,
      });
      session.pending = script;
      return;
    }
    evaluate(R, document, script, text, documentState(document).url, lineOffset, session, false);
    return;
  }
  if (source === null) {
    prepared.set(script, {
      element: wrap(script)!,
      document,
      url: documentState(document).url,
      code: undefined,
      module: settleModule(R, fetchInlineModule(R, text, baseURL(document), lineOffset, script)),
      line: lineOffset,
    });
  } else {
    const url = source === '' ? null : parseURL(document, source);
    if (url === null) {
      queueError(R, script);
      return;
    }
    if (!R.loadSubresources) {
      return;
    }
    const charset = getAttributeValue(script, 'charset');
    prepared.set(script, {
      element: wrap(script)!,
      document,
      url: url.href,
      code: undefined,
      module:
        type === 'module'
          ? settleModule(R, fetchExternalModule(R, url.href, getAttributeValue(script, 'integrity'), script))
          : undefined,
      encoding: (charset === null ? undefined : encodingName(charset)) ?? documentState(document).encoding,
    });
  }
  if (blocksRender(script)) {
    blockRendering(document, script);
  }
  const async = getAttributeValue(script, 'async') !== null;
  if (session !== undefined && async) {
    session.async.push(script);
    return;
  }
  if (session !== undefined) {
    if (type === 'module' || getAttributeValue(script, 'defer') !== null) {
      session.deferred.push(script);
    } else {
      session.pending = script;
    }
    return;
  }
  scheduleScript(R, document, script, !async && asyncCleared.has(script));
};

const settleModule = (R: Realm, result: Promise<ModuleScript | null>): Promise<ScriptResult> => {
  const signal = R.requests.signal;
  return result.then(
    (script) => (signal.aborted ? CANCELED : script),
    () => (signal.aborted ? CANCELED : null),
  );
};

export const scriptAsync = (script: number): boolean =>
  !asyncCleared.has(script) || getAttributeValue(script, 'async') !== null;

export const setScriptAsync = (script: number): void => {
  asyncCleared.add(script);
};

export const forgetResources = (ids: Iterable<number>): void => {
  const tables = [
    prepared,
    implicitlyBlocking,
    inOrderScripts,
    blockingSheets,
    loadingSheets,
    sheetWaiters,
    renderBlocking,
    expectLinks,
    asyncCleared,
    linkURLs,
    dirtyLinks,
    enabledLinks,
    requestedLinks,
    preloadedLinks,
  ].filter((table) => table.size !== 0);
  if (tables.length === 0) {
    return;
  }
  for (const id of ids) {
    for (const table of tables) {
      table.delete(id);
    }
  }
};

export const scriptSourceSet = (script: number): void => {
  if ((read(script, NodeField.KIND) & NodeFlag.CONNECTED) !== 0) {
    prepareScript(script);
  }
};

const preloads = new WeakMap<Realm, Map<string, ReturnType<BufferedFetcher>>>();

const preloadKey = (url: string, request: FetchRequest | undefined): string =>
  `${request?.mode ?? 'no-cors'} ${request?.credentials ?? 'include'} ${url}`;

const preloadsOf = (R: Realm): Map<string, ReturnType<BufferedFetcher>> => {
  let entries = preloads.get(R);
  if (entries === undefined) {
    entries = new Map();
    preloads.set(R, entries);
  }
  return entries;
};
const speculativeURLs = new WeakMap<DocumentState, Set<string>>();

export const consumingPreloads =
  (R: Realm, fetcher: BufferedFetcher): BufferedFetcher =>
  (url, element, signal, request) => {
    const entries = preloads.get(R);
    const key = preloadKey(url, request);
    const preloaded = entries?.get(key);
    if (preloaded === undefined) {
      return fetcher(url, element, signal, request);
    }
    entries!.delete(key);
    return preloaded;
  };

const eachSpeculativeElement = (
  parent: number,
  shadow: boolean,
  visit: (id: number, shadow: boolean) => void,
): void => {
  for (let child = firstChildOf(parent); child !== 0; child = nextSiblingOf(child)) {
    if (kindOf(child) !== NodeType.ELEMENT) {
      continue;
    }
    visit(child, shadow);
    const root = binding.shadowRoot(child);
    if (root !== 0) {
      eachSpeculativeElement(root, true, visit);
    }
    eachSpeculativeElement(child, shadow, visit);
  }
};

const hasBaseElement = (document: number): boolean => {
  let found = false;
  forEachDescendant(document, (id) => {
    found =
      kindOf(id) === NodeType.ELEMENT &&
      namespaceOf(id) === NamespaceCode.HTML &&
      elementLocalName(id) === 'base' &&
      getAttributeValue(id, 'href') !== null;
    return found;
  });
  return found;
};

const PRELOAD_DESTINATIONS = new Set(['fetch', 'font', 'image', 'script', 'style', 'track']);

const speculativeSource = (document: number, id: number): string | null => {
  if (isScript(id)) {
    const type = scriptType(id);
    return type === null ||
      type === 'importmap' ||
      (type === 'classic' && (getAttributeValue(id, 'nomodule') !== null || !runsForWindowLoad(id)))
      ? null
      : scriptSource(id);
  }
  if (isImage(id)) {
    return lazyAttribute(id) ? null : (selectSource(id)?.url ?? null);
  }
  if (namespaceOf(id) !== NamespaceCode.HTML) {
    return null;
  }
  switch (elementLocalName(id)) {
    case 'link': {
      const rel = asciiLowercase(getAttributeValue(id, 'rel') ?? '').split(/[\t\n\f\r ]+/);
      const type = getAttributeValue(id, 'type');
      const media = getAttributeValue(id, 'media');
      const stylesheet =
        rel.includes('stylesheet') &&
        getAttributeValue(id, 'disabled') === null &&
        (type === null || type === '' || asciiLowercase(stripWhitespace(type)) === 'text/css') &&
        !(rel.includes('alternate') && (getAttributeValue(id, 'title') ?? '') === '') &&
        (media === null || binding.matchMedia(document, media));
      const preload =
        (rel.includes('preload') && PRELOAD_DESTINATIONS.has(asciiLowercase(getAttributeValue(id, 'as') ?? ''))) ||
        (rel.includes('modulepreload') && modulesSupported);
      return stylesheet || preload ? getAttributeValue(id, 'href') : null;
    }
    case 'video':
      return getAttributeValue(id, 'poster');
    default:
      return null;
  }
};

const speculate = (R: Realm, document: number, script: number): void => {
  const state = documentState(document);
  const input = inputs.get(state);
  if (input === undefined || input.speculated === input.version) {
    return;
  }
  input.speculated = input.version;
  const parent = parentOf(script);
  const context = isElementId(parent) ? parent : documentElementOf(document);
  const scratch = context === 0 || R.fetchResource === undefined ? 0 : binding.speculativeParse(document, context);
  if (scratch === 0) {
    return;
  }
  const urls = speculativeURLs.get(state) ?? new Set<string>();
  speculativeURLs.set(state, urls);
  const entries = preloadsOf(R);
  const fixedBase = hasBaseElement(document);
  let base = baseURL(document);
  let baseSet = fixedBase;
  try {
    eachSpeculativeElement(documentElementOf(scratch), false, (id, shadow) => {
      if (namespaceOf(id) === NamespaceCode.HTML && elementLocalName(id) === 'base') {
        const href = getAttributeValue(id, 'href');
        if (!shadow && !baseSet && href !== null) {
          baseSet = true;
          try {
            const url = new URL(href, fallbackBaseURL(document));
            base = url.protocol === 'data:' || url.protocol === 'javascript:' ? base : url.href;
          } catch {}
        }
        return;
      }
      const source = speculativeSource(document, id);
      let url: string;
      try {
        url = new URL(source ?? '', base).href;
      } catch {
        return;
      }
      if (source === null || source === '' || urls.has(url)) {
        return;
      }
      urls.add(url);
      const request = !isScript(id)
        ? undefined
        : scriptType(id) === 'module'
          ? resourceRequest(
              document,
              url,
              referrerPolicy(getAttributeValue(id, 'referrerpolicy')),
              undefined,
              undefined,
              moduleCORS(getAttributeValue(id, 'crossorigin')),
            )
          : classicRequest(document, id, url);
      const fetched = R.fetchResource!(url, null, R.requests.signal, request);
      fetched.catch(() => {});
      entries.set(preloadKey(url, request), fetched);
    });
  } finally {
    binding.releaseDocuments([scratch]);
  }
};

const flushWrites = (document: number, session: ParserSession): void => {
  if (session.writes !== '') {
    noteInput(document, session.writes);
    binding.parserWrite(document, session.writes);
    session.writes = '';
  }
};

const runParser = (R: Realm, document: number, session: ParserSession, writtenOnly: boolean): number => {
  for (;;) {
    if (session.pending !== 0) {
      if (session.nesting > 0) {
        return 0;
      }
      const script = session.pending;
      const job = prepared.get(script)!;
      if (job.code === undefined) {
        job.code = loadScriptNow(R, job.url);
      }
      if (job.code === undefined) {
        if (!session.fetching) {
          session.fetching = true;
          fetchText(R, job, script).then((code) => {
            job.code = code;
            session.fetching = false;
            resumeParser(R, document, session);
          });
          speculate(R, document, script);
        }
        return 0;
      }
      if (afterBlockingSheets(document, () => resumeParser(R, document, session))) {
        return 0;
      }
      session.pending = 0;
      flushWrites(document, session);
      session.nesting++;
      executeScript(R, script, session);
      session.nesting--;
      continue;
    }
    if (allowsRenderBlocking(document)) {
      collectExpectLinks(document);
    }
    cePush();
    const step =
      session.steps === undefined ? binding.parserStep(document, writtenOnly) : (session.steps.shift() ?? -1);
    checkExpectLinks(document);
    processMutationLog();
    hooks.afterMutation(R);
    mediaParserProgress(document, step);
    if (inputs.get(documentState(document))?.shadowRoots === true) {
      // HACK: documents whose markup has declarative shadow roots are rescanned after every script; a list of the roots the parser attached would remove the walk
      hooks.registerParsedShadowRoots(document);
    }
    cePop(document);
    if (step <= 0) {
      return step;
    }
    session.nesting++;
    if (isScript(step)) {
      write(step, NodeField.KIND, read(step, NodeField.KIND) & ~NodeFlag.SCRIPT_STARTED);
      prepareScript(step, session, document);
    }
    session.nesting--;
    for (const script of session.async.splice(0)) {
      scheduleScript(R, document, script, false);
    }
  }
};

const resumeParser = (R: Realm, document: number, session: ParserSession): void => {
  if (sessions.get(documentState(document)) === session && runParser(R, document, session, false) === -1) {
    finishParsing(R, document, session);
  }
};

const runDeferred = (R: Realm, session: ParserSession, then: () => void): void => {
  const scripts = session.deferred;
  const run = (codes: ScriptResult[]): void => {
    if (scripts.length > 0 && afterBlockingSheets(R.document, () => run(codes))) {
      return;
    }
    scripts.forEach((script, index) => {
      const job = prepared.get(script);
      if (job !== undefined) {
        job.code = codes[index];
        executeScript(R, script, session);
      }
    });
    then();
  };
  const codes = scripts.map((script) => {
    const job = prepared.get(script)!;
    return job.module === undefined ? loadScriptNow(R, job.url) : undefined;
  });
  if (codes.every((code) => code !== undefined)) {
    run(codes);
    return;
  }
  Promise.all(scripts.map((script) => fetchScript(R, script))).then(run);
};

const finishParsing = (R: Realm, document: number, session: ParserSession): void => {
  for (const link of expectLinks.get(document) ?? []) {
    unblockRendering(document, link);
  }
  expectLinks.delete(document);
  const state = documentState(document);
  state.readyState = 'interactive';
  fire(R, wrap(document)!, 'readystatechange');
  const release = delayLoad(document);
  runDeferred(R, session, () => {
    sessions.delete(state);
    hooks.setTimeout(
      R,
      () => {
        if (kindOf(document) === 0) {
          return;
        }
        fire(R, wrap(document)!, 'DOMContentLoaded', { bubbles: true });
        hooks.setTimeout(R, release, 0);
      },
      0,
    );
  });
  const load = (): void => {
    if (kindOf(document) === 0) {
      return;
    }
    state.readyState = 'complete';
    fire(R, wrap(document)!, 'readystatechange');
    if (R.window !== undefined && R.document === document) {
      fire(R, R.global, 'load', {}, undefined, true);
      const init = { bubbles: true, cancelable: true, persisted: false };
      fire(R, R.global, 'pageshow', init, IFACE.PageTransitionEvent, true);
      if (R.frame !== undefined && kindOf(R.frame.element) !== 0) {
        fire(R.frame.parent, wrap(R.frame.element)!, 'load');
        R.frame.release?.();
      }
    }
    state.completed = performance.now();
    state.afterCompleted?.splice(0).forEach((callback) => callback());
    state.afterCompleted = undefined;
  };
  whenLoaded(document, () => (R.fetchResource === undefined ? load() : hooks.setTimeout(R, load, 0)));
};

export const startParser = (
  document: number,
  html: string,
  scripting: boolean,
  locations = false,
  close = true,
): void => {
  noteInput(document, html);
  binding.openParser(document, scripting, locations);
  binding.parserAppend(document, html);
  if (close) {
    binding.closeParser(document);
  }
};

export const feedParser = (R: Realm, document: number, text: string, done: boolean): boolean => {
  const session = sessions.get(documentState(document));
  if (session === undefined || session.scriptCreated || !binding.hasParser(document)) {
    return false;
  }
  noteInput(document, text);
  binding.parserAppend(document, text);
  if (done) {
    binding.closeParser(document);
  }
  if (session.pending === 0) {
    resumeParser(R, document, session);
  }
  return true;
};

const xmlScripts = (document: number): number[] => {
  const scripts: number[] = [];
  // HACK: the XML parser builds the whole tree at once, so its scripts run afterwards, in tree order.
  for (let node = following(document, document); node !== 0; node = following(node, document)) {
    if (kindOf(node) === NodeType.ELEMENT && isScript(node)) {
      scripts.push(node);
    }
  }
  return scripts;
};

export const loadDocument = (R: Realm): void => {
  const document = R.document;
  const state = documentState(document);
  state.readyState = 'loading';
  const session: ParserSession = {
    nesting: 0,
    pending: 0,
    deferred: [],
    async: [],
    scriptCreated: false,
    fetching: false,
    writes: '',
    steps: isXMLDocument(document) ? xmlScripts(document) : undefined,
  };
  sessions.set(state, session);
  if (runParser(R, document, session, false) === -1) {
    finishParsing(R, document, session);
  }
};

const hasInsertionPoint = (document: number, session: ParserSession | undefined): boolean => {
  return session !== undefined && binding.hasParser(document) && (session.nesting > 0 || session.scriptCreated);
};

export const documentOpen = (R: Realm, document: number): void => {
  if (isXMLDocument(document)) {
    throw domException(R, 'InvalidStateError', 'XML documents cannot be opened.');
  }
  if (throwsOnDynamicMarkupInsertion(document)) {
    throw domException(R, 'InvalidStateError', 'Markup cannot be inserted while the parser creates a custom element.');
  }
  const state = documentState(document);
  const current = sessions.get(state);
  if (current !== undefined && current.nesting > 0 && binding.hasParser(document)) {
    return;
  }
  binding.abortParser(document);
  for (let node = document; node !== 0; node = following(node, document)) {
    const wrapper = peekWrapper(node);
    if (wrapper !== undefined) {
      eraseEventListeners(Platform.unwrap(wrapper) as EventTargetImpl);
    }
  }
  if (R.document === document && R.window !== undefined) {
    eraseEventListeners(R.window);
  }
  mutations.replaceAll(R, 0, document);
  binding.openParser(document, R.runScripts);
  sessions.set(state, {
    nesting: 0,
    pending: 0,
    deferred: [],
    async: [],
    scriptCreated: true,
    fetching: false,
    writes: '',
    steps: undefined,
  });
  state.readyState = 'loading';
};

export const documentWrite = (R: Realm, document: number, text: string): void => {
  if (isXMLDocument(document)) {
    throw domException(R, 'InvalidStateError', 'XML documents do not support document.write().');
  }
  if (throwsOnDynamicMarkupInsertion(document)) {
    throw domException(R, 'InvalidStateError', 'Markup cannot be inserted while the parser creates a custom element.');
  }
  const state = documentState(document);
  let session = sessions.get(state);
  if (!hasInsertionPoint(document, session)) {
    if (state.ignoreDestructiveWrites > 0) {
      return;
    }
    documentOpen(R, document);
    session = sessions.get(state)!;
  }
  session!.writes += text;
  if (session!.pending === 0) {
    flushWrites(document, session!);
    runParser(R, document, session!, true);
  }
};

export const documentClose = (R: Realm, document: number): void => {
  if (isXMLDocument(document)) {
    throw domException(R, 'InvalidStateError', 'XML documents cannot be closed.');
  }
  if (throwsOnDynamicMarkupInsertion(document)) {
    throw domException(R, 'InvalidStateError', 'Markup cannot be inserted while the parser creates a custom element.');
  }
  const session = sessions.get(documentState(document));
  if (session === undefined || !session.scriptCreated || !binding.hasParser(document)) {
    return;
  }
  binding.closeParser(document);
  if (session.pending === 0 && runParser(R, document, session, false) === -1) {
    finishParsing(R, document, session);
  }
};

export const openHTMLStream = (
  R: Realm,
  context: number,
  parent: number,
  before: number,
  runScripts: boolean,
  sanitizer: SanitizerConfig | null,
): HTMLStream => {
  inheritParsedRegistry(parent);
  return {
    R,
    parser: binding.openFragmentParser(context, parent, before, false, sanitizer),
    parent,
    runScripts,
    session: {
      nesting: 0,
      pending: 0,
      deferred: [],
      async: [],
      scriptCreated: false,
      fetching: false,
      writes: '',
      steps: undefined,
    },
    running: false,
    stopped: false,
    abortRequested: false,
  };
};

const runStreamDeferred = (R: Realm, scripts: number[]): void => {
  const script = scripts.shift();
  if (script === undefined) {
    return;
  }
  fetchScript(R, script).then((code) => {
    const job = prepared.get(script);
    if (job === undefined) {
      return;
    }
    job.code = code;
    hooks.setTimeout(
      R,
      () => {
        executeScript(R, script);
        runStreamDeferred(R, scripts);
      },
      0,
    );
  });
};

const pumpHTMLStream = (stream: HTMLStream): void => {
  if (stream.running || stream.stopped) {
    return;
  }
  const { R, session } = stream;
  stream.running = true;
  let step = 0;
  for (;;) {
    if (session.pending !== 0) {
      const script = session.pending;
      const job = prepared.get(script)!;
      if (job.code === undefined) {
        job.code = loadScriptNow(R, job.url);
      }
      if (job.code === undefined) {
        if (!session.fetching) {
          session.fetching = true;
          fetchText(R, job, script).then((code) => {
            job.code = code;
            session.fetching = false;
            if (code === CANCELED) {
              failHTMLStream(stream);
            } else {
              pumpHTMLStream(stream);
            }
          });
        }
        break;
      }
      session.pending = 0;
      session.nesting++;
      executeScript(R, script, session);
      session.nesting--;
      continue;
    }
    cePush();
    step = binding.parserStep(stream.parser, false);
    processMutationLog();
    hooks.afterMutation(R);
    hooks.registerParsedShadowRoots(stream.parent);
    cePop();
    if (step <= 0) {
      break;
    }
    if (stream.runScripts && isScript(step)) {
      session.nesting++;
      write(step, NodeField.KIND, read(step, NodeField.KIND) & ~NodeFlag.SCRIPT_STARTED);
      prepareScript(step, session);
      session.nesting--;
      for (const script of session.async.splice(0)) {
        scheduleScript(R, ownerDocumentOf(script), script, false);
      }
    }
  }
  stream.running = false;
  if (step < 0) {
    stream.stopped = true;
    stream.closed?.();
    runStreamDeferred(R, session.deferred);
  } else if (stream.abortRequested) {
    stopHTMLStream(stream);
  }
};

const stopHTMLStream = (stream: HTMLStream): void => {
  stream.stopped = true;
  prepared.delete(stream.session.pending);
  stream.session.pending = 0;
  binding.stopParser(stream.parser);
  processMutationLog();
  hooks.afterMutation(stream.R);
  stream.aborted?.();
};

export const writeHTMLStream = (stream: HTMLStream, text: string): void => {
  noteMarkup(text);
  binding.parserAppend(stream.parser, text);
  pumpHTMLStream(stream);
};

export const failHTMLStream = (stream: HTMLStream): void => {
  if (!stream.stopped) {
    stopHTMLStream(stream);
  }
};

export const closeHTMLStream = (stream: HTMLStream): Promise<void> => {
  return new Promise((resolve) => {
    stream.closed = resolve;
    binding.closeParser(stream.parser);
    pumpHTMLStream(stream);
  });
};

export const abortHTMLStream = (stream: HTMLStream): Promise<void> | undefined => {
  if (stream.stopped) {
    return undefined;
  }
  if (!stream.running) {
    stopHTMLStream(stream);
    return undefined;
  }
  stream.abortRequested = true;
  return new Promise((resolve) => {
    stream.aborted = resolve;
  });
};

onWindowClosed((R) => {
  if (R.document !== 0) {
    sessions.delete(documentState(R.document));
  }
});

export const isActive = (R: Realm | undefined, document: number): R is Realm =>
  R !== undefined &&
  R.window !== undefined &&
  R.document === document &&
  !EventTargetStateImpl.state<WindowState>(R.window).closed;

export const loadLink = (id: number, changed = false): void => {
  const document = ownerDocumentOf(id);
  const R = documentRealm(document);
  if (
    !isActive(R, document) ||
    namespaceOf(id) !== NamespaceCode.HTML ||
    (read(id, NodeField.KIND) & NodeFlag.CONNECTED) === 0
  ) {
    return;
  }
  const rel = asciiLowercase(getAttributeValue(id, 'rel') ?? '').split(/[\t\n\f\r ]+/);
  const href = getAttributeValue(id, 'href');
  const alternate = rel.includes('alternate') && !enabledLinks.has(id);
  if (rel.includes('expect')) {
    expectLink(document, id);
  }
  if (rel.includes('modulepreload') && modulesSupported) {
    preloadModule(R, document, id, href, changed);
  }
  if (rel.includes('preload') && R.fetchResource !== undefined && R.loadSubresources) {
    preloadLink(R, document, id, href, changed);
  }
  const type = getAttributeValue(id, 'type');
  if (
    !rel.includes('stylesheet') ||
    getAttributeValue(id, 'disabled') !== null ||
    (type !== null && type !== '' && asciiLowercase(stripWhitespace(type)) !== 'text/css') ||
    (alternate && (getAttributeValue(id, 'title') ?? '') === '') ||
    href === null ||
    href === '' ||
    !R.loadSubresources
  ) {
    binding.setLinkSource(id, null);
    linkURLs.delete(id);
    requestedLinks.delete(id);
    return;
  }
  const url = parseURL(document, href);
  if (changed && url !== null && requestedLinks.get(id) === url.href) {
    return;
  }
  if (url !== null) {
    requestedLinks.set(id, url.href);
  }
  const current = (): boolean =>
    (read(id, NodeField.KIND) & NodeFlag.CONNECTED) !== 0 && getAttributeValue(id, 'href') === href;
  let clean = true;
  const apply = (text: string | null): void => {
    if (clean) {
      dirtyLinks.delete(id);
    } else {
      dirtyLinks.add(id);
    }
    binding.setLinkSource(id, text, url?.href);
    if (enabledLinks.has(id) && text !== null) {
      const sheet = binding.sheetForOwner(id);
      if (sheet !== 0) {
        binding.setSheetDisabled(sheet, false);
      }
    }
    if (url === null) {
      linkURLs.delete(id);
    } else {
      linkURLs.set(id, url.href);
    }
    updateStyleBlock(id);
  };
  if (R.fetchResource !== undefined && url !== null) {
    const release = delayLoad(document);
    const media = getAttributeValue(id, 'media');
    const parserCreated = executing === 0 && sessions.has(documentState(document));
    if (parserCreated && (media === null || binding.matchMedia(document, media))) {
      const loading = loadingSheets.get(document) ?? new Set<number>();
      loading.add(id);
      loadingSheets.set(document, loading);
    }
    if (parserCreated || blocksRender(id)) {
      blockRendering(document, id);
      if (parserCreated) {
        implicitlyBlocking.add(id);
      }
    }
    const signal = R.requests.signal;
    R.fetchResource(url.href, wrap(id), signal, {
      headers: {},
      ...potentialCORS(getAttributeValue(id, 'crossorigin')),
    })
      .then(
        (result) => {
          clean = responseOriginClean(result);
          return signal.aborted ? CANCELED : styleSheetText(document, url.href, result);
        },
        () => (signal.aborted ? CANCELED : null),
      )
      .then((text) => {
        if (text === CANCELED || !current()) {
          sheetSettled(document, id);
          unblockRendering(document, id);
          release();
          return;
        }
        apply(text);
        loadImports(id);
        whenImportsLoaded(document, () => {
          if (current()) {
            fire(R, wrap(id)!, text === null || styleBlockFailed(id) ? 'error' : 'load');
          }
          sheetSettled(document, id);
          unblockRendering(document, id);
          release();
        });
      });
    return;
  }
  const text = url === null || R.loadResource === undefined ? null : R.loadResource(url.href);
  const deferred = executing > 0;
  if (!deferred) {
    apply(text);
  }
  let done = false;
  const finish = (): void => {
    if (done || !current()) {
      return;
    }
    done = true;
    if (deferred) {
      apply(text);
    }
    fire(R, wrap(id)!, text === null ? 'error' : 'load');
  };
  if (!deferred && sessions.has(documentState(document))) {
    const blocking = blockingSheets.get(document) ?? [];
    blocking.push(finish);
    blockingSheets.set(document, blocking);
  }
  hooks.setTimeout(R, finish, 0);
};

const preloadLink = (R: Realm, document: number, id: number, href: string | null, changed: boolean): void => {
  const url = href === null || href === '' ? null : parseURL(document, href);
  if (
    url === null ||
    !PRELOAD_DESTINATIONS.has(asciiLowercase(getAttributeValue(id, 'as') ?? '')) ||
    (changed && preloadedLinks.get(id) === url.href)
  ) {
    return;
  }
  preloadedLinks.set(id, url.href);
  const release = delayLoad(document);
  const request = resourceRequest(
    document,
    url.href,
    referrerPolicy(getAttributeValue(id, 'referrerpolicy')),
    undefined,
    undefined,
    potentialCORS(getAttributeValue(id, 'crossorigin')),
  );
  const fetched = R.fetchResource!(url.href, wrap(id), R.requests.signal, request);
  preloadsOf(R).set(preloadKey(url.href, request), fetched);
  fetched
    .then(
      (result) => resourceBody(result) !== null,
      () => false,
    )
    .then((loaded) =>
      hooks.setTimeout(
        R,
        () => {
          if ((read(id, NodeField.KIND) & NodeFlag.CONNECTED) !== 0 && !R.requests.signal.aborted) {
            fire(R, wrap(id)!, loaded ? 'load' : 'error');
          }
          release();
        },
        0,
      ),
    );
};

const preloadModule = (R: Realm, document: number, id: number, href: string | null, changed: boolean): void => {
  const url = href === null || href === '' ? null : parseURL(document, href);
  if (url === null || (changed && preloadedLinks.get(id) === url.href)) {
    return;
  }
  preloadedLinks.set(id, url.href);
  const release = delayLoad(document);
  const settle = (type: string): void =>
    hooks.setTimeout(
      R,
      () => {
        if ((read(id, NodeField.KIND) & NodeFlag.CONNECTED) !== 0) {
          fire(R, wrap(id)!, type);
        }
        release();
      },
      0,
    );
  const fetched = fetchModulePreload(R, url.href, getAttributeValue(id, 'as'), getAttributeValue(id, 'integrity'), id);
  if (fetched === null) {
    settle('error');
  } else {
    fetched.then((script) => settle(script === null ? 'error' : 'load'));
  }
};

export const linkSheetURL = (id: number): string | null => linkURLs.get(id) ?? null;

const LEGACY_REFERRER_POLICIES: Record<string, string> = {
  always: 'unsafe-url',
  default: 'strict-origin-when-cross-origin',
  never: 'no-referrer',
  'origin-when-crossorigin': 'origin-when-cross-origin',
};
export const linkOriginClean = (id: number): boolean => !dirtyLinks.has(id);

const processPragma = (id: number): void => {
  const content = getAttributeValue(id, 'content');
  if (isShadowRootId(rootOf(id)) || content === null || content === '') {
    return;
  }
  const document = ownerDocumentOf(id);
  if (asciiLowercase(getAttributeValue(id, 'name') ?? '') === 'referrer') {
    const value = asciiLowercase(content);
    const policy = referrerPolicy(LEGACY_REFERRER_POLICIES[value] ?? value);
    if (policy !== '') {
      documentPolicies.set(documentState(document), policy);
    }
  }
  switch (asciiLowercase(getAttributeValue(id, 'http-equiv') ?? '')) {
    case 'refresh':
      hooks.declarativeRefresh(document, content, true);
      break;
    case 'content-language': {
      const language = /^[\t\n\f\r ]*([^\t\n\f\r ]*)/.exec(content)![1];
      if (!content.includes(',') && language !== '') {
        binding.setDefaultLanguage(document, language);
      }
      break;
    }
  }
};

export const syncResources = (): void => {
  if (resourceCount() === 0) {
    return;
  }
  const styles = new Set<number>();
  const links = new Set<number>();
  for (const id of binding.takeResources()) {
    const kind = read(id, NodeField.KIND);
    if ((kind & NodeFlag.TYPE_MASK) !== NodeType.ELEMENT) {
      continue;
    }
    const name = elementLocalName(id);
    if ((kind & NodeFlag.CONNECTED) === 0 && name !== 'img' && name !== 'image') {
      continue;
    }
    if (name === 'link') {
      if (!links.has(id)) {
        links.add(id);
        loadLink(id);
      }
    } else if (isImage(id)) {
      imageInserted(id);
    } else if (name === 'canvas') {
      noteDrawableCanvas(id);
    } else if (name === 'selectedcontent') {
      selectedContentConnected(id);
    } else if (name === 'audio' || name === 'video' || name === 'source') {
      mediaConnected(id, executing === 0 && sessions.has(documentState(ownerDocumentOf(id))));
    } else if (isCapabilityElement(id)) {
      capabilityConnected(id);
    } else if (name === 'meta') {
      processPragma(id);
    } else if (name === 'style') {
      if (styles.has(id)) {
        continue;
      }
      styles.add(id);
      updateStyleBlock(id);
      const document = ownerDocumentOf(id);
      const R = documentRealm(document);
      if (isActive(R, document) && namespaceOf(id) === NamespaceCode.HTML) {
        const settle = (): void =>
          hooks.setTimeout(
            R,
            () =>
              (read(id, NodeField.KIND) & NodeFlag.CONNECTED) !== 0 &&
              fire(R, wrap(id)!, styleBlockFailed(id) ? 'error' : 'load'),
            0,
          );
        if (R.fetchResource === undefined) {
          settle();
          continue;
        }
        const parserCreated = executing === 0 && sessions.has(documentState(document));
        if (parserCreated && mediaMatches(document, id)) {
          const loading = loadingSheets.get(document) ?? new Set<number>();
          loading.add(id);
          loadingSheets.set(document, loading);
        }
        if (parserCreated || blocksRender(id)) {
          blockRendering(document, id);
          if (parserCreated) {
            implicitlyBlocking.add(id);
          }
        }
        const release = delayLoad(document);
        loadImports(id);
        whenImportsLoaded(document, () => {
          settle();
          sheetSettled(document, id);
          unblockRendering(document, id);
          hooks.setTimeout(R, release, 0);
        });
      }
    } else {
      prepareScript(id);
    }
  }
};
