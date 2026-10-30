import { domException } from '../errors.ts'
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
import { sanitizerConfig } from './sanitizer.ts'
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

function parseForInsertion(R: Realm, target: number, html: string, options: Options, safe: boolean): number {
  const context = kindOf(target) === ELEMENT_NODE ? target : hostOf(target)
  if (
    safe &&
    elementLocalName(context) === 'script' &&
    (namespaceOf(context) === NS_HTML || namespaceOf(context) === NS_SVG)
  ) {
    return 0
  }
  const config = sanitizerConfig(R, options, safe)
  const fragment = mutations.parseFragment(context, html, true, !safe && options.runScripts === true, config)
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
  }
  return methods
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
  }
  return methods
}

export const ElementHTMLInsertion = ownMethods((self) => targetFor(idOfSelf(self)))
export const ShadowRootHTMLInsertion = ownMethods(idOfSelf)
export const ChildNodeHTMLInsertion = childMethods()
