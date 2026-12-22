import { CSS_PROPERTIES } from '../generated/css';
import { ATTRIBUTES, END, IFACE } from '../generated/ids';
import { domException } from '../errors';
import { NodeField, NodeFlag, attributeVersion, binding, elementLocalName, read, treeVersion } from '../native';
import { NodeImpl, StateImpl } from '../objects';
import { Platform, create, createProxied1 } from '../platform';
import { resourceBody, resourceHeader } from '../redirects';
import { documentRealm, nodeId, ownerDocumentOf, tie } from '../wrap';
import { hooks } from './hooks';
import {
  commitStyleAttribute,
  currentStyleAttrVersion,
  getAttributeValue,
  notifyAttributeChanged,
  setAttributeValue,
  setLocalAttributeCache,
  wantsOldValue,
} from './element';
import { cePop, cePush, hasCustomElements } from './custom-elements';
import { hasObservers } from './observers';
import { asciiLowercase, idOfSelf } from './node';
import { isSyncCurrent, syncStates } from './states';
import { inTopLayer } from './top-layer';
import { baseURL, documentState, originOf, parseURL } from './document';
import { scheduleFontSync } from './fonts';
import { onDocumentsReleased } from './release';
import { highlightRegistry, metrics } from './geometry';
import { rendersAsDropDown } from './select';
import { selectPickerOf } from './picker';
import type { StyleState } from '../types/css';
import type { FetchedResource } from '../types/network';
import type { Realm } from '../types/realm';

class CSSStyleDeclarationImpl extends StateImpl<StyleState> {}

const byName = new Map<string, (typeof CSS_PROPERTIES)[number]>();
for (const property of CSS_PROPERTIES) {
  byName.set(property[0], property);
}

const canonical = (name: string): string => {
  if (name.startsWith('--')) {
    return name;
  }
  const lowered = asciiLowercase(name);
  const property = byName.get(lowered);
  return property !== undefined && property[5] !== '' ? property[5] : lowered;
};

const propertyName = (name: string): string => (name.startsWith('--') ? name : asciiLowercase(name));

const fontFace = (state: StyleState): { sheet: number; key: number } | null =>
  state.rule?.fontFace === true ? state.rule : null;

const inlineOf = (state: StyleState): number => (state.rule === null ? state.element : 0);

const sourceOf = (state: StyleState): string => {
  if (state.rule?.fontFace === true) {
    return binding.fontFaceText(state.rule.sheet, state.rule.key);
  }
  if (state.rule !== null) {
    return binding.ruleDeclarations(state.rule.sheet, state.rule.key) ?? '';
  }
  return state.element === 0 ? state.text : (getAttributeValue(state.element, 'style') ?? '');
};

const namesOf = (state: StyleState): string[] => {
  const rule = fontFace(state);
  if (rule !== null) {
    return binding.fontFaceNames(rule.sheet, rule.key);
  }
  const source = sourceOf(state);
  if (state.names?.source !== source) {
    const list =
      state.rule === null
        ? binding.styleNames(state.context, source)
        : binding.ruleStyleNames(state.rule.sheet, state.rule.key);
    state.names = { source, list };
  }
  return state.names.list;
};

const makeStyleState = (
  element: number,
  readonly: boolean,
  computed: ComputedValues | null,
  computedId: number | undefined,
  context: number,
  rule: { sheet: number; key: number; fontFace?: true } | null,
): StyleState => ({
  element,
  readonly,
  text: '',
  names: null,
  serializedSource: null,
  serializedText: '',
  inlineVersion: -1,
  lastProp: '',
  lastValue: '',
  lastPriority: '',
  computed,
  computedId,
  context,
  rule,
});

const commit = (R: Realm, state: StyleState, text: string): void => {
  state.inlineVersion = -1;
  if (state.rule?.fontFace === true) {
    binding.setFontFaceText(state.rule.sheet, state.rule.key, text);
  } else if (state.rule !== null) {
    binding.setRuleDeclarations(state.rule.sheet, state.rule.key, text);
  } else if (state.element === 0) {
    state.text = text;
  } else {
    state.serializedSource = text;
    state.serializedText = text;
    setAttributeValue(R, state.element, 'style', text);
  }
};

const ensureComputed = (state: StyleState): ComputedValues | null =>
  (state.computed ??= state.computedId === undefined ? null : new ComputedValues(state.computedId, undefined));

const getValue = (state: StyleState, property: string): string => {
  const computed = ensureComputed(state);
  if (computed !== null) {
    return computed.get(canonical(property)) ?? '';
  }
  const rule = fontFace(state);
  if (rule !== null) {
    return binding.fontFaceDescriptor(rule.sheet, rule.key, asciiLowercase(property));
  }
  if (state.rule !== null) {
    return binding.ruleStyleValue(state.rule.sheet, state.rule.key, propertyName(property));
  }
  return binding.styleValue(state.context, sourceOf(state), propertyName(property));
};

const checkWritable = (R: Realm, state: StyleState): void => {
  if (state.readonly) {
    throw domException(R, 'NoModificationAllowedError', 'The declaration block is read-only.');
  }
};

const setValue = (R: Realm, state: StyleState, property: string, value: string, priority: string): void => {
  checkWritable(R, state);
  if (value === '') {
    removeValue(R, state, property);
    return;
  }
  if (priority !== '' && asciiLowercase(priority) !== 'important') {
    return;
  }
  const rule = fontFace(state);
  if (rule !== null) {
    binding.setFontFaceDescriptor(rule.sheet, rule.key, asciiLowercase(property), value);
    return;
  }
  if (state.rule !== null) {
    binding.setRuleProperty(state.rule.sheet, state.rule.key, propertyName(property), value, priority !== '');
    return;
  }
  if (state.element !== 0 && !wantsOldValue(state.element, 'style')) {
    const prop = propertyName(property);
    const canCache = !value.includes('(');
    if (
      canCache &&
      state.inlineVersion === currentStyleAttrVersion() &&
      state.lastProp === prop &&
      state.lastValue === value &&
      state.lastPriority === priority
    ) {
      return;
    }
    const next = binding.setInlineStyle(state.element, prop, value, priority !== '');
    if (next !== null) {
      state.serializedSource = next;
      state.serializedText = next;
      setLocalAttributeCache(state.element, 'style', next);
      notifyAttributeChanged(R, state.element, 'style', null, null, next);
      if (canCache) {
        state.inlineVersion = currentStyleAttrVersion();
        state.lastProp = prop;
        state.lastValue = value;
        state.lastPriority = priority;
      }
    }
    return;
  }
  const next = binding.styleSet(
    state.context,
    inlineOf(state),
    sourceOf(state),
    propertyName(property),
    value,
    priority !== '',
  );
  if (next !== null) {
    commit(R, state, next);
  }
};

const removeValue = (R: Realm, state: StyleState, property: string): string => {
  checkWritable(R, state);
  state.inlineVersion = -1;
  const rule = fontFace(state);
  if (rule !== null) {
    return binding.removeFontFaceDescriptor(rule.sheet, rule.key, asciiLowercase(property));
  }
  const result = binding.styleRemove(state.context, inlineOf(state), sourceOf(state), propertyName(property));
  if (result === null) {
    return '';
  }
  commit(R, state, result[0]);
  return result[1];
};

const styleState = (self: Platform): StyleState => StateImpl.state(self as CSSStyleDeclarationImpl);

export const CSSStyleDeclaration = {
  get_cssText(_: Realm, self: Platform): string {
    const state = styleState(self);
    if (state.computedId !== undefined || state.computed !== null) {
      return '';
    }
    const source = sourceOf(state);
    if (state.rule !== null) {
      return source;
    }
    if (state.serializedSource !== source) {
      state.serializedSource = source;
      state.serializedText = binding.styleText(state.context, 0, source);
    }
    return state.serializedText;
  },
  set_cssText(R: Realm, self: Platform, value: string): void {
    const state = styleState(self);
    checkWritable(R, state);
    if (state.rule === null && state.element !== 0) {
      state.inlineVersion = -1;
      const text = commitStyleAttribute(R, state.element, state.context, value);
      state.serializedSource = text;
      state.serializedText = text;
      return;
    }
    commit(R, state, state.rule !== null ? value : binding.styleText(state.context, inlineOf(state), value));
  },
  get_length(_: Realm, self: Platform): number {
    const state = styleState(self);
    const computed = ensureComputed(state);
    return computed !== null ? computed.size : namesOf(state).length;
  },
  item(_: Realm, self: Platform, index: number): string {
    const state = styleState(self);
    const computed = ensureComputed(state);
    return (computed !== null ? computed.keys() : namesOf(state))[index] ?? '';
  },
  indexedGetter(R: Realm, self: Platform, index: number): string {
    return CSSStyleDeclaration.item(R, self, index);
  },
  fastGet(R: Realm, self: Platform, key: string, miss: symbol): unknown {
    const state = styleState(self);
    if (state.computedId !== undefined) {
      const canon = simpleCssMap.get(key);
      if (canon !== undefined) {
        return getSimpleComputed(state.computedId, canon);
      }
    } else if (state.computed === null && state.rule === null) {
      const prop = allCssMap.get(key);
      if (prop !== undefined) {
        return binding.styleValue(state.context, sourceOf(state), prop);
      }
    }
    if (key === 'cssText') {
      return CSSStyleDeclaration.get_cssText(R, self);
    }
    return miss;
  },
  fastSet(R: Realm, self: Platform, key: string, value: unknown): boolean {
    const prop = allCssMap.get(key);
    if (prop === undefined) {
      if (key !== 'cssText') {
        return false;
      }
      let text: string;
      if (typeof value === 'string') {
        text = value;
      } else {
        try {
          text = value === null ? '' : `${value as string}`;
        } catch (error) {
          throw error instanceof TypeError ? new R.intrinsics.TypeError(error.message) : error;
        }
      }
      if (hasCustomElements()) {
        cePush();
        try {
          CSSStyleDeclaration.set_cssText(R, self, text);
        } finally {
          cePop();
        }
      } else {
        CSSStyleDeclaration.set_cssText(R, self, text);
      }
      return true;
    }
    const state = styleState(self);
    if (
      typeof value === 'string' &&
      state.element !== 0 &&
      state.rule === null &&
      !state.readonly &&
      value !== '' &&
      !hasObservers() &&
      !hasCustomElements() &&
      state.inlineVersion === currentStyleAttrVersion() &&
      state.lastProp === prop &&
      state.lastValue === value &&
      state.lastPriority === '' &&
      !value.includes('(')
    ) {
      return true;
    }
    let text: string;
    if (typeof value === 'string') {
      text = value;
    } else {
      try {
        text = value === null ? '' : `${value as string}`;
      } catch (error) {
        throw error instanceof TypeError ? new R.intrinsics.TypeError(error.message) : error;
      }
    }
    if (hasCustomElements()) {
      cePush();
      try {
        setValue(R, state, prop, text, '');
      } finally {
        cePop();
      }
    } else {
      setValue(R, state, prop, text, '');
    }
    return true;
  },
  getPropertyValue: (_: Realm, self: Platform, property: string) => getValue(styleState(self), property),
  getPropertyPriority(_: Realm, self: Platform, property: string): string {
    const state = styleState(self);
    if (state.computedId !== undefined || state.computed !== null || fontFace(state) !== null) {
      return '';
    }
    return (
      state.rule === null
        ? binding.styleImportant(state.context, sourceOf(state), propertyName(property))
        : binding.ruleStyleImportant(state.rule.sheet, state.rule.key, propertyName(property))
    )
      ? 'important'
      : '';
  },
  setProperty: (R: Realm, self: Platform, property: string, value: string, priority: string) =>
    setValue(R, styleState(self), property, value, priority),
  removeProperty: (R: Realm, self: Platform, property: string) => removeValue(R, styleState(self), property),
  get_parentRule: () => null,
};

export const CSSStyleProperties = {
  get_cssFloat: (_: Realm, self: Platform) => getValue(styleState(self), 'float'),
  set_cssFloat: (R: Realm, self: Platform, value: string) => setValue(R, styleState(self), 'float', value, ''),
};

export const inlineStyle = (R: Realm, self: Platform): object => {
  const extra = NodeImpl.extra(self as NodeImpl);
  const id = idOfSelf(self);
  return (extra.style ??= tie(createStyle(R, makeStyleState(id, false, null, undefined, id, null)), self));
};

export const fontFaceStyle = (R: Realm, sheet: number, key: number, owner: object): object =>
  tie(
    create(R, IFACE.CSSFontFaceDescriptors, CSSStyleDeclarationImpl, [
      makeStyleState(0, false, null, undefined, 0, { sheet, key, fontFace: true }),
    ]),
    owner,
  );

const descriptorName = (attribute: string): string =>
  attribute.includes('-') ? attribute : attribute.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

const descriptors = (attributes: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(
    attributes.flatMap((attribute) => [
      [`get_${attribute}`, (_: Realm, self: Platform) => getValue(styleState(self), descriptorName(attribute))],
      [
        `set_${attribute}`,
        (R: Realm, self: Platform, value: string) =>
          setValue(R, styleState(self), descriptorName(attribute), value, ''),
      ],
    ]),
  );

export const CSSFontFaceDescriptors = descriptors(ATTRIBUTES.CSSFontFaceDescriptors);

export const CSSPositionTryDescriptors = descriptors(ATTRIBUTES.CSSPositionTryDescriptors);

export const CSSPageDescriptors = descriptors(ATTRIBUTES.CSSPageDescriptors);

export const ruleStyle = (R: Realm, sheet: number, key: number, context: number, owner: object): object =>
  tie(createStyle(R, makeStyleState(0, false, null, undefined, context, { sheet, key })), owner);

export const descriptorStyle = (
  R: Realm,
  iface: number,
  sheet: number,
  key: number,
  context: number,
  owner: object,
): object =>
  tie(
    create(R, iface, CSSStyleDeclarationImpl, [makeStyleState(0, false, null, undefined, context, { sheet, key })]),
    owner,
  );

let supported: Set<string> | undefined;

export const supportedProperties = (): Set<string> =>
  (supported ??= new Set([...binding.cssPropertyNames(), 'overlay']));

const idlAttribute = (name: string, lowercaseFirst: boolean): string => {
  let output = '';
  let upper = false;
  for (const character of lowercaseFirst ? name.slice(1) : name) {
    if (character === '-') {
      upper = true;
      continue;
    }
    output += upper ? character.toUpperCase() : character;
    upper = false;
  }
  return output;
};

const attributesOf = (name: string): string[] => {
  const attributes = [idlAttribute(name, false)];
  if (name.startsWith('-webkit-')) {
    attributes.push(idlAttribute(name, true));
  }
  if (name.includes('-')) {
    attributes.push(name);
  }
  return attributes;
};

let accessorList: [attribute: string, name: string, canonical: string, simple: boolean][] | undefined;
const simpleCssMap = new Map<string, string>();
const allCssMap = new Map<string, string>();

const accessors = (): [string, string, string, boolean][] => {
  if (accessorList === undefined) {
    accessorList = [...supportedProperties()].flatMap((name) => {
      const canon = canonical(name);
      const simple =
        !NON_SIMPLE_COMPUTED.has(canon) && !MAPPED.test(canon) && !USED_SIZES.has(canon) && !LAYOUT_RESOLVED.has(canon);
      return attributesOf(name).map((attribute): [string, string, string, boolean] => [attribute, name, canon, simple]);
    });
    for (const [attribute, name, canon, simple] of accessorList) {
      if (!allCssMap.has(attribute)) {
        allCssMap.set(attribute, name);
      }
      if (simple && !simpleCssMap.has(attribute)) {
        simpleCssMap.set(attribute, canon);
      }
    }
  }
  return accessorList;
};

const dictionaryKey = Symbol('dictionary');

const createStyle = (R: Realm, state: StyleState): object => {
  if (R.styleAccessorsInstalled !== true) {
    R.styleAccessorsInstalled = true;
    installPropertyAccessors(R);
  }
  return createProxied1(R, IFACE.CSSStyleProperties, CSSStyleDeclarationImpl, state);
};

const installPropertyAccessors = (R: Realm): void => {
  const prototype = (R.classes[IFACE.CSSStyleProperties] ?? R.ensureClass(IFACE.CSSStyleProperties))?.prototype as
    | Record<PropertyKey, unknown>
    | undefined;
  if (prototype === undefined) {
    return;
  }
  const list = accessors();
  prototype[dictionaryKey] = 0;
  delete prototype[dictionaryKey];
  for (const [attribute, name, canon, simple] of list) {
    if (!Object.hasOwn(prototype, attribute)) {
      Object.defineProperty(prototype, attribute, {
        get: simple
          ? function (this: object) {
              const target = Platform.target(this, IFACE.CSSStyleDeclaration, END[IFACE.CSSStyleDeclaration]);
              if (target === null) {
                throw new R.intrinsics.TypeError('Illegal invocation');
              }
              const state = styleState(target);
              if (state.computedId !== undefined) {
                return getSimpleComputed(state.computedId, canon);
              }
              return state.computed !== null && state.computed.isSimple()
                ? getSimpleComputed(state.computed.id(), canon)
                : getValue(state, name);
            }
          : function (this: object) {
              const target = Platform.target(this, IFACE.CSSStyleDeclaration, END[IFACE.CSSStyleDeclaration]);
              if (target === null) {
                throw new R.intrinsics.TypeError('Illegal invocation');
              }
              return getValue(styleState(target), name);
            },
        set(this: object, value: unknown) {
          const target = Platform.target(this, IFACE.CSSStyleDeclaration, END[IFACE.CSSStyleDeclaration]);
          if (target === null) {
            throw new R.intrinsics.TypeError('Illegal invocation');
          }
          let text: string;
          try {
            text = value === null ? '' : `${value as string}`;
          } catch (error) {
            throw error instanceof TypeError ? new R.intrinsics.TypeError(error.message) : error;
          }
          if (hasCustomElements()) {
            cePush();
            try {
              setValue(R, styleState(target), name, text, '');
            } finally {
              cePop();
            }
          } else {
            setValue(R, styleState(target), name, text, '');
          }
        },
        enumerable: true,
        configurable: true,
      });
    }
  }
};

let longhandList: string[] | undefined;

const longhands = (): string[] =>
  (longhandList ??= CSS_PROPERTIES.filter(
    (property) =>
      property[3].length === 0 &&
      property[5] === '' &&
      property[0] !== 'all' &&
      !property[0].startsWith('-') &&
      supportedProperties().has(property[0]),
  ).map((property) => property[0]));

const pseudoElement = (value: string | null | undefined): string | null | undefined => {
  if (value === undefined || value === null || !value.startsWith(':')) {
    return undefined;
  }
  return binding.pseudoElementName(value);
};

const importURLs = new Map<number, string>();
const importParents = new Map<number, number>();
const importURLsByDocument = new Map<number, number[]>();
let importsTree = -1;
let importsAttributes = -1;
const importLoads = new Map<number, { count: number; waiters: (() => void)[] }>();

onDocumentsReleased((documents) => {
  for (const document of documents) {
    const ids = importURLsByDocument.get(document);
    if (ids !== undefined) {
      for (const id of ids) {
        importURLs.delete(id);
        importParents.delete(id);
      }
      importURLsByDocument.delete(document);
    }
    importLoads.delete(document);
  }
});

const importURL = (document: number, item: { id: number; url: string; sheet: number; parent: number }): URL | null => {
  let url: URL | null = null;
  try {
    url = new URL(item.url, importBase(document, item.sheet, item.parent));
  } catch {}
  if (url !== null) {
    const target = url.href.split('#')[0];
    const ancestors = [importBase(document, item.sheet, 0)];
    for (let ancestor = item.parent; ancestor !== 0; ancestor = importParents.get(ancestor) ?? 0) {
      ancestors.push(importURLs.get(ancestor));
    }
    if (ancestors.some((href) => href?.split('#')[0] === target)) {
      return null;
    }
    importURLs.set(item.id, url.href);
    importParents.set(item.id, item.parent);
    let list = importURLsByDocument.get(document);
    if (list === undefined) {
      list = [];
      importURLsByDocument.set(document, list);
    }
    list.push(item.id);
  }
  return url;
};

const fetchImports = (R: Realm, document: number): void => {
  for (const item of binding.takeImports(document)) {
    const url = importURL(document, item);
    const loads = importLoads.get(document) ?? { count: 0, waiters: [] };
    importLoads.set(document, loads);
    loads.count++;
    const signal = R.requests.signal;
    const fetched =
      url === null
        ? Promise.resolve(null)
        : R.fetchResource!(url.href, null, signal).then(
            (result) => styleSheetText(document, url.href, result),
            () => null,
          );
    fetched.then((text) => {
      if (!signal.aborted) {
        reportSyntaxErrors(R, text ?? '', binding.resolveImport(item.id, text ?? undefined));
        fetchImports(R, document);
      }
      loads.count--;
      if (loads.count === 0) {
        importLoads.delete(document);
        loads.waiters.forEach((callback) => callback());
      }
    });
  }
};

const MIME_ESSENCE = /^[!#$%&'*+.^_`|~0-9a-z-]+\/[!#$%&'*+.^_`|~0-9a-z-]+$/;

export const styleSheetText = (
  document: number,
  url: string,
  result: Uint8Array | FetchedResource | null,
): string | null => {
  const body = resourceBody(result);
  if (body === null) {
    return null;
  }
  if (!(result instanceof Uint8Array) && result !== null) {
    const essence = result.contentType?.split(';')[0].trim().toLowerCase();
    const valid = essence !== undefined && MIME_ESSENCE.test(essence);
    const nosniff = asciiLowercase(resourceHeader(result, 'x-content-type-options') ?? '')
      .split(',')[0]
      .trim();
    if (nosniff === 'nosniff' && essence !== 'text/css') {
      return null;
    }
    const origin = new URL(originOf(document)).origin;
    const sameOrigin =
      origin !== 'null' && result.tainting !== 'opaque' && new URL((result.urls ?? [url]).at(-1)!).origin === origin;
    if (valid && essence !== 'text/css' && !(sameOrigin && binding.quirksMode(document) === 2)) {
      return null;
    }
  }
  return new TextDecoder().decode(body);
};

export const whenImportsLoaded = (document: number, callback: () => void): void => {
  const loads = importLoads.get(document);
  if (loads === undefined) {
    callback();
  } else {
    loads.waiters.push(callback);
  }
};

const ownerBase = (document: number, owner: number): string => {
  const href = owner !== 0 && elementLocalName(owner) === 'link' ? getAttributeValue(owner, 'href') : null;
  return (href === null ? null : parseURL(document, href))?.href ?? baseURL(document);
};

const importBase = (document: number, sheet: number, parent: number): string | undefined => {
  if (parent !== 0) {
    return importURLs.get(parent);
  }
  return ownerBase(document, binding.sheetOwner(sheet) ?? 0);
};

const reportSyntaxErrors = (R: Realm | undefined, sheetText: string, errors: string[]): void => {
  for (const message of errors) {
    R?.onCSSError?.({ sheetText, cause: new SyntaxError(message) });
  }
};

export const updateStyleBlock = (id: number): void => {
  const document = ownerDocumentOf(id);
  scheduleFontSync(document);
  const R = documentRealm(document);
  if (R?.onCSSError === undefined) {
    return;
  }
  const { source, errors, imports } = binding.updateStyleBlock(id);
  reportSyntaxErrors(R, source, errors);
  const base = ownerBase(document, id);
  for (const url of imports) {
    try {
      new URL(url, base);
    } catch (cause) {
      R.onCSSError?.({ url, base, cause: cause as TypeError });
    }
  }
};

const importFailed = (root: number): boolean => {
  const seen = new Set([root]);
  const pending = [root];
  for (let sheet = pending.pop(); sheet !== undefined; sheet = pending.pop()) {
    const rules = binding.sheetRules(sheet, 0);
    for (let index = 0; index < rules.length; index += 2) {
      if (rules[index + 1] === 3) {
        const info = binding.importInfo(sheet, rules[index]);
        const imported = info?.sheet ?? 0;
        if (imported === 0 || info!.failed) {
          return true;
        }
        if (!seen.has(imported)) {
          seen.add(imported);
          pending.push(imported);
        }
      }
    }
  }
  return false;
};

export const styleBlockFailed = (id: number): boolean => {
  loadImports(id);
  const sheet = binding.sheetForOwner(id);
  return sheet !== 0 && importFailed(sheet);
};

export const loadImports = (context: number): void => {
  if (importsTree === treeVersion() && importsAttributes === attributeVersion()) {
    return;
  }
  const document = ownerDocumentOf(context);
  const R = documentRealm(document);
  if (R?.fetchResource !== undefined) {
    fetchImports(R, document);
  } else {
    for (let pending = binding.takeImports(document); pending.length > 0; pending = binding.takeImports(document)) {
      for (const item of pending) {
        const url = importURL(document, item);
        const text = url === null || R?.loadResource === undefined ? null : R.loadResource(url.href);
        reportSyntaxErrors(R, text ?? '', binding.resolveImport(item.id, text ?? undefined));
      }
    }
  }
  importsTree = treeVersion();
  importsAttributes = attributeVersion();
};

const LAYOUT_RESOLVED = new Set([
  'top',
  'right',
  'bottom',
  'left',
  'grid-template-columns',
  'grid-template-rows',
  'transform',
  'transform-origin',
  'perspective-origin',
]);
const SIDES = ['top', 'right', 'bottom', 'left'];
const USED_SIZES = new Set([
  'width',
  'height',
  ...SIDES.map((side) => `padding-${side}`),
  ...SIDES.map((side) => `margin-${side}`),
]);

const MAPPED = /^-|(^|-)(block|inline)-/;

const sides = ([top, right, bottom, left]: string[]): string => {
  if (left !== right) {
    return `${top} ${right} ${bottom} ${left}`;
  }
  if (bottom !== top) {
    return `${top} ${right} ${bottom}`;
  }
  return right === top ? top : `${top} ${right}`;
};

const NON_SIMPLE_COMPUTED = new Set(['overlay', 'padding', 'margin', 'min-width', 'min-height']);

const hasStyle = (id: number): boolean => {
  const document = ownerDocumentOf(id);
  const frame = documentRealm(document)?.frame;
  return (
    (hooks.anyShadowRoots() ? binding.inFlatTree(id) : (read(id, NodeField.KIND) & NodeFlag.CONNECTED) !== 0) &&
    documentState(document).browsingContext &&
    (frame === undefined || binding.isBeingRendered(frame.element))
  );
};

const ITEM_CONTAINERS = new Set(['flex', 'inline-flex', 'grid', 'inline-grid']);

const minSize = (id: number, name: string): string => {
  const value = binding.computedValue(id, name) ?? '';
  if (value !== 'auto') {
    return value;
  }
  if (!binding.isBeingRendered(id)) {
    return '0px';
  }
  if (binding.computedValue(id, 'aspect-ratio') !== 'auto') {
    return value;
  }
  const container = binding.containingBlock(id);
  return container !== 0 && ITEM_CONTAINERS.has(binding.computedValue(container, 'display') ?? '') ? value : '0px';
};

const usedSize = (id: number, name: string, pseudo?: string): string | null => {
  const box = metrics(id, pseudo);
  if (box === null || box.inline) {
    return null;
  }
  let value: number;
  if (name === 'width' || name === 'height') {
    const horizontal = name === 'width';
    value = horizontal ? box.width : box.height;
    if (binding.computedValue(id, 'box-sizing', pseudo) !== 'border-box') {
      value -= horizontal
        ? box.border[1] + box.border[3] + box.padding[1] + box.padding[3]
        : box.border[0] + box.border[2] + box.padding[0] + box.padding[2];
    }
    value = Math.max(0, value);
  } else {
    const [property, side] = name.split('-');
    value = (property === 'margin' ? box.margin : box.padding)[SIDES.indexOf(side)];
  }
  return `${Number(value.toFixed(4))}px`;
};

const simpleComputedCache = new Map<string, Map<number, string>>();
const pseudoComputedCache = new Map<string, Map<string, string>>();
let simpleComputedCount = 0;
let cachedTree = -1;
let cachedAttributes = -1;

let lastSimpleName: string | undefined;
let lastSimpleMap: Map<number, string> | undefined;
let cachedEpoch = 0;

const invalidateComputedCache = (): void => {
  const tree = treeVersion();
  const attributes = attributeVersion();
  if (
    cachedTree !== tree ||
    cachedAttributes !== attributes ||
    simpleComputedCount > 16_384 ||
    pseudoComputedCache.size > 4096
  ) {
    simpleComputedCache.clear();
    simpleComputedCount = 0;
    lastSimpleName = undefined;
    lastSimpleMap = undefined;
    pseudoComputedCache.clear();
    cachedTree = tree;
    cachedAttributes = attributes;
  }
};

const getSimpleComputed = (id: number, name: string): string => {
  const tree = treeVersion();
  const attributes = attributeVersion();
  if (
    tree === cachedTree &&
    attributes === cachedAttributes &&
    importsTree === tree &&
    importsAttributes === attributes &&
    cachedEpoch !== 0 &&
    cachedEpoch === isSyncCurrent(tree)
  ) {
    const byElement = name === lastSimpleName ? lastSimpleMap : simpleComputedCache.get(name);
    const cached = byElement?.get(id);
    if (cached !== undefined) {
      lastSimpleName = name;
      lastSimpleMap = byElement;
      return cached;
    }
  }
  syncStates(id);
  loadImports(id);
  invalidateComputedCache();
  cachedEpoch = isSyncCurrent(tree);
  let byElement = name === lastSimpleName ? lastSimpleMap : simpleComputedCache.get(name);
  let value = byElement?.get(id);
  if (value === undefined) {
    value = hasStyle(id) ? (binding.computedValue(id, name) ?? '') : '';
    if (byElement === undefined) {
      byElement = new Map<number, string>();
      simpleComputedCache.set(name, byElement);
    }
    byElement.set(id, value);
    simpleComputedCount++;
  }
  lastSimpleName = name;
  lastSimpleMap = byElement;
  return value;
};

export type { ComputedValues };

class ComputedValues {
  readonly #id: number;
  readonly #pseudo: string | null | undefined;
  readonly #key: string | undefined;
  #names: { tree: number; attributes: number; list: string[] } | null = null;

  constructor(id: number, pseudo: string | null | undefined) {
    this.#id = id;
    this.#pseudo = pseudo;
    this.#key = pseudo === undefined || pseudo === null ? undefined : `${id}${pseudo}`;
  }

  id(): number {
    return this.#id;
  }

  isSimple(): boolean {
    return this.#pseudo === undefined;
  }

  get(name: string): string | undefined {
    syncStates(this.#id);
    loadImports(this.#id);
    invalidateComputedCache();
    if (this.#pseudo === undefined) {
      let byElement = simpleComputedCache.get(name);
      let value = byElement?.get(this.#id);
      if (value === undefined) {
        value = this.#compute(name);
        if (value !== undefined) {
          if (byElement === undefined) {
            byElement = new Map<number, string>();
            simpleComputedCache.set(name, byElement);
          }
          byElement.set(this.#id, value);
          simpleComputedCount++;
        }
      }
      return value;
    }
    const key = this.#key ?? `${this.#id}${this.#pseudo}`;
    let values = pseudoComputedCache.get(key);
    if (values === undefined) {
      values = new Map();
      pseudoComputedCache.set(key, values);
    }
    let value = values.get(name);
    if (value === undefined) {
      value = this.#compute(name);
      if (value !== undefined) {
        values.set(name, value);
      }
    }
    return value;
  }

  #compute(name: string): string | undefined {
    if (!name.startsWith('--') && !supportedProperties().has(name)) {
      return undefined;
    }
    if (this.#pseudo === null || !hasStyle(this.#id)) {
      return '';
    }
    if (name === 'overlay') {
      return this.#pseudo === undefined && inTopLayer(this.#id) ? 'auto' : 'none';
    }
    if (name === 'padding' || name === 'margin') {
      return sides(SIDES.map((side) => this.#compute(`${name}-${side}`) ?? ''));
    }
    const physical = MAPPED.test(name) ? (binding.physicalProperty(this.#id, name, this.#pseudo) ?? name) : name;
    if (USED_SIZES.has(physical)) {
      const used = usedSize(this.#id, physical, this.#pseudo);
      if (used !== null) {
        return used;
      }
    }
    if (LAYOUT_RESOLVED.has(physical)) {
      const resolved = binding.resolvedValue(this.#id, physical, this.#pseudo ?? undefined);
      if (resolved !== null) {
        return resolved;
      }
    }
    if (this.#pseudo === undefined && (physical === 'min-width' || physical === 'min-height')) {
      return minSize(this.#id, physical);
    }
    return binding.computedValue(this.#id, name, this.#pseudo) ?? '';
  }

  keys(): string[] {
    if (this.#pseudo === null || !hasStyle(this.#id)) {
      return [];
    }
    syncStates(this.#id);
    loadImports(this.#id);
    const tree = treeVersion();
    const attributes = attributeVersion();
    if (this.#names?.tree !== tree || this.#names.attributes !== attributes) {
      const custom = binding.computedCustomPropertyNames(this.#id, this.#pseudo ?? undefined);
      this.#names = { tree, attributes, list: [...longhands(), ...custom] };
    }
    return this.#names.list;
  }

  get size(): number {
    return this.keys().length;
  }
}

export const computedStyle = (R: Realm, element: object, pseudo?: string | null): object => {
  const fastId = Platform.targetId(element, IFACE.Element, END[IFACE.Element]);
  const id = fastId >= 0 ? fastId : nodeId(element);
  if (pseudo === undefined || pseudo === null || !pseudo.startsWith(':')) {
    return createStyle(R, makeStyleState(0, true, null, id, id, null));
  }
  const name = pseudoElement(pseudo);
  const missing = name === '::picker(select)' && elementLocalName(id) === 'select' && !rendersAsDropDown(id);
  if (name === '::picker(select)' && !missing) {
    syncStates(id);
  }
  const picker = name === '::picker(select)' && !missing ? selectPickerOf(id) : 0;
  return createStyle(
    R,
    makeStyleState(
      0,
      true,
      picker === 0 ? new ComputedValues(id, missing ? null : name) : new ComputedValues(picker, undefined),
      undefined,
      id,
      null,
    ),
  );
};

export const escapeIdentifier = (identifier: string): string => {
  let result = '';
  const first = identifier.codePointAt(0);
  let index = 0;
  for (const character of identifier) {
    const code = character.codePointAt(0)!;
    if (code === 0) {
      result += '�';
    } else if (
      (code >= 0x1 && code <= 0x1f) ||
      code === 0x7f ||
      (index === 0 && code >= 0x30 && code <= 0x39) ||
      (index === 1 && code >= 0x30 && code <= 0x39 && first === 0x2d)
    ) {
      result += `\\${code.toString(16)} `;
    } else if (index === 0 && code === 0x2d && identifier.length === 1) {
      result += `\\${character}`;
    } else if (
      code >= 0x80 ||
      code === 0x2d ||
      code === 0x5f ||
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a)
    ) {
      result += character;
    } else {
      result += `\\${character}`;
    }
    index++;
  }
  return result;
};

export const CSS = {
  get_highlights: (R: Realm) => highlightRegistry(R),
  escape: (_: Realm, identifier: string) => escapeIdentifier(identifier),
  supports: (_: Realm, first: string, second?: string) =>
    second === undefined ? binding.cssSupports(first) : binding.cssSupportsDeclaration(first, second),
};
