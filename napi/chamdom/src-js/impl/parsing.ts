import { IFACE } from '../generated/ids.ts'
import { check, domException } from '../errors.ts'
import { ELEMENT_NODE, NS_HTML, binding, elementLocalName, isXMLDocument, namespaceOf } from '../native.ts'
import { StateImpl } from '../objects.ts'
import { type Platform, create } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { nodeId, ownerDocumentOf, wrap } from '../wrap.ts'
import { openElementsParsed } from './dialog.ts'
import { documentState, newDocument, originOf, registerDocument } from './document.ts'
import { attributeList } from './element.ts'
import { hooks } from './hooks.ts'
import { mutations } from './mutations.ts'
import { processMutationLog } from './observers.ts'
import { idOfSelf } from './node.ts'
import { sanitizerConfig } from './sanitizer.ts'
import { shadowHost } from './shadow.ts'
import { firstChildOf, isShadowRootId, kindOf, lastChildOf, nextSiblingOf, parentOf } from './tree.ts'

const PARSER_ERROR_NAMESPACE = 'http://www.mozilla.org/newlayout/xml/parsererror.xml'

export function parseXMLDocument(R: Realm, markup: string, contentType: string, url: string): number {
  const result = binding.parseXml(markup)
  if (typeof result === 'number') {
    registerDocument(R, result, { contentType, url })
    return result
  }
  const document = newDocument(R, true, { contentType, url })
  appendParserError(R, document, result)
  return document
}

export function appendParserError(R: Realm, document: number, message: string): void {
  const root = check(R, binding.createElementNs(document, PARSER_ERROR_NAMESPACE, 'parsererror'))
  mutations.append(R, binding.createText(document, `XML parsing error: ${message}`), root)
  mutations.append(R, root, document)
}

const XMLNS_NAMESPACE = 'http://www.w3.org/2000/xmlns/'

const escapeAttribute = (value: string): string =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;')

function contextTag(context: number): [string, string] {
  const declarations = new Map<string | null, string>()
  for (let element = context; element !== 0 && kindOf(element) === ELEMENT_NODE; element = parentOf(element)) {
    const prefix = binding.prefix(element)
    if (!declarations.has(prefix)) {
      declarations.set(prefix, binding.namespaceUri(element) ?? '')
    }
    for (const attribute of attributeList(element)) {
      const declared = attribute.prefix === null ? null : attribute.localName
      if (attribute.namespace === XMLNS_NAMESPACE && !declarations.has(declared)) {
        declarations.set(declared, attribute.value)
      }
    }
  }
  const name = binding.qualifiedName(context)
  let start = `<${name}`
  for (const [prefix, namespace] of declarations) {
    if (prefix === null) {
      start += ` xmlns="${escapeAttribute(namespace)}"`
    } else if (namespace !== '' && prefix !== 'xml' && prefix !== 'xmlns') {
      start += ` xmlns:${prefix}="${escapeAttribute(namespace)}"`
    }
  }
  return [`${start}>`, `</${name}>`]
}

export function parseXMLFragment(R: Realm, context: number, markup: string): number {
  const [start, end] = contextTag(context)
  const parsed = binding.parseXml(`${start}${markup}${end}`)
  if (typeof parsed !== 'number') {
    throw domException(R, 'SyntaxError', `The markup is not well-formed XML: ${parsed}`)
  }
  if (firstChildOf(parsed) !== lastChildOf(parsed)) {
    binding.releaseDocuments([parsed])
    throw domException(R, 'SyntaxError', 'The markup closes its context element.')
  }
  const fragment = binding.createDocumentFragment(ownerDocumentOf(context))
  let root = firstChildOf(parsed)
  while (root !== 0 && kindOf(root) !== ELEMENT_NODE) {
    root = nextSiblingOf(root)
  }
  const source = binding.templateContents(root) || root
  for (let child = firstChildOf(source); child !== 0; child = firstChildOf(source)) {
    check(R, binding.insertBefore(fragment, child, 0))
  }
  binding.releaseDocuments([parsed])
  processMutationLog()
  return fragment
}

export function parseMarkupFragment(R: Realm, context: number, html: string, runScripts = false): number {
  return isXMLDocument(ownerDocumentOf(context))
    ? parseXMLFragment(R, context, html)
    : mutations.parseFragment(context, html, false, runScripts)
}

export function setInnerMarkup(R: Realm, id: number, html: string): void {
  const fragment = isXMLDocument(ownerDocumentOf(id))
    ? parseXMLFragment(R, isShadowRootId(id) ? shadowHost(id) : id, html)
    : 0
  mutations.setInnerHTML(R, id, html, fragment)
}

export function stripDocumentElements(R: Realm, fragment: number): void {
  for (let child = firstChildOf(fragment); child !== 0;) {
    const next = nextSiblingOf(child)
    if (
      kindOf(child) === ELEMENT_NODE &&
      namespaceOf(child) === NS_HTML &&
      ['html', 'head', 'body'].includes(elementLocalName(child))
    ) {
      const first = firstChildOf(child)
      while (firstChildOf(child) !== 0) {
        check(R, binding.insertBefore(fragment, firstChildOf(child), child))
      }
      binding.removeChild(fragment, child)
      child = first === 0 ? next : first
    } else {
      child = next
    }
  }
}

class DOMParserImpl extends StateImpl<{ document: object }> {}

export const DOMParser = {
  construct: (R: Realm, newTarget: Function) =>
    create(R, IFACE.DOMParser, DOMParserImpl, [{ document: wrap(R.document)! }], newTarget),
  parseFromString(R: Realm, self: Platform, markup: string, type: string): object {
    const url = documentState(nodeId(StateImpl.state(self as DOMParserImpl).document)).url
    if (type === 'text/html') {
      const document = binding.parseHtml(markup, false, false)
      registerDocument(R, document, { contentType: 'text/html', url })
      hooks.registerParsedShadowRoots(document)
      openElementsParsed(document, markup)
      return wrap(document)!
    }
    return wrap(parseXMLDocument(R, markup, type, url))!
  },
}

function parseHTMLDocument(R: Realm, html: string, options: { sanitizer?: unknown }, safe: boolean): object {
  const document = binding.parseHtmlSanitized(html, sanitizerConfig(R, options, safe))
  registerDocument(R, document, { contentType: 'text/html', url: 'about:blank', origin: originOf(R.document) })
  hooks.registerParsedShadowRoots(document)
  openElementsParsed(document, html)
  return wrap(document)!
}

export const DocumentParsing = {
  static_parseHTML: (R: Realm, html: string, options: { sanitizer?: unknown }) =>
    parseHTMLDocument(R, html, options, true),
  static_parseHTMLUnsafe: (R: Realm, html: string, options: { sanitizer?: unknown }) =>
    parseHTMLDocument(R, html, options, false),
}

class XMLSerializerImpl extends StateImpl<object> {}

export function serializeXML(R: Realm, id: number, wellFormed: boolean, children: boolean): string {
  const result = children ? binding.serializeXmlChildren(id, wellFormed) : binding.serializeXml(id, wellFormed)
  if (typeof result === 'number') {
    throw domException(R, 'InvalidStateError', 'The node cannot be serialized as well-formed XML.')
  }
  return result
}

export const XMLSerializer = {
  construct: (R: Realm, newTarget: Function) => create(R, IFACE.XMLSerializer, XMLSerializerImpl, [{}], newTarget),
  serializeToString(R: Realm, _: Platform, root: object): string {
    const id = nodeId(root)
    if (id === 0) {
      return ''
    }
    return serializeXML(R, id, false, false)
  },
}

export const isXMLNode = (id: number): boolean => isXMLDocument(ownerDocumentOf(id))

export function innerMarkup(R: Realm, self: Platform): string {
  const id = idOfSelf(self)
  return isXMLNode(id) ? serializeXML(R, id, true, true) : binding.innerHtml(id)
}

export function outerMarkup(R: Realm, self: Platform): string {
  const id = idOfSelf(self)
  return isXMLNode(id) ? serializeXML(R, id, true, false) : binding.outerHtml(id)
}
