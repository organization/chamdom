import { domException, typeError } from '../errors';
import { abortHTMLStream, closeHTMLStream, failHTMLStream, openHTMLStream, writeHTMLStream } from '../loader';
import { NamespaceCode, NodeField, NodeType, binding, elementLocalName, namespaceOf, read } from '../native';
import type { Platform } from '../platform';
import { hooks } from './hooks';
import { mutations } from './mutations';
import { idOfSelf } from './node';
import { sanitizerConfig } from './sanitizer';
import { firstChildOf, kindOf, nextSiblingOf, parentOf } from './tree';
import type { InsertionOptions as Options, SanitizerConfig } from '../types/dom';
import type { HTMLStream, Realm } from '../types/realm';

const isHTMLNamed = (id: number, name: string): boolean =>
  kindOf(id) === NodeType.ELEMENT && namespaceOf(id) === NamespaceCode.HTML && elementLocalName(id) === name;

const hostOf = (fragment: number): number => read(fragment, NodeField.NAME);

const targetFor = (element: number): number =>
  isHTMLNamed(element, 'template') ? binding.templateContents(element) : element;

const parentFor = (R: Realm, node: number): number => {
  const parent = parentOf(node);
  if (parent === 0) {
    return 0;
  }
  if (
    !isHTMLNamed(parent, 'template') &&
    (kindOf(parent) === NodeType.ELEMENT || (kindOf(parent) === NodeType.DOCUMENT_FRAGMENT && hostOf(parent) !== 0))
  ) {
    return parent;
  }
  throw domException(R, 'HierarchyRequestError', 'The node cannot have HTML inserted next to it.');
};

const contextFor = (target: number): number => (kindOf(target) === NodeType.ELEMENT ? target : hostOf(target));

const isScript = (id: number): boolean =>
  elementLocalName(id) === 'script' &&
  (namespaceOf(id) === NamespaceCode.HTML || namespaceOf(id) === NamespaceCode.SVG);

const parseForInsertion = (R: Realm, target: number, html: string, options: Options, safe: boolean): number => {
  const context = contextFor(target);
  if (safe && isScript(context)) {
    return 0;
  }
  const config = sanitizerConfig(R, options, safe);
  const fragment = mutations.parseFragment(
    context,
    html,
    true,
    !safe && options.runScripts === true,
    config,
    isHTMLNamed(context, 'template') ? null : target,
  );
  hooks.registerParsedShadowRoots(fragment);
  return fragment;
};

const rejectHTMLParent = (R: Realm, parent: number): void => {
  if (isHTMLNamed(parent, 'html')) {
    throw domException(R, 'HierarchyRequestError', 'HTML cannot be inserted into the html element.');
  }
};

const setHTML = (R: Realm, target: number, html: string, options: Options, safe: boolean): void => {
  const fragment = parseForInsertion(R, target, html, options, safe);
  if (fragment !== 0) {
    mutations.replaceAll(R, fragment, target);
  }
};

const preInsertHTML = (
  R: Realm,
  parent: number,
  child: number,
  html: string,
  options: Options,
  safe: boolean,
): void => {
  rejectHTMLParent(R, parent);
  const fragment = parseForInsertion(R, parent, html, options, safe);
  if (fragment !== 0) {
    mutations.preInsert(R, fragment, parent, child);
  }
};

const replaceWithHTML = (
  R: Realm,
  parent: number,
  node: number,
  html: string,
  options: Options,
  safe: boolean,
): void => {
  rejectHTMLParent(R, parent);
  const fragment = parseForInsertion(R, parent, html, options, safe);
  if (fragment !== 0) {
    mutations.replace(R, node, fragment, parent);
  }
};

const streamConfig = (R: Realm, parent: number, options: Options, safe: boolean): SanitizerConfig | null => {
  if (isScript(contextFor(parent))) {
    throw domException(R, 'NotSupportedError', 'HTML cannot be streamed into a script element.');
  }
  return sanitizerConfig(R, options, safe);
};

const writable = (R: Realm, stream: HTMLStream, before: number): WritableStream => {
  return new WritableStream({
    write(chunk: unknown): void {
      try {
        if (typeof chunk === 'symbol') {
          throw typeError(R, 'Cannot convert a Symbol value to a string.');
        }
        const text = `${chunk as string}`;
        if (before !== 0 && parentOf(before) !== stream.parent) {
          throw domException(R, 'HierarchyRequestError', 'The insertion point is no longer a child of the parent.');
        }
        writeHTMLStream(stream, text);
      } catch (error) {
        failHTMLStream(stream);
        throw error;
      }
    },
    close: () => closeHTMLStream(stream),
    abort: () => abortHTMLStream(stream),
  });
};

const streamInto = (
  R: Realm,
  parent: number,
  before: number,
  options: Options,
  safe: boolean,
  config: SanitizerConfig | null,
): WritableStream => {
  const runScripts = !safe && options.runScripts === true;
  return writable(R, openHTMLStream(R, contextFor(parent), parent, before, runScripts, config), before);
};

const ownMethods = (target: (self: Platform) => number) => {
  const methods: Record<string, unknown> = {};
  for (const safe of [true, false]) {
    const suffix = safe ? 'HTML' : 'HTMLUnsafe';
    methods[`set${suffix}`] = (R: Realm, self: Platform, html: string, options: Options) =>
      setHTML(R, target(self), html, options, safe);
    methods[`append${suffix}`] = (R: Realm, self: Platform, html: string, options: Options) => {
      const parent = target(self);
      preInsertHTML(R, parent, 0, html, options, safe);
    };
    methods[`prepend${suffix}`] = (R: Realm, self: Platform, html: string, options: Options) => {
      const parent = target(self);
      preInsertHTML(R, parent, firstChildOf(parent), html, options, safe);
    };
    methods[`stream${suffix}`] = (R: Realm, self: Platform, options: Options) => {
      const parent = target(self);
      const config = streamConfig(R, parent, options, safe);
      mutations.replaceAll(R, 0, parent);
      return streamInto(R, parent, 0, options, safe, config);
    };
    methods[`streamAppend${suffix}`] = (R: Realm, self: Platform, options: Options) => {
      const parent = target(self);
      rejectHTMLParent(R, parent);
      return streamInto(R, parent, 0, options, safe, streamConfig(R, parent, options, safe));
    };
    methods[`streamPrepend${suffix}`] = (R: Realm, self: Platform, options: Options) => {
      const parent = target(self);
      rejectHTMLParent(R, parent);
      const config = streamConfig(R, parent, options, safe);
      return streamInto(R, parent, firstChildOf(parent), options, safe, config);
    };
  }
  return methods;
};

const childStream =
  (safe: boolean, position: 'Before' | 'After' | 'ReplaceWith') =>
  (R: Realm, self: Platform, options: Options): WritableStream => {
    const id = idOfSelf(self);
    const parent = parentFor(R, id);
    if (parent === 0) {
      return new WritableStream();
    }
    rejectHTMLParent(R, parent);
    const config = streamConfig(R, parent, options, safe);
    const before = position === 'Before' ? id : nextSiblingOf(id);
    if (position === 'ReplaceWith') {
      mutations.remove(R, id);
    }
    return streamInto(R, parent, before, options, safe, config);
  };

const childMethods = () => {
  const methods: Record<string, unknown> = {};
  for (const safe of [true, false]) {
    const suffix = safe ? 'HTML' : 'HTMLUnsafe';
    methods[`before${suffix}`] = (R: Realm, self: Platform, html: string, options: Options) => {
      const id = idOfSelf(self);
      const parent = parentFor(R, id);
      if (parent !== 0) {
        preInsertHTML(R, parent, id, html, options, safe);
      }
    };
    methods[`after${suffix}`] = (R: Realm, self: Platform, html: string, options: Options) => {
      const id = idOfSelf(self);
      const parent = parentFor(R, id);
      if (parent !== 0) {
        preInsertHTML(R, parent, nextSiblingOf(id), html, options, safe);
      }
    };
    methods[`replaceWith${suffix}`] = (R: Realm, self: Platform, html: string, options: Options) => {
      const id = idOfSelf(self);
      const parent = parentFor(R, id);
      if (parent !== 0) {
        replaceWithHTML(R, parent, id, html, options, safe);
      }
    };
    for (const position of ['Before', 'After', 'ReplaceWith'] as const) {
      methods[`stream${position}${suffix}`] = childStream(safe, position);
    }
  }
  return methods;
};

export const ElementHTMLInsertion = ownMethods((self) => targetFor(idOfSelf(self)));
export const ShadowRootHTMLInsertion = ownMethods(idOfSelf);
export const ChildNodeHTMLInsertion = childMethods();
