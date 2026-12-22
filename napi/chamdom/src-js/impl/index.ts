import { IFACE, NAMES } from '../generated/ids';
import { DOMExceptionImpl } from '../errors';
import {
  NamespaceCode,
  NodeField,
  NodeFlag,
  NodeType,
  binding,
  elementLocalName,
  localNameOf,
  namespaceOf,
  read,
} from '../native';
import { forgetInstructionAttributes, mutations } from './mutations';
import { enumeratedAttribute, reflect } from './reflect';
import { EventTargetStateImpl, NodeImpl, StateImpl, WindowImpl } from '../objects';
import { Platform, create } from '../platform';
import {
  documentInterfaces,
  documentRealm,
  forgetReleased,
  onCollected,
  onNodesReleased,
  onRealmCollected,
  ownerDocumentOf,
  peekWrapper,
  realmOf,
  retain,
  retainDocument,
  takeRealmDocuments,
  wrap,
  nodeId as nodeIdOf,
} from '../wrap';
import { Attr, createAttr } from './attr';
import { HTMLCollection, NodeList } from './collections';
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
} from './document';
import {
  DOMTokenList,
  Element,
  NamedNodeMap,
  forgetNonces,
  getAttributeValue,
  hideNonce,
  nonceAttribute,
  removeAttributeValue,
  setAttributeValue,
  tokenList,
} from './element';
import {
  EventFlag,
  attributeHandlerChanged,
  createEvent,
  dispatch,
  eventImplementations,
  eventState,
  windowObject,
} from './events';
import {
  activeElement,
  focus,
  focusFixup,
  focusRemoved,
  focusedDocuments,
  forgetAutofocus,
  inertFixup,
  isFocusable,
} from './focus';
import { ObservableEventTarget, observableImplementations } from './observable';
import { OpaqueRange, ValueRangeElement, forgetOpaqueRanges } from './opaque-range';
import { hooks } from './hooks';
import { DOMStringMap, HTMLElement, HyperlinkElementUtils } from './html';
import { HTML_ELEMENT_INTERFACES } from './html-elements';
import {
  documentElementOf,
  idOfSelf,
  CDATASection,
  CharacterData,
  Comment,
  DocumentFragment,
  DocumentType,
  Node,
  ProcessingInstruction,
  Text,
} from './node';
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
} from '../loader';
import { modulesSupported } from '../modules';
import { cookieContext } from './fetch';
import { closeWindow, queueTask, windowImplementations } from './window';
import { Selection, forgetSelection, getSelection } from './selection';
import { XPathEvaluator, XPathEvaluatorBase, XPathExpression, XPathResult } from './xpath';
import { DOMParser, DocumentParsing, XMLSerializer, innerMarkup, outerMarkup } from './parsing';
import { ChildNodeHTMLInsertion, ElementHTMLInsertion, ShadowRootHTMLInsertion } from './insertion';
import { Sanitizer } from './sanitizer';
import { dataTransferImplementations } from './data-transfer';
import { fileImplementations } from './file';
import { webSocketImplementations } from './websocket';
import { xhrImplementations } from './xhr';
import { clientBox, geometryImplementations, paddingOrigin, scrollToFragment } from './geometry';
import { canvasAttributeChanged, canvasImplementations, createImageBitmap } from './canvas';
import { drawableImplementations, noteDrawableChange } from './drawable';
import { tableImplementations } from './tables';
import { elementInternalsImplementations } from './element-internals';
import { ariaImplementations, ariaReferenceChanged, REFERENCE_ATTRIBUTES } from './aria';
import {
  embeddedImplementations,
  mediaAttributeChanged,
  mediaChildInserted,
  mediaChildRemoved,
  mediaRemoved,
} from './embedded';
import { matrixImplementations } from './matrix';
import {
  HTMLImageElement,
  SOURCE_ATTRIBUTES,
  imageAttributeChanged,
  imagesAdopted,
  pictureChildInserted,
  pictureChildRemoved,
} from './image';
import { fontImplementations } from './fonts';
import { typedOMImplementations } from './typed-om';
import { workletImplementations } from './worklet';
import { STATE_ATTRIBUTES, noteAttribute } from './states';
import { forgetFullscreen, fullscreenImplementations, removeDisconnectedFullscreen } from './fullscreen';
import { hasTopLayers } from './top-layer';
import {
  HTMLDialogElement,
  forgetModal,
  openElementAttributeChanged,
  noteInsertedNode,
  noteRemovedNode,
  runInsertionSteps,
} from './dialog';
import { forgetPopovers, hideRemovedPopovers, popoverAttributeChanged, popoverImplementations } from './popover';
import { interestAttributeChanged, interestImplementations } from './interest';
import { invokerActivation, invokerImplementations } from './invokers';
import { inputImplementations, pointerRemoved } from './trusted-input';
import { forgetPickers } from './picker';
import { renderingImplementations, renderingWanted, scheduleRendering } from './rendering';
import { animationImplementations, noteStyleAttribute } from './animations';
import { scrollTimelineImplementations } from './scroll-timelines';
import { capabilityActivation, capabilityImplementations, forgetCapabilities, isCapabilityElement } from './capability';
import {
  CSS,
  CSSFontFaceDescriptors,
  CSSPageDescriptors,
  CSSPositionTryDescriptors,
  CSSStyleDeclaration,
  CSSStyleProperties,
  computedStyle,
  inlineStyle,
} from './style';
import { adoptedSheets, cssomImplementations, ownerSheet, setAdoptedSheets, styleSheets } from './cssom';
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
} from './forms';
import { flushSelectedContent, selectedContentInserted, selectedContentMoved, selectedContentRemoved } from './select';
import { forgetSubmissionValues } from './submission';
import {
  following as followingNode,
  isInclusiveAncestor as isInclusiveAncestorOf,
  firstChildOf,
  kindOf,
  nextSiblingOf,
  parentOf,
} from './tree';
import { MutationObserver, MutationRecord, enableMutationLog, forgetObservedNodes } from './observers';
import { AbstractRange, NodeRange, Range, StaticRange, forgetAttrBoundaries } from './range';
import { NodeIterator, TreeWalker } from './traversal';
import { runDocumentsReleased, runNodesFreed, runRealmReleased } from './release';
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
} from './shadow';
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
} from './custom-elements';
import { applyCallable, constructObject, getProperty, isCallable } from '../schemas';
import type { AnyConstructor, Callable } from '../types/common';
import type { CookieContext, CookieStore } from '../types/network';
import type { Realm } from '../types/realm';

const DOMException = {
  construct: (R: Realm, newTarget: AnyConstructor, message: string, name: string): object => {
    const exception = create(R, IFACE.DOMException, DOMExceptionImpl, [{ message, name }], newTarget);
    Error.captureStackTrace(exception, DOMException.construct);
    return exception;
  },
  get_name: (_: Realm, self: Platform) => StateImpl.state(self as DOMExceptionImpl).name,
  get_message: (_: Realm, self: Platform) => StateImpl.state(self as DOMExceptionImpl).message,
  get_code: (_: Realm, self: Platform) => LEGACY_CODES[StateImpl.state(self as DOMExceptionImpl).name] ?? 0,
};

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
};

const HTMLTemplateElement = {
  ...enumeratedAttribute('shadowRootMode', 'shadowrootmode', ['open', 'closed'], '', ''),
  ...enumeratedAttribute('shadowRootSlotAssignment', 'shadowrootslotassignment', ['named', 'manual'], 'named', 'named'),
  get_content(R: Realm, self: Platform): object {
    const id = NodeImpl.id(self as NodeImpl);
    const contents = binding.templateContents(id);
    hooks.adoptRealm(ownerDocumentOf(contents), R);
    retainDocument(ownerDocumentOf(contents), retain(id));
    const extra = NodeImpl.extra(self as NodeImpl);
    if (extra.content === undefined || nodeIdOf(extra.content as object) !== contents) {
      extra.content = wrap(contents)!;
    }
    return extra.content as object;
  },
};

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
  NodeRange,
  Range,
  StaticRange,
  CustomElementRegistry,
  ...shadowImplementations,
};

for (const name of HTML_ELEMENT_INTERFACES) {
  implementations[name] ??= {};
}

hooks.isRootOrBody = (id) => {
  const document = ownerDocumentOf(id);
  return id === documentElementOf(document) || id === bodyOf(document);
};
hooks.baseURL = (document) => baseURL(document);
hooks.setAttributeValue = setAttributeValue;
hooks.createAttr = (R, document, namespace, prefix, localName, value) =>
  createAttr(R, document, namespace, prefix, localName, value);
hooks.createUninitializedEvent = (R, iface) => {
  const event =
    iface === IFACE.BeforeUnloadEvent || iface === IFACE.TextEvent
      ? createEvent(R, iface, '', { bubbles: false, cancelable: false, composed: false })
      : constructObject(R.classes[iface] ?? R.ensureClass(iface), ['']);
  eventState(Platform.unwrap(event)!).flags &= ~EventFlag.INITIALIZED;
  return event;
};
hooks.defaultView = (document) => {
  const R = realmOf(document);
  return R.document === document && R.window !== undefined ? windowObject(R.window) : null;
};
hooks.documentLocation = (document) => {
  const R = realmOf(document);
  if (R.document !== document || R.window === undefined) {
    return null;
  }
  return Reflect.get(windowObject(R.window), 'location');
};
hooks.activeElement = (document) => activeElement(document);
hooks.shadowActiveElement = (root) => activeElement(root);
hooks.hasFocus = () => true;
hooks.designMode = (document) => documentStates[document]?.designMode === true;
hooks.setTimeout = queueTask;
hooks.anyShadowRoots = hasShadowRoots;
hooks.shadowHost = shadowHost;
hooks.shadowMode = (root) => (shadowInfo(root).closed ? 'closed' : 'open');
hooks.delegatesFocus = (root) => shadowInfo(root).delegatesFocus;
hooks.assignedSlot = assignedSlot;
hooks.shadowRootOf = (id) => binding.shadowRoot(id);
hooks.registerParsedShadowRoots = registerParsedShadowRoots;
hooks.trackShadowRoot = trackShadowRoot;
hooks.takeSignalSlots = takeSignalSlots;
hooks.slotChildrenChanged = slotChildrenChanged;
hooks.paddingOrigin = paddingOrigin;
hooks.scrollToFragment = scrollToFragment;
hooks.borderBox = (id) => {
  const box = clientBox(id);
  return box === null ? null : [box.x, box.y, box.width, box.height];
};
const LINK_ATTRIBUTES = new Set(['href', 'rel', 'disabled', 'type']);
const HOOKED_ATTRIBUTES = new Set([
  ...STATE_ATTRIBUTES,
  ...REFERENCE_ATTRIBUTES,
  ...SOURCE_ATTRIBUTES,
  'style',
  'open',
  'name',
  'autofocus',
  'popover',
  'inert',
  'interestfor',
  'id',
  'slot',
  'checked',
  'selected',
  'size',
  'multiple',
  'disabled',
  'type',
  'form',
  'alpha',
  'colorspace',
  'src',
  'href',
  'srcdoc',
  'data',
  'width',
  'height',
  'rel',
  'content',
  'srcset',
  'sizes',
  'crossorigin',
  'referrerpolicy',
  'loading',
  'preload',
  'poster',
  'loop',
]);

hooks.isHookedAttribute = (name) => HOOKED_ATTRIBUTES.has(name) || name.startsWith('on') || name === 'nonce';

hooks.fireSlotChanges = fireSlotChanges;
hooks.attributeChanged = (R, id, localName, namespace, oldValue, value) => {
  noteAttribute(localName);
  if (namespace === null && localName === 'style') {
    noteStyleAttribute(id, value);
    if (R.window !== undefined && (read(id, NodeField.KIND) & NodeFlag.CONNECTED) !== 0 && renderingWanted(R)) {
      scheduleRendering(R);
    }
    hooks.frameResized(id);
    noteDrawableChange(R);
    return;
  }
  if (namespace === null && !HOOKED_ATTRIBUTES.has(localName) && !localName.startsWith('on')) {
    if (R.window !== undefined && (read(id, NodeField.KIND) & NodeFlag.CONNECTED) !== 0 && renderingWanted(R)) {
      scheduleRendering(R);
    }
    noteDrawableChange(R);
    return;
  }
  if (R.window !== undefined && (read(id, NodeField.KIND) & NodeFlag.CONNECTED) !== 0 && renderingWanted(R)) {
    scheduleRendering(R);
  }
  if (
    namespace === null &&
    (localName === 'open' || localName === 'name') &&
    namespaceOf(id) === NamespaceCode.HTML &&
    (elementLocalName(id) === 'dialog' || elementLocalName(id) === 'details')
  ) {
    openElementAttributeChanged(id, localName, oldValue, value);
  }
  if (namespace === null && localName === 'autofocus' && value !== null) {
    enableMutationLog();
  }
  if (namespace === null && localName === 'popover') {
    popoverAttributeChanged(R, id);
  } else if (namespace === null && localName === 'inert' && value !== null) {
    inertFixup(id);
  } else if (namespace === null) {
    ariaReferenceChanged(id, localName);
    if ((localName === 'interestfor' || localName === 'id') && oldValue !== value) {
      interestAttributeChanged(id, localName);
    }
  }
  if (namespace === null && localName.startsWith('on')) {
    attributeHandlerChanged(R, id, localName.slice(2), value);
  }
  if (hasShadowRoots() && (localName === 'slot' || localName === 'name')) {
    refreshSlots();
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
    controlAttributeChanged(R, id, localName, value);
  }
  if (
    value !== null &&
    elementLocalName(id) === 'script' &&
    (namespaceOf(id) === NamespaceCode.SVG
      ? localName === 'href' && (namespace === null || namespace === 'http://www.w3.org/1999/xlink')
      : localName === 'src' && namespace === null)
  ) {
    scriptSourceSet(id);
  }
  const embedding = namespaceOf(id) === NamespaceCode.HTML ? elementLocalName(id) : '';
  if (
    localName === 'src' ||
    localName === 'srcdoc' ||
    (localName === 'data' && embedding === 'object') ||
    (localName === 'type' &&
      (embedding === 'embed' || (embedding === 'object' && getAttributeValue(id, 'data') === null)))
  ) {
    hooks.frameAttributeChanged(id);
  } else if (localName === 'width' || localName === 'height' || localName === 'style') {
    hooks.frameResized(id);
  }
  if (LINK_ATTRIBUTES.has(localName) && elementLocalName(id) === 'link') {
    if (localName === 'disabled' && value === null) {
      linkDisabledRemoved(id);
    }
    loadLink(id, true);
  }
  canvasAttributeChanged(id, localName);
  noteDrawableChange(R);
  imageAttributeChanged(id, localName, oldValue, value);
  if (namespace === null) {
    mediaAttributeChanged(R, id, localName, oldValue, value);
  }
};
Object.assign(implementations.Element, ShadowElement);
Object.assign(implementations.Text, ShadowText);

hooks.afterMutation = (R, connected) => {
  syncFormAssociated();
  runInsertionSteps();
  if (hasTopLayers()) {
    removeDisconnectedFullscreen();
    hideRemovedPopovers(R);
  }
  hooks.reconcileFrames();
  syncResources();
  flushSelectedContent(R);
  if (hasShadowRoots()) {
    refreshSlots();
  }
  const focusedDocs = focusedDocuments();
  if (focusedDocs.size > 0) {
    for (const document of focusedDocs) {
      const focused = documentState(document).activeElement;
      if (focused !== 0 && (read(focused, NodeField.KIND) & NodeFlag.CONNECTED) === 0) {
        focusFixup(document, focused);
      }
    }
  }
  if (R.window !== undefined && connected !== false && renderingWanted(R)) {
    scheduleRendering(R);
  }
};
hooks.windowDocument = (target) => {
  const impl = Platform.unwrap(target);
  if (impl instanceof WindowImpl) {
    return wrap(EventTargetStateImpl.state(impl).document)!;
  }
  return target;
};
hooks.adoptRealm = (document, R) => {
  hooks.registerRealm(document, R);
};
const isCookieAverse = (document: number): boolean => {
  const { browsingContext, url } = documentState(document);
  return !browsingContext || !/^https?:/i.test(url);
};
const documentCookies = (document: number): { store: CookieStore; url: string; context: CookieContext } | undefined => {
  const R = documentRealm(document);
  const store: CookieStore | undefined = R?.cookies;
  const { url } = documentState(document);
  return R === undefined || store === undefined || isCookieAverse(document)
    ? undefined
    : { store, url, context: cookieContext(R, url) };
};
hooks.getCookie = (document) => {
  const cookies = documentCookies(document);
  return cookies?.store.get(cookies.url, false, cookies.context) ?? '';
};
const isCookieControl = (character: string): boolean => {
  const code = character.charCodeAt(0);
  return code === 0x7f || (code < 0x20 && code !== 0x09);
};
hooks.setCookie = (document, value) => {
  const cookies = documentCookies(document);
  if (!Array.from(value).some(isCookieControl)) {
    cookies?.store.set(cookies.url, value, false, cookies.context);
  }
};
hooks.allCollection = (R, self) => Document.getElementsByTagName(R, self, '*');
hooks.hasActivationBehavior = (id) => hasActivationBehavior(id) || isCapabilityElement(id);
hooks.disabledFormControl = isDisabledFormControl;
hooks.legacyPreActivation = (R, id) => legacyPreActivation(R, id);
hooks.legacyCanceledActivation = (R, id, _event, saved) => legacyCanceledActivation(R, id, saved);
hooks.activationBehavior = (R, id, event, target) => {
  const handled = activationBehavior(R, id, event);
  invokerActivation(R, id, nodeIdOf(target));
  capabilityActivation(R, id, event);
  return handled;
};
setWrapperLookup(peekWrapper);
setLabelClick((R, control, event) => {
  const target = Reflect.get(Platform.unwrap(event)!, 'target') as object | null;
  const targetId = target === null ? 0 : nodeIdOf(target);
  if (targetId !== 0 && isInclusiveAncestorOf(control, targetId)) {
    return false;
  }
  const source = eventState(Platform.unwrap(event)!);
  if (isFocusable(control)) {
    focus(R, control, source.trusted ? { focusVisible: false } : {});
  }
  hooks.click(R, control, source.trusted ? source.init : undefined);
  return true;
});
hooks.afterClone = (R, source, copy, deep, fallback) => {
  if (kindOf(source) === NodeType.DOCUMENT) {
    const { url, origin, contentType, encoding, aboutBaseURL } = documentState(source);
    registerDocument(
      realmOf(source),
      copy,
      { url, origin, contentType, encoding, aboutBaseURL, baseURLOverride: baseURL(source) },
      documentInterfaces.get(source),
    );
  }
  clonedCustomElements(source, copy, deep, (fallback ?? null) as Parameters<typeof clonedCustomElements>[3]);
  if (!deep) {
    cloneControlState(source, copy);
    return;
  }
  for (let a = source, b = copy; a !== 0 && b !== 0; a = followingNode(a, source), b = followingNode(b, copy)) {
    cloneControlState(a, b);
  }
};
const clicking = new Set<number>();
hooks.click = (R, id, source) => {
  if (isDisabledFormControl(id) || clicking.has(id)) {
    return;
  }
  clicking.add(id);
  try {
    clickElement(R, id, source);
  } finally {
    clicking.delete(id);
  }
};
const clickElement = (R: Realm, id: number, source?: Record<string, unknown>): void => {
  const element = wrap(id)!;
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
  );
  dispatch(R, Platform.unwrap(event)!, element);
};

implementations.CSSStyleDeclaration = CSSStyleDeclaration;
implementations.Selection = Selection;
implementations.CSS = CSS;
for (const name of ['HTMLAnchorElement', 'HTMLAreaElement']) {
  implementations[name] = { ...implementations[name], ...HyperlinkElementUtils };
}
implementations.HTMLAnchorElement.get_text = Node.get_textContent;
implementations.HTMLAnchorElement.set_text = Node.set_textContent;
implementations.XPathResult = XPathResult;
implementations.XPathExpression = XPathExpression;
implementations.XPathEvaluator = XPathEvaluator;
implementations.DOMParser = DOMParser;
implementations.XMLSerializer = XMLSerializer;
implementations.Sanitizer = Sanitizer;
Object.assign(implementations.Element, ElementHTMLInsertion, ChildNodeHTMLInsertion);
Object.assign(implementations.CharacterData, ChildNodeHTMLInsertion);
Object.assign(implementations.ShadowRoot, ShadowRootHTMLInsertion);
Object.assign(implementations.Document, DocumentParsing);
Object.assign(implementations, fileImplementations, dataTransferImplementations);
Object.assign(implementations, xhrImplementations, webSocketImplementations, observableImplementations);
Object.assign(implementations.EventTarget, ObservableEventTarget);
Object.assign(implementations.Document, XPathEvaluatorBase);
implementations.Document.getSelection = (R: Realm, self: Platform) => getSelection(R, NodeImpl.id(self as NodeImpl));
implementations.Window.getSelection = (R: Realm) => getSelection(R, R.document);
implementations.Document.write = (R: Realm, self: Platform, ...text: string[]) =>
  documentWrite(R, idOfSelf(self), text.join(''));
implementations.Document.writeln = (R: Realm, self: Platform, ...text: string[]) =>
  documentWrite(R, idOfSelf(self), `${text.join('')}\n`);
implementations.Document.close = (R: Realm, self: Platform) => documentClose(R, idOfSelf(self));
implementations.Document.open = (R: Realm, self: Platform, ...args: string[]) => {
  if (args.length === 3) {
    const open = getProperty(R.global, 'open');
    return isCallable(open) ? applyCallable(open, R.global, args) : null;
  }
  documentOpen(R, idOfSelf(self));
  return self;
};
implementations.Element.get_innerHTML = (R: Realm, self: Platform) => innerMarkup(R, self);
implementations.Element.get_outerHTML = (R: Realm, self: Platform) => outerMarkup(R, self);
implementations.CSSStyleProperties = CSSStyleProperties;
implementations.CSSFontFaceDescriptors = CSSFontFaceDescriptors;
implementations.CSSPageDescriptors = CSSPageDescriptors;
implementations.CSSPositionTryDescriptors = CSSPositionTryDescriptors;
implementations.HTMLElement.get_style = (R: Realm, self: Platform) => inlineStyle(R, self);
const loadingAttribute = {
  get_loading: (_: Realm, self: Platform) =>
    getAttributeValue(idOfSelf(self), 'loading')?.toLowerCase() === 'lazy' ? 'lazy' : 'eager',
  set_loading: (R: Realm, self: Platform, value: string) => setAttributeValue(R, idOfSelf(self), 'loading', value),
};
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
);
const crossOrigin = enumeratedAttribute(
  'crossOrigin',
  'crossorigin',
  ['anonymous', 'use-credentials'],
  null,
  'anonymous',
  {
    '': 'anonymous',
  },
);
const fetchPriority = enumeratedAttribute('fetchPriority', 'fetchpriority', ['high', 'low', 'auto'], 'auto', 'auto');
const enumerations: Record<string, Record<string, Callable>[]> = {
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
};
for (const [name, entries] of Object.entries(enumerations)) {
  const target = (implementations[name] ??= {});
  for (const entry of entries) {
    for (const [key, value] of Object.entries(entry)) {
      target[key] ??= value;
    }
  }
}
implementations.HTMLImageElement = { ...implementations.HTMLImageElement, ...loadingAttribute };
implementations.HTMLScriptElement = {
  ...implementations.HTMLScriptElement,
  get_src: (_: Realm, self: Platform) => reflect.url(self, 'src'),
  set_src: (R: Realm, self: Platform, value: string) => setAttributeValue(R, idOfSelf(self), 'src', value),
  get_text(_: Realm, self: Platform): string {
    let text = '';
    for (let child = firstChildOf(idOfSelf(self)); child !== 0; child = nextSiblingOf(child)) {
      if (kindOf(child) === NodeType.TEXT) {
        text += binding.textContent(child) ?? '';
      }
    }
    return text;
  },
  set_text: (R: Realm, self: Platform, value: string) => mutations.replaceAllWithText(R, idOfSelf(self), value),
  static_supports: (_: Realm, type: string) =>
    type === 'classic' || (modulesSupported && (type === 'module' || type === 'importmap')),
  get_async: (_: Realm, self: Platform) => scriptAsync(idOfSelf(self)),
  set_async(R: Realm, self: Platform, value: boolean): void {
    const id = idOfSelf(self);
    setScriptAsync(id);
    if (value) {
      setAttributeValue(R, id, 'async', '');
    } else {
      removeAttributeValue(R, id, 'async');
    }
  },
};
const contentDocument = (R: Realm, element: number): object | null => {
  const window = hooks.contentWindow(element);
  const document = window === null ? null : (Reflect.get(window, 'document') as object);
  return document !== null && sameOriginDomain(nodeIdOf(document), R.document) ? document : null;
};

const svgDocument = (R: Realm, element: number): object | null => {
  const document = contentDocument(R, element);
  return document !== null && documentState(nodeIdOf(document)).contentType === 'image/svg+xml' ? document : null;
};

const frameElement = {
  ...loadingAttribute,
  get_srcdoc: (_: Realm, self: Platform) => getAttributeValue(idOfSelf(self), 'srcdoc') ?? '',
  set_srcdoc: (R: Realm, self: Platform, value: string) => setAttributeValue(R, idOfSelf(self), 'srcdoc', value),
  get_contentWindow: (_: Realm, self: Platform) => hooks.contentWindow(idOfSelf(self)),
  get_contentDocument: (R: Realm, self: Platform) => contentDocument(R, idOfSelf(self)),
  getSVGDocument: (R: Realm, self: Platform) => svgDocument(R, idOfSelf(self)),
};
implementations.HTMLIFrameElement = { ...implementations.HTMLIFrameElement, ...frameElement };
implementations.HTMLFrameElement = { ...implementations.HTMLFrameElement, ...frameElement };
implementations.MathMLElement = {
  ...implementations.MathMLElement,
  get_dataset: HTMLElement.get_dataset,
  get_tabIndex: HTMLElement.get_tabIndex,
  get_autofocus: HTMLElement.get_autofocus,
  focus: HTMLElement.focus,
  blur: HTMLElement.blur,
  get_style: (R: Realm, self: Platform) => inlineStyle(R, self),
};
implementations.HTMLObjectElement = {
  ...implementations.HTMLObjectElement,
  get_contentWindow: (_: Realm, self: Platform) => hooks.contentWindow(idOfSelf(self)),
  get_contentDocument: (R: Realm, self: Platform) => contentDocument(R, idOfSelf(self)),
  getSVGDocument: (R: Realm, self: Platform) => svgDocument(R, idOfSelf(self)),
};
implementations.HTMLEmbedElement = {
  ...implementations.HTMLEmbedElement,
  getSVGDocument: (R: Realm, self: Platform) => svgDocument(R, idOfSelf(self)),
};
implementations.SVGElement = {
  get_dataset: HTMLElement.get_dataset,
  get_tabIndex: HTMLElement.get_tabIndex,
  get_autofocus: HTMLElement.get_autofocus,
  focus: HTMLElement.focus,
  blur: HTMLElement.blur,
  get_style: (R: Realm, self: Platform) => inlineStyle(R, self),
  get_ownerSVGElement(_: Realm, self: Platform): object | null {
    for (let id = parentOf(idOfSelf(self)); id !== 0 && kindOf(id) === NodeType.ELEMENT; id = parentOf(id)) {
      if (namespaceOf(id) === NamespaceCode.SVG && elementLocalName(id) === 'svg') {
        return wrap(id);
      }
    }
    return null;
  },
};
for (const name of NAMES) {
  if (name.startsWith('SVG') && name.endsWith('Element')) {
    implementations[name] ??= {};
  }
}
implementations.Window.getComputedStyle = (R: Realm, _self: Platform, element: object, pseudo?: string | null) =>
  computedStyle(R, element, pseudo);

for (const [name, entry] of Object.entries(cssomImplementations)) {
  implementations[name] = { ...implementations[name], ...entry };
}
implementations.Document.get_styleSheets = styleSheets;
implementations.Document.get_rootElement = (_: Realm, self: Platform) => {
  const root = documentElementOf(NodeImpl.id(self as NodeImpl));
  return root !== 0 && namespaceOf(root) === NamespaceCode.SVG && elementLocalName(root) === 'svg' ? wrap(root) : null;
};
implementations.Document.get_adoptedStyleSheets = adoptedSheets;
implementations.Document.set_adoptedStyleSheets = setAdoptedSheets;
implementations.ShadowRoot = {
  ...implementations.ShadowRoot,
  get_styleSheets: styleSheets,
  get_adoptedStyleSheets: adoptedSheets,
  set_adoptedStyleSheets: setAdoptedSheets,
};
implementations.HTMLStyleElement = {
  ...implementations.HTMLStyleElement,
  get_sheet: ownerSheet,
  get_disabled(_: Realm, self: Platform): boolean {
    const sheet = binding.sheetForOwner(idOfSelf(self));
    return sheet !== 0 && binding.sheetDisabled(sheet);
  },
  set_disabled(_: Realm, self: Platform, value: boolean): void {
    const sheet = binding.sheetForOwner(idOfSelf(self));
    if (sheet !== 0) {
      binding.setSheetDisabled(sheet, value);
    }
  },
};
implementations.HTMLLinkElement = {
  ...implementations.HTMLLinkElement,
  get_sheet: ownerSheet,
  get_relList: (R: Realm, self: Platform) =>
    tokenList(R, self, 'rel', ['alternate', 'expect', 'modulepreload', 'stylesheet']),
};
const linkRelList = {
  get_relList: (R: Realm, self: Platform) => tokenList(R, self, 'rel', ['noopener', 'noreferrer', 'opener']),
};
for (const name of ['HTMLAnchorElement', 'HTMLAreaElement', 'HTMLFormElement']) {
  implementations[name] = { ...implementations[name], ...linkRelList };
}

for (const [name, entry] of Object.entries(formImplementations)) {
  implementations[name] = { ...implementations[name], ...entry };
}
implementations.HTMLDialogElement = { ...implementations.HTMLDialogElement, ...HTMLDialogElement };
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
    implementations[name] = { ...implementations[name], ...entry };
  }
}

hooks.htmlConstructor = htmlConstructor;
hooks.insertedFromLog = (node) => {
  const kind = read(node, NodeField.KIND);
  const isConnected = (kind & NodeFlag.CONNECTED) !== 0;
  if (isConnected) {
    connected(node);
    hideNonce(node);
  } else if ((kind & NodeFlag.TYPE_MASK) === NodeType.ELEMENT && read(node, NodeField.FIRST_CHILD) === 0) {
    const tag = localNameOf(read(node, NodeField.NAME));
    if (tag === 'option' || tag === 'selectedcontent') {
      selectedContentInserted(node);
    } else if (tag === 'input') {
      radiosInserted(node);
    } else if (tag === 'dialog' || tag === 'details') {
      noteInsertedNode(node);
    } else if (tag === 'img' || tag === 'source') {
      pictureChildInserted(node);
    }
    const parent = read(node, NodeField.PARENT);
    if (parent !== 0 && (read(parent, NodeField.KIND) & NodeFlag.TYPE_MASK) === NodeType.ELEMENT) {
      const parentTag = localNameOf(read(parent, NodeField.NAME));
      if (parentTag === 'audio' || parentTag === 'video') {
        mediaChildInserted(node);
      }
    }
    return;
  }
  selectedContentInserted(node);
  radiosInserted(node);
  noteInsertedNode(node);
  pictureChildInserted(node);
  mediaChildInserted(node);
};
hooks.removedFromLog = (node, parent, previous, next) => {
  selectedContentRemoved(node, parent);
  if ((read(parent, NodeField.KIND) & NodeFlag.CONNECTED) !== 0) {
    disconnected(node);
    noteRemovedNode(node);
    focusRemoved(node, parent);
    pointerRemoved(node, parent);
    mediaRemoved(node);
  }
  pictureChildRemoved(node, parent, next);
  mediaChildRemoved(node, parent, previous);
};
hooks.adoptedFromLog = (node, oldDocument) => {
  adopted(node, oldDocument);
  imagesAdopted(node);
};
hooks.movedFromLog = (node) => {
  moved(node);
  mediaChildInserted(node);
  selectedContentMoved(node);
};
implementations.Window.get_customElements = (R: Realm) => registryFor(R);

let reporting = false;

const errorLocation = (error: unknown): [string, number, number] => {
  let stack: unknown;
  try {
    stack = typeof error === 'object' && error !== null ? (error as { stack?: unknown }).stack : undefined;
  } catch {
    stack = undefined;
  }
  const match =
    typeof stack === 'string'
      ? /^\s+at (?:.*? \()?((?:https?|blob|data|about):[^\s()]*?):(\d+):(\d+)\)?$/m.exec(stack)
      : null;
  return match === null ? ['', 0, 0] : [match[1], Number(match[2]), Number(match[3])];
};

hooks.reportException = (R, error, muted) => {
  const output = (R.global.console as Console | undefined) ?? console;
  if (R.window === undefined || reporting) {
    output.error(error);
    return;
  }
  reporting = true;
  try {
    const message =
      typeof error === 'object' && error !== null && 'message' in error ? String(error.message) : String(error);
    const [filename, lineno, colno] = errorLocation(error);
    const init = muted
      ? { message: 'Script error.', filename: '', lineno: 0, colno: 0, error: null }
      : { message, filename, lineno, colno, error };
    const event = createEvent(
      R,
      IFACE.ErrorEvent,
      'error',
      { bubbles: false, cancelable: true, composed: false, ...init },
      undefined,
      true,
    );
    if (dispatch(R, Platform.unwrap(event)!, windowObject(R.window))) {
      if (R.onError === undefined) {
        output.error(error);
      } else {
        R.onError(error);
      }
    }
  } finally {
    reporting = false;
  }
};

export const releaseRealm = (R: Realm): void => {
  for (const child of R.children) {
    closeWindow(EventTargetStateImpl.state(child.window!));
    releaseRealm(child);
  }
  R.children = [];
  hooks.forgetFrames(R);
  runRealmReleased(R);
  releaseDocuments(takeRealmDocuments(R));
};

const releaseDocuments = (documents: number[]): void => {
  const realms = new Set<Realm>();
  for (const document of documents) {
    const R = documentRealm(document);
    if (R !== undefined) {
      realms.add(R);
      forgetSelection(document, R);
    }
  }
  const released = binding.releaseDocuments(documents);
  for (const id of released) {
    if (documentStates[id] !== undefined) {
      documentStates[id] = undefined;
    }
  }
  forgetReleased(released);
  forgetModal(documents);
  forgetAutofocus(documents);
  forgetPopovers(documents);
  for (const document of documents) {
    focusedDocuments().delete(document);
  }
  forgetNodes(released, realms);
  forgetNonces(released);
  forgetSubmissionValues(released, realms);
  forgetPopovers(released);
  forgetCapabilities(released);
  forgetPickers(released);
  forgetPastNames(released);
  forgetFullscreen(documents);
  forgetFullscreen(released);
  forgetObservedNodes(released, realms);
  forgetShadowNodes(released);
  forgetResources(released);
  forgetCreatedState(released, realms);
  runDocumentsReleased(documents);
  runNodesFreed(released, realms);
};

onNodesReleased((ids, realm) => {
  const realms = realm === undefined ? undefined : new Set([realm]);
  forgetReleased(ids);
  forgetNonces(ids);
  forgetSubmissionValues(ids, realms);
  forgetNodes(ids, realms);
  forgetPopovers(ids);
  forgetCapabilities(ids);
  forgetPickers(ids);
  forgetPastNames(ids);
  forgetObservedNodes(ids, realms);
  forgetShadowNodes(ids);
  forgetResources(ids);
  forgetCreatedState(ids, realms);
  runNodesFreed(ids, realms);
}, hasShadowRoots);

onRealmCollected((documents) => releaseDocuments(documents));

const forgetCreatedState = (ids: Uint32Array, realms?: ReadonlySet<Realm>): void => {
  forgetAttrBoundaries(ids, realms);
  forgetOpaqueRanges(ids);
  forgetInstructionAttributes(ids);
};

onCollected((document) => {
  if (documentRealm(document) !== undefined && !binding.hasParser(document) && !binding.isTemplateOwner(document)) {
    releaseDocuments([document]);
  }
});
