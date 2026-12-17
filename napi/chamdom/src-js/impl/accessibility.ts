import { NamespaceCode, NodeType, binding, elementLocalName, namespaceOf } from '../native';
import { nodeId } from '../wrap';
import { attrAssociatedElements } from './aria';
import { getAttributeValue, splitOnWhitespace } from './element';
import { internalsElements, internalsValue } from './element-internals';
import { isFocusable } from './focus';
import { inputType } from './input-types';
import { inputValue, labelsOf, textareaValue } from './forms';
import { isBeingRendered } from './html';
import { asciiLowercase } from './node';
import { popoverType } from './popover';
import { findSlottables, hasShadowRoots, isSlot, refreshSlots, resolveReferenceTarget } from './shadow';
import { childrenOf, kindOf, parentOrHost } from './tree';
import type { AccessibilityTraversal as Traversal } from '../types/html';

const ROLES = new Set([
  'alert',
  'alertdialog',
  'application',
  'article',
  'banner',
  'blockquote',
  'button',
  'caption',
  'cell',
  'checkbox',
  'code',
  'columnheader',
  'combobox',
  'comment',
  'complementary',
  'contentinfo',
  'definition',
  'deletion',
  'dialog',
  'directory',
  'document',
  'emphasis',
  'feed',
  'figure',
  'form',
  'generic',
  'graphics-document',
  'graphics-object',
  'graphics-symbol',
  'grid',
  'gridcell',
  'group',
  'heading',
  'image',
  'img',
  'insertion',
  'link',
  'list',
  'listbox',
  'listitem',
  'log',
  'main',
  'mark',
  'marquee',
  'math',
  'menu',
  'menubar',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'meter',
  'navigation',
  'none',
  'note',
  'option',
  'paragraph',
  'presentation',
  'progressbar',
  'radio',
  'radiogroup',
  'region',
  'row',
  'rowgroup',
  'rowheader',
  'scrollbar',
  'search',
  'searchbox',
  'sectionfooter',
  'sectionheader',
  'separator',
  'slider',
  'spinbutton',
  'status',
  'strong',
  'subscript',
  'suggestion',
  'superscript',
  'switch',
  'tab',
  'table',
  'tablist',
  'tabpanel',
  'term',
  'textbox',
  'time',
  'timer',
  'toolbar',
  'tooltip',
  'tree',
  'treegrid',
  'treeitem',
]);

const SYNONYMS: Record<string, string> = { presentation: 'none', img: 'image', directory: 'list' };

const GLOBAL_STATES = [
  'aria-atomic',
  'aria-busy',
  'aria-controls',
  'aria-current',
  'aria-describedby',
  'aria-description',
  'aria-details',
  'aria-disabled',
  'aria-flowto',
  'aria-haspopup',
  'aria-invalid',
  'aria-keyshortcuts',
  'aria-label',
  'aria-labelledby',
  'aria-live',
  'aria-owns',
  'aria-relevant',
  'aria-roledescription',
];

const IMPLICIT: Record<string, string> = {
  address: 'group',
  article: 'article',
  blockquote: 'blockquote',
  button: 'button',
  caption: 'caption',
  code: 'code',
  datalist: 'listbox',
  dd: 'definition',
  del: 'deletion',
  details: 'group',
  dfn: 'term',
  dialog: 'dialog',
  dt: 'term',
  em: 'emphasis',
  fieldset: 'group',
  figure: 'figure',
  form: 'form',
  geolocation: 'button',
  h1: 'heading',
  h2: 'heading',
  h3: 'heading',
  h4: 'heading',
  h5: 'heading',
  h6: 'heading',
  hgroup: 'group',
  hr: 'separator',
  ins: 'insertion',
  install: 'button',
  main: 'main',
  mark: 'mark',
  math: 'math',
  menu: 'list',
  meter: 'meter',
  nav: 'navigation',
  ol: 'list',
  optgroup: 'group',
  option: 'option',
  output: 'status',
  p: 'paragraph',
  progress: 'progressbar',
  search: 'search',
  strong: 'strong',
  sub: 'subscript',
  sup: 'superscript',
  table: 'table',
  tbody: 'rowgroup',
  textarea: 'textbox',
  tfoot: 'rowgroup',
  thead: 'rowgroup',
  time: 'time',
  tr: 'row',
  ul: 'list',
  usermedia: 'button',
};

const INPUT_ROLES: Record<string, string> = {
  button: 'button',
  checkbox: 'checkbox',
  email: 'textbox',
  image: 'button',
  number: 'spinbutton',
  radio: 'radio',
  range: 'slider',
  reset: 'button',
  search: 'searchbox',
  submit: 'button',
  tel: 'textbox',
  text: 'textbox',
  url: 'textbox',
};

const SECTIONING = ['article', 'aside', 'main', 'nav', 'section'];
const SECTIONING_ROLES = ['article', 'complementary', 'main', 'navigation', 'region'];

const NAME_FROM_CONTENT = new Set([
  'button',
  'cell',
  'checkbox',
  'columnheader',
  'gridcell',
  'heading',
  'link',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'radio',
  'row',
  'rowheader',
  'sectionfooter',
  'sectionheader',
  'switch',
  'tab',
  'tooltip',
  'treeitem',
]);

const isHTML = (id: number, ...names: string[]): boolean =>
  kindOf(id) === NodeType.ELEMENT && namespaceOf(id) === NamespaceCode.HTML && names.includes(elementLocalName(id));

const hasAttribute = (id: number, name: string): boolean => getAttributeValue(id, name) !== null;

const ancestorElements = (id: number): number[] => {
  const result: number[] = [];
  for (let node = parentOrHost(id); node !== 0 && kindOf(node) === NodeType.ELEMENT; node = parentOrHost(node)) {
    result.push(node);
  }
  return result;
};

const explicitRole = (value: string | null): string | null => {
  for (const token of splitOnWhitespace(asciiLowercase(value ?? ''))) {
    if (ROLES.has(token)) {
      return SYNONYMS[token] ?? token;
    }
  }
  return null;
};

const hasExplicitName = (id: number): boolean =>
  hasAttribute(id, 'aria-label') || hasAttribute(id, 'aria-labelledby') || hasAttribute(id, 'title');

const inSectioningContent = (id: number): boolean =>
  ancestorElements(id).some(
    (ancestor) =>
      isHTML(ancestor, ...SECTIONING) ||
      SECTIONING_ROLES.includes(explicitRole(getAttributeValue(ancestor, 'role')) ?? ''),
  );

const implicitRole = (id: number): string => {
  if (namespaceOf(id) !== NamespaceCode.HTML) {
    return 'generic';
  }
  const name = elementLocalName(id);
  switch (name) {
    case 'a':
    case 'area':
      return hasAttribute(id, 'href') ? 'link' : 'generic';
    case 'aside':
      return inSectioningContent(id) && !hasExplicitName(id) ? 'generic' : 'complementary';
    case 'footer':
      return inSectioningContent(id) ? 'sectionfooter' : 'contentinfo';
    case 'header':
      return inSectioningContent(id) ? 'sectionheader' : 'banner';
    case 'img':
      return getAttributeValue(id, 'alt') === '' && !hasExplicitName(id) ? 'none' : 'image';
    case 'input': {
      const type = inputType(id);
      const role = INPUT_ROLES[type] ?? 'generic';
      return (role === 'textbox' || role === 'searchbox') && hasAttribute(id, 'list') ? 'combobox' : role;
    }
    case 'li':
      return isHTML(parentOrHost(id), 'ol', 'ul', 'menu') ? 'listitem' : 'generic';
    case 'section':
      return hasExplicitName(id) ? 'region' : 'generic';
    case 'select': {
      const size = Number.parseInt(getAttributeValue(id, 'size') ?? '', 10);
      return hasAttribute(id, 'multiple') || size > 1 ? 'listbox' : 'combobox';
    }
    case 'td': {
      const table = ancestorElements(id).find((ancestor) => isHTML(ancestor, 'table'));
      const role = table === undefined ? null : explicitRole(getAttributeValue(table, 'role'));
      return role === 'grid' || role === 'treegrid' ? 'gridcell' : 'cell';
    }
    case 'th': {
      const scope = asciiLowercase(getAttributeValue(id, 'scope') ?? '');
      return scope === 'row' || scope === 'rowgroup' ? 'rowheader' : 'columnheader';
    }
    default:
      return IMPLICIT[name] ?? 'generic';
  }
};

const roleOf = (id: number): string => {
  let role = explicitRole(getAttributeValue(id, 'role')) ?? explicitRole(internalsValue(id, 'role'));
  if (role === 'none' && (isFocusable(id) || GLOBAL_STATES.some((name) => hasAttribute(id, name)))) {
    role = null;
  }
  role ??= implicitRole(id);
  return role === 'generic' && popoverType(id) !== null ? 'group' : role;
};

const isHidden = (id: number): boolean => {
  if (!isBeingRendered(id) || binding.computedValue(id, 'visibility') !== 'visible') {
    return true;
  }
  return [id, ...ancestorElements(id)].some(
    (element) => asciiLowercase(getAttributeValue(element, 'aria-hidden') ?? '') === 'true',
  );
};

const labelledBy = (id: number): number[] =>
  (attrAssociatedElements(id, 'aria-labelledby') ?? internalsElements(id, 'ariaLabelledByElements') ?? [])
    .map(resolveReferenceTarget)
    .filter((target) => target !== 0);

const ariaLabel = (id: number): string | null => {
  const value = getAttributeValue(id, 'aria-label') ?? internalsValue(id, 'ariaLabel');
  return value === null || value.trim() === '' ? null : value;
};

const flatChildren = (id: number): number[] => {
  const shadow = binding.shadowRoot(id);
  if (shadow !== 0) {
    return [...childrenOf(shadow)];
  }
  const assigned = isSlot(id) ? findSlottables(id) : [];
  return assigned.length > 0 ? assigned : [...childrenOf(id)];
};

const isBlock = (id: number): boolean => {
  if (kindOf(id) !== NodeType.ELEMENT) {
    return false;
  }
  const display = binding.computedValue(id, 'display') ?? 'inline';
  return !display.startsWith('inline') && display !== 'contents' && display !== 'none';
};

const nameFromContent = (id: number, traversal: Traversal): string => {
  let text = '';
  for (const child of flatChildren(id)) {
    const result = textAlternative(child, traversal, true);
    text += isBlock(child) ? ` ${result} ` : result;
  }
  return text;
};

const firstChild = (id: number, name: string): number => [...childrenOf(id)].find((child) => isHTML(child, name)) ?? 0;

const embeddedValue = (id: number, role: string): string | null => {
  if (role === 'textbox' || role === 'searchbox') {
    return isHTML(id, 'textarea') ? textareaValue(id) : isHTML(id, 'input') ? inputValue(id) : null;
  }
  if (['slider', 'spinbutton', 'progressbar', 'meter', 'scrollbar'].includes(role)) {
    return (
      getAttributeValue(id, 'aria-valuetext') ??
      getAttributeValue(id, 'aria-valuenow') ??
      (isHTML(id, 'input') ? inputValue(id) : null)
    );
  }
  return null;
};

const nativeName = (id: number, traversal: Traversal): string => {
  if (namespaceOf(id) !== NamespaceCode.HTML) {
    return '';
  }
  const labels = labelsOf(id);
  if (labels.length > 0) {
    return labels
      .map((label) =>
        textAlternative(label, { stack: traversal.stack, labelledBy: false, hidden: isHidden(label) }, true),
      )
      .join(' ');
  }
  const child = (name: string): string => {
    const found = firstChild(id, name);
    return found === 0 ? '' : textAlternative(found, traversal, true);
  };
  switch (elementLocalName(id)) {
    case 'input': {
      const type = inputType(id);
      if (type === 'image') {
        return getAttributeValue(id, 'alt') ?? getAttributeValue(id, 'value') ?? '';
      }
      if (type === 'button' || type === 'submit' || type === 'reset') {
        return getAttributeValue(id, 'value') ?? (type === 'submit' ? 'Submit' : type === 'reset' ? 'Reset' : '');
      }
      return '';
    }
    case 'img':
    case 'area':
      return getAttributeValue(id, 'alt') ?? '';
    case 'fieldset':
      return child('legend');
    case 'table':
      return child('caption');
    case 'figure':
      return child('figcaption');
    case 'optgroup':
      return getAttributeValue(id, 'label') ?? '';
    default:
      return '';
  }
};

const tooltip = (id: number): string => {
  const title = getAttributeValue(id, 'title');
  if (title !== null || !isHTML(id, 'input', 'textarea')) {
    return title ?? '';
  }
  return getAttributeValue(id, 'placeholder') ?? '';
};

const textAlternative = (id: number, traversal: Traversal, recursion: boolean): string => {
  if (kindOf(id) === NodeType.TEXT) {
    return binding.data(id);
  }
  if (kindOf(id) !== NodeType.ELEMENT || traversal.stack.has(id) || (!traversal.hidden && isHidden(id))) {
    return '';
  }
  traversal.stack.add(id);
  try {
    if (!traversal.labelledBy) {
      const references = labelledBy(id);
      if (references.length > 0) {
        return references
          .map((reference) =>
            textAlternative(
              reference,
              { stack: traversal.stack, labelledBy: true, hidden: traversal.hidden || isHidden(reference) },
              true,
            ),
          )
          .join(' ');
      }
    }
    const role = roleOf(id);
    if (recursion) {
      const value = embeddedValue(id, role);
      if (value !== null) {
        return value;
      }
    }
    const label = ariaLabel(id);
    if (label !== null) {
      return label;
    }
    if (role !== 'none') {
      const native = nativeName(id, traversal);
      if (native.trim() !== '') {
        return native;
      }
    }
    if (recursion || traversal.labelledBy || NAME_FROM_CONTENT.has(role)) {
      const content = nameFromContent(id, traversal);
      if (content.trim() !== '') {
        return content;
      }
    }
    return tooltip(id);
  } finally {
    traversal.stack.delete(id);
  }
};

export const computedRole = (element: object): string => {
  const id = nodeId(element);
  return isBeingRendered(id) ? roleOf(id) : 'none';
};

export const computedLabel = (element: object): string => {
  if (hasShadowRoots()) {
    refreshSlots();
  }
  return textAlternative(nodeId(element), { stack: new Set(), labelledBy: false, hidden: false }, false)
    .replace(/[\t\n\f\r ]+/g, ' ')
    .trim();
};
