import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

import { parse } from 'webidl2'
import type * as W from 'webidl2'

export const SPECS = [
  'webidl',
  'dom',
  'html',
  'uievents',
  'pointerevents',
  'touch-events',
  'input-events',
  'selection-api',
  'hr-time',
  'geometry',
  'cssom',
  'cssom-view',
  'css-conditional',
  'FileAPI',
  'xhr',
  'websockets',
  'url',
  'encoding',
  'SVG',
  'svg-paths',
  'mathml-core',
  'css-animations',
  'css-transitions',
  'css-animations-2',
  'web-animations',
  'scroll-animations',
  'clipboard-apis',
  'css-cascade',
  'css-cascade-6',
  'css-counter-styles',
  'css-anchor-position',
  'css-highlight-api',
  'mediaqueries-5',
  'css-conditional-5',
  'css-nesting',
  'css-properties-values-api',
  'resize-observer',
  'intersection-observer',
  'css-font-loading',
  'css-fonts',
  'css-paint-api',
  'css-fonts-5',
  'wai-aria',
  'fullscreen',
  'observable',
  'orientation-event',
  'webvtt',
]

const streamingMethods = (positions: string[]): string =>
  positions
    .flatMap((position) => [
      `[CEReactions] WritableStream stream${position}HTML(optional SetHTMLOptions options = {});`,
      `[CEReactions] WritableStream stream${position}HTMLUnsafe(optional SetHTMLUnsafeOptions options = {});`,
    ])
    .join('\n')

const STREAMING_METHODS = `
partial interface Element { ${streamingMethods(['', 'Append', 'Prepend'])} };
partial interface ShadowRoot { ${streamingMethods(['', 'Append', 'Prepend'])} };
partial interface mixin NonDocumentTypeChildNode { ${streamingMethods(['Before', 'After', 'ReplaceWith'])} };
`

const CANVAS_TEXT = `
dictionary TextClusterOptions {
  CanvasTextAlign align;
  CanvasTextBaseline baseline;
  double x;
  double y;
};
[Exposed=(Window,Worker)]
interface TextCluster {
  readonly attribute double x;
  readonly attribute double y;
  readonly attribute unsigned long start;
  readonly attribute unsigned long end;
  readonly attribute CanvasTextAlign align;
  readonly attribute CanvasTextBaseline baseline;
};
partial interface TextMetrics {
  unsigned long getIndexFromOffset(double offset);
  sequence<DOMRectReadOnly> getSelectionRects([EnforceRange] unsigned long start, [EnforceRange] unsigned long end);
  DOMRectReadOnly getActualBoundingBox([EnforceRange] unsigned long start, [EnforceRange] unsigned long end);
  sequence<TextCluster> getTextClusters(optional TextClusterOptions options = {});
  sequence<TextCluster> getTextClusters([EnforceRange] unsigned long start, [EnforceRange] unsigned long end, optional TextClusterOptions options = {});
};
typedef record<DOMString, any> CanvasFilterPrimitive;
typedef (CanvasFilterPrimitive or sequence<CanvasFilterPrimitive>) CanvasFilterInput;
[Exposed=(Window,Worker)]
interface CanvasFilter {
  constructor(optional CanvasFilterInput init = {});
};
dictionary BeginLayerOptions {
  (CanvasFilterInput or DOMString)? filter = null;
};
partial interface mixin CanvasState {
  undefined beginLayer(optional BeginLayerOptions options = {});
  undefined endLayer();
};
partial interface mixin CanvasText {
  undefined fillTextCluster(TextCluster textCluster, double x, double y, optional TextClusterOptions options = {});
  undefined strokeTextCluster(TextCluster textCluster, double x, double y, optional TextClusterOptions options = {});
};
`

const TYPED_OM = new Set([
  'CSSStyleValue',
  'StylePropertyMapReadOnly',
  'StylePropertyMap',
  'CSSKeywordValue',
  'CSSNumericValue',
  'CSSUnitValue',
  'Element',
  'CSSStyleRule',
  'ElementCSSInlineStyle',
  'CSS',
])
const HTML_IN_CANVAS = `
dictionary UpdateElementGeometryOptions {
  boolean preserveHitTestOrder = false;
  DOMRectInit canvasClip;
  DOMMatrixInit canvasTransform;
};
dictionary ElementImageDefaultSize {
  double width;
  double height;
};
partial interface HTMLCanvasElement {
  [CEReactions] attribute DOMString content;
  attribute EventHandler onpaint;
  undefined requestPaint();
  ElementImage captureElementImage(Element element);
  undefined updateElementGeometry((Element or ElementImage) element, optional UpdateElementGeometryOptions options = {});
  undefined clearElementGeometry((Element or ElementImage) element);
  [NewObject] DOMMatrix getElementTransform(Element element);
  attribute EventHandler onelementgeometryupdate;
  ElementImageDefaultSize getElementImageDefaultSize((Element or ElementImage) element);
};
partial interface OffscreenCanvas {
  undefined updateElementGeometry((Element or ElementImage) element, optional UpdateElementGeometryOptions options = {});
  undefined clearElementGeometry((Element or ElementImage) element);
  ElementImageDefaultSize getElementImageDefaultSize((Element or ElementImage) element);
};
dictionary DrawElementImageOptions {
  boolean preserveElementGeometry = false;
};
interface mixin CanvasDrawElementImage {
  undefined drawElementImage((Element or ElementImage) element, unrestricted double dx, unrestricted double dy, optional DrawElementImageOptions options = {});
  undefined drawElementImage((Element or ElementImage) element, unrestricted double dx, unrestricted double dy, unrestricted double dwidth, unrestricted double dheight, optional DrawElementImageOptions options = {});
  undefined drawElementImage((Element or ElementImage) element, unrestricted double sx, unrestricted double sy, unrestricted double swidth, unrestricted double sheight, unrestricted double dx, unrestricted double dy, optional DrawElementImageOptions options = {});
  undefined drawElementImage((Element or ElementImage) element, unrestricted double sx, unrestricted double sy, unrestricted double swidth, unrestricted double sheight, unrestricted double dx, unrestricted double dy, unrestricted double dwidth, unrestricted double dheight, optional DrawElementImageOptions options = {});
};
CanvasRenderingContext2D includes CanvasDrawElementImage;
OffscreenCanvasRenderingContext2D includes CanvasDrawElementImage;
[Exposed=Window]
interface CanvasPaintEvent : Event {
  constructor(DOMString type, optional CanvasPaintEventInit eventInitDict = {});
  [SameObject] readonly attribute FrozenArray<Element> changedElements;
};
dictionary CanvasPaintEventInit : EventInit {
  sequence<Element> changedElements = [];
};
[Exposed=(Window,Worker), Transferable]
interface ElementImage {
  undefined close();
};
[Exposed=Window]
interface ElementGeometryUpdateEvent : Event {
  constructor(DOMString type, optional ElementGeometryUpdateEventInit eventInitDict = {});
  [SameObject] readonly attribute FrozenArray<Element> elements;
};
dictionary ElementGeometryUpdateEventInit : EventInit {
  sequence<Element> elements = [];
};
`

export type Member = W.IDLInterfaceMemberType | W.IDLInterfaceMixinMemberType

export interface Interface {
  name: string
  inheritance: string | null
  extAttrs: W.ExtendedAttribute[]
  members: Member[]
  index: number
  end: number
  children: Interface[]
}

export interface Model {
  interfaces: Map<string, Interface>
  order: Interface[]
  dictionaries: Map<string, { inheritance: string | null; members: W.FieldType[] }>
  enums: Map<string, string[]>
  typedefs: Map<string, W.IDLTypeDescription>
  callbacks: Map<string, W.CallbackType>
  callbackInterfaces: Map<string, W.CallbackInterfaceType>
  namespaces: Map<string, Member[]>
}

export const extAttr = (node: { extAttrs: W.ExtendedAttribute[] }, name: string): W.ExtendedAttribute | undefined =>
  node.extAttrs.find((attribute) => attribute.name === name)

const exposedOnWindow = (node: { extAttrs: W.ExtendedAttribute[] }, fallback: boolean): boolean => {
  const exposed = extAttr(node, 'Exposed')
  if (exposed === undefined) {
    return fallback
  }
  const rhs = exposed.rhs
  if (rhs === null) {
    return fallback
  }
  if (rhs.type === '*') {
    return true
  }
  if (rhs.type === 'identifier') {
    return rhs.value === 'Window'
  }
  if (rhs.type === 'identifier-list') {
    return rhs.value.some((item) => item.value === 'Window')
  }
  return fallback
}

export function load(): Model {
  const require = createRequire(import.meta.url)
  const folder = dirname(require.resolve('@webref/idl/package.json'))
  const roots = SPECS.flatMap((spec) => parse(readFileSync(join(folder, `${spec}.idl`), 'utf8')))
  for (const root of roots) {
    if (root.type === 'dictionary' && root.name === 'ViewTimelineOptions') {
      root.members = root.members.filter((member) => member.name !== 'inset')
    }
  }
  roots.push(...parse('partial dictionary ViewTimelineOptions { any inset = "auto"; };'))
  const fetchTypedefs = parse(readFileSync(join(folder, 'fetch.idl'), 'utf8')).filter(
    (root) => root.type === 'typedef' && root.name === 'XMLHttpRequestBodyInit',
  )
  roots.push(...fetchTypedefs)
  roots.push(...parse('typedef DOMString CSSOMString;'))
  roots.push(
    ...parse(`
      typedef (double or CSSNumericValue) CSSNumberish;
      partial interface AnimationTimeline {
        readonly attribute CSSNumberish? currentTime;
        readonly attribute CSSNumberish? duration;
      };
      partial interface Animation {
        attribute CSSNumberish? startTime;
        attribute CSSNumberish? currentTime;
        readonly attribute double? overallProgress;
        attribute any rangeStart;
        attribute any rangeEnd;
      };
      partial dictionary EffectTiming { double delay = 0; double endDelay = 0; (unrestricted double or DOMString) duration = "auto"; };
      partial dictionary ComputedEffectTiming { any startTime; any endTime; any activeDuration; any localTime; };
      enum IterationCompositeOperation { "replace", "accumulate" };
      partial interface KeyframeEffect { attribute IterationCompositeOperation iterationComposite; };
      partial dictionary KeyframeEffectOptions { IterationCompositeOperation iterationComposite = "replace"; };
      partial dictionary KeyframeAnimationOptions { any rangeStart; any rangeEnd; };
      [Exposed=Window] interface CSSTransition : Animation { readonly attribute CSSOMString transitionProperty; };
      partial interface TransitionEvent { readonly attribute CSSTransition? animation; };
      partial dictionary TransitionEventInit { CSSTransition? animation = null; };
      [Exposed=Window] interface AnimationPlaybackEvent : Event {
        constructor(DOMString type, optional AnimationPlaybackEventInit eventInitDict = {});
        readonly attribute CSSNumberish? currentTime;
        readonly attribute CSSNumberish? timelineTime;
      };
      dictionary AnimationPlaybackEventInit : EventInit { CSSNumberish? currentTime = null; CSSNumberish? timelineTime = null; };
    `),
  )
  roots.push(
    ...parse(`
      partial interface ShadowRoot { attribute DOMString? referenceTarget; };
      partial dictionary ShadowRootInit { DOMString? referenceTarget = null; };
      partial interface HTMLTemplateElement { [CEReactions, Reflect] attribute DOMString? shadowRootReferenceTarget; };
      partial interface ShadowRoot { Element? elementFromPoint(double x, double y); sequence<Element> elementsFromPoint(double x, double y); };
      interface mixin InterestInvokerElement { [CEReactions] attribute Element? interestForElement; };
      HTMLButtonElement includes InterestInvokerElement;
      HTMLAnchorElement includes InterestInvokerElement;
      HTMLAreaElement includes InterestInvokerElement;
      SVGAElement includes InterestInvokerElement;
      [Exposed=Window]
      interface InterestEvent : Event {
        constructor(DOMString type, optional InterestEventInit eventInitDict = {});
        readonly attribute Element? source;
      };
      dictionary InterestEventInit : EventInit { Element? source = null; };
      interface mixin CapabilityElement {
        readonly attribute boolean isValid;
        readonly attribute DOMString invalidReason;
        attribute EventHandler onvalidationstatuschange;
      };
      [Exposed=Window] interface HTMLGeolocationElement : HTMLElement { [HTMLConstructor] constructor(); };
      HTMLGeolocationElement includes CapabilityElement;
      [Exposed=Window] interface HTMLUserMediaElement : HTMLElement {
        [HTMLConstructor] constructor();
        undefined setConstraints(optional object constraints = {});
        readonly attribute DOMException? error;
        attribute EventHandler onstream;
      };
      HTMLUserMediaElement includes CapabilityElement;
      [Exposed=Window] interface HTMLCameraElement : HTMLElement { [HTMLConstructor] constructor(); };
      HTMLCameraElement includes CapabilityElement;
      [Exposed=Window] interface HTMLMicrophoneElement : HTMLElement { [HTMLConstructor] constructor(); };
      HTMLMicrophoneElement includes CapabilityElement;
      [Exposed=Window] interface HTMLInstallElement : HTMLElement {
        [HTMLConstructor] constructor();
        [CEReactions, ReflectURL] attribute USVString manifest;
        [CEReactions, ReflectURL="manifestid"] attribute USVString manifestId;
      };
      HTMLInstallElement includes CapabilityElement;
      [Exposed=Window] interface InstallResultEvent : Event {
        constructor(DOMString type, optional InstallResultEventInit eventInitDict = {});
        readonly attribute DOMString result;
      };
      dictionary InstallResultEventInit : EventInit { DOMString result = ""; };
      partial interface mixin GlobalEventHandlers { attribute EventHandler oninstallresult; };
      partial interface Element { ContainerQueryList matchContainer(CSSOMString query); };
      [Exposed=Window] interface ContainerQueryList : EventTarget {
        readonly attribute CSSOMString query;
        readonly attribute boolean matches;
        attribute EventHandler onchange;
      };
      partial interface SVGImageElement { Promise<undefined> decode(); };
      partial interface Document { Range? caretRangeFromPoint(optional double x = 0, optional double y = 0); };
      [Exposed=Window] interface OpaqueRange : AbstractRange {
        DOMRectList getClientRects();
        DOMRect getBoundingClientRect();
        undefined disconnect();
      };
      partial interface HTMLInputElement { [NewObject] OpaqueRange createValueRange(unsigned long start, unsigned long end); };
      partial interface HTMLInputElement { [CEReactions, Reflect] attribute boolean switch; };
      partial interface HTMLTextAreaElement { [NewObject] OpaqueRange createValueRange(unsigned long start, unsigned long end); };
      partial interface HTMLMediaElement { [SameObject, PutForwards=value] readonly attribute DOMTokenList controlsList; };
    `),
  )
  roots.push(...parse(CANVAS_TEXT))
  roots.push(...parse(HTML_IN_CANVAS))
  roots.push(...parse(STREAMING_METHODS))
  for (const root of parse(readFileSync(join(folder, 'css-typed-om.idl'), 'utf8'))) {
    if (!('name' in root) || root.type === 'typedef' || root.type === 'enum' || root.type === 'dictionary') {
      continue
    }
    if (TYPED_OM.has(root.name)) {
      if (root.name === 'CSSNumericValue' && root.type === 'interface') {
        root.members = root.members.filter((member) => member.type === 'operation' && member.special === 'static')
      }
      roots.push(root)
    }
  }
  const interfaces = new Map<string, Interface>()
  const mixins = new Map<string, Member[]>()
  const includes: W.IncludesType[] = []
  const dictionaries = new Map<string, { inheritance: string | null; members: W.FieldType[] }>()
  const enums = new Map<string, string[]>()
  const typedefs = new Map<string, W.IDLTypeDescription>()
  const callbacks = new Map<string, W.CallbackType>()
  const callbackInterfaces = new Map<string, W.CallbackInterfaceType>()
  const pending: W.InterfaceType[] = []
  const namespaces = new Map<string, Member[]>()

  for (const root of roots) {
    switch (root.type) {
      case 'interface':
        if (root.partial) {
          pending.push(root)
        } else if (exposedOnWindow(root, false)) {
          interfaces.set(root.name, {
            name: root.name,
            inheritance: root.inheritance,
            extAttrs: root.extAttrs,
            members: root.members.filter((member) => exposedOnWindow(member, true)),
            index: -1,
            end: -1,
            children: [],
          })
        }
        break
      case 'interface mixin':
        if (exposedOnWindow(root, true)) {
          const members = root.members.filter((member) => exposedOnWindow(member, true))
          mixins.set(root.name, [...(mixins.get(root.name) ?? []), ...members])
        }
        break
      case 'includes':
        includes.push(root)
        break
      case 'dictionary': {
        const existing = dictionaries.get(root.name)
        if (existing === undefined) {
          dictionaries.set(root.name, { inheritance: root.inheritance, members: [...root.members] })
        } else {
          existing.members.push(...root.members)
          existing.inheritance ??= root.inheritance
        }
        break
      }
      case 'enum':
        enums.set(
          root.name,
          root.values.map((value) => value.value),
        )
        break
      case 'typedef':
        typedefs.set(root.name, root.idlType)
        break
      case 'callback':
        callbacks.set(root.name, root)
        break
      case 'callback interface':
        callbackInterfaces.set(root.name, root)
        break
      case 'namespace':
        if (exposedOnWindow(root, true)) {
          const members = root.members.filter((member) => exposedOnWindow(member, true)) as Member[]
          namespaces.set(root.name, [...(namespaces.get(root.name) ?? []), ...members])
        }
        break
      default:
        break
    }
  }
  for (const partial of pending) {
    const target = interfaces.get(partial.name)
    if (target !== undefined && exposedOnWindow(partial, true)) {
      target.members.push(...partial.members.filter((member) => exposedOnWindow(member, true)))
    }
  }
  const filters = mixins.get('CanvasFilters')
  const filter = filters?.findIndex((member) => member.type === 'attribute' && member.name === 'filter') ?? -1
  if (filters !== undefined && filter !== -1) {
    const [mixin] = parse('interface mixin CanvasFilters { attribute (DOMString or CanvasFilter) filter; };')
    filters[filter] = (mixin as W.InterfaceMixinType).members[0] as Member
  }
  for (const include of includes) {
    const target = interfaces.get(include.target)
    const members = mixins.get(include.includes)
    if (target !== undefined && members !== undefined) {
      target.members.push(...members)
    }
  }

  const order: Interface[] = []
  const visit = (node: Interface): void => {
    node.index = order.length
    order.push(node)
    for (const child of node.children.sort((a, b) => a.name.localeCompare(b.name))) {
      visit(child)
    }
    node.end = order.length
  }
  const roots_: Interface[] = []
  for (const node of interfaces.values()) {
    if (node.inheritance === null) {
      roots_.push(node)
    } else {
      interfaces.get(node.inheritance)?.children.push(node)
    }
  }
  for (const root of roots_.sort((a, b) => a.name.localeCompare(b.name))) {
    visit(root)
  }
  for (const [name, node] of interfaces) {
    if (node.index === -1) {
      interfaces.delete(name)
    }
  }
  return { interfaces, order, dictionaries, enums, typedefs, callbacks, callbackInterfaces, namespaces }
}
