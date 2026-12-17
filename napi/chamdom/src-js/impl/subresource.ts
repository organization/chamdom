import { documentOrigin } from '../loader';
import { ownerDocumentOf, wrap } from '../wrap';
import { decodeDataUrl } from './fetch';
import { resolveObjectURL } from './file';
import type { FetchRequest, Subresource } from '../types/network';
import type { Realm } from '../types/realm';

const load = async (
  R: Realm,
  url: string,
  element: number,
  request: FetchRequest | undefined,
  text: boolean,
): Promise<Subresource | null> => {
  if (url.startsWith('data:')) {
    const decoded = decodeDataUrl(url);
    return decoded === null ? null : { body: decoded.bytes, clean: true };
  }
  if (url.startsWith('blob:')) {
    const blob = resolveObjectURL(url);
    return blob === undefined ? null : { body: new Uint8Array(await blob.arrayBuffer()), clean: true };
  }
  if (!R.loadSubresources) {
    return null;
  }
  if (R.fetchResource !== undefined) {
    const result = await R.fetchResource(url, element === 0 ? null : wrap(element), R.requests.signal, request);
    if (result === null || result instanceof Uint8Array) {
      return result === null ? null : { body: result, clean: true };
    }
    return { body: result.body, clean: result.tainting !== 'opaque' };
  }
  const local = text ? R.loadResource?.(url) : R.loadBinary?.(url);
  if (local === undefined || local === null) {
    return null;
  }
  const origin = documentOrigin(element === 0 ? R.document : ownerDocumentOf(element));
  return {
    body: typeof local === 'string' ? new TextEncoder().encode(local) : local,
    clean: request?.mode === 'cors' || URL.parse(url)?.origin === origin,
  };
};

export const loadSubresource = (
  R: Realm,
  url: string,
  element: number,
  request?: FetchRequest,
  text = false,
): Promise<Subresource | null> => load(R, url, element, request, text).catch(() => null);
