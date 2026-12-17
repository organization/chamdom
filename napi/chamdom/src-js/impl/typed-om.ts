import { END, IFACE } from '../generated/ids';
import { typeError } from '../errors';
import { binding } from '../native';
import { NodeImpl, StateImpl } from '../objects';
import { Platform, create } from '../platform';
import { tie } from '../wrap';
import { asciiLowercase } from './node';
import { CSSStyleDeclaration, computedStyle, inlineStyle, supportedProperties } from './style';
import type { AnyConstructor } from '../types/common';
import type { MapState, ValueState } from '../types/css';
import type { Realm } from '../types/realm';

class CSSStyleValueImpl extends StateImpl<ValueState> {}
class StylePropertyMapImpl extends StateImpl<MapState> {}

const UNITS = [
  'number',
  'percent',
  'cap',
  'ch',
  'em',
  'ex',
  'ic',
  'lh',
  'rcap',
  'rch',
  'rem',
  'rex',
  'ric',
  'rlh',
  'vw',
  'vh',
  'vi',
  'vb',
  'vmin',
  'vmax',
  'svw',
  'svh',
  'svi',
  'svb',
  'svmin',
  'svmax',
  'lvw',
  'lvh',
  'lvi',
  'lvb',
  'lvmin',
  'lvmax',
  'dvw',
  'dvh',
  'dvi',
  'dvb',
  'dvmin',
  'dvmax',
  'cqw',
  'cqh',
  'cqi',
  'cqb',
  'cqmin',
  'cqmax',
  'cm',
  'mm',
  'Q',
  'in',
  'pt',
  'pc',
  'px',
  'deg',
  'grad',
  'rad',
  'turn',
  's',
  'ms',
  'Hz',
  'kHz',
  'dpi',
  'dpcm',
  'dppx',
  'fr',
];

const KNOWN_UNITS = new Set(UNITS.map(asciiLowercase));

const valueState = (self: Platform): ValueState => StateImpl.state(self as CSSStyleValueImpl);
const mapState = (self: Platform): MapState => StateImpl.state(self as StylePropertyMapImpl);

export const numericParts = (value: unknown): { value: number; unit: string } | null => {
  const self = value !== null && typeof value === 'object' ? Platform.unwrap(value) : null;
  if (self === null || Platform.iface(self) !== IFACE.CSSUnitValue) {
    return null;
  }
  const state = valueState(self) as { value: number; unit: string };
  return { value: state.value, unit: state.unit };
};

export const unitValue = (R: Realm, value: number, unit: string, newTarget?: AnyConstructor): object => {
  const lowered = asciiLowercase(unit);
  if (!KNOWN_UNITS.has(lowered)) {
    throw typeError(R, `'${unit}' is not a valid unit.`);
  }
  return create(R, IFACE.CSSUnitValue, CSSStyleValueImpl, [{ kind: 'unit', value, unit: lowered }], newTarget);
};

const NUMERIC = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(%|[a-z]+)?$/i;
const IDENT = /^-?(?:[a-z_]|[^\0-\x7f])(?:[\w-]|[^\0-\x7f])*$/i;

const numeric = (R: Realm, text: string): object | null => {
  const match = NUMERIC.exec(text);
  if (match === null) {
    return null;
  }
  const unit = match[2] === undefined ? 'number' : match[2] === '%' ? 'percent' : match[2];
  return KNOWN_UNITS.has(asciiLowercase(unit)) ? unitValue(R, Number(match[1]), unit) : null;
};

const reify = (R: Realm, text: string): object => {
  const trimmed = text.trim();
  const number = numeric(R, trimmed);
  if (number !== null) {
    return number;
  }
  if (IDENT.test(trimmed) && !trimmed.startsWith('--')) {
    return create(R, IFACE.CSSKeywordValue, CSSStyleValueImpl, [{ kind: 'keyword', value: trimmed }]);
  }
  return create(R, IFACE.CSSStyleValue, CSSStyleValueImpl, [{ kind: 'other', text: trimmed }]);
};

const serialize = (state: ValueState): string => {
  switch (state.kind) {
    case 'unit':
      return state.unit === 'number'
        ? `${state.value}`
        : `${state.value}${state.unit === 'percent' ? '%' : state.unit}`;
    case 'keyword':
      return state.value;
    default:
      return state.text;
  }
};

const propertyName = (R: Realm, property: string): string => {
  if (property.startsWith('--')) {
    return property;
  }
  const name = asciiLowercase(property);
  if (!supportedProperties().has(name)) {
    throw typeError(R, `'${property}' is not a valid CSS property.`);
  }
  return name;
};

const textOf = (R: Realm, property: string, value: unknown): string => {
  const target = Platform.target(value, IFACE.CSSStyleValue, END[IFACE.CSSStyleValue]);
  const text = target === null ? (value as string) : serialize(valueState(target));
  if (!binding.cssSupportsDeclaration(property, text)) {
    throw typeError(R, `'${text}' is not a valid value for '${property}'.`);
  }
  return text;
};

const styleOf = (self: Platform): Platform => {
  return Platform.unwrap(mapState(self).style()) as Platform;
};

const entries = (R: Realm, self: Platform): [string, object[]][] => {
  const style = styleOf(self);
  const names: string[] = [];
  const length = CSSStyleDeclaration.get_length(R, style);
  for (let index = 0; index < length; index++) {
    names.push(CSSStyleDeclaration.item(R, style, index));
  }
  return names
    .sort((a, b) => Number(a.startsWith('--')) - Number(b.startsWith('--')) || (a < b ? -1 : a > b ? 1 : 0))
    .map((name) => [name, [reify(R, CSSStyleDeclaration.getPropertyValue(R, style, name))]]);
};

const lookup = (R: Realm, self: Platform, property: string): object[] => {
  const name = propertyName(R, property);
  const value = CSSStyleDeclaration.getPropertyValue(R, styleOf(self), name);
  return value === '' ? [] : [reify(R, value)];
};

const StylePropertyMapReadOnly = {
  get: (R: Realm, self: Platform, property: string) => lookup(R, self, property)[0],
  getAll: (R: Realm, self: Platform, property: string) => lookup(R, self, property),
  has: (R: Realm, self: Platform, property: string) => lookup(R, self, property).length > 0,
  get_size: (R: Realm, self: Platform) => entries(R, self).length,
  pairs: (R: Realm, self: Platform) => entries(R, self),
};

const setValues = (R: Realm, self: Platform, property: string, values: unknown[]): void => {
  const name = propertyName(R, property);
  if (values.length !== 1) {
    throw typeError(R, `'${property}' takes one value.`);
  }
  CSSStyleDeclaration.setProperty(R, styleOf(self), name, textOf(R, name, values[0]), '');
};

const StylePropertyMap = {
  set: (R: Realm, self: Platform, property: string, ...values: unknown[]) => setValues(R, self, property, values),
  append(R: Realm, _: Platform, property: string): void {
    throw typeError(R, `'${property}' is not a list-valued property.`);
  },
  delete(R: Realm, self: Platform, property: string): void {
    CSSStyleDeclaration.removeProperty(R, styleOf(self), propertyName(R, property));
  },
  clear(R: Realm, self: Platform): void {
    CSSStyleDeclaration.set_cssText(R, styleOf(self), '');
  },
};

const styleMap = (R: Realm, iface: number, owner: object, style: () => object): object => {
  return tie(create(R, iface, StylePropertyMapImpl, [{ style }]), owner);
};

const ownerOf = (self: Platform): object => Platform.proxyOf(self);

const ruleMaps = new WeakMap<Platform, object>();

const ElementCSSInlineStyle = {
  get_attributeStyleMap: (R: Realm, self: Platform) =>
    (NodeImpl.extra(self as NodeImpl).attributeStyleMap ??= styleMap(R, IFACE.StylePropertyMap, ownerOf(self), () =>
      inlineStyle(R, self),
    )),
};

const factories = Object.fromEntries(
  UNITS.map((unit) => [unit, (R: Realm, value: number) => unitValue(R, value, unit)]),
);

const parseValue = (R: Realm, property: string, text: string): object => {
  const name = propertyName(R, property);
  return reify(R, textOf(R, name, text));
};

export const typedOMImplementations = {
  CSSStyleValue: {
    toString: (_: Realm, self: Platform) => serialize(valueState(self)),
    static_parse: parseValue,
    static_parseAll: (R: Realm, property: string, text: string) => [parseValue(R, property, text)],
  },
  CSSNumericValue: {
    static_parse(R: Realm, text: string): object {
      const value = numeric(R, text.trim());
      if (value === null) {
        throw new R.intrinsics.SyntaxError(`'${text}' is not a numeric value.`);
      }
      return value;
    },
  },
  CSSUnitValue: {
    construct: (R: Realm, newTarget: AnyConstructor, value: number, unit: string) =>
      unitValue(R, value, unit, newTarget),
    get_value: (_: Realm, self: Platform) => (valueState(self) as { value: number }).value,
    set_value(_: Realm, self: Platform, value: number): void {
      (valueState(self) as { value: number }).value = value;
    },
    get_unit: (_: Realm, self: Platform) => (valueState(self) as { unit: string }).unit,
  },
  CSSKeywordValue: {
    construct(R: Realm, newTarget: AnyConstructor, value: string): object {
      if (value === '') {
        throw typeError(R, 'A keyword cannot be empty.');
      }
      return create(R, IFACE.CSSKeywordValue, CSSStyleValueImpl, [{ kind: 'keyword', value }], newTarget);
    },
    get_value: (_: Realm, self: Platform) => (valueState(self) as { value: string }).value,
    set_value(R: Realm, self: Platform, value: string): void {
      if (value === '') {
        throw typeError(R, 'A keyword cannot be empty.');
      }
      (valueState(self) as { value: string }).value = value;
    },
  },
  StylePropertyMapReadOnly,
  StylePropertyMap,
  CSSStyleRule: {
    get_styleMap(R: Realm, self: Platform): object {
      let map = ruleMaps.get(self);
      if (map === undefined) {
        const rule = ownerOf(self);
        map = styleMap(R, IFACE.StylePropertyMap, rule, () => Reflect.get(rule, 'style') as object);
        ruleMaps.set(self, map);
      }
      return map;
    },
  },
  HTMLElement: ElementCSSInlineStyle,
  SVGElement: ElementCSSInlineStyle,
  MathMLElement: ElementCSSInlineStyle,
  Element: {
    computedStyleMap: (R: Realm, self: Platform) =>
      (NodeImpl.extra(self as NodeImpl).computedStyleMap ??= styleMap(
        R,
        IFACE.StylePropertyMapReadOnly,
        ownerOf(self),
        () => computedStyle(R, ownerOf(self)),
      )),
  },
  CSS: factories,
};
