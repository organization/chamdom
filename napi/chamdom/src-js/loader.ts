import vm from 'node:vm'

import { documentState, parseURL } from './impl/document.ts'
import { getAttributeValue } from './impl/element.ts'
import { fire, reportException } from './impl/events.ts'
import { asciiLowercase } from './impl/node.ts'
import { forEachDescendant } from './impl/tree.ts'
import { ELEMENT_NODE, NS_HTML, binding, elementLocalName, namespaceOf, nodeType } from './native.ts'
import type { Realm } from './realm.ts'
import { wrap } from './wrap.ts'

export type ScriptLoader = (url: string) => string | null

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

// HACK: scripts run after the whole document is parsed; html5ever's script pause is not wired yet.
export function loadDocument(R: Realm, loader: ScriptLoader | undefined): void {
  const document = R.document
  const state = documentState(document)
  state.readyState = 'loading'
  const scripts: number[] = []
  forEachDescendant(document, (id) => {
    if (nodeType(id) === ELEMENT_NODE && namespaceOf(id) === NS_HTML && elementLocalName(id) === 'script') {
      scripts.push(id)
    }
  })
  for (const script of scripts) {
    if (!isClassicScript(script)) {
      continue
    }
    const source = getAttributeValue(script, 'src')
    let code: string | null
    let filename: string
    if (source !== null) {
      const url = parseURL(document, source)
      if (url === null || loader === undefined) {
        continue
      }
      filename = url.href
      code = loader(url.href)
      if (code === null) {
        fire(R, wrap(script)!, 'error')
        continue
      }
    } else {
      filename = `${state.url}#script`
      code = binding.textContent(script) ?? ''
    }
    state.currentScript = script
    runScript(R, code, filename)
    state.currentScript = 0
    if (source !== null) {
      fire(R, wrap(script)!, 'load')
    }
  }
  state.readyState = 'interactive'
  fire(R, wrap(document)!, 'readystatechange')
  fire(R, wrap(document)!, 'DOMContentLoaded', { bubbles: true })
  setTimeout(() => {
    state.readyState = 'complete'
    fire(R, wrap(document)!, 'readystatechange')
    if (R.window !== undefined) {
      fire(R, R.global, 'load', {}, undefined, true)
    }
  }, 0)
}
