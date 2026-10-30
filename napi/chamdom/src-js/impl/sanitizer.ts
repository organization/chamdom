import { ATTRIBUTES, IFACE } from '../generated/ids.ts'
import { typeError } from '../errors.ts'
import { binding } from '../native.ts'
import { StateImpl } from '../objects.ts'
import { Platform, create } from '../platform.ts'
import type { Realm } from '../realm.ts'

const HTML = 'http://www.w3.org/1999/xhtml'
const MATHML = 'http://www.w3.org/1998/Math/MathML'
const SVG = 'http://www.w3.org/2000/svg'

interface Name {
  name: string
  namespace: string | null
}

interface ElementName extends Name {
  attributes?: Name[]
  removeAttributes?: Name[]
}

interface Target {
  target: string
}

export interface SanitizerConfig {
  elements?: ElementName[]
  removeElements?: Name[]
  replaceWithChildrenElements?: Name[]
  processingInstructions?: Target[]
  removeProcessingInstructions?: Target[]
  attributes?: Name[]
  removeAttributes?: Name[]
  comments?: boolean
  dataAttributes?: boolean
  javascriptURLs?: boolean
}

type Input = string | { name: string; namespace: string | null; attributes?: Input[]; removeAttributes?: Input[] }
type TargetInput = string | Target

interface ConfigInput {
  elements?: Input[]
  removeElements?: Input[]
  replaceWithChildrenElements?: Input[]
  processingInstructions?: TargetInput[]
  removeProcessingInstructions?: TargetInput[]
  attributes?: Input[]
  removeAttributes?: Input[]
  comments?: boolean
  dataAttributes?: boolean
  javascriptURLs?: boolean
}

const DEFAULT_ELEMENTS: [string, string][] = [
  [
    HTML,
    'html head title body article section nav aside h1 h2 h3 h4 h5 h6 hgroup header footer address p hr pre ' +
      'blockquote:cite ol:reversed,start,type ul menu li:value dl dt dd figure figcaption main search div ' +
      'a:href,hreflang,type em strong small s cite q dfn abbr ruby rt rp data:value time:datetime code var samp ' +
      'kbd sub sup i b u mark bdi bdo span br wbr ins:cite,datetime del:cite,datetime table caption ' +
      'colgroup:span col:span tbody thead tfoot tr td:colspan,headers,rowspan th:abbr,colspan,headers,rowspan,scope',
  ],
  [
    MATHML,
    'a:href,hreflang,type math merror mfrac mi mmultiscripts mn ' +
      'mo:fence,form,largeop,lspace,maxsize,minsize,movablelimits,rspace,separator,stretchy,symmetric ' +
      'mover:accent mpadded:depth,height,lspace,voffset,width mphantom mprescripts mroot mrow ms ' +
      'mspace:depth,height,width msqrt mstyle msub msubsup msup mtable mtd:columnspan,rowspan mtext mtr ' +
      'munder:accentunder munderover:accent,accentunder semantics',
  ],
  [
    SVG,
    'a:href,hreflang,type circle:cx,cy,pathLength,r defs desc ellipse:cx,cy,pathLength,rx,ry ' +
      'foreignObject:height,width,x,y g line:pathLength,x1,x2,y1,y2 ' +
      'marker:markerHeight,markerUnits,markerWidth,orient,preserveAspectRatio,refX,refY,viewBox metadata ' +
      'path:d,pathLength polygon:pathLength,points polyline:pathLength,points ' +
      'rect:height,pathLength,rx,ry,width,x,y svg:height,preserveAspectRatio,viewBox,width,x,y ' +
      'text:dx,dy,lengthAdjust,rotate,textLength,x,y ' +
      'textPath:lengthAdjust,method,path,side,spacing,startOffset,textLength title ' +
      'tspan:dx,dy,lengthAdjust,rotate,textLength,x,y',
  ],
]

const DEFAULT_ATTRIBUTES =
  'dir lang title alignment-baseline baseline-shift clip-path clip-rule color color-interpolation cursor direction ' +
  'display displaystyle dominant-baseline fill fill-opacity fill-rule font-family font-size font-size-adjust ' +
  'font-stretch font-style font-variant font-weight letter-spacing marker-end marker-mid marker-start ' +
  'mathbackground mathcolor mathsize opacity paint-order pointer-events scriptlevel shape-rendering stop-color ' +
  'stop-opacity stroke stroke-dasharray stroke-dashoffset stroke-linecap stroke-linejoin stroke-miterlimit ' +
  'stroke-opacity stroke-width text-anchor text-decoration text-overflow text-rendering transform ' +
  'transform-origin unicode-bidi vector-effect visibility white-space word-spacing writing-mode'

const BASELINE_REMOVE_ELEMENTS: Name[] = [
  ...'base embed frame iframe object script'.split(' ').map((name) => ({ name, namespace: HTML })),
  { name: 'script', namespace: SVG },
  { name: 'use', namespace: SVG },
]

const NON_REPLACEABLE: Name[] = [
  { name: 'html', namespace: HTML },
  { name: 'svg', namespace: SVG },
  { name: 'math', namespace: MATHML },
]

const EVENT_HANDLER_ATTRIBUTES: Name[] = [
  ...new Set(
    ['HTMLElement', 'HTMLBodyElement', 'HTMLFrameSetElement', 'SVGElement'].flatMap((iface) =>
      (ATTRIBUTES[iface] ?? []).filter((name) => name.startsWith('on')),
    ),
  ),
].map((name) => ({ name, namespace: null }))

function builtinDefault(): ConfigInput {
  const elements: Input[] = []
  for (const [namespace, list] of DEFAULT_ELEMENTS) {
    for (const entry of list.split(' ')) {
      const [name, attributes] = entry.split(':')
      elements.push({ name, namespace, attributes: attributes?.split(',') ?? [] })
    }
  }
  return {
    elements,
    attributes: DEFAULT_ATTRIBUTES.split(' '),
    processingInstructions: [],
    comments: false,
    dataAttributes: false,
    javascriptURLs: false,
  }
}

const key = (item: Name): string => JSON.stringify([item.namespace, item.name])
const same = (a: Name, b: Name): boolean => a.name === b.name && a.namespace === b.namespace
const includes = (list: Name[] | undefined, item: Name): boolean => list?.some((entry) => same(entry, item)) ?? false
const hasDuplicates = (list: Name[]): boolean => new Set(list.map(key)).size !== list.length
const intersects = (a: Name[], b: Name[] | undefined): boolean => a.some((item) => includes(b, item))
const isCustomData = (item: Name): boolean => item.namespace === null && /^data-[^A-Z]+$/.test(item.name)

function remove(list: Name[] | undefined, item: Name): boolean {
  const index = list?.findIndex((entry) => same(entry, item)) ?? -1
  if (index < 0) {
    return false
  }
  list!.splice(index, 1)
  return true
}

function canonicalName(item: Input, defaultNamespace: string | null): Name {
  if (typeof item === 'string') {
    return { name: item, namespace: defaultNamespace }
  }
  return { name: item.name, namespace: item.namespace === '' ? null : item.namespace }
}

const canonicalElement = (item: Input): Name => canonicalName(item, HTML)
const canonicalAttribute = (item: Input): Name => canonicalName(item, null)
const canonicalTarget = (item: TargetInput): Target => ({ target: typeof item === 'string' ? item : item.target })

function canonicalElementWithAttributes(item: Input): ElementName {
  const result: ElementName = canonicalElement(item)
  if (typeof item !== 'string') {
    if (item.attributes !== undefined) {
      result.attributes = item.attributes.map(canonicalAttribute)
    }
    if (item.removeAttributes !== undefined) {
      result.removeAttributes = item.removeAttributes.map(canonicalAttribute)
    }
  }
  if (result.attributes === undefined && result.removeAttributes === undefined) {
    result.removeAttributes = []
  }
  return result
}

function canonicalize(input: ConfigInput, permissive: boolean): SanitizerConfig {
  const config: SanitizerConfig = {}
  if (input.elements !== undefined) {
    config.elements = input.elements.map(canonicalElementWithAttributes)
  }
  if (input.removeElements !== undefined) {
    config.removeElements = input.removeElements.map(canonicalElement)
  }
  if (config.elements === undefined && config.removeElements === undefined) {
    config.removeElements = []
  }
  if (input.replaceWithChildrenElements !== undefined) {
    config.replaceWithChildrenElements = input.replaceWithChildrenElements.map(canonicalElement)
  }
  if (input.processingInstructions !== undefined) {
    config.processingInstructions = input.processingInstructions.map(canonicalTarget)
  }
  if (input.removeProcessingInstructions !== undefined) {
    config.removeProcessingInstructions = input.removeProcessingInstructions.map(canonicalTarget)
  }
  if (config.processingInstructions === undefined && config.removeProcessingInstructions === undefined) {
    if (permissive) {
      config.removeProcessingInstructions = []
    } else {
      config.processingInstructions = []
    }
  }
  if (input.attributes !== undefined) {
    config.attributes = input.attributes.map(canonicalAttribute)
  }
  if (input.removeAttributes !== undefined) {
    config.removeAttributes = input.removeAttributes.map(canonicalAttribute)
  }
  if (config.attributes === undefined && config.removeAttributes === undefined) {
    config.removeAttributes = []
  }
  config.comments = input.comments ?? permissive
  if (input.dataAttributes !== undefined || config.attributes !== undefined) {
    config.dataAttributes = input.dataAttributes ?? permissive
  }
  config.javascriptURLs = input.javascriptURLs ?? permissive
  return config
}

function isValid(config: SanitizerConfig): boolean {
  if (config.elements !== undefined && config.removeElements !== undefined) {
    return false
  }
  if (config.processingInstructions !== undefined && config.removeProcessingInstructions !== undefined) {
    return false
  }
  if (config.attributes !== undefined && config.removeAttributes !== undefined) {
    return false
  }
  const targets = (config.processingInstructions ?? config.removeProcessingInstructions)!.map((pi) => pi.target)
  if (
    hasDuplicates(config.elements ?? config.removeElements!) ||
    hasDuplicates(config.replaceWithChildrenElements ?? []) ||
    new Set(targets).size !== targets.length ||
    hasDuplicates(config.attributes ?? config.removeAttributes!)
  ) {
    return false
  }
  const replaced = config.replaceWithChildrenElements ?? []
  if (replaced.some((element) => includes(NON_REPLACEABLE, element))) {
    return false
  }
  if (intersects(config.elements ?? config.removeElements!, replaced)) {
    return false
  }
  if (config.attributes !== undefined) {
    for (const element of config.elements ?? []) {
      if (
        (element.attributes !== undefined && hasDuplicates(element.attributes)) ||
        (element.removeAttributes !== undefined && hasDuplicates(element.removeAttributes)) ||
        intersects(config.attributes, element.attributes) ||
        !(element.removeAttributes ?? []).every((item) => includes(config.attributes, item)) ||
        (config.dataAttributes === true && (element.attributes ?? []).some(isCustomData))
      ) {
        return false
      }
    }
    return !(config.dataAttributes === true && config.attributes.some(isCustomData))
  }
  for (const element of config.elements ?? []) {
    if (
      (element.attributes !== undefined && element.removeAttributes !== undefined) ||
      (element.attributes !== undefined && hasDuplicates(element.attributes)) ||
      (element.removeAttributes !== undefined && hasDuplicates(element.removeAttributes)) ||
      intersects(config.removeAttributes!, element.attributes) ||
      intersects(config.removeAttributes!, element.removeAttributes)
    ) {
      return false
    }
  }
  return config.dataAttributes === undefined
}

function removeElement(config: SanitizerConfig, element: Name): boolean {
  const modified = remove(config.replaceWithChildrenElements, element)
  if (config.elements !== undefined) {
    return remove(config.elements, element) || modified
  }
  if (includes(config.removeElements, element)) {
    return modified
  }
  config.removeElements!.push(element)
  return true
}

function removeAttribute(config: SanitizerConfig, attribute: Name): boolean {
  if (config.attributes !== undefined) {
    let modified = remove(config.attributes, attribute)
    for (const element of config.elements ?? []) {
      if (remove(element.attributes, attribute)) {
        modified = true
      }
      remove(element.removeAttributes, attribute)
    }
    return modified
  }
  if (includes(config.removeAttributes, attribute)) {
    return false
  }
  for (const element of config.elements ?? []) {
    remove(element.attributes, attribute)
    remove(element.removeAttributes, attribute)
  }
  config.removeAttributes!.push(attribute)
  return true
}

function removeUnsafe(config: SanitizerConfig): boolean {
  let result = false
  for (const element of BASELINE_REMOVE_ELEMENTS) {
    result = removeElement(config, element) || result
  }
  for (const attribute of EVENT_HANDLER_ATTRIBUTES) {
    result = removeAttribute(config, attribute) || result
  }
  if (config.javascriptURLs === true) {
    config.javascriptURLs = false
    result = true
  }
  return result
}

function configure(R: Realm, input: ConfigInput, permissive: boolean): SanitizerConfig {
  const config = canonicalize(input, permissive)
  if (!isValid(config)) {
    throw typeError(R, 'The sanitizer configuration is not valid.')
  }
  return config
}

class SanitizerImpl extends StateImpl<SanitizerConfig> {}

const configOf = (self: Platform): SanitizerConfig => StateImpl.state(self as SanitizerImpl)

export const Sanitizer = {
  construct(R: Realm, newTarget: Function, configuration: ConfigInput | string = 'default'): object {
    const input = typeof configuration === 'string' ? builtinDefault() : configuration
    return create(R, IFACE.Sanitizer, SanitizerImpl, [configure(R, input, true)], newTarget)
  },
  removeElement: (_: Realm, self: Platform, element: Input) => removeElement(configOf(self), canonicalElement(element)),
  removeAttribute: (_: Realm, self: Platform, attribute: Input) =>
    removeAttribute(configOf(self), canonicalAttribute(attribute)),
  removeUnsafe: (_: Realm, self: Platform) => removeUnsafe(configOf(self)),
}

const SAFE_DEFAULT = canonicalize(builtinDefault(), false)
removeUnsafe(SAFE_DEFAULT)
binding.setSafeSanitizer(SAFE_DEFAULT)

export function sanitizerConfig(R: Realm, options: { sanitizer?: unknown }, safe: boolean): SanitizerConfig | null {
  const input = options.sanitizer ?? (safe ? 'default' : undefined)
  if (input === undefined) {
    return null
  }
  if (input === 'default' && safe) {
    return SAFE_DEFAULT
  }
  const sanitizer = typeof input === 'object' && input !== null ? Platform.unwrap(input) : null
  const config = configure(
    R,
    typeof input === 'string'
      ? builtinDefault()
      : sanitizer instanceof SanitizerImpl
        ? configOf(sanitizer)
        : (input as ConfigInput),
    !safe,
  )
  if (safe) {
    removeUnsafe(config)
  }
  return config
}
