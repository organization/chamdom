import { typeError } from '../errors.ts'
import { CONNECTED, KIND, NS_HTML, NS_MATHML, NS_SVG, elementLocalName, namespaceOf, read } from '../native.ts'
import type { Platform } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { documentRealms, ownerDocumentOf, realmOfNode, wrap } from '../wrap.ts'
import { documentState } from './document.ts'
import { fire } from './events.ts'
import { hooks } from './hooks.ts'
import { idOfSelf } from './node.ts'
import { hidePopoversForTopLayer, isShowing, stampTopLayer } from './popover.ts'
import { scheduleRendering } from './rendering.ts'
import { retarget } from './shadow.ts'
import { noteStateChange } from './states.ts'
import { isShadowRootId, rootOf } from './tree.ts'
import { consumeUserActivation, hasTransientActivation } from './window.ts'

const fullscreenLists = new Map<number, number[]>()
const iframeFullscreen = new Set<number>()
const pendingEvents = new Map<number, [string, number][]>()

const connected = (id: number): boolean => (read(id, KIND) & CONNECTED) !== 0

const fullyActive = (document: number): boolean => documentState(document).browsingContext

const listOf = (document: number): number[] => fullscreenLists.get(document) ?? []

export const fullscreenElementOf = (document: number): number => listOf(document).at(-1) ?? 0

export const isFullscreen = (id: number): boolean => listOf(ownerDocumentOf(id)).includes(id)

export const fullscreenElements = (): number[] => [...fullscreenLists.values()].flat()

function containerOf(document: number): number {
  const R = documentRealms[document]
  return R !== undefined && R.document === document && R.frame !== undefined ? R.frame.element : 0
}

function queueEvent(R: Realm, document: number, type: string, element: number): void {
  const pending = pendingEvents.get(document) ?? []
  pending.push([type, element])
  pendingEvents.set(document, pending)
  scheduleRendering(R)
}

const readyCheck = (id: number): boolean => connected(id) && !isShowing(id)

function fullscreenWithin(R: Realm, document: number, element: number): void {
  hidePopoversForTopLayer(R, element)
  const list = listOf(document).filter((item) => item !== element)
  list.push(element)
  fullscreenLists.set(document, list)
  stampTopLayer(element, true)
  noteStateChange()
}

function unfullscreenElement(element: number): void {
  for (const [document, list] of fullscreenLists) {
    if (list.includes(element)) {
      const rest = list.filter((item) => item !== element)
      if (rest.length === 0) {
        fullscreenLists.delete(document)
      } else {
        fullscreenLists.set(document, rest)
      }
    }
  }
  iframeFullscreen.delete(element)
  stampTopLayer(element, false)
  noteStateChange()
}

function unfullscreenDocument(document: number): void {
  for (const element of listOf(document)) {
    unfullscreenElement(element)
  }
}

function documentsToUnfullscreen(document: number): number[] {
  const documents = [document]
  for (;;) {
    const last = documents[documents.length - 1]
    if (listOf(last).length !== 1) {
      break
    }
    const container = containerOf(last)
    if (container === 0 || iframeFullscreen.has(container)) {
      break
    }
    documents.push(ownerDocumentOf(container))
  }
  return documents
}

function descendantDocuments(document: number): number[] {
  const R = documentRealms[document]
  if (R === undefined || R.document !== document) {
    return []
  }
  return R.children.flatMap((child) => [child.document, ...descendantDocuments(child.document)])
}

export function topLevelDocument(document: number): number {
  for (let container = containerOf(document); container !== 0; container = containerOf(document)) {
    document = ownerDocumentOf(container)
  }
  return document
}

function exitFullscreen(R: Realm, document: number, settle?: (error: unknown) => void): void {
  if (!fullyActive(document) || fullscreenElementOf(document) === 0) {
    settle?.(typeError(R, 'The document is not in fullscreen.'))
    return
  }
  let resize = false
  const top = topLevelDocument(document)
  if (documentsToUnfullscreen(document).includes(top) && listOf(top).length === 1) {
    document = top
    resize = true
  }
  const element = fullscreenElementOf(document)
  if (!connected(element)) {
    queueEvent(R, document, 'fullscreenchange', element)
    unfullscreenElement(element)
  }
  hooks.setTimeout(
    R,
    () => {
      if (fullscreenElementOf(document) !== 0) {
        for (const exitDocument of documentsToUnfullscreen(document)) {
          queueEvent(R, exitDocument, 'fullscreenchange', fullscreenElementOf(exitDocument))
          if (resize) {
            unfullscreenDocument(exitDocument)
          } else {
            unfullscreenElement(fullscreenElementOf(exitDocument))
          }
        }
        for (const descendant of descendantDocuments(document).reverse()) {
          if (fullscreenElementOf(descendant) !== 0) {
            queueEvent(R, descendant, 'fullscreenchange', fullscreenElementOf(descendant))
            unfullscreenDocument(descendant)
          }
        }
      }
      settle?.(undefined)
    },
    0,
  )
}

export function fullyExitFullscreen(R: Realm, document: number): void {
  const element = fullscreenElementOf(document)
  if (element === 0) {
    return
  }
  for (const other of listOf(document)) {
    if (other !== element) {
      unfullscreenElement(other)
    }
  }
  exitFullscreen(R, document)
}

export function removeDisconnectedFullscreen(): void {
  for (const [document, list] of fullscreenLists) {
    for (const element of list) {
      if (!connected(element) || ownerDocumentOf(element) !== document) {
        if (element === fullscreenElementOf(document)) {
          exitFullscreen(realmOfNode(document), document)
        } else {
          unfullscreenElement(element)
        }
      }
    }
  }
}

export function runFullscreenSteps(R: Realm, document: number): void {
  const pending = pendingEvents.get(document)
  if (pending === undefined) {
    return
  }
  pendingEvents.delete(document)
  for (const [type, element] of pending) {
    const target = connected(element) && ownerDocumentOf(element) === document ? element : document
    fire(R, wrap(target)!, type, { bubbles: true, composed: true })
  }
}

export function forgetFullscreen(ids: Iterable<number>): void {
  if (fullscreenLists.size !== 0 || pendingEvents.size !== 0 || iframeFullscreen.size !== 0) {
    for (const id of ids) {
      fullscreenLists.delete(id)
      pendingEvents.delete(id)
      iframeFullscreen.delete(id)
    }
  }
}

function canBeFullscreen(id: number): boolean {
  const namespace = namespaceOf(id)
  const name = elementLocalName(id)
  return (
    (namespace === NS_HTML && name !== 'dialog') ||
    (namespace === NS_SVG && name === 'svg') ||
    (namespace === NS_MATHML && name === 'math')
  )
}

function requestFullscreen(R: Realm, self: Platform): Promise<undefined> {
  const id = idOfSelf(self)
  const document = ownerDocumentOf(id)
  return new R.intrinsics.Promise<undefined>((resolve, reject) => {
    if (!fullyActive(document)) {
      reject(typeError(R, 'The document is not fully active.'))
      return
    }
    const window = realmOfNode(id)
    const error = !canBeFullscreen(id) || !readyCheck(id) || !hasTransientActivation(window)
    if (!error) {
      consumeUserActivation(window)
    }
    hooks.setTimeout(
      R,
      () => {
        if (error || ownerDocumentOf(id) !== document || !readyCheck(id)) {
          queueEvent(R, document, 'fullscreenerror', id)
          reject(typeError(R, 'The element cannot be shown fullscreen.'))
          return
        }
        const elements = [id]
        for (
          let container = containerOf(document);
          container !== 0;
          container = containerOf(ownerDocumentOf(container))
        ) {
          elements.push(container)
        }
        for (const element of elements) {
          const elementDocument = ownerDocumentOf(element)
          if (fullscreenElementOf(elementDocument) === element) {
            continue
          }
          if (element === id && namespaceOf(id) === NS_HTML && elementLocalName(id) === 'iframe') {
            iframeFullscreen.add(id)
          }
          fullscreenWithin(realmOfNode(element), elementDocument, element)
          queueEvent(R, elementDocument, 'fullscreenchange', element)
        }
        resolve(undefined)
      },
      0,
    )
  })
}

function fullscreenElement(self: Platform): object | null {
  const root = idOfSelf(self)
  if (isShadowRootId(root) && !connected(hooks.shadowHost(root))) {
    return null
  }
  const element = fullscreenElementOf(ownerDocumentOf(root))
  const candidate = element === 0 ? 0 : retarget(element, root)
  return candidate !== 0 && rootOf(candidate) === root ? wrap(candidate) : null
}

export const fullscreenImplementations = {
  Element: { requestFullscreen },
  Document: {
    get_fullscreenEnabled: () => true,
    get_fullscreen: (_: Realm, self: Platform) => fullscreenElementOf(idOfSelf(self)) !== 0,
    get_fullscreenElement: (_: Realm, self: Platform) => fullscreenElement(self),
    exitFullscreen: (R: Realm, self: Platform) =>
      new R.intrinsics.Promise<undefined>((resolve, reject) =>
        exitFullscreen(R, idOfSelf(self), (error) => (error === undefined ? resolve(undefined) : reject(error))),
      ),
  },
  ShadowRoot: { get_fullscreenElement: (_: Realm, self: Platform) => fullscreenElement(self) },
}
