import { IFACE, NAMES } from '../generated/ids.ts'
import { DOMExceptionImpl } from '../errors.ts'
import {
  CONNECTED,
  DOCUMENT_NODE,
  ELEMENT_NODE,
  KIND,
  NS_HTML,
  NS_SVG,
  binding,
  elementLocalName,
  namespaceOf,
  read,
  TEXT_NODE,
} from '../native.ts'
import { forgetInstructionAttributes, mutations } from './mutations.ts'
import { enumeratedAttribute, reflect } from './reflect.ts'
import { EventTargetStateImpl, NodeImpl, StateImpl, WindowImpl } from '../objects.ts'
import { Platform, create } from '../platform.ts'
import type { Realm } from '../realm.ts'
import {
  documentInterfaces,
  documentRealms,
  forgetReleased,
  onNodesReleased,
  onCollected,
  ownerDocumentOf,
  peekWrapper,
  realmOf,
  retain,
  retainDocument,
  tie,
  wrap,
} from '../wrap.ts'
import { Attr, createAttr } from './attr.ts'
import { HTMLCollection, NodeList, staticNodeList } from './collections.ts'
import {
  DOMImplementation,
  Document,
  HTMLBaseElement,
  HTMLTitleElement,
  XMLDocument,
  baseURL,
  bodyOf,
  documentState,
  documentStates,
  registerDocument,
  sameOriginDomain,
} from './document.ts'
import {
  DOMTokenList,
  Element,
  NamedNodeMap,
  forgetNonces,
  getAttributeValue,
  nonceAttribute,
  removeAttributeValue,
  setAttributeValue,
  tokenList,
} from './element.ts'
import {
  INITIALIZED,
  attributeHandlerChanged,
  createEvent,
  dispatch,
  eventImplementations,
  eventState,
  windowObject,
} from './events.ts'
import {
  activeElement,
  focus,
  focusFixup,
  focusRemoved,
  focusedDocuments,
  forgetAutofocus,
  inertFixup,
  isFocusable,
} from './focus.ts'
import { ObservableEventTarget, observableImplementations } from './observable.ts'
import { OpaqueRange, ValueRangeElement, forgetOpaqueRanges } from './opaque-range.ts'
import { hooks } from './hooks.ts'
import { DOMStringMap, HTMLElement, HyperlinkElementUtils } from './html.ts'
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
import { documentElementOf, idOfSelf } from './node.ts'
import {
  documentClose,
  documentOpen,
  documentWrite,
  forgetResources,
  linkDisabledRemoved,
  loadLink,
  scriptAsync,
  scriptSourceSet,
  setScriptAsync,
  syncResources,
} from '../loader.ts'
import { modulesSupported } from '../modules.ts'
import { firstChildOf, forEachDescendant, kindOf, nextSiblingOf, parentOf } from './tree.ts'
import { closeWindow, queueTask, windowImplementations } from './window.ts'
import { Selection, forgetSelection, getSelection } from './selection.ts'
import { XPathEvaluator, XPathEvaluatorBase, XPathExpression, XPathResult } from './xpath.ts'
import { DOMParser, DocumentParsing, XMLSerializer, innerMarkup, outerMarkup } from './parsing.ts'
import { ChildNodeHTMLInsertion, ElementHTMLInsertion, ShadowRootHTMLInsertion } from './insertion.ts'
import { Sanitizer } from './sanitizer.ts'
import { dataTransferImplementations } from './data-transfer.ts'
import { fileImplementations } from './file.ts'
import { webSocketImplementations } from './websocket.ts'
import { xhrImplementations } from './xhr.ts'
import { clientBox, geometryImplementations, paddingOrigin, scrollToFragment } from './geometry.ts'
import { canvasAttributeChanged, canvasImplementations, createImageBitmap, forgetCanvases } from './canvas.ts'
import { drawableImplementations, forgetDrawables, noteDrawableChange } from './drawable.ts'
import { tableImplementations } from './tables.ts'
import { elementInternalsImplementations } from './element-internals.ts'
import { ariaImplementations, ariaReferenceChanged } from './aria.ts'
import {
  embeddedImplementations,
  mediaAttributeChanged,
  mediaChildInserted,
  mediaChildRemoved,
  mediaRemoved,
} from './embedded.ts'
import { matrixImplementations } from './matrix.ts'
import {
  HTMLImageElement,
  forgetImages,
  imageAttributeChanged,
  imagesAdopted,
  pictureChildInserted,
  pictureChildRemoved,
} from './image.ts'
import { fontImplementations, forgetFonts } from './fonts.ts'
import { typedOMImplementations } from './typed-om.ts'
import { workletImplementations } from './worklet.ts'
import { noteAttribute } from './states.ts'
import { forgetFullscreen, fullscreenImplementations, removeDisconnectedFullscreen } from './fullscreen.ts'
import {
  HTMLDialogElement,
  forgetModal,
  openElementAttributeChanged,
  noteInsertedNode,
  noteRemovedNode,
  runInsertionSteps,
} from './dialog.ts'
import { forgetPopovers, hideRemovedPopovers, popoverAttributeChanged, popoverImplementations } from './popover.ts'
import { interestAttributeChanged, interestImplementations } from './interest.ts'
import { invokerActivation, invokerImplementations } from './invokers.ts'
import { inputImplementations, pointerRemoved } from './trusted-input.ts'
import { forgetPickers } from './picker.ts'
import { renderingImplementations, renderingWanted, scheduleRendering } from './rendering.ts'
import { animationImplementations, noteStyleAttribute } from './animations.ts'
import { scrollTimelineImplementations } from './scroll-timelines.ts'
import {
  capabilityActivation,
  capabilityImplementations,
  forgetCapabilities,
  isCapabilityElement,
} from './capability.ts'
import {
  CSS,
  CSSFontFaceDescriptors,
  CSSPageDescriptors,
  CSSPositionTryDescriptors,
  CSSStyleDeclaration,
  CSSStyleProperties,
  computedStyle,
  inlineStyle,
} from './style.ts'
import {
  adoptedSheets,
  cssomImplementations,
  forgetSheets,
  ownerSheet,
  setAdoptedSheets,
  styleSheets,
} from './cssom.ts'
import {
  activationBehavior,
  cloneControlState,
  controlAttributeChanged,
  formImplementations,
  hasActivationBehavior,
  isDisabledFormControl,
  legacyCanceledActivation,
  legacyPreActivation,
  radiosInserted,
  forgetPastNames,
  setLabelClick,
  setWrapperLookup,
} from './forms.ts'
import {
  flushSelectedContent,
  selectedContentInserted,
  selectedContentMoved,
  selectedContentRemoved,
} from './select.ts'
import { forgetSubmissionValues } from './submission.ts'
import { following as followingNode, isInclusiveAncestor as isInclusiveAncestorOf } from './tree.ts'
import { nodeId as nodeIdOf } from '../wrap.ts'
import { MutationObserver, MutationRecord, enableMutationLog, forgetObservedNodes } from './observers.ts'
import { AbstractRange, Range, StaticRange, forgetAttrBoundaries } from './range.ts'
import { NodeIterator, TreeWalker } from './traversal.ts'
import { runDocumentsReleased, runNodesFreed, runRealmReleased } from './release.ts'
import {
  Element as ShadowElement,
  Text as ShadowText,
  assignedSlot,
  fireSlotChanges,
  takeSignalSlots,
  slotChildrenChanged,
  forgetShadowNodes,
  hasShadowRoots,
  refreshSlots,
  registerParsedShadowRoots,
  trackShadowRoot,
  shadowHost,
  shadowImplementations,
  shadowInfo,
} from './shadow.ts'
import {
  CustomElementRegistry,
  adopted,
  cloned as clonedCustomElements,
  connected,
  disconnected,
  htmlConstructor,
  forgetNodes,
  moved,
  registryFor,
  registryImplementations,
  syncFormAssociated,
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
  ...enumeratedAttribute('shadowRootMode', 'shadowrootmode', ['open', 'closed'], '', ''),
  ...enumeratedAttribute('shadowRootSlotAssignment', 'shadowrootslotassignment', ['named', 'manual'], 'named', 'named'),
  get_content(R: Realm, self: Platform): object {
    const id = NodeImpl.id(self as NodeImpl)
    const contents = binding.templateContents(id)
    hooks.adoptRealm(ownerDocumentOf(contents), R)
    retainDocument(ownerDocumentOf(contents), retain(id))
    const extra = NodeImpl.extra(self as NodeImpl)
    if (extra.content === undefined || nodeIdOf(extra.content as object) !== contents) {
      extra.content = wrap(contents)!
    }
    return extra.content as object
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
  HTMLBaseElement,
  HTMLTitleElement,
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
hooks.setAttributeValue = setAttributeValue
hooks.createAttr = (R, document, namespace, prefix, localName, value) =>
  createAttr(R, document, namespace, prefix, localName, value)
hooks.createUninitializedEvent = (R, iface) => {
  const event =
    iface === IFACE.BeforeUnloadEvent || iface === IFACE.TextEvent
      ? createEvent(R, iface, '', { bubbles: false, cancelable: false, composed: false })
      : Reflect.construct(R.classes[iface], [''])
  eventState(Platform.unwrap(event)!).flags &= ~INITIALIZED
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
hooks.shadowActiveElement = (root) => activeElement(root)
hooks.hasFocus = () => true
hooks.designMode = (document) => documentStates[document]?.designMode === true
hooks.setTimeout = queueTask
hooks.anyShadowRoots = hasShadowRoots
hooks.shadowHost = shadowHost
hooks.shadowMode = (root) => (shadowInfo(root).closed ? 'closed' : 'open')
hooks.delegatesFocus = (root) => shadowInfo(root).delegatesFocus
hooks.assignedSlot = assignedSlot
hooks.shadowRootOf = (id) => binding.shadowRoot(id)
hooks.registerParsedShadowRoots = registerParsedShadowRoots
hooks.trackShadowRoot = trackShadowRoot
hooks.takeSignalSlots = takeSignalSlots
hooks.slotChildrenChanged = slotChildrenChanged
hooks.paddingOrigin = paddingOrigin
hooks.scrollToFragment = scrollToFragment
hooks.borderBox = (id) => {
  const box = clientBox(id)
  return box === null ? null : [box.x, box.y, box.width, box.height]
}
hooks.fireSlotChanges = fireSlotChanges
hooks.attributeChanged = (R, id, localName, namespace, oldValue, value) => {
  noteAttribute(localName)
  if (namespace === null && localName === 'style') {
    noteStyleAttribute(id, value)
  }
  if (R.window !== undefined && renderingWanted(R)) {
    scheduleRendering(R)
  }
  if (
    namespace === null &&
    (localName === 'open' || localName === 'name') &&
    namespaceOf(id) === NS_HTML &&
    (elementLocalName(id) === 'dialog' || elementLocalName(id) === 'details')
  ) {
    openElementAttributeChanged(id, localName, oldValue, value)
  }
  if (namespace === null && localName === 'autofocus' && value !== null) {
    enableMutationLog()
  }
  if (namespace === null && localName === 'popover') {
    popoverAttributeChanged(R, id)
  } else if (namespace === null && localName === 'inert' && value !== null) {
    inertFixup(id)
  } else if (namespace === null) {
    ariaReferenceChanged(id, localName)
    if ((localName === 'interestfor' || localName === 'id') && oldValue !== value) {
      interestAttributeChanged(id, localName)
    }
  }
  if (namespace === null && localName.startsWith('on')) {
    attributeHandlerChanged(R, id, localName.slice(2), value)
  }
  if (hasShadowRoots() && (localName === 'slot' || localName === 'name')) {
    refreshSlots()
  }
  if (
    namespace === null &&
    (localName === 'checked' ||
      localName === 'selected' ||
      localName === 'size' ||
      localName === 'multiple' ||
      localName === 'disabled' ||
      localName === 'type' ||
      localName === 'name' ||
      localName === 'form' ||
      localName === 'alpha' ||
      localName === 'colorspace')
  ) {
    controlAttributeChanged(R, id, localName, value)
  }
  if (
    value !== null &&
    elementLocalName(id) === 'script' &&
    (namespaceOf(id) === NS_SVG
      ? localName === 'href' && (namespace === null || namespace === 'http://www.w3.org/1999/xlink')
      : localName === 'src' && namespace === null)
  ) {
    scriptSourceSet(id)
  }
  const embedding = namespaceOf(id) === NS_HTML ? elementLocalName(id) : ''
  if (
    localName === 'src' ||
    localName === 'srcdoc' ||
    (localName === 'data' && embedding === 'object') ||
    (localName === 'type' &&
      (embedding === 'embed' || (embedding === 'object' && getAttributeValue(id, 'data') === null)))
  ) {
    hooks.frameAttributeChanged(id)
  } else if (localName === 'width' || localName === 'height' || localName === 'style') {
    hooks.frameResized(id)
  }
  if (['href', 'rel', 'disabled', 'type'].includes(localName) && elementLocalName(id) === 'link') {
    if (localName === 'disabled' && value === null) {
      linkDisabledRemoved(id)
    }
    loadLink(id, true)
  }
  canvasAttributeChanged(id, localName)
  noteDrawableChange(R)
  imageAttributeChanged(id, localName, oldValue, value)
  if (namespace === null) {
    mediaAttributeChanged(R, id, localName, oldValue, value)
  }
}
Object.assign(implementations.Element, ShadowElement)
Object.assign(implementations.Text, ShadowText)

hooks.afterMutation = (R) => {
  syncFormAssociated()
  runInsertionSteps()
  removeDisconnectedFullscreen()
  hideRemovedPopovers(R)
  hooks.reconcileFrames()
  syncResources()
  flushSelectedContent(R)
  if (hasShadowRoots()) {
    refreshSlots()
  }
  for (const document of focusedDocuments()) {
    const focused = documentState(document).activeElement
    if (focused !== 0 && (read(focused, KIND) & CONNECTED) === 0) {
      focusFixup(document, focused)
    }
  }
  if (R.window !== undefined && renderingWanted(R)) {
    scheduleRendering(R)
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
const isCookieAverse = (document: number): boolean => {
  const { browsingContext, url } = documentState(document)
  return !browsingContext || !/^https?:/i.test(url)
}
hooks.getCookie = (document) => {
  if (isCookieAverse(document)) {
    return ''
  }
  const store = documentRealms[document]?.cookies
  return store === undefined ? documentState(document).cookie.join('; ') : store.get(documentState(document).url)
}
const isCookieControl = (character: string): boolean => {
  const code = character.charCodeAt(0)
  return code === 0x7f || (code < 0x20 && code !== 0x09)
}
hooks.setCookie = (document, value) => {
  if (isCookieAverse(document) || [...value].some(isCookieControl)) {
    return
  }
  const store = documentRealms[document]?.cookies
  if (store !== undefined) {
    store.set(documentState(document).url, value)
    return
  }
  const pair = value.split(';')[0].replace(/^[\t ]+|[\t ]+$/g, '')
  const separator = pair.indexOf('=')
  const name = separator === -1 ? '' : pair.slice(0, separator).replace(/[\t ]+$/, '')
  if (pair === '') {
    return
  }
  const state = documentState(document)
  state.cookie = state.cookie.filter((cookie) => (cookie.includes('=') ? cookie.split('=')[0] : '') !== name)
  if (!/;\s*max-age=0\b/i.test(value) && !/;\s*expires=Thu, 01 Jan 1970/i.test(value)) {
    state.cookie.push(pair)
  }
}
hooks.allCollection = (R, self) => Document.getElementsByTagName(R, self, '*')
hooks.hasActivationBehavior = (id) => hasActivationBehavior(id) || isCapabilityElement(id)
hooks.disabledFormControl = isDisabledFormControl
hooks.legacyPreActivation = (R, id) => legacyPreActivation(R, id)
hooks.legacyCanceledActivation = (R, id, _event, saved) => legacyCanceledActivation(R, id, saved)
hooks.activationBehavior = (R, id, event, target) => {
  const handled = activationBehavior(R, id, event)
  invokerActivation(R, id, nodeIdOf(target))
  capabilityActivation(R, id, event)
  return handled
}
setWrapperLookup(peekWrapper)
setLabelClick((R, control, event) => {
  const target = Reflect.get(Platform.unwrap(event)!, 'target') as object | null
  const targetId = target === null ? 0 : nodeIdOf(target)
  if (targetId !== 0 && isInclusiveAncestorOf(control, targetId)) {
    return false
  }
  const source = eventState(Platform.unwrap(event)!)
  if (isFocusable(control)) {
    focus(R, control, source.trusted ? { focusVisible: false } : {})
  }
  hooks.click(R, control, source.trusted ? source.init : undefined)
  return true
})
hooks.afterClone = (R, source, copy, deep, fallback) => {
  if (kindOf(source) === DOCUMENT_NODE) {
    const { url, origin, contentType, encoding, aboutBaseURL } = documentState(source)
    registerDocument(
      realmOf(source),
      copy,
      { url, origin, contentType, encoding, aboutBaseURL, baseURLOverride: baseURL(source) },
      documentInterfaces[source],
    )
  }
  clonedCustomElements(source, copy, deep, (fallback ?? null) as Parameters<typeof clonedCustomElements>[3])
  if (!deep) {
    cloneControlState(source, copy)
    return
  }
  for (let a = source, b = copy; a !== 0 && b !== 0; a = followingNode(a, source), b = followingNode(b, copy)) {
    cloneControlState(a, b)
  }
}
const clicking = new Set<number>()
hooks.click = (R, id, source) => {
  if (isDisabledFormControl(id) || clicking.has(id)) {
    return
  }
  clicking.add(id)
  try {
    clickElement(R, id, source)
  } finally {
    clicking.delete(id)
  }
}
const clickElement = (R: Realm, id: number, source?: Record<string, unknown>): void => {
  const element = wrap(id)!
  const event = createEvent(
    R,
    IFACE.PointerEvent ?? IFACE.MouseEvent,
    'click',
    {
      detail: 1,
      pointerId: -1,
      pointerType: '',
      ...source,
      bubbles: true,
      cancelable: true,
      composed: true,
      relatedTarget: null,
      view: R.window === undefined ? null : windowObject(R.window),
    },
    undefined,
    source !== undefined,
  )
  dispatch(R, Platform.unwrap(event)!, element)
}

implementations.CSSStyleDeclaration = CSSStyleDeclaration
implementations.Selection = Selection
implementations.CSS = CSS
for (const name of ['HTMLAnchorElement', 'HTMLAreaElement']) {
  implementations[name] = { ...implementations[name], ...HyperlinkElementUtils }
}
implementations.HTMLAnchorElement.get_text = Node.get_textContent
implementations.HTMLAnchorElement.set_text = Node.set_textContent
implementations.XPathResult = XPathResult
implementations.XPathExpression = XPathExpression
implementations.XPathEvaluator = XPathEvaluator
implementations.DOMParser = DOMParser
implementations.XMLSerializer = XMLSerializer
implementations.Sanitizer = Sanitizer
Object.assign(implementations.Element, ElementHTMLInsertion, ChildNodeHTMLInsertion)
Object.assign(implementations.CharacterData, ChildNodeHTMLInsertion)
Object.assign(implementations.ShadowRoot, ShadowRootHTMLInsertion)
Object.assign(implementations.Document, DocumentParsing)
Object.assign(implementations, fileImplementations, dataTransferImplementations)
Object.assign(implementations, xhrImplementations, webSocketImplementations, observableImplementations)
Object.assign(implementations.EventTarget, ObservableEventTarget)
Object.assign(implementations.Document, XPathEvaluatorBase)
implementations.Document.getSelection = (R: Realm, self: Platform) => getSelection(R, NodeImpl.id(self as NodeImpl))
implementations.Window.getSelection = (R: Realm) => getSelection(R, R.document)
implementations.Document.write = (R: Realm, self: Platform, ...text: string[]) =>
  documentWrite(R, idOfSelf(self), text.join(''))
implementations.Document.writeln = (R: Realm, self: Platform, ...text: string[]) =>
  documentWrite(R, idOfSelf(self), `${text.join('')}\n`)
implementations.Document.close = (R: Realm, self: Platform) => documentClose(R, idOfSelf(self))
implementations.Document.open = (R: Realm, self: Platform, ...args: string[]) => {
  if (args.length === 3) {
    return Reflect.apply(Reflect.get(R.global, 'open') as Function, R.global, args)
  }
  documentOpen(R, idOfSelf(self))
  return self
}
implementations.Element.get_innerHTML = (R: Realm, self: Platform) => innerMarkup(R, self)
implementations.Element.get_outerHTML = (R: Realm, self: Platform) => outerMarkup(R, self)
implementations.CSSStyleProperties = CSSStyleProperties
implementations.CSSFontFaceDescriptors = CSSFontFaceDescriptors
implementations.CSSPageDescriptors = CSSPageDescriptors
implementations.CSSPositionTryDescriptors = CSSPositionTryDescriptors
implementations.HTMLElement.get_style = (R: Realm, self: Platform) => inlineStyle(R, self)
const loadingAttribute = {
  get_loading: (_: Realm, self: Platform) =>
    getAttributeValue(idOfSelf(self), 'loading')?.toLowerCase() === 'lazy' ? 'lazy' : 'eager',
  set_loading: (R: Realm, self: Platform, value: string) => setAttributeValue(R, idOfSelf(self), 'loading', value),
}
const referrerPolicy = enumeratedAttribute(
  'referrerPolicy',
  'referrerpolicy',
  [
    '',
    'no-referrer',
    'no-referrer-when-downgrade',
    'same-origin',
    'origin',
    'strict-origin',
    'origin-when-cross-origin',
    'strict-origin-when-cross-origin',
    'unsafe-url',
  ],
  '',
  '',
)
const crossOrigin = enumeratedAttribute(
  'crossOrigin',
  'crossorigin',
  ['anonymous', 'use-credentials'],
  null,
  'anonymous',
  {
    '': 'anonymous',
  },
)
const fetchPriority = enumeratedAttribute('fetchPriority', 'fetchpriority', ['high', 'low', 'auto'], 'auto', 'auto')
const enumerations: Record<string, Record<string, Function>[]> = {
  HTMLAnchorElement: [referrerPolicy],
  HTMLAreaElement: [referrerPolicy],
  HTMLIFrameElement: [referrerPolicy],
  HTMLImageElement: [
    referrerPolicy,
    crossOrigin,
    fetchPriority,
    enumeratedAttribute('decoding', 'decoding', ['sync', 'async', 'auto'], 'auto', 'auto'),
  ],
  HTMLLinkElement: [
    referrerPolicy,
    crossOrigin,
    fetchPriority,
    enumeratedAttribute(
      'as',
      'as',
      [
        'fetch',
        'audio',
        'document',
        'embed',
        'font',
        'image',
        'manifest',
        'object',
        'report',
        'script',
        'sharedworker',
        'style',
        'track',
        'video',
        'worker',
        'xslt',
      ],
      '',
      '',
    ),
  ],
  HTMLScriptElement: [referrerPolicy, crossOrigin, fetchPriority],
  HTMLInputElement: [
    enumeratedAttribute('colorSpace', 'colorspace', ['limited-srgb', 'display-p3'], 'limited-srgb', 'limited-srgb'),
  ],
  HTMLTableCellElement: [enumeratedAttribute('scope', 'scope', ['row', 'col', 'rowgroup', 'colgroup'], '', '')],
  HTMLElement: [
    nonceAttribute,
    enumeratedAttribute(
      'inputMode',
      'inputmode',
      ['none', 'text', 'tel', 'url', 'email', 'numeric', 'decimal', 'search'],
      '',
      '',
    ),
    enumeratedAttribute(
      'enterKeyHint',
      'enterkeyhint',
      ['enter', 'done', 'go', 'next', 'previous', 'search', 'send'],
      '',
      '',
    ),
  ],
  SVGElement: [nonceAttribute],
  MathMLElement: [nonceAttribute],
}
for (const [name, entries] of Object.entries(enumerations)) {
  const target = (implementations[name] ??= {})
  for (const [key, value] of Object.entries(Object.assign({}, ...entries))) {
    target[key] ??= value
  }
}
implementations.HTMLImageElement = { ...implementations.HTMLImageElement, ...loadingAttribute }
implementations.HTMLScriptElement = {
  ...implementations.HTMLScriptElement,
  get_src: (_: Realm, self: Platform) => reflect.url(self, 'src'),
  set_src: (R: Realm, self: Platform, value: string) => setAttributeValue(R, idOfSelf(self), 'src', value),
  get_text(_: Realm, self: Platform): string {
    let text = ''
    for (let child = firstChildOf(idOfSelf(self)); child !== 0; child = nextSiblingOf(child)) {
      if (kindOf(child) === TEXT_NODE) {
        text += binding.textContent(child) ?? ''
      }
    }
    return text
  },
  set_text: (R: Realm, self: Platform, value: string) => mutations.replaceAllWithText(R, idOfSelf(self), value),
  static_supports: (_: Realm, type: string) =>
    type === 'classic' || (modulesSupported && (type === 'module' || type === 'importmap')),
  get_async: (_: Realm, self: Platform) => scriptAsync(idOfSelf(self)),
  set_async(R: Realm, self: Platform, value: boolean): void {
    const id = idOfSelf(self)
    setScriptAsync(id)
    if (value) {
      setAttributeValue(R, id, 'async', '')
    } else {
      removeAttributeValue(R, id, 'async')
    }
  },
}
function contentDocument(R: Realm, element: number): object | null {
  const window = hooks.contentWindow(element)
  const document = window === null ? null : (Reflect.get(window, 'document') as object)
  return document !== null && sameOriginDomain(nodeIdOf(document), R.document) ? document : null
}

function svgDocument(R: Realm, element: number): object | null {
  const document = contentDocument(R, element)
  return document !== null && documentState(nodeIdOf(document)).contentType === 'image/svg+xml' ? document : null
}

const frameElement = {
  ...loadingAttribute,
  get_srcdoc: (_: Realm, self: Platform) => getAttributeValue(idOfSelf(self), 'srcdoc') ?? '',
  set_srcdoc: (R: Realm, self: Platform, value: string) => setAttributeValue(R, idOfSelf(self), 'srcdoc', value),
  get_contentWindow: (_: Realm, self: Platform) => hooks.contentWindow(idOfSelf(self)),
  get_contentDocument: (R: Realm, self: Platform) => contentDocument(R, idOfSelf(self)),
  getSVGDocument: (R: Realm, self: Platform) => svgDocument(R, idOfSelf(self)),
}
implementations.HTMLIFrameElement = { ...implementations.HTMLIFrameElement, ...frameElement }
implementations.HTMLFrameElement = { ...implementations.HTMLFrameElement, ...frameElement }
implementations.MathMLElement = {
  ...implementations.MathMLElement,
  get_dataset: HTMLElement.get_dataset,
  get_tabIndex: HTMLElement.get_tabIndex,
  get_autofocus: HTMLElement.get_autofocus,
  focus: HTMLElement.focus,
  blur: HTMLElement.blur,
  get_style: (R: Realm, self: Platform) => inlineStyle(R, self),
}
implementations.HTMLObjectElement = {
  ...implementations.HTMLObjectElement,
  get_contentWindow: (_: Realm, self: Platform) => hooks.contentWindow(idOfSelf(self)),
  get_contentDocument: (R: Realm, self: Platform) => contentDocument(R, idOfSelf(self)),
  getSVGDocument: (R: Realm, self: Platform) => svgDocument(R, idOfSelf(self)),
}
implementations.HTMLEmbedElement = {
  ...implementations.HTMLEmbedElement,
  getSVGDocument: (R: Realm, self: Platform) => svgDocument(R, idOfSelf(self)),
}
implementations.SVGElement = {
  get_dataset: HTMLElement.get_dataset,
  get_tabIndex: HTMLElement.get_tabIndex,
  get_autofocus: HTMLElement.get_autofocus,
  focus: HTMLElement.focus,
  blur: HTMLElement.blur,
  get_style: (R: Realm, self: Platform) => inlineStyle(R, self),
  get_ownerSVGElement(_: Realm, self: Platform): object | null {
    for (let id = parentOf(idOfSelf(self)); id !== 0 && kindOf(id) === ELEMENT_NODE; id = parentOf(id)) {
      if (namespaceOf(id) === NS_SVG && elementLocalName(id) === 'svg') {
        return wrap(id)
      }
    }
    return null
  },
}
for (const name of NAMES) {
  if (name.startsWith('SVG') && name.endsWith('Element')) {
    implementations[name] ??= {}
  }
}
implementations.Window.getComputedStyle = (R: Realm, _self: Platform, element: object, pseudo?: string | null) =>
  computedStyle(R, element, pseudo)

for (const [name, entry] of Object.entries(cssomImplementations)) {
  implementations[name] = { ...implementations[name], ...entry }
}
implementations.Document.get_styleSheets = styleSheets
implementations.Document.get_rootElement = (_: Realm, self: Platform) => {
  const root = documentElementOf(NodeImpl.id(self as NodeImpl))
  return root !== 0 && namespaceOf(root) === NS_SVG && elementLocalName(root) === 'svg' ? wrap(root) : null
}
implementations.Document.get_adoptedStyleSheets = adoptedSheets
implementations.Document.set_adoptedStyleSheets = setAdoptedSheets
implementations.ShadowRoot = {
  ...implementations.ShadowRoot,
  get_styleSheets: styleSheets,
  get_adoptedStyleSheets: adoptedSheets,
  set_adoptedStyleSheets: setAdoptedSheets,
}
implementations.HTMLStyleElement = {
  ...implementations.HTMLStyleElement,
  get_sheet: ownerSheet,
  get_disabled(_: Realm, self: Platform): boolean {
    const sheet = binding.sheetForOwner(idOfSelf(self))
    return sheet !== 0 && binding.sheetDisabled(sheet)
  },
  set_disabled(_: Realm, self: Platform, value: boolean): void {
    const sheet = binding.sheetForOwner(idOfSelf(self))
    if (sheet !== 0) {
      binding.setSheetDisabled(sheet, value)
    }
  },
}
implementations.HTMLLinkElement = {
  ...implementations.HTMLLinkElement,
  get_sheet: ownerSheet,
  get_relList: (R: Realm, self: Platform) =>
    tokenList(R, self, 'rel', ['alternate', 'expect', 'modulepreload', 'stylesheet']),
}
const linkRelList = {
  get_relList: (R: Realm, self: Platform) => tokenList(R, self, 'rel', ['noopener', 'noreferrer', 'opener']),
}
for (const name of ['HTMLAnchorElement', 'HTMLAreaElement', 'HTMLFormElement']) {
  implementations[name] = { ...implementations[name], ...linkRelList }
}

for (const [name, entry] of Object.entries(formImplementations)) {
  implementations[name] = { ...implementations[name], ...entry }
}
implementations.HTMLDialogElement = { ...implementations.HTMLDialogElement, ...HTMLDialogElement }
for (const group of [
  renderingImplementations,
  animationImplementations,
  scrollTimelineImplementations,
  geometryImplementations,
  canvasImplementations(),
  drawableImplementations(),
  matrixImplementations(),
  { HTMLImageElement, SVGImageElement: { decode: HTMLImageElement.decode }, Window: { createImageBitmap } },
  tableImplementations,
  popoverImplementations,
  invokerImplementations,
  interestImplementations,
  inputImplementations,
  capabilityImplementations,
  fullscreenImplementations,
  elementInternalsImplementations,
  ariaImplementations,
  registryImplementations,
  embeddedImplementations,
  fontImplementations(),
  typedOMImplementations,
  workletImplementations,
  { OpaqueRange, HTMLInputElement: ValueRangeElement, HTMLTextAreaElement: ValueRangeElement },
] as Record<string, Record<string, unknown>>[]) {
  for (const [name, entry] of Object.entries(group)) {
    implementations[name] = { ...implementations[name], ...entry }
  }
}

function staticNodeListLive(R: Realm, root: number, filter: (id: number) => boolean): object {
  const list = tie(staticNodeList(R, []), root)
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

export { namespaceOf, NS_HTML, elementLocalName }

hooks.htmlConstructor = htmlConstructor
hooks.insertedFromLog = (node) => {
  connected(node)
  selectedContentInserted(node)
  radiosInserted(node)
  noteInsertedNode(node)
  pictureChildInserted(node)
  mediaChildInserted(node)
}
hooks.removedFromLog = (node, parent, previous, next) => {
  selectedContentRemoved(node, parent)
  if ((read(parent, KIND) & CONNECTED) !== 0) {
    disconnected(node)
    noteRemovedNode(node)
    focusRemoved(node, parent)
    pointerRemoved(node, parent)
    mediaRemoved(node)
  }
  pictureChildRemoved(node, parent, next)
  mediaChildRemoved(node, parent, previous)
}
hooks.adoptedFromLog = (node, oldDocument) => {
  adopted(node, oldDocument)
  imagesAdopted(node)
}
hooks.movedFromLog = (node) => {
  moved(node)
  mediaChildInserted(node)
  selectedContentMoved(node)
}
implementations.Window.get_customElements = (R: Realm) => registryFor(R)

let reporting = false

function errorLocation(error: unknown): [string, number, number] {
  let stack: unknown
  try {
    stack = typeof error === 'object' && error !== null ? (error as { stack?: unknown }).stack : undefined
  } catch {
    stack = undefined
  }
  const match =
    typeof stack === 'string'
      ? /^\s+at (?:.*? \()?((?:https?|blob|data|about):[^\s()]*?):(\d+):(\d+)\)?$/m.exec(stack)
      : null
  return match === null ? ['', 0, 0] : [match[1], Number(match[2]), Number(match[3])]
}

hooks.reportException = (R, error, muted) => {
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
    const [filename, lineno, colno] = errorLocation(error)
    const init = muted
      ? { message: 'Script error.', filename: '', lineno: 0, colno: 0, error: null }
      : { message, filename, lineno, colno, error }
    const event = createEvent(
      R,
      IFACE.ErrorEvent,
      'error',
      { bubbles: false, cancelable: true, composed: false, ...init },
      undefined,
      true,
    )
    if (dispatch(R, Platform.unwrap(event)!, windowObject(R.window))) {
      if (R.onError === undefined) {
        output.error(error)
      } else {
        R.onError(error)
      }
    }
  } finally {
    reporting = false
  }
}

export function releaseRealm(R: Realm): void {
  for (const child of R.children) {
    closeWindow(EventTargetStateImpl.state(child.window!))
    releaseRealm(child)
  }
  R.children = []
  hooks.forgetFrames(R)
  runRealmReleased(R)
  const documents: number[] = []
  documentRealms.forEach((realm, id) => {
    if (realm === R) {
      documents.push(id)
    }
  })
  releaseDocuments(documents)
}

function releaseDocuments(documents: number[]): void {
  const released = binding.releaseDocuments(documents)
  for (const id of released) {
    documentStates[id] = undefined
  }
  forgetReleased(released)
  forgetSheets(documents)
  forgetModal(documents)
  forgetAutofocus(documents)
  forgetPopovers(documents)
  forgetFonts(documents)
  for (const document of documents) {
    focusedDocuments().delete(document)
    forgetSelection(document)
  }
  forgetNodes(released)
  forgetNonces(released)
  forgetSubmissionValues(released)
  forgetPopovers(released)
  forgetCapabilities(released)
  forgetPickers(released)
  forgetPastNames(released)
  forgetFullscreen(documents)
  forgetFullscreen(released)
  forgetObservedNodes(released)
  forgetShadowNodes(released)
  forgetCanvases(released)
  forgetDrawables(released)
  forgetImages(released)
  forgetResources(released)
  forgetCreatedState(released)
  runDocumentsReleased(documents)
  runNodesFreed(released)
}

onNodesReleased((ids) => {
  forgetReleased(ids)
  forgetNonces(ids)
  forgetSubmissionValues(ids)
  forgetNodes(ids)
  forgetPopovers(ids)
  forgetCapabilities(ids)
  forgetPickers(ids)
  forgetPastNames(ids)
  forgetObservedNodes(ids)
  forgetShadowNodes(ids)
  forgetCanvases(ids)
  forgetDrawables(ids)
  forgetImages(ids)
  forgetResources(ids)
  forgetCreatedState(ids)
  runNodesFreed(ids)
}, hasShadowRoots)

function forgetCreatedState(ids: Uint32Array): void {
  forgetAttrBoundaries(ids)
  forgetOpaqueRanges(ids)
  forgetInstructionAttributes(ids)
}

onCollected((document) => {
  if (documentRealms[document] !== undefined && !binding.hasParser(document) && !binding.isTemplateOwner(document)) {
    releaseDocuments([document])
  }
})
