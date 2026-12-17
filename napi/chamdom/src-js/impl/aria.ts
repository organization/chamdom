import { ATTRIBUTES } from '../generated/ids';
import { binding } from '../native';
import { NodeImpl } from '../objects';
import { Platform } from '../platform';
import { nodeId, peekWrapper, wrap } from '../wrap';
import { getAttributeValue, removeAttributeValue, setAttributeValue, splitOnWhitespace } from './element';
import { idOfSelf } from './node';
import { enumeratedAttribute } from './reflect';
import { shadowHost } from './shadow';
import { rootOf } from './tree';
import type { Callable } from '../types/common';
import type { AriaReferences as References } from '../types/html';
import type { Realm } from '../types/realm';

const referencesOf = (id: number): References =>
  (NodeImpl.extra(Platform.unwrap(wrap(id)!) as NodeImpl).ariaReferences ??= {
    explicit: new Map(),
    cached: new Map(),
  }) as References;

const explicitReferences = (id: number): Map<string, WeakRef<object>[]> | undefined => {
  const object = peekWrapper(id);
  return object === undefined
    ? undefined
    : (NodeImpl.extra(Platform.unwrap(object) as NodeImpl).ariaReferences as References | undefined)?.explicit;
};

const contentName = (idl: string): string =>
  `aria-${idl
    .slice(4)
    .replace(/Elements?$/, '')
    .toLowerCase()}`;

export const REFERENCE_ATTRIBUTES = new Set([
  ...(ATTRIBUTES.Element ?? []).filter((name) => /^aria.*Elements?$/.test(name)).map(contentName),
  'popovertarget',
  'commandfor',
  'interestfor',
]);

const inReferenceScope = (id: number, target: number): boolean => {
  const root = rootOf(target);
  if (root === target) {
    return false;
  }
  for (let scope = rootOf(id); scope !== 0; scope = shadowHost(scope) === 0 ? 0 : rootOf(shadowHost(scope))) {
    if (scope === root) {
      return true;
    }
  }
  return false;
};

export const attrAssociatedElements = (id: number, content: string): number[] | null => {
  const value = getAttributeValue(id, content);
  if (value === null) {
    return null;
  }
  const explicit = explicitReferences(id)?.get(content);
  if (explicit !== undefined) {
    return explicit
      .map((reference) => reference.deref())
      .filter((element) => element !== undefined)
      .map(nodeId)
      .filter((target) => inReferenceScope(id, target));
  }
  const root = rootOf(id);
  return splitOnWhitespace(value)
    .map((token) => binding.elementById(root, token))
    .filter((target) => target !== 0);
};

export const attrAssociatedElement = (id: number, content: string): number => {
  const value = getAttributeValue(id, content);
  if (value === null) {
    return 0;
  }
  const explicit = explicitReferences(id)?.get(content)?.[0];
  if (explicit !== undefined) {
    const target = explicit.deref();
    return target !== undefined && inReferenceScope(id, nodeId(target)) ? nodeId(target) : 0;
  }
  return value === '' ? 0 : binding.elementById(rootOf(id), value);
};

export const ariaReferenceChanged = (id: number, localName: string): void => {
  if (REFERENCE_ATTRIBUTES.has(localName)) {
    explicitReferences(id)?.delete(localName);
  }
};

export const setExplicit = (R: Realm, id: number, content: string, value: readonly object[] | null): void => {
  if (value === null) {
    removeAttributeValue(R, id, content);
    referencesOf(id).explicit.delete(content);
    return;
  }
  setAttributeValue(R, id, content, '');
  referencesOf(id).explicit.set(
    content,
    value.map((element) => new WeakRef(element)),
  );
};

export const cachedFrozenArray = (
  R: Realm,
  cached: Map<string, readonly object[]>,
  name: string,
  elements: object[] | null,
): readonly object[] | null => {
  if (elements === null) {
    cached.delete(name);
    return null;
  }
  const previous = cached.get(name);
  if (
    previous !== undefined &&
    previous.length === elements.length &&
    previous.every((item, index) => item === elements[index])
  ) {
    return previous;
  }
  const frozen = Object.freeze(R.intrinsics.Array.from(elements));
  cached.set(name, frozen);
  return frozen;
};

const reflection: Record<string, Callable> = {};

for (const idl of ATTRIBUTES.Element ?? []) {
  const content = contentName(idl);
  if (idl.startsWith('aria') && idl.endsWith('Elements')) {
    reflection[`get_${idl}`] = (R: Realm, self: Platform): readonly object[] | null =>
      cachedFrozenArray(
        R,
        referencesOf(idOfSelf(self)).cached,
        content,
        attrAssociatedElements(idOfSelf(self), content)?.map((target) => wrap(target)!) ?? null,
      );
    reflection[`set_${idl}`] = (R: Realm, self: Platform, value: readonly object[] | null): void =>
      setExplicit(R, idOfSelf(self), content, value);
  } else if (idl.startsWith('aria') && idl.endsWith('Element')) {
    reflection[`get_${idl}`] = (_: Realm, self: Platform): object | null =>
      wrap(attrAssociatedElement(idOfSelf(self), content));
    reflection[`set_${idl}`] = (R: Realm, self: Platform, value: object | null): void =>
      setExplicit(R, idOfSelf(self), content, value === null ? null : [value]);
  }
}

const BOOLEAN = ['true', 'false'];
const TRISTATE = ['true', 'false', 'mixed'];

const ENUMERATED: [string, string[], string | null][] = [
  ['ariaAtomic', BOOLEAN, 'false'],
  ['ariaAutoComplete', ['inline', 'list', 'both', 'none'], 'none'],
  ['ariaBusy', BOOLEAN, 'false'],
  ['ariaChecked', TRISTATE, null],
  ['ariaCurrent', ['page', 'step', 'location', 'date', 'time', 'true', 'false'], 'true'],
  ['ariaDisabled', BOOLEAN, 'false'],
  ['ariaExpanded', BOOLEAN, null],
  ['ariaHasPopup', ['true', 'false', 'menu', 'dialog', 'listbox', 'tree', 'grid'], 'false'],
  ['ariaHidden', BOOLEAN, 'false'],
  ['ariaInvalid', ['true', 'false', 'spelling', 'grammar'], 'true'],
  ['ariaLive', ['polite', 'assertive', 'off'], 'off'],
  ['ariaModal', BOOLEAN, 'false'],
  ['ariaMultiLine', BOOLEAN, 'false'],
  ['ariaMultiSelectable', BOOLEAN, 'false'],
  ['ariaOrientation', ['horizontal', 'vertical'], null],
  ['ariaPressed', TRISTATE, null],
  ['ariaReadOnly', BOOLEAN, 'false'],
  ['ariaRequired', BOOLEAN, 'false'],
  ['ariaSelected', BOOLEAN, null],
  ['ariaSort', ['ascending', 'descending', 'other', 'none'], 'none'],
];

for (const [idl, keywords, invalid] of ENUMERATED) {
  Object.assign(reflection, enumeratedAttribute(idl, contentName(idl), keywords, null, invalid));
}

export const ariaImplementations = { Element: reflection };
