import { IFACE } from '../generated/ids';
import { check, domException } from '../errors';
import { Namespace, NamespaceCode, NodeType, binding, elementLocalName, isXMLDocument, namespaceOf } from '../native';
import { StateImpl } from '../objects';
import { type Platform, create } from '../platform';
import { nodeId, ownerDocumentOf, wrap } from '../wrap';
import { openElementsParsed } from './dialog';
import { documentState, newDocument, originOf, registerDocument } from './document';
import { attributeList } from './element';
import { hooks } from './hooks';
import { mutations } from './mutations';
import { processMutationLog } from './observers';
import { idOfSelf } from './node';
import { sanitizerConfig } from './sanitizer';
import { shadowHost } from './shadow';
import { firstChildOf, isShadowRootId, kindOf, lastChildOf, nextSiblingOf, parentOf } from './tree';
import type { AnyConstructor } from '../types/common';
import type { Realm } from '../types/realm';

export const parseXMLDocument = (R: Realm, markup: string, contentType: string, url: string): number => {
  const result = binding.parseXml(markup);
  if (typeof result === 'number') {
    registerDocument(R, result, { contentType, url });
    return result;
  }
  const document = newDocument(R, true, { contentType, url });
  appendParserError(R, document, result);
  return document;
};

export const appendParserError = (R: Realm, document: number, message: string): void => {
  const root = check(R, binding.createElementNs(document, Namespace.PARSER_ERROR, 'parsererror'));
  mutations.append(R, binding.createText(document, `XML parsing error: ${message}`), root);
  mutations.append(R, root, document);
};

const escapeAttribute = (value: string): string =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');

const contextTag = (context: number): [string, string] => {
  const declarations = new Map<string | null, string>();
  for (let element = context; element !== 0 && kindOf(element) === NodeType.ELEMENT; element = parentOf(element)) {
    const prefix = binding.prefix(element);
    if (!declarations.has(prefix)) {
      declarations.set(prefix, binding.namespaceUri(element) ?? '');
    }
    for (const attribute of attributeList(element)) {
      const declared = attribute.prefix === null ? null : attribute.localName;
      if (attribute.namespace === Namespace.XMLNS && !declarations.has(declared)) {
        declarations.set(declared, attribute.value);
      }
    }
  }
  const name = binding.qualifiedName(context);
  let start = `<${name}`;
  for (const [prefix, namespace] of declarations) {
    if (prefix === null) {
      start += ` xmlns="${escapeAttribute(namespace)}"`;
    } else if (namespace !== '' && prefix !== 'xml' && prefix !== 'xmlns') {
      start += ` xmlns:${prefix}="${escapeAttribute(namespace)}"`;
    }
  }
  return [`${start}>`, `</${name}>`];
};

export const parseXMLFragment = (R: Realm, context: number, markup: string): number => {
  const [start, end] = contextTag(context);
  const parsed = binding.parseXml(`${start}${markup}${end}`);
  if (typeof parsed !== 'number') {
    throw domException(R, 'SyntaxError', `The markup is not well-formed XML: ${parsed}`);
  }
  if (firstChildOf(parsed) !== lastChildOf(parsed)) {
    binding.releaseDocuments([parsed]);
    throw domException(R, 'SyntaxError', 'The markup closes its context element.');
  }
  const fragment = binding.createDocumentFragment(ownerDocumentOf(context));
  let root = firstChildOf(parsed);
  while (root !== 0 && kindOf(root) !== NodeType.ELEMENT) {
    root = nextSiblingOf(root);
  }
  const source = binding.templateContents(root) || root;
  for (let child = firstChildOf(source); child !== 0; child = firstChildOf(source)) {
    check(R, binding.insertBefore(fragment, child, 0));
  }
  binding.releaseDocuments([parsed]);
  processMutationLog();
  return fragment;
};

export const parseMarkupFragment = (R: Realm, context: number, html: string, runScripts = false): number => {
  return isXMLDocument(ownerDocumentOf(context))
    ? parseXMLFragment(R, context, html)
    : mutations.parseFragment(context, html, false, runScripts);
};

export const setInnerMarkup = (R: Realm, id: number, html: string): void => {
  const fragment = isXMLDocument(ownerDocumentOf(id))
    ? parseXMLFragment(R, isShadowRootId(id) ? shadowHost(id) : id, html)
    : 0;
  mutations.setInnerHTML(R, id, html, fragment);
};

export const stripDocumentElements = (R: Realm, fragment: number): void => {
  for (let child = firstChildOf(fragment); child !== 0;) {
    const next = nextSiblingOf(child);
    if (
      kindOf(child) === NodeType.ELEMENT &&
      namespaceOf(child) === NamespaceCode.HTML &&
      ['html', 'head', 'body'].includes(elementLocalName(child))
    ) {
      const first = firstChildOf(child);
      while (firstChildOf(child) !== 0) {
        check(R, binding.insertBefore(fragment, firstChildOf(child), child));
      }
      binding.removeChild(fragment, child);
      child = first === 0 ? next : first;
    } else {
      child = next;
    }
  }
};

class DOMParserImpl extends StateImpl<{ document: object }> {}

export const DOMParser = {
  construct: (R: Realm, newTarget: AnyConstructor) =>
    create(R, IFACE.DOMParser, DOMParserImpl, [{ document: wrap(R.document)! }], newTarget),
  parseFromString(R: Realm, self: Platform, markup: string, type: string): object {
    const url = documentState(nodeId(StateImpl.state(self as DOMParserImpl).document)).url;
    if (type === 'text/html') {
      const document = binding.parseHtml(markup, false, false);
      registerDocument(R, document, { contentType: 'text/html', url });
      hooks.registerParsedShadowRoots(document);
      openElementsParsed(document, markup);
      return wrap(document)!;
    }
    return wrap(parseXMLDocument(R, markup, type, url))!;
  },
};

const parseHTMLDocument = (R: Realm, html: string, options: { sanitizer?: unknown }, safe: boolean): object => {
  const document = binding.parseHtmlSanitized(html, sanitizerConfig(R, options, safe));
  registerDocument(R, document, { contentType: 'text/html', url: 'about:blank', origin: originOf(R.document) });
  hooks.registerParsedShadowRoots(document);
  openElementsParsed(document, html);
  return wrap(document)!;
};

export const DocumentParsing = {
  static_parseHTML: (R: Realm, html: string, options: { sanitizer?: unknown }) =>
    parseHTMLDocument(R, html, options, true),
  static_parseHTMLUnsafe: (R: Realm, html: string, options: { sanitizer?: unknown }) =>
    parseHTMLDocument(R, html, options, false),
};

class XMLSerializerImpl extends StateImpl<object> {}

export const serializeXML = (R: Realm, id: number, wellFormed: boolean, children: boolean): string => {
  const result = children ? binding.serializeXmlChildren(id, wellFormed) : binding.serializeXml(id, wellFormed);
  if (typeof result === 'number') {
    throw domException(R, 'InvalidStateError', 'The node cannot be serialized as well-formed XML.');
  }
  return result;
};

export const XMLSerializer = {
  construct: (R: Realm, newTarget: AnyConstructor) =>
    create(R, IFACE.XMLSerializer, XMLSerializerImpl, [{}], newTarget),
  serializeToString(R: Realm, _: Platform, root: object): string {
    const id = nodeId(root);
    if (id === 0) {
      return '';
    }
    return serializeXML(R, id, false, false);
  },
};

export const isXMLNode = (id: number): boolean => isXMLDocument(ownerDocumentOf(id));

export const innerMarkup = (R: Realm, self: Platform): string => {
  const id = idOfSelf(self);
  return isXMLNode(id) ? serializeXML(R, id, true, true) : binding.innerHtml(id);
};

export const outerMarkup = (R: Realm, self: Platform): string => {
  const id = idOfSelf(self);
  return isXMLNode(id) ? serializeXML(R, id, true, false) : binding.outerHtml(id);
};
