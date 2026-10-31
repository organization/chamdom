import vm from 'node:vm'

import { domException } from './errors.ts'
import { type DocumentState, baseURL, bodyOf, documentState, originOf, parseURL } from './impl/document.ts'
import { cePop, cePush, inheritParsedRegistry, throwsOnDynamicMarkupInsertion } from './impl/custom-elements.ts'
import { noteMarkup } from './impl/dialog.ts'
import { getAttributeValue } from './impl/element.ts'
import { eraseEventListeners, fire, reportException, withIncumbent } from './impl/events.ts'
import { hooks } from './impl/hooks.ts'
import { mutations } from './impl/mutations.ts'
import { asciiLowercase } from './impl/node.ts'
import { processMutationLog } from './impl/observers.ts'
import { decodeDataUrl } from './impl/fetch.ts'
import { selectedContentConnected } from './impl/forms.ts'
import { imageInserted } from './impl/image.ts'
import { mediaConnected } from './impl/embedded.ts'
import {
  type ModuleScript,
  fetchExternalModule,
  fetchInlineModule,
  fetchModulePreload,
  modulesSupported,
  parseImportMap,
  registerImportMap,
  runModuleScript,
  scriptOptions,
} from './modules.ts'
import { firstChildOf, following, isShadowRootId, kindOf, nextSiblingOf, rootOf } from './impl/tree.ts'
import { loadImports, styleBlockFailed, styleSheetText, updateStyleBlock, whenImportsLoaded } from './impl/style.ts'
import {
  CDATA_SECTION_NODE,
  CONNECTED,
  ELEMENT_NODE,
  KIND,
  NS_HTML,
  NS_SVG,
  SCRIPT_STARTED,
  binding,
  elementLocalName,
  isXMLDocument,
  namespaceOf,
  read,
  resourceCount,
  TEXT_NODE,
  TYPE_MASK,
  write,
} from './native.ts'
import type { EventTargetImpl } from './objects.ts'
import { Platform } from './platform.ts'
import type { Realm } from './realm.ts'
import type { SanitizerConfig } from './impl/sanitizer.ts'
import { type FetchedResource, resourceBody } from './redirects.ts'
import { documentRealms, ownerDocumentOf, peekWrapper, wrap } from './wrap.ts'

export type ResourceLoader = (url: string) => string | null
export type ResourceFetcher = (
  url: string,
  element: object | null,
  signal: AbortSignal,
) => Promise<Uint8Array | FetchedResource | null>

export const CANCELED = Symbol('canceled')

type Fetched = string | null | typeof CANCELED

function fetchText(R: Realm, job: { url: string }, element: number): Promise<Fetched> {
  const signal = R.requests.signal
  return R.fetchResource!(job.url, wrap(element), signal).then(
    (result) => {
      const bytes = resourceBody(result)
      if (signal.aborted || bytes === null) {
        return signal.aborted ? CANCELED : null
      }
      job.url = (result as FetchedResource).urls?.at(-1) ?? job.url
      return new TextDecoder().decode(bytes)
    },
    () => (signal.aborted ? CANCELED : null),
  )
}

export function delayLoad(document: number): () => void {
  const state = documentState(document)
  state.loadDelay++
  let released = false
  return () => {
    if (released) {
      return
    }
    released = true
    state.loadDelay--
    if (state.loadDelay === 0 && state.loadReady !== undefined) {
      const ready = state.loadReady
      state.loadReady = undefined
      ready()
    }
  }
}

export function whenLoaded(document: number, callback: () => void): void {
  const state = documentState(document)
  if (state.loadDelay === 0) {
    callback()
  } else {
    state.loadReady = callback
  }
}

type ScriptResult = Fetched | ModuleScript

interface PreparedScript {
  element: object
  document: number
  url: string
  code: ScriptResult | undefined
  module?: Promise<ScriptResult>
  line?: number
  release?: () => void
}

const prepared = new Map<number, PreparedScript>()
const blockingSheets = new Map<number, (() => void)[]>()
const loadingSheets = new Map<number, Set<number>>()
const sheetWaiters = new Map<number, (() => void)[]>()

const renderBlocking = new Map<number, Set<number>>()
const implicitlyBlocking = new Set<number>()
const expectLinks = new Map<number, Set<number>>()

const allowsRenderBlocking = (document: number): boolean =>
  !isXMLDocument(document) && bodyOf(document) === 0 && documentState(document).readyState === 'loading'

const blocksRender = (id: number): boolean =>
  asciiLowercase(getAttributeValue(id, 'blocking') ?? '')
    .split(/[\t\n\f\r ]+/)
    .includes('render')

function blockRendering(document: number, id: number): void {
  if (allowsRenderBlocking(document)) {
    const set = renderBlocking.get(document) ?? new Set<number>()
    set.add(id)
    renderBlocking.set(document, set)
  }
}

function unblockRendering(document: number, id: number): void {
  implicitlyBlocking.delete(id)
  const set = renderBlocking.get(document)
  if (set?.delete(id) && set.size === 0) {
    renderBlocking.delete(document)
  }
}

function expectedElementParsed(document: number, fragment: string): boolean {
  if (binding.elementById(document, fragment) !== 0) {
    return true
  }
  for (let node = following(document, document); node !== 0; node = following(node, document)) {
    if (
      kindOf(node) === ELEMENT_NODE &&
      elementLocalName(node) === 'a' &&
      getAttributeValue(node, 'name') === fragment
    ) {
      return true
    }
  }
  return false
}

const mediaMatches = (document: number, id: number): boolean => {
  const media = getAttributeValue(id, 'media')
  return media === null || binding.matchMedia(document, media)
}

function expectedFragment(document: number, link: number): string | null {
  const href = getAttributeValue(link, 'href')
  const target = href === null ? null : parseURL(document, href)
  return target !== null &&
    target.hash.length > 1 &&
    target.href.split('#')[0] === documentState(document).url.split('#')[0]
    ? decodeURIComponent(target.hash.slice(1))
    : null
}

function expectLink(document: number, link: number): void {
  if (blocksRender(link) && mediaMatches(document, link) && expectedFragment(document, link) !== null) {
    const links = expectLinks.get(document) ?? new Set<number>()
    links.add(link)
    expectLinks.set(document, links)
    blockRendering(document, link)
  }
}

function collectExpectLinks(document: number): void {
  for (let node = following(document, document); node !== 0; node = following(node, document)) {
    if (
      kindOf(node) === ELEMENT_NODE &&
      namespaceOf(node) === NS_HTML &&
      elementLocalName(node) === 'link' &&
      asciiLowercase(getAttributeValue(node, 'rel') ?? '')
        .split(/[\t\n\f\r ]+/)
        .includes('expect')
    ) {
      expectLink(document, node)
    }
  }
}

function checkExpectLinks(document: number): void {
  for (const link of expectLinks.get(document) ?? []) {
    const fragment = expectedFragment(document, link)
    if (
      (read(link, KIND) & CONNECTED) === 0 ||
      !blocksRender(link) ||
      !mediaMatches(document, link) ||
      fragment === null ||
      expectedElementParsed(document, fragment)
    ) {
      expectLinks.get(document)!.delete(link)
      unblockRendering(document, link)
    }
  }
}

hooks.renderBlocked = (document) => {
  checkExpectLinks(document)
  for (const id of renderBlocking.get(document) ?? []) {
    if (
      (read(id, KIND) & CONNECTED) === 0 ||
      ownerDocumentOf(id) !== document ||
      (!implicitlyBlocking.has(id) && !blocksRender(id))
    ) {
      unblockRendering(document, id)
    }
  }
  return renderBlocking.has(document) || allowsRenderBlocking(document)
}

function afterBlockingSheets(document: number, callback: () => void): boolean {
  if ((loadingSheets.get(document)?.size ?? 0) === 0) {
    return false
  }
  const waiters = sheetWaiters.get(document) ?? []
  waiters.push(callback)
  sheetWaiters.set(document, waiters)
  return true
}

function sheetSettled(document: number, link: number): void {
  const loading = loadingSheets.get(document)
  if (loading === undefined || !loading.delete(link) || loading.size > 0) {
    return
  }
  loadingSheets.delete(document)
  const waiters = sheetWaiters.get(document) ?? []
  sheetWaiters.delete(document)
  waiters.forEach((callback) => callback())
}
const linkURLs = new Map<number, string>()
const dirtyLinks = new Set<number>()
const enabledLinks = new Set<number>()

export function linkDisabledRemoved(id: number): void {
  enabledLinks.add(id)
}

function responseOriginClean(document: number, id: number, result: Uint8Array | FetchedResource | null): boolean {
  if (result === null || result instanceof Uint8Array) {
    return true
  }
  const origin = new URL(originOf(document)).origin
  if (getAttributeValue(id, 'crossorigin') !== null) {
    const allowed = [...(result.headers ?? [])].find(([name]) => name.toLowerCase() === 'access-control-allow-origin')
    return allowed !== undefined && (allowed[1] === '*' || allowed[1] === origin)
  }
  return (result.urls ?? []).every((url) => url.startsWith('data:') || new URL(url).origin === origin)
}
const requestedLinks = new Map<number, string>()
const preloadedLinks = new Map<number, string>()
const inOrderScripts = new Map<number, number[]>()
const asyncCleared = new Set<number>()

export const JAVASCRIPT_TYPES = new Set([
  'application/ecmascript',
  'application/javascript',
  'application/x-ecmascript',
  'application/x-javascript',
  'text/ecmascript',
  'text/javascript',
  'text/javascript1.0',
  'text/javascript1.1',
  'text/javascript1.2',
  'text/javascript1.3',
  'text/javascript1.4',
  'text/javascript1.5',
  'text/jscript',
  'text/livescript',
  'text/x-ecmascript',
  'text/x-javascript',
])

interface ParserSession {
  nesting: number
  pending: number
  deferred: number[]
  async: number[]
  scriptCreated: boolean
  fetching: boolean
  writes: string
  steps: number[] | undefined
}

const sessions = new WeakMap<DocumentState, ParserSession>()

const stripWhitespace = (value: string): string => value.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '')

const XLINK = 'http://www.w3.org/1999/xlink'

const isScript = (id: number): boolean =>
  (namespaceOf(id) === NS_HTML || namespaceOf(id) === NS_SVG) && elementLocalName(id) === 'script'

const scriptSource = (id: number): string | null =>
  namespaceOf(id) === NS_SVG
    ? (getAttributeValue(id, 'href') ?? binding.getAttributeNs(id, XLINK, 'href'))
    : getAttributeValue(id, 'src')

function scriptType(id: number): 'classic' | 'module' | 'importmap' | null {
  const type = getAttributeValue(id, 'type')
  const language = getAttributeValue(id, 'language')
  if (type === '' || (type === null && (language === null || language === ''))) {
    return 'classic'
  }
  if (JAVASCRIPT_TYPES.has(asciiLowercase(type === null ? `text/${language}` : stripWhitespace(type)))) {
    return 'classic'
  }
  const block = asciiLowercase(type ?? '')
  return modulesSupported && namespaceOf(id) === NS_HTML && (block === 'module' || block === 'importmap') ? block : null
}

function runsForWindowLoad(id: number): boolean {
  const event = getAttributeValue(id, 'event')
  const target = getAttributeValue(id, 'for')
  if (event === null || target === null) {
    return true
  }
  return (
    asciiLowercase(stripWhitespace(target)) === 'window' &&
    /^onload(?:\(\))?$/.test(asciiLowercase(stripWhitespace(event)))
  )
}

function childText(id: number): string {
  let text = ''
  for (let child = firstChildOf(id); child !== 0; child = nextSiblingOf(child)) {
    const kind = kindOf(child)
    if (kind === TEXT_NODE || kind === CDATA_SECTION_NODE) {
      text += binding.data(child)
    }
  }
  return text
}

export function runScript(R: Realm, code: string, filename: string, lineOffset = 0, base?: string): unknown {
  if (R.context === undefined) {
    throw new Error('chamdom: scripts run only in isolated windows')
  }
  try {
    return withIncumbent(R, () =>
      vm.runInContext(code, R.context!, { filename, lineOffset, ...scriptOptions(R, base) }),
    )
  } catch (error) {
    reportException(R, error)
    return undefined
  }
}

let executing = 0

function evaluate(
  R: Realm,
  document: number,
  script: number,
  code: string | ModuleScript,
  filename: string,
  lineOffset: number,
  session: ParserSession | undefined,
  external: boolean,
): void {
  if (session !== undefined) {
    const blocking = blockingSheets.get(document)
    blockingSheets.delete(document)
    blocking?.forEach((finish) => finish())
  }
  const state = documentState(document)
  const previous = state.currentScript
  const module = typeof code !== 'string'
  state.currentScript = module || isShadowRootId(rootOf(script)) ? 0 : script
  const ignoreWrites = external || module
  if (ignoreWrites) {
    state.ignoreDestructiveWrites++
  }
  executing++
  try {
    if (module) {
      runModuleScript(code)
    } else {
      runScript(R, code, filename, lineOffset, external ? filename : baseURL(document))
    }
  } finally {
    executing--
  }
  if (ignoreWrites) {
    state.ignoreDestructiveWrites--
  }
  state.currentScript = previous
  if (external) {
    fire(R, wrap(script)!, 'load')
  }
}

function executeScript(R: Realm, script: number, session?: ParserSession): void {
  const job = prepared.get(script)!
  prepared.delete(script)
  try {
    if (job.code === CANCELED || job.code === undefined || ownerDocumentOf(script) !== job.document) {
      return
    }
    if (job.code === null) {
      fire(R, wrap(script)!, 'error')
      return
    }
    evaluate(R, job.document, script, job.code, job.url, job.line ?? 0, session, job.line === undefined)
  } finally {
    unblockRendering(job.document, script)
    job.release?.()
  }
}

function loadScriptNow(R: Realm, url: string): Fetched | undefined {
  if (url.startsWith('data:')) {
    const decoded = decodeDataUrl(url)
    return decoded === null ? null : new TextDecoder().decode(decoded.bytes)
  }
  return R.fetchResource === undefined ? (R.loadResource?.(url) ?? null) : undefined
}

function fetchScript(R: Realm, script: number): Promise<ScriptResult> {
  const job = prepared.get(script)!
  if (job.module !== undefined) {
    return job.module
  }
  const code = loadScriptNow(R, job.url)
  return code === undefined ? fetchText(R, job, script) : Promise.resolve(code)
}

function runInOrder(R: Realm, document: number): void {
  const list = inOrderScripts.get(document) ?? []
  while (list.length > 0 && prepared.get(list[0])?.code !== undefined) {
    executeScript(R, list.shift()!)
  }
  if (list.length === 0) {
    inOrderScripts.delete(document)
  }
}

function scheduleScript(R: Realm, document: number, script: number, inOrder: boolean): void {
  const job = prepared.get(script)!
  job.release = delayLoad(document)
  if (inOrder) {
    let list = inOrderScripts.get(document)
    if (list === undefined) {
      list = []
      inOrderScripts.set(document, list)
    }
    list.push(script)
  }
  void fetchScript(R, script).then((code) => {
    job.code = code
    hooks.setTimeout(R, () => (inOrder ? runInOrder(R, document) : executeScript(R, script)), 0)
  })
}

function queueError(R: Realm, script: number): void {
  hooks.setTimeout(R, () => fire(R, wrap(script)!, 'error'), 0)
}

function prepareScript(script: number, session?: ParserSession): void {
  if ((read(script, KIND) & SCRIPT_STARTED) !== 0) {
    return
  }
  if (session !== undefined && getAttributeValue(script, 'async') === null) {
    asyncCleared.delete(script)
  }
  const source = scriptSource(script)
  const text = childText(script)
  const type = scriptType(script)
  if ((source === null && text === '') || (read(script, KIND) & CONNECTED) === 0 || type === null) {
    return
  }
  if (session !== undefined) {
    asyncCleared.add(script)
  }
  write(script, KIND, read(script, KIND) | SCRIPT_STARTED)
  const document = ownerDocumentOf(script)
  const R = documentRealms[document]
  if (
    !isActive(R, document) ||
    !R.runScripts ||
    (type === 'classic' && (getAttributeValue(script, 'nomodule') !== null || !runsForWindowLoad(script)))
  ) {
    return
  }
  if (type === 'importmap') {
    if (source === null) {
      registerImportMap(R, parseImportMap(R, text, baseURL(document)))
    } else {
      queueError(R, script)
    }
    return
  }
  const lineOffset = session === undefined ? 0 : Math.max(0, binding.scriptLine(script) - 1)
  if (source === null && type === 'classic') {
    if (session !== undefined && (loadingSheets.get(document)?.size ?? 0) > 0) {
      prepared.set(script, {
        element: wrap(script)!,
        document,
        url: documentState(document).url,
        code: text,
        line: lineOffset,
      })
      session.pending = script
      return
    }
    evaluate(R, document, script, text, documentState(document).url, lineOffset, session, false)
    return
  }
  if (source === null) {
    prepared.set(script, {
      element: wrap(script)!,
      document,
      url: documentState(document).url,
      code: undefined,
      module: settleModule(R, fetchInlineModule(R, text, baseURL(document), lineOffset, script)),
      line: lineOffset,
    })
  } else {
    const url = source === '' ? null : parseURL(document, source)
    if (url === null) {
      queueError(R, script)
      return
    }
    if (!R.loadSubresources) {
      return
    }
    prepared.set(script, {
      element: wrap(script)!,
      document,
      url: url.href,
      code: undefined,
      module:
        type === 'module'
          ? settleModule(R, fetchExternalModule(R, url.href, getAttributeValue(script, 'integrity'), script))
          : undefined,
    })
  }
  if (blocksRender(script)) {
    blockRendering(document, script)
  }
  const async = getAttributeValue(script, 'async') !== null
  if (session !== undefined && async) {
    session.async.push(script)
    return
  }
  if (session !== undefined) {
    if (type === 'module' || getAttributeValue(script, 'defer') !== null) {
      session.deferred.push(script)
    } else {
      session.pending = script
    }
    return
  }
  scheduleScript(R, document, script, !async && asyncCleared.has(script))
}

function settleModule(R: Realm, result: Promise<ModuleScript | null>): Promise<ScriptResult> {
  const signal = R.requests.signal
  return result.then(
    (script) => (signal.aborted ? CANCELED : script),
    () => (signal.aborted ? CANCELED : null),
  )
}

export const scriptAsync = (script: number): boolean =>
  !asyncCleared.has(script) || getAttributeValue(script, 'async') !== null

export function setScriptAsync(script: number): void {
  asyncCleared.add(script)
}

export function forgetResources(ids: Iterable<number>): void {
  for (const id of ids) {
    asyncCleared.delete(id)
    linkURLs.delete(id)
    dirtyLinks.delete(id)
    enabledLinks.delete(id)
    requestedLinks.delete(id)
    preloadedLinks.delete(id)
  }
}

export function scriptSourceSet(script: number): void {
  if ((read(script, KIND) & CONNECTED) !== 0) {
    prepareScript(script)
  }
}

function flushWrites(document: number, session: ParserSession): void {
  if (session.writes !== '') {
    noteMarkup(session.writes)
    binding.parserWrite(document, session.writes)
    session.writes = ''
  }
}

function runParser(R: Realm, document: number, session: ParserSession, writtenOnly: boolean): number {
  for (;;) {
    if (session.pending !== 0) {
      if (session.nesting > 0) {
        return 0
      }
      const script = session.pending
      const job = prepared.get(script)!
      if (job.code === undefined) {
        job.code = loadScriptNow(R, job.url)
      }
      if (job.code === undefined) {
        if (!session.fetching) {
          session.fetching = true
          void fetchText(R, job, script).then((code) => {
            job.code = code
            session.fetching = false
            resumeParser(R, document, session)
          })
        }
        return 0
      }
      if (afterBlockingSheets(document, () => resumeParser(R, document, session))) {
        return 0
      }
      session.pending = 0
      flushWrites(document, session)
      session.nesting++
      executeScript(R, script, session)
      session.nesting--
      continue
    }
    if (allowsRenderBlocking(document)) {
      collectExpectLinks(document)
    }
    cePush()
    const step = session.steps === undefined ? binding.parserStep(document, writtenOnly) : (session.steps.shift() ?? -1)
    checkExpectLinks(document)
    processMutationLog()
    hooks.afterMutation(R)
    // ponytail: rescans the document for declarative shadow roots after every script, O(nodes × scripts)
    hooks.registerParsedShadowRoots(document)
    cePop(document)
    if (step <= 0) {
      return step
    }
    session.nesting++
    if (isScript(step)) {
      write(step, KIND, read(step, KIND) & ~SCRIPT_STARTED)
      prepareScript(step, session)
    }
    session.nesting--
  }
}

function resumeParser(R: Realm, document: number, session: ParserSession): void {
  if (sessions.get(documentState(document)) === session && runParser(R, document, session, false) === -1) {
    finishParsing(R, document, session)
  }
}

function runDeferred(R: Realm, session: ParserSession, then: () => void): void {
  const scripts = session.deferred
  const run = (codes: ScriptResult[]): void => {
    if (scripts.length > 0 && afterBlockingSheets(R.document, () => run(codes))) {
      return
    }
    scripts.forEach((script, index) => {
      prepared.get(script)!.code = codes[index]
      executeScript(R, script, session)
    })
    then()
  }
  const codes = scripts.map((script) => {
    const job = prepared.get(script)!
    return job.module === undefined ? loadScriptNow(R, job.url) : undefined
  })
  if (codes.every((code) => code !== undefined)) {
    run(codes as ScriptResult[])
    return
  }
  void Promise.all(scripts.map((script) => fetchScript(R, script))).then(run)
}

function finishParsing(R: Realm, document: number, session: ParserSession): void {
  for (const link of expectLinks.get(document) ?? []) {
    unblockRendering(document, link)
  }
  expectLinks.delete(document)
  const state = documentState(document)
  state.readyState = 'interactive'
  fire(R, wrap(document)!, 'readystatechange')
  const release = delayLoad(document)
  runDeferred(R, session, () => {
    sessions.delete(state)
    fire(R, wrap(document)!, 'DOMContentLoaded', { bubbles: true })
    for (const script of session.async) {
      scheduleScript(R, document, script, false)
    }
    hooks.setTimeout(R, release, 0)
  })
  const load = (): void => {
    state.readyState = 'complete'
    fire(R, wrap(document)!, 'readystatechange')
    if (R.window !== undefined && R.document === document) {
      fire(R, R.global, 'load', {}, undefined, true)
      if (R.frame !== undefined) {
        fire(R.frame.parent, wrap(R.frame.element)!, 'load')
        R.frame.release?.()
      }
    }
    state.completed = performance.now()
    state.afterCompleted?.splice(0).forEach((callback) => callback())
  }
  whenLoaded(document, () => (R.fetchResource === undefined ? load() : hooks.setTimeout(R, load, 0)))
}

export function startParser(document: number, html: string, scripting: boolean, locations = false): void {
  noteMarkup(html)
  binding.openParser(document, scripting, locations)
  binding.parserAppend(document, html)
  binding.closeParser(document)
}

function xmlScripts(document: number): number[] {
  const scripts: number[] = []
  // HACK: the XML parser builds the whole tree at once, so its scripts run afterwards, in tree order.
  for (let node = following(document, document); node !== 0; node = following(node, document)) {
    if (kindOf(node) === ELEMENT_NODE && isScript(node)) {
      scripts.push(node)
    }
  }
  return scripts
}

export function loadDocument(R: Realm): void {
  const document = R.document
  const state = documentState(document)
  state.readyState = 'loading'
  const session: ParserSession = {
    nesting: 0,
    pending: 0,
    deferred: [],
    async: [],
    scriptCreated: false,
    fetching: false,
    writes: '',
    steps: isXMLDocument(document) ? xmlScripts(document) : undefined,
  }
  sessions.set(state, session)
  if (runParser(R, document, session, false) === -1) {
    finishParsing(R, document, session)
  }
}

function hasInsertionPoint(document: number, session: ParserSession | undefined): boolean {
  return session !== undefined && binding.hasParser(document) && (session.nesting > 0 || session.scriptCreated)
}

export function documentOpen(R: Realm, document: number): void {
  if (isXMLDocument(document)) {
    throw domException(R, 'InvalidStateError', 'XML documents cannot be opened.')
  }
  if (throwsOnDynamicMarkupInsertion(document)) {
    throw domException(R, 'InvalidStateError', 'Markup cannot be inserted while the parser creates a custom element.')
  }
  const state = documentState(document)
  const current = sessions.get(state)
  if (current !== undefined && current.nesting > 0 && binding.hasParser(document)) {
    return
  }
  binding.abortParser(document)
  for (let node = document; node !== 0; node = following(node, document)) {
    const wrapper = peekWrapper(node)
    if (wrapper !== undefined) {
      eraseEventListeners(Platform.unwrap(wrapper) as EventTargetImpl)
    }
  }
  if (R.document === document && R.window !== undefined) {
    eraseEventListeners(R.window)
  }
  mutations.replaceAll(R, 0, document)
  binding.openParser(document, R.runScripts)
  sessions.set(state, {
    nesting: 0,
    pending: 0,
    deferred: [],
    async: [],
    scriptCreated: true,
    fetching: false,
    writes: '',
    steps: undefined,
  })
  state.readyState = 'loading'
}

export function documentWrite(R: Realm, document: number, text: string): void {
  if (isXMLDocument(document)) {
    throw domException(R, 'InvalidStateError', 'XML documents do not support document.write().')
  }
  if (throwsOnDynamicMarkupInsertion(document)) {
    throw domException(R, 'InvalidStateError', 'Markup cannot be inserted while the parser creates a custom element.')
  }
  const state = documentState(document)
  let session = sessions.get(state)
  if (!hasInsertionPoint(document, session)) {
    if (state.ignoreDestructiveWrites > 0) {
      return
    }
    documentOpen(R, document)
    session = sessions.get(state)!
  }
  session!.writes += text
  if (session!.pending === 0) {
    flushWrites(document, session!)
    runParser(R, document, session!, true)
  }
}

export function documentClose(R: Realm, document: number): void {
  if (isXMLDocument(document)) {
    throw domException(R, 'InvalidStateError', 'XML documents cannot be closed.')
  }
  if (throwsOnDynamicMarkupInsertion(document)) {
    throw domException(R, 'InvalidStateError', 'Markup cannot be inserted while the parser creates a custom element.')
  }
  const session = sessions.get(documentState(document))
  if (session === undefined || !session.scriptCreated || !binding.hasParser(document)) {
    return
  }
  binding.closeParser(document)
  if (session.pending === 0 && runParser(R, document, session, false) === -1) {
    finishParsing(R, document, session)
  }
}

export interface HTMLStream {
  R: Realm
  parser: number
  parent: number
  runScripts: boolean
  session: ParserSession
  running: boolean
  stopped: boolean
  abortRequested: boolean
  closed?: () => void
  aborted?: () => void
}

export function openHTMLStream(
  R: Realm,
  context: number,
  parent: number,
  before: number,
  runScripts: boolean,
  sanitizer: SanitizerConfig | null,
): HTMLStream {
  const document = ownerDocumentOf(parent)
  const realm = documentRealms[document]
  const scripting = isActive(realm, document) && realm.runScripts
  inheritParsedRegistry(parent)
  return {
    R,
    parser: binding.openFragmentParser(context, parent, before, scripting, sanitizer),
    parent,
    runScripts,
    session: {
      nesting: 0,
      pending: 0,
      deferred: [],
      async: [],
      scriptCreated: false,
      fetching: false,
      writes: '',
      steps: undefined,
    },
    running: false,
    stopped: false,
    abortRequested: false,
  }
}

function runStreamDeferred(R: Realm, scripts: number[]): void {
  const script = scripts.shift()
  if (script === undefined) {
    return
  }
  void fetchScript(R, script).then((code) => {
    prepared.get(script)!.code = code
    hooks.setTimeout(
      R,
      () => {
        executeScript(R, script)
        runStreamDeferred(R, scripts)
      },
      0,
    )
  })
}

function pumpHTMLStream(stream: HTMLStream): void {
  if (stream.running || stream.stopped) {
    return
  }
  const { R, session } = stream
  stream.running = true
  let step = 0
  for (;;) {
    if (session.pending !== 0) {
      const script = session.pending
      const job = prepared.get(script)!
      if (job.code === undefined) {
        job.code = loadScriptNow(R, job.url)
      }
      if (job.code === undefined) {
        if (!session.fetching) {
          session.fetching = true
          void fetchText(R, job, script).then((code) => {
            job.code = code
            session.fetching = false
            if (code === CANCELED) {
              failHTMLStream(stream)
            } else {
              pumpHTMLStream(stream)
            }
          })
        }
        break
      }
      session.pending = 0
      session.nesting++
      executeScript(R, script, session)
      session.nesting--
      continue
    }
    cePush()
    step = binding.parserStep(stream.parser, false)
    processMutationLog()
    hooks.afterMutation(R)
    hooks.registerParsedShadowRoots(stream.parent)
    cePop()
    if (step <= 0) {
      break
    }
    if (stream.runScripts && isScript(step)) {
      session.nesting++
      write(step, KIND, read(step, KIND) & ~SCRIPT_STARTED)
      prepareScript(step, session)
      session.nesting--
      for (const script of session.async.splice(0)) {
        scheduleScript(R, ownerDocumentOf(script), script, false)
      }
    }
  }
  stream.running = false
  if (step < 0) {
    stream.stopped = true
    stream.closed?.()
    runStreamDeferred(R, session.deferred)
  } else if (stream.abortRequested) {
    stopHTMLStream(stream)
  }
}

function stopHTMLStream(stream: HTMLStream): void {
  stream.stopped = true
  prepared.delete(stream.session.pending)
  stream.session.pending = 0
  binding.stopParser(stream.parser)
  processMutationLog()
  hooks.afterMutation(stream.R)
  stream.aborted?.()
}

export function writeHTMLStream(stream: HTMLStream, text: string): void {
  noteMarkup(text)
  binding.parserAppend(stream.parser, text)
  pumpHTMLStream(stream)
}

export function failHTMLStream(stream: HTMLStream): void {
  if (!stream.stopped) {
    stopHTMLStream(stream)
  }
}

export function closeHTMLStream(stream: HTMLStream): Promise<void> {
  return new Promise((resolve) => {
    stream.closed = resolve
    binding.closeParser(stream.parser)
    pumpHTMLStream(stream)
  })
}

export function abortHTMLStream(stream: HTMLStream): Promise<void> | undefined {
  if (stream.stopped) {
    return undefined
  }
  if (!stream.running) {
    stopHTMLStream(stream)
    return undefined
  }
  stream.abortRequested = true
  return new Promise((resolve) => {
    stream.aborted = resolve
  })
}

const isActive = (R: Realm | undefined, document: number): R is Realm =>
  R !== undefined && R.window !== undefined && R.document === document

export function loadLink(id: number, changed = false): void {
  const document = ownerDocumentOf(id)
  const R = documentRealms[document]
  if (!isActive(R, document) || namespaceOf(id) !== NS_HTML || (read(id, KIND) & CONNECTED) === 0) {
    return
  }
  const rel = asciiLowercase(getAttributeValue(id, 'rel') ?? '').split(/[\t\n\f\r ]+/)
  const href = getAttributeValue(id, 'href')
  const alternate = rel.includes('alternate') && !enabledLinks.has(id)
  if (rel.includes('expect')) {
    expectLink(document, id)
  }
  if (rel.includes('modulepreload') && modulesSupported) {
    preloadModule(R, document, id, href, changed)
  }
  const type = getAttributeValue(id, 'type')
  if (
    !rel.includes('stylesheet') ||
    getAttributeValue(id, 'disabled') !== null ||
    (type !== null && type !== '' && asciiLowercase(stripWhitespace(type)) !== 'text/css') ||
    (alternate && (getAttributeValue(id, 'title') ?? '') === '') ||
    href === null ||
    href === '' ||
    !R.loadSubresources
  ) {
    binding.setLinkSource(id, null)
    linkURLs.delete(id)
    requestedLinks.delete(id)
    return
  }
  const url = parseURL(document, href)
  if (changed && url !== null && requestedLinks.get(id) === url.href) {
    return
  }
  if (url !== null) {
    requestedLinks.set(id, url.href)
  }
  const current = (): boolean => (read(id, KIND) & CONNECTED) !== 0 && getAttributeValue(id, 'href') === href
  let clean = true
  const apply = (text: string | null): void => {
    if (clean) {
      dirtyLinks.delete(id)
    } else {
      dirtyLinks.add(id)
    }
    binding.setLinkSource(id, alternate ? null : text, url?.href)
    if (enabledLinks.has(id) && text !== null) {
      const sheet = binding.sheetForOwner(id)
      if (sheet !== 0) {
        binding.setSheetDisabled(sheet, false)
      }
    }
    if (url === null) {
      linkURLs.delete(id)
    } else {
      linkURLs.set(id, url.href)
    }
    updateStyleBlock(id)
  }
  if (R.fetchResource !== undefined && url !== null) {
    const release = delayLoad(document)
    const media = getAttributeValue(id, 'media')
    const parserCreated = executing === 0 && sessions.has(documentState(document))
    if (parserCreated && (media === null || binding.matchMedia(document, media))) {
      const loading = loadingSheets.get(document) ?? new Set<number>()
      loading.add(id)
      loadingSheets.set(document, loading)
    }
    if (parserCreated || blocksRender(id)) {
      blockRendering(document, id)
      if (parserCreated) {
        implicitlyBlocking.add(id)
      }
    }
    const signal = R.requests.signal
    void R.fetchResource(url.href, wrap(id), signal)
      .then(
        (result) => {
          clean = responseOriginClean(document, id, result)
          return signal.aborted ? CANCELED : styleSheetText(document, url.href, result)
        },
        () => (signal.aborted ? CANCELED : null),
      )
      .then((text) => {
        if (text === CANCELED || !current()) {
          sheetSettled(document, id)
          unblockRendering(document, id)
          release()
          return
        }
        apply(text)
        loadImports(id)
        whenImportsLoaded(document, () => {
          if (current()) {
            fire(R, wrap(id)!, text === null || styleBlockFailed(id) ? 'error' : 'load')
          }
          sheetSettled(document, id)
          unblockRendering(document, id)
          release()
        })
      })
    return
  }
  const text = url === null || R.loadResource === undefined ? null : R.loadResource(url.href)
  const deferred = executing > 0
  if (!deferred) {
    apply(text)
  }
  let done = false
  const finish = (): void => {
    if (done || !current()) {
      return
    }
    done = true
    if (deferred) {
      apply(text)
    }
    fire(R, wrap(id)!, text === null ? 'error' : 'load')
  }
  if (!deferred && sessions.has(documentState(document))) {
    const blocking = blockingSheets.get(document) ?? []
    blocking.push(finish)
    blockingSheets.set(document, blocking)
  }
  hooks.setTimeout(R, finish, 0)
}

function preloadModule(R: Realm, document: number, id: number, href: string | null, changed: boolean): void {
  const url = href === null || href === '' ? null : parseURL(document, href)
  if (url === null || (changed && preloadedLinks.get(id) === url.href)) {
    return
  }
  preloadedLinks.set(id, url.href)
  const release = delayLoad(document)
  const settle = (type: string): void =>
    hooks.setTimeout(
      R,
      () => {
        if ((read(id, KIND) & CONNECTED) !== 0) {
          fire(R, wrap(id)!, type)
        }
        release()
      },
      0,
    )
  const fetched = fetchModulePreload(R, url.href, getAttributeValue(id, 'as'), getAttributeValue(id, 'integrity'), id)
  if (fetched === null) {
    settle('error')
  } else {
    void fetched.then((script) => settle(script === null ? 'error' : 'load'))
  }
}

export const linkSheetURL = (id: number): string | null => linkURLs.get(id) ?? null

export const linkOriginClean = (id: number): boolean => !dirtyLinks.has(id)

function processPragma(id: number): void {
  const content = getAttributeValue(id, 'content')
  if (isShadowRootId(rootOf(id)) || content === null || content === '') {
    return
  }
  const document = ownerDocumentOf(id)
  switch (asciiLowercase(getAttributeValue(id, 'http-equiv') ?? '')) {
    case 'refresh':
      hooks.declarativeRefresh(document, content, true)
      break
    case 'content-language': {
      const language = /^[\t\n\f\r ]*([^\t\n\f\r ]*)/.exec(content)![1]
      if (!content.includes(',') && language !== '') {
        binding.setDefaultLanguage(document, language)
      }
      break
    }
  }
}

export function syncResources(): void {
  if (resourceCount() === 0) {
    return
  }
  const styles = new Set<number>()
  const links = new Set<number>()
  for (const id of binding.takeResources()) {
    const kind = read(id, KIND)
    if ((kind & TYPE_MASK) !== ELEMENT_NODE) {
      continue
    }
    const name = elementLocalName(id)
    if ((kind & CONNECTED) === 0 && name !== 'img') {
      continue
    }
    if (name === 'link') {
      if (!links.has(id)) {
        links.add(id)
        loadLink(id)
      }
    } else if (name === 'img') {
      imageInserted(id)
    } else if (name === 'selectedcontent') {
      selectedContentConnected(id)
    } else if (name === 'audio' || name === 'video' || name === 'source') {
      mediaConnected(id)
    } else if (name === 'meta') {
      processPragma(id)
    } else if (name === 'style') {
      if (styles.has(id)) {
        continue
      }
      styles.add(id)
      updateStyleBlock(id)
      const document = ownerDocumentOf(id)
      const R = documentRealms[document]
      if (isActive(R, document) && namespaceOf(id) === NS_HTML) {
        const settle = (): void =>
          hooks.setTimeout(
            R,
            () => (read(id, KIND) & CONNECTED) !== 0 && fire(R, wrap(id)!, styleBlockFailed(id) ? 'error' : 'load'),
            0,
          )
        if (R.fetchResource === undefined) {
          settle()
          continue
        }
        const parserCreated = executing === 0 && sessions.has(documentState(document))
        if (parserCreated && mediaMatches(document, id)) {
          const loading = loadingSheets.get(document) ?? new Set<number>()
          loading.add(id)
          loadingSheets.set(document, loading)
        }
        if (parserCreated || blocksRender(id)) {
          blockRendering(document, id)
          if (parserCreated) {
            implicitlyBlocking.add(id)
          }
        }
        const release = delayLoad(document)
        loadImports(id)
        whenImportsLoaded(document, () => {
          settle()
          sheetSettled(document, id)
          unblockRendering(document, id)
          hooks.setTimeout(R, release, 0)
        })
      }
    } else {
      prepareScript(id)
    }
  }
}
