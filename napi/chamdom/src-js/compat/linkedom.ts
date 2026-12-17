import { Namespace, binding, isXMLDocument } from '../native';
import { nodeId } from '../wrap';
import { createCollectableWindow } from '../window';
import type { JSONValue, LinkedomWindow } from '../types/compat';

const Serialized = {
  NODE_END: -1,
  EMPTY_DOCUMENT: '<!doctype html><html><head></head><body></body></html>',
} as const;

const pushEnd = (json: JSONValue[]): void => {
  const last = json.length - 1;
  const value = json[last];
  if (typeof value === 'number' && value < 0) {
    json[last] = value + Serialized.NODE_END;
  } else {
    json.push(Serialized.NODE_END);
  }
};

const pushChildren = (node: Node, json: JSONValue[]): void => {
  for (let child = node.firstChild; child !== null; child = child.nextSibling) {
    pushNode(child, json);
  }
  pushEnd(json);
};

const pushNode = (node: Node, json: JSONValue[]): void => {
  switch (node.nodeType) {
    case 1: {
      const element = node as Element;
      json.push(1, element.localName);
      for (const attribute of element.attributes) {
        pushNode(attribute, json);
      }
      pushChildren(element, json);
      break;
    }
    case 2: {
      const value = (node as Attr).value.trim();
      json.push(2, (node as Attr).name);
      if (value !== '') {
        json.push(value);
      }
      break;
    }
    case 3:
    case 4:
    case 8: {
      const value = (node as CharacterData).data;
      if (value.trim() !== '') {
        json.push(node.nodeType, value);
      }
      break;
    }
    case 10: {
      const { name, publicId, systemId } = node as DocumentType;
      json.push(10, name);
      if (publicId !== '') {
        json.push(publicId);
      }
      if (systemId !== '') {
        json.push(systemId);
      }
      break;
    }
    case 9:
    case 11:
      json.push(node.nodeType);
      pushChildren(node, json);
      break;
  }
};

export const toJSON = (node: Node): JSONValue[] => {
  const json: JSONValue[] = [];
  pushNode(node, json);
  return json;
};

const install = (window: LinkedomWindow): LinkedomWindow => {
  const serializer = new window.XMLSerializer();
  Object.defineProperties(window.Node.prototype, {
    toString: {
      value(this: Node) {
        switch (this.nodeType) {
          case 1:
            return (this as Element).outerHTML;
          case 9: {
            const document = nodeId(this);
            return isXMLDocument(document) ? serializer.serializeToString(this) : binding.innerHtml(document);
          }
          default:
            return serializer.serializeToString(this);
        }
      },
      writable: true,
      configurable: true,
    },
    toJSON: {
      value(this: Node) {
        return toJSON(this);
      },
      writable: true,
      configurable: true,
    },
  });
  return window;
};

export const parseHTML = (html: string, globals: Record<string, unknown> | null = null): LinkedomWindow => {
  const window = install(createCollectableWindow({ html: html === '...' ? Serialized.EMPTY_DOCUMENT : String(html) }));
  if (globals !== null) {
    Object.assign(window, globals);
  }
  return window;
};

let shared: LinkedomWindow | undefined;

export class DOMParser {
  parseFromString(markup: string, mimeType: DOMParserSupportedType, globals: Record<string, unknown> | null = null) {
    if (mimeType === 'text/html') {
      return parseHTML(markup, globals).document;
    }
    shared ??= parseHTML('');
    return new shared.DOMParser().parseFromString(markup, mimeType);
  }
}

export const parseJSON = (value: string | JSONValue[]): Node => {
  const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : value;
  const array = Array.isArray(parsed)
    ? parsed.filter((item): item is JSONValue => typeof item === 'number' || typeof item === 'string')
    : [];
  const document = parseHTML('').document;
  document.replaceChildren();
  let parent: Node = document;
  let i = 0;
  while (i < array.length) {
    let type = array[i++] as number;
    switch (type) {
      case 1: {
        const name = array[i++] as string;
        const svg = (parent as Element).namespaceURI === Namespace.SVG || name.toLowerCase() === 'svg';
        const element = svg ? document.createElementNS(Namespace.SVG, name) : document.createElement(name);
        parent.appendChild(element);
        parent = element;
        break;
      }
      case 2: {
        const name = array[i++] as string;
        const attribute = typeof array[i] === 'string' ? (array[i++] as string) : '';
        (parent as Element).setAttribute(name, attribute);
        break;
      }
      case 3:
      case 4:
        parent.appendChild(document.createTextNode(array[i++] as string));
        break;
      case 8:
        parent.appendChild(document.createComment(array[i++] as string));
        break;
      case 10: {
        const args: string[] = [];
        while (typeof array[i] === 'string') {
          args.push(array[i++] as string);
        }
        if (args.length === 2 && /\.dtd$/i.test(args[1])) {
          args.splice(1, 0, '');
        }
        parent.appendChild(document.implementation.createDocumentType(args[0], args[1] ?? '', args[2] ?? ''));
        break;
      }
      case 11:
        parent = document.createDocumentFragment();
        break;
      case 9:
        break;
      default:
        for (; type < 0; type++) {
          parent = parent.parentNode ?? parent;
        }
    }
  }
  switch (array.length > 0 && array[0]) {
    case 1:
      return document.firstElementChild!;
    case 11:
      return parent;
  }
  return document;
};
