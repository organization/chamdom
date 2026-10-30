import { IFACE } from '../generated/ids.ts'
import { check, domException } from '../errors.ts'
import { binding, isXMLDocument } from '../native.ts'
import { StateImpl } from '../objects.ts'
import { type Platform, create } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { nodeId, ownerDocumentOf, wrap } from '../wrap.ts'
import { openElementsParsed } from './dialog.ts'
import { documentState, newDocument, originOf, registerDocument } from './document.ts'
import { hooks } from './hooks.ts'
import { mutations } from './mutations.ts'
import { idOfSelf } from './node.ts'
import { sanitizerConfig } from './sanitizer.ts'

const PARSER_ERROR_NAMESPACE = 'http://www.mozilla.org/newlayout/xml/parsererror.xml'

export function parseXMLDocument(R: Realm, markup: string, contentType: string, url: string): number {
  const result = binding.parseXml(markup)
  if (typeof result === 'number') {
    registerDocument(R, result, { contentType, url }, IFACE.XMLDocument)
    return result
  }
  const document = newDocument(R, true, { contentType, url }, IFACE.XMLDocument)
  const root = check(R, binding.createElementNs(document, PARSER_ERROR_NAMESPACE, 'parsererror'))
  mutations.append(R, binding.createText(document, `XML parsing error: ${result}`), root)
  mutations.append(R, root, document)
  return document
}

class DOMParserImpl extends StateImpl<{ document: object }> {}

export const DOMParser = {
  construct: (R: Realm, newTarget: Function) =>
    create(R, IFACE.DOMParser, DOMParserImpl, [{ document: wrap(R.document)! }], newTarget),
  parseFromString(R: Realm, self: Platform, markup: string, type: string): object {
    const url = documentState(nodeId(StateImpl.state(self as DOMParserImpl).document)).url
    if (type === 'text/html') {
      const document = binding.parseHtml(markup, false)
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
