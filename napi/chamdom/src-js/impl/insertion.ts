import { domException, typeError } from '../errors.ts'
import {
  type HTMLStream,
  abortHTMLStream,
  closeHTMLStream,
  failHTMLStream,
  openHTMLStream,
  writeHTMLStream,
} from '../loader.ts'
import {
  DOCUMENT_FRAGMENT_NODE,
  ELEMENT_NODE,
  NAME,
  NS_HTML,
  NS_SVG,
  binding,
  elementLocalName,
  namespaceOf,
  read,
} from '../native.ts'
import type { Platform } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { hooks } from './hooks.ts'
import { mutations } from './mutations.ts'
import { idOfSelf } from './node.ts'
import { type SanitizerConfig, sanitizerConfig } from './sanitizer.ts'
import { firstChildOf, kindOf, nextSiblingOf, parentOf } from './tree.ts'

interface Options {
  sanitizer?: unknown
  runScripts?: boolean
}

const isHTMLNamed = (id: number, name: string): boolean =>
  kindOf(id) === ELEMENT_NODE && namespaceOf(id) === NS_HTML && elementLocalName(id) === name

const hostOf = (fragment: number): number => read(fragment, NAME)

const targetFor = (element: number): number =>
  isHTMLNamed(element, 'template') ? binding.templateContents(element) : element

function parentFor(R: Realm, node: number): number {
  const parent = parentOf(node)
  if (parent === 0) {
    return 0
  }
  if (
    !isHTMLNamed(parent, 'template') &&
    (kindOf(parent) === ELEMENT_NODE || (kindOf(parent) === DOCUMENT_FRAGMENT_NODE && hostOf(parent) !== 0))
  ) {
    return parent
  }
  throw domException(R, 'HierarchyRequestError', 'The node cannot have HTML inserted next to it.')
}

const contextFor = (target: number): number => (kindOf(target) === ELEMENT_NODE ? target : hostOf(target))

const isScript = (id: number): boolean =>
  elementLocalName(id) === 'script' && (namespaceOf(id) === NS_HTML || namespaceOf(id) === NS_SVG)

function parseForInsertion(R: Realm, target: number, html: string, options: Options, safe: boolean): number {
  const context = contextFor(target)
  if (safe && isScript(context)) {
    return 0
  }
  const config = sanitizerConfig(R, options, safe)
  const fragment = mutations.parseFragment(
    context,
    html,
    true,
    !safe && options.runScripts === true,
    config,
    isHTMLNamed(context, 'template') ? null : target,
  )
  hooks.registerParsedShadowRoots(fragment)
  return fragment
}

function rejectHTMLParent(R: Realm, parent: number): void {
  if (isHTMLNamed(parent, 'html')) {
    throw domException(R, 'HierarchyRequestError', 'HTML cannot be inserted into the html element.')
  }
}

function setHTML(R: Realm, target: number, html: string, options: Options, safe: boolean): void {
  const fragment = parseForInsertion(R, target, html, options, safe)
  if (fragment !== 0) {
    mutations.replaceAll(R, fragment, target)
  }
}

function preInsertHTML(R: Realm, parent: number, child: number, html: string, options: Options, safe: boolean): void {
  rejectHTMLParent(R, parent)
  const fragment = parseForInsertion(R, parent, html, options, safe)
  if (fragment !== 0) {
    mutations.preInsert(R, fragment, parent, child)
  }
}

function replaceWithHTML(R: Realm, parent: number, node: number, html: string, options: Options, safe: boolean): void {
  rejectHTMLParent(R, parent)
  const fragment = parseForInsertion(R, parent, html, options, safe)
  if (fragment !== 0) {
    mutations.replace(R, node, fragment, parent)
  }
}

function streamConfig(R: Realm, parent: number, options: Options, safe: boolean): SanitizerConfig | null {
  if (isScript(contextFor(parent))) {
    throw domException(R, 'NotSupportedError', 'HTML cannot be streamed into a script element.')
  }
  return sanitizerConfig(R, options, safe)
}

function writable(R: Realm, stream: HTMLStream, before: number): WritableStream {
  return new WritableStream({
    write(chunk: unknown): void {
      try {
        if (typeof chunk === 'symbol') {
          throw typeError(R, 'Cannot convert a Symbol value to a string.')
        }
        const text = `${chunk as string}`
        if (before !== 0 && parentOf(before) !== stream.parent) {
          throw domException(R, 'HierarchyRequestError', 'The insertion point is no longer a child of the parent.')
        }
        writeHTMLStream(stream, text)
      } catch (error) {
        failHTMLStream(stream)
        throw error
      }
    },
    close: () => closeHTMLStream(stream),
    abort: () => abortHTMLStream(stream),
  })
}

function streamInto(
  R: Realm,
  parent: number,
  before: number,
  options: Options,
  safe: boolean,
  config: SanitizerConfig | null,
): WritableStream {
  const runScripts = !safe && options.runScripts === true
  return writable(R, openHTMLStream(R, contextFor(parent), parent, before, runScripts, config), before)
}

const ownMethods = (target: (self: Platform) => number) => {
  const methods: Record<string, unknown> = {}
  for (const safe of [true, false]) {
    const suffix = safe ? 'HTML' : 'HTMLUnsafe'
    methods[`set${suffix}`] = (R: Realm, self: Platform, html: string, options: Options) =>
      setHTML(R, target(self), html, options, safe)
    methods[`append${suffix}`] = (R: Realm, self: Platform, html: string, options: Options) => {
      const parent = target(self)
      preInsertHTML(R, parent, 0, html, options, safe)
    }
    methods[`prepend${suffix}`] = (R: Realm, self: Platform, html: string, options: Options) => {
      const parent = target(self)
      preInsertHTML(R, parent, firstChildOf(parent), html, options, safe)
    }
    methods[`stream${suffix}`] = (R: Realm, self: Platform, options: Options) => {
      const parent = target(self)
      const config = streamConfig(R, parent, options, safe)
      mutations.replaceAll(R, 0, parent)
      return streamInto(R, parent, 0, options, safe, config)
    }
    methods[`streamAppend${suffix}`] = (R: Realm, self: Platform, options: Options) => {
      const parent = target(self)
      rejectHTMLParent(R, parent)
      return streamInto(R, parent, 0, options, safe, streamConfig(R, parent, options, safe))
    }
    methods[`streamPrepend${suffix}`] = (R: Realm, self: Platform, options: Options) => {
      const parent = target(self)
      rejectHTMLParent(R, parent)
      const config = streamConfig(R, parent, options, safe)
      return streamInto(R, parent, firstChildOf(parent), options, safe, config)
    }
  }
  return methods
}

const childStream =
  (safe: boolean, position: 'Before' | 'After' | 'ReplaceWith') =>
  (R: Realm, self: Platform, options: Options): WritableStream => {
    const id = idOfSelf(self)
    const parent = parentFor(R, id)
    if (parent === 0) {
      return new WritableStream()
    }
    rejectHTMLParent(R, parent)
    const config = streamConfig(R, parent, options, safe)
    const before = position === 'Before' ? id : nextSiblingOf(id)
    if (position === 'ReplaceWith') {
      mutations.remove(R, id)
    }
    return streamInto(R, parent, before, options, safe, config)
  }

const childMethods = () => {
  const methods: Record<string, unknown> = {}
  for (const safe of [true, false]) {
    const suffix = safe ? 'HTML' : 'HTMLUnsafe'
    methods[`before${suffix}`] = (R: Realm, self: Platform, html: string, options: Options) => {
      const id = idOfSelf(self)
      const parent = parentFor(R, id)
      if (parent !== 0) {
        preInsertHTML(R, parent, id, html, options, safe)
      }
    }
    methods[`after${suffix}`] = (R: Realm, self: Platform, html: string, options: Options) => {
      const id = idOfSelf(self)
      const parent = parentFor(R, id)
      if (parent !== 0) {
        preInsertHTML(R, parent, nextSiblingOf(id), html, options, safe)
      }
    }
    methods[`replaceWith${suffix}`] = (R: Realm, self: Platform, html: string, options: Options) => {
      const id = idOfSelf(self)
      const parent = parentFor(R, id)
      if (parent !== 0) {
        replaceWithHTML(R, parent, id, html, options, safe)
      }
    }
    for (const position of ['Before', 'After', 'ReplaceWith'] as const) {
      methods[`stream${position}${suffix}`] = childStream(safe, position)
    }
  }
  return methods
}

export const ElementHTMLInsertion = ownMethods((self) => targetFor(idOfSelf(self)))
export const ShadowRootHTMLInsertion = ownMethods(idOfSelf)
export const ChildNodeHTMLInsertion = childMethods()
