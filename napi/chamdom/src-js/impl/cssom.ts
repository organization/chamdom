import { ATTRIBUTES, END, IFACE } from '../generated/ids';
import { linkOriginClean, linkSheetURL } from '../loader';
import { check, domException } from '../errors';
import { attributeVersion, binding, elementLocalName, isConnected, treeVersion } from '../native';
import { EventTargetImpl, EventTargetStateImpl, NodeImpl, StateImpl } from '../objects';
import { Platform, create } from '../platform';
import { ownerDocumentOf, tie, wrap } from '../wrap';
import { baseURL, documentState, parseURL } from './document';
import { getAttributeValue } from './element';
import { fire } from './events';
import { hooks } from './hooks';
import { idOfSelf } from './node';
import { syncStates } from './states';
import { descriptorStyle, escapeIdentifier, fontFaceStyle, ruleStyle } from './style';
import { getProperty } from '../schemas';
import type { AnyConstructor } from '../types/common';
import type {
  ContainerQueryListState,
  FeatureMapState,
  FeatureValues,
  ListState,
  MediaListState as MediaState,
  RuleState,
  SheetState,
} from '../types/css';
import type { Realm } from '../types/realm';

class StyleSheetImpl extends StateImpl<SheetState> {}
class RuleImpl extends StateImpl<RuleState> {}
class RuleListImpl extends StateImpl<ListState> {}
class MediaListImpl extends StateImpl<MediaState> {}
class StyleSheetListImpl extends StateImpl<{ document: number }> {}

const sheetState = (self: Platform): SheetState => StateImpl.state(self as StyleSheetImpl);
const ruleState = (self: Platform): RuleState => StateImpl.state(self as RuleImpl);
const listState = (self: Platform): ListState => StateImpl.state(self as RuleListImpl);

const sheets = new Map<number, WeakRef<object>>();

const sheetRegistry = new FinalizationRegistry<number>((sheet) => {
  if (sheets.get(sheet)?.deref() === undefined) {
    sheets.delete(sheet);
  }
  binding.releaseSheet(sheet);
});

const ruleRegistry = new FinalizationRegistry<{ sheet: number; key: number }>(({ sheet, key }) => {
  binding.forgetRule(sheet, key);
});

const RULE_INTERFACES: Record<number, string> = {
  1: 'CSSStyleRule',
  3: 'CSSImportRule',
  4: 'CSSMediaRule',
  5: 'CSSFontFaceRule',
  6: 'CSSPageRule',
  7: 'CSSKeyframesRule',
  8: 'CSSKeyframeRule',
  9: 'CSSMarginRule',
  10: 'CSSNamespaceRule',
  11: 'CSSCounterStyleRule',
  12: 'CSSSupportsRule',
  14: 'CSSFontFeatureValuesRule',
  16: 'CSSLayerBlockRule',
  17: 'CSSLayerStatementRule',
  18: 'CSSContainerRule',
  19: 'CSSFontPaletteValuesRule',
  20: 'CSSPropertyRule',
  21: 'CSSScopeRule',
  23: 'CSSPositionTryRule',
  24: 'CSSNestedDeclarations',
  25: 'CSSCustomMediaRule',
};

const LEGACY_TYPES = new Set([1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 14]);

const registerSheet = (sheet: number, object: object): object => {
  sheets.set(sheet, new WeakRef(object));
  sheetRegistry.register(object, sheet);
  binding.retainSheet(sheet);
  const owner = binding.sheetOwner(sheet);
  if (owner !== 0) {
    NodeImpl.extra(Platform.unwrap(wrap(owner)!) as NodeImpl).ownedSheet = object;
  }
  return object;
};

export const sheetObject = (R: Realm, sheet: number, document: number): object => {
  return (
    sheets.get(sheet)?.deref() ??
    registerSheet(
      sheet,
      create(R, IFACE.CSSStyleSheet, StyleSheetImpl, [
        { sheet, document, constructed: false, rules: null, media: null, objects: new Map() },
      ]),
    )
  );
};

const objectsOf = (parentSheet: object): Map<number, object> => sheetState(Platform.unwrap(parentSheet)!).objects;

const ruleObject = (
  R: Realm,
  sheet: number,
  key: number,
  type: number,
  parentRule: object | null,
  parentSheet: object,
): object => {
  const objects = objectsOf(parentSheet);
  let object = objects.get(key);
  if (object === undefined) {
    const name = RULE_INTERFACES[type];
    const iface = (name === undefined ? undefined : (IFACE as Record<string, number>)[name]) ?? IFACE.CSSRule;
    object = create(R, iface, RuleImpl, [
      { sheet, key, type, parentRule, parentSheet, rules: null, style: null, media: null },
    ]);
    objects.set(key, object);
  }
  return object;
};

const ruleList = (R: Realm, sheet: number, parent: number, parentRule: object | null, parentSheet: object): object => {
  return tie(create(R, IFACE.CSSRuleList, RuleListImpl, [{ sheet, parent, parentRule, parentSheet }]), parentSheet);
};

let rulesVersion = 0;
let entryTree = -1;
let entryAttributes = -1;
let entryRules = -1;
const entryCache = new Map<string, number[]>();

const entries = (sheet: number, parent: number): number[] => {
  const tree = treeVersion();
  const attributes = attributeVersion();
  if (tree !== entryTree || attributes !== entryAttributes || rulesVersion !== entryRules) {
    entryCache.clear();
    entryTree = tree;
    entryAttributes = attributes;
    entryRules = rulesVersion;
  }
  const key = `${sheet}:${parent}`;
  let cached = entryCache.get(key);
  if (cached === undefined) {
    cached = binding.sheetRules(sheet, parent);
    if (entryCache.size >= 2048) {
      entryCache.clear();
    }
    entryCache.set(key, cached);
  }
  return cached;
};

const mediaList = (R: Realm, sheet: number, key: number, read: () => string, owner: object): object => {
  const write = (text: string): void => {
    binding.setMedia(sheet, key, text);
  };
  return tie(create(R, IFACE.MediaList, MediaListImpl, [{ read, write }]), owner);
};

const parseMedium = (R: Realm, medium: string): string | null => {
  const parsed = binding.mediaText(R.document, medium);
  return parsed === '' || parsed.includes(',') ? null : parsed;
};

const mediaItems = (self: Platform): string[] =>
  StateImpl.state(self as MediaListImpl)
    .read()
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');

const insert = (R: Realm, sheet: number, parent: number, text: string, index: number): number => {
  const result = binding.insertRule(sheet, parent, text, index);
  if (result < 0) {
    check(R, result);
  }
  rulesVersion++;
  return index;
};

const collectChildKeys = (sheet: number, key: number, out: number[] = []): number[] => {
  const list = entries(sheet, key);
  for (let index = 0; index < list.length; index += 2) {
    const child = list[index];
    out.push(child);
    collectChildKeys(sheet, child, out);
  }
  return out;
};

const detach = (parentSheet: object, key: number | undefined, children: number[] = []): void => {
  if (key === undefined || key === 0) {
    return;
  }
  const sheet = sheetState(Platform.unwrap(parentSheet)!).sheet;
  const objects = objectsOf(parentSheet);
  for (const item of [key, ...children]) {
    const rule = objects.get(item);
    if (rule === undefined) {
      binding.forgetRule(sheet, item);
      continue;
    }
    ruleState(Platform.unwrap(rule)!).detached = true;
    objects.delete(item);
    ruleRegistry.register(rule, { sheet, key: item });
  }
};

const remove = (R: Realm, parentSheet: object, parent: number, index: number): void => {
  const sheet = sheetState(Platform.unwrap(parentSheet)!).sheet;
  const key = entries(sheet, parent)[index * 2];
  const children = key !== undefined && key !== 0 ? collectChildKeys(sheet, key) : [];
  check(R, binding.deleteRule(sheet, parent, index));
  rulesVersion++;
  detach(parentSheet, key, children);
};

const ownerRuleOf = (state: SheetState): object | null =>
  state.ownerRule === undefined || ruleState(Platform.unwrap(state.ownerRule)!).detached === true
    ? null
    : state.ownerRule;

const sheetHref = (self: Platform): string | null => {
  const state = sheetState(self);
  const owner = binding.sheetOwner(state.sheet);
  if (owner !== 0) {
    if (elementLocalName(owner) !== 'link') {
      return null;
    }
    const href = getAttributeValue(owner, 'href');
    return linkSheetURL(owner) ?? (href === null ? null : (parseURL(ownerDocumentOf(owner), href)?.href ?? null));
  }
  const href = state.ownerRule === undefined ? undefined : importInfo(Platform.unwrap(state.ownerRule)!)?.href;
  if (href === undefined) {
    return null;
  }
  const parent = state.parent === undefined ? null : sheetHref(Platform.unwrap(state.parent)!);
  try {
    return new URL(href, parent ?? baseURL(state.document)).href;
  } catch {
    return null;
  }
};

const StyleSheet = {
  get_type: () => 'text/css',
  get_href: (_: Realm, self: Platform) => sheetHref(self),
  get_ownerNode(_: Realm, self: Platform): object | null {
    const sheet = sheetState(self).sheet;
    const owner = binding.sheetOwner(sheet);
    return owner !== 0 && binding.sheetForOwner(owner) === sheet ? wrap(owner) : null;
  },
  get_parentStyleSheet: (_: Realm, self: Platform) =>
    ownerRuleOf(sheetState(self)) === null ? null : (sheetState(self).parent ?? null),
  get_title(_: Realm, self: Platform): string | null {
    const owner = binding.sheetOwner(sheetState(self).sheet);
    const title = owner === 0 ? null : getAttributeValue(owner, 'title');
    return title === null || title === '' ? null : title;
  },
  get_media(R: Realm, self: Platform): object {
    const state = sheetState(self);
    return (state.media ??= mediaList(R, state.sheet, 0, () => binding.sheetMedia(state.sheet), self));
  },
  get_disabled: (_: Realm, self: Platform) => binding.sheetDisabled(sheetState(self).sheet),
  set_disabled(_: Realm, self: Platform, value: boolean): void {
    binding.setSheetDisabled(sheetState(self).sheet, value);
  },
};

const cleanSheetState = (R: Realm, self: Platform): ReturnType<typeof sheetState> => {
  const state = sheetState(self);
  const owner = binding.sheetOwner(state.sheet);
  if (owner !== 0 && elementLocalName(owner) === 'link' && !linkOriginClean(owner)) {
    throw domException(R, 'SecurityError', 'Cannot access rules of a cross-origin style sheet.');
  }
  return state;
};

const CSSStyleSheet = {
  construct(
    R: Realm,
    newTarget: AnyConstructor,
    options: { baseURL?: string | null; media?: unknown; disabled?: boolean },
  ): object {
    const media = typeof options.media === 'string' ? options.media : undefined;
    let base: string | undefined;
    if (options.baseURL !== undefined && options.baseURL !== null) {
      const parsed = parseURL(R.document, options.baseURL);
      if (parsed === null) {
        throw domException(R, 'NotAllowedError', 'The base URL is not valid.');
      }
      base = parsed.href;
    }
    const sheet = binding.createSheet(R.document, media, base);
    const object = registerSheet(
      sheet,
      create(
        R,
        IFACE.CSSStyleSheet,
        StyleSheetImpl,
        [{ sheet, document: R.document, constructed: true, rules: null, media: null, objects: new Map() }],
        newTarget,
      ),
    );
    if (options.disabled === true) {
      binding.setSheetDisabled(sheet, true);
    }
    return object;
  },
  get_ownerRule: (_: Realm, self: Platform) => ownerRuleOf(sheetState(self)),
  get_cssRules(R: Realm, self: Platform): object {
    const state = cleanSheetState(R, self);
    return (state.rules ??= ruleList(R, state.sheet, 0, null, self));
  },
  get_rules: (R: Realm, self: Platform) => CSSStyleSheet.get_cssRules(R, self),
  insertRule: (R: Realm, self: Platform, rule: string, index: number) =>
    insert(R, cleanSheetState(R, self).sheet, 0, rule, index),
  deleteRule(R: Realm, self: Platform, index: number): void {
    cleanSheetState(R, self);
    remove(R, self, 0, index);
  },
  addRule(R: Realm, self: Platform, selector: string, style: string, index?: number): number {
    const sheet = cleanSheetState(R, self).sheet;
    insert(R, sheet, 0, `${selector} { ${style} }`, index ?? entries(sheet, 0).length / 2);
    return -1;
  },
  removeRule(R: Realm, self: Platform, index: number): void {
    cleanSheetState(R, self);
    remove(R, self, 0, index);
  },
  replaceSync(R: Realm, self: Platform, text: string): void {
    const state = sheetState(self);
    if (!state.constructed) {
      throw domException(R, 'NotAllowedError', 'Only constructed stylesheets can be replaced.');
    }
    for (const key of state.objects.keys()) {
      detach(self, key);
    }
    binding.replaceSheet(state.sheet, text.replace(/@import[^;]*;/gi, ''));
    rulesVersion++;
  },
  replace(R: Realm, self: Platform, text: string): Promise<object> {
    try {
      CSSStyleSheet.replaceSync(R, self, text);
      return R.intrinsics.Promise.resolve(self);
    } catch (error) {
      return R.intrinsics.Promise.reject(error);
    }
  },
};

const CSSRuleList = {
  get_length: (_: Realm, self: Platform) => entries(listState(self).sheet, listState(self).parent).length / 2,
  item(R: Realm, self: Platform, index: number): object | null {
    const state = listState(self);
    const list = entries(state.sheet, state.parent);
    if (index * 2 >= list.length) {
      return null;
    }
    return ruleObject(R, state.sheet, list[index * 2], list[index * 2 + 1], state.parentRule, state.parentSheet);
  },
  indexedGetter: (R: Realm, self: Platform, index: number) => CSSRuleList.item(R, self, index),
};

const CSSRule = {
  get_cssText: (_: Realm, self: Platform) => binding.ruleText(ruleState(self).sheet, ruleState(self).key),
  set_cssText: () => {},
  get_parentRule: (_: Realm, self: Platform) => (ruleState(self).detached ? null : ruleState(self).parentRule),
  get_parentStyleSheet: (_: Realm, self: Platform) => (ruleState(self).detached ? null : ruleState(self).parentSheet),
  get_type(_: Realm, self: Platform): number {
    const type = ruleState(self).type;
    return LEGACY_TYPES.has(type) ? type : 0;
  },
};

const childRules = (R: Realm, self: Platform): object => {
  const state = ruleState(self);
  return (state.rules ??= ruleList(R, state.sheet, state.key, wrapRule(self), state.parentSheet));
};

const wrapRule = (self: Platform): object => objectsOf(ruleState(self).parentSheet).get(ruleState(self).key) ?? self;

const CSSGroupingRule = {
  get_cssRules: childRules,
  insertRule: (R: Realm, self: Platform, rule: string, index: number) =>
    insert(R, ruleState(self).sheet, ruleState(self).key, rule, index),
  deleteRule: (R: Realm, self: Platform, index: number): void => {
    remove(R, ruleState(self).parentSheet, ruleState(self).key, index);
  },
};

const contextOf = (self: Platform): number => {
  const sheet = ruleState(self).parentSheet;
  return sheetState(Platform.unwrap(sheet)!).document;
};

const CSSStyleRule = {
  get_selectorText: (_: Realm, self: Platform) => binding.ruleSelector(ruleState(self).sheet, ruleState(self).key),
  set_selectorText: (_: Realm, self: Platform, value: string): void => {
    binding.setRuleSelector(ruleState(self).sheet, ruleState(self).key, value);
    rulesVersion++;
  },
  get_style: (R: Realm, self: Platform): object => {
    const state = ruleState(self);
    return (state.style ??= ruleStyle(R, state.sheet, state.key, contextOf(self), self));
  },
  get_cssRules: childRules,
  insertRule: CSSGroupingRule.insertRule,
  deleteRule: CSSGroupingRule.deleteRule,
};

const containerPart = (self: Platform, part: number): string => {
  const parts = binding.ruleContainerConditions(ruleState(self).sheet, ruleState(self).key);
  return parts.length === 2 ? parts[part] : '';
};

const CSSConditionRule = {
  get_conditionText: (_: Realm, self: Platform) => binding.ruleCondition(ruleState(self).sheet, ruleState(self).key),
};

const CSSMediaRule = {
  get_media(R: Realm, self: Platform): object {
    const state = ruleState(self);
    return (state.media ??= mediaList(
      R,
      state.sheet,
      state.key,
      () => binding.ruleCondition(state.sheet, state.key),
      self,
    ));
  },
  get_matches: (_: Realm, self: Platform) => binding.ruleMatches(ruleState(self).sheet, ruleState(self).key),
};

const ruleNames = (self: Platform): string[] => binding.ruleNames(ruleState(self).sheet, ruleState(self).key);

const replaceRule = (R: Realm, self: Platform, text: string): void => {
  const state = ruleState(self);
  const parent = state.parentRule === null ? 0 : ruleState(Platform.unwrap(state.parentRule)!).key;
  const list = entries(state.sheet, parent);
  const index = list.findIndex((key, position) => position % 2 === 0 && key === state.key) / 2;
  if (index < 0) {
    return;
  }
  insert(R, state.sheet, parent, text, index);
  check(R, binding.deleteRule(state.sheet, parent, index + 1));
  rulesVersion++;
  const objects = objectsOf(state.parentSheet);
  const object = objects.get(state.key);
  objects.delete(state.key);
  binding.forgetRule(state.sheet, state.key);
  state.key = entries(state.sheet, parent)[index * 2];
  if (object !== undefined) {
    objects.set(state.key, object);
  }
};

const FEATURE_BLOCKS = [
  'annotation',
  'ornaments',
  'stylistic',
  'swash',
  'character-variant',
  'styleset',
  'historical-forms',
];

const FEATURE_ARITY: [number, number][] = [
  [1, 1],
  [1, 1],
  [1, 1],
  [1, 1],
  [1, 2],
  [1, Infinity],
  [1, 1],
];

class FeatureMapImpl extends StateImpl<FeatureMapState> {}

const featureMapState = (self: Platform): FeatureMapState => StateImpl.state(self as FeatureMapImpl);

const featureBlocks = (rule: Platform): FeatureValues[] => {
  return ruleNames(rule)
    .slice(1)
    .map((text) =>
      text === ''
        ? []
        : text.split('\u0001').map((entry): [string, number[]] => {
            const [name, values] = entry.split('\u0002');
            return [name, values.split(' ').map(Number)];
          }),
    );
};

const writeFeatureValues = (R: Realm, rule: Platform, family: string, blocks: FeatureValues[]): void => {
  const body = blocks
    .map((values, index) =>
      values.length === 0
        ? ''
        : `@${FEATURE_BLOCKS[index]} { ${values.map(([name, numbers]) => `${escapeIdentifier(name)}: ${numbers.join(' ')};`).join(' ')} }`,
    )
    .join(' ');
  replaceRule(R, rule, `@font-feature-values ${family} { ${body} }`);
};

const updateFeatureMap = (R: Realm, self: Platform, update: (values: FeatureValues) => FeatureValues): void => {
  const { rule, block } = featureMapState(self);
  const blocks = featureBlocks(rule);
  blocks[block] = update(blocks[block]);
  writeFeatureValues(R, rule, ruleNames(rule)[0], blocks);
};

const featureMap = (R: Realm, rule: Platform, block: number): object => {
  const state = ruleState(rule) as RuleState & { maps?: object[] };
  state.maps ??= [];
  return (state.maps[block] ??= tie(create(R, IFACE.CSSFontFeatureValuesMap, FeatureMapImpl, [{ rule, block }]), rule));
};

const CSSFontFeatureValuesRule = {
  get_fontFamily: (_: Realm, self: Platform) => ruleNames(self)[0] ?? '',
  set_fontFamily(R: Realm, self: Platform, value: string): void {
    try {
      writeFeatureValues(R, self, value, featureBlocks(self));
    } catch {}
  },
  ...Object.fromEntries(
    FEATURE_BLOCKS.map((name, block) => [
      `get_${name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())}`,
      (R: Realm, self: Platform) => featureMap(R, self, block),
    ]),
  ),
};

const CSSFontFeatureValuesMap = {
  pairs: (R: Realm, self: Platform) =>
    featureBlocks(featureMapState(self).rule)[featureMapState(self).block].map(([name, values]) => [
      name,
      R.intrinsics.Array.from(values),
    ]),
  set(R: Realm, self: Platform, name: string, values: number | number[]): void {
    const list = typeof values === 'number' ? [values] : [...values];
    const [least, most] = FEATURE_ARITY[featureMapState(self).block];
    if (list.length < least || list.length > most) {
      throw domException(R, 'InvalidAccessError', `'${name}' takes ${least} to ${most} values.`);
    }
    updateFeatureMap(R, self, (entries) => {
      const index = entries.findIndex(([key]) => key === name);
      if (index === -1) {
        return [...entries, [name, list]];
      }
      entries[index] = [name, list];
      return entries;
    });
  },
  delete(R: Realm, self: Platform, name: string): boolean {
    let found = false;
    updateFeatureMap(R, self, (entries) =>
      entries.filter(([key]) => {
        found ||= key === name;
        return key !== name;
      }),
    );
    return found;
  },
  clear: (R: Realm, self: Platform) => updateFeatureMap(R, self, () => []),
};

const importInfo = (self: Platform) => binding.importInfo(ruleState(self).sheet, ruleState(self).key);

const CSSImportRule = {
  get_href: (_: Realm, self: Platform) => importInfo(self)?.href ?? '',
  get_media(R: Realm, self: Platform): object {
    const sheet = CSSImportRule.get_styleSheet(R, self);
    if (sheet !== null) {
      return StyleSheet.get_media(R, Platform.unwrap(sheet)!);
    }
    const state = ruleState(self);
    return (state.media ??= mediaList(R, state.sheet, state.key, () => importInfo(self)?.media ?? '', self));
  },
  get_styleSheet(R: Realm, self: Platform): object | null {
    const info = importInfo(self);
    if (info === null || info === undefined || info.sheet === 0) {
      return null;
    }
    const sheet = sheetObject(R, info.sheet, contextOf(self));
    const state = sheetState(Platform.unwrap(sheet)!);
    state.parent = ruleState(self).parentSheet;
    state.ownerRule = wrapRule(self);
    ruleState(self).child = sheet;
    return sheet;
  },
  get_layerName: (_: Realm, self: Platform) => importInfo(self)?.layer ?? null,
  get_supportsText: (_: Realm, self: Platform) => importInfo(self)?.supports ?? null,
};

const MediaList = {
  get_mediaText: (_: Realm, self: Platform) => StateImpl.state(self as MediaListImpl).read(),
  set_mediaText: (_: Realm, self: Platform, value: string) => StateImpl.state(self as MediaListImpl).write(value),
  get_length: (_: Realm, self: Platform) => mediaItems(self).length,
  item: (_: Realm, self: Platform, index: number) => mediaItems(self)[index] ?? null,
  indexedGetter: (_: Realm, self: Platform, index: number) => mediaItems(self)[index] ?? null,
  appendMedium(R: Realm, self: Platform, medium: string): void {
    const parsed = parseMedium(R, medium);
    const items = mediaItems(self);
    if (parsed !== null && !items.includes(parsed)) {
      StateImpl.state(self as MediaListImpl).write([...items, parsed].join(', '));
    }
  },
  deleteMedium(R: Realm, self: Platform, medium: string): void {
    const parsed = parseMedium(R, medium);
    const items = mediaItems(self);
    const kept = items.filter((item) => item !== parsed);
    if (parsed === null || kept.length === items.length) {
      throw domException(R, 'NotFoundError', 'The medium is not in the list.');
    }
    StateImpl.state(self as MediaListImpl).write(kept.join(', '));
  },
};

let listedTree = -1;
let listedAttributes = -1;
const listedCache = new Map<number, ArrayLike<number>>();

const listedSheets = (self: Platform): ArrayLike<number> => {
  const root = StateImpl.state(self as StyleSheetListImpl).document;
  if (!isConnected(root)) {
    return [];
  }
  const tree = treeVersion();
  const attributes = attributeVersion();
  if (tree !== listedTree || attributes !== listedAttributes) {
    listedCache.clear();
    listedTree = tree;
    listedAttributes = attributes;
  }
  let cached = listedCache.get(root);
  if (cached === undefined) {
    cached = binding.documentSheets(root);
    if (listedCache.size >= 512) {
      listedCache.clear();
    }
    listedCache.set(root, cached);
  }
  return cached;
};

const StyleSheetList = {
  get_length: (_: Realm, self: Platform) => listedSheets(self).length,
  item(R: Realm, self: Platform, index: number): object | null {
    const sheet = listedSheets(self)[index];
    return sheet === undefined
      ? null
      : sheetObject(R, sheet, ownerDocumentOf(StateImpl.state(self as StyleSheetListImpl).document));
  },
  indexedGetter: (R: Realm, self: Platform, index: number) => StyleSheetList.item(R, self, index),
};

export const styleSheets = (R: Realm, self: Platform): object => {
  const extra = NodeImpl.extra(self as NodeImpl);
  return (extra.styleSheets ??= tie(
    create(R, IFACE.StyleSheetList, StyleSheetListImpl, [{ document: idOfSelf(self) }]),
    self,
  ));
};

export const ownerSheet = (R: Realm, self: Platform): object | null => {
  const id = idOfSelf(self);
  const sheet = binding.sheetForOwner(id);
  return sheet === 0 ? null : sheetObject(R, sheet, ownerDocumentOf(id));
};

const isArrayIndex = (key: string | symbol): key is string =>
  typeof key === 'string' && /^(?:0|[1-9][0-9]*)$/.test(key) && Number(key) < 2 ** 32 - 1;

const toPropertyDescriptor = (R: Realm, value: unknown): PropertyDescriptor => {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
    throw new R.intrinsics.TypeError('A property descriptor must be an object.');
  }
  const source = value as Record<string, unknown>;
  const descriptor: PropertyDescriptor = {};
  if ('enumerable' in source) {
    descriptor.enumerable = Boolean(source.enumerable);
  }
  if ('configurable' in source) {
    descriptor.configurable = Boolean(source.configurable);
  }
  if ('value' in source) {
    descriptor.value = source.value;
  }
  if ('writable' in source) {
    descriptor.writable = Boolean(source.writable);
  }
  for (const name of ['get', 'set'] as const) {
    if (name in source) {
      const accessor = source[name];
      if (accessor !== undefined && typeof accessor !== 'function') {
        throw new R.intrinsics.TypeError(`The ${name} of a property descriptor must be a function.`);
      }
      descriptor[name] = accessor as () => unknown;
    }
  }
  if (('get' in descriptor || 'set' in descriptor) && ('value' in descriptor || 'writable' in descriptor)) {
    throw new R.intrinsics.TypeError('A property descriptor cannot be both an accessor and a data descriptor.');
  }
  return descriptor;
};

const observableArray = (
  R: Realm,
  backing: unknown[],
  convert: (value: unknown) => unknown,
  changed: () => void,
): object => {
  const setLength = (value: unknown): boolean => {
    const length = Number(value) >>> 0;
    if (length !== Number(value)) {
      throw new R.intrinsics.RangeError('Invalid array length.');
    }
    if (length > backing.length) {
      return false;
    }
    if (length < backing.length) {
      backing.length = length;
      changed();
    }
    return true;
  };
  const setIndex = (key: string, value: unknown): boolean => {
    const index = Number(key);
    if (index > backing.length) {
      return false;
    }
    backing[index] = convert(value);
    changed();
    return true;
  };
  const isAccessor = (descriptor: PropertyDescriptor): boolean => 'get' in descriptor || 'set' in descriptor;
  return new Proxy(new R.intrinsics.Array<unknown>(), {
    defineProperty(target, key, descriptorObject) {
      const descriptor = toPropertyDescriptor(R, descriptorObject);
      if (key === 'length') {
        if (
          isAccessor(descriptor) ||
          descriptor.configurable === true ||
          descriptor.enumerable === true ||
          descriptor.writable === false
        ) {
          return false;
        }
        return 'value' in descriptor ? setLength(descriptor.value) : true;
      }
      if (isArrayIndex(key)) {
        if (
          isAccessor(descriptor) ||
          descriptor.configurable === false ||
          descriptor.enumerable === false ||
          descriptor.writable === false
        ) {
          return false;
        }
        return 'value' in descriptor ? setIndex(key, descriptor.value) : true;
      }
      return Reflect.defineProperty(target, key, descriptor);
    },
    deleteProperty(target, key) {
      if (key === 'length') {
        return false;
      }
      if (isArrayIndex(key)) {
        if (Number(key) !== backing.length - 1) {
          return false;
        }
        backing.length--;
        changed();
        return true;
      }
      return Reflect.deleteProperty(target, key);
    },
    get(target, key, receiver) {
      if (key === 'length') {
        return backing.length;
      }
      return isArrayIndex(key) ? backing[Number(key)] : getProperty(target, key, receiver);
    },
    getOwnPropertyDescriptor(target, key) {
      if (key === 'length') {
        return { value: backing.length, writable: true, enumerable: false, configurable: false };
      }
      if (isArrayIndex(key)) {
        const index = Number(key);
        return index < backing.length
          ? { value: backing[index], writable: true, enumerable: true, configurable: true }
          : undefined;
      }
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
    has(target, key) {
      if (key === 'length') {
        return true;
      }
      return isArrayIndex(key) ? Number(key) < backing.length : Reflect.has(target, key);
    },
    ownKeys: (target) => [...backing.map((_, index) => `${index}`), ...Reflect.ownKeys(target)],
    preventExtensions: () => false,
    set(target, key, value, receiver) {
      if (key === 'length') {
        return setLength(value);
      }
      return isArrayIndex(key) ? setIndex(key, value) : Reflect.set(target, key, value, receiver);
    },
  });
};

const adoptableSheet = (R: Realm, self: Platform, value: unknown): object => {
  const target = Platform.target(value, IFACE.CSSStyleSheet, END[IFACE.CSSStyleSheet]);
  if (target === null) {
    throw new R.intrinsics.TypeError('The value is not a CSSStyleSheet.');
  }
  const state = sheetState(target);
  if (!state.constructed || state.document !== ownerDocumentOf(idOfSelf(self))) {
    throw domException(R, 'NotAllowedError', 'Only stylesheets constructed for this document can be adopted.');
  }
  return value as object;
};

const adoptedBacking = (self: Platform): object[] =>
  ((NodeImpl.extra(self as NodeImpl).adopted as object[] | undefined) ??= []);

const commitAdopted = (self: Platform): void => {
  const handles = adoptedBacking(self).map((value) => sheetState(Platform.unwrap(value)!).sheet);
  binding.setAdoptedSheets(idOfSelf(self), handles);
};

export const adoptedSheets = (R: Realm, self: Platform): object => {
  const extra = NodeImpl.extra(self as NodeImpl);
  return (extra.adoptedArray ??= observableArray(
    R,
    adoptedBacking(self),
    (value) => adoptableSheet(R, self, value),
    () => commitAdopted(self),
  ));
};

export const setAdoptedSheets = (R: Realm, self: Platform, values: object[]): void => {
  const sheets = values.map((value) => adoptableSheet(R, self, value));
  const backing = adoptedBacking(self);
  backing.length = 0;
  backing.push(...sheets);
  commitAdopted(self);
};

class ContainerQueryListImpl extends EventTargetStateImpl<ContainerQueryListState> {}

const containerLists = new WeakMap<Realm, { all: Set<WeakRef<object>>; held: Set<object> }>();

const listened = (list: object): boolean => {
  const listeners = EventTargetImpl.peekListeners(Platform.unwrap(list) as EventTargetImpl)?.values() ?? [];
  for (const entries of listeners) {
    if (entries.some((listener) => !listener.removed)) {
      return true;
    }
  }
  return false;
};

const containerState = (self: Platform): ContainerQueryListState =>
  EventTargetStateImpl.state(self as ContainerQueryListImpl);

const containerMatches = (state: ContainerQueryListState): boolean => {
  if (state.query === '') {
    return false;
  }
  syncStates(state.element);
  return binding.matchContainer(state.element, state.query);
};

export const reportContainerChanges = (R: Realm): void => {
  const changed: object[] = [];
  const lists = containerLists.get(R);
  if (lists === undefined) {
    return;
  }
  for (const ref of lists.all) {
    const list = ref.deref();
    if (list === undefined) {
      lists.all.delete(ref);
      continue;
    }
    if (listened(list)) {
      lists.held.add(list);
    } else {
      lists.held.delete(list);
    }
    const state = containerState(Platform.unwrap(list)!);
    if (!documentState(ownerDocumentOf(state.element)).browsingContext) {
      continue;
    }
    const matches = containerMatches(state);
    if (matches !== state.matches) {
      state.matches = matches;
      changed.push(list);
    }
  }
  for (const list of changed) {
    fire(R, list, 'change', {});
  }
};

const ContainerQueryList = {
  get_query: (_: Realm, self: Platform) => containerState(self).query,
  get_matches: (_: Realm, self: Platform) => containerMatches(containerState(self)),
};

const containerEntries = new WeakMap<
  Platform,
  { lists: { all: Set<WeakRef<object>>; held: Set<object> }; ref: WeakRef<object> }
>();
const containerRegistry = new FinalizationRegistry<{ all: Set<WeakRef<object>>; ref: WeakRef<object> }>(
  ({ all, ref }) => {
    all.delete(ref);
  },
);

hooks.containerListenersChanged = (target) => {
  const record = containerEntries.get(target);
  if (record === undefined) {
    return;
  }
  const list = record.ref.deref();
  if (list === undefined) {
    return;
  }
  if (listened(list)) {
    record.lists.held.add(list);
  } else {
    record.lists.held.delete(list);
  }
};

const matchContainer = (R: Realm, self: Platform, query: string): object => {
  const element = idOfSelf(self);
  const state = { element, query: binding.containerQueryText(ownerDocumentOf(element), query), matches: false };
  state.matches = containerMatches(state);
  const list = tie(create(R, IFACE.ContainerQueryList, ContainerQueryListImpl, [state]), element);
  let lists = containerLists.get(R);
  if (lists === undefined) {
    lists = { all: new Set(), held: new Set() };
    containerLists.set(R, lists);
  }
  const ref = new WeakRef(list);
  lists.all.add(ref);
  containerEntries.set(Platform.unwrap(list)!, { lists, ref });
  containerRegistry.register(list, { all: lists.all, ref });
  return list;
};

export const cssomImplementations = {
  ContainerQueryList,
  Element: { matchContainer },
  StyleSheet,
  CSSStyleSheet,
  CSSRuleList,
  CSSRule,
  CSSGroupingRule,
  CSSStyleRule,
  CSSConditionRule,
  CSSMediaRule,
  CSSSupportsRule: { get_matches: CSSMediaRule.get_matches },
  CSSFontFaceRule: {
    get_style(R: Realm, self: Platform): object {
      const state = ruleState(self);
      return (state.style ??= fontFaceStyle(R, state.sheet, state.key, self));
    },
  },
  CSSContainerRule: {
    get_containerName: (_: Realm, self: Platform) => containerPart(self, 0),
    get_containerQuery: (_: Realm, self: Platform) => containerPart(self, 1),
    get_conditions(R: Realm, self: Platform): object {
      const parts = binding.ruleContainerConditions(ruleState(self).sheet, ruleState(self).key);
      const conditions = new R.intrinsics.Array<object>();
      for (let index = 0; index < parts.length; index += 2) {
        conditions.push(Object.assign(new R.intrinsics.Object(), { name: parts[index], query: parts[index + 1] }));
      }
      return Object.freeze(conditions);
    },
  },
  CSSLayerBlockRule: {
    get_name: (_: Realm, self: Platform) => ruleNames(self)[0] ?? '',
  },
  CSSLayerStatementRule: {
    get_nameList(_: Realm, self: Platform): readonly string[] {
      const state = ruleState(self);
      return (state.names ??= Object.freeze(ruleNames(self)));
    },
  },
  CSSScopeRule: {
    get_start: (_: Realm, self: Platform) => binding.ruleScope(ruleState(self).sheet, ruleState(self).key)[0] ?? null,
    get_end: (_: Realm, self: Platform) => binding.ruleScope(ruleState(self).sheet, ruleState(self).key)[1] ?? null,
  },
  CSSImportRule,
  CSSNamespaceRule: {
    get_namespaceURI: (_: Realm, self: Platform) => ruleNames(self)[1] ?? '',
    get_prefix: (_: Realm, self: Platform) => ruleNames(self)[0] ?? '',
  },
  CSSPageRule: {
    get_selectorText: CSSStyleRule.get_selectorText,
    set_selectorText: CSSStyleRule.set_selectorText,
    get_style(R: Realm, self: Platform): object {
      const state = ruleState(self);
      return (state.style ??= descriptorStyle(
        R,
        IFACE.CSSPageDescriptors,
        state.sheet,
        state.key,
        contextOf(self),
        self,
      ));
    },
    get_cssRules: childRules,
    insertRule: CSSGroupingRule.insertRule,
    deleteRule: CSSGroupingRule.deleteRule,
  },
  CSSKeyframesRule: {
    get_name: (_: Realm, self: Platform) => ruleNames(self)[0] ?? '',
    set_name(_: Realm, self: Platform, value: string): void {
      binding.setKeyframesName(ruleState(self).sheet, ruleState(self).key, value);
      rulesVersion++;
    },
    get_cssRules: childRules,
    get_length: (_: Realm, self: Platform) => entries(ruleState(self).sheet, ruleState(self).key).length / 2,
    indexedGetter(R: Realm, self: Platform, index: number): object | undefined {
      const state = ruleState(self);
      const list = entries(state.sheet, state.key);
      return index * 2 < list.length
        ? ruleObject(R, state.sheet, list[index * 2], list[index * 2 + 1], wrapRule(self), state.parentSheet)
        : undefined;
    },
    appendRule(_: Realm, self: Platform, rule: string): void {
      binding.appendKeyframe(ruleState(self).sheet, ruleState(self).key, rule);
      rulesVersion++;
    },
    deleteRule(_: Realm, self: Platform, select: string): void {
      const state = ruleState(self);
      const key = binding.findKeyframe(state.sheet, state.key, select);
      binding.deleteKeyframe(state.sheet, state.key, select);
      rulesVersion++;
      detach(state.parentSheet, key);
    },
    findRule(R: Realm, self: Platform, select: string): object | null {
      const state = ruleState(self);
      const key = binding.findKeyframe(state.sheet, state.key, select);
      return key === 0 ? null : ruleObject(R, state.sheet, key, 8, wrapRule(self), state.parentSheet);
    },
  },
  CSSKeyframeRule: {
    get_keyText: (_: Realm, self: Platform) => binding.ruleSelector(ruleState(self).sheet, ruleState(self).key),
    set_keyText(R: Realm, self: Platform, value: string): void {
      if (!binding.setRuleSelector(ruleState(self).sheet, ruleState(self).key, value)) {
        throw domException(R, 'SyntaxError', `'${value}' is not a valid keyframe selector.`);
      }
      rulesVersion++;
    },
    get_style: CSSStyleRule.get_style,
  },
  CSSCounterStyleRule: Object.fromEntries(
    ATTRIBUTES.CSSCounterStyleRule.flatMap((attribute) => {
      const name = attribute.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
      return [
        [
          `get_${attribute}`,
          (_: Realm, self: Platform) =>
            binding.counterStyleDescriptor(ruleState(self).sheet, ruleState(self).key, name),
        ],
        [
          `set_${attribute}`,
          (_: Realm, self: Platform, value: string) =>
            binding.setCounterStyleDescriptor(ruleState(self).sheet, ruleState(self).key, name, value),
        ],
      ];
    }),
  ),
  CSSMarginRule: {
    get_name: (_: Realm, self: Platform) => ruleNames(self)[0] ?? '',
    get_style: CSSStyleRule.get_style,
  },
  CSSPropertyRule: {},
  CSSFontFeatureValuesRule,
  CSSFontFeatureValuesMap,
  CSSFontPaletteValuesRule: {
    get_name: (_: Realm, self: Platform) => ruleNames(self)[0] ?? '',
    get_fontFamily: (_: Realm, self: Platform) => ruleNames(self)[1] ?? '',
    get_basePalette: (_: Realm, self: Platform) => ruleNames(self)[2] ?? '',
    get_overrideColors: (_: Realm, self: Platform) => ruleNames(self)[3] ?? '',
  },
  CSSPositionTryRule: {
    get_name: (_: Realm, self: Platform) => ruleNames(self)[0] ?? '',
    get_style(R: Realm, self: Platform): object {
      const state = ruleState(self);
      return (state.style ??= descriptorStyle(
        R,
        IFACE.CSSPositionTryDescriptors,
        state.sheet,
        state.key,
        contextOf(self),
        self,
      ));
    },
  },
  CSSCustomMediaRule: {
    get_name: (_: Realm, self: Platform) => ruleNames(self)[0] ?? '',
    get_query(R: Realm, self: Platform): object | boolean {
      const kind = ruleNames(self)[1];
      if (kind === 'true' || kind === 'false') {
        return kind === 'true';
      }
      const state = ruleState(self);
      return (state.media ??= mediaList(
        R,
        state.sheet,
        state.key,
        () => binding.ruleCondition(state.sheet, state.key),
        self,
      ));
    },
  },
  CSSNestedDeclarations: { get_style: CSSStyleRule.get_style },
  MediaList,
  StyleSheetList,
};
