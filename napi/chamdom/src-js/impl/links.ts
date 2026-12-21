import { NodeField, NodeFlag, binding, read } from '../native';
import { ownerDocumentOf } from '../wrap';
import { getAttributeValue } from './element';
import { documentState, originOf, parseURL } from './document';
import { cancelBody } from '../redirects';
import { fetchFromMarkup } from './fetch';
import { hooks } from './hooks';
import { asciiLowercase } from './node';
import { isHTML } from './forms';
import { baseTarget } from './submission';
import type { Realm } from '../types/realm';

export const elementNoopener = (id: number, target: string): boolean => {
  const rel = asciiLowercase(getAttributeValue(id, 'rel') ?? '').split(/[\t\n\f\r ]+/);
  return (
    rel.includes('noopener') ||
    rel.includes('noreferrer') ||
    (!rel.includes('opener') && asciiLowercase(target) === '_blank')
  );
};

export const followHyperlink = (R: Realm, id: number): void => {
  const href = getAttributeValue(id, 'href');
  const document = ownerDocumentOf(id);
  if (
    href === null ||
    R.window === undefined ||
    (isHTML(id, 'area') && (read(id, NodeField.KIND) & NodeFlag.CONNECTED) === 0)
  ) {
    return;
  }
  const url = parseURL(document, href);
  if (url !== null && getAttributeValue(id, 'download') !== null) {
    hooks.downloadHyperlink(document, url.href);
  } else if (url !== null) {
    const target = getAttributeValue(id, 'target') ?? baseTarget(document);
    hooks.followHyperlink(document, target, url.href, elementNoopener(id, target));
    sendPings(R, id, document, url.href);
  }
};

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

const LEGACY_REFERRER_POLICIES: Record<string, string> = {
  never: 'no-referrer',
  default: 'strict-origin-when-cross-origin',
  always: 'unsafe-url',
  'origin-when-crossorigin': 'origin-when-cross-origin',
};

const documentReferrerPolicy = (document: number): string => {
  let policy = '';
  for (const meta of Array.from(binding.querySelectorAll(document, 'meta[name][content]') ?? [])) {
    const content = asciiLowercase(getAttributeValue(meta, 'content')!);
    const value = LEGACY_REFERRER_POLICIES[content] ?? content;
    if (asciiLowercase(getAttributeValue(meta, 'name')!) === 'referrer' && REFERRER_POLICIES.has(value)) {
      policy = value;
    }
  }
  return policy;
};

const sendPings = (R: Realm, id: number, document: number, target: string): void => {
  const ping = getAttributeValue(id, 'ping');
  if (ping === null) {
    return;
  }
  const from = new URL(documentState(document).url);
  const origin = new URL(originOf(document)).origin;
  const policy = documentReferrerPolicy(document);
  for (const token of ping.split(/[\t\n\f\r ]+/)) {
    const url = token === '' ? null : parseURL(document, token);
    if (url === null || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
      continue;
    }
    const headers: Record<string, string> = { 'content-type': 'text/ping', 'ping-to': target };
    if (url.origin === from.origin) {
      headers['ping-from'] = from.href;
    } else if (from.protocol !== 'https:') {
      headers.referer = from.href;
      headers['ping-from'] = from.href;
    }
    const downgrade = origin.startsWith('https:') && url.protocol !== 'https:';
    headers.origin =
      policy === 'no-referrer' ||
      (downgrade &&
        ['no-referrer-when-downgrade', 'strict-origin', 'strict-origin-when-cross-origin'].includes(policy)) ||
      (policy === 'same-origin' && url.origin !== origin)
        ? 'null'
        : origin;
    fetchFromMarkup(
      R,
      url.href,
      null,
      { headers, method: 'POST', body: new TextEncoder().encode('PING'), mode: 'no-cors', credentials: 'include' },
      R.requests.signal,
    ).then(
      (result) => result !== null && cancelBody(result.body),
      () => {},
    );
  }
};
