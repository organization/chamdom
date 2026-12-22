import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

import { IFACE } from '../generated/ids';
import { check, domException } from '../errors';
import {
  Namespace,
  NamespaceCode,
  NodeType,
  baseVersion,
  binding,
  elementLocalName,
  isXMLDocument,
  namespaceOf,
} from '../native';
import { NodeImpl, StateImpl } from '../objects';
import { Platform, create } from '../platform';
import {
  documentInterfaces,
  nodeId,
  ownerDocumentOf,
  pinDocument,
  registerWrapper,
  setDocumentRealm,
  tie,
  wrap,
  wrapNewElement,
} from '../wrap';
import { htmlInterface } from './html-elements';
import { attrState, createAttr } from './attr';
import { cachedList, createCollection, filteredNodeList } from './collections';
import { GetElements, getAttributeValue, removeAttributeValue, setAttributeValue } from './element';
import { eventImplementations } from './events';
import { hooks } from './hooks';
import { mutations } from './mutations';
import {
  createElement as createCustomElement,
  creationOptions,
  documentRegistry,
  elementCreated,
  hasCustomElements,
  isScoped,
} from './custom-elements';
import { processMutationLog } from './observers';
import { noteStateChange } from './states';
import { createRange } from './range';
import { createNodeIterator, createTreeWalker } from './traversal';
import { ParentNode, asciiLowercase, documentElementOf, idOfSelf } from './node';
import {
  childrenOf,
  currentAttributeVersion,
  firstChildOf,
  forEachDescendant,
  isShadowRootId,
  kindOf,
  nextSiblingOf,
  treeVersion,
  watchAttributes,
} from './tree';
import type { AnyConstructor, Callable } from '../types/common';
import type { DocumentState, NamedItemCache } from '../types/dom';
import type { FontOptions, Realm } from '../types/realm';

export const documentStates: (DocumentState | undefined)[] = [];

export const documentState = (document: number): DocumentState => {
  let state = documentStates[document];
  if (state === undefined) {
    state = {
      url: 'about:blank',
      contentType: isXMLDocument(document) ? 'application/xml' : 'text/html',
      encoding: 'UTF-8',
      loadDelay: 0,
      readyState: 'complete',
      referrer: '',
      cookie: [],
      browsingContext: false,
      activeElement: 0,
      focusVisible: true,
      currentScript: 0,
      designMode: false,
      ignoreDestructiveWrites: 0,
    };
    documentStates[document] = state;
  }
  return state;
};

export const syncDocumentBase = (document: number): void => {
  binding.setDocumentBase(document, fallbackBaseURL(document), documentState(document).baseURLOverride);
};

const fontSets = new WeakMap<FontOptions, number>();

export const fontSet = (options: FontOptions | undefined): number => {
  if (options === undefined) {
    return 0;
  }
  let id = fontSets.get(options);
  if (id === undefined) {
    const binary = (face: unknown): face is ArrayBuffer | ArrayBufferView =>
      face instanceof ArrayBuffer || ArrayBuffer.isView(face);
    const faces = (options.faces ?? [])
      .filter((face): face is string => typeof face === 'string')
      .map((face) => resolve(face));
    const data = (options.faces ?? [])
      .filter(binary)
      .map((face) =>
        face instanceof ArrayBuffer
          ? new Uint8Array(face)
          : new Uint8Array(face.buffer, face.byteOffset, face.byteLength),
      );
    const missing = faces.find((face) => !existsSync(face));
    if (missing !== undefined) {
      throw new TypeError(`The font file ${missing} does not exist.`);
    }
    const generic = Object.entries(options.generic ?? {});
    id = binding.fontSet({
      system: options.system !== false,
      faces,
      data,
      generic: generic.map(([name]) => name),
      families: generic.map(([, families]) => Array.from(families, String)),
    });
    fontSets.set(options, id);
  }
  return id;
};

export const registerDocument = (
  R: Realm,
  document: number,
  state: Partial<DocumentState> = {},
  iface?: number,
): void => {
  setDocumentRealm(document, R);
  if (R.fonts !== undefined) {
    binding.setDocumentFonts(document, fontSet(R.fonts));
  }
  Object.assign(documentState(document), state);
  syncDocumentBase(document);
  if (state.browsingContext === true) {
    pinDocument(document);
  }
  if (state.contentType !== undefined) {
    binding.setContentType(document, state.contentType);
  }
  if (iface !== undefined) {
    documentInterfaces.set(document, iface);
  }
};

export const newDocument = (R: Realm, xml: boolean, state: Partial<DocumentState> = {}, iface?: number): number => {
  const document = binding.createDocument(xml);
  registerDocument(R, document, state, iface);
  return document;
};

const docOf = (self: Platform): number => idOfSelf(self);

export const fallbackBaseURL = (document: number): string => {
  const { url, aboutBaseURL } = documentState(document);
  return aboutBaseURL !== undefined && (url === 'about:srcdoc' || /^about:blank(?:[?#]|$)/.test(url))
    ? aboutBaseURL
    : url;
};

export const baseURL = (document: number): string => {
  const state = documentState(document);
  const cache = state.base;
  const version = baseVersion();
  if (
    cache !== undefined &&
    cache.version === version &&
    cache.url === state.url &&
    cache.aboutBaseURL === state.aboutBaseURL &&
    cache.baseURLOverride === state.baseURLOverride
  ) {
    return cache.value;
  }
  const { url, aboutBaseURL, baseURLOverride } = state;
  const value = findBaseURL(document);
  state.base = { version, url, aboutBaseURL, baseURLOverride, value };
  return value;
};

const findBaseURL = (document: number): string => {
  let base: string | null = null;
  forEachDescendant(document, (id) => {
    if (kindOf(id) === NodeType.ELEMENT && namespaceOf(id) === NamespaceCode.HTML && elementLocalName(id) === 'base') {
      base = getAttributeValue(id, 'href');
      return base !== null;
    }
    return false;
  });
  const fallback = fallbackBaseURL(document);
  if (base === null) {
    return documentState(document).baseURLOverride ?? fallback;
  }
  try {
    const url = new URL(base, fallback);
    return url.protocol === 'data:' || url.protocol === 'javascript:' ? fallback : url.href;
  } catch {
    return fallback;
  }
};

const SPECIAL_QUERY_SCHEMES = new Set(['http:', 'https:', 'ftp:', 'file:']);
const UTF8_OUTPUTS = new Set(['UTF-8', 'UTF-16LE', 'UTF-16BE', 'replacement']);

const encodeQuery = (value: string, encoding: string): string => {
  const fragment = value.indexOf('#');
  const start = value.indexOf('?');
  if (start === -1 || (fragment !== -1 && fragment < start)) {
    return value;
  }
  const end = fragment === -1 ? value.length : fragment;
  let query = '';
  for (const character of value.slice(start + 1, end)) {
    if (character.charCodeAt(0) < 0x80) {
      query += character;
      continue;
    }
    const bytes = binding.encodeText(character, encoding);
    query +=
      bytes[0] === 0x26
        ? `%26%23${character.codePointAt(0)}%3B`
        : Array.from(bytes, (byte) => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`).join('');
  }
  return value.slice(0, start + 1) + query + value.slice(end);
};

export const parseURL = (document: number, value: string): URL | null => {
  try {
    const base = baseURL(document);
    const url = new URL(value, base);
    const encoding = documentState(document).encoding;
    if (UTF8_OUTPUTS.has(encoding) || !SPECIAL_QUERY_SCHEMES.has(url.protocol) || !/[^\0-\x7f]/.test(value)) {
      return url;
    }
    return new URL(encodeQuery(value, encoding), base);
  } catch {
    return null;
  }
};

const firstChildElement = (parent: number, localName: string): number => {
  for (let child = firstChildOf(parent); child !== 0; child = nextSiblingOf(child)) {
    if (
      kindOf(child) === NodeType.ELEMENT &&
      namespaceOf(child) === NamespaceCode.HTML &&
      elementLocalName(child) === localName
    ) {
      return child;
    }
  }
  return 0;
};

const bodyElementOf = (document: number): number => {
  const body = bodyOf(document);
  return body !== 0 && elementLocalName(body) === 'body' ? body : 0;
};

const legacyColor = (idl: string, content: string): Record<string, Callable> => ({
  [`get_${idl}`]: (_: Realm, self: Platform) => {
    const body = bodyElementOf(docOf(self));
    return body === 0 ? '' : (getAttributeValue(body, content) ?? '');
  },
  [`set_${idl}`](R: Realm, self: Platform, value: string): void {
    const body = bodyElementOf(docOf(self));
    if (body !== 0) {
      setAttributeValue(R, body, content, value);
    }
  },
});

export const bodyOf = (document: number): number => {
  const html = documentElementOf(document);
  if (html === 0 || namespaceOf(html) !== NamespaceCode.HTML || elementLocalName(html) !== 'html') {
    return 0;
  }
  for (let child = firstChildOf(html); child !== 0; child = nextSiblingOf(child)) {
    if (kindOf(child) === NodeType.ELEMENT && namespaceOf(child) === NamespaceCode.HTML) {
      const name = elementLocalName(child);
      if (name === 'body' || name === 'frameset') {
        return child;
      }
    }
  }
  return 0;
};

export const headOf = (document: number): number => {
  const html = documentElementOf(document);
  return html === 0 ? 0 : firstChildElement(html, 'head');
};

const titleElement = (document: number): number => {
  const root = documentElementOf(document);
  if (root !== 0 && binding.namespaceUri(root) === Namespace.SVG && elementLocalName(root) === 'svg') {
    for (let child = firstChildOf(root); child !== 0; child = nextSiblingOf(child)) {
      if (
        kindOf(child) === NodeType.ELEMENT &&
        binding.namespaceUri(child) === Namespace.SVG &&
        elementLocalName(child) === 'title'
      ) {
        return child;
      }
    }
    return 0;
  }
  let found = 0;
  forEachDescendant(document, (id) => {
    if (kindOf(id) === NodeType.ELEMENT && namespaceOf(id) === NamespaceCode.HTML && elementLocalName(id) === 'title') {
      found = id;
      return true;
    }
    return false;
  });
  return found;
};

const stripAndCollapse = (value: string): string => value.replace(/[\t\n\f\r ]+/g, ' ').replace(/^ | $/g, '');

const childText = (id: number): string => {
  let text = '';
  for (const child of childrenOf(id)) {
    if (kindOf(child) === 3) {
      text += binding.data(child);
    }
  }
  return text;
};

const EVENT_INTERFACE_NAMES: Record<string, string> = {
  beforeunloadevent: 'BeforeUnloadEvent',
  compositionevent: 'CompositionEvent',
  customevent: 'CustomEvent',
  devicemotionevent: 'DeviceMotionEvent',
  deviceorientationevent: 'DeviceOrientationEvent',
  dragevent: 'DragEvent',
  event: 'Event',
  events: 'Event',
  focusevent: 'FocusEvent',
  hashchangeevent: 'HashChangeEvent',
  htmlevents: 'Event',
  keyboardevent: 'KeyboardEvent',
  messageevent: 'MessageEvent',
  mouseevent: 'MouseEvent',
  mouseevents: 'MouseEvent',
  storageevent: 'StorageEvent',
  svgevents: 'Event',
  textevent: 'TextEvent',
  touchevent: 'TouchEvent',
  uievent: 'UIEvent',
  uievents: 'UIEvent',
};

const ids = IFACE as Record<string, number>;

const createElementFor = (R: Realm, document: number, localName: string, options: unknown): object => {
  if (
    options === undefined &&
    !hasCustomElements() &&
    !isXMLDocument(document) &&
    documentState(document).contentType === 'text/html'
  ) {
    const lowered = asciiLowercase(localName);
    const id = check(R, binding.createElement(document, lowered));
    return wrapNewElement(R, document, id, htmlInterface(lowered));
  }
  const [registry, is] = creationOptions(R, document, options);
  const contentType = documentState(document).contentType;
  if (contentType !== 'text/html' && contentType !== 'application/xhtml+xml') {
    return elementCreated(R, check(R, binding.createElement(document, localName)), is, registry);
  }
  return createCustomElement(
    R,
    document,
    isXMLDocument(document) ? localName : asciiLowercase(localName),
    is,
    true,
    0,
    registry,
  );
};

const namedElements = (
  R: Realm,
  self: Platform,
  key: string,
  filter: (id: number) => boolean,
  attributes: readonly string[] = [],
): object => {
  return cachedList(self, key, () => createCollection(R, idOfSelf(self), filter, { attributes }));
};

const isHTML = (id: number, name: string): boolean =>
  namespaceOf(id) === NamespaceCode.HTML && elementLocalName(id) === name;

const NAMED_ITEMS = new Set(['embed', 'form', 'iframe', 'img', 'object']);
const NAMED_ITEM_ATTRIBUTES = ['id', 'name'];

watchAttributes(NAMED_ITEM_ATTRIBUTES);

const namedItemNames = (id: number): string[] => {
  if (namespaceOf(id) !== NamespaceCode.HTML) {
    return [];
  }
  const localName = elementLocalName(id);
  if (!NAMED_ITEMS.has(localName)) {
    return [];
  }
  const name = getAttributeValue(id, 'name') ?? '';
  const own = localName === 'object' || (localName === 'img' && name !== '') ? (getAttributeValue(id, 'id') ?? '') : '';
  if (own !== '' && name !== '' && own !== name) {
    return [own, name];
  }
  const single = own || name;
  return single === '' ? [] : [single];
};

const namedItemCache = (self: Platform): NamedItemCache => {
  const extra = NodeImpl.extra(self as NodeImpl);
  const tree = treeVersion();
  const attributes = currentAttributeVersion(NAMED_ITEM_ATTRIBUTES);
  const cache = extra.namedItems as NamedItemCache | undefined;
  if (cache !== undefined && cache.tree === tree && cache.attributes === attributes) {
    return cache;
  }
  const byName = new Map<string, number[]>();
  forEachDescendant(docOf(self), (id) => {
    if (kindOf(id) === NodeType.ELEMENT) {
      for (const name of namedItemNames(id)) {
        let list = byName.get(name);
        if (list === undefined) {
          list = [];
          byName.set(name, list);
        }
        list.push(id);
      }
    }
  });
  const next: NamedItemCache = {
    tree,
    attributes,
    names: Array.from(byName.keys()),
    byName,
  };
  extra.namedItems = next;
  return next;
};

const supportedNames = (self: Platform): string[] => namedItemCache(self).names;

class DOMImplementationImpl extends StateImpl<{ document: number }> {}

export const originOf = (document: number): string => documentState(document).origin ?? documentState(document).url;

export const checkSandboxedOrigin = (R: Realm, document: number): void => {
  const sandbox = documentState(document).sandbox;
  if (sandbox !== undefined && !sandbox.includes('allow-same-origin')) {
    throw domException(R, 'SecurityError', 'The document has an opaque origin.');
  }
};

export const sameOriginDomain = (first: number, second: number): boolean => {
  if (first === second) {
    return true;
  }
  const [a, b] = [first, second].map((document) => new URL(originOf(document)));
  if (a.origin === 'null' || b.origin === 'null') {
    return originOf(first) === originOf(second);
  }
  const [domainA, domainB] = [documentState(first).domain, documentState(second).domain];
  if (domainA !== undefined || domainB !== undefined) {
    return domainA === domainB && a.protocol === b.protocol;
  }
  return a.origin === b.origin;
};

const createHTMLDocument = (R: Realm, title: string | undefined, creator: number): number => {
  const document = newDocument(R, false, { contentType: 'text/html', origin: originOf(creator) });
  mutations.append(R, binding.createDoctype(document, 'html', '', ''), document);
  const html = check(R, binding.createElement(document, 'html'));
  mutations.append(R, html, document);
  const head = check(R, binding.createElement(document, 'head'));
  mutations.append(R, head, html);
  if (title !== undefined) {
    const element = check(R, binding.createElement(document, 'title'));
    mutations.append(R, element, head);
    mutations.append(R, binding.createText(document, title), element);
  }
  mutations.append(R, check(R, binding.createElement(document, 'body')), html);
  return document;
};

export const DOMImplementation = {
  createDocumentType(R: Realm, self: Platform, name: string, publicId: string, systemId: string): object {
    const document = StateImpl.state(self as DOMImplementationImpl).document;
    return wrap(check(R, binding.createDoctype(document, name, publicId, systemId)))!;
  },
  createDocument(
    R: Realm,
    self: Platform,
    namespace: string | null,
    qualifiedName: string,
    doctype: object | null,
  ): object {
    const ns = namespace === '' ? null : namespace;
    const contentType =
      ns === Namespace.HTML ? 'application/xhtml+xml' : ns === Namespace.SVG ? 'image/svg+xml' : 'application/xml';
    const origin = originOf(StateImpl.state(self as DOMImplementationImpl).document);
    const document = newDocument(R, true, { contentType, origin }, IFACE.XMLDocument);
    let element = 0;
    if (qualifiedName !== '') {
      element = check(R, binding.createElementNs(document, ns, qualifiedName));
    }
    if (doctype !== null) {
      mutations.append(R, nodeId(doctype), document);
    }
    if (element !== 0) {
      mutations.append(R, element, document);
    }
    return wrap(document)!;
  },
  createHTMLDocument(R: Realm, self: Platform, title: string | undefined): object {
    return wrap(createHTMLDocument(R, title, StateImpl.state(self as DOMImplementationImpl).document))!;
  },
  hasFeature: () => true,
};

const eventImpls = eventImplementations();

export const Document = {
  construct(R: Realm, newTarget: AnyConstructor): object {
    const document = newDocument(R, true, { contentType: 'application/xml', origin: originOf(R.document) });
    const object = create(R, IFACE.Document, NodeImpl, [document], newTarget);
    registerWrapper(document, object);
    return object;
  },
  get_implementation(R: Realm, self: Platform): object {
    const extra = NodeImpl.extra(self as NodeImpl);
    return (extra.implementation ??= tie(
      create(R, IFACE.DOMImplementation, DOMImplementationImpl, [{ document: docOf(self) }]),
      self,
    ));
  },
  get_URL: (_: Realm, self: Platform) => documentState(docOf(self)).url,
  get_documentURI: (_: Realm, self: Platform) => documentState(docOf(self)).url,
  get_compatMode: (_: Realm, self: Platform) => (binding.quirksMode(docOf(self)) === 2 ? 'BackCompat' : 'CSS1Compat'),
  get_characterSet: (_: Realm, self: Platform) => documentState(docOf(self)).encoding,
  get_charset: (_: Realm, self: Platform) => documentState(docOf(self)).encoding,
  get_inputEncoding: (_: Realm, self: Platform) => documentState(docOf(self)).encoding,
  get_contentType: (_: Realm, self: Platform) => documentState(docOf(self)).contentType,
  get_doctype(_: Realm, self: Platform): object | null {
    for (const child of childrenOf(docOf(self))) {
      if (kindOf(child) === NodeType.DOCUMENT_TYPE) {
        return wrap(child);
      }
    }
    return null;
  },
  get_documentElement: (_: Realm, self: Platform) => wrap(documentElementOf(docOf(self))),
  ...GetElements,
  createElement: (R: Realm, self: Platform, localName: string, options: unknown) =>
    createElementFor(R, docOf(self), localName, options),
  createElementNS(R: Realm, self: Platform, namespace: string | null, qualifiedName: string, options: unknown): object {
    const id = check(R, binding.createElementNs(docOf(self), namespace === '' ? null : namespace, qualifiedName));
    const [registry, is] = creationOptions(R, docOf(self), options);
    return elementCreated(R, id, is, registry);
  },
  createDocumentFragment: (_: Realm, self: Platform) => wrap(binding.createDocumentFragment(docOf(self))),
  createTextNode: (_: Realm, self: Platform, data: string) => wrap(binding.createText(docOf(self), data)),
  createCDATASection: (R: Realm, self: Platform, data: string) =>
    wrap(check(R, binding.createCdataSection(docOf(self), data))),
  createComment: (_: Realm, self: Platform, data: string) => wrap(binding.createComment(docOf(self), data)),
  createProcessingInstruction: (R: Realm, self: Platform, target: string, data: string) =>
    wrap(check(R, binding.createProcessingInstruction(docOf(self), target, data))),
  importNode(R: Realm, self: Platform, node: object, options: unknown): object {
    const impl = Platform.unwrap(node)!;
    const id = NodeImpl.id(impl as NodeImpl);
    const dictionary =
      typeof options === 'boolean'
        ? null
        : (options as { selfOnly?: boolean; customElementRegistry?: ReturnType<typeof documentRegistry> });
    const deep = dictionary === null ? (options as boolean) : dictionary.selfOnly !== true;
    if (id === 0) {
      const state = attrState(impl);
      return createAttr(
        R,
        docOf(self),
        state.namespace,
        state.prefix,
        state.localName,
        binding.getAttributeNs(state.element, state.namespace, state.localName) ?? state.value,
      );
    }
    if (kindOf(id) === NodeType.DOCUMENT || isShadowRootId(id)) {
      throw domException(R, 'NotSupportedError', 'The node cannot be imported.');
    }
    let registry = dictionary?.customElementRegistry ?? null;
    if (registry !== null && !isScoped(registry) && registry !== documentRegistry(docOf(self))) {
      throw domException(R, 'NotSupportedError', "The registry is not this document's global registry.");
    }
    registry ??= documentRegistry(docOf(self));
    const copy = binding.cloneNodeInto(id, docOf(self), deep);
    processMutationLog();
    hooks.afterClone(R, id, copy, deep, registry);
    return wrap(copy)!;
  },
  adoptNode(R: Realm, self: Platform, node: object): object {
    const impl = Platform.unwrap(node)!;
    const id = NodeImpl.id(impl as NodeImpl);
    if (id === 0) {
      const state = attrState(impl);
      if (state.element !== 0) {
        removeAttributeValue(R, state.element, state.localName, state.namespace);
      }
      state.document = docOf(self);
      return node;
    }
    if (kindOf(id) === NodeType.DOCUMENT) {
      throw domException(R, 'NotSupportedError', 'Documents cannot be adopted.');
    }
    if (isShadowRootId(id)) {
      throw domException(R, 'HierarchyRequestError', 'Shadow roots cannot be adopted.');
    }
    if (hooks.isTemplateContents(id)) {
      return node;
    }
    mutations.adopt(R, id, docOf(self));
    hooks.afterAdopt(R, id);
    return node;
  },
  createAttribute(R: Realm, self: Platform, localName: string): object {
    if (!binding.isValidAttributeLocalName(localName)) {
      throw domException(R, 'InvalidCharacterError', `'${localName}' is not a valid attribute name.`);
    }
    const document = docOf(self);
    return createAttr(R, document, null, null, isXMLDocument(document) ? localName : asciiLowercase(localName), '');
  },
  createAttributeNS(R: Realm, self: Platform, namespace: string | null, qualifiedName: string): object {
    const parts = binding.validateAndExtract(namespace === '' ? null : namespace, qualifiedName, false);
    if (typeof parts === 'number') {
      check(R, parts);
    }
    const [ns, prefix, local] = parts as string[];
    return createAttr(R, docOf(self), ns === '' ? null : ns, prefix === '' ? null : prefix, local, '');
  },
  createEvent(R: Realm, self: Platform, interfaceName: string): object {
    const name = EVENT_INTERFACE_NAMES[asciiLowercase(interfaceName)];
    if (name === undefined || ids[name] === undefined || (eventImpls as Record<string, unknown>)[name] === undefined) {
      throw domException(R, 'NotSupportedError', `The event interface '${interfaceName}' is not supported.`);
    }
    return hooks.createUninitializedEvent(R, ids[name]);
  },
  createRange: (R: Realm, self: Platform) => createRange(R, docOf(self)),
  createNodeIterator: (R: Realm, _: Platform, root: object, whatToShow: number, filter: object | null) =>
    createNodeIterator(R, root, whatToShow, filter),
  createTreeWalker: (R: Realm, _: Platform, root: object, whatToShow: number, filter: object | null) =>
    createTreeWalker(R, root, whatToShow, filter),
  ...ParentNode,
  get_location: (_: Realm, self: Platform) => hooks.documentLocation(docOf(self)),
  get_domain: (_: Realm, self: Platform) => {
    const state = documentState(docOf(self));
    try {
      return state.domain ?? new URL(originOf(docOf(self))).hostname;
    } catch {
      return '';
    }
  },
  set_domain(R: Realm, self: Platform, value: string): void {
    const document = docOf(self);
    const state = documentState(document);
    const effective = Document.get_domain(R, self);
    let host: string | null = null;
    try {
      host = new URL(`http://${value}/`).hostname;
    } catch {}
    const ip = /^[\d.]+$|^\[/.test(effective);
    if (
      !state.browsingContext ||
      (state.sandbox !== undefined && !state.sandbox.includes('allow-same-origin')) ||
      effective === '' ||
      host === null ||
      host === '' ||
      (host !== effective && (ip || !effective.endsWith(`.${host}`)))
    ) {
      throw domException(R, 'SecurityError', `'${value}' is not a suffix of '${effective}'.`);
    }
    state.domain = host;
  },
  get_referrer: (_: Realm, self: Platform) => documentState(docOf(self)).referrer,
  get_cookie(R: Realm, self: Platform): string {
    checkSandboxedOrigin(R, docOf(self));
    return hooks.getCookie(docOf(self));
  },
  set_cookie(R: Realm, self: Platform, value: string): void {
    checkSandboxedOrigin(R, docOf(self));
    hooks.setCookie(docOf(self), value);
  },
  get_lastModified(_: Realm, self: Platform): string {
    const date = documentState(docOf(self)).lastModified ?? new Date();
    const pad = (value: number): string => `${value}`.padStart(2, '0');
    return `${pad(date.getMonth() + 1)}/${pad(date.getDate())}/${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  },
  get_readyState: (_: Realm, self: Platform) => documentState(docOf(self)).readyState,
  get_title(_: Realm, self: Platform): string {
    const element = titleElement(docOf(self));
    return element === 0 ? '' : stripAndCollapse(childText(element));
  },
  set_title(R: Realm, self: Platform, value: string): void {
    const document = docOf(self);
    const root = documentElementOf(document);
    let element = titleElement(document);
    if (root !== 0 && binding.namespaceUri(root) === Namespace.SVG && elementLocalName(root) === 'svg') {
      if (element === 0) {
        element = check(R, binding.createElementNs(document, Namespace.SVG, 'title'));
        mutations.preInsert(R, element, root, firstChildOf(root));
      }
    } else if (root !== 0 && namespaceOf(root) === NamespaceCode.HTML) {
      if (element === 0) {
        const head = headOf(document);
        if (head === 0) {
          return;
        }
        element = check(R, binding.createElement(document, 'title'));
        mutations.append(R, element, head);
      }
    } else {
      return;
    }
    mutations.replaceAllWithText(R, element, value);
  },
  get_dir(_: Realm, self: Platform): string {
    const root = documentElementOf(docOf(self));
    if (root === 0 || !isHTML(root, 'html')) {
      return '';
    }
    const value = asciiLowercase(getAttributeValue(root, 'dir') ?? '');
    return value === 'ltr' || value === 'rtl' || value === 'auto' ? value : '';
  },
  set_dir(R: Realm, self: Platform, value: string): void {
    const root = documentElementOf(docOf(self));
    if (root !== 0 && isHTML(root, 'html')) {
      setAttributeValue(R, root, 'dir', value);
    }
  },
  get_body: (_: Realm, self: Platform) => wrap(bodyOf(docOf(self))),
  set_body(R: Realm, self: Platform, body: object | null): void {
    const document = docOf(self);
    const id = body === null ? 0 : nodeId(body);
    if (id === 0 || !(isHTML(id, 'body') || isHTML(id, 'frameset'))) {
      throw domException(R, 'HierarchyRequestError', 'The new body must be a body or frameset element.');
    }
    const current = bodyOf(document);
    if (current === id) {
      return;
    }
    if (current !== 0) {
      mutations.replace(R, current, id, documentElementOf(document));
      return;
    }
    const root = documentElementOf(document);
    if (root === 0) {
      throw domException(R, 'HierarchyRequestError', 'The document has no document element.');
    }
    mutations.append(R, id, root);
  },
  get_head: (_: Realm, self: Platform) => wrap(headOf(docOf(self))),
  get_images: (R: Realm, self: Platform) => namedElements(R, self, 'images', (id) => isHTML(id, 'img')),
  get_applets: (R: Realm, self: Platform) => namedElements(R, self, 'applets', () => false),
  get_embeds: (R: Realm, self: Platform) => namedElements(R, self, 'embeds', (id) => isHTML(id, 'embed')),
  get_plugins: (R: Realm, self: Platform) => namedElements(R, self, 'embeds', (id) => isHTML(id, 'embed')),
  get_links: (R: Realm, self: Platform) =>
    namedElements(
      R,
      self,
      'links',
      (id) => (isHTML(id, 'a') || isHTML(id, 'area')) && getAttributeValue(id, 'href') !== null,
      ['href'],
    ),
  get_forms: (R: Realm, self: Platform) => namedElements(R, self, 'forms', (id) => isHTML(id, 'form')),
  get_anchors: (R: Realm, self: Platform) =>
    namedElements(R, self, 'anchors', (id) => isHTML(id, 'a') && getAttributeValue(id, 'name') !== null, ['name']),
  get_scripts: (R: Realm, self: Platform) => namedElements(R, self, 'scripts', (id) => isHTML(id, 'script')),
  getElementsByName: (R: Realm, self: Platform, name: string) =>
    cachedList(self, `name:${name}`, () =>
      filteredNodeList(
        R,
        idOfSelf(self),
        (id) => namespaceOf(id) === NamespaceCode.HTML && getAttributeValue(id, 'name') === name,
        ['name'],
      ),
    ),
  get_currentScript: (_: Realm, self: Platform) => wrap(documentState(docOf(self)).currentScript),
  get_defaultView: (_: Realm, self: Platform) => hooks.defaultView(docOf(self)),
  hasFocus: (_: Realm, self: Platform) => hooks.hasFocus(docOf(self)),
  get_activeElement: (_: Realm, self: Platform) => hooks.activeElement(docOf(self)),
  get_designMode: (_: Realm, self: Platform) => (documentState(docOf(self)).designMode ? 'on' : 'off'),
  set_designMode: (_: Realm, self: Platform, value: string) => {
    const lowered = asciiLowercase(value);
    if (lowered === 'on' || lowered === 'off') {
      documentState(docOf(self)).designMode = lowered === 'on';
      noteStateChange();
    }
  },
  execCommand: () => false,
  queryCommandEnabled: () => false,
  queryCommandIndeterm: () => false,
  queryCommandState: () => false,
  queryCommandSupported: () => false,
  queryCommandValue: () => '',
  get_hidden: () => false,
  get_visibilityState: () => 'visible',
  ...legacyColor('fgColor', 'text'),
  ...legacyColor('linkColor', 'link'),
  ...legacyColor('vlinkColor', 'vlink'),
  ...legacyColor('alinkColor', 'alink'),
  ...legacyColor('bgColor', 'bgcolor'),
  clear: () => {},
  captureEvents: () => {},
  releaseEvents: () => {},
  get_all: (R: Realm, self: Platform) => hooks.allCollection(R, self),
  close: () => {},
  supportedPropertyNames: (_: Realm, self: Platform) => supportedNames(self),
  namedGetter(R: Realm, self: Platform, name: string): object | undefined {
    const ids = namedItemCache(self).byName.get(name);
    if (ids === undefined || ids.length === 0) {
      return undefined;
    }
    if (ids.length === 1) {
      const id = ids[0];
      return (isHTML(id, 'iframe') ? hooks.contentWindow(id) : null) ?? wrap(id)!;
    }
    return cachedList(self, `named:${name}`, () =>
      createCollection(R, idOfSelf(self), () => true, {
        attributes: NAMED_ITEM_ATTRIBUTES,
        source: () => namedItemCache(self).byName.get(name) ?? [],
      }),
    );
  },
};

export const XMLDocument = {};

export const HTMLTitleElement = {
  get_text: (_: Realm, self: Platform) => childText(idOfSelf(self)),
  set_text: (R: Realm, self: Platform, value: string) => mutations.replaceAllWithText(R, idOfSelf(self), value),
};

export const HTMLBaseElement = {
  get_href(_: Realm, self: Platform): string {
    const id = idOfSelf(self);
    const href = getAttributeValue(id, 'href') ?? '';
    try {
      return new URL(href, fallbackBaseURL(ownerDocumentOf(id))).href;
    } catch {
      return href;
    }
  },
  set_href: (R: Realm, self: Platform, value: string) => setAttributeValue(R, idOfSelf(self), 'href', value),
};
