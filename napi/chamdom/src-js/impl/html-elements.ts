import { IFACE } from '../generated/ids';

const BY_NAME: Record<string, string> = {
  a: 'HTMLAnchorElement',
  area: 'HTMLAreaElement',
  audio: 'HTMLAudioElement',
  base: 'HTMLBaseElement',
  blockquote: 'HTMLQuoteElement',
  body: 'HTMLBodyElement',
  br: 'HTMLBRElement',
  button: 'HTMLButtonElement',
  camera: 'HTMLCameraElement',
  canvas: 'HTMLCanvasElement',
  caption: 'HTMLTableCaptionElement',
  col: 'HTMLTableColElement',
  colgroup: 'HTMLTableColElement',
  data: 'HTMLDataElement',
  datalist: 'HTMLDataListElement',
  del: 'HTMLModElement',
  details: 'HTMLDetailsElement',
  dialog: 'HTMLDialogElement',
  dir: 'HTMLDirectoryElement',
  div: 'HTMLDivElement',
  dl: 'HTMLDListElement',
  embed: 'HTMLEmbedElement',
  fieldset: 'HTMLFieldSetElement',
  font: 'HTMLFontElement',
  form: 'HTMLFormElement',
  frame: 'HTMLFrameElement',
  frameset: 'HTMLFrameSetElement',
  geolocation: 'HTMLGeolocationElement',
  h1: 'HTMLHeadingElement',
  h2: 'HTMLHeadingElement',
  h3: 'HTMLHeadingElement',
  h4: 'HTMLHeadingElement',
  h5: 'HTMLHeadingElement',
  h6: 'HTMLHeadingElement',
  head: 'HTMLHeadElement',
  hr: 'HTMLHRElement',
  html: 'HTMLHtmlElement',
  iframe: 'HTMLIFrameElement',
  img: 'HTMLImageElement',
  input: 'HTMLInputElement',
  ins: 'HTMLModElement',
  install: 'HTMLInstallElement',
  label: 'HTMLLabelElement',
  legend: 'HTMLLegendElement',
  li: 'HTMLLIElement',
  link: 'HTMLLinkElement',
  map: 'HTMLMapElement',
  marquee: 'HTMLMarqueeElement',
  menu: 'HTMLMenuElement',
  meta: 'HTMLMetaElement',
  meter: 'HTMLMeterElement',
  microphone: 'HTMLMicrophoneElement',
  object: 'HTMLObjectElement',
  ol: 'HTMLOListElement',
  optgroup: 'HTMLOptGroupElement',
  option: 'HTMLOptionElement',
  output: 'HTMLOutputElement',
  p: 'HTMLParagraphElement',
  param: 'HTMLParamElement',
  picture: 'HTMLPictureElement',
  pre: 'HTMLPreElement',
  listing: 'HTMLPreElement',
  xmp: 'HTMLPreElement',
  progress: 'HTMLProgressElement',
  q: 'HTMLQuoteElement',
  script: 'HTMLScriptElement',
  select: 'HTMLSelectElement',
  selectedcontent: 'HTMLSelectedContentElement',
  slot: 'HTMLSlotElement',
  source: 'HTMLSourceElement',
  span: 'HTMLSpanElement',
  style: 'HTMLStyleElement',
  table: 'HTMLTableElement',
  tbody: 'HTMLTableSectionElement',
  thead: 'HTMLTableSectionElement',
  tfoot: 'HTMLTableSectionElement',
  td: 'HTMLTableCellElement',
  th: 'HTMLTableCellElement',
  template: 'HTMLTemplateElement',
  textarea: 'HTMLTextAreaElement',
  time: 'HTMLTimeElement',
  title: 'HTMLTitleElement',
  tr: 'HTMLTableRowElement',
  track: 'HTMLTrackElement',
  ul: 'HTMLUListElement',
  usermedia: 'HTMLUserMediaElement',
  video: 'HTMLVideoElement',
};

const UNKNOWN = new Set(['applet', 'bgsound', 'blink', 'isindex', 'keygen', 'multicol', 'nextid', 'spacer']);

const PLAIN = new Set([
  'abbr',
  'acronym',
  'address',
  'article',
  'aside',
  'b',
  'basefont',
  'bdi',
  'bdo',
  'big',
  'center',
  'cite',
  'code',
  'dd',
  'dfn',
  'dt',
  'em',
  'figcaption',
  'figure',
  'footer',
  'header',
  'hgroup',
  'i',
  'kbd',
  'main',
  'mark',
  'nav',
  'nobr',
  'noembed',
  'noframes',
  'noscript',
  'plaintext',
  'rb',
  'rp',
  'rt',
  'rtc',
  'ruby',
  's',
  'samp',
  'search',
  'section',
  'small',
  'strike',
  'strong',
  'sub',
  'summary',
  'sup',
  'tt',
  'u',
  'var',
  'wbr',
]);

const ids = IFACE as Record<string, number>;

export const isValidCustomElementName = (name: string): boolean => {
  if (!/^[a-z][^A-Z\0\t\n\f\r />]*$/.test(name) || !name.includes('-')) {
    return false;
  }
  return ![
    'annotation-xml',
    'color-profile',
    'font-face',
    'font-face-src',
    'font-face-uri',
    'font-face-format',
    'font-face-name',
    'missing-glyph',
  ].includes(name);
};

const cache = new Map<string, number>();
const svgCache = new Map<string, number>();

const ABSTRACT_SVG = new Set(['gradient', 'graphics', 'geometry', 'textContent', 'textPositioning']);

export const svgInterface = (localName: string): number => {
  let iface = svgCache.get(localName);
  if (iface === undefined) {
    const name =
      localName === 'svg'
        ? 'SVGSVGElement'
        : localName === 'tspan'
          ? 'SVGTSpanElement'
          : `SVG${localName.charAt(0).toUpperCase()}${localName.slice(1)}Element`;
    iface = ABSTRACT_SVG.has(localName)
      ? IFACE.SVGElement
      : ((IFACE as Record<string, number>)[name] ?? IFACE.SVGElement);
    svgCache.set(localName, iface);
  }
  return iface;
};

export const htmlInterface = (localName: string): number => {
  let iface = cache.get(localName);
  if (iface === undefined) {
    iface = compute(localName);
    cache.set(localName, iface);
  }
  return iface;
};

const compute = (localName: string): number => {
  if (UNKNOWN.has(localName)) {
    return IFACE.HTMLUnknownElement;
  }
  if (PLAIN.has(localName)) {
    return IFACE.HTMLElement;
  }
  const name = BY_NAME[localName];
  if (name !== undefined && ids[name] !== undefined) {
    return ids[name];
  }
  return isValidCustomElementName(localName) ? IFACE.HTMLElement : IFACE.HTMLUnknownElement;
};

export const HTML_ELEMENT_INTERFACES = [...new Set(Object.values(BY_NAME))].filter((name) => ids[name] !== undefined);
