import { Buffer } from 'node:buffer';
import { domainToASCII } from 'node:url';

import { binding } from './native';
import type {
  BufferedFetcher,
  Cookie,
  CookieContext,
  CookieStore,
  FetchedResource,
  FetchRequest,
  FetchStep,
  NetworkFetcher,
  ResourceBody,
  ResourceFetcher,
  StreamedResource,
  StreamFetcher,
  Tainting,
} from './types/network';

export const resourceBody = (result: Uint8Array | FetchedResource | null): Uint8Array | null =>
  result === null || result instanceof Uint8Array ? result : result.body;

export const resourceHeader = (
  result: Uint8Array | { headers?: Iterable<[string, string]> } | null,
  name: string,
): string | undefined => {
  if (result === null || result instanceof Uint8Array) {
    return undefined;
  }
  return [...(result.headers ?? [])].find(([header]) => header.toLowerCase() === name)?.[1];
};

export const readBody = async (body: ResourceBody): Promise<Uint8Array> => {
  if (body instanceof Uint8Array) {
    return body;
  }
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of body as AsyncIterable<Uint8Array>) {
    chunks.push(chunk);
    length += chunk.length;
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
};

export const cancelBody = (body: ResourceBody): void => {
  if (body instanceof ReadableStream) {
    body.cancel().catch(() => {});
  } else if (!(body instanceof Uint8Array)) {
    body[Symbol.asyncIterator]()
      .return?.()
      ?.catch(() => {});
  }
};

export const MAX_REDIRECTS = 20;

export const BAD_PORTS = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110,
  111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061,
  6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

const REFERRER_POLICIES = new Set([
  'no-referrer',
  'no-referrer-when-downgrade',
  'same-origin',
  'origin',
  'strict-origin',
  'origin-when-cross-origin',
  'strict-origin-when-cross-origin',
  'unsafe-url',
]);

export const referrerPolicy = (value: string | null | undefined): string => {
  const policy = value?.toLowerCase() ?? '';
  return REFERRER_POLICIES.has(policy) ? policy : '';
};

export const referrerPolicyHeader = (value: string | undefined): string => {
  let policy = '';
  for (const token of value?.split(',') ?? []) {
    policy = referrerPolicy(token.trim()) || policy;
  }
  return policy;
};

export const trustworthy = (url: URL): boolean =>
  url.protocol === 'https:' ||
  url.protocol === 'wss:' ||
  url.protocol === 'file:' ||
  url.hostname === 'localhost' ||
  url.hostname.endsWith('.localhost') ||
  url.hostname === '[::1]' ||
  /^127(\.\d+){3}$/.test(url.hostname);

export const referrerFor = (source: string, target: string, policy: string): string => {
  let referrer: URL;
  let request: URL;
  try {
    referrer = new URL(source);
    request = new URL(target);
  } catch {
    return '';
  }
  if (referrer.protocol === 'about:' || referrer.protocol === 'blob:' || referrer.protocol === 'data:') {
    return '';
  }
  referrer.username = '';
  referrer.password = '';
  referrer.hash = '';
  const origin = `${referrer.origin}/`;
  const full = referrer.href.length > 4096 ? origin : referrer.href;
  const sameOrigin = referrer.origin === request.origin;
  const downgrade = trustworthy(referrer) && !trustworthy(request);
  switch (policy || 'strict-origin-when-cross-origin') {
    case 'no-referrer':
      return '';
    case 'origin':
      return origin;
    case 'unsafe-url':
      return full;
    case 'strict-origin':
      return downgrade ? '' : origin;
    case 'same-origin':
      return sameOrigin ? full : '';
    case 'origin-when-cross-origin':
      return sameOrigin ? full : origin;
    case 'no-referrer-when-downgrade':
      return downgrade ? '' : full;
    default:
      return sameOrigin ? full : downgrade ? '' : origin;
  }
};

const httpOrigin = (url: string): string | null => {
  const parsed = URL.parse(url);
  return parsed !== null && (parsed.protocol === 'http:' || parsed.protocol === 'https:') ? parsed.origin : null;
};

const responseTainting = (mode: FetchRequest['mode'], urls: string[], origin: string): Tainting | null => {
  let tainting: Tainting = 'basic';
  for (const url of urls) {
    const hop = httpOrigin(url);
    if (mode === 'navigate' || hop === null || (tainting === 'basic' && hop === origin)) {
      continue;
    }
    if (mode === 'same-origin') {
      return null;
    }
    tainting = mode === 'cors' ? 'cors' : 'opaque';
  }
  return tainting;
};

const serializedOrigin = (urls: string[], origin: string): string =>
  urls.some(
    (url, index) =>
      index > 0 && httpOrigin(url) !== httpOrigin(urls[index - 1]) && httpOrigin(urls[index - 1]) !== origin,
  )
    ? 'null'
    : origin;

const corsCheck = (result: StreamedResource, origin: string, include: boolean): boolean => {
  const allowed = resourceHeader(result, 'access-control-allow-origin')?.trim();
  if (allowed === undefined) {
    return false;
  }
  if (!include && allowed === '*') {
    return true;
  }
  return (
    allowed === origin && (!include || resourceHeader(result, 'access-control-allow-credentials')?.trim() === 'true')
  );
};

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CONTENT_HEADERS = ['content-encoding', 'content-language', 'content-location', 'content-type'];

const deleteHeaders = (headers: Record<string, string>, names: string[]): void => {
  for (const key of Object.keys(headers)) {
    if (names.includes(key.toLowerCase())) {
      delete headers[key];
    }
  }
};

export const fetchSteps = function* (
  url: string,
  request: FetchRequest,
  origin: string,
): Generator<FetchStep, StreamedResource | null, Uint8Array | StreamedResource | null> {
  const mode = request.mode ?? 'no-cors';
  const credentials = request.credentials ?? 'include';
  const headers = { ...request.headers };
  let method = request.method ?? 'GET';
  let body = request.body;
  const urls = [url];
  for (;;) {
    const tainting = responseTainting(mode, urls, origin);
    if (tainting === null) {
      return null;
    }
    const current = urls.at(-1)!;
    const hop = { ...headers };
    if (
      tainting === 'cors' ||
      (method !== 'GET' && method !== 'HEAD' && !Object.keys(hop).some((key) => key.toLowerCase() === 'origin'))
    ) {
      deleteHeaders(hop, ['origin']);
      hop.origin = serializedOrigin(urls, origin);
    }
    const include = credentials === 'include' || (credentials === 'same-origin' && tainting === 'basic');
    const fetched = yield [
      current,
      { headers: hop, credentials: include ? 'include' : 'omit', redirect: 'manual', method, body },
    ];
    if (fetched === null) {
      return null;
    }
    const result: StreamedResource = fetched instanceof Uint8Array ? { body: fetched } : { ...fetched };
    urls.push(...(result.urls ?? [current]).slice(1));
    const final = responseTainting(mode, urls, origin);
    if (
      final === null ||
      (final === 'cors' &&
        result.headers !== undefined &&
        !corsCheck(result, serializedOrigin(urls, origin), credentials === 'include'))
    ) {
      cancelBody(result.body);
      return null;
    }
    const location = resourceHeader(result, 'location');
    if (result.status === undefined || !REDIRECT_STATUSES.has(result.status) || location === undefined) {
      return { ...result, urls, tainting: final };
    }
    cancelBody(result.body);
    const from = new URL(urls.at(-1)!);
    const next = URL.parse(location, from);
    if (next === null) {
      throw new TypeError(`Invalid redirect URL: ${location}`);
    }
    if (next.protocol !== 'http:' && next.protocol !== 'https:') {
      throw new TypeError(`Cannot redirect to non-HTTP(S) URL: ${next.href}`);
    }
    if (urls.length > MAX_REDIRECTS) {
      throw new TypeError(`Too many redirects (max ${MAX_REDIRECTS})`);
    }
    if (!location.includes('#')) {
      next.hash = from.hash;
    }
    if (
      ((result.status === 301 || result.status === 302) && method === 'POST') ||
      (result.status === 303 && method !== 'GET' && method !== 'HEAD')
    ) {
      method = 'GET';
      body = undefined;
      deleteHeaders(headers, CONTENT_HEADERS);
    }
    if (next.origin !== from.origin) {
      deleteHeaders(headers, ['authorization']);
    }
    urls.push(next.href);
  }
};

export const fetchWithModes = (fetcher: ResourceFetcher, documentOrigin: () => string): StreamFetcher => {
  return async (url, element, signal, request = { headers: {} }) => {
    const steps = fetchSteps(url, request, request.origin ?? documentOrigin());
    const hops = AbortSignal.any([signal]);
    let step = steps.next();
    while (step.done !== true) {
      step = steps.next(await fetcher(step.value[0], element, hops, step.value[1]));
    }
    return step.value;
  };
};

export const requestCookies = (
  cookies: CookieStore | undefined,
  url: string,
  headers: Record<string, string>,
  context?: CookieContext,
): void => {
  const cookie = cookies?.get(url, true, context) ?? '';
  if (cookie !== '') {
    headers.cookie = cookie;
  }
};

export const storeCookies = (
  cookies: CookieStore | undefined,
  url: string,
  headers: Iterable<[string, string]>,
  context?: CookieContext,
): void => {
  for (const [name, value] of headers) {
    if (name.toLowerCase() === 'set-cookie') {
      cookies?.set(url, value, true, context);
    }
  }
};

const fetchHop: NetworkFetcher = (url, init) => fetch(url, init);

export const networkFetcher =
  (
    transport: NetworkFetcher | undefined,
    cookies: CookieStore | undefined,
    cookieContext?: (url: string, method: string) => CookieContext,
  ): ResourceFetcher =>
  async (url, _, signal, request) => {
    const store = request.credentials === 'include' ? cookies : undefined;
    const method = request.method ?? 'GET';
    const context = cookieContext?.(url, method);
    const headers = { ...request.headers };
    requestCookies(store, url, headers, context);
    const response = await (transport ?? fetchHop)(url, {
      method,
      headers,
      body: request.body as BodyInit | undefined,
      signal,
      redirect: 'manual',
    });
    const pairs = [...response.headers];
    storeCookies(store, url, pairs, context);
    return {
      body: response.body ?? new Uint8Array(),
      status: response.status,
      statusText: response.statusText,
      headers: pairs,
      urls: [url],
    };
  };

const SAFELISTED_RESPONSE_HEADERS = new Set([
  'cache-control',
  'content-language',
  'content-length',
  'content-type',
  'expires',
  'last-modified',
  'pragma',
]);

export const responseHeaders = (
  headers: Iterable<[string, string]>,
  tainting: Tainting | undefined,
  credentials: string,
): [string, string][] => {
  const list = [...headers].filter(([name]) => !/^set-cookie2?$/i.test(name));
  if (tainting !== 'cors') {
    return tainting === 'opaque' ? [] : list;
  }
  const exposed = new Set(
    list
      .filter(([name]) => name.toLowerCase() === 'access-control-expose-headers')
      .flatMap(([, value]) => value.split(',').map((token) => token.trim().toLowerCase())),
  );
  if (exposed.has('*') && credentials !== 'include') {
    return list;
  }
  return list.filter(
    ([name]) => SAFELISTED_RESPONSE_HEADERS.has(name.toLowerCase()) || exposed.has(name.toLowerCase()),
  );
};

const IP_HOST = /^[\d.]+$|^\[/;

const registrableDomain = (host: string): string | null =>
  IP_HOST.test(host) ? null : binding.registrableDomain(host);

const SITE_SCHEMES: Record<string, string> = { 'ws:': 'http:', 'wss:': 'https:' };

export const siteOf = (url: string): string | null => {
  const parsed = URL.parse(url);
  return parsed === null || parsed.origin === 'null'
    ? null
    : `${SITE_SCHEMES[parsed.protocol] ?? parsed.protocol}//${registrableDomain(parsed.hostname) ?? parsed.hostname}`;
};

const COOKIE_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:']);

const cookieURL = (url: string): URL | null => {
  const parsed = URL.parse(url);
  return parsed !== null && COOKIE_SCHEMES.has(parsed.protocol) ? parsed : null;
};

const secureURL = (url: URL): boolean => {
  const host = url.hostname.replace(/\.$/, '');
  return (
    url.protocol === 'https:' ||
    url.protocol === 'wss:' ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '[::1]' ||
    /^127(\.\d+){3}$/.test(host)
  );
};

const isSubdomain = (host: string, domain: string): boolean => host === domain || host.endsWith(`.${domain}`);

const pathMatch = (path: string, cookiePath: string): boolean =>
  path === cookiePath || (path.startsWith(cookiePath) && (cookiePath.endsWith('/') || path[cookiePath.length] === '/'));

const defaultPath = (path: string): string =>
  path.startsWith('/') && path.lastIndexOf('/') > 0 ? path.slice(0, path.lastIndexOf('/')) : '/';

const hasControl = (text: string): boolean =>
  Array.from(text).some((character) => character < ' ' || character === '\x7f');

const trimCookie = (text: string): string => text.replace(/^[\t ]+|[\t ]+$/g, '');

const splitPair = (segment: string, nameless: boolean): [string, string] => {
  const equals = segment.indexOf('=');
  if (equals !== -1) {
    return [trimCookie(segment.slice(0, equals)), trimCookie(segment.slice(equals + 1))];
  }
  return nameless ? ['', trimCookie(segment)] : [trimCookie(segment), ''];
};

const parseCookie = (line: string): { name: string; value: string; attributes: Map<string, string> } | null => {
  const [head, ...tail] = line.split(';');
  const [name, value] = splitPair(head, true);
  const attributes = new Map<string, string>();
  for (const [key, argument] of tail.map((segment) => splitPair(segment, false))) {
    if (hasControl(key) || hasControl(argument)) {
      return null;
    }
    if (argument.length <= 1024) {
      attributes.set(key.toLowerCase(), argument);
    }
  }
  return hasControl(name) ||
    hasControl(value) ||
    name.length + value.length > 4096 ||
    (name === '' && (value === '' || value.includes('=')))
    ? null
    : { name, value, attributes };
};

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

const parseExpires = (text: string): number | null => {
  let day: number | undefined;
  let month: number | undefined;
  let year: number | undefined;
  let time: number[] | undefined;
  for (const token of text.split(/[\t !"#$%&'()*+,\-./;<=>?@[\\\]^_`{|}~]+/)) {
    if (token === '') {
      continue;
    }
    if (!/^\d/.test(token)) {
      const index = MONTHS.indexOf(token.slice(0, 3).toLowerCase());
      month ??= index === -1 ? undefined : index;
    } else if (token.includes(':')) {
      time ??= /^(\d\d?):(\d\d?):(\d\d?)/.exec(token)?.slice(1).map(Number);
    } else if (day === undefined && token.length <= 2) {
      day = parseInt(token, 10);
    } else if (year === undefined && token.length <= 5) {
      year = parseInt(token, 10);
    }
  }
  if (day === undefined || month === undefined || year === undefined || time === undefined) {
    return null;
  }
  const [hour, minute, second] = time;
  const fullYear = year >= 70 && year <= 99 ? year + 1900 : year <= 69 ? year + 2000 : year;
  const date = new Date(Date.UTC(fullYear, month, day, hour, minute, second));
  return hour < 24 && minute < 60 && second < 60 && date.getUTCDate() === day ? date.getTime() : null;
};

const cookieDomain = (host: string, attribute: string | undefined): [domain: string, hostOnly: boolean] | null => {
  if (!attribute || (IP_HOST.test(host) && attribute === host)) {
    return [host, true];
  }
  const bare = attribute.replace(/^\./, '');
  const domain = /[ #%/:<>?@[\\\]^|]/.test(bare) ? '' : domainToASCII(Buffer.from(bare, 'latin1').toString());
  if (domain === '') {
    return null;
  }
  const site = registrableDomain(host);
  if (site === null) {
    return bare.toLowerCase() === host ? [host, true] : null;
  }
  return registrableDomain(domain) === site && isSubdomain(host, domain) ? [domain, false] : null;
};

const SAME_SITE = ['none', 'lax', 'strict'] as const;
const PRIORITIES = ['low', 'medium', 'high'];
const QUOTAS = [30, 50, 70];
const PURGE_ROUNDS: [priority: number, protectSecure: boolean][] = [
  [0, true],
  [0, false],
  [1, true],
  [2, true],
  [1, false],
  [2, false],
];
const DAY = 86_400_000;

const partitionOf = (context: CookieContext | undefined): string | undefined =>
  context?.partitionKey && `${context.partitionKey.topLevelSite} ${context.partitionKey.crossSiteAncestor}`;

const sendable = (cookie: Cookie, context: CookieContext['sameSite'], time: number): boolean =>
  context === 'strict' ||
  cookie.sameSite === 'none' ||
  (context === 'lax' && cookie.sameSite !== 'strict') ||
  (context === 'lax-unsafe' && cookie.sameSite === undefined && time - cookie.creation <= 120_000);

const leastRecent = (a: Cookie, b: Cookie): number => a.access - b.access || a.creation - b.creation;

const cookieSize = (cookie: Cookie): number => cookie.name.length + cookie.value.length;

export const createCookieStore = (): CookieStore => {
  let cookies: Cookie[] = [];
  let clock = 0;
  const evict = (cookie: Cookie, time: number): void => {
    const doomed = new Set<Cookie>();
    const group = cookies
      .filter((other) => other.partition === cookie.partition && other.group === cookie.group)
      .sort(leastRecent);
    if (cookie.partition !== undefined) {
      let bytes = group.reduce((sum, other) => sum + cookieSize(other), 0);
      for (const [index, other] of group.entries()) {
        if (bytes <= 10240 && group.length - index <= 180) {
          break;
        }
        doomed.add(other);
        bytes -= cookieSize(other);
      }
    } else if (group.length > 180) {
      let goal = group.length - 150;
      for (const [priority, protectSecure] of PURGE_ROUNDS) {
        const candidates = group.filter((other) => other.priority === priority && !doomed.has(other));
        let deletable =
          candidates.length - (protectSecure ? candidates.filter((other) => other.secure).length : QUOTAS[priority]);
        for (const other of candidates) {
          if (goal === 0 || deletable <= 0) {
            break;
          }
          if (!protectSecure || !other.secure) {
            doomed.add(other);
            goal--;
            deletable--;
          }
        }
      }
    }
    const unpartitioned = cookies.filter((other) => other.partition === undefined && !doomed.has(other));
    if (cookie.partition === undefined && unpartitioned.length > 3300) {
      let goal = unpartitioned.length - 3000;
      for (const secure of [false, true]) {
        const stale = unpartitioned
          .filter((other) => other.secure === secure)
          .sort(leastRecent)
          .slice(0, goal)
          .filter((other) => other.access < time - 30 * DAY);
        stale.forEach((other) => doomed.add(other));
        goal -= stale.length;
      }
    }
    cookies = cookies.filter((other) => !doomed.has(other));
  };
  return {
    get(url, http = false, context) {
      const target = cookieURL(url);
      if (target === null) {
        return '';
      }
      const time = Date.now();
      cookies = cookies.filter((cookie) => cookie.expires > time);
      const host = target.hostname;
      const secure = secureURL(target);
      const partition = partitionOf(context);
      const matched = cookies
        .filter(
          (cookie) =>
            (cookie.hostOnly ? host === cookie.domain : isSubdomain(host, cookie.domain)) &&
            pathMatch(target.pathname, cookie.path) &&
            (secure || !cookie.secure) &&
            (http || !cookie.httpOnly) &&
            (cookie.partition === undefined || cookie.partition === partition) &&
            sendable(cookie, context?.sameSite ?? 'strict', time),
        )
        .sort((a, b) => b.path.length - a.path.length || a.creation - b.creation);
      for (const cookie of matched) {
        if (time - cookie.access >= 60_000) {
          cookie.access = time;
        }
      }
      const line = matched
        .map((cookie) => (cookie.name === '' ? cookie.value : `${cookie.name}=${cookie.value}`))
        .join('; ');
      return http ? line : Buffer.from(line, 'latin1').toString();
    },
    set(url, header, http = false, context) {
      const target = cookieURL(url);
      const parsed = target === null ? null : parseCookie(http ? header : Buffer.from(header).toString('latin1'));
      if (target === null || parsed === null) {
        return;
      }
      const { name, value, attributes } = parsed;
      const host = target.hostname;
      const secureSource = secureURL(target);
      const resolved = cookieDomain(host, attributes.get('domain'));
      const secure = attributes.has('secure');
      const httpOnly = attributes.has('httponly');
      const partitioned = attributes.has('partitioned');
      const sameSite = SAME_SITE.find((mode) => mode === attributes.get('samesite')?.toLowerCase());
      const prefix = /^__(secure|host|http)-/i.exec(name)?.[1].toLowerCase();
      const domainAttribute = attributes.get('domain');
      const hostDomain = !domainAttribute || (IP_HOST.test(host) && domainAttribute === host);
      if (
        resolved === null ||
        (secure && !secureSource) ||
        (httpOnly && !http) ||
        ((sameSite === 'none' || partitioned || prefix !== undefined) && !secure) ||
        (context?.sameSite === 'none' && sameSite !== 'none') ||
        (prefix === 'host' && (attributes.get('path') !== '/' || !hostDomain)) ||
        ((prefix === 'http' || /^__host-http-/i.test(name)) && !httpOnly) ||
        (name === '' && /^__(secure|host|http)-/i.test(value))
      ) {
        return;
      }
      const [domain, hostOnly] = resolved;
      const pathAttribute = attributes.get('path') ?? '';
      const path = pathAttribute.startsWith('/') ? pathAttribute : defaultPath(target.pathname);
      const partition = partitioned ? partitionOf(context) : undefined;
      const time = Date.now();
      const creation = (clock = Math.max(time, clock + 0.001));
      const maxAge = attributes.get('max-age');
      const expiresAttribute = attributes.get('expires');
      const expiry =
        maxAge !== undefined && /^-?\d+$/.test(maxAge)
          ? Number(maxAge) > 0
            ? creation + Number(maxAge) * 1000
            : -Infinity
          : ((expiresAttribute ? parseExpires(expiresAttribute) : null) ?? Infinity);
      const priority = PRIORITIES.indexOf(attributes.get('priority')?.toLowerCase() ?? '');
      cookies = cookies.filter((cookie) => cookie.expires > time);
      const existing = cookies.find(
        (cookie) =>
          cookie.name === name &&
          cookie.domain === domain &&
          cookie.hostOnly === hostOnly &&
          cookie.path === path &&
          cookie.partition === partition,
      );
      if (
        (!http && existing?.httpOnly === true) ||
        (!secureSource &&
          cookies.some(
            (cookie) =>
              cookie.secure &&
              cookie.name === name &&
              cookie.partition === partition &&
              (isSubdomain(cookie.domain, domain) || isSubdomain(domain, cookie.domain)) &&
              pathMatch(path, cookie.path),
          ))
      ) {
        return;
      }
      cookies = cookies.filter((cookie) => cookie !== existing);
      if (expiry <= time) {
        return;
      }
      const cookie: Cookie = {
        name,
        value,
        domain,
        hostOnly,
        path,
        secure,
        httpOnly,
        sameSite,
        priority: priority === -1 ? 1 : priority,
        partition,
        group: registrableDomain(domain) ?? domain,
        expires: expiry === Infinity ? Infinity : Math.min(expiry, creation + 400 * DAY),
        creation: existing?.value === value ? existing.creation : creation,
        access: creation,
      };
      cookies.push(cookie);
      evict(cookie, time);
    },
  };
};

export const buffered =
  (fetcher: StreamFetcher): BufferedFetcher =>
  (url, element, signal, request) =>
    fetcher(url, element, signal, request).then(async (result) =>
      result === null ? null : { ...result, body: await readBody(result.body) },
    );
