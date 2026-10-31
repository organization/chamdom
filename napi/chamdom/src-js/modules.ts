import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import vm from 'node:vm'

import { baseURL } from './impl/document.ts'
import { getAttributeValue } from './impl/element.ts'
import { reportException, withIncumbent } from './impl/events.ts'
import { decodeDataUrl } from './impl/fetch.ts'
import { asciiLowercase } from './impl/node.ts'
import { JAVASCRIPT_TYPES, resourceRequest } from './loader.ts'
import type { Realm } from './realm.ts'
import { type FetchedResource, referrerPolicy, referrerPolicyHeader, resourceHeader } from './redirects.ts'
import { wrap } from './wrap.ts'

export const modulesSupported = typeof vm.SourceTextModule === 'function'

type ModuleType = 'javascript' | 'json' | 'css' | 'text'
type ImportAttributes = Partial<Record<string, string>>
type SpecifierMap = Map<string, URL | null>

interface FetchOptions {
  referrerPolicy: string
  credentials: boolean
}

export interface ModuleScript {
  realm: Realm
  baseURL: string
  options: FetchOptions
  record: vm.Module | null
  parseError: unknown
  errorToRethrow: unknown
  requests: [string, ModuleType][]
  children: ModuleScript[]
}

interface ImportMap {
  imports: SpecifierMap
  scopes: Map<string, SpecifierMap>
  integrity: Map<string, string>
}

export interface ImportMapResult {
  importMap: ImportMap | null
  errorToRethrow: unknown
}

interface ResolvedModule {
  base: string
  specifier: string
  asURL: URL | null
}

interface ModuleState {
  map: Map<string, Promise<ModuleScript | null>>
  importMap: ImportMap
  resolved: Map<string, ResolvedModule>
  resolveFunction: ((resolve: (specifier: string) => string) => Function) | undefined
}

type Outcome = { error: unknown } | null | undefined

const states = new WeakMap<Realm, ModuleState>()

function stateOf(R: Realm): ModuleState {
  let state = states.get(R)
  if (state === undefined) {
    state = {
      map: new Map(),
      importMap: { imports: new Map(), scopes: new Map(), integrity: new Map() },
      resolved: new Map(),
      resolveFunction: undefined,
    }
    states.set(R, state)
  }
  return state
}

const SPECIAL_SCHEMES = new Set(['ftp:', 'file:', 'http:', 'https:', 'ws:', 'wss:'])

const isMap = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const descending = <T>(map: Map<string, T>): Map<string, T> =>
  new Map([...map].sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0)))

function urlLike(specifier: string, base: string): URL | null {
  return specifier.startsWith('/') || specifier.startsWith('./') || specifier.startsWith('../')
    ? URL.parse(specifier, base)
    : URL.parse(specifier)
}

function matchImports(R: Realm, normalized: string, asURL: URL | null, map: SpecifierMap): URL | null {
  for (const [key, result] of map) {
    if (key === normalized) {
      if (result === null) {
        throw new R.intrinsics.TypeError(`Resolution of "${key}" was blocked by a null entry.`)
      }
      return result
    }
    if (key.endsWith('/') && normalized.startsWith(key) && (asURL === null || SPECIAL_SCHEMES.has(asURL.protocol))) {
      const url = result === null ? null : URL.parse(normalized.slice(key.length), result)
      if (result === null || url === null || !url.href.startsWith(result.href)) {
        throw new R.intrinsics.TypeError(`Resolution of "${normalized}" was blocked by "${key}".`)
      }
      return url
    }
  }
  return null
}

function resolveSpecifier(R: Realm, base: string, specifier: string): URL {
  const state = stateOf(R)
  const asURL = urlLike(specifier, base)
  const normalized = asURL?.href ?? specifier
  let result: URL | null = null
  for (const [prefix, imports] of state.importMap.scopes) {
    if (prefix === base || (prefix.endsWith('/') && base.startsWith(prefix))) {
      result = matchImports(R, normalized, asURL, imports)
      if (result !== null) {
        break
      }
    }
  }
  result ??= matchImports(R, normalized, asURL, state.importMap.imports) ?? asURL
  if (result === null) {
    throw new R.intrinsics.TypeError(
      `Failed to resolve module specifier "${specifier}". Relative references must start with "/", "./", or "../".`,
    )
  }
  state.resolved.set(`${base} ${normalized}`, { base, specifier: normalized, asURL })
  return result
}

function normalizeSpecifierMap(original: Record<string, unknown>, base: string): SpecifierMap {
  const normalized: SpecifierMap = new Map()
  for (const [key, value] of Object.entries(original)) {
    if (key === '') {
      continue
    }
    const address = typeof value === 'string' ? urlLike(value, base) : null
    normalized.set(
      urlLike(key, base)?.href ?? key,
      address === null || (key.endsWith('/') && !address.href.endsWith('/')) ? null : address,
    )
  }
  return descending(normalized)
}

function parseImportMapString(R: Realm, input: string, base: string): ImportMap {
  const parsed: unknown = R.intrinsics.JSON.parse(input)
  if (!isMap(parsed)) {
    throw new R.intrinsics.TypeError('An import map must be a JSON object.')
  }
  const importMap: ImportMap = { imports: new Map(), scopes: new Map(), integrity: new Map() }
  for (const key of ['imports', 'scopes', 'integrity']) {
    if (parsed[key] !== undefined && !isMap(parsed[key])) {
      throw new R.intrinsics.TypeError(`The "${key}" member of an import map must be a JSON object.`)
    }
  }
  if (isMap(parsed.imports)) {
    importMap.imports = normalizeSpecifierMap(parsed.imports, base)
  }
  if (isMap(parsed.scopes)) {
    for (const [prefix, map] of Object.entries(parsed.scopes)) {
      if (!isMap(map)) {
        throw new R.intrinsics.TypeError(`The value of the scope "${prefix}" must be a JSON object.`)
      }
      const url = URL.parse(prefix, base)
      if (url !== null) {
        importMap.scopes.set(url.href, normalizeSpecifierMap(map, base))
      }
    }
    importMap.scopes = descending(importMap.scopes)
  }
  if (isMap(parsed.integrity)) {
    for (const [key, value] of Object.entries(parsed.integrity)) {
      const url = urlLike(key, base)
      if (url !== null && typeof value === 'string') {
        importMap.integrity.set(url.href, value)
      }
    }
  }
  return importMap
}

export function parseImportMap(R: Realm, input: string, base: string): ImportMapResult {
  try {
    return { importMap: parseImportMapString(R, input, base), errorToRethrow: null }
  } catch (error) {
    return { importMap: null, errorToRethrow: error }
  }
}

function mergeSpecifierMaps(next: SpecifierMap, old: SpecifierMap): SpecifierMap {
  const merged = new Map(old)
  for (const [specifier, url] of next) {
    if (!old.has(specifier)) {
      merged.set(specifier, url)
    }
  }
  return descending(merged)
}

const coversSpecifier = (key: string, record: ResolvedModule): boolean =>
  key === record.specifier ||
  (key.endsWith('/') &&
    record.specifier.startsWith(key) &&
    (record.asURL === null || SPECIAL_SCHEMES.has(record.asURL.protocol)))

export function registerImportMap(R: Realm, result: ImportMapResult): void {
  if (result.importMap === null) {
    reportException(R, result.errorToRethrow)
    return
  }
  const state = stateOf(R)
  const old = state.importMap
  const next = result.importMap
  for (const [prefix, imports] of next.scopes) {
    for (const record of state.resolved.values()) {
      if (prefix === record.base || (prefix.endsWith('/') && record.base.startsWith(prefix))) {
        for (const key of imports.keys()) {
          if (coversSpecifier(key, record)) {
            imports.delete(key)
          }
        }
      }
    }
    const existing = old.scopes.get(prefix)
    old.scopes.set(prefix, existing === undefined ? imports : mergeSpecifierMaps(imports, existing))
  }
  old.scopes = descending(old.scopes)
  for (const [url, integrity] of next.integrity) {
    if (!old.integrity.has(url)) {
      old.integrity.set(url, integrity)
    }
  }
  const imports = new Map(next.imports)
  for (const record of state.resolved.values()) {
    for (const key of imports.keys()) {
      if (key.startsWith(record.specifier)) {
        imports.delete(key)
      }
    }
  }
  old.imports = mergeSpecifierMaps(imports, old.imports)
}

function moduleType(attributes: ImportAttributes): ModuleType | null {
  const type = attributes.type
  return type === undefined ? 'javascript' : type === 'json' || type === 'css' || type === 'text' ? type : null
}

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

function essence(contentType: string): string | null {
  const value = contentType.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, '')
  const slash = value.indexOf('/')
  const type = value.slice(0, Math.max(slash, 0))
  const subtype = value
    .slice(slash + 1)
    .split(';')[0]
    .replace(/[\t\n\r ]+$/, '')
  return slash > 0 && TOKEN.test(type) && TOKEN.test(subtype) ? asciiLowercase(`${type}/${subtype}`) : null
}

function allowsMIMEType(type: ModuleType, contentType: string | undefined): boolean {
  if (contentType === undefined || type === 'text') {
    return true
  }
  const mime = essence(contentType)
  switch (type) {
    case 'javascript':
      return mime !== null && JAVASCRIPT_TYPES.has(mime)
    case 'json':
      return mime === 'application/json' || mime === 'text/json' || mime?.endsWith('+json') === true
    case 'css':
      return mime === 'text/css'
  }
}

interface ModuleResponse {
  body: Uint8Array
  contentType: string | undefined
  url: string
  result?: Uint8Array | FetchedResource
}

const ACCEPT: Partial<Record<ModuleType, string>> = {
  css: 'text/css,*/*;q=0.1',
  json: 'application/json,*/*;q=0.5',
  text: 'text/plain,*/*;q=0.5',
}

const elementOptions = (element: number): FetchOptions =>
  element === 0
    ? { referrerPolicy: '', credentials: false }
    : {
        referrerPolicy: referrerPolicy(getAttributeValue(element, 'referrerpolicy')),
        credentials: asciiLowercase(getAttributeValue(element, 'crossorigin') ?? '') === 'use-credentials',
      }

async function fetchResponse(
  R: Realm,
  url: string,
  type: ModuleType,
  element: number,
  options: FetchOptions,
  referrer: string | undefined,
): Promise<ModuleResponse | null> {
  if (url.startsWith('data:')) {
    const decoded = decodeDataUrl(url)
    return decoded === null ? null : { body: decoded.bytes, contentType: decoded.type, url }
  }
  if (!R.loadSubresources) {
    return null
  }
  if (R.fetchResource === undefined) {
    const text = R.loadResource?.(url) ?? null
    return text === null ? null : { body: new TextEncoder().encode(text), contentType: undefined, url }
  }
  const signal = R.requests.signal
  const request = resourceRequest(R.document, url, options.referrerPolicy, referrer, ACCEPT[type], {
    mode: 'cors',
    credentials: options.credentials ? 'include' : 'same-origin',
  })
  const result = await R.fetchResource(url, element === 0 ? null : wrap(element), signal, request).catch(() => null)
  if (result === null || signal.aborted) {
    return null
  }
  return result instanceof Uint8Array
    ? { body: result, contentType: undefined, url, result }
    : { body: result.body, contentType: result.contentType, url: result.urls?.at(-1) ?? url, result }
}

function resolveFunction(R: Realm, base: string): Function {
  const state = stateOf(R)
  state.resolveFunction ??= R.evaluate(
    '(resolve) => ({ resolve(specifier) { return resolve(`${specifier}`) } }).resolve',
  ) as ModuleState['resolveFunction']
  return state.resolveFunction!((specifier) => resolveSpecifier(R, base, specifier).href)
}

function syntheticValue(R: Realm, type: ModuleType, source: string, url: string): unknown {
  switch (type) {
    case 'json':
      return R.intrinsics.JSON.parse(source)
    case 'css': {
      const Sheet = R.exposed.CSSStyleSheet as typeof CSSStyleSheet
      const sheet = new Sheet({ baseURL: url })
      Sheet.prototype.replaceSync.call(sheet, source)
      return sheet
    }
    default:
      return source
  }
}

function moduleRequests(R: Realm, record: vm.SourceTextModule, base: string): [string, ModuleType][] {
  const requests = record.moduleRequests
  if (requests.some((request) => Object.keys(request.attributes).some((key) => key !== 'type'))) {
    throw new R.intrinsics.SyntaxError('Import attributes other than "type" are not supported.')
  }
  return requests.map((request) => {
    const url = resolveSpecifier(R, base, request.specifier).href
    const type = moduleType(request.attributes)
    if (type === null) {
      throw new R.intrinsics.TypeError(`"${request.attributes.type}" is not a valid module type.`)
    }
    return [url, type]
  })
}

function createModuleScript(
  R: Realm,
  type: ModuleType,
  source: string,
  url: string,
  options: FetchOptions,
  lineOffset = 0,
): ModuleScript {
  const script: ModuleScript = {
    realm: R,
    baseURL: url,
    options,
    record: null,
    parseError: null,
    errorToRethrow: null,
    requests: [],
    children: [],
  }
  try {
    if (type === 'javascript') {
      const record = new vm.SourceTextModule(source, {
        context: R.context as vm.Context,
        identifier: url,
        lineOffset,
        initializeImportMeta(meta) {
          meta.url = url
          ;(meta as { resolve?: Function }).resolve = resolveFunction(R, url)
        },
        importModuleDynamically: (specifier, _referrer, attributes) =>
          importModule(R, url, specifier, attributes, options, url),
      })
      script.requests = moduleRequests(R, record, url)
      script.record = record
    } else {
      const value = syntheticValue(R, type, source, url)
      script.record = new vm.SyntheticModule(
        ['default'],
        function (this: vm.SyntheticModule) {
          this.setExport('default', value)
        },
        { context: R.context as vm.Context, identifier: url },
      )
    }
  } catch (error) {
    script.parseError = error
  }
  return script
}

const STRENGTH = ['sha256', 'sha384', 'sha512']

function matchesIntegrity(body: Uint8Array, metadata: string): boolean {
  const parsed = metadata
    .split(/[\t\n\f\r ]+/)
    .map((token) => /^(sha256|sha384|sha512)-([^?]*)/i.exec(token))
    .filter((match) => match !== null)
    .map(([, algorithm, digest]) => [asciiLowercase(algorithm), digest])
  if (parsed.length === 0) {
    return true
  }
  const strongest = Math.max(...parsed.map(([algorithm]) => STRENGTH.indexOf(algorithm)))
  const algorithm = STRENGTH[strongest]
  const actual = createHash(algorithm).update(body).digest('base64')
  return parsed.some(([candidate, digest]) => candidate === algorithm && digest === actual)
}

const integrityFor = (R: Realm, url: string): string => stateOf(R).importMap.integrity.get(url) ?? ''

function fetchSingle(
  R: Realm,
  url: string,
  type: ModuleType,
  element: number,
  options: FetchOptions,
  referrer: string | undefined,
  integrity = integrityFor(R, url),
): Promise<ModuleScript | null> {
  const map = stateOf(R).map
  const key = `${type} ${url}`
  let entry = map.get(key)
  if (entry === undefined) {
    const fetched = fetchResponse(R, url, type, element, options, referrer).then((response) => {
      if (
        response === null ||
        !allowsMIMEType(type, response.contentType) ||
        !matchesIntegrity(response.body, integrity)
      ) {
        if (map.get(key) === fetched) {
          map.delete(key)
        }
        return null
      }
      const policy = response.result === undefined ? '' : resourceHeader(response.result, 'referrer-policy')
      const descendants = { ...options, referrerPolicy: referrerPolicyHeader(policy) || options.referrerPolicy }
      return createModuleScript(R, type, new TextDecoder().decode(response.body), response.url, descendants)
    })
    entry = fetched
    map.set(key, entry)
  }
  return entry
}

const unlinked = (script: ModuleScript): boolean =>
  script.record instanceof vm.SourceTextModule && script.record.status === 'unlinked'

async function fetchDescendants(
  R: Realm,
  script: ModuleScript,
  visited: Set<ModuleScript>,
  element: number,
): Promise<boolean> {
  const requests = unlinked(script) ? script.requests : []
  const children = await Promise.all(
    requests.map(([url, type]) => fetchSingle(R, url, type, element, script.options, script.baseURL)),
  )
  if (children.includes(null)) {
    return false
  }
  if (unlinked(script)) {
    script.children = children as ModuleScript[]
  }
  const fresh = (children as ModuleScript[]).filter((child) => !visited.has(child))
  fresh.forEach((child) => visited.add(child))
  const results = await Promise.all(fresh.map((child) => fetchDescendants(R, child, visited, element)))
  return results.every(Boolean)
}

function firstParseError(script: ModuleScript, discovered: Set<ModuleScript>): Outcome {
  if (script.record === null) {
    return { error: script.parseError }
  }
  if (!unlinked(script)) {
    return undefined
  }
  for (const child of script.children) {
    if (!discovered.has(child)) {
      discovered.add(child)
      const found = firstParseError(child, discovered)
      if (found !== undefined) {
        return found
      }
    }
  }
  return undefined
}

async function loadGraph(R: Realm, script: ModuleScript, element: number): Promise<Outcome> {
  const visited = new Set([script])
  if (!(await fetchDescendants(R, script, visited, element))) {
    return null
  }
  const parseError = firstParseError(script, new Set([script]))
  if (parseError !== undefined) {
    return parseError
  }
  try {
    for (const each of visited) {
      if (unlinked(each)) {
        ;(each.record as vm.SourceTextModule).linkRequests(each.children.map((child) => child.record!))
      }
    }
    if (unlinked(script)) {
      ;(script.record as vm.SourceTextModule).instantiate()
    }
  } catch (error) {
    return { error }
  }
  return undefined
}

async function linkModuleScript(R: Realm, script: ModuleScript | null, element: number): Promise<ModuleScript | null> {
  if (script === null) {
    return null
  }
  const outcome = await loadGraph(R, script, element)
  if (outcome === null) {
    return null
  }
  if (outcome !== undefined) {
    script.errorToRethrow = outcome.error
  }
  return script
}

export const fetchExternalModule = (
  R: Realm,
  url: string,
  integrity: string | null,
  element: number,
): Promise<ModuleScript | null> =>
  fetchSingle(R, url, 'javascript', element, elementOptions(element), undefined, integrity ?? undefined).then(
    (script) => linkModuleScript(R, script, element),
  )

const PRELOAD_TYPES: Record<string, ModuleType> = {
  '': 'javascript',
  audioworklet: 'javascript',
  json: 'json',
  paintworklet: 'javascript',
  script: 'javascript',
  serviceworker: 'javascript',
  sharedworker: 'javascript',
  style: 'css',
  worker: 'javascript',
}

export function fetchModulePreload(
  R: Realm,
  url: string,
  as: string | null,
  integrity: string | null,
  element: number,
): Promise<ModuleScript | null> | null {
  const type = PRELOAD_TYPES[asciiLowercase(as ?? '')]
  return type === undefined
    ? null
    : fetchSingle(R, url, type, element, elementOptions(element), undefined, integrity ?? undefined)
}

export const fetchInlineModule = (
  R: Realm,
  source: string,
  base: string,
  lineOffset: number,
  element: number,
): Promise<ModuleScript | null> =>
  linkModuleScript(R, createModuleScript(R, 'javascript', source, base, elementOptions(element), lineOffset), element)

export interface ActiveScript {
  base: string
  options: FetchOptions
}

const activeScripts: ActiveScript[] = []
const activeScriptJobs = new AsyncLocalStorage<ActiveScript>()

export const activeScript = (): ActiveScript | undefined => activeScripts.at(-1) ?? activeScriptJobs.getStore()

export function withActiveBase<T>(base: string, run: () => T, element = 0, options = elementOptions(element)): T {
  const script = { base, options }
  activeScripts.push(script)
  try {
    return activeScriptJobs.run(script, run)
  } finally {
    activeScripts.pop()
  }
}

export function runModuleScript(script: ModuleScript): void {
  const R = script.realm
  if (script.errorToRethrow !== null) {
    reportException(R, script.errorToRethrow)
    return
  }
  const record = script.record!
  let evaluation: Promise<void>
  try {
    evaluation = withActiveBase(script.baseURL, () => withIncumbent(R, () => record.evaluate()), 0, script.options)
  } catch (error) {
    reportException(R, error)
    return
  }
  if (record.status === 'errored') {
    evaluation.catch(() => {})
    reportException(R, record.error)
    return
  }
  evaluation.catch((error: unknown) => reportException(R, error))
}

async function importModule(
  R: Realm,
  base: string,
  specifier: string,
  attributes: ImportAttributes,
  options: FetchOptions,
  referrer: string | undefined,
): Promise<vm.Module> {
  const type = moduleType(attributes)
  if (type === null || Object.keys(attributes).some((key) => key !== 'type')) {
    throw new R.intrinsics.TypeError('Unsupported import attributes.')
  }
  const url = resolveSpecifier(R, base, specifier).href
  const script = await fetchSingle(R, url, type, 0, options, referrer)
  const outcome = script === null ? null : await loadGraph(R, script, 0)
  if (outcome === null) {
    throw new R.intrinsics.TypeError(`Failed to fetch dynamically imported module: ${url}`)
  }
  if (outcome !== undefined) {
    throw outcome.error
  }
  await script!.record!.evaluate()
  return script!.record!
}

const dynamicImport =
  (realm: () => Realm, base?: string, element = 0, options = elementOptions(element)) =>
  (specifier: string, _referrer: unknown, attributes: ImportAttributes) =>
    importModule(realm(), base ?? baseURL(realm().document), specifier, attributes, options, base)

export const scriptOptions = (R: Realm, base?: string, element = 0, options?: FetchOptions): vm.RunningCodeOptions =>
  modulesSupported ? { importModuleDynamically: dynamicImport(() => R, base, element, options) } : {}

export const contextOptions = (realm: () => Realm): vm.CreateContextOptions =>
  modulesSupported ? { importModuleDynamically: dynamicImport(realm) } : {}
