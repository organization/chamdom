import { IFACE } from '../generated/ids.ts'
import { DOMExceptionImpl } from '../errors.ts'
import { CONNECTED, KIND, binding, elementLocalName, namespaceOf, NS_HTML, read } from '../native.ts'
import { EventTargetStateImpl, NodeImpl, StateImpl, WindowImpl } from '../objects.ts'
import { Platform, create } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { documentInterfaces, documentRealms, ownerDocumentOf, realmOf, wrap, wrappers } from '../wrap.ts'
import { Attr, createAttr } from './attr.ts'
import { HTMLCollection, NodeList, staticNodeList } from './collections.ts'
import { DOMImplementation, Document, XMLDocument, baseURL, bodyOf, documentState, documentStates } from './document.ts'
import { DOMTokenList, Element, NamedNodeMap } from './element.ts'
import { createEvent, dispatch, eventImplementations, windowObject } from './events.ts'
import { activeElement, focusFixup, focusedDocuments } from './focus.ts'
import { hooks } from './hooks.ts'
import { DOMStringMap, HTMLElement } from './html.ts'
import { HTML_ELEMENT_INTERFACES } from './html-elements.ts'
import {
  CDATASection,
  CharacterData,
  Comment,
  DocumentFragment,
  DocumentType,
  Node,
  ProcessingInstruction,
  Text,
} from './node.ts'
import { documentElementOf } from './node.ts'
import { forEachDescendant } from './tree.ts'
import { windowImplementations } from './window.ts'
import { CSSStyleDeclaration, CSSStyleProperties, computedStyle, inlineStyle } from './style.ts'
import {
  activationBehavior,
  cloneControlState,
  controlAttributeChanged,
  formImplementations,
  hasActivationBehavior,
  isFormControlDisabled,
  legacyCanceledActivation,
  legacyPreActivation,
  setLabelClick,
  setWrapperLookup,
} from './forms.ts'
import { following as followingNode, isInclusiveAncestor as isInclusiveAncestorOf } from './tree.ts'
import { nodeId as nodeIdOf } from '../wrap.ts'
import { MutationObserver, MutationRecord, forgetObservedNodes } from './observers.ts'
import { AbstractRange, Range, StaticRange } from './range.ts'
import { NodeIterator, TreeWalker } from './traversal.ts'
import {
  Element as ShadowElement,
  Text as ShadowText,
  assignedSlot,
  fireSlotChanges,
  forgetShadowNodes,
  hasShadowRoots,
  refreshSlots,
  registerParsedShadowRoots,
  shadowHost,
  shadowImplementations,
  shadowInfo,
} from './shadow.ts'
import {
  CustomElementRegistry,
  adopted,
  connected,
  disconnected,
  htmlConstructor,
  forgetNodes,
  moved,
  registryFor,
} from './custom-elements.ts'

const DOMException = {
  construct(R: Realm, newTarget: Function, message: string, name: string): object {
    const exception = create(R, IFACE.DOMException, DOMExceptionImpl, [{ message, name }], newTarget)
    Error.captureStackTrace(exception, DOMException.construct)
    return exception
  },
  get_name: (_: Realm, self: Platform) => StateImpl.state(self as DOMExceptionImpl).name,
  get_message: (_: Realm, self: Platform) => StateImpl.state(self as DOMExceptionImpl).message,
  get_code: (_: Realm, self: Platform) => LEGACY_CODES[StateImpl.state(self as DOMExceptionImpl).name] ?? 0,
}

const LEGACY_CODES: Record<string, number> = {
  IndexSizeError: 1,
  HierarchyRequestError: 3,
  WrongDocumentError: 4,
  InvalidCharacterError: 5,
  NoModificationAllowedError: 7,
  NotFoundError: 8,
  NotSupportedError: 9,
  InUseAttributeError: 10,
  InvalidStateError: 11,
  SyntaxError: 12,
  InvalidModificationError: 13,
  NamespaceError: 14,
  InvalidAccessError: 15,
  TypeMismatchError: 17,
  SecurityError: 18,
  NetworkError: 19,
  AbortError: 20,
  URLMismatchError: 21,
  QuotaExceededError: 22,
  TimeoutError: 23,
  InvalidNodeTypeError: 24,
  DataCloneError: 25,
}

const HTMLTemplateElement = {
  get_content(R: Realm, self: Platform): object {
    const id = NodeImpl.id(self as NodeImpl)
    const contents = binding.templateContents(id)
    hooks.adoptRealm(ownerDocumentOf(contents), R)
    return wrap(contents)!
  },
}

export const implementations: Record<string, Record<string, unknown>> = {
  DOMException,
  ...eventImplementations(),
  Node,
  Attr,
  CharacterData,
  Text,
  CDATASection,
  Comment,
  ProcessingInstruction,
  DocumentType,
  DocumentFragment,
  Document,
  XMLDocument,
  DOMImplementation,
  Element,
  NamedNodeMap,
  DOMTokenList,
  NodeList,
  HTMLCollection,
  HTMLElement,
  HTMLUnknownElement: {},
  DOMStringMap,
  HTMLTemplateElement,
  ...windowImplementations,
  NodeIterator,
  TreeWalker,
  MutationObserver,
  MutationRecord,
  AbstractRange,
  Range,
  StaticRange,
  CustomElementRegistry,
  ...shadowImplementations,
}

for (const name of HTML_ELEMENT_INTERFACES) {
  implementations[name] ??= {}
}

hooks.isRootOrBody = (id) => {
  const document = ownerDocumentOf(id)
  return id === documentElementOf(document) || id === bodyOf(document)
}
hooks.baseURL = (document) => baseURL(document)
hooks.creatorBaseURL = () => 'about:blank'
hooks.createAttr = (R, document, namespace, prefix, localName, value) =>
  createAttr(R, document, namespace, prefix, localName, value)
hooks.afterCreateElement = (_R, id) => wrap(id)!
hooks.createUninitializedEvent = (R, iface) => {
  const event = createEvent(R, iface, '', { bubbles: false, cancelable: false, composed: false })
  hooks.uninitialize(event)
  return event
}
hooks.defaultView = (document) => {
  const R = realmOf(document)
  return R.document === document && R.window !== undefined ? windowObject(R.window) : null
}
hooks.documentLocation = (document) => {
  const R = realmOf(document)
  if (R.document !== document || R.window === undefined) {
    return null
  }
  return Reflect.get(windowObject(R.window), 'location')
}
hooks.activeElement = (document) => activeElement(document)
hooks.hasFocus = () => true
hooks.shadowHost = shadowHost
hooks.shadowMode = (root) => (shadowInfo(root).closed ? 'closed' : 'open')
hooks.assignedSlot = assignedSlot
hooks.shadowRootOf = (id) => binding.shadowRoot(id)
hooks.registerParsedShadowRoots = registerParsedShadowRoots
hooks.afterObservers = fireSlotChanges
hooks.attributeChanged = (_R, id, localName, _namespace, _oldValue, value) => {
  if (hasShadowRoots() && (localName === 'slot' || localName === 'name')) {
    refreshSlots()
  }
  if (localName === 'checked' || localName === 'selected') {
    controlAttributeChanged(id, localName, value)
  }
}
Object.assign(implementations.Element, ShadowElement)
Object.assign(implementations.Text, ShadowText)

hooks.afterMutation = () => {
  if (hasShadowRoots()) {
    refreshSlots()
  }
  for (const document of focusedDocuments()) {
    const focused = documentState(document).activeElement
    if (focused !== 0 && (read(focused, KIND) & CONNECTED) === 0) {
      focusFixup(document, focused)
    }
  }
}
hooks.windowDocument = (target) => {
  const impl = Platform.unwrap(target)
  if (impl instanceof WindowImpl) {
    return wrap(EventTargetStateImpl.state(impl).document)!
  }
  return target
}
hooks.adoptRealm = (document, R) => {
  hooks.registerRealm(document, R)
}
hooks.nodeListOf = (R, self, key, filter) => {
  const extra = NodeImpl.extra(self as NodeImpl)
  const collections = (extra.collections ??= new Map())
  let list = collections.get(key)
  if (list === undefined) {
    const root = NodeImpl.id(self as NodeImpl)
    list = staticNodeListLive(R, root, filter)
    collections.set(key, list)
  }
  return list
}
hooks.getCookie = (document) => documentState(document).cookie.join('; ')
hooks.setCookie = (document, value) => {
  const pair = value.split(';')[0].trim()
  const name = pair.split('=')[0]
  const state = documentState(document)
  state.cookie = state.cookie.filter((cookie) => cookie.split('=')[0] !== name)
  if (!/;\s*max-age=0\b/i.test(value) && !/;\s*expires=Thu, 01 Jan 1970/i.test(value)) {
    state.cookie.push(pair)
  }
}
hooks.allCollection = (R, self) => Document.getElementsByTagName(R, self, '*')
hooks.hasActivationBehavior = hasActivationBehavior
hooks.legacyPreActivation = (R, id) => legacyPreActivation(R, id)
hooks.legacyCanceledActivation = (R, id, _event, saved) => legacyCanceledActivation(R, id, saved)
hooks.activationBehavior = activationBehavior
setWrapperLookup((id) => wrappers[id])
setLabelClick((R, control, event) => {
  const target = Reflect.get(Platform.unwrap(event)!, 'target') as object | null
  const targetId = target === null ? 0 : nodeIdOf(target)
  if (targetId !== 0 && isInclusiveAncestorOf(control, targetId)) {
    return
  }
  hooks.click(R, control)
})
hooks.afterClone = (_R, source, copy, deep) => {
  if (!deep) {
    cloneControlState(source, copy)
    return
  }
  for (let a = source, b = copy; a !== 0 && b !== 0; a = followingNode(a, source), b = followingNode(b, copy)) {
    cloneControlState(a, b)
  }
}
const clicking = new Set<number>()
hooks.click = (R, id) => {
  if (isFormControlDisabled(id) || clicking.has(id)) {
    return
  }
  clicking.add(id)
  try {
    clickElement(R, id)
  } finally {
    clicking.delete(id)
  }
}
const clickElement = (R: Realm, id: number): void => {
  const element = wrap(id)!
  const event = createEvent(R, IFACE.PointerEvent ?? IFACE.MouseEvent, 'click', {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: R.window === undefined ? null : windowObject(R.window),
    detail: 1,
    pointerId: -1,
    pointerType: '',
  })
  dispatch(R, Platform.unwrap(event)!, element)
}

implementations.CSSStyleDeclaration = CSSStyleDeclaration
implementations.CSSStyleProperties = CSSStyleProperties
implementations.HTMLElement.get_style = (R: Realm, self: Platform) => inlineStyle(R, self)
implementations.Window.getComputedStyle = (R: Realm, _self: Platform, element: object) => computedStyle(R, element)

for (const [name, entry] of Object.entries(formImplementations)) {
  implementations[name] = { ...implementations[name], ...entry }
}

function staticNodeListLive(R: Realm, root: number, filter: (id: number) => boolean): object {
  const list = staticNodeList(R, [])
  const state = StateImpl.state(
    Platform.unwrap(list) as StateImpl<{ parent: number; ids: number[] | null; version: number }>,
  )
  Object.defineProperty(state, 'ids', {
    get() {
      const ids: number[] = []
      forEachDescendant(root, (id) => {
        if ((read(id, KIND) & 0xf) === 1 && filter(id)) {
          ids.push(id)
        }
      })
      return ids
    },
    set() {},
  })
  return list
}

export { wrappers, namespaceOf, NS_HTML, elementLocalName }

hooks.htmlConstructor = htmlConstructor
hooks.insertedFromLog = (node) => connected(node)
hooks.removedFromLog = (node, parent) => {
  if ((read(parent, KIND) & CONNECTED) !== 0) {
    disconnected(node)
  }
}
hooks.adoptedFromLog = (node, oldDocument) => adopted(node, oldDocument)
hooks.movedFromLog = (node) => moved(node)
implementations.Window.get_customElements = (R: Realm) => registryFor(R)

let reporting = false

hooks.reportException = (R, error) => {
  const output = (R.global.console as Console | undefined) ?? console
  if (R.window === undefined || reporting) {
    output.error(error)
    return
  }
  reporting = true
  try {
    const message =
      typeof error === 'object' && error !== null && 'message' in error
        ? String((error as { message: unknown }).message)
        : String(error)
    const event = createEvent(
      R,
      IFACE.ErrorEvent,
      'error',
      { bubbles: false, cancelable: true, composed: false, message, filename: '', lineno: 0, colno: 0, error },
      undefined,
      true,
    )
    if (dispatch(R, Platform.unwrap(event)!, windowObject(R.window))) {
      output.error(error)
    }
  } finally {
    reporting = false
  }
}

export function releaseRealm(R: Realm): void {
  const documents: number[] = []
  documentRealms.forEach((realm, id) => {
    if (realm === R) {
      documents.push(id)
    }
  })
  const released = binding.releaseDocuments(documents)
  for (const id of released) {
    wrappers[id] = undefined
    documentRealms[id] = undefined
    documentStates[id] = undefined
    documentInterfaces[id] = undefined
  }
  for (const document of documents) {
    focusedDocuments().delete(document)
  }
  forgetNodes(released)
  forgetObservedNodes(released)
  forgetShadowNodes(released)
}

export { installPropertyAccessors } from './style.ts'
