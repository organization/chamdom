import vm from 'node:vm'

import { domException } from './errors.ts'
import { type DocumentState, documentState, parseURL } from './impl/document.ts'
import { cePop, cePush } from './impl/custom-elements.ts'
import { getAttributeValue } from './impl/element.ts'
import { fire, reportException } from './impl/events.ts'
import { hooks } from './impl/hooks.ts'
import { mutations } from './impl/mutations.ts'
import { asciiLowercase } from './impl/node.ts'
import { processMutationLog } from './impl/observers.ts'
import { CONNECTED, KIND, NS_HTML, binding, elementLocalName, isXMLDocument, namespaceOf, read } from './native.ts'
import type { Realm } from './realm.ts'
import { wrap } from './wrap.ts'

export type ResourceLoader = (url: string) => string | null

const JAVASCRIPT_TYPES = new Set([
  '',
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
  ignoreDestructiveWrites: number
}

const sessions = new WeakMap<DocumentState, ParserSession>()

const isClassicScript = (id: number): boolean => {
  const type = getAttributeValue(id, 'type')
  const language = getAttributeValue(id, 'language')
  const essence = type === null ? (language === null || language === '' ? '' : `text/${language}`) : type.trim()
  return JAVASCRIPT_TYPES.has(asciiLowercase(essence)) && getAttributeValue(id, 'nomodule') === null
}

export function runScript(R: Realm, code: string, filename: string): void {
  if (R.context === undefined) {
    throw new Error('chamdom: scripts run only in isolated windows')
  }
  try {
    vm.runInContext(code, R.context, { filename })
  } catch (error) {
    reportException(R, error)
  }
}

function executeScript(R: Realm, document: number, script: number, session: ParserSession | undefined): void {
  const state = documentState(document)
  const source = getAttributeValue(script, 'src')
  let code: string | null
  let filename: string
  if (source !== null) {
    const url = parseURL(document, source)
    code = url === null || R.loadResource === undefined ? null : R.loadResource(url.href)
    if (code === null) {
      fire(R, wrap(script)!, 'error')
      return
    }
    filename = url!.href
  } else {
    filename = `${state.url}#script`
    code = binding.textContent(script) ?? ''
  }
  const previous = state.currentScript
  state.currentScript = script
  if (source !== null && session !== undefined) {
    session.ignoreDestructiveWrites++
  }
  runScript(R, code, filename)
  if (source !== null && session !== undefined) {
    session.ignoreDestructiveWrites--
  }
  state.currentScript = previous
  if (source !== null) {
    fire(R, wrap(script)!, 'load')
  }
}

function prepareScript(R: Realm, document: number, script: number, session: ParserSession): void {
  if (
    !R.runScripts ||
    (read(script, KIND) & CONNECTED) === 0 ||
    namespaceOf(script) !== NS_HTML ||
    elementLocalName(script) !== 'script'
  ) {
    return
  }
  if (!isClassicScript(script)) {
    return
  }
  if (getAttributeValue(script, 'src') === null) {
    executeScript(R, document, script, session)
  } else if (getAttributeValue(script, 'async') !== null) {
    session.async.push(script)
  } else if (getAttributeValue(script, 'defer') !== null) {
    session.deferred.push(script)
  } else {
    session.pending = script
  }
}

function runParser(R: Realm, document: number, session: ParserSession, writtenOnly: boolean): number {
  for (;;) {
    if (session.pending !== 0) {
      if (session.nesting > 0) {
        return 0
      }
      const script = session.pending
      session.pending = 0
      session.nesting++
      executeScript(R, document, script, session)
      session.nesting--
      continue
    }
    cePush()
    const step = binding.parserStep(document, writtenOnly)
    processMutationLog()
    hooks.afterMutation(R)
    // ponytail: rescans the document for declarative shadow roots after every script, O(nodes × scripts)
    hooks.registerParsedShadowRoots(document)
    cePop()
    if (step <= 0) {
      return step
    }
    session.nesting++
    prepareScript(R, document, step, session)
    session.nesting--
  }
}

function finishParsing(R: Realm, document: number, session: ParserSession): void {
  const state = documentState(document)
  state.readyState = 'interactive'
  fire(R, wrap(document)!, 'readystatechange')
  for (const script of session.deferred) {
    executeScript(R, document, script, session)
  }
  sessions.delete(state)
  fire(R, wrap(document)!, 'DOMContentLoaded', { bubbles: true })
  for (const script of session.async) {
    hooks.setTimeout(R, () => executeScript(R, document, script, session), 0)
  }
  hooks.setTimeout(
    R,
    () => {
      state.readyState = 'complete'
      fire(R, wrap(document)!, 'readystatechange')
      if (R.window !== undefined && R.document === document) {
        fire(R, R.global, 'load', {}, undefined, true)
        if (R.frame !== undefined) {
          fire(R.frame.parent, wrap(R.frame.element)!, 'load')
        }
      }
    },
    0,
  )
}

export function startParser(document: number, html: string): void {
  binding.openParser(document, true)
  binding.parserAppend(document, html)
  binding.closeParser(document)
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
    ignoreDestructiveWrites: 0,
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
  const state = documentState(document)
  const current = sessions.get(state)
  if (current !== undefined && current.nesting > 0 && binding.hasParser(document)) {
    return
  }
  binding.abortParser(document)
  mutations.replaceAll(R, 0, document)
  binding.openParser(document, R.runScripts)
  sessions.set(state, {
    nesting: 0,
    pending: 0,
    deferred: [],
    async: [],
    scriptCreated: true,
    ignoreDestructiveWrites: 0,
  })
  state.readyState = 'loading'
}

export function documentWrite(R: Realm, document: number, text: string): void {
  if (isXMLDocument(document)) {
    throw domException(R, 'InvalidStateError', 'XML documents do not support document.write().')
  }
  const state = documentState(document)
  let session = sessions.get(state)
  if (!hasInsertionPoint(document, session)) {
    if (session !== undefined && session.ignoreDestructiveWrites > 0) {
      return
    }
    documentOpen(R, document)
    session = sessions.get(state)!
  }
  binding.parserWrite(document, text)
  if (session!.pending === 0) {
    runParser(R, document, session!, true)
  }
}

export function documentClose(R: Realm, document: number): void {
  if (isXMLDocument(document)) {
    throw domException(R, 'InvalidStateError', 'XML documents cannot be closed.')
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
