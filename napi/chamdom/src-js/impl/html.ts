import { IFACE } from '../generated/ids.ts'
import { domException } from '../errors.ts'
import { ELEMENT_NODE, NS_HTML, TEXT_NODE, binding, elementLocalName, namespaceOf } from '../native.ts'
import { NodeImpl, StateImpl } from '../objects.ts'
import { type Platform, create } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { ownerDocumentOf, tie } from '../wrap.ts'
import { attributeList, getAttributeValue, removeAttributeValue, setAttributeValue } from './element.ts'
import { blur, focus, isFocusable } from './focus.ts'
import { hooks } from './hooks.ts'
import { parseURL } from './document.ts'
import { mutations } from './mutations.ts'
import { asciiLowercase, idOfSelf } from './node.ts'
import { childrenOf, firstChildOf, kindOf, parentOf } from './tree.ts'

const isHTMLName = (id: number, ...names: string[]): boolean =>
  kindOf(id) === ELEMENT_NODE && namespaceOf(id) === NS_HTML && names.includes(elementLocalName(id))

const BLOCK = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'body',
  'center',
  'dd',
  'details',
  'dialog',
  'dir',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'hr',
  'html',
  'legend',
  'li',
  'listing',
  'main',
  'menu',
  'nav',
  'ol',
  'optgroup',
  'option',
  'pre',
  'search',
  'section',
  'summary',
  'table',
  'ul',
  'xmp',
  'caption',
  'tr',
])

const HIDDEN = new Set([
  'area',
  'base',
  'basefont',
  'datalist',
  'head',
  'link',
  'meta',
  'noembed',
  'noframes',
  'param',
  'rp',
  'script',
  'style',
  'template',
  'title',
])

const isRendered = (id: number): boolean => {
  if (namespaceOf(id) === NS_HTML && HIDDEN.has(elementLocalName(id))) {
    return false
  }
  if (getAttributeValue(id, 'hidden') !== null) {
    return false
  }
  return !/(^|;)\s*display\s*:\s*none\s*(!important\s*)?(;|$)/i.test(getAttributeValue(id, 'style') ?? '')
}

export function isBeingRendered(id: number): boolean {
  for (let current = id; current !== 0; current = parentOf(current)) {
    if (kindOf(current) === ELEMENT_NODE && !isRendered(current)) {
      return false
    }
  }
  return true
}

function innerText(id: number): string {
  if (!isBeingRendered(id)) {
    return binding.textContent(id) ?? ''
  }
  const items: (string | number)[] = []
  const collect = (node: number, preformatted: boolean): void => {
    for (const child of childrenOf(node)) {
      const kind = kindOf(child)
      if (kind === TEXT_NODE) {
        const data = binding.data(child)
        items.push(preformatted ? data : data.replace(/[\t\n\f\r ]+/g, ' '))
        continue
      }
      if (kind !== ELEMENT_NODE || !isRendered(child)) {
        continue
      }
      const name = namespaceOf(child) === NS_HTML ? elementLocalName(child) : ''
      if (name === 'br') {
        items.push('\n')
        continue
      }
      const pre = preformatted || name === 'pre' || name === 'textarea' || name === 'listing' || name === 'xmp'
      if (name === 'td' || name === 'th') {
        if (items.length > 0 && parentOf(child) !== 0 && child !== firstElement(parentOf(child))) {
          items.push('\t')
        }
        collect(child, pre)
        continue
      }
      const breaks = name === 'p' ? 2 : BLOCK.has(name) ? 1 : 0
      if (breaks > 0) {
        items.push(breaks)
      }
      if (
        name === 'select' ||
        name === 'textarea' ||
        name === 'input' ||
        name === 'img' ||
        name === 'video' ||
        name === 'audio' ||
        name === 'canvas'
      ) {
        if (breaks > 0) {
          items.push(breaks)
        }
        continue
      }
      collect(child, pre)
      if (breaks > 0) {
        items.push(breaks)
      }
    }
  }
  collect(id, isHTMLName(id, 'pre', 'textarea'))
  let text = ''
  let pending = 0
  for (const item of items) {
    if (typeof item === 'number') {
      pending = Math.max(pending, item)
      continue
    }
    if (item === '') {
      continue
    }
    if (pending > 0 && text !== '') {
      text = text.replace(/ +$/, '') + '\n'.repeat(pending)
    }
    pending = 0
    text += text === '' || text.endsWith('\n') ? item.replace(/^ /, '') : item
  }
  return text.replace(/ +$/, '').replace(/ +\n/g, '\n')
}

const firstElement = (parent: number): number => {
  for (const child of childrenOf(parent)) {
    if (kindOf(child) === ELEMENT_NODE) {
      return child
    }
  }
  return 0
}

function setInnerText(R: Realm, id: number, value: string): void {
  const document = ownerDocumentOf(id)
  const fragment = binding.createDocumentFragment(document)
  const lines = value.split(/\r\n|\r|\n/)
  lines.forEach((line, index) => {
    if (line !== '') {
      mutations.append(R, binding.createText(document, line), fragment)
    }
    if (index < lines.length - 1) {
      mutations.append(R, binding.createElement(document, 'br'), fragment)
    }
  })
  mutations.replaceAll(R, fragment, id)
}

const toDatasetName = (name: string): string =>
  name.slice(5).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())

class DOMStringMapImpl extends StateImpl<{ element: number }> {}

const mapElement = (self: Platform): number => StateImpl.state(self as DOMStringMapImpl).element

const toAttributeName = (R: Realm, name: string, validate: boolean): string => {
  if (validate && /-[a-z]/.test(name)) {
    throw domException(R, 'SyntaxError', `'${name}' is not a valid dataset name.`)
  }
  const attribute = `data-${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`
  if (validate && !binding.isValidAttributeLocalName(attribute)) {
    throw domException(R, 'InvalidCharacterError', `'${attribute}' is not a valid attribute name.`)
  }
  return attribute
}

export const DOMStringMap = {
  supportedPropertyNames(_: Realm, self: Platform): string[] {
    const names: string[] = []
    for (const attribute of attributeList(mapElement(self))) {
      if (
        attribute.namespace === null &&
        attribute.localName.startsWith('data-') &&
        !/[A-Z]/.test(attribute.localName)
      ) {
        names.push(toDatasetName(attribute.localName))
      }
    }
    return names
  },
  namedGetter: (R: Realm, self: Platform, name: string) =>
    getAttributeValue(mapElement(self), toAttributeName(R, name, false)),
  namedSetter(R: Realm, self: Platform, name: string, value: string): void {
    setAttributeValue(R, mapElement(self), toAttributeName(R, name, true), value)
  },
  namedDeleter(R: Realm, self: Platform, name: string): void {
    removeAttributeValue(R, mapElement(self), toAttributeName(R, name, false))
  },
}

const DIR_VALUES = ['ltr', 'rtl', 'auto']

export const HTMLElement = {
  htmlConstructor: (R: Realm, newTarget: Function, iface: number) => hooks.htmlConstructor(R, newTarget, iface),
  get_dir(_: Realm, self: Platform): string {
    const value = asciiLowercase(getAttributeValue(idOfSelf(self), 'dir') ?? '')
    return DIR_VALUES.includes(value) ? value : ''
  },
  set_dir: (R: Realm, self: Platform, value: string) => setAttributeValue(R, idOfSelf(self), 'dir', value),
  get_hidden(_: Realm, self: Platform): boolean | string {
    const value = getAttributeValue(idOfSelf(self), 'hidden')
    if (value === null) {
      return false
    }
    return asciiLowercase(value) === 'until-found' ? 'until-found' : true
  },
  set_hidden(R: Realm, self: Platform, value: unknown): void {
    const id = idOfSelf(self)
    if (typeof value === 'string' && asciiLowercase(value) === 'until-found') {
      setAttributeValue(R, id, 'hidden', 'until-found')
    } else if (value === false || value === null || value === '' || value === 0 || Number.isNaN(value)) {
      removeAttributeValue(R, id, 'hidden')
    } else {
      setAttributeValue(R, id, 'hidden', '')
    }
  },
  get_translate(_: Realm, self: Platform): boolean {
    for (let current = idOfSelf(self); current !== 0; current = parentOf(current)) {
      if (kindOf(current) !== ELEMENT_NODE) {
        break
      }
      const value = getAttributeValue(current, 'translate')
      if (value !== null) {
        const lowered = asciiLowercase(value)
        if (lowered === '' || lowered === 'yes') {
          return true
        }
        if (lowered === 'no') {
          return false
        }
      }
    }
    return true
  },
  set_translate: (R: Realm, self: Platform, value: boolean) =>
    setAttributeValue(R, idOfSelf(self), 'translate', value ? 'yes' : 'no'),
  get_draggable(_: Realm, self: Platform): boolean {
    const id = idOfSelf(self)
    const value = asciiLowercase(getAttributeValue(id, 'draggable') ?? '')
    if (value === 'true') {
      return true
    }
    if (value === 'false') {
      return false
    }
    return isHTMLName(id, 'img') || (isHTMLName(id, 'a') && getAttributeValue(id, 'href') !== null)
  },
  set_draggable: (R: Realm, self: Platform, value: boolean) =>
    setAttributeValue(R, idOfSelf(self), 'draggable', `${value}`),
  get_spellcheck(_: Realm, self: Platform): boolean {
    for (let current = idOfSelf(self); current !== 0 && kindOf(current) === ELEMENT_NODE; current = parentOf(current)) {
      const value = getAttributeValue(current, 'spellcheck')
      if (value !== null) {
        const lowered = asciiLowercase(value)
        if (lowered === '' || lowered === 'true') {
          return true
        }
        if (lowered === 'false') {
          return false
        }
      }
    }
    return true
  },
  set_spellcheck: (R: Realm, self: Platform, value: boolean) =>
    setAttributeValue(R, idOfSelf(self), 'spellcheck', `${value}`),
  get_innerText: (_: Realm, self: Platform) => innerText(idOfSelf(self)),
  set_innerText: (R: Realm, self: Platform, value: string) => setInnerText(R, idOfSelf(self), value),
  get_outerText: (_: Realm, self: Platform) => innerText(idOfSelf(self)),
  set_outerText(R: Realm, self: Platform, value: string): void {
    const id = idOfSelf(self)
    const parent = parentOf(id)
    if (parent === 0) {
      throw domException(R, 'NoModificationAllowedError', 'The element has no parent.')
    }
    const document = ownerDocumentOf(id)
    const wrapper = binding.createDocumentFragment(document)
    const lines = value.split(/\r\n|\r|\n/)
    lines.forEach((line, index) => {
      if (line !== '') {
        mutations.append(R, binding.createText(document, line), wrapper)
      }
      if (index < lines.length - 1) {
        mutations.append(R, binding.createElement(document, 'br'), wrapper)
      }
    })
    if (firstChildOf(wrapper) === 0) {
      mutations.append(R, binding.createText(document, ''), wrapper)
    }
    mutations.replace(R, id, wrapper, parent)
  },
  click(R: Realm, self: Platform): void {
    hooks.click(R, idOfSelf(self))
  },
  get_dataset(R: Realm, self: Platform): object {
    const extra = NodeImpl.extra(self as NodeImpl)
    return (extra.dataset ??= tie(create(R, IFACE.DOMStringMap, DOMStringMapImpl, [{ element: idOfSelf(self) }]), self))
  },
  get_tabIndex(_: Realm, self: Platform): number {
    const id = idOfSelf(self)
    const value = getAttributeValue(id, 'tabindex')
    if (value !== null) {
      const match = /^[\t\n\f\r ]*([-+]?\d+)/.exec(value)
      if (match !== null) {
        const parsed = Number(match[1])
        if (parsed >= -2147483648 && parsed <= 2147483647) {
          return parsed
        }
      }
    }
    return isFocusable(id) ||
      isHTMLName(id, 'a', 'area', 'button', 'frame', 'iframe', 'input', 'object', 'select', 'textarea', 'summary')
      ? 0
      : -1
  },
  focus(R: Realm, self: Platform, options: unknown): void {
    focus(R, idOfSelf(self), options)
  },
  blur(R: Realm, self: Platform): void {
    blur(R, idOfSelf(self))
  },
  get_contentEditable(_: Realm, self: Platform): string {
    const value = getAttributeValue(idOfSelf(self), 'contenteditable')
    if (value === null) {
      return 'inherit'
    }
    const lowered = asciiLowercase(value)
    if (lowered === '' || lowered === 'true') {
      return 'true'
    }
    if (lowered === 'false' || lowered === 'plaintext-only') {
      return lowered
    }
    return 'inherit'
  },
  set_contentEditable(R: Realm, self: Platform, value: string): void {
    const id = idOfSelf(self)
    const lowered = asciiLowercase(value)
    if (lowered === 'inherit') {
      removeAttributeValue(R, id, 'contenteditable')
    } else if (lowered === 'true' || lowered === 'false' || lowered === 'plaintext-only') {
      setAttributeValue(R, id, 'contenteditable', lowered)
    } else {
      throw domException(R, 'SyntaxError', `'${value}' is not a valid contentEditable value.`)
    }
  },
  get_isContentEditable: (_: Realm, self: Platform) => isEditingHost(idOfSelf(self)),
  get_autofocus: (_: Realm, self: Platform) => getAttributeValue(idOfSelf(self), 'autofocus') !== null,
}

export function isEditingHost(id: number): boolean {
  for (let current = id; current !== 0 && kindOf(current) === ELEMENT_NODE; current = parentOf(current)) {
    const value = getAttributeValue(current, 'contenteditable')
    if (value === null) {
      continue
    }
    const lowered = asciiLowercase(value)
    if (lowered === '' || lowered === 'true' || lowered === 'plaintext-only') {
      return true
    }
    if (lowered === 'false') {
      return false
    }
  }
  return false
}

export { isHTMLName }

const hyperlinkURL = (id: number): URL | null => {
  const href = getAttributeValue(id, 'href')
  if (href === null) {
    return null
  }
  return parseURL(ownerDocumentOf(id), href)
}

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
    const url = hyperlinkURL(idOfSelf(self))
    if (url === null) {
      return part === 'protocol' ? ':' : ''
    }
    if (part === 'search' || part === 'hash') {
      return url[part].length <= 1 ? '' : url[part]
    }
    return url[part]
  }

const urlSetter =
  (part: 'protocol' | 'username' | 'password' | 'host' | 'hostname' | 'port' | 'pathname' | 'search' | 'hash') =>
  (R: Realm, self: Platform, value: string): void => {
    const id = idOfSelf(self)
    const url = hyperlinkURL(id)
    if (url === null) {
      return
    }
    url[part] = value
    setAttributeValue(R, id, 'href', url.href)
  }

export const HyperlinkElementUtils = {
  get_href(_: Realm, self: Platform): string {
    const id = idOfSelf(self)
    const href = getAttributeValue(id, 'href')
    if (href === null) {
      return ''
    }
    return parseURL(ownerDocumentOf(id), href)?.href ?? href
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
}
