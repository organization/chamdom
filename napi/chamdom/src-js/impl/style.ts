import { CSS_PROPERTIES } from '../generated/css.ts'
import { END, IFACE } from '../generated/ids.ts'
import { domException } from '../errors.ts'
import { ELEMENT_NODE, NS_HTML, elementLocalName, namespaceOf } from '../native.ts'
import { NodeImpl, StateImpl } from '../objects.ts'
import { Platform, create } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { nodeId, tie } from '../wrap.ts'
import { getAttributeValue, setAttributeValue } from './element.ts'
import { asciiLowercase, idOfSelf } from './node.ts'
import { kindOf, parentOf } from './tree.ts'

interface Declaration {
  name: string
  value: string
  important: boolean
}

interface StyleState {
  element: number
  readonly: boolean
  declarations: Declaration[]
  source: string | null
  computed: ComputedValues | null
}

class CSSStyleDeclarationImpl extends StateImpl<StyleState> {}

const byName = new Map<string, (typeof CSS_PROPERTIES)[number]>()
for (const property of CSS_PROPERTIES) {
  byName.set(property[0], property)
}

const canonical = (name: string): string => {
  if (name.startsWith('--')) {
    return name
  }
  const lowered = asciiLowercase(name)
  const property = byName.get(lowered)
  return property !== undefined && property[5] !== '' ? property[5] : lowered
}

const isKnown = (name: string): boolean => name.startsWith('--') || byName.has(name)

// HACK: a small declaration splitter stands in for Stylo's parser until M2 wires the real CSSOM.
export function parseDeclarations(text: string): Declaration[] {
  const declarations: Declaration[] = []
  let depth = 0
  let quote = ''
  let start = 0
  const parts: string[] = []
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (quote !== '') {
      if (char === '\\') {
        i++
      } else if (char === quote) {
        quote = ''
      }
    } else if (char === '"' || char === "'") {
      quote = char
    } else if (char === '(') {
      depth++
    } else if (char === ')') {
      depth = Math.max(0, depth - 1)
    } else if (char === ';' && depth === 0) {
      parts.push(text.slice(start, i))
      start = i + 1
    }
  }
  parts.push(text.slice(start))
  for (const part of parts) {
    const colon = part.indexOf(':')
    if (colon === -1) {
      continue
    }
    const name = canonical(part.slice(0, colon).trim())
    let value = part.slice(colon + 1).trim()
    let important = false
    const match = /!\s*important\s*$/i.exec(value)
    if (match !== null) {
      important = true
      value = value.slice(0, match.index).trim()
    }
    if (name === '' || value === '' || !isKnown(name)) {
      continue
    }
    const existing = declarations.findIndex((declaration) => declaration.name === name)
    if (existing !== -1) {
      declarations.splice(existing, 1)
    }
    declarations.push({ name, value, important })
  }
  return declarations
}

const serialize = (declarations: Declaration[]): string =>
  declarations
    .map((declaration) => `${declaration.name}: ${declaration.value}${declaration.important ? ' !important' : ''};`)
    .join(' ')

function declarationsOf(state: StyleState): Declaration[] {
  if (state.readonly || state.element === 0) {
    return state.declarations
  }
  const source = getAttributeValue(state.element, 'style')
  if (source !== state.source) {
    state.source = source
    state.declarations = source === null ? [] : parseDeclarations(source)
  }
  return state.declarations
}

function commit(R: Realm, state: StyleState): void {
  if (state.element === 0) {
    return
  }
  const text = serialize(state.declarations)
  state.source = text
  setAttributeValue(R, state.element, 'style', text)
}

const BOX_SHORTHANDS: Record<string, string[]> = {
  margin: ['margin-top', 'margin-right', 'margin-bottom', 'margin-left'],
  padding: ['padding-top', 'padding-right', 'padding-bottom', 'padding-left'],
  inset: ['top', 'right', 'bottom', 'left'],
  'border-width': ['border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width'],
  'border-style': ['border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style'],
  'border-color': ['border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color'],
}

const splitValues = (value: string): string[] => value.match(/(?:[^\s(]+(?:\([^)]*\))?)+/g) ?? []

function expandBox(value: string): string[] | null {
  const parts = splitValues(value)
  switch (parts.length) {
    case 1:
      return [parts[0], parts[0], parts[0], parts[0]]
    case 2:
      return [parts[0], parts[1], parts[0], parts[1]]
    case 3:
      return [parts[0], parts[1], parts[2], parts[1]]
    case 4:
      return parts
    default:
      return null
  }
}

function getValue(state: StyleState, property: string): string {
  const name = canonical(property)
  if (state.computed !== null) {
    return state.computed.get(name) ?? ''
  }
  const declarations = declarationsOf(state)
  const own = declarations.find((declaration) => declaration.name === name)
  if (own !== undefined) {
    return own.value
  }
  const longhands = BOX_SHORTHANDS[name]
  if (longhands !== undefined) {
    const values = longhands.map((longhand) => declarations.find((declaration) => declaration.name === longhand)?.value)
    if (values.every((value) => value !== undefined)) {
      const [top, right, bottom, left] = values as string[]
      if (left === right) {
        if (bottom === top) {
          return top === right ? top : `${top} ${right}`
        }
        return `${top} ${right} ${bottom}`
      }
      return `${top} ${right} ${bottom} ${left}`
    }
    return ''
  }
  for (const [shorthand, members] of Object.entries(BOX_SHORTHANDS)) {
    const index = members.indexOf(name)
    if (index !== -1) {
      const declaration = declarations.find((item) => item.name === shorthand)
      if (declaration !== undefined) {
        return expandBox(declaration.value)?.[index] ?? ''
      }
    }
  }
  return ''
}

function setValue(R: Realm, state: StyleState, property: string, value: string, priority: string): void {
  if (state.readonly) {
    throw domException(R, 'NoModificationAllowedError', 'The declaration block is read-only.')
  }
  const name = canonical(property)
  if (!isKnown(name)) {
    return
  }
  if (value.trim() === '') {
    removeValue(R, state, name)
    return
  }
  if (priority !== '' && asciiLowercase(priority) !== 'important') {
    return
  }
  const declarations = declarationsOf(state)
  const important = priority !== ''
  const longhands = BOX_SHORTHANDS[name]
  const expanded = longhands === undefined ? null : expandBox(value.trim())
  if (longhands !== undefined && expanded !== null) {
    for (const longhand of longhands) {
      const index = declarations.findIndex((declaration) => declaration.name === longhand)
      if (index !== -1) {
        declarations.splice(index, 1)
      }
    }
    longhands.forEach((longhand, index) => declarations.push({ name: longhand, value: expanded[index], important }))
  } else {
    const existing = declarations.find((declaration) => declaration.name === name)
    if (existing !== undefined) {
      existing.value = value.trim()
      existing.important = important
    } else {
      declarations.push({ name, value: value.trim(), important })
    }
  }
  commit(R, state)
}

function removeValue(R: Realm, state: StyleState, property: string): string {
  if (state.readonly) {
    throw domException(R, 'NoModificationAllowedError', 'The declaration block is read-only.')
  }
  const name = canonical(property)
  const previous = getValue(state, name)
  const declarations = declarationsOf(state)
  const targets = BOX_SHORTHANDS[name] ?? [name]
  let removed = false
  for (const target of [name, ...targets]) {
    const index = declarations.findIndex((declaration) => declaration.name === target)
    if (index !== -1) {
      declarations.splice(index, 1)
      removed = true
    }
  }
  if (removed) {
    commit(R, state)
  }
  return previous
}

const styleState = (self: Platform): StyleState => StateImpl.state(self as CSSStyleDeclarationImpl)

export const CSSStyleDeclaration = {
  get_cssText(_: Realm, self: Platform): string {
    const state = styleState(self)
    return state.computed !== null ? '' : serialize(declarationsOf(state))
  },
  set_cssText(R: Realm, self: Platform, value: string): void {
    const state = styleState(self)
    if (state.readonly) {
      throw domException(R, 'NoModificationAllowedError', 'The declaration block is read-only.')
    }
    state.declarations = parseDeclarations(value)
    commit(R, state)
  },
  get_length(_: Realm, self: Platform): number {
    const state = styleState(self)
    return state.computed !== null ? state.computed.size : declarationsOf(state).length
  },
  item(_: Realm, self: Platform, index: number): string {
    const state = styleState(self)
    if (state.computed !== null) {
      return state.computed.keys()[index] ?? ''
    }
    return declarationsOf(state)[index]?.name ?? ''
  },
  indexedGetter(R: Realm, self: Platform, index: number): string {
    return CSSStyleDeclaration.item(R, self, index)
  },
  getPropertyValue: (_: Realm, self: Platform, property: string) => getValue(styleState(self), property),
  getPropertyPriority(_: Realm, self: Platform, property: string): string {
    const state = styleState(self)
    const name = canonical(property)
    return declarationsOf(state).find((declaration) => declaration.name === name)?.important ? 'important' : ''
  },
  setProperty: (R: Realm, self: Platform, property: string, value: string, priority: string) =>
    setValue(R, styleState(self), property, value, priority),
  removeProperty: (R: Realm, self: Platform, property: string) => removeValue(R, styleState(self), property),
  get_parentRule: () => null,
}

export const CSSStyleProperties = {
  get_cssFloat: (_: Realm, self: Platform) => getValue(styleState(self), 'float'),
  set_cssFloat: (R: Realm, self: Platform, value: string) => setValue(R, styleState(self), 'float', value, ''),
}

export function inlineStyle(R: Realm, self: Platform): object {
  const extra = NodeImpl.extra(self as NodeImpl)
  return (extra.style ??= tie(
    create(R, IFACE.CSSStyleProperties, CSSStyleDeclarationImpl, [
      { element: idOfSelf(self), readonly: false, declarations: [], source: null, computed: null },
    ]),
    self,
  )) as object
}

export function installPropertyAccessors(R: Realm): void {
  const prototype = R.classes[IFACE.CSSStyleProperties]?.prototype as object | undefined
  if (prototype === undefined) {
    return
  }
  for (const property of CSS_PROPERTIES) {
    const name = property[0]
    for (const attribute of property[4]) {
      if (Object.hasOwn(prototype, attribute)) {
        continue
      }
      Object.defineProperty(prototype, attribute, {
        get(this: object) {
          const target = Platform.target(this, IFACE.CSSStyleDeclaration, END[IFACE.CSSStyleDeclaration])
          if (target === null) {
            throw new R.intrinsics.TypeError('Illegal invocation')
          }
          return getValue(styleState(target), name)
        },
        set(this: object, value: unknown) {
          const target = Platform.target(this, IFACE.CSSStyleDeclaration, END[IFACE.CSSStyleDeclaration])
          if (target === null) {
            throw new R.intrinsics.TypeError('Illegal invocation')
          }
          setValue(R, styleState(target), name, value === null ? '' : `${value as string}`, '')
        },
        enumerable: true,
        configurable: true,
      })
    }
  }
}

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
  'listing',
  'main',
  'menu',
  'nav',
  'ol',
  'optgroup',
  'p',
  'plaintext',
  'pre',
  'search',
  'section',
  'summary',
  'ul',
  'xmp',
])

const NONE = new Set([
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

const DEFAULT_DISPLAY: Record<string, string> = {
  li: 'list-item',
  table: 'table',
  caption: 'table-caption',
  colgroup: 'table-column-group',
  col: 'table-column',
  thead: 'table-header-group',
  tbody: 'table-row-group',
  tfoot: 'table-footer-group',
  tr: 'table-row',
  td: 'table-cell',
  th: 'table-cell',
  input: 'inline-block',
  button: 'inline-block',
  select: 'inline-block',
  textarea: 'inline-block',
  ruby: 'ruby',
  rt: 'ruby-text',
}

const RESOLVED_INITIAL: Record<string, string> = {
  color: 'rgb(0, 0, 0)',
  'background-color': 'rgba(0, 0, 0, 0)',
  opacity: '1',
}

function uaDisplay(id: number): string {
  if (namespaceOf(id) !== NS_HTML) {
    return 'inline'
  }
  const name = elementLocalName(id)
  if (NONE.has(name) || getAttributeValue(id, 'hidden') !== null) {
    return 'none'
  }
  if (name === 'dialog' && getAttributeValue(id, 'open') === null) {
    return 'none'
  }
  if (name === 'input' && asciiLowercase(getAttributeValue(id, 'type') ?? '') === 'hidden') {
    return 'none'
  }
  return DEFAULT_DISPLAY[name] ?? (BLOCK.has(name) ? 'block' : 'inline')
}

function computedValue(id: number, property: (typeof CSS_PROPERTIES)[number], cache: Map<number, StyleState>): string {
  const name = property[0]
  const state = inlineState(id, cache)
  const inline = getValue(state, name)
  if (inline !== '' && !/^(inherit|initial|unset|revert)$/i.test(inline)) {
    return inline
  }
  const keyword = asciiLowercase(inline)
  const inherited = keyword === 'inherit' || (keyword !== 'initial' && property[1])
  if (inherited) {
    const parent = parentOf(id)
    if (parent !== 0 && kindOf(parent) === ELEMENT_NODE) {
      return computedValue(parent, property, cache)
    }
  }
  if (name === 'display') {
    return uaDisplay(id)
  }
  if (name === 'visibility' && namespaceOf(id) === NS_HTML && getAttributeValue(id, 'hidden') !== null) {
    return 'visible'
  }
  return RESOLVED_INITIAL[name] ?? property[2]
}

const inlineState = (id: number, cache: Map<number, StyleState>): StyleState => {
  let state = cache.get(id)
  if (state === undefined) {
    const source = getAttributeValue(id, 'style')
    state = {
      element: 0,
      readonly: true,
      declarations: source === null ? [] : parseDeclarations(source),
      source,
      computed: null,
    }
    cache.set(id, state)
  }
  return state
}

const LONGHANDS = CSS_PROPERTIES.filter(
  (property) => property[3].length === 0 && property[5] === '' && !property[0].startsWith('-'),
).map((property) => property[0])

class ComputedValues {
  readonly #id: number
  readonly #cache = new Map<number, StyleState>()
  readonly #values = new Map<string, string>()
  #names: string[] | undefined

  constructor(id: number) {
    this.#id = id
  }

  get(name: string): string | undefined {
    let value = this.#values.get(name)
    if (value === undefined) {
      value = this.#compute(name)
      if (value !== undefined) {
        this.#values.set(name, value)
      }
    }
    return value
  }

  #compute(name: string): string | undefined {
    if (name.startsWith('--')) {
      return inlineState(this.#id, this.#cache).declarations.find((declaration) => declaration.name === name)?.value
    }
    const longhands = BOX_SHORTHANDS[name]
    if (longhands !== undefined) {
      const values = longhands.map((longhand) => this.get(longhand) ?? '')
      return values[0] === values[1] && values[1] === values[2] && values[2] === values[3]
        ? values[0]
        : values.join(' ')
    }
    const property = byName.get(name)
    if (property === undefined || property[3].length > 0 || property[5] !== '' || name.startsWith('-')) {
      return undefined
    }
    return computedValue(this.#id, property, this.#cache)
  }

  keys(): string[] {
    return (this.#names ??= [
      ...LONGHANDS,
      ...inlineState(this.#id, this.#cache)
        .declarations.filter((declaration) => declaration.name.startsWith('--'))
        .map((declaration) => declaration.name),
      ...Object.keys(BOX_SHORTHANDS),
    ])
  }

  get size(): number {
    return this.keys().length
  }
}

export function computedStyle(R: Realm, element: object): object {
  return create(R, IFACE.CSSStyleProperties, CSSStyleDeclarationImpl, [
    { element: 0, readonly: true, declarations: [], source: null, computed: new ComputedValues(nodeId(element)) },
  ])
}

export { canonical }

export function escapeIdentifier(identifier: string): string {
  let result = ''
  const first = identifier.codePointAt(0)
  let index = 0
  for (const character of identifier) {
    const code = character.codePointAt(0)!
    if (code === 0) {
      result += '�'
    } else if (
      (code >= 0x1 && code <= 0x1f) ||
      code === 0x7f ||
      (index === 0 && code >= 0x30 && code <= 0x39) ||
      (index === 1 && code >= 0x30 && code <= 0x39 && first === 0x2d)
    ) {
      result += `\\${code.toString(16)} `
    } else if (index === 0 && code === 0x2d && identifier.length === 1) {
      result += `\\${character}`
    } else if (
      code >= 0x80 ||
      code === 0x2d ||
      code === 0x5f ||
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a)
    ) {
      result += character
    } else {
      result += `\\${character}`
    }
    index++
  }
  return result
}

function supportsDeclaration(property: string, value: string): boolean {
  const name = canonical(property.trim())
  return isKnown(name) && value.trim() !== '' && parseDeclarations(`${name}: ${value}`).length === 1
}

function supportsCondition(condition: string): boolean {
  const text = condition.trim()
  const negated = /^not\s+/i.exec(text)
  if (negated !== null) {
    return !supportsCondition(text.slice(negated[0].length))
  }
  const parts = text.split(/\)\s+(and|or)\s+\(/i)
  if (parts.length > 1) {
    const results: boolean[] = []
    const operators: string[] = []
    parts.forEach((part, index) => {
      if (index % 2 === 1) {
        operators.push(part.toLowerCase())
      } else {
        results.push(supportsCondition(`${index === 0 ? '' : '('}${part}${index === parts.length - 1 ? '' : ')'}`))
      }
    })
    return operators.includes('or') ? results.some(Boolean) : results.every(Boolean)
  }
  const declaration = /^\(\s*([^:()]+)\s*:\s*(.+)\)$/.exec(text)
  if (declaration !== null) {
    return supportsDeclaration(declaration[1], declaration[2])
  }
  const selector = /^selector\((.*)\)$/i.exec(text)
  if (selector !== null) {
    return true
  }
  return false
}

export const CSS = {
  escape: (_: Realm, identifier: string) => escapeIdentifier(identifier),
  supports: (_: Realm, first: string, second?: string) =>
    second === undefined ? supportsCondition(first) : supportsDeclaration(first, second),
}
