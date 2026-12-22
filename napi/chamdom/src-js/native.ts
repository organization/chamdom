import { types } from 'node:util';

import { loadBinding } from './load-binding';
import { applyCallable, isCallable } from './schemas';
import type { NativeBinding } from './types/common';

const { binding: loaded, target } = loadBinding();

const wellFormed = (value: unknown): unknown => {
  if (typeof value === 'string') {
    return value.toWellFormed();
  }
  if (Array.isArray(value)) {
    return value.map(wellFormed);
  }
  if (typeof value === 'object' && value !== null && !ArrayBuffer.isView(value) && !types.isAnyArrayBuffer(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, wellFormed(item)]));
  }
  return value;
};

// HACK: emnapi's napi_get_value_string_utf8 joins a lone surrogate with the next code unit; V8 gives U+FFFD.
export const binding: NativeBinding =
  target === 'native'
    ? loaded
    : (Object.fromEntries(
        Object.entries(loaded).map(([name, value]) => [
          name,
          isCallable(value)
            ? (...args: unknown[]): unknown => applyCallable(value, undefined, args.map(wellFormed))
            : value,
        ]),
      ) as NativeBinding);

export const NodeField = {
  PARENT: 0,
  FIRST_CHILD: 1,
  LAST_CHILD: 2,
  PREVIOUS_SIBLING: 3,
  NEXT_SIBLING: 4,
  KIND: 5,
  NAME: 6,
  OWNER_DOCUMENT: 8,
  CHILD_VERSION: 9,
  COUNT: 10,
} as const;

export const NodeFlag = {
  TYPE_MASK: 0xf,
  NAMESPACE_SHIFT: 4,
  NAMESPACE_MASK: 0b11 << 4,
  CONNECTED: 1 << 6,
  SHADOW_ROOT: 1 << 7,
  WRAPPED: 1 << 8,
  PREFIXED: 1 << 9,
  XML_DOCUMENT: 1 << 10,
  NOT_DEFINED: 1 << 11,
  SCRIPT_STARTED: 1 << 12,
  GROUP_ROOT: 1 << 13,
  NULL_REGISTRY: 1 << 14,
  INHERIT_REGISTRY: 1 << 15,
  WATCHED_OPEN: 1 << 16,
  CONNECT_HOOK: 1 << 17,
  HAS_LISTENERS: 1 << 18,
  HAS_CAPTURE: 1 << 19,
} as const;

export const NamespaceCode = {
  HTML: 1,
  SVG: 2,
  MATHML: 3,
} as const;

export const NodeType = {
  ELEMENT: 1,
  ATTRIBUTE: 2,
  TEXT: 3,
  CDATA_SECTION: 4,
  PROCESSING_INSTRUCTION: 7,
  COMMENT: 8,
  DOCUMENT: 9,
  DOCUMENT_TYPE: 10,
  DOCUMENT_FRAGMENT: 11,
} as const;

export const Namespace = {
  HTML: 'http://www.w3.org/1999/xhtml',
  XMLNS: 'http://www.w3.org/2000/xmlns/',
  SVG: 'http://www.w3.org/2000/svg',
  MATHML: 'http://www.w3.org/1998/Math/MathML',
  XLINK: 'http://www.w3.org/1999/xlink',
  PARSER_ERROR: 'http://www.mozilla.org/newlayout/xml/parsererror.xml',
} as const;

const HeaderField = {
  PAGE_COUNT: 0,
  TREE_VERSION: 1,
  FRAMES_VERSION: 2,
  ADOPTED_COUNT: 3,
  ATTRIBUTE_VERSION: 4,
  RESOURCE_COUNT: 5,
  BASE_VERSION: 6,
  MUTATION_LOG_LEN: 7,
  DATA_VERSION: 8,
  SHADOW_ROOT_COUNT: 9,
  MEMORY_KIB: 10,
} as const;

const view = (buffer: ArrayBuffer | Uint32Array): Uint32Array =>
  buffer instanceof Uint32Array ? buffer : new Uint32Array(buffer);

const header = view(binding.header());
const pages: Uint32Array[] = [];
let page0: Uint32Array | undefined;
const PAGE_BASE = new Int32Array(32);
for (let page = 0; page < 32; page++) {
  PAGE_BASE[page] = ((1 << page) - 1) << 8;
}

const loadPage = (index: number): Uint32Array => {
  while (pages.length <= index && pages.length < header[HeaderField.PAGE_COUNT]) {
    const loaded = view(binding.page(pages.length));
    if (pages.length === 0) {
      page0 = loaded;
    }
    pages.push(loaded);
  }
  return pages[index];
};

export const read = (id: number, field: number): number => {
  if (id < 256) {
    return (page0 ?? loadPage(0))[id * NodeField.COUNT + field];
  }
  const page = 31 - Math.clz32((id >>> 8) + 1);
  return (pages[page] ?? loadPage(page))[(id - PAGE_BASE[page]) * NodeField.COUNT + field];
};

export const write = (id: number, field: number, value: number): void => {
  if (id < 256) {
    (page0 ?? loadPage(0))[id * NodeField.COUNT + field] = value;
    return;
  }
  const page = 31 - Math.clz32((id >>> 8) + 1);
  (pages[page] ?? loadPage(page))[(id - PAGE_BASE[page]) * NodeField.COUNT + field] = value;
};

export const treeVersion = (): number => header[HeaderField.TREE_VERSION];

export const framesVersion = (): number => header[HeaderField.FRAMES_VERSION];

export const adoptedCount = (): number => header[HeaderField.ADOPTED_COUNT];

export const attributeVersion = (): number => header[HeaderField.ATTRIBUTE_VERSION];

export const touchAttributes = (): void => {
  header[HeaderField.ATTRIBUTE_VERSION]++;
};

export const resourceCount = (): number => header[HeaderField.RESOURCE_COUNT];

export const baseVersion = (): number => header[HeaderField.BASE_VERSION];

export const mutationLogLength = (): number => header[HeaderField.MUTATION_LOG_LEN];

export const dataVersion = (): number => header[HeaderField.DATA_VERSION];

export const shadowRootCount = (): number => header[HeaderField.SHADOW_ROOT_COUNT];

export const nativeMemoryKib = (): number => header[HeaderField.MEMORY_KIB];

const INLINE_LOG_OFFSET = 11;
export const INLINE_LOG_CAP = 64;

export const drainInlineMutationLog = (target: Uint32Array): number => {
  const len = header[HeaderField.MUTATION_LOG_LEN];
  if (len === 0 || len > INLINE_LOG_CAP) {
    return len;
  }
  for (let i = 0; i < len; i++) {
    target[i] = header[INLINE_LOG_OFFSET + i];
  }
  header[HeaderField.MUTATION_LOG_LEN] = 0;
  return len;
};

export const nodeType = (id: number): number => read(id, NodeField.KIND) & NodeFlag.TYPE_MASK;

export const namespaceOf = (id: number): number =>
  (read(id, NodeField.KIND) & NodeFlag.NAMESPACE_MASK) >>> NodeFlag.NAMESPACE_SHIFT;

export const isConnected = (id: number): boolean => (read(id, NodeField.KIND) & NodeFlag.CONNECTED) !== 0;

const localNames: string[] = [];

export const localNameOf = (nameId: number): string => (localNames[nameId] ??= binding.localName(nameId));

export const elementLocalName = (id: number): string => localNameOf(read(id, NodeField.NAME));

export const isHTMLElement = (id: number): boolean => {
  const kind = read(id, NodeField.KIND);
  return (
    (kind & NodeFlag.TYPE_MASK) === NodeType.ELEMENT &&
    (kind & NodeFlag.NAMESPACE_MASK) >>> NodeFlag.NAMESPACE_SHIFT === NamespaceCode.HTML
  );
};

export const isXMLDocument = (document: number): boolean =>
  (read(document, NodeField.KIND) & NodeFlag.XML_DOCUMENT) !== 0;

export const ERROR_NAMES = [
  'HierarchyRequestError',
  'NotFoundError',
  'InvalidCharacterError',
  'NamespaceError',
  'SyntaxError',
  'InUseAttributeError',
  'NotSupportedError',
  'InvalidStateError',
  'IndexSizeError',
] as const;
