import { Buffer, Blob as HostBlob } from 'node:buffer'
import { readFile, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { MessageChannel, Worker, receiveMessageOnPort } from 'node:worker_threads'

import { domException } from '../errors.ts'
import { IFACE } from '../generated/ids.ts'
import { DOCUMENT_NODE, KIND, binding, isXMLDocument, read } from '../native.ts'
import { EventTargetImpl, EventTargetStateImpl, NodeImpl } from '../objects.ts'
import { Platform, create } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { decode } from '../encoding.ts'
import { nodeId } from '../wrap.ts'
import { baseURL, documentState } from './document.ts'
import { contentTypeOf, decodeDataUrl, httpCookies } from './fetch.ts'
import { createBlob, hostBlobOf, resolveObjectURL } from './file.ts'
import { fire, objectOf } from './events.ts'
import { formDataEntries } from './submission.ts'
import { queueTask } from './window.ts'
import { MAX_REDIRECTS, fetchFollowingRedirects, type NetworkFetcher } from '../redirects.ts'

const UNSENT = 0
const OPENED = 1
const HEADERS_RECEIVED = 2
const LOADING = 3
const DONE = 4

interface RawResponse {
  status: number
  statusText: string
  url: string
  headers: [string, string][]
  body: Uint8Array
  stream?: ReadableStream<Uint8Array> | null
}

interface Request {
  method: string
  url: URL
  blob: HostBlob | undefined
  headers: [string, string][]
  body: Uint8Array | null
  timeout: number
  credentials: boolean
}

interface XHRState {
  realm: Realm
  readyState: number
  method: string
  url: URL | null
  blob: HostBlob | undefined
  async: boolean
  headers: [string, string][]
  timeout: number
  withCredentials: boolean
  upload: object | undefined
  send: boolean
  uploadComplete: boolean
  uploadListener: boolean
  responseType: string
  overrideMime: string | null
  response: RawResponse | null
  cached: { value: unknown } | undefined
  generation: number
  timer: ReturnType<typeof setTimeout> | undefined
  controller?: AbortController
}

class XHRImpl extends EventTargetStateImpl<XHRState> {}
class XHRUploadImpl extends EventTargetStateImpl<object> {}

const stateOf = (self: Platform): XHRState => EventTargetStateImpl.state(self as XHRImpl)

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const FORBIDDEN_METHODS = new Set(['CONNECT', 'TRACE', 'TRACK'])
const NORMALIZED_METHODS = new Set(['DELETE', 'GET', 'HEAD', 'OPTIONS', 'POST', 'PUT'])
const FORBIDDEN_HEADERS = new Set([
  'accept-charset',
  'accept-encoding',
  'access-control-request-headers',
  'access-control-request-method',
  'connection',
  'content-length',
  'cookie',
  'cookie2',
  'date',
  'dnt',
  'expect',
  'host',
  'keep-alive',
  'origin',
  'referer',
  'set-cookie',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'via',
])

const isForbiddenHeader = (name: string): boolean => {
  const lower = name.toLowerCase()
  return FORBIDDEN_HEADERS.has(lower) || lower.startsWith('proxy-') || lower.startsWith('sec-')
}

const exposedHeaders = (headers: [string, string][]): [string, string][] =>
  headers.filter(([name]) => !/^set-cookie2?$/i.test(name))

function notFound(url: string): RawResponse {
  return { status: 404, statusText: 'Not Found', url, headers: [], body: new Uint8Array() }
}

function localResponse(R: Realm, url: URL, read: (path: string) => Uint8Array | null): RawResponse | null {
  if (url.protocol === 'data:') {
    const decoded = decodeDataUrl(url.href)
    return decoded === null
      ? null
      : { status: 200, statusText: 'OK', url: url.href, headers: [['content-type', decoded.type]], body: decoded.bytes }
  }
  const type = url.protocol === 'file:' ? undefined : contentTypeOf(url)
  const headers: [string, string][] = type === undefined ? [] : [['content-type', type]]
  if (R.loadBinary !== undefined) {
    const bytes = R.loadBinary(url.href)
    return bytes === null ? notFound(url.href) : { status: 200, statusText: 'OK', url: url.href, headers, body: bytes }
  }
  if (url.protocol === 'file:') {
    const bytes = read(fileURLToPath(url))
    return bytes === null ? null : { status: 200, statusText: 'OK', url: url.href, headers, body: bytes }
  }
  return null
}

const isNetwork = (R: Realm, url: URL): boolean =>
  R.loadBinary === undefined && (url.protocol === 'http:' || url.protocol === 'https:')

function withCookies(R: Realm, request: Request): [string, string][] {
  const cookie = request.credentials ? R.cookies?.get(request.url.href, true) : undefined
  return cookie === undefined || cookie === '' ? request.headers : [...request.headers, ['cookie', cookie]]
}

async function load(R: Realm, request: Request, signal: AbortSignal): Promise<RawResponse | null> {
  const { url } = request
  if (url.protocol === 'blob:') {
    const blob = request.blob
    if (blob === undefined || request.method !== 'GET') {
      return null
    }
    const body = new Uint8Array(await blob.arrayBuffer())
    return { status: 200, statusText: 'OK', url: url.href, headers: [['content-type', blob.type]], body }
  }
  if (!isNetwork(R, url)) {
    return new Promise((resolve) => {
      if (url.protocol === 'file:' && R.loadBinary === undefined) {
        readFile(fileURLToPath(url), (error, bytes) => {
          resolve(error === null ? localResponse(R, url, () => bytes) : null)
        })
      } else {
        resolve(localResponse(R, url, () => null))
      }
    })
  }
  const fetchNetwork: NetworkFetcher = R.fetchNetwork ?? fetchFollowingRedirects
  const response = await fetchNetwork(
    url.href,
    {
      method: request.method,
      headers: request.headers,
      body: request.body === null ? undefined : Buffer.from(request.body),
      signal,
    },
    request.credentials ? httpCookies(R) : undefined,
  )
  return {
    status: response.status,
    statusText: response.statusText,
    url: response.url,
    headers: [...response.headers],
    body: new Uint8Array(),
    stream: response.body as ReadableStream<Uint8Array> | null,
  }
}

const SYNC_FETCH = `
const { workerData } = require('node:worker_threads')
const { resolve } = require('node:path')
const { pathToFileURL } = require('node:url')
const { request, port, flag } = workerData
const split = (text) => {
  const tokens = []
  let token = ''
  let started = false
  let quoted = false
  for (let index = 0; index < text.length; index++) {
    const character = text[index]
    if (quoted && character === '\\\\' && index + 1 < text.length) {
      token += text[++index]
    } else if (character === '"') {
      quoted = !quoted
      started = true
    } else if (!quoted && /\\s/.test(character)) {
      if (started) {
        tokens.push(token)
      }
      token = ''
      started = false
    } else {
      token += character
      started = true
    }
  }
  if (started) {
    tokens.push(token)
  }
  return tokens
}
const preload = async () => {
  const args = [...split(process.env.NODE_OPTIONS ?? ''), ...process.execArgv]
  for (let index = 0; index < args.length; index++) {
    const [flag, inline] = args[index].split(/=(.*)/s)
    if (flag !== '--import' && flag !== '--require' && flag !== '-r') {
      continue
    }
    const specifier = inline ?? args[++index]
    const local = /^(\\.{1,2}[\\\\/]|[\\\\/]|[a-zA-Z]:)/.test(specifier ?? '')
    try {
      if (flag === '--import') {
        await import(local ? pathToFileURL(resolve(specifier)).href : specifier)
      } else {
        require(local ? resolve(specifier) : specifier)
      }
    } catch {}
  }
}
const run = async () => {
  await preload()
  const cookies = []
  let current = request.url
  let method = request.method
  let body = request.body ?? undefined
  const signal = request.timeout > 0 ? AbortSignal.timeout(request.timeout) : undefined
  for (let hop = 0; hop <= ${MAX_REDIRECTS}; hop++) {
    const response = await fetch(current, { method, headers: request.headers, body, signal, redirect: 'manual' })
    for (const value of response.headers.getSetCookie()) {
      cookies.push([current, value])
    }
    const location = response.headers.get('location')
    if (response.status < 300 || response.status >= 400 || location === null) {
      const data = new Uint8Array(await response.arrayBuffer())
      const headers = [...response.headers]
      return { status: response.status, statusText: response.statusText, url: response.url || current, headers, cookies, body: data }
    }
    await response.body?.cancel()
    current = new URL(location, current).href
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
      method = 'GET'
      body = undefined
    }
  }
  throw new TypeError('Too many redirects')
}
run()
  .then(
    (result) => port.postMessage(result, [result.body.buffer]),
    (error) => port.postMessage({ error: error?.name === 'TimeoutError' ? 'timeout' : 'network' }),
  )
  .finally(() => {
    Atomics.store(flag, 0, 1)
    Atomics.notify(flag, 0)
  })
`

function loadSync(R: Realm, request: Request): RawResponse | 'timeout' | null {
  const { url } = request
  if (!isNetwork(R, url)) {
    return localResponse(R, url, (path) => {
      try {
        return readFileSync(path)
      } catch {
        return null
      }
    })
  }
  const flag = new Int32Array(new SharedArrayBuffer(4))
  const { port1, port2 } = new MessageChannel()
  const worker = new Worker(SYNC_FETCH, {
    eval: true,
    workerData: {
      request: {
        url: url.href,
        method: request.method,
        headers: withCookies(R, request),
        body: request.body,
        timeout: request.timeout,
      },
      port: port2,
      flag,
    },
    transferList: [port2],
  })
  const waited = Atomics.wait(flag, 0, 0, request.timeout > 0 ? request.timeout + 1000 : undefined)
  const parsed = receiveMessageOnPort(port1)?.message as
    | (RawResponse & { cookies: [string, string][] })
    | { error: string }
    | undefined
  port1.close()
  void worker.terminate()
  if (parsed === undefined) {
    return waited === 'timed-out' ? 'timeout' : null
  }
  if ('error' in parsed) {
    return parsed.error === 'timeout' ? 'timeout' : null
  }
  if (request.credentials && R.cookies !== undefined) {
    for (const [url, cookie] of parsed.cookies) {
      R.cookies.set(url, cookie, true)
    }
  }
  return {
    status: parsed.status,
    statusText: parsed.statusText,
    url: parsed.url,
    headers: parsed.headers,
    body: parsed.body,
  }
}

function progress(R: Realm, target: object, type: string, loaded: number, total: number): void {
  fire(R, target, type, { lengthComputable: total !== 0, loaded, total }, IFACE.ProgressEvent)
}

const target = (self: Platform): object => objectOf(self as XHRImpl)
const uploadTarget = (state: XHRState): object => state.upload!

function requestError(R: Realm, self: Platform, event: 'error' | 'abort' | 'timeout'): void {
  const state = stateOf(self)
  state.readyState = DONE
  state.send = false
  state.response = null
  state.cached = undefined
  clearTimeout(state.timer)
  if (!state.async) {
    throw domException(
      R,
      event === 'timeout' ? 'TimeoutError' : event === 'abort' ? 'AbortError' : 'NetworkError',
      `XMLHttpRequest ${event}`,
    )
  }
  fire(R, target(self), 'readystatechange')
  if (!state.uploadComplete) {
    state.uploadComplete = true
    if (state.uploadListener) {
      progress(R, uploadTarget(state), event, 0, 0)
      progress(R, uploadTarget(state), 'loadend', 0, 0)
    }
  }
  progress(R, target(self), event, 0, 0)
  progress(R, target(self), 'loadend', 0, 0)
}

function contentLength(response: RawResponse): number {
  const value = header(response.headers, 'content-length')
  const length = value === null ? Number.NaN : Number(value)
  return Number.isFinite(length) ? length : response.body.length
}

const stale = (self: Platform, generation: number): boolean => stateOf(self).generation !== generation

function receiveHeaders(R: Realm, self: Platform, response: RawResponse): void {
  const state = stateOf(self)
  if (state.async && !state.uploadComplete) {
    state.uploadComplete = true
    if (state.uploadListener) {
      for (const type of ['progress', 'load', 'loadend']) {
        progress(R, uploadTarget(state), type, 0, 0)
      }
    }
  }
  state.response = response
  state.cached = undefined
  if (state.async) {
    state.readyState = HEADERS_RECEIVED
    fire(R, target(self), 'readystatechange')
  }
}

function receiveBody(R: Realm, self: Platform, chunk: Uint8Array): void {
  const state = stateOf(self)
  const response = state.response!
  const body = new Uint8Array(response.body.length + chunk.length)
  body.set(response.body)
  body.set(chunk, response.body.length)
  response.body = body
  state.cached = undefined
  if (!state.async) {
    return
  }
  if (state.readyState === HEADERS_RECEIVED) {
    state.readyState = LOADING
    fire(R, target(self), 'readystatechange')
    if (state.readyState !== LOADING) {
      return
    }
  }
  progress(R, target(self), 'progress', body.length, contentLength(response))
}

function finishResponse(R: Realm, self: Platform): void {
  const state = stateOf(self)
  clearTimeout(state.timer)
  const response = state.response!
  const length = response.body.length
  const total = contentLength(response)
  state.readyState = DONE
  state.send = false
  fire(R, target(self), 'readystatechange')
  progress(R, target(self), 'load', length, total)
  progress(R, target(self), 'loadend', length, total)
}

function receive(R: Realm, self: Platform, response: RawResponse): void {
  const generation = stateOf(self).generation
  const body = response.body
  receiveHeaders(R, self, { ...response, body: new Uint8Array() })
  if (stale(self, generation) || stateOf(self).readyState === UNSENT) {
    return
  }
  if (body.length > 0) {
    receiveBody(R, self, body)
    if (stale(self, generation)) {
      return
    }
  }
  finishResponse(R, self)
}

async function pump(R: Realm, self: Platform, generation: number, stream: ReadableStream<Uint8Array>): Promise<void> {
  const reader = stream.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (stale(self, generation)) {
        await reader.cancel().catch(() => {})
        return
      }
      if (done) {
        break
      }
      queueTask(R, () => stale(self, generation) || receiveBody(R, self, value), 0)
    }
    queueTask(R, () => stale(self, generation) || finishResponse(R, self), 0)
  } catch {
    queueTask(R, () => stale(self, generation) || requestError(R, self, 'error'), 0)
  }
}

function header(headers: [string, string][], name: string): string | null {
  const lower = name.toLowerCase()
  const values = headers.filter(([key]) => key.toLowerCase() === lower).map(([, value]) => value)
  return values.length === 0 ? null : values.join(', ')
}

function mimeOf(state: XHRState): { essence: string; charset: string | undefined } {
  const type = state.overrideMime ?? (state.response === null ? null : header(state.response.headers, 'content-type'))
  const value = type ?? 'text/xml'
  return {
    essence: value.split(';')[0].trim().toLowerCase(),
    charset: /;\s*charset\s*=\s*"?([^";]+)"?/i.exec(value)?.[1],
  }
}

function textOf(state: XHRState): string {
  const body = state.response?.body ?? new Uint8Array()
  let label = mimeOf(state).charset ?? 'utf-8'
  try {
    return new TextDecoder(label).decode(body)
  } catch {
    label = 'utf-8'
    return new TextDecoder(label).decode(body)
  }
}

const isXMLType = (essence: string): boolean => /^(application|text)\/([a-z0-9.+-]*\+)?xml$/.test(essence)

function documentOf(R: Realm, state: XHRState): unknown {
  const { essence, charset } = mimeOf(state)
  const html = essence === 'text/html'
  if ((!html || state.responseType !== 'document') && !isXMLType(essence)) {
    return null
  }
  const parser = new (R.global.DOMParser as new () => DOMParser)()
  const decoded = html
    ? decode(
        state.response?.body ?? new Uint8Array(),
        charset === undefined ? '' : `;charset=${charset}`,
        false,
        'UTF-8',
      )
    : undefined
  const document = parser.parseFromString(decoded?.text ?? textOf(state), html ? 'text/html' : 'application/xml')
  if (
    !html &&
    document.getElementsByTagNameNS('http://www.mozilla.org/newlayout/xml/parsererror.xml', 'parsererror').length > 0
  ) {
    return null
  }
  if (decoded !== undefined) {
    documentState(nodeId(document)).encoding = decoded.encoding
  }
  return document
}

function encodeMultipart(R: Realm, entries: [string, string | object][]): { bytes: Uint8Array; type: string } {
  const boundary = `----chamdom${Math.random().toString(16).slice(2)}${Date.now().toString(16)}`
  const escape = (value: string): string => value.replace(/\n/g, '%0A').replace(/\r/g, '%0D').replace(/"/g, '%22')
  const parts: Buffer[] = []
  for (const [name, value] of entries) {
    let head = `--${boundary}\r\nContent-Disposition: form-data; name="${escape(name)}"`
    if (typeof value === 'string') {
      parts.push(Buffer.from(`${head}\r\n\r\n${value.replace(/\r?\n|\r/g, '\r\n')}\r\n`))
      continue
    }
    const blob = hostBlobOf(value) as HostBlob & { name?: string }
    const file = (value as { name?: unknown }).name
    head += `; filename="${escape(typeof file === 'string' ? file : 'blob')}"\r\nContent-Type: ${blob.type || 'application/octet-stream'}\r\n\r\n`
    parts.push(Buffer.from(head), blobBytes(R, value), Buffer.from('\r\n'))
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`))
  return { bytes: Buffer.concat(parts), type: `multipart/form-data; boundary=${boundary}` }
}

const blobBytes = (R: Realm, value: object): Buffer => {
  const bytes = blobCache.get(hostBlobOf(value))
  if (bytes === undefined) {
    throw domException(R, 'NotSupportedError', 'Blob bodies must be read before a synchronous send.')
  }
  return bytes
}

const blobCache = new WeakMap<HostBlob, Buffer>()

async function readBlobs(body: unknown): Promise<void> {
  const blobs: HostBlob[] = []
  const unwrapped = typeof body === 'object' && body !== null ? Platform.unwrap(body) : null
  const entries = unwrapped === null ? null : formDataEntries(unwrapped)
  if (entries !== null) {
    for (const [, value] of entries) {
      if (typeof value !== 'string') {
        blobs.push(hostBlobOf(value))
      }
    }
  } else if (unwrapped !== null && Platform.iface(unwrapped) >= IFACE.Blob && Platform.iface(unwrapped) <= IFACE.File) {
    blobs.push(hostBlobOf(body as object))
  }
  for (const blob of blobs) {
    blobCache.set(blob, Buffer.from(await blob.arrayBuffer()))
  }
}

function extractBody(R: Realm, body: unknown): { bytes: Uint8Array; type: string | null } | null {
  if (body === null || body === undefined) {
    return null
  }
  if (typeof body === 'string') {
    return { bytes: Buffer.from(body, 'utf8'), type: 'text/plain;charset=UTF-8' }
  }
  if (body instanceof ArrayBuffer || (typeof body === 'object' && 'byteLength' in body && ArrayBuffer.isView(body))) {
    const view = ArrayBuffer.isView(body) ? body : new Uint8Array(body as ArrayBuffer)
    return { bytes: new Uint8Array(view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength)), type: null }
  }
  if (body instanceof URLSearchParams) {
    return { bytes: Buffer.from(body.toString(), 'utf8'), type: 'application/x-www-form-urlencoded;charset=UTF-8' }
  }
  const unwrapped = typeof body === 'object' ? Platform.unwrap(body) : null
  if (unwrapped !== null) {
    const entries = formDataEntries(unwrapped)
    if (entries !== null) {
      return encodeMultipart(R, entries)
    }
    const iface = Platform.iface(unwrapped)
    if (iface >= IFACE.Blob && iface <= IFACE.File) {
      const type = hostBlobOf(body as object).type
      return { bytes: blobBytes(R, body as object), type: type === '' ? null : type }
    }
    if (NodeImpl.isNode(unwrapped) && (read(NodeImpl.id(unwrapped), KIND) & 0xf) === DOCUMENT_NODE) {
      const document = NodeImpl.id(unwrapped)
      if (isXMLDocument(document)) {
        const serializer = new (R.global.XMLSerializer as new () => XMLSerializer)()
        return { bytes: Buffer.from(serializer.serializeToString(body as Node)), type: 'application/xml;charset=UTF-8' }
      }
      return { bytes: Buffer.from(binding.innerHtml(document)), type: 'text/html;charset=UTF-8' }
    }
  }
  return { bytes: Buffer.from(String(body), 'utf8'), type: 'text/plain;charset=UTF-8' }
}

function addContentType(request: Request, extracted: { type: string | null } | null): void {
  if (extracted !== null && extracted.type !== null && header(request.headers, 'content-type') === null) {
    request.headers.push(['Content-Type', extracted.type])
  }
}

function terminate(state: XHRState): void {
  state.generation++
  clearTimeout(state.timer)
  state.controller?.abort()
  state.controller = undefined
}

function startTimer(R: Realm, self: Platform, controller: AbortController): void {
  const state = stateOf(self)
  if (state.timeout === 0) {
    return
  }
  const generation = state.generation
  state.timer = setTimeout(() => {
    if (state.generation === generation && state.send) {
      controller.abort()
      terminate(state)
      requestError(R, self, 'timeout')
    }
  }, state.timeout)
}

function sendAsync(R: Realm, self: Platform, request: Request, body: unknown): void {
  const state = stateOf(self)
  const generation = state.generation
  const controller = new AbortController()
  state.controller = controller
  const windowSignal = R.requests.signal
  const signal = AbortSignal.any([controller.signal, windowSignal])
  startTimer(R, self, controller)
  readBlobs(body)
    .then(() => {
      if (state.generation !== generation) {
        return null
      }
      const extracted = extractBody(R, body)
      addContentType(request, extracted)
      return load(R, { ...request, body: extracted?.bytes ?? null }, signal)
    })
    .then(
      (response) => {
        queueTask(
          R,
          () => {
            if (state.generation !== generation) {
              return
            }
            if (response === null) {
              requestError(R, self, 'error')
            } else if (response.stream !== undefined) {
              receiveHeaders(R, self, response)
              if (response.stream === null) {
                if (!stale(self, generation)) {
                  finishResponse(R, self)
                }
              } else if (stale(self, generation)) {
                void response.stream.cancel().catch(() => {})
              } else {
                void pump(R, self, generation, response.stream)
              }
            } else {
              receive(R, self, response)
            }
          },
          0,
        )
      },
      () => {
        if (windowSignal.aborted) {
          terminate(state)
          state.send = false
          return
        }
        queueTask(
          R,
          () => {
            if (state.generation === generation) {
              requestError(R, self, 'error')
            }
          },
          0,
        )
      },
    )
}

const XMLHttpRequest = {
  construct(R: Realm, newTarget: Function): object {
    const state: XHRState = {
      realm: R,
      readyState: UNSENT,
      method: 'GET',
      url: null,
      blob: undefined,
      async: true,
      headers: [],
      timeout: 0,
      withCredentials: false,
      upload: undefined,
      send: false,
      uploadComplete: false,
      uploadListener: false,
      responseType: '',
      overrideMime: null,
      response: null,
      cached: undefined,
      generation: 0,
      timer: undefined,
    }
    return create(R, IFACE.XMLHttpRequest, XHRImpl, [state], newTarget)
  },
  get_readyState: (_: Realm, self: Platform) => stateOf(self).readyState,
  get_upload(R: Realm, self: Platform): object {
    const state = stateOf(self)
    return (state.upload ??= create(R, IFACE.XMLHttpRequestUpload, XHRUploadImpl, [{}]))
  },
  open(
    R: Realm,
    self: Platform,
    method: string,
    url: string,
    async?: boolean,
    username?: string | null,
    password?: string | null,
  ): void {
    if (!TOKEN.test(method)) {
      throw domException(R, 'SyntaxError', `"${method}" is not a valid HTTP method.`)
    }
    const upper = method.toUpperCase()
    if (FORBIDDEN_METHODS.has(upper)) {
      throw domException(R, 'SecurityError', `"${method}" HTTP method is unsupported.`)
    }
    let parsed: URL
    try {
      parsed = new URL(url, R.document === 0 ? undefined : baseURL(R.document))
    } catch {
      throw domException(R, 'SyntaxError', `Invalid URL: ${url}`)
    }
    const isAsync = async ?? true
    if (username !== undefined && username !== null && parsed.host !== '') {
      parsed.username = username
    }
    if (password !== undefined && password !== null && parsed.host !== '') {
      parsed.password = password
    }
    const state = stateOf(self)
    if (!isAsync && (state.timeout !== 0 || state.responseType !== '')) {
      throw domException(
        R,
        'InvalidAccessError',
        'Synchronous requests cannot have a timeout or a response type in a window.',
      )
    }
    terminate(state)
    state.send = false
    state.uploadListener = false
    state.method = NORMALIZED_METHODS.has(upper) ? upper : method
    state.url = parsed
    state.blob = parsed.protocol === 'blob:' ? resolveObjectURL(parsed.href) : undefined
    state.async = isAsync
    state.headers = []
    state.response = null
    state.cached = undefined
    state.overrideMime = null
    if (state.readyState !== OPENED) {
      state.readyState = OPENED
      fire(R, target(self), 'readystatechange')
    }
  },
  setRequestHeader(R: Realm, self: Platform, name: string, value: string): void {
    const state = stateOf(self)
    if (state.readyState !== OPENED || state.send) {
      throw domException(R, 'InvalidStateError', 'The object state must be OPENED.')
    }
    const normalized = value.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, '')
    if (!TOKEN.test(name) || /[\0\r\n]/.test(normalized)) {
      throw domException(R, 'SyntaxError', `Invalid header ${name}.`)
    }
    if (isForbiddenHeader(name)) {
      return
    }
    const existing = state.headers.find(([key]) => key.toLowerCase() === name.toLowerCase())
    if (existing === undefined) {
      state.headers.push([name, normalized])
    } else {
      existing[1] = `${existing[1]}, ${normalized}`
    }
  },
  get_timeout: (_: Realm, self: Platform) => stateOf(self).timeout,
  set_timeout(R: Realm, self: Platform, value: number): void {
    const state = stateOf(self)
    if (!state.async && state.readyState !== UNSENT) {
      throw domException(R, 'InvalidAccessError', 'Synchronous requests cannot have a timeout.')
    }
    state.timeout = value
  },
  get_withCredentials: (_: Realm, self: Platform) => stateOf(self).withCredentials,
  set_withCredentials(R: Realm, self: Platform, value: boolean): void {
    const state = stateOf(self)
    if ((state.readyState !== UNSENT && state.readyState !== OPENED) || state.send) {
      throw domException(R, 'InvalidStateError', 'withCredentials can only be set before send().')
    }
    state.withCredentials = value
  },
  send(R: Realm, self: Platform, body?: unknown): void {
    const state = stateOf(self)
    if (state.readyState !== OPENED || state.send) {
      throw domException(R, 'InvalidStateError', 'The object state must be OPENED.')
    }
    const payload = state.method === 'GET' || state.method === 'HEAD' ? null : (body ?? null)
    const url = state.url!
    const sameOrigin = R.document === 0 || new URL(baseURL(R.document)).origin === url.origin
    const request: Request = {
      method: state.method,
      url,
      blob: state.blob,
      headers: [...state.headers],
      body: null,
      timeout: state.timeout,
      credentials: state.withCredentials || sameOrigin,
    }
    state.uploadComplete = payload === null
    state.send = true
    state.response = null
    state.cached = undefined
    const upload = state.upload === undefined ? undefined : Platform.unwrap(state.upload)
    state.uploadListener =
      upload !== null &&
      upload !== undefined &&
      (EventTargetImpl.peekListeners(upload as EventTargetImpl)?.size ?? 0) > 0
    if (state.async) {
      progress(R, target(self), 'loadstart', 0, 0)
      if (!state.uploadComplete && state.uploadListener) {
        progress(R, uploadTarget(state), 'loadstart', 0, 0)
      }
      if (state.readyState !== OPENED || !state.send) {
        return
      }
      sendAsync(R, self, request, payload)
      return
    }
    const extracted = extractBody(R, payload)
    addContentType(request, extracted)
    const response = loadSync(R, { ...request, body: extracted?.bytes ?? null })
    if (response === null || response === 'timeout') {
      requestError(R, self, response === null ? 'error' : 'timeout')
      return
    }
    receive(R, self, response)
  },
  abort(R: Realm, self: Platform): void {
    const state = stateOf(self)
    terminate(state)
    if (
      (state.readyState === OPENED && state.send) ||
      state.readyState === HEADERS_RECEIVED ||
      state.readyState === LOADING
    ) {
      const async = state.async
      state.async = true
      requestError(R, self, 'abort')
      state.async = async
    }
    if (state.readyState === DONE) {
      state.readyState = UNSENT
      state.response = null
      state.cached = undefined
    }
  },
  get_responseURL: (_: Realm, self: Platform) => {
    const url = stateOf(self).response?.url ?? ''
    return url.replace(/#.*$/, '')
  },
  get_status: (_: Realm, self: Platform) => stateOf(self).response?.status ?? 0,
  get_statusText: (_: Realm, self: Platform) => stateOf(self).response?.statusText ?? '',
  getResponseHeader(_: Realm, self: Platform, name: string): string | null {
    const response = stateOf(self).response
    return response === null ? null : header(exposedHeaders(response.headers), name)
  },
  getAllResponseHeaders(_: Realm, self: Platform): string {
    const response = stateOf(self).response
    if (response === null) {
      return ''
    }
    const names = [...new Set(exposedHeaders(response.headers).map(([name]) => name.toLowerCase()))].sort()
    return names.map((name) => `${name}: ${header(response.headers, name)}\r\n`).join('')
  },
  overrideMimeType(R: Realm, self: Platform, mime: string): void {
    const state = stateOf(self)
    if (state.readyState === LOADING || state.readyState === DONE) {
      throw domException(R, 'InvalidStateError', 'The response is already loading.')
    }
    state.overrideMime = /^[^/\s;]+\/[^/\s;]+/.test(mime.trim()) ? mime.trim() : 'application/octet-stream'
  },
  get_responseType: (_: Realm, self: Platform) => stateOf(self).responseType,
  set_responseType(R: Realm, self: Platform, value: string): void {
    const state = stateOf(self)
    if (state.readyState === LOADING || state.readyState === DONE) {
      throw domException(R, 'InvalidStateError', 'The response is already loading.')
    }
    if (!state.async && state.readyState === OPENED) {
      throw domException(R, 'InvalidAccessError', 'Synchronous requests cannot have a response type.')
    }
    state.responseType = value
  },
  get_response(R: Realm, self: Platform): unknown {
    const state = stateOf(self)
    if (state.responseType === '' || state.responseType === 'text') {
      return state.readyState === LOADING || state.readyState === DONE ? textOf(state) : ''
    }
    if (state.readyState !== DONE || state.response === null) {
      return null
    }
    if (state.cached !== undefined) {
      return state.cached.value
    }
    const body = state.response.body
    let value: unknown = null
    switch (state.responseType) {
      case 'arraybuffer': {
        const bytes = new (R.evaluate('Uint8Array') as Uint8ArrayConstructor)(body.length)
        bytes.set(body)
        value = bytes.buffer
        break
      }
      case 'blob':
        value = createBlob(R, new HostBlob([Buffer.from(body)], { type: mimeOf(state).essence }))
        break
      case 'document':
        value = documentOf(R, state)
        break
      case 'json':
        try {
          value = (R.evaluate('JSON') as JSON).parse(new TextDecoder().decode(body))
        } catch {
          value = null
        }
        break
    }
    state.cached = { value }
    return value
  },
  get_responseText(R: Realm, self: Platform): string {
    const state = stateOf(self)
    if (state.responseType !== '' && state.responseType !== 'text') {
      throw domException(R, 'InvalidStateError', 'responseText is only available for text responses.')
    }
    return state.readyState === LOADING || state.readyState === DONE ? textOf(state) : ''
  },
  get_responseXML(R: Realm, self: Platform): unknown {
    const state = stateOf(self)
    if (state.responseType !== '' && state.responseType !== 'document') {
      throw domException(R, 'InvalidStateError', 'responseXML is only available for document responses.')
    }
    if (state.readyState !== DONE || state.response === null) {
      return null
    }
    state.cached ??= { value: documentOf(R, state) }
    return state.cached.value
  },
}

export const xhrImplementations = { XMLHttpRequestEventTarget: {}, XMLHttpRequestUpload: {}, XMLHttpRequest }
