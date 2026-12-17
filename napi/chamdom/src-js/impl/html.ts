import { IFACE } from '../generated/ids';
import { domException } from '../errors';
import { NamespaceCode, NodeType, binding, elementLocalName, namespaceOf } from '../native';
import { NodeImpl, StateImpl } from '../objects';
import { type Platform, create } from '../platform';
import { ownerDocumentOf, tie } from '../wrap';
import { attributeList, getAttributeValue, removeAttributeValue, setAttributeValue } from './element';
import { blur, containsFocus, focus, isFocusableWithoutScrolling } from './focus';
import { scrollIntoView } from './geometry';
import { hooks } from './hooks';
import { parseURL } from './document';
import { mutations } from './mutations';
import { asciiLowercase, idOfSelf } from './node';
import { parseInteger } from './reflect';
import { syncStates } from './states';
import { assignedSlot } from './shadow';
import { selectPickerOf } from './picker';
import { firstChildOf, kindOf, nextSiblingOf, parentOf, previousSiblingOf } from './tree';
import type { AnyConstructor } from '../types/common';
import type { HtmlBox as Box } from '../types/html';
import type { Realm } from '../types/realm';

const isHTMLName = (id: number, ...names: string[]): boolean =>
  kindOf(id) === NodeType.ELEMENT && namespaceOf(id) === NamespaceCode.HTML && names.includes(elementLocalName(id));

export const isBeingRendered = (id: number): boolean => {
  syncStates(id);
  return binding.isBeingRendered(id);
};

const NO_RENDERED_CHILDREN = new Set([
  'audio',
  'br',
  'camera',
  'canvas',
  'embed',
  'geolocation',
  'iframe',
  'img',
  'input',
  'install',
  'meter',
  'microphone',
  'noscript',
  'object',
  'progress',
  'textarea',
  'usermedia',
  'video',
]);

const SVG_HIDDEN = new Set([
  'clipPath',
  'defs',
  'desc',
  'filter',
  'linearGradient',
  'marker',
  'mask',
  'metadata',
  'pattern',
  'radialGradient',
  'script',
  'style',
  'symbol',
  'title',
]);

const SVG_TEXT = new Set(['a', 'text', 'textPath', 'tspan']);

const TABLE_INTERNAL = new Set([
  'table',
  'inline-table',
  'table-row-group',
  'table-header-group',
  'table-footer-group',
  'table-row',
  'table-column-group',
  'table-column',
]);

const boxOf = (display: string): Box => {
  if (display === 'contents' || display === 'inline' || display.startsWith('ruby')) {
    return 'inline';
  }
  if (display === 'table-cell') {
    return 'cell';
  }
  if (display === 'table-row') {
    return 'row';
  }
  if (display === 'table-caption') {
    return 'block';
  }
  if (display.startsWith('table-')) {
    return 'inline';
  }
  return display.startsWith('inline') ? 'atomic' : 'block';
};

export const firstSummary = (details: number): number => {
  for (let child = firstChildOf(details); child !== 0; child = nextSiblingOf(child)) {
    if (isHTMLName(child, 'summary')) {
      return child;
    }
  }
  return 0;
};

const childRendered = (parent: number, child: number): boolean => {
  if (kindOf(parent) !== NodeType.ELEMENT) {
    return true;
  }
  const name = elementLocalName(parent);
  const namespace = namespaceOf(parent);
  if (namespace === NamespaceCode.SVG) {
    if (name === 'foreignObject') {
      return true;
    }
    if (kindOf(child) !== NodeType.ELEMENT) {
      return SVG_TEXT.has(name);
    }
    return namespaceOf(child) === NamespaceCode.SVG && !SVG_HIDDEN.has(elementLocalName(child));
  }
  if (namespace !== NamespaceCode.HTML) {
    return true;
  }
  if (NO_RENDERED_CHILDREN.has(name)) {
    return false;
  }
  if (name === 'details' && getAttributeValue(parent, 'open') === null) {
    return child === firstSummary(parent);
  }
  return binding.shadowRoot(parent) === 0 || assignedSlot(child) !== 0;
};

const languageOf = (element: number): string | undefined => {
  for (let current = element; current !== 0 && kindOf(current) === NodeType.ELEMENT; current = parentOf(current)) {
    const lang = getAttributeValue(current, 'lang');
    if (lang !== null) {
      try {
        return Intl.getCanonicalLocales(lang)[0];
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
};

const transformText = (text: string, transform: string, element: number): string => {
  switch (transform) {
    case 'uppercase':
      return text.toLocaleUpperCase(languageOf(element));
    case 'lowercase':
      return text.toLocaleLowerCase(languageOf(element));
    case 'capitalize': {
      const lang = languageOf(element);
      return text.replace(
        /(^|[^\p{L}\p{N}])(\p{L})/gu,
        (_, before: string, letter: string) => before + letter.toLocaleUpperCase(lang),
      );
    }
    default:
      return text;
  }
};

const mergeWithNextText = (R: Realm, node: number): void => {
  const next = nextSiblingOf(node);
  if (next !== 0 && kindOf(next) === NodeType.TEXT) {
    mutations.replaceData(R, node, binding.data(node).length, 0, binding.data(next));
    mutations.remove(R, next);
  }
};

const innerText = (id: number): string => {
  let select = false;
  let option = false;
  for (let child = id, parent = parentOf(id); ; child = parent, parent = parentOf(parent)) {
    option ||= isHTMLName(child, 'option');
    if (isHTMLName(child, 'select')) {
      select = true;
    }
    if (parent === 0 || kindOf(parent) !== NodeType.ELEMENT) {
      break;
    }
    if (
      !childRendered(parent, child) ||
      (isHTMLName(parent, 'select') && !isHTMLName(child, 'option', 'optgroup', 'hr') && selectPickerOf(parent) === 0)
    ) {
      return binding.textContent(id) ?? '';
    }
  }
  if (!isBeingRendered(id)) {
    return binding.textContent(id) ?? '';
  }
  const items: (string | number)[] = [];
  const displays = new Map<number, string>();
  const lastRows = new Map<number, number>();
  let lineStart = true;
  let pending: boolean | null = null;
  const display = (element: number): string => {
    let value = displays.get(element);
    if (value === undefined) {
      value = binding.computedValue(element, 'display') ?? 'inline';
      displays.set(element, value);
    }
    return value;
  };
  const space = (visible: boolean): void => {
    if (!lineStart && pending === null) {
      pending = visible;
    }
  };
  const content = (text: string, visible: boolean): void => {
    if (pending === true) {
      items.push(' ');
    }
    pending = null;
    lineStart = false;
    if (visible && text !== '') {
      items.push(text);
    }
  };
  const lineBreak = (item: string | number, visible: boolean): void => {
    pending = null;
    lineStart = true;
    if (visible) {
      items.push(item);
    }
  };
  const isLastCell = (cell: number): boolean => {
    for (let next = nextSiblingOf(cell); next !== 0; next = nextSiblingOf(next)) {
      if (kindOf(next) === NodeType.ELEMENT && display(next) === 'table-cell') {
        return false;
      }
    }
    return true;
  };
  const lastRowOf = (container: number): number => {
    let last = 0;
    const visit = (node: number): void => {
      for (let child = firstChildOf(node); child !== 0; child = nextSiblingOf(child)) {
        if (kindOf(child) !== NodeType.ELEMENT) {
          continue;
        }
        const value = display(child);
        if (value === 'table-row') {
          last = child;
        } else if (value !== 'none' && value !== 'table-cell' && value !== 'table' && value !== 'inline-table') {
          visit(child);
        }
      }
    };
    visit(container);
    return last;
  };
  const isLastRow = (row: number): boolean => {
    let table = parentOf(row);
    while (kindOf(table) === NodeType.ELEMENT && display(table) !== 'table' && display(table) !== 'inline-table') {
      table = parentOf(table);
    }
    if (kindOf(table) !== NodeType.ELEMENT) {
      table = parentOf(row);
    }
    let last = lastRows.get(table);
    if (last === undefined) {
      last = lastRowOf(table);
      lastRows.set(table, last);
    }
    return last === row;
  };
  const text = (data: string, parent: number, style: { visible: boolean; collapse: string; transform: string }) => {
    if (TABLE_INTERNAL.has(display(parent)) && /^[ \t\n\r\f]*$/.test(data)) {
      return;
    }
    const { collapse, visible } = style;
    const collapsible = collapse === 'collapse' || collapse === 'preserve-breaks';
    const pattern =
      collapse === 'collapse' ? /([ \t\n\r]+)/ : collapse === 'preserve-breaks' ? /(\n|[ \t\r]+)/ : /(\n)/;
    for (const piece of data.split(pattern)) {
      if (piece === '') {
        continue;
      }
      if (piece === '\n' && collapse !== 'collapse') {
        lineBreak('\n', visible);
      } else if (collapsible && ' \t\n\r'.includes(piece[0])) {
        space(visible);
      } else {
        content(transformText(piece, style.transform, parent), visible);
      }
    }
  };
  const nested = (visible: boolean, breaks: number, body: () => void): void => {
    content('', visible);
    if (visible && breaks > 0) {
      items.push(breaks);
    }
    lineStart = true;
    pending = null;
    body();
    pending = null;
    if (visible && breaks > 0) {
      items.push(breaks);
    }
    lineStart = false;
  };
  const walk = (parent: number, inSelect: boolean, inOption: boolean): void => {
    let style: { visible: boolean; collapse: string; transform: string } | undefined;
    for (let child = firstChildOf(parent); child !== 0; child = nextSiblingOf(child)) {
      if (!childRendered(parent, child)) {
        continue;
      }
      const kind = kindOf(child);
      if (kind === NodeType.TEXT && (!inSelect || inOption)) {
        style ??= {
          visible: binding.computedValue(parent, 'visibility') === 'visible',
          collapse: binding.computedValue(parent, 'white-space-collapse') ?? 'collapse',
          transform: binding.computedValue(parent, 'text-transform') ?? 'none',
        };
        text(binding.data(child), parent, style);
      } else if (kind === NodeType.ELEMENT) {
        element(child, inSelect, inOption);
      }
    }
  };
  const element = (node: number, inSelect: boolean, inOption: boolean): void => {
    const namespace = namespaceOf(node);
    const name = elementLocalName(node);
    const inSVG = namespace === NamespaceCode.SVG && namespaceOf(parentOf(node)) === NamespaceCode.SVG;
    const value = display(node);
    if (value === 'none' && !inSVG) {
      return;
    }
    const visible = binding.computedValue(node, 'visibility') === 'visible';
    let box = boxOf(value);
    let descend = true;
    if (inSVG) {
      box = name === 'foreignObject' ? 'atomic' : 'inline';
    } else if (namespace === NamespaceCode.SVG) {
      box = box === 'block' ? 'block' : 'atomic';
    } else if (namespace === NamespaceCode.HTML) {
      if (name === 'br') {
        lineBreak('\n', visible);
        return;
      }
      if (name === 'select') {
        walk(node, true, false);
        return;
      }
      if (name === 'option' || name === 'optgroup') {
        box = 'block';
        inOption ||= name === 'option';
      } else if (NO_RENDERED_CHILDREN.has(name)) {
        box = box === 'inline' || box === 'atomic' ? 'atomic' : 'block';
        descend = false;
      }
    }
    const breaks = namespace === NamespaceCode.HTML && name === 'p' ? 2 : box === 'block' ? 1 : 0;
    const body = (): void => {
      if (descend) {
        walk(node, inSelect, inOption);
      }
    };
    switch (box) {
      case 'block':
        lineBreak(breaks, visible);
        body();
        lineBreak(breaks, visible);
        break;
      case 'atomic':
        nested(visible, breaks, body);
        break;
      case 'cell':
        lineStart = true;
        pending = null;
        body();
        lineBreak('\t', visible && !isLastCell(node));
        break;
      case 'row':
        body();
        lineBreak('\n', visible && !isLastRow(node));
        break;
      default:
        if (visible && breaks > 0) {
          items.push(breaks);
        }
        body();
        if (visible && breaks > 0) {
          items.push(breaks);
        }
    }
  };
  walk(id, select, option);
  let result = '';
  let breaks = 0;
  for (const item of items) {
    if (typeof item === 'number') {
      breaks = Math.max(breaks, item);
    } else if (item !== '') {
      if (result !== '' && breaks > 0) {
        result += '\n'.repeat(breaks);
      }
      breaks = 0;
      result += item;
    }
  }
  return result;
};

const setInnerText = (R: Realm, id: number, value: string): void => {
  const document = ownerDocumentOf(id);
  const fragment = binding.createDocumentFragment(document);
  const lines = value.split(/\r\n|\r|\n/);
  lines.forEach((line, index) => {
    if (line !== '') {
      mutations.append(R, binding.createText(document, line), fragment);
    }
    if (index < lines.length - 1) {
      mutations.append(R, binding.createElement(document, 'br'), fragment);
    }
  });
  mutations.replaceAll(R, fragment, id);
};

const toDatasetName = (name: string): string =>
  name.slice(5).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());

class DOMStringMapImpl extends StateImpl<{ element: number }> {}

const mapElement = (self: Platform): number => StateImpl.state(self as DOMStringMapImpl).element;

const toAttributeName = (R: Realm, name: string, validate: boolean): string => {
  if (validate && /-[a-z]/.test(name)) {
    throw domException(R, 'SyntaxError', `'${name}' is not a valid dataset name.`);
  }
  const attribute = `data-${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
  if (validate && !binding.isValidAttributeLocalName(attribute)) {
    throw domException(R, 'InvalidCharacterError', `'${attribute}' is not a valid attribute name.`);
  }
  return attribute;
};

export const DOMStringMap = {
  supportedPropertyNames(_: Realm, self: Platform): string[] {
    const names: string[] = [];
    for (const attribute of attributeList(mapElement(self))) {
      if (
        attribute.namespace === null &&
        attribute.localName.startsWith('data-') &&
        !/[A-Z]/.test(attribute.localName)
      ) {
        names.push(toDatasetName(attribute.localName));
      }
    }
    return names;
  },
  namedGetter: (R: Realm, self: Platform, name: string) =>
    getAttributeValue(mapElement(self), toAttributeName(R, name, false)),
  namedSetter(R: Realm, self: Platform, name: string, value: string): void {
    setAttributeValue(R, mapElement(self), toAttributeName(R, name, true), value);
  },
  namedDeleter(R: Realm, self: Platform, name: string): void {
    removeAttributeValue(R, mapElement(self), toAttributeName(R, name, false));
  },
};

const DIR_VALUES = ['ltr', 'rtl', 'auto'];

export const HTMLElement = {
  htmlConstructor: (R: Realm, newTarget: AnyConstructor, iface: number) => hooks.htmlConstructor(R, newTarget, iface),
  get_dir(_: Realm, self: Platform): string {
    const value = asciiLowercase(getAttributeValue(idOfSelf(self), 'dir') ?? '');
    return DIR_VALUES.includes(value) ? value : '';
  },
  set_dir: (R: Realm, self: Platform, value: string) => setAttributeValue(R, idOfSelf(self), 'dir', value),
  get_accessKeyLabel(_: Realm, self: Platform): string {
    const key = getAttributeValue(idOfSelf(self), 'accesskey') ?? '';
    return Array.from(key).length === 1 && !/[\t\n\f\r ]/.test(key) ? `Alt+${key.toUpperCase()}` : '';
  },
  get_hidden(_: Realm, self: Platform): boolean | string {
    const value = getAttributeValue(idOfSelf(self), 'hidden');
    if (value === null) {
      return false;
    }
    return asciiLowercase(value) === 'until-found' ? 'until-found' : true;
  },
  set_hidden(R: Realm, self: Platform, value: unknown): void {
    const id = idOfSelf(self);
    if (typeof value === 'string' && asciiLowercase(value) === 'until-found') {
      setAttributeValue(R, id, 'hidden', 'until-found');
    } else if (value === false || value === null || value === '' || value === 0 || Number.isNaN(value)) {
      removeAttributeValue(R, id, 'hidden');
    } else {
      setAttributeValue(R, id, 'hidden', '');
    }
  },
  get_translate(_: Realm, self: Platform): boolean {
    for (let current = idOfSelf(self); current !== 0; current = parentOf(current)) {
      if (kindOf(current) !== NodeType.ELEMENT) {
        break;
      }
      const value = getAttributeValue(current, 'translate');
      if (value !== null) {
        const lowered = asciiLowercase(value);
        if (lowered === '' || lowered === 'yes') {
          return true;
        }
        if (lowered === 'no') {
          return false;
        }
      }
    }
    return true;
  },
  set_translate: (R: Realm, self: Platform, value: boolean) =>
    setAttributeValue(R, idOfSelf(self), 'translate', value ? 'yes' : 'no'),
  get_draggable(_: Realm, self: Platform): boolean {
    const id = idOfSelf(self);
    const value = asciiLowercase(getAttributeValue(id, 'draggable') ?? '');
    if (value === 'true') {
      return true;
    }
    if (value === 'false') {
      return false;
    }
    return isHTMLName(id, 'img') || (isHTMLName(id, 'a') && getAttributeValue(id, 'href') !== null);
  },
  set_draggable: (R: Realm, self: Platform, value: boolean) =>
    setAttributeValue(R, idOfSelf(self), 'draggable', `${value}`),
  get_spellcheck(_: Realm, self: Platform): boolean {
    for (
      let current = idOfSelf(self);
      current !== 0 && kindOf(current) === NodeType.ELEMENT;
      current = parentOf(current)
    ) {
      const value = getAttributeValue(current, 'spellcheck');
      if (value !== null) {
        const lowered = asciiLowercase(value);
        if (lowered === '' || lowered === 'true') {
          return true;
        }
        if (lowered === 'false') {
          return false;
        }
      }
    }
    return true;
  },
  set_spellcheck: (R: Realm, self: Platform, value: boolean) =>
    setAttributeValue(R, idOfSelf(self), 'spellcheck', `${value}`),
  get_innerText: (_: Realm, self: Platform) => innerText(idOfSelf(self)),
  set_innerText: (R: Realm, self: Platform, value: string) => setInnerText(R, idOfSelf(self), value),
  get_outerText: (_: Realm, self: Platform) => innerText(idOfSelf(self)),
  set_outerText(R: Realm, self: Platform, value: string): void {
    const id = idOfSelf(self);
    const parent = parentOf(id);
    if (parent === 0) {
      throw domException(R, 'NoModificationAllowedError', 'The element has no parent.');
    }
    const document = ownerDocumentOf(id);
    const wrapper = binding.createDocumentFragment(document);
    const lines = value.split(/\r\n|\r|\n/);
    lines.forEach((line, index) => {
      if (line !== '') {
        mutations.append(R, binding.createText(document, line), wrapper);
      }
      if (index < lines.length - 1) {
        mutations.append(R, binding.createElement(document, 'br'), wrapper);
      }
    });
    if (firstChildOf(wrapper) === 0) {
      mutations.append(R, binding.createText(document, ''), wrapper);
    }
    const next = nextSiblingOf(id);
    const previous = previousSiblingOf(id);
    mutations.replace(R, id, wrapper, parent);
    if (next !== 0 && kindOf(previousSiblingOf(next)) === NodeType.TEXT) {
      mergeWithNextText(R, previousSiblingOf(next));
    }
    if (previous !== 0 && kindOf(previous) === NodeType.TEXT) {
      mergeWithNextText(R, previous);
    }
  },
  click(R: Realm, self: Platform): void {
    hooks.click(R, idOfSelf(self));
  },
  get_dataset: (R: Realm, self: Platform): object => {
    const extra = NodeImpl.extra(self as NodeImpl);
    return (extra.dataset ??= tie(
      create(R, IFACE.DOMStringMap, DOMStringMapImpl, [{ element: idOfSelf(self) }]),
      self,
    ));
  },
  get_tabIndex: (_: Realm, self: Platform): number => {
    const id = idOfSelf(self);
    const value = getAttributeValue(id, 'tabindex');
    const parsed = value === null ? null : parseInteger(value);
    if (parsed !== null && parsed >= -2147483648 && parsed <= 2147483647) {
      return parsed;
    }
    return (isFocusableWithoutScrolling(id) && !isHTMLName(id, 'dialog')) ||
      isHTMLName(id, 'a', 'area', 'button', 'frame', 'iframe', 'input', 'object', 'select', 'textarea', 'summary')
      ? 0
      : -1;
  },
  focus: (R: Realm, self: Platform, options: unknown): void => {
    const id = idOfSelf(self);
    const updated = focus(R, id, options);
    if (
      updated &&
      (options as { preventScroll?: boolean } | null | undefined)?.preventScroll !== true &&
      containsFocus(id)
    ) {
      scrollIntoView(R, id, { block: 'center-if-needed', inline: 'center-if-needed' });
    }
  },
  blur: (R: Realm, self: Platform): void => {
    blur(R, idOfSelf(self));
  },
  get_contentEditable(_: Realm, self: Platform): string {
    const value = getAttributeValue(idOfSelf(self), 'contenteditable');
    if (value === null) {
      return 'inherit';
    }
    const lowered = asciiLowercase(value);
    if (lowered === '' || lowered === 'true') {
      return 'true';
    }
    if (lowered === 'false' || lowered === 'plaintext-only') {
      return lowered;
    }
    return 'inherit';
  },
  set_contentEditable(R: Realm, self: Platform, value: string): void {
    const id = idOfSelf(self);
    const lowered = asciiLowercase(value);
    if (lowered === 'inherit') {
      removeAttributeValue(R, id, 'contenteditable');
    } else if (lowered === 'true' || lowered === 'false' || lowered === 'plaintext-only') {
      setAttributeValue(R, id, 'contenteditable', lowered);
    } else {
      throw domException(R, 'SyntaxError', `'${value}' is not a valid contentEditable value.`);
    }
  },
  get_isContentEditable: (_: Realm, self: Platform) => isEditingHost(idOfSelf(self)),
  get_autofocus: (_: Realm, self: Platform) => getAttributeValue(idOfSelf(self), 'autofocus') !== null,
};

export const contentEditable = (id: number): boolean | undefined => {
  const value = getAttributeValue(id, 'contenteditable');
  if (value === null) {
    return undefined;
  }
  const lowered = asciiLowercase(value);
  if (lowered === '' || lowered === 'true' || lowered === 'plaintext-only') {
    return true;
  }
  return lowered === 'false' ? false : undefined;
};

export const isEditingHost = (id: number): boolean => {
  for (let current = id; current !== 0 && kindOf(current) === NodeType.ELEMENT; current = parentOf(current)) {
    const editable = contentEditable(current);
    if (editable !== undefined) {
      return editable;
    }
  }
  return hooks.designMode(ownerDocumentOf(id));
};

const hyperlinkURL = (id: number): URL | null => {
  const href = getAttributeValue(id, 'href');
  if (href === null) {
    return null;
  }
  return parseURL(ownerDocumentOf(id), href);
};

const urlGetter =
  (
    part:
      | 'origin'
      | 'protocol'
      | 'username'
      | 'password'
      | 'host'
      | 'hostname'
      | 'port'
      | 'pathname'
      | 'search'
      | 'hash',
  ) =>
  (_: Realm, self: Platform): string => {
    const url = hyperlinkURL(idOfSelf(self));
    if (url === null) {
      return part === 'protocol' ? ':' : '';
    }
    if (part === 'search' || part === 'hash') {
      return url[part].length <= 1 ? '' : url[part];
    }
    return url[part];
  };

const urlSetter =
  (part: 'protocol' | 'username' | 'password' | 'host' | 'hostname' | 'port' | 'pathname' | 'search' | 'hash') =>
  (R: Realm, self: Platform, value: string): void => {
    const id = idOfSelf(self);
    const url = hyperlinkURL(id);
    if (url === null) {
      return;
    }
    url[part] = value;
    setAttributeValue(R, id, 'href', url.href);
  };

export const HyperlinkElementUtils = {
  get_href(_: Realm, self: Platform): string {
    const id = idOfSelf(self);
    const href = getAttributeValue(id, 'href');
    if (href === null) {
      return '';
    }
    return parseURL(ownerDocumentOf(id), href)?.href ?? href;
  },
  get_origin: urlGetter('origin'),
  get_protocol: urlGetter('protocol'),
  set_protocol: urlSetter('protocol'),
  get_username: urlGetter('username'),
  set_username: urlSetter('username'),
  get_password: urlGetter('password'),
  set_password: urlSetter('password'),
  get_host: urlGetter('host'),
  set_host: urlSetter('host'),
  get_hostname: urlGetter('hostname'),
  set_hostname: urlSetter('hostname'),
  get_port: urlGetter('port'),
  set_port: urlSetter('port'),
  get_pathname: urlGetter('pathname'),
  set_pathname: urlSetter('pathname'),
  get_search: urlGetter('search'),
  set_search: urlSetter('search'),
  get_hash: urlGetter('hash'),
  set_hash: urlSetter('hash'),
};

export { isHTMLName };
