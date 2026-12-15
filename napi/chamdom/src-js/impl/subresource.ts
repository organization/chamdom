import { documentOrigin } from '../loader.ts'
import type { Realm } from '../realm.ts'
import type { FetchRequest } from '../redirects.ts'
import { ownerDocumentOf, wrap } from '../wrap.ts'
import { decodeDataUrl } from './fetch.ts'
import { resolveObjectURL } from './file.ts'

export interface Subresource {
  body: Uint8Array
  clean: boolean
}

async function load(
  R: Realm,
  url: string,
  element: number,
  request: FetchRequest | undefined,
  text: boolean,
): Promise<Subresource | null> {
  if (url.startsWith('data:')) {
    const decoded = decodeDataUrl(url)
    return decoded === null ? null : { body: decoded.bytes, clean: true }
  }
  if (url.startsWith('blob:')) {
    const blob = resolveObjectURL(url)
    return blob === undefined ? null : { body: new Uint8Array(await blob.arrayBuffer()), clean: true }
  }
  if (!R.loadSubresources) {
    return null
  }
  if (R.fetchResource !== undefined) {
    const result = await R.fetchResource(url, element === 0 ? null : wrap(element), R.requests.signal, request)
    if (result === null || result instanceof Uint8Array) {
      return result === null ? null : { body: result, clean: true }
    }
    return { body: result.body, clean: result.tainting !== 'opaque' }
  }
  const local = text ? R.loadResource?.(url) : R.loadBinary?.(url)
  if (local === undefined || local === null) {
    return null
  }
  const origin = documentOrigin(element === 0 ? R.document : ownerDocumentOf(element))
  return {
    body: typeof local === 'string' ? new TextEncoder().encode(local) : local,
    clean: request?.mode === 'cors' || URL.parse(url)?.origin === origin,
  }
}

export const loadSubresource = (
  R: Realm,
  url: string,
  element: number,
  request?: FetchRequest,
  text = false,
): Promise<Subresource | null> => load(R, url, element, request, text).catch(() => null)
