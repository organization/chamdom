import { IFACE } from '../generated/ids';
import { check, domException, typeError } from '../errors';
import {
  NamespaceCode,
  NodeField,
  NodeFlag,
  NodeType,
  attributeVersion,
  binding,
  elementLocalName,
  isXMLDocument,
  namespaceOf,
  read,
  treeVersion,
} from '../native';
import { NodeImpl, StateImpl } from '../objects';
import { Platform, create, create1 } from '../platform';
import { nodeId, ownerDocumentOf, peekWrapper, realmOfNode, tie, wrap } from '../wrap';
import { attrState, createAttr } from './attr';
import { cachedList, createCollection } from './collections';
import { documentState } from './document';
import { hooks } from './hooks';
import { parseMarkupFragment, setInnerMarkup } from './parsing';
import { mutations } from './mutations';
import { enableMutationLog, hasObservers, queueAttributeRecord } from './observers';
import { syncStates } from './states';
import { attributeChanged, hasCustomElements, isCustom, registryAttributeRoots } from './custom-elements';
import { slotAttributeChanged } from './shadow';
import {
  ChildNode,
  ParentNode,
  asciiLowercase,
  hasAsciiUpper,
  htmlUppercasedQualifiedName,
  idOfSelf,
  qualifiedNameOf,
  selectorError,
} from './node';
import { bumpAttributeVersion, firstChildOf, forEachDescendant, kindOf, nextSiblingOf, parentOf } from './tree';
import type { GetHTMLOptions, NamedNodeMapState, TokenListState } from '../types/dom';
import type { Realm } from '../types/realm';

export const ASCII_WHITESPACE = /[\t\n\f\r ]+/;

export const splitOnWhitespace = (value: string): string[] =>
  value.split(ASCII_WHITESPACE).filter((token) => token !== '');

export const orderedSet = (value: string): string[] => {
  const tokens: string[] = [];
  for (const token of splitOnWhitespace(value)) {
    if (!tokens.includes(token)) {
      tokens.push(token);
    }
  }
  return tokens;
};

const OLD_VALUE_ATTRIBUTES = new Set([
  'open',
  'name',
  'src',
  'srcset',
  'sizes',
  'crossorigin',
  'referrerpolicy',
  'href',
]);

export const wantsOldValue = (id: number, localName?: string): boolean => {
  if (hasObservers() || isCustom(id)) {
    return true;
  }
  if (localName !== undefined && !OLD_VALUE_ATTRIBUTES.has(localName)) {
    return false;
  }
  if (namespaceOf(id) !== NamespaceCode.HTML) {
    return false;
  }
  const tag = elementLocalName(id);
  return tag === 'dialog' || tag === 'details' || tag === 'img' || tag === 'track';
};

const ID_HASH_OFFSET = 'id'.length * 7 + 'id'.charCodeAt(0);

const createAttributeCache = (load: (id: number, name: string) => string | null) => {
  const ids = new Uint32Array(4096);
  const versions = new Uint32Array(4096);
  const names: (string | undefined)[] = Array.from({ length: 4096 });
  const values: (string | null)[] = Array.from({ length: 4096 }, () => null);

  const set = (id: number, name: string, value: string | null): void => {
    const slot = (Math.imul(id, 31) + name.length * 7 + name.charCodeAt(0)) & 4095;
    ids[slot] = id;
    versions[slot] = attributeVersion() + 1;
    names[slot] = name;
    values[slot] = value;
  };

  const get = (id: number, name: string): string | null => {
    const version = attributeVersion() + 1;
    const slot = (Math.imul(id, 31) + name.length * 7 + name.charCodeAt(0)) & 4095;
    if (ids[slot] === id && versions[slot] === version && names[slot] === name) {
      return values[slot];
    }
    const value = load(id, name);
    ids[slot] = id;
    versions[slot] = version;
    names[slot] = name;
    values[slot] = value;
    return value;
  };

  const getId = (id: number): string | null => {
    const version = attributeVersion() + 1;
    const slot = (Math.imul(id, 31) + ID_HASH_OFFSET) & 4095;
    if (ids[slot] === id && versions[slot] === version && names[slot] === 'id') {
      return values[slot];
    }
    const value = load(id, 'id');
    ids[slot] = id;
    versions[slot] = version;
    names[slot] = 'id';
    values[slot] = value;
    return value;
  };

  return { get, set, getId };
};

const matchResults = new Map<string, Map<number, boolean>>();
let matchTreeVersion = -1;
let matchAttrVersion = -1;
let matchEntries = 0;

const PSEUDO_CLASS = 1;
const EMPTY = 2;
const selectorTraits = new Map<string, number>();
let selectorTraitsLength = 0;

const traitsOf = (selectors: string): number => {
  let traits = selectorTraits.get(selectors);
  if (traits === undefined) {
    traits = (selectors.includes(':') ? PSEUDO_CLASS : 0) | (selectors.includes('empty') ? EMPTY : 0);
    if (selectorTraits.size >= 10_000 || selectorTraitsLength > 1 << 20) {
      selectorTraits.clear();
      selectorTraitsLength = 0;
    }
    selectorTraits.set(selectors, traits);
    selectorTraitsLength += selectors.length;
  }
  return traits;
};

const matchesFor = (selectors: string): Map<number, boolean> => {
  const tree = treeVersion();
  const attributes = attributeVersion();
  if (matchTreeVersion !== tree || matchAttrVersion !== attributes || matchEntries > 100_000) {
    matchResults.clear();
    matchTreeVersion = tree;
    matchAttrVersion = attributes;
    matchEntries = 0;
  }
  let results = matchResults.get(selectors);
  if (results === undefined) {
    results = new Map();
    matchResults.set(selectors, results);
  }
  matchEntries++;
  return results;
};

const byLocalName = createAttributeCache((id, name) => binding.getAttributeNs(id, null, name));
const byQualifiedName = createAttributeCache((id, name) => binding.getAttribute(id, name));

export const getHTML = (id: number, options: GetHTMLOptions): string =>
  binding.getHtml(
    id,
    options.serializableShadowRoots === true,
    (options.shadowRoots ?? []).map((root) => nodeId(root)),
    registryAttributeRoots(id),
  );

export const getAttributeValue = (id: number, localName: string): string | null => byLocalName.get(id, localName);

export const setLocalAttributeCache = (id: number, localName: string, value: string | null): void => {
  byLocalName.set(id, localName, value);
};

const nonces = new Map<number, string>();

export const nonceAttribute = {
  get_nonce(_: Realm, self: Platform): string {
    const id = idOfSelf(self);
    return nonces.get(id) ?? getAttributeValue(id, 'nonce') ?? '';
  },
  set_nonce: (_: Realm, self: Platform, value: string) => nonces.set(idOfSelf(self), value),
};

export const forgetNonces = (ids: Uint32Array): void => {
  if (nonces.size !== 0) {
    for (const id of ids) {
      nonces.delete(id);
    }
  }
};

const hideElementNonce = (id: number): void => {
  if (kindOf(id) !== NodeType.ELEMENT || (read(id, NodeField.KIND) & NodeFlag.CONNECTED) === 0) {
    return;
  }
  const ns = namespaceOf(id);
  if (ns !== NamespaceCode.HTML && ns !== NamespaceCode.SVG && ns !== NamespaceCode.MATHML) {
    return;
  }
  if (!documentState(ownerDocumentOf(id)).browsingContext) {
    return;
  }
  const value = getAttributeValue(id, 'nonce');
  if (value === null || value === '') {
    return;
  }
  nonces.set(id, value);
  binding.setAttributeNs(id, null, 'nonce', '');
  byLocalName.set(id, 'nonce', '');
  bumpAttributeVersion('nonce');
};

export const hideNonce = (id: number): void => {
  hideElementNonce(id);
  forEachDescendant(id, hideElementNonce);
};

let styleAttrVersion = 0;

export const currentStyleAttrVersion = (): number => styleAttrVersion;

export const notifyAttributeChanged = (
  R: Realm,
  id: number,
  localName: string,
  namespace: string | null,
  oldValue: string | null,
  value: string | null,
): void => {
  bumpAttributeVersion(localName);
  if (namespace === null && localName === 'style') {
    styleAttrVersion++;
  }
  if (localName === 'nonce' && namespace === null) {
    nonces.delete(id);
    if (value !== null && value !== '') {
      enableMutationLog();
    }
  }
  if (hasObservers()) {
    queueAttributeRecord(id, localName, namespace, oldValue);
  }
  if (hasCustomElements()) {
    attributeChanged(id, localName, namespace, oldValue, value);
  }
  if (namespace === null && (localName === 'slot' || localName === 'name')) {
    slotAttributeChanged(id, localName);
  }
  hooks.attributeChanged(R, id, localName, namespace, oldValue, value);
};

const changed = notifyAttributeChanged;

export const setAttributeValue = (
  R: Realm,
  id: number,
  localName: string,
  value: string,
  prefix: string | null = null,
  namespace: string | null = null,
): void => {
  const oldValue = wantsOldValue(id, namespace === null ? localName : undefined)
    ? binding.getAttributeNs(id, namespace, localName)
    : null;
  const qualifiedName = prefix === null ? localName : `${prefix}:${localName}`;
  check(R, binding.setAttributeNs(id, namespace, qualifiedName, value));
  if (namespace === null) {
    byLocalName.set(id, localName, value);
  }
  changed(R, id, localName, namespace, oldValue, value);
};

export const commitStyleAttribute = (R: Realm, id: number, context: number, css: string): string => {
  const oldValue = wantsOldValue(id, 'style') ? binding.getAttributeNs(id, null, 'style') : null;
  const value = binding.styleTextCommit(context, id, css);
  byLocalName.set(id, 'style', value);
  changed(R, id, 'style', null, oldValue, value);
  return value;
};

const replaceAttribute = (
  R: Realm,
  id: number,
  localName: string,
  value: string,
  prefix: string | null,
  namespace: string | null,
): void => {
  const oldValue = wantsOldValue(id, namespace === null ? localName : undefined)
    ? binding.getAttributeNs(id, namespace, localName)
    : null;
  binding.replaceAttribute(id, namespace, prefix, localName, value);
  if (namespace === null) {
    byLocalName.set(id, localName, value);
  }
  changed(R, id, localName, namespace, oldValue, value);
};

export const removeAttributeValue = (
  R: Realm,
  id: number,
  localName: string,
  namespace: string | null = null,
): void => {
  const value = binding.getAttributeNs(id, namespace, localName);
  if (value === null) {
    return;
  }
  detachAttr(id, namespace, localName, value);
  binding.removeAttributeNs(id, namespace, localName);
  changed(R, id, localName, namespace, value, null);
};

const hasHTMLNames = (id: number): boolean =>
  namespaceOf(id) === NamespaceCode.HTML && !isXMLDocument(ownerDocumentOf(id));

class DOMTokenListImpl extends StateImpl<TokenListState> {}

export const tokenList = (R: Realm, self: Platform, localName: string, supported?: readonly string[]): object => {
  const extra = NodeImpl.extra(self as NodeImpl);
  if (localName === 'class') {
    return (extra.classList ??= tie(
      create1(R, IFACE.DOMTokenList, DOMTokenListImpl, { element: idOfSelf(self), localName, supported }),
      self,
    ));
  }
  const key = `tokenList:${localName}`;
  return (extra[key] ??= tie(
    create1(R, IFACE.DOMTokenList, DOMTokenListImpl, { element: idOfSelf(self), localName, supported }),
    self,
  ));
};

const tokenState = (self: Platform): TokenListState => StateImpl.state(self as DOMTokenListImpl);

const tokensOf = (state: TokenListState): string[] =>
  orderedSet(getAttributeValue(state.element, state.localName) ?? '');

const checkClassListStatus = (R: Realm, status: number): boolean => {
  if (status === 2) {
    throw domException(R, 'SyntaxError', 'The token must not be empty.');
  }
  if (status === 3) {
    throw domException(R, 'InvalidCharacterError', 'The token must not contain ASCII whitespace.');
  }
  return status === 1;
};

const updateTokens = (R: Realm, state: TokenListState, tokens: string[]): void => {
  if (getAttributeValue(state.element, state.localName) === null && tokens.length === 0) {
    return;
  }
  setAttributeValue(R, state.element, state.localName, tokens.join(' '));
};

const validateToken = (R: Realm, token: string): void => {
  if (token === '') {
    throw domException(R, 'SyntaxError', 'The token must not be empty.');
  }
  for (let i = 0; i < token.length; i++) {
    const code = token.charCodeAt(i);
    if (code === 32 || code === 9 || code === 10 || code === 12 || code === 13) {
      throw domException(R, 'InvalidCharacterError', 'The token must not contain ASCII whitespace.');
    }
  }
};

export const DOMTokenList = {
  get_length: (_: Realm, self: Platform) => tokensOf(tokenState(self)).length,
  item(_: Realm, self: Platform, index: number): string | null {
    return tokensOf(tokenState(self))[index] ?? null;
  },
  contains: (_: Realm, self: Platform, token: string) => tokensOf(tokenState(self)).includes(token),
  add1(R: Realm, self: Platform, token: string): void {
    const state = tokenState(self);
    if (state.localName === 'class' && !wantsOldValue(state.element, 'class')) {
      if (checkClassListStatus(R, binding.classListAdd(state.element, token))) {
        changed(R, state.element, 'class', null, null, null);
      }
      return;
    }
    validateToken(R, token);
    const set = tokensOf(state);
    if (!set.includes(token)) {
      set.push(token);
    }
    updateTokens(R, state, set);
  },
  add(R: Realm, self: Platform, ...tokens: string[]): void {
    if (tokens.length === 1) {
      DOMTokenList.add1(R, self, tokens[0]);
      return;
    }
    for (let i = 0; i < tokens.length; i++) {
      validateToken(R, tokens[i]);
    }
    const state = tokenState(self);
    const set = tokensOf(state);
    for (const token of tokens) {
      if (!set.includes(token)) {
        set.push(token);
      }
    }
    updateTokens(R, state, set);
  },
  remove1(R: Realm, self: Platform, token: string): void {
    const state = tokenState(self);
    if (state.localName === 'class' && !wantsOldValue(state.element, 'class')) {
      if (checkClassListStatus(R, binding.classListRemove(state.element, token))) {
        changed(R, state.element, 'class', null, null, null);
      }
      return;
    }
    validateToken(R, token);
    updateTokens(
      R,
      state,
      tokensOf(state).filter((item) => item !== token),
    );
  },
  remove(R: Realm, self: Platform, ...tokens: string[]): void {
    if (tokens.length === 1) {
      DOMTokenList.remove1(R, self, tokens[0]);
      return;
    }
    for (let i = 0; i < tokens.length; i++) {
      validateToken(R, tokens[i]);
    }
    const state = tokenState(self);
    updateTokens(
      R,
      state,
      tokensOf(state).filter((token) => !tokens.includes(token)),
    );
  },
  toggle(R: Realm, self: Platform, token: string, force: boolean | undefined): boolean {
    validateToken(R, token);
    const state = tokenState(self);
    const set = tokensOf(state);
    if (set.includes(token)) {
      if (force === undefined || !force) {
        updateTokens(
          R,
          state,
          set.filter((item) => item !== token),
        );
        return false;
      }
      return true;
    }
    if (force === undefined || force) {
      set.push(token);
      updateTokens(R, state, set);
      return true;
    }
    return false;
  },
  replace(R: Realm, self: Platform, token: string, newToken: string): boolean {
    if (token === '' || newToken === '') {
      throw domException(R, 'SyntaxError', 'The token must not be empty.');
    }
    validateToken(R, token);
    validateToken(R, newToken);
    const state = tokenState(self);
    const set = tokensOf(state);
    if (!set.includes(token)) {
      return false;
    }
    const result: string[] = [];
    for (const item of set) {
      if (item !== token && item !== newToken) {
        result.push(item);
      } else if (!result.includes(newToken)) {
        result.push(newToken);
      }
    }
    updateTokens(R, state, result);
    return true;
  },
  supports(R: Realm, self: Platform, token: string): boolean {
    const supported = tokenState(self).supported;
    if (supported === undefined) {
      throw typeError(R, `The attribute has no supported tokens.`);
    }
    return supported.includes(asciiLowercase(token));
  },
  get_value: (_: Realm, self: Platform) => {
    const state = tokenState(self);
    return getAttributeValue(state.element, state.localName) ?? '';
  },
  set_value(R: Realm, self: Platform, value: string): void {
    const state = tokenState(self);
    setAttributeValue(R, state.element, state.localName, value);
  },
  toString: (_: Realm, self: Platform) => {
    const state = tokenState(self);
    return getAttributeValue(state.element, state.localName) ?? '';
  },
};

const attrKey = (namespace: string | null, localName: string): string => `${namespace ?? ''}\0${localName}`;

const attrNodes = (self: Platform): Map<string, object> => {
  const extra = NodeImpl.extra(self as NodeImpl);
  return ((extra.attrNodes as Map<string, object> | undefined) ??= new Map<string, object>());
};

const attrNodeFor = (
  element: Platform,
  namespace: string | null,
  prefix: string | null,
  localName: string,
  value: string,
): object => {
  const nodes = attrNodes(element);
  const key = attrKey(namespace, localName);
  let attr = nodes.get(key);
  if (attr === undefined) {
    const id = idOfSelf(element);
    attr = createAttr(realmOfNode(id), ownerDocumentOf(id), namespace, prefix, localName, value, id);
    nodes.set(key, attr);
  }
  return attr;
};

interface AttributeEntry {
  namespace: string | null;
  prefix: string | null;
  localName: string;
  value: string;
}

const attributeCache = new Map<number, AttributeEntry[]>();
let attributeCacheVersion = -1;

export const attributeList = (id: number): AttributeEntry[] => {
  const version = attributeVersion();
  if (version !== attributeCacheVersion) {
    attributeCache.clear();
    attributeCacheVersion = version;
  } else {
    const cached = attributeCache.get(id);
    if (cached !== undefined) {
      return cached;
    }
  }
  const flat = binding.attributes(id);
  const list: AttributeEntry[] = [];
  for (let i = 0; i < flat.length; i += 4) {
    list.push({
      namespace: flat[i] === '' ? null : flat[i],
      prefix: flat[i + 1] === '' ? null : flat[i + 1],
      localName: flat[i + 2],
      value: flat[i + 3],
    });
  }
  if (attributeCache.size >= 4096) {
    attributeCache.clear();
  }
  attributeCache.set(id, list);
  return list;
};

const findByQualifiedName = (id: number, qualifiedName: string) => {
  const name = hasHTMLNames(id) ? asciiLowercase(qualifiedName) : qualifiedName;
  return attributeList(id).find(
    (attribute) =>
      (attribute.prefix === null ? attribute.localName : `${attribute.prefix}:${attribute.localName}`) === name,
  );
};

const detachAttr = (id: number, namespace: string | null, localName: string, value: string): void => {
  const wrapper = peekWrapper(id);
  const nodes =
    wrapper === undefined
      ? undefined
      : (NodeImpl.extra(Platform.unwrap(wrapper) as NodeImpl).attrNodes as Map<string, object> | undefined);
  const key = attrKey(namespace, localName);
  const attr = nodes?.get(key);
  if (attr !== undefined) {
    const state = attrState(Platform.unwrap(attr)!);
    state.document = ownerDocumentOf(id);
    state.element = 0;
    state.value = value;
    nodes!.delete(key);
  }
};

const setAttributeNode = (R: Realm, self: Platform, attr: object): object | null => {
  const attrImpl = Platform.unwrap(attr)!;
  const state = attrState(attrImpl);
  const id = idOfSelf(self);
  if (state.element !== 0 && state.element !== id) {
    throw domException(R, 'InUseAttributeError', 'The attribute is in use by another element.');
  }
  const existing = attributeList(id).find(
    (item) => item.namespace === state.namespace && item.localName === state.localName,
  );
  if (existing !== undefined && state.element === id) {
    return attr;
  }
  const value = state.value;
  let old: object | null = null;
  if (existing !== undefined) {
    old = attrNodeFor(self, existing.namespace, existing.prefix, existing.localName, existing.value);
    detachAttr(id, existing.namespace, existing.localName, existing.value);
  }
  if (state.document !== ownerDocumentOf(id)) {
    state.document = ownerDocumentOf(id);
  }
  replaceAttribute(R, id, state.localName, value, state.prefix, state.namespace);
  state.element = id;
  attrNodes(self).set(attrKey(state.namespace, state.localName), attr);
  return old;
};

class NamedNodeMapImpl extends StateImpl<NamedNodeMapState> {}

const mapElement = (self: Platform): Platform => StateImpl.state(self as NamedNodeMapImpl).element;

export const NamedNodeMap = {
  get_length: (_: Realm, self: Platform) => binding.attributes(idOfSelf(mapElement(self))).length / 4,
  item(R: Realm, self: Platform, index: number): object | null {
    const element = mapElement(self);
    const attribute = attributeList(idOfSelf(element))[index];
    return attribute === undefined
      ? null
      : attrNodeFor(element, attribute.namespace, attribute.prefix, attribute.localName, attribute.value);
  },
  getNamedItem(R: Realm, self: Platform, qualifiedName: string): object | null {
    return Element.getAttributeNode(R, mapElement(self), qualifiedName);
  },
  getNamedItemNS(R: Realm, self: Platform, namespace: string | null, localName: string): object | null {
    return Element.getAttributeNodeNS(R, mapElement(self), namespace, localName);
  },
  setNamedItem: (R: Realm, self: Platform, attr: object) => setAttributeNode(R, mapElement(self), attr),
  setNamedItemNS: (R: Realm, self: Platform, attr: object) => setAttributeNode(R, mapElement(self), attr),
  removeNamedItem(R: Realm, self: Platform, qualifiedName: string): object {
    const element = mapElement(self);
    const attr = Element.getAttributeNode(R, element, qualifiedName);
    if (attr === null) {
      throw domException(R, 'NotFoundError', `No attribute named '${qualifiedName}'.`);
    }
    return Element.removeAttributeNode(R, element, attr);
  },
  removeNamedItemNS(R: Realm, self: Platform, namespace: string | null, localName: string): object {
    const element = mapElement(self);
    const attr = Element.getAttributeNodeNS(R, element, namespace, localName);
    if (attr === null) {
      throw domException(R, 'NotFoundError', `No attribute named '${localName}'.`);
    }
    return Element.removeAttributeNode(R, element, attr);
  },
  supportedPropertyNames(_: Realm, self: Platform): string[] {
    const id = idOfSelf(mapElement(self));
    const names: string[] = [];
    for (const attribute of attributeList(id)) {
      const name = attribute.prefix === null ? attribute.localName : `${attribute.prefix}:${attribute.localName}`;
      if (names.includes(name)) {
        continue;
      }
      if (hasHTMLNames(id) && /[A-Z]/.test(name)) {
        continue;
      }
      names.push(name);
    }
    return names;
  },
};

const documentOf = (id: number): number => (kindOf(id) === NodeType.DOCUMENT ? id : ownerDocumentOf(id));

const tagNameCollection = (R: Realm, root: number, qualifiedName: string): object => {
  if (qualifiedName === '*') {
    return createCollection(R, root, () => true);
  }
  const lowered = asciiLowercase(qualifiedName);
  const htmlDocument = !isXMLDocument(documentOf(root));
  return createCollection(R, root, (id) => {
    const name = qualifiedNameOf(id);
    return htmlDocument && namespaceOf(id) === NamespaceCode.HTML ? name === lowered : name === qualifiedName;
  });
};

const tagNameNSCollection = (R: Realm, root: number, namespace: string | null, localName: string): object => {
  const ns = namespace === '' ? null : namespace;
  return createCollection(R, root, (id) => {
    if (ns !== '*' && binding.namespaceUri(id) !== ns) {
      return false;
    }
    return localName === '*' || elementLocalName(id) === localName;
  });
};

const classNameCollection = (R: Realm, root: number, classNames: string): object => {
  const classes = orderedSet(classNames);
  const document = kindOf(root) === NodeType.DOCUMENT ? root : ownerDocumentOf(root);
  const quirks = binding.quirksMode(document) === 2;
  if (classes.length === 0) {
    return createCollection(R, root, () => false);
  }
  const wanted = quirks ? classes.map(asciiLowercase) : classes;
  return createCollection(
    R,
    root,
    (id) => {
      const value = getAttributeValue(id, 'class');
      if (value === null) {
        return false;
      }
      const own = splitOnWhitespace(quirks ? asciiLowercase(value) : value);
      return wanted.every((name) => own.includes(name));
    },
    { attributes: ['class'] },
  );
};

export const GetElements = {
  getElementsByTagName: (R: Realm, self: Platform, qualifiedName: string) =>
    cachedList(self, `tag:${isXMLDocument(documentOf(idOfSelf(self)))}:${qualifiedName}`, () =>
      tagNameCollection(R, idOfSelf(self), qualifiedName),
    ),
  getElementsByTagNameNS: (R: Realm, self: Platform, namespace: string | null, localName: string) =>
    cachedList(self, `tagNS:${namespace}\0${localName}`, () =>
      tagNameNSCollection(R, idOfSelf(self), namespace, localName),
    ),
  getElementsByClassName: (R: Realm, self: Platform, classNames: string) =>
    cachedList(self, `class:${classNames}`, () => classNameCollection(R, idOfSelf(self), classNames)),
};

export const insertAdjacent = (R: Realm, id: number, where: string, node: number): number | null => {
  switch (asciiLowercase(where)) {
    case 'beforebegin': {
      const parent = parentOf(id);
      if (parent === 0) {
        return null;
      }
      mutations.preInsert(R, node, parent, id);
      return node;
    }
    case 'afterbegin':
      mutations.preInsert(R, node, id, firstChildOf(id));
      return node;
    case 'beforeend':
      mutations.preInsert(R, node, id, 0);
      return node;
    case 'afterend': {
      const parent = parentOf(id);
      if (parent === 0) {
        return null;
      }
      mutations.preInsert(R, node, parent, nextSiblingOf(id));
      return node;
    }
    default:
      throw domException(R, 'SyntaxError', `'${where}' is not a valid position.`);
  }
};

export const Element = {
  get_namespaceURI: (_: Realm, self: Platform) => binding.namespaceUri(idOfSelf(self)),
  get_prefix: (_: Realm, self: Platform) => binding.prefix(idOfSelf(self)),
  get_localName: (_: Realm, self: Platform) => elementLocalName(idOfSelf(self)),
  get_tagName: (_: Realm, self: Platform) => htmlUppercasedQualifiedName(idOfSelf(self)),
  get_id: (_: Realm, self: Platform) => getAttributeValue(idOfSelf(self), 'id') ?? '',
  get_id_id: (id: number) => byLocalName.getId(id) ?? '',
  set_id: (R: Realm, self: Platform, value: string) => setAttributeValue(R, idOfSelf(self), 'id', value),
  get_className: (_: Realm, self: Platform) => getAttributeValue(idOfSelf(self), 'class') ?? '',
  get_className_id: (id: number) => byLocalName.get(id, 'class') ?? '',
  set_className: (R: Realm, self: Platform, value: string) => setAttributeValue(R, idOfSelf(self), 'class', value),
  get_classList: (R: Realm, self: Platform) => tokenList(R, self, 'class'),
  get_slot: (_: Realm, self: Platform) => getAttributeValue(idOfSelf(self), 'slot') ?? '',
  set_slot: (R: Realm, self: Platform, value: string) => setAttributeValue(R, idOfSelf(self), 'slot', value),
  hasAttributes: (_: Realm, self: Platform) => binding.attributes(idOfSelf(self)).length > 0,
  get_attributes(R: Realm, self: Platform): object {
    const extra = NodeImpl.extra(self as NodeImpl);
    return (extra.attributes ??= create(R, IFACE.NamedNodeMap, NamedNodeMapImpl, [{ element: self }]));
  },
  getAttributeNames: (_: Realm, self: Platform) => binding.attributeNames(idOfSelf(self)),
  getAttribute: (_: Realm, self: Platform, name: string) => byQualifiedName.get(idOfSelf(self), name),
  getAttributeNS: (_: Realm, self: Platform, namespace: string | null, localName: string) =>
    binding.getAttributeNs(idOfSelf(self), namespace === '' ? null : namespace, localName),
  setAttribute(R: Realm, self: Platform, qualifiedName: string, value: string): void {
    const id = idOfSelf(self);
    if (
      !hasObservers() &&
      !hasCustomElements() &&
      !qualifiedName.includes(':') &&
      !OLD_VALUE_ATTRIBUTES.has(qualifiedName) &&
      !hasAsciiUpper(qualifiedName)
    ) {
      const status = check(R, binding.setAttribute(id, qualifiedName, value));
      if (status === 2) {
        if (hooks.isHookedAttribute(qualifiedName)) {
          changed(R, id, qualifiedName, null, value, value);
        }
        return;
      }
      if (status === 0) {
        changed(R, id, qualifiedName, null, null, value);
      } else {
        const existing = findByQualifiedName(id, qualifiedName)!;
        changed(R, id, existing.localName, existing.namespace, null, value);
      }
      return;
    }
    const localName = hasHTMLNames(id) ? asciiLowercase(qualifiedName) : qualifiedName;
    if (!qualifiedName.includes(':') && !wantsOldValue(id, localName)) {
      const status = check(R, binding.setAttribute(id, qualifiedName, value));
      if (status === 0 || status === 2) {
        changed(R, id, localName, null, null, value);
      } else {
        const existing = findByQualifiedName(id, qualifiedName)!;
        changed(R, id, existing.localName, existing.namespace, null, value);
      }
      return;
    }
    const existing = findByQualifiedName(id, qualifiedName);
    const oldValue = existing?.value ?? null;
    check(R, binding.setAttribute(id, qualifiedName, value));
    changed(
      R,
      id,
      existing?.localName ?? (hasHTMLNames(id) ? asciiLowercase(qualifiedName) : qualifiedName),
      existing?.namespace ?? null,
      oldValue,
      value,
    );
  },
  setAttributeNS(R: Realm, self: Platform, namespace: string | null, qualifiedName: string, value: string): void {
    const id = idOfSelf(self);
    const ns = namespace === '' ? null : namespace;
    const localName = qualifiedName.includes(':') ? qualifiedName.slice(qualifiedName.indexOf(':') + 1) : qualifiedName;
    const oldValue = wantsOldValue(id) ? binding.getAttributeNs(id, ns, localName) : null;
    check(R, binding.setAttributeNs(id, ns, qualifiedName, value));
    changed(R, id, localName, ns, oldValue, value);
  },
  removeAttribute(R: Realm, self: Platform, qualifiedName: string): void {
    const id = idOfSelf(self);
    const existing = findByQualifiedName(id, qualifiedName);
    if (existing === undefined) {
      return;
    }
    detachAttr(id, existing.namespace, existing.localName, existing.value);
    binding.removeAttributeNs(id, existing.namespace, existing.localName);
    changed(R, id, existing.localName, existing.namespace, existing.value, null);
  },
  removeAttributeNS(R: Realm, self: Platform, namespace: string | null, localName: string): void {
    const id = idOfSelf(self);
    const ns = namespace === '' ? null : namespace;
    const value = binding.getAttributeNs(id, ns, localName);
    if (value === null) {
      return;
    }
    detachAttr(id, ns, localName, value);
    binding.removeAttributeNs(id, ns, localName);
    changed(R, id, localName, ns, value, null);
  },
  toggleAttribute(R: Realm, self: Platform, qualifiedName: string, force: boolean | undefined): boolean {
    const id = idOfSelf(self);
    const existing = findByQualifiedName(id, qualifiedName);
    const result = check(R, binding.toggleAttribute(id, qualifiedName, force));
    const present = result === 1;
    if (existing === undefined && present) {
      changed(R, id, hasHTMLNames(id) ? asciiLowercase(qualifiedName) : qualifiedName, null, null, '');
    } else if (existing !== undefined && !present) {
      detachAttr(id, existing.namespace, existing.localName, existing.value);
      changed(R, id, existing.localName, existing.namespace, existing.value, null);
    }
    return present;
  },
  hasAttribute: (_: Realm, self: Platform, name: string) => binding.getAttribute(idOfSelf(self), name) !== null,
  hasAttributeNS: (_: Realm, self: Platform, namespace: string | null, localName: string) =>
    binding.getAttributeNs(idOfSelf(self), namespace === '' ? null : namespace, localName) !== null,
  getAttributeNode(R: Realm, self: Platform, qualifiedName: string): object | null {
    const attribute = findByQualifiedName(idOfSelf(self), qualifiedName);
    return attribute === undefined
      ? null
      : attrNodeFor(self, attribute.namespace, attribute.prefix, attribute.localName, attribute.value);
  },
  getAttributeNodeNS(R: Realm, self: Platform, namespace: string | null, localName: string): object | null {
    const ns = namespace === '' ? null : namespace;
    const attribute = attributeList(idOfSelf(self)).find(
      (item) => item.namespace === ns && item.localName === localName,
    );
    return attribute === undefined
      ? null
      : attrNodeFor(self, attribute.namespace, attribute.prefix, attribute.localName, attribute.value);
  },
  setAttributeNode: (R: Realm, self: Platform, attr: object) => setAttributeNode(R, self, attr),
  setAttributeNodeNS: (R: Realm, self: Platform, attr: object) => setAttributeNode(R, self, attr),
  removeAttributeNode(R: Realm, self: Platform, attr: object): object {
    const state = attrState(Platform.unwrap(attr)!);
    const id = idOfSelf(self);
    if (state.element !== id) {
      throw domException(R, 'NotFoundError', 'The attribute is not owned by this element.');
    }
    const value = binding.getAttributeNs(id, state.namespace, state.localName) ?? '';
    attrNodes(self).delete(attrKey(state.namespace, state.localName));
    state.element = 0;
    state.value = value;
    binding.removeAttributeNs(id, state.namespace, state.localName);
    changed(R, id, state.localName, state.namespace, value, null);
    return attr;
  },
  closest(R: Realm, self: Platform, selectors: string): object | null {
    if ((traitsOf(selectors) & PSEUDO_CLASS) !== 0) {
      syncStates(idOfSelf(self));
    }
    const result = binding.closest(idOfSelf(self), selectors);
    if (result < 0) {
      throw selectorError(R, selectors);
    }
    return wrap(result);
  },
  matches(R: Realm, self: Platform, selectors: string): boolean {
    const id = idOfSelf(self);
    const traits = traitsOf(selectors);
    if ((traits & PSEUDO_CLASS) !== 0) {
      syncStates(id);
    }
    const cache = (traits & EMPTY) !== 0 ? undefined : matchesFor(selectors);
    const known = cache?.get(id);
    if (known !== undefined) {
      return known;
    }
    const result = binding.matches(id, selectors);
    if (result < 0) {
      throw selectorError(R, selectors);
    }
    cache?.set(id, result === 1);
    return result === 1;
  },
  webkitMatchesSelector: (R: Realm, self: Platform, selectors: string) => Element.matches(R, self, selectors),
  ...GetElements,
  insertAdjacentElement(R: Realm, self: Platform, where: string, element: object): object | null {
    const result = insertAdjacent(R, idOfSelf(self), where, nodeId(element));
    return result === null ? null : element;
  },
  insertAdjacentText(R: Realm, self: Platform, where: string, data: string): void {
    const id = idOfSelf(self);
    insertAdjacent(R, id, where, binding.createText(ownerDocumentOf(id), data));
  },
  get_innerHTML: (_: Realm, self: Platform) => binding.innerHtml(idOfSelf(self)),
  set_innerHTML(R: Realm, self: Platform, html: string): void {
    setInnerMarkup(R, idOfSelf(self), html);
  },
  get_outerHTML: (_: Realm, self: Platform) => binding.outerHtml(idOfSelf(self)),
  set_outerHTML(R: Realm, self: Platform, html: string): void {
    const id = idOfSelf(self);
    let parent = parentOf(id);
    if (parent === 0) {
      return;
    }
    if (kindOf(parent) === NodeType.DOCUMENT) {
      throw domException(R, 'NoModificationAllowedError', 'Cannot set outerHTML on the document element.');
    }
    if (kindOf(parent) === NodeType.DOCUMENT_FRAGMENT) {
      parent = check(R, binding.createElement(ownerDocumentOf(id), 'body'));
    }
    const fragment = parseMarkupFragment(R, parent, html);
    mutations.replace(R, id, fragment, parentOf(id));
  },
  insertAdjacentHTML(R: Realm, self: Platform, position: string, html: string): void {
    const id = idOfSelf(self);
    const where = asciiLowercase(position);
    let context: number;
    if (where === 'beforebegin' || where === 'afterend') {
      context = parentOf(id);
      if (context === 0 || kindOf(context) === NodeType.DOCUMENT) {
        throw domException(R, 'NoModificationAllowedError', 'The element has no parent element.');
      }
    } else if (where === 'afterbegin' || where === 'beforeend') {
      context = id;
    } else {
      throw domException(R, 'SyntaxError', `'${position}' is not a valid position.`);
    }
    const registryContext = context;
    if (
      kindOf(context) !== 1 ||
      (binding.namespaceUri(context) === 'http://www.w3.org/1999/xhtml' &&
        elementLocalName(context) === 'html' &&
        !isXMLDocument(ownerDocumentOf(context)))
    ) {
      context = check(R, binding.createElement(ownerDocumentOf(id), 'body'));
    }
    const fragment = isXMLDocument(ownerDocumentOf(context))
      ? parseMarkupFragment(R, context, html)
      : mutations.parseFragment(context, html, false, false, null, registryContext);
    insertAdjacent(R, id, where, fragment);
  },
  getHTML: (_: Realm, self: Platform, options: GetHTMLOptions) => getHTML(idOfSelf(self), options),
  ...ParentNode,
  ...ChildNode,
};
