import { typeError } from '../errors';
import { NamespaceCode, NodeField, NodeFlag, elementLocalName, namespaceOf, read } from '../native';
import type { Platform } from '../platform';
import { documentRealms, ownerDocumentOf, realmOfNode, wrap } from '../wrap';
import { documentState } from './document';
import { fire } from './events';
import { hooks } from './hooks';
import { idOfSelf } from './node';
import { hidePopoversForTopLayer, isShowing } from './popover';
import { scheduleRendering } from './rendering';
import { retarget } from './shadow';
import { noteStateChange } from './states';
import { isShadowRootId, rootOf } from './tree';
import { consumeUserActivation, hasTransientActivation } from './window';
import { addToTopLayer, removeFromTopLayer, topLayerOf, topLayers } from './top-layer';
import type { Realm } from '../types/realm';

const fullscreenFlags = new Set<number>();
const iframeFullscreen = new Set<number>();
const pendingEvents = new Map<number, [string, number][]>();

const connected = (id: number): boolean => (read(id, NodeField.KIND) & NodeFlag.CONNECTED) !== 0;

const fullyActive = (document: number): boolean => documentState(document).browsingContext;

const listOf = (document: number): number[] => topLayerOf(document).filter((id) => fullscreenFlags.has(id));

export const fullscreenElementOf = (document: number): number => listOf(document).at(-1) ?? 0;

export const isFullscreen = (id: number): boolean => listOf(ownerDocumentOf(id)).includes(id);

export const fullscreenElements = (): number[] => [...fullscreenFlags];

const containerOf = (document: number): number => {
  const R = documentRealms[document];
  return R !== undefined && R.document === document && R.frame !== undefined ? R.frame.element : 0;
};

const queueEvent = (R: Realm, document: number, type: string, element: number): void => {
  const pending = pendingEvents.get(document) ?? [];
  pending.push([type, element]);
  pendingEvents.set(document, pending);
  scheduleRendering(R);
};

const readyCheck = (id: number): boolean => connected(id) && !isShowing(id);

const fullscreenWithin = (R: Realm, element: number): void => {
  hidePopoversForTopLayer(R, element);
  fullscreenFlags.add(element);
  addToTopLayer(element);
  noteStateChange();
};

const unfullscreenElement = (element: number): void => {
  fullscreenFlags.delete(element);
  iframeFullscreen.delete(element);
  removeFromTopLayer(element);
  noteStateChange();
};

const unfullscreenDocument = (document: number): void => {
  for (const element of listOf(document)) {
    unfullscreenElement(element);
  }
};

const documentsToUnfullscreen = (document: number): number[] => {
  const documents = [document];
  for (;;) {
    const last = documents[documents.length - 1];
    if (listOf(last).length !== 1) {
      break;
    }
    const container = containerOf(last);
    if (container === 0 || iframeFullscreen.has(container)) {
      break;
    }
    documents.push(ownerDocumentOf(container));
  }
  return documents;
};

const descendantDocuments = (document: number): number[] => {
  const R = documentRealms[document];
  if (R === undefined || R.document !== document) {
    return [];
  }
  return R.children.flatMap((child) => [child.document, ...descendantDocuments(child.document)]);
};

export const topLevelDocument = (document: number): number => {
  for (let container = containerOf(document); container !== 0; container = containerOf(document)) {
    document = ownerDocumentOf(container);
  }
  return document;
};

const exitFullscreen = (R: Realm, document: number, settle?: (error?: Error) => void): void => {
  if (!fullyActive(document) || fullscreenElementOf(document) === 0) {
    settle?.(typeError(R, 'The document is not in fullscreen.'));
    return;
  }
  let resize = false;
  const top = topLevelDocument(document);
  if (documentsToUnfullscreen(document).includes(top) && listOf(top).length === 1) {
    document = top;
    resize = true;
  }
  const element = fullscreenElementOf(document);
  if (!connected(element)) {
    queueEvent(R, document, 'fullscreenchange', element);
    unfullscreenElement(element);
  }
  hooks.setTimeout(
    R,
    () => {
      if (fullscreenElementOf(document) !== 0) {
        for (const exitDocument of documentsToUnfullscreen(document)) {
          queueEvent(R, exitDocument, 'fullscreenchange', fullscreenElementOf(exitDocument));
          if (resize) {
            unfullscreenDocument(exitDocument);
          } else {
            unfullscreenElement(fullscreenElementOf(exitDocument));
          }
        }
        for (const descendant of descendantDocuments(document).reverse()) {
          if (fullscreenElementOf(descendant) !== 0) {
            queueEvent(R, descendant, 'fullscreenchange', fullscreenElementOf(descendant));
            unfullscreenDocument(descendant);
          }
        }
      }
      settle?.(undefined);
    },
    0,
  );
};

export const fullyExitFullscreen = (R: Realm, document: number): void => {
  const element = fullscreenElementOf(document);
  if (element === 0) {
    return;
  }
  for (const other of listOf(document)) {
    if (other !== element) {
      unfullscreenElement(other);
    }
  }
  exitFullscreen(R, document);
};

export const removeDisconnectedFullscreen = (): void => {
  for (const [document, list] of topLayers()) {
    for (const element of list) {
      if (fullscreenFlags.has(element) && (!connected(element) || ownerDocumentOf(element) !== document)) {
        if (element === fullscreenElementOf(document)) {
          exitFullscreen(realmOfNode(document), document);
        } else {
          unfullscreenElement(element);
        }
      }
    }
  }
};

export const runFullscreenSteps = (R: Realm, document: number): void => {
  const pending = pendingEvents.get(document);
  if (pending === undefined) {
    return;
  }
  pendingEvents.delete(document);
  for (const [type, element] of pending) {
    const target = connected(element) && ownerDocumentOf(element) === document ? element : document;
    fire(R, wrap(target)!, type, { bubbles: true, composed: true });
  }
};

export const forgetFullscreen = (ids: Iterable<number>): void => {
  if (fullscreenFlags.size !== 0 || pendingEvents.size !== 0 || iframeFullscreen.size !== 0) {
    for (const id of ids) {
      fullscreenFlags.delete(id);
      pendingEvents.delete(id);
      iframeFullscreen.delete(id);
    }
  }
};

const canBeFullscreen = (id: number): boolean => {
  const namespace = namespaceOf(id);
  const name = elementLocalName(id);
  return (
    (namespace === NamespaceCode.HTML && name !== 'dialog') ||
    (namespace === NamespaceCode.SVG && name === 'svg') ||
    (namespace === NamespaceCode.MATHML && name === 'math')
  );
};

const requestFullscreen = (R: Realm, self: Platform): Promise<undefined> => {
  const id = idOfSelf(self);
  const document = ownerDocumentOf(id);
  return new R.intrinsics.Promise<undefined>((resolve, reject) => {
    if (!fullyActive(document)) {
      reject(typeError(R, 'The document is not fully active.'));
      return;
    }
    const window = realmOfNode(id);
    const error = !canBeFullscreen(id) || !readyCheck(id) || !hasTransientActivation(window);
    if (!error) {
      consumeUserActivation(window);
    }
    hooks.setTimeout(
      R,
      () => {
        if (error || ownerDocumentOf(id) !== document || !readyCheck(id)) {
          queueEvent(R, document, 'fullscreenerror', id);
          reject(typeError(R, 'The element cannot be shown fullscreen.'));
          return;
        }
        const elements = [id];
        for (
          let container = containerOf(document);
          container !== 0;
          container = containerOf(ownerDocumentOf(container))
        ) {
          elements.push(container);
        }
        for (const element of elements) {
          const elementDocument = ownerDocumentOf(element);
          if (fullscreenElementOf(elementDocument) === element) {
            continue;
          }
          if (element === id && namespaceOf(id) === NamespaceCode.HTML && elementLocalName(id) === 'iframe') {
            iframeFullscreen.add(id);
          }
          fullscreenWithin(realmOfNode(element), element);
          queueEvent(R, elementDocument, 'fullscreenchange', element);
        }
        resolve(undefined);
      },
      0,
    );
  });
};

const fullscreenElement = (self: Platform): object | null => {
  const root = idOfSelf(self);
  if (isShadowRootId(root) && !connected(hooks.shadowHost(root))) {
    return null;
  }
  const element = fullscreenElementOf(ownerDocumentOf(root));
  const candidate = element === 0 ? 0 : retarget(element, root);
  return candidate !== 0 && rootOf(candidate) === root ? wrap(candidate) : null;
};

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
};
