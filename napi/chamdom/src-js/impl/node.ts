import { IFACE } from '../generated/ids';
import { check, domException } from '../errors';
import {
  Namespace,
  NamespaceCode,
  NodeField,
  NodeFlag,
  NodeType,
  attributeVersion as nativeAttributeVersion,
  binding,
  dataVersion,
  elementLocalName,
  isXMLDocument,
  namespaceOf,
  read,
  treeVersion,
} from '../native';
import { NodeImpl } from '../objects';
import { Platform, create } from '../platform';
import { nodeId, ownerDocumentOf, registerWrapper, wrap } from '../wrap';
import { syncStates } from './states';
import { attrState, attrValue } from './attr';
import { childNodesList, createCollection, staticNodeList } from './collections';
import { instructionAttributes, mutations } from './mutations';
import { liveRanges } from './observers';
import {
  firstChildOf,
  forEachDescendant,
  indexOf,
  isElementId,
  isInclusiveAncestor,
  isShadowRootId,
  kindOf,
  lastChildOf,
  nextSiblingOf,
  parentOf,
  previousSiblingOf,
  rootOf,
} from './tree';
import { hooks } from './hooks';
import type { AnyConstructor } from '../types/common';
import type { CachedQuery } from '../types/dom';
import type { Realm } from '../types/realm';

export const idOfSelf = (self: Platform): number => NodeImpl.id(self as NodeImpl);

const qualifiedNameCache: string[] = [];

export const qualifiedNameOf = (id: number): string => {
  if (read(id, NodeField.KIND) & NodeFlag.PREFIXED) {
    return binding.qualifiedName(id);
  }
  return elementLocalName(id);
};

export const htmlUppercasedQualifiedName = (id: number): string => {
  const name = qualifiedNameOf(id);
  if (namespaceOf(id) === NamespaceCode.HTML && !isXMLDocument(ownerDocumentOf(id))) {
    if (read(id, NodeField.KIND) & NodeFlag.PREFIXED) {
      return name.toUpperCase();
    }
    const nameId = read(id, NodeField.NAME);
    return (qualifiedNameCache[nameId] ??= asciiUppercase(name));
  }
  return name;
};

export const asciiUppercase = (value: string): string => value.replace(/[a-z]+/g, (match) => match.toUpperCase());

export const hasAsciiUpper = (value: string): boolean => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      return true;
    }
  }
  return false;
};

export const stripAsciiWhitespace = (value: string): string =>
  value.replace(/^[\t\n\f\r ]+/, '').replace(/(?<![\t\n\f\r ])[\t\n\f\r ]+$/, '');

export const asciiLowercase = (value: string): string =>
  hasAsciiUpper(value) ? value.replace(/[A-Z]+/g, (match) => match.toLowerCase()) : value;

export const nodeName = (self: Platform): string => {
  const id = idOfSelf(self);
  if (id === 0) {
    const state = attrState(self);
    return state.prefix === null ? state.localName : `${state.prefix}:${state.localName}`;
  }
  switch (kindOf(id)) {
    case NodeType.ELEMENT:
      return htmlUppercasedQualifiedName(id);
    case NodeType.TEXT:
      return '#text';
    case NodeType.CDATA_SECTION:
      return '#cdata-section';
    case NodeType.PROCESSING_INSTRUCTION:
      return binding.processingInstructionTarget(id);
    case NodeType.COMMENT:
      return '#comment';
    case NodeType.DOCUMENT:
      return '#document';
    case NodeType.DOCUMENT_TYPE:
      return binding.doctype(id)[0];
    default:
      return '#document-fragment';
  }
};

export const isCharacterData = (kind: number): boolean =>
  kind === NodeType.TEXT ||
  kind === NodeType.CDATA_SECTION ||
  kind === NodeType.COMMENT ||
  kind === NodeType.PROCESSING_INSTRUCTION;

export const textContentOf = (R: Realm, self: Platform): string | null => {
  const id = idOfSelf(self);
  if (id === 0) {
    return attrValue(self);
  }
  const tv = treeVersion();
  const dv = dataVersion();
  if (id === R.textCacheId && tv === R.textCacheTree && dv === R.textCacheData) {
    return R.textCacheValue;
  }
  const kind = kindOf(id);
  const value = kind === NodeType.DOCUMENT || kind === NodeType.DOCUMENT_TYPE ? null : binding.textContent(id);
  R.textCacheId = id;
  R.textCacheTree = tv;
  R.textCacheData = dv;
  R.textCacheValue = value;
  return value;
};

export const setTextContent = (R: Realm, self: Platform, value: string | null): void => {
  const id = idOfSelf(self);
  if (id === 0) {
    mutations.setAttrValue(R, self, value ?? '');
    return;
  }
  const kind = kindOf(id);
  if (kind === NodeType.ELEMENT || kind === NodeType.DOCUMENT_FRAGMENT) {
    mutations.replaceAllWithText(R, id, value ?? '');
  } else if (isCharacterData(kind)) {
    mutations.replaceData(R, id, 0, binding.data(id).length, value ?? '');
  }
};

const lookupNamespace = (id: number, prefix: string | null): string | null => {
  if (id === 0) {
    return null;
  }
  switch (kindOf(id)) {
    case NodeType.ELEMENT: {
      if (prefix === 'xml') {
        return 'http://www.w3.org/XML/1998/namespace';
      }
      if (prefix === 'xmlns') {
        return Namespace.XMLNS;
      }
      const namespace = binding.namespaceUri(id);
      if (namespace !== null && binding.prefix(id) === prefix) {
        return namespace;
      }
      const value =
        prefix === null
          ? binding.getAttributeNs(id, Namespace.XMLNS, 'xmlns')
          : binding.getAttributeNs(id, Namespace.XMLNS, prefix);
      const declared = prefix === null ? hasXmlnsDefault(id) : value !== null && attributeHasPrefix(id, prefix);
      if (declared) {
        return value === '' ? null : value;
      }
      const parent = parentOf(id);
      return parent !== 0 && isElementId(parent) ? lookupNamespace(parent, prefix) : null;
    }
    case NodeType.DOCUMENT: {
      const element = documentElementOf(id);
      return element === 0 ? null : lookupNamespace(element, prefix);
    }
    case NodeType.DOCUMENT_TYPE:
    case NodeType.DOCUMENT_FRAGMENT:
      return null;
    default: {
      const parent = parentOf(id);
      return parent !== 0 && isElementId(parent) ? lookupNamespace(parent, prefix) : null;
    }
  }
};

const hasXmlnsDefault = (id: number): boolean => {
  const list = binding.attributes(id);
  for (let i = 0; i < list.length; i += 4) {
    if (list[i] === Namespace.XMLNS && list[i + 1] === '' && list[i + 2] === 'xmlns') {
      return true;
    }
  }
  return false;
};

const attributeHasPrefix = (id: number, prefix: string): boolean => {
  const list = binding.attributes(id);
  for (let i = 0; i < list.length; i += 4) {
    if (list[i] === Namespace.XMLNS && list[i + 1] === 'xmlns' && list[i + 2] === prefix) {
      return true;
    }
  }
  return false;
};

const lookupPrefix = (id: number, namespace: string): string | null => {
  const prefix = binding.prefix(id);
  if (binding.namespaceUri(id) === namespace && prefix !== null) {
    return prefix;
  }
  const list = binding.attributes(id);
  for (let i = 0; i < list.length; i += 4) {
    if (list[i + 1] === 'xmlns' && list[i + 3] === namespace) {
      return list[i + 2];
    }
  }
  const parent = parentOf(id);
  return parent !== 0 && isElementId(parent) ? lookupPrefix(parent, namespace) : null;
};

const elementForLookup = (self: Platform): number => {
  const id = idOfSelf(self);
  if (id === 0) {
    return attrState(self).element;
  }
  switch (kindOf(id)) {
    case NodeType.ELEMENT:
      return id;
    case NodeType.DOCUMENT:
      return documentElementOf(id);
    case NodeType.DOCUMENT_TYPE:
    case NodeType.DOCUMENT_FRAGMENT:
      return 0;
    default: {
      const parent = parentOf(id);
      return parent !== 0 && isElementId(parent) ? parent : 0;
    }
  }
};

export const documentElementOf = (document: number): number => {
  for (let child = firstChildOf(document); child !== 0; child = nextSiblingOf(child)) {
    if (isElementId(child)) {
      return child;
    }
  }
  return 0;
};

const isEqual = (a: Platform, b: Platform): boolean => {
  const aId = idOfSelf(a);
  const bId = idOfSelf(b);
  if ((aId === 0) !== (bId === 0)) {
    return false;
  }
  if (aId === 0) {
    const x = attrState(a);
    const y = attrState(b);
    return x.namespace === y.namespace && x.localName === y.localName && attrValue(a) === attrValue(b);
  }
  return isEqualId(aId, bId);
};

const isEqualId = (a: number, b: number): boolean => {
  let x = a;
  let y = b;
  for (;;) {
    if (!isEqualShallow(x, y)) {
      return false;
    }
    const xChild = firstChildOf(x);
    const yChild = firstChildOf(y);
    if ((xChild === 0) !== (yChild === 0)) {
      return false;
    }
    if (xChild !== 0) {
      x = xChild;
      y = yChild;
      continue;
    }
    for (;;) {
      if (x === a) {
        return true;
      }
      const xNext = nextSiblingOf(x);
      const yNext = nextSiblingOf(y);
      if ((xNext === 0) !== (yNext === 0)) {
        return false;
      }
      if (xNext !== 0) {
        x = xNext;
        y = yNext;
        break;
      }
      x = parentOf(x);
      y = parentOf(y);
    }
  }
};

const isEqualShallow = (a: number, b: number): boolean => {
  const kind = kindOf(a);
  if (kind !== kindOf(b)) {
    return false;
  }
  switch (kind) {
    case NodeType.DOCUMENT_TYPE: {
      const x = binding.doctype(a);
      const y = binding.doctype(b);
      if (x[0] !== y[0] || x[1] !== y[1] || x[2] !== y[2]) {
        return false;
      }
      break;
    }
    case NodeType.ELEMENT: {
      if (
        binding.namespaceUri(a) !== binding.namespaceUri(b) ||
        binding.prefix(a) !== binding.prefix(b) ||
        elementLocalName(a) !== elementLocalName(b)
      ) {
        return false;
      }
      const x = binding.attributes(a);
      const y = binding.attributes(b);
      if (x.length !== y.length) {
        return false;
      }
      for (let i = 0; i < x.length; i += 4) {
        let found = false;
        for (let j = 0; j < y.length; j += 4) {
          if (x[i] === y[j] && x[i + 2] === y[j + 2] && x[i + 3] === y[j + 3]) {
            found = true;
            break;
          }
        }
        if (!found) {
          return false;
        }
      }
      break;
    }
    case NodeType.PROCESSING_INSTRUCTION:
      if (
        binding.processingInstructionTarget(a) !== binding.processingInstructionTarget(b) ||
        binding.data(a) !== binding.data(b)
      ) {
        return false;
      }
      break;
    case NodeType.TEXT:
    case NodeType.COMMENT:
    case NodeType.CDATA_SECTION:
      if (binding.data(a) !== binding.data(b)) {
        return false;
      }
      break;
    default:
      break;
  }
  return true;
};

const DocumentPosition = {
  DISCONNECTED: 0x01,
  PRECEDING: 0x02,
  FOLLOWING: 0x04,
  CONTAINS: 0x08,
  CONTAINED_BY: 0x10,
  IMPLEMENTATION_SPECIFIC: 0x20,
} as const;

const compareDocumentPosition = (self: Platform, other: Platform): number => {
  if (self === other) {
    return 0;
  }
  let node1: Platform = other;
  let node2: Platform = self;
  let attr1: Platform | null = null;
  let attr2: Platform | null = null;
  let id1 = idOfSelf(node1);
  let id2 = idOfSelf(node2);
  if (id1 === 0) {
    attr1 = node1;
    id1 = attrState(attr1).element;
  }
  if (id2 === 0) {
    attr2 = node2;
    id2 = attrState(attr2).element;
    if (attr1 !== null && id1 !== 0 && id2 === id1) {
      const list = binding.attributes(id2);
      const s1 = attrState(attr1);
      const s2 = attrState(attr2);
      for (let i = 0; i < list.length; i += 4) {
        const namespace = list[i] === '' ? null : list[i];
        if (namespace === s1.namespace && list[i + 2] === s1.localName) {
          return DocumentPosition.IMPLEMENTATION_SPECIFIC | DocumentPosition.PRECEDING;
        }
        if (namespace === s2.namespace && list[i + 2] === s2.localName) {
          return DocumentPosition.IMPLEMENTATION_SPECIFIC | DocumentPosition.FOLLOWING;
        }
      }
    }
  }
  if (id1 === 0 || id2 === 0 || rootOf(id1) !== rootOf(id2)) {
    const ordering = id1 < id2 ? DocumentPosition.PRECEDING : DocumentPosition.FOLLOWING;
    return DocumentPosition.DISCONNECTED | DocumentPosition.IMPLEMENTATION_SPECIFIC | ordering;
  }
  if ((attr1 === null && isInclusiveAncestor(id1, id2)) || (attr2 !== null && id1 === id2)) {
    return DocumentPosition.CONTAINS | DocumentPosition.PRECEDING;
  }
  if ((attr2 === null && isInclusiveAncestor(id2, id1)) || (attr1 !== null && id1 === id2)) {
    return DocumentPosition.CONTAINED_BY | DocumentPosition.FOLLOWING;
  }
  return precedes(id1, id2) ? DocumentPosition.PRECEDING : DocumentPosition.FOLLOWING;
};

const precedes = (a: number, b: number): boolean => {
  const ancestorsA: number[] = [];
  for (let current = a; current !== 0; current = parentOf(current)) {
    ancestorsA.push(current);
  }
  const ancestorsB: number[] = [];
  for (let current = b; current !== 0; current = parentOf(current)) {
    ancestorsB.push(current);
  }
  let i = ancestorsA.length - 1;
  let j = ancestorsB.length - 1;
  while (i >= 0 && j >= 0 && ancestorsA[i] === ancestorsB[j]) {
    i--;
    j--;
  }
  if (i < 0) {
    return true;
  }
  if (j < 0) {
    return false;
  }
  for (let sibling = nextSiblingOf(ancestorsA[i]); sibling !== 0; sibling = nextSiblingOf(sibling)) {
    if (sibling === ancestorsB[j]) {
      return true;
    }
  }
  return false;
};

export const convertNodesIntoNode = (R: Realm, document: number, nodes: unknown[]): number => {
  const ids = nodes.map((node) =>
    typeof node === 'string' ? binding.createText(document, node) : nodeId(node as object),
  );
  if (ids.length === 1) {
    return ids[0];
  }
  const fragment = binding.createDocumentFragment(document);
  for (const id of ids) {
    mutations.append(R, id, fragment);
  }
  return fragment;
};

const nodeSet = (nodes: unknown[]): Set<number> => {
  const set = new Set<number>();
  for (const node of nodes) {
    if (typeof node !== 'string') {
      set.add(nodeId(node as object));
    }
  }
  return set;
};

const elementSibling = (id: number, step: (id: number) => number): object | null => {
  for (let current = step(id); current !== 0; current = step(current)) {
    if (isElementId(current)) {
      return wrap(current);
    }
  }
  return null;
};

export const ChildNode = {
  before(R: Realm, self: Platform, ...nodes: unknown[]): void {
    const id = idOfSelf(self);
    const parent = parentOf(id);
    if (parent === 0) {
      return;
    }
    const excluded = nodeSet(nodes);
    let viable = previousSiblingOf(id);
    while (viable !== 0 && excluded.has(viable)) {
      viable = previousSiblingOf(viable);
    }
    const node = convertNodesIntoNode(R, ownerDocumentOf(id), nodes);
    viable = viable === 0 ? firstChildOf(parent) : nextSiblingOf(viable);
    mutations.preInsert(R, node, parent, viable);
  },
  after(R: Realm, self: Platform, ...nodes: unknown[]): void {
    const id = idOfSelf(self);
    const parent = parentOf(id);
    if (parent === 0) {
      return;
    }
    const excluded = nodeSet(nodes);
    let viable = nextSiblingOf(id);
    while (viable !== 0 && excluded.has(viable)) {
      viable = nextSiblingOf(viable);
    }
    const node = convertNodesIntoNode(R, ownerDocumentOf(id), nodes);
    mutations.preInsert(R, node, parent, viable);
  },
  replaceWith(R: Realm, self: Platform, ...nodes: unknown[]): void {
    const id = idOfSelf(self);
    const parent = parentOf(id);
    if (parent === 0) {
      return;
    }
    const excluded = nodeSet(nodes);
    let viable = nextSiblingOf(id);
    while (viable !== 0 && excluded.has(viable)) {
      viable = nextSiblingOf(viable);
    }
    const node = convertNodesIntoNode(R, ownerDocumentOf(id), nodes);
    if (parentOf(id) === parent) {
      mutations.replace(R, id, node, parent);
    } else {
      mutations.preInsert(R, node, parent, viable);
    }
  },
  remove(R: Realm, self: Platform): void {
    const id = idOfSelf(self);
    if (parentOf(id) !== 0) {
      mutations.remove(R, id);
    }
  },
  get_previousElementSibling: (_: Realm, self: Platform) => elementSibling(idOfSelf(self), previousSiblingOf),
  get_nextElementSibling: (_: Realm, self: Platform) => elementSibling(idOfSelf(self), nextSiblingOf),
};

const firstElementChild = (id: number): number => {
  for (let child = firstChildOf(id); child !== 0; child = nextSiblingOf(child)) {
    if (isElementId(child)) {
      return child;
    }
  }
  return 0;
};

const lastElementChild = (id: number): number => {
  for (let child = lastChildOf(id); child !== 0; child = previousSiblingOf(child)) {
    if (isElementId(child)) {
      return child;
    }
  }
  return 0;
};

export const selectorError = (R: Realm, selectors: string): Error =>
  domException(R, 'SyntaxError', `'${selectors}' is not a valid selector.`);

export const ParentNode = {
  get_children(R: Realm, self: Platform): object {
    const extra = NodeImpl.extra(self as NodeImpl);
    return (extra.children ??= createCollection(R, idOfSelf(self), () => true, { childrenOnly: true }));
  },
  get_firstElementChild: (_: Realm, self: Platform) => wrap(firstElementChild(idOfSelf(self))),
  get_lastElementChild: (_: Realm, self: Platform) => wrap(lastElementChild(idOfSelf(self))),
  get_childElementCount(_: Realm, self: Platform): number {
    let count = 0;
    for (let child = firstChildOf(idOfSelf(self)); child !== 0; child = nextSiblingOf(child)) {
      if (isElementId(child)) {
        count++;
      }
    }
    return count;
  },
  prepend(R: Realm, self: Platform, ...nodes: unknown[]): void {
    const id = idOfSelf(self);
    const node = convertNodesIntoNode(R, ownerDocumentOf(id), nodes);
    mutations.preInsert(R, node, id, firstChildOf(id));
  },
  append(R: Realm, self: Platform, ...nodes: unknown[]): void {
    const id = idOfSelf(self);
    const node = convertNodesIntoNode(R, ownerDocumentOf(id), nodes);
    mutations.preInsert(R, node, id, 0);
  },
  replaceChildren(R: Realm, self: Platform, ...nodes: unknown[]): void {
    const id = idOfSelf(self);
    const node = convertNodesIntoNode(R, ownerDocumentOf(id), nodes);
    mutations.ensureReplaceAllValidity(R, node, id);
    mutations.replaceAll(R, node, id);
  },
  moveBefore(R: Realm, self: Platform, node: object, child: object | null): void {
    mutations.move(R, nodeId(node), idOfSelf(self), child === null ? 0 : nodeId(child));
  },
  querySelector(R: Realm, self: Platform, selectors: string): object | null {
    const root = idOfSelf(self);
    if (selectors.includes(':')) {
      syncStates(root);
    }
    const entry = cachedQuery(root, selectors);
    if (entry?.first !== undefined) {
      return wrap(entry.first);
    }
    const result = binding.querySelector(root, selectors);
    if (result < 0) {
      throw selectorError(R, selectors);
    }
    if (entry !== undefined) {
      entry.first = result;
    }
    return wrap(result);
  },
  querySelectorAll(R: Realm, self: Platform, selectors: string): object {
    const root = idOfSelf(self);
    if (selectors.includes(':')) {
      syncStates(root);
    }
    const entry = cachedQuery(root, selectors);
    if (entry?.all !== undefined) {
      return staticNodeList(R, entry.all);
    }
    const result = binding.querySelectorAll(root, selectors);
    if (result === null) {
      throw selectorError(R, selectors);
    }
    const ids = Array.from(result);
    if (entry !== undefined) {
      entry.all = ids;
      entry.first = ids[0] ?? 0;
    }
    return staticNodeList(R, ids);
  },
  getElementById(_: Realm, self: Platform, elementId: string): object | null {
    return wrap(binding.elementById(idOfSelf(self), elementId));
  },
};

const queries = new Map<string, CachedQuery>();
let queriesTree = -1;
let queriesAttributes = -1;
let lastQueryRoot = 0;
let lastQuerySelector = '';
let lastQueryEntry: CachedQuery | undefined;

const cachedQuery = (root: number, selectors: string): CachedQuery | undefined => {
  const tree = treeVersion();
  const attributes = nativeAttributeVersion();
  if (tree !== queriesTree || attributes !== queriesAttributes) {
    queries.clear();
    queriesTree = tree;
    queriesAttributes = attributes;
    lastQueryRoot = 0;
    lastQueryEntry = undefined;
  } else if (root === lastQueryRoot && selectors === lastQuerySelector) {
    return lastQueryEntry;
  }
  if (selectors.includes('empty')) {
    return undefined;
  }
  const key = `${root} ${selectors}`;
  const entry = queries.get(key);
  if (entry !== undefined) {
    lastQueryRoot = root;
    lastQuerySelector = selectors;
    lastQueryEntry = entry;
    return entry;
  }
  if (queries.size >= 512) {
    queries.clear();
    lastQueryRoot = 0;
    lastQueryEntry = undefined;
  }
  const created: CachedQuery = { tree, attributes };
  queries.set(key, created);
  lastQueryRoot = root;
  lastQuerySelector = selectors;
  lastQueryEntry = created;
  return created;
};

export const Node = {
  get_nodeType: (_: Realm, self: Platform) => {
    const id = idOfSelf(self);
    return id === 0 ? NodeType.ATTRIBUTE : kindOf(id);
  },
  get_nodeName: (_: Realm, self: Platform) => nodeName(self),
  get_baseURI: (_: Realm, self: Platform) => hooks.baseURL(nodeDocument(self)),
  get_isConnected: (_: Realm, self: Platform) => {
    const id = idOfSelf(self);
    return id !== 0 && (read(id, NodeField.KIND) & NodeFlag.CONNECTED) !== 0;
  },
  get_isConnected_id: (id: number) => id !== 0 && (read(id, NodeField.KIND) & NodeFlag.CONNECTED) !== 0,
  get_ownerDocument(_: Realm, self: Platform): object | null {
    const id = idOfSelf(self);
    if (id === 0) {
      return wrap(nodeDocument(self));
    }
    return kindOf(id) === NodeType.DOCUMENT ? null : wrap(ownerDocumentOf(id));
  },
  getRootNode(_: Realm, self: Platform, options: { composed?: boolean }): object {
    const id = idOfSelf(self);
    if (id === 0) {
      return self;
    }
    let root = rootOf(id);
    if (options.composed) {
      while (isShadowRootId(root)) {
        root = rootOf(hooks.shadowHost(root));
      }
    }
    return wrap(root)!;
  },
  get_parentNode: (_: Realm, self: Platform) => {
    const id = Platform.id(self);
    return id === 0 ? null : wrap(read(id, NodeField.PARENT));
  },
  get_parentNode_id: (id: number) => (id === 0 ? null : wrap(read(id, NodeField.PARENT))),
  get_parentElement: (_: Realm, self: Platform) => {
    const id = Platform.id(self);
    const parent = id === 0 ? 0 : read(id, NodeField.PARENT);
    return parent !== 0 && isElementId(parent) ? wrap(parent) : null;
  },
  get_parentElement_id: (id: number) => {
    const parent = id === 0 ? 0 : read(id, NodeField.PARENT);
    return parent !== 0 && isElementId(parent) ? wrap(parent) : null;
  },
  hasChildNodes: (_: Realm, self: Platform) => {
    const id = Platform.id(self);
    return id !== 0 && read(id, NodeField.FIRST_CHILD) !== 0;
  },
  get_childNodes(R: Realm, self: Platform): object {
    const node = self as NodeImpl;
    const cached = NodeImpl.childNodes(node);
    if (cached !== undefined) {
      return cached;
    }
    const id = Platform.id(self);
    return NodeImpl.setChildNodes(node, id === 0 ? staticNodeList(R, []) : childNodesList(R, id));
  },
  get_firstChild: (_: Realm, self: Platform) => {
    const id = Platform.id(self);
    return id === 0 ? null : wrap(read(id, NodeField.FIRST_CHILD));
  },
  get_firstChild_id: (id: number) => (id === 0 ? null : wrap(read(id, NodeField.FIRST_CHILD))),
  get_lastChild: (_: Realm, self: Platform) => {
    const id = Platform.id(self);
    return id === 0 ? null : wrap(read(id, NodeField.LAST_CHILD));
  },
  get_lastChild_id: (id: number) => (id === 0 ? null : wrap(read(id, NodeField.LAST_CHILD))),
  get_previousSibling: (_: Realm, self: Platform) => {
    const id = Platform.id(self);
    return id === 0 ? null : wrap(read(id, NodeField.PREVIOUS_SIBLING));
  },
  get_previousSibling_id: (id: number) => (id === 0 ? null : wrap(read(id, NodeField.PREVIOUS_SIBLING))),
  get_nextSibling: (_: Realm, self: Platform) => {
    const id = Platform.id(self);
    return id === 0 ? null : wrap(read(id, NodeField.NEXT_SIBLING));
  },
  get_nextSibling_id: (id: number) => (id === 0 ? null : wrap(read(id, NodeField.NEXT_SIBLING))),
  get_nodeValue(_: Realm, self: Platform): string | null {
    const id = idOfSelf(self);
    if (id === 0) {
      return attrValue(self);
    }
    return isCharacterData(kindOf(id)) ? binding.data(id) : null;
  },
  set_nodeValue(R: Realm, self: Platform, value: string | null): void {
    const id = idOfSelf(self);
    if (id === 0) {
      mutations.setAttrValue(R, self, value ?? '');
    } else if (isCharacterData(kindOf(id))) {
      mutations.replaceData(R, id, 0, binding.data(id).length, value ?? '');
    }
  },
  get_textContent: (R: Realm, self: Platform) => textContentOf(R, self),
  set_textContent: (R: Realm, self: Platform, value: string | null) => setTextContent(R, self, value),
  normalize(R: Realm, self: Platform): void {
    const id = idOfSelf(self);
    if (id === 0) {
      return;
    }
    const texts: number[] = [];
    forEachDescendant(id, (node) => {
      if (kindOf(node) === NodeType.TEXT) {
        texts.push(node);
      }
    });
    for (const node of texts) {
      if (parentOf(node) === 0 && node !== id) {
        continue;
      }
      let length = binding.data(node).length;
      if (length === 0) {
        mutations.remove(R, node);
        continue;
      }
      let data = '';
      for (let next = nextSiblingOf(node); next !== 0 && kindOf(next) === NodeType.TEXT; next = nextSiblingOf(next)) {
        data += binding.data(next);
      }
      mutations.replaceData(R, node, length, 0, data);
      let index = indexOf(node);
      for (let next = nextSiblingOf(node); next !== 0 && kindOf(next) === NodeType.TEXT; next = nextSiblingOf(next)) {
        index++;
        const parent = parentOf(next);
        for (const range of liveRanges(node)) {
          if (range.start === next) {
            range.start = node;
            range.startOffset += length;
          } else if (range.start === parent && range.startOffset === index) {
            range.start = node;
            range.startOffset = length;
          }
          if (range.end === next) {
            range.end = node;
            range.endOffset += length;
          } else if (range.end === parent && range.endOffset === index) {
            range.end = node;
            range.endOffset = length;
          }
        }
        length += binding.data(next).length;
      }
      for (let next = nextSiblingOf(node); next !== 0 && kindOf(next) === NodeType.TEXT; next = nextSiblingOf(node)) {
        mutations.remove(R, next);
      }
    }
  },
  cloneNode(R: Realm, self: Platform, deep: boolean): object {
    const id = idOfSelf(self);
    if (id === 0) {
      const state = attrState(self);
      return hooks.createAttr(R, state.document, state.namespace, state.prefix, state.localName, attrValue(self));
    }
    if (isShadowRootId(id)) {
      throw domException(R, 'NotSupportedError', 'ShadowRoot nodes are not clonable.');
    }
    return wrap(mutations.clone(R, id, deep))!;
  },
  isEqualNode(_: Realm, self: Platform, other: object | null): boolean {
    return other !== null && isEqual(self, Platform.unwrap(other)!);
  },
  isSameNode(_: Realm, self: Platform, other: object | null): boolean {
    return other !== null && Platform.unwrap(other) === self;
  },
  compareDocumentPosition(_: Realm, self: Platform, other: object): number {
    return compareDocumentPosition(self, Platform.unwrap(other)!);
  },
  contains(_: Realm, self: Platform, other: object | null): boolean {
    if (other === null) {
      return false;
    }
    const id = idOfSelf(self);
    const otherId = nodeId(other);
    if (id === 0 || otherId === 0) {
      return Platform.unwrap(other) === self;
    }
    return isInclusiveAncestor(id, otherId);
  },
  lookupPrefix(_: Realm, self: Platform, namespace: string | null): string | null {
    if (namespace === null || namespace === '') {
      return null;
    }
    const element = elementForLookup(self);
    return element === 0 ? null : lookupPrefix(element, namespace);
  },
  lookupNamespaceURI(_: Realm, self: Platform, prefix: string | null): string | null {
    const id = idOfSelf(self);
    const target = id === 0 ? attrState(self).element : id;
    return lookupNamespace(target, prefix === '' ? null : prefix);
  },
  isDefaultNamespace(_: Realm, self: Platform, namespace: string | null): boolean {
    const id = idOfSelf(self);
    const target = id === 0 ? attrState(self).element : id;
    return lookupNamespace(target, null) === (namespace === '' ? null : namespace);
  },
  insertBefore(R: Realm, self: Platform, node: object, child: object | null): object {
    mutations.preInsert(R, nodeIdOrThrow(R, node), parentIdOrThrow(R, self), child === null ? 0 : nodeId(child));
    return node;
  },
  appendChild(R: Realm, self: Platform, node: object): object {
    mutations.preInsert(R, nodeIdOrThrow(R, node), parentIdOrThrow(R, self), 0);
    return node;
  },
  replaceChild(R: Realm, self: Platform, node: object, child: object): object {
    mutations.replaceChecked(R, nodeIdOrThrow(R, node), parentIdOrThrow(R, self), nodeId(child));
    return child;
  },
  removeChild(R: Realm, self: Platform, child: object): object {
    const parent = idOfSelf(self);
    const id = nodeId(child);
    if (parent === 0 || id === 0 || parentOf(id) !== parent) {
      throw domException(R, 'NotFoundError', 'The node to be removed is not a child of this node.');
    }
    mutations.remove(R, id);
    return child;
  },
};

const nodeIdOrThrow = (R: Realm, node: object): number => {
  const id = nodeId(node);
  if (id === 0) {
    throw domException(R, 'HierarchyRequestError', 'Attr nodes cannot be inserted.');
  }
  return id;
};

const parentIdOrThrow = (R: Realm, self: Platform): number => {
  const id = idOfSelf(self);
  if (id === 0) {
    throw domException(R, 'HierarchyRequestError', 'Attr nodes cannot have children.');
  }
  return id;
};

export const nodeDocument = (self: Platform): number => {
  const id = idOfSelf(self);
  if (id !== 0) {
    return ownerDocumentOf(id);
  }
  const { element, document } = attrState(self);
  return element === 0 ? document : ownerDocumentOf(element);
};

const replaceData = (R: Realm, self: Platform, offset: number, count: number, data: string): void =>
  mutations.replaceData(R, idOfSelf(self), offset, count, data);

export const CharacterData = {
  get_data: (_: Realm, self: Platform) => binding.data(idOfSelf(self)),
  set_data: (R: Realm, self: Platform, value: string) =>
    replaceData(R, self, 0, binding.data(idOfSelf(self)).length, value),
  get_length: (_: Realm, self: Platform) => binding.data(idOfSelf(self)).length,
  substringData(R: Realm, self: Platform, offset: number, count: number): string {
    const data = binding.data(idOfSelf(self));
    if (offset > data.length) {
      throw domException(R, 'IndexSizeError', 'The offset is greater than the length of the data.');
    }
    return data.substring(offset, offset + count);
  },
  appendData(R: Realm, self: Platform, data: string): void {
    replaceData(R, self, binding.data(idOfSelf(self)).length, 0, data);
  },
  insertData: (R: Realm, self: Platform, offset: number, data: string) => replaceData(R, self, offset, 0, data),
  deleteData: (R: Realm, self: Platform, offset: number, count: number) => replaceData(R, self, offset, count, ''),
  replaceData,
  ...ChildNode,
};

const createCharacterData =
  (iface: number, factory: (document: number, data: string) => number) =>
  (R: Realm, newTarget: AnyConstructor, data: string): object => {
    const id = factory(R.document, data);
    const object = create(R, iface, NodeImpl, [id], newTarget);
    registerWrapper(id, object);
    return object;
  };

export const Text = {
  construct: createCharacterData(IFACE.Text, (document, data) => binding.createText(document, data)),
  splitText(R: Realm, self: Platform, offset: number): object {
    return wrap(mutations.splitText(R, idOfSelf(self), offset))!;
  },
  get_wholeText(_: Realm, self: Platform): string {
    let start = idOfSelf(self);
    while (previousSiblingOf(start) !== 0 && kindOf(previousSiblingOf(start)) === NodeType.TEXT) {
      start = previousSiblingOf(start);
    }
    let text = '';
    for (let node = start; node !== 0 && kindOf(node) === NodeType.TEXT; node = nextSiblingOf(node)) {
      text += binding.data(node);
    }
    return text;
  },
  get_assignedSlot: (_: Realm, self: Platform) => wrap(hooks.assignedSlot(idOfSelf(self))),
};

export const Comment = {
  construct: createCharacterData(IFACE.Comment, (document, data) => binding.createComment(document, data)),
};

const XML_NAME_START =
  ':A-Z_a-z\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u02FF\\u0370-\\u037D\\u037F-\\u1FFF\\u200C\\u200D\\u2070-\\u218F\\u2C00-\\u2FEF\\u3001-\\uD7FF\\uF900-\\uFDCF\\uFDF0-\\uFFFD\\u{10000}-\\u{EFFFF}';
const PSEUDO_REFERENCE = '&#[0-9]+;|&#x[0-9a-fA-F]+;|&(?:amp|lt|gt|quot|apos);';
const PSEUDO_ATTRIBUTE = new RegExp(
  `([${XML_NAME_START}][${XML_NAME_START}\\-.0-9\\u00B7\\u0300-\\u036F\\u203F\\u2040]*)[\\t\\n\\r ]*=[\\t\\n\\r ]*(?:"((?:[^"<&]|${PSEUDO_REFERENCE})*)"|'((?:[^'<&]|${PSEUDO_REFERENCE})*)')`,
  'uy',
);
const PSEUDO_SPACE = /[\t\n\r ]+/y;
const PREDEFINED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

const isXMLChar = (code: number): boolean =>
  code === 0x9 ||
  code === 0xa ||
  code === 0xd ||
  (code >= 0x20 && code <= 0xd7ff) ||
  (code >= 0xe000 && code <= 0xfffd) ||
  (code >= 0x10000 && code <= 0x10ffff);

const decodePseudoAttributeValue = (value: string): string | null => {
  let legal = true;
  const decoded = value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (_, reference: string) => {
    if (reference[0] !== '#') {
      return PREDEFINED_ENTITIES[reference];
    }
    const code = reference[1] === 'x' ? parseInt(reference.slice(2), 16) : parseInt(reference.slice(1), 10);
    if (!isXMLChar(code)) {
      legal = false;
      return '';
    }
    return String.fromCodePoint(code);
  });
  return legal ? decoded : null;
};

const parsePseudoAttributes = (data: string): Map<string, string> | null => {
  const result = new Map<string, string>();
  let index = 0;
  let separated = true;
  for (;;) {
    PSEUDO_SPACE.lastIndex = index;
    if (PSEUDO_SPACE.test(data)) {
      index = PSEUDO_SPACE.lastIndex;
      separated = true;
    }
    if (index === data.length) {
      return result;
    }
    PSEUDO_ATTRIBUTE.lastIndex = index;
    const match = separated ? PSEUDO_ATTRIBUTE.exec(data) : null;
    if (match === null) {
      return null;
    }
    const value = decodePseudoAttributeValue(match[2] ?? match[3]);
    if (value === null || result.has(match[1])) {
      return null;
    }
    result.set(match[1], value);
    index = PSEUDO_ATTRIBUTE.lastIndex;
    separated = false;
  }
};

const instructionAttributeMap = (id: number): Map<string, string> =>
  instructionAttributes.get(id) ?? parsePseudoAttributes(binding.data(id)) ?? new Map<string, string>();

const updateDataFromAttributes = (R: Realm, id: number, attributes: Map<string, string>): void => {
  const data = [...attributes]
    .map(
      ([name, value]) =>
        `${name}="${value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')}"`,
    )
    .join(' ');
  mutations.replaceData(R, id, 0, binding.data(id).length, data);
  instructionAttributes.set(id, attributes);
};

const validAttributeName = (R: Realm, name: string): void => {
  if (!binding.isValidAttributeLocalName(name)) {
    throw domException(R, 'InvalidCharacterError', `'${name}' is not a valid attribute name.`);
  }
};

export const ProcessingInstruction = {
  construct(R: Realm, newTarget: AnyConstructor, target: string, data: string): object {
    const id = check(R, binding.createProcessingInstruction(R.document, target, data));
    const object = create(R, IFACE.ProcessingInstruction, NodeImpl, [id], newTarget);
    registerWrapper(id, object);
    return object;
  },
  get_target: (_: Realm, self: Platform) => binding.processingInstructionTarget(idOfSelf(self)),
  hasAttributes: (_: Realm, self: Platform) => instructionAttributeMap(idOfSelf(self)).size > 0,
  getAttributeNames: (_: Realm, self: Platform) => [...instructionAttributeMap(idOfSelf(self)).keys()],
  getAttribute: (_: Realm, self: Platform, name: string) => instructionAttributeMap(idOfSelf(self)).get(name) ?? null,
  hasAttribute: (_: Realm, self: Platform, name: string) => instructionAttributeMap(idOfSelf(self)).has(name),
  setAttribute(R: Realm, self: Platform, name: string, value: string): void {
    validAttributeName(R, name);
    const id = idOfSelf(self);
    updateDataFromAttributes(R, id, new Map(instructionAttributeMap(id)).set(name, value));
  },
  removeAttribute(R: Realm, self: Platform, name: string): void {
    const id = idOfSelf(self);
    const attributes = new Map(instructionAttributeMap(id));
    attributes.delete(name);
    updateDataFromAttributes(R, id, attributes);
  },
  toggleAttribute(R: Realm, self: Platform, name: string, force?: boolean): boolean {
    validAttributeName(R, name);
    const id = idOfSelf(self);
    const attributes = new Map(instructionAttributeMap(id));
    if (!attributes.has(name)) {
      if (force === false) {
        return false;
      }
      updateDataFromAttributes(R, id, attributes.set(name, ''));
      return true;
    }
    if (force !== true) {
      attributes.delete(name);
      updateDataFromAttributes(R, id, attributes);
      return false;
    }
    return true;
  },
};

export const CDATASection = {};

export const DocumentType = {
  get_name: (_: Realm, self: Platform) => binding.doctype(idOfSelf(self))[0],
  get_publicId: (_: Realm, self: Platform) => binding.doctype(idOfSelf(self))[1],
  get_systemId: (_: Realm, self: Platform) => binding.doctype(idOfSelf(self))[2],
  ...ChildNode,
};

export const DocumentFragment = {
  construct(R: Realm, newTarget: AnyConstructor): object {
    const id = binding.createDocumentFragment(R.document);
    const object = create(R, IFACE.DocumentFragment, NodeImpl, [id], newTarget);
    registerWrapper(id, object);
    return object;
  },
  ...ParentNode,
};
