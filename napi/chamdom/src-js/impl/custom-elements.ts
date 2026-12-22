import { END, IFACE } from '../generated/ids';
import { check, domException, typeError } from '../errors';
import {
  NamespaceCode,
  NodeField,
  NodeFlag,
  NodeType,
  binding,
  elementLocalName,
  isHTMLElement,
  namespaceOf,
  read,
  touchAttributes,
  write,
} from '../native';
import { NodeImpl, StateImpl } from '../objects';
import { Platform, create, realmsByPrototype } from '../platform';
import {
  elementInterfaces,
  nodeId,
  ownerDocumentOf,
  realmOfNode,
  registerWrapper,
  resolveDocumentRealm,
  wrap,
} from '../wrap';
import { onRealmReleased } from './release';
import { attributeList, getAttributeValue } from './element';
import { callbackRealm, reportException } from './events';
import { formOwner, isDisabled } from './forms';
import { hooks } from './hooks';
import { htmlInterface, isValidCustomElementName } from './html-elements';
import { enableMutationLog } from './observers';
import { noteStateChange } from './states';
import { bumpAttributeVersion, firstChildOf, following, isShadowRootId, kindOf, parentOf } from './tree';
import { constructObject, isCallable, isObject } from '../schemas';
import type { AnyConstructor, Callable } from '../types/common';
import type {
  CustomElementCallback as Callback,
  CustomElementDefinition as Definition,
  CustomElementRegistry as Registry,
  CustomElementRegistryState as RegistryState,
  CustomElementState as ElementState,
} from '../types/dom';
import type { Realm } from '../types/realm';

export class CustomElementRegistryImpl extends StateImpl<RegistryState> {}

export const ALREADY_CONSTRUCTED = Symbol('already constructed');

interface CustomElementRealmData {
  elementStates: Map<number, ElementState>;
  registries: Map<number, CustomElementRegistryImpl>;
  nodeRegistries: Map<number, Registry | null>;
  documentRegistries: Map<number, Registry | null>;
}

const realmData = new WeakMap<Realm, CustomElementRealmData>();

onRealmReleased((R) => realmData.delete(R));

const dataOf = (R: Realm): CustomElementRealmData => {
  let data = realmData.get(R);
  if (data === undefined) {
    data = {
      elementStates: new Map(),
      registries: new Map(),
      nodeRegistries: new Map(),
      documentRegistries: new Map(),
    };
    realmData.set(R, data);
  }
  return data;
};

const peekDocData = (document: number): CustomElementRealmData | undefined => {
  const R = resolveDocumentRealm(document);
  return R === undefined ? undefined : realmData.get(R);
};

const docData = (document: number): CustomElementRealmData | undefined => {
  const R = resolveDocumentRealm(document);
  return R === undefined ? undefined : dataOf(R);
};

const peekNodeData = (id: number): CustomElementRealmData | undefined => peekDocData(ownerDocumentOf(id));
const nodeData = (id: number): CustomElementRealmData | undefined => docData(ownerDocumentOf(id));

const activeConstructors = new Map<AnyConstructor, Registry | null>();
let registriesInUse = false;
const formAssociated = new Map<number, { form: number; disabled: boolean }>();
const formAttributed = new Set<number>();
const formAssociatedDirty = new Set<number>();
const reactionsStack: (number[] | null)[] = [];
const backupQueue: number[] = [];
let backupHead = 0;
let processingBackup = false;
let anyDefinitions = false;

export const hasCustomElements = (): boolean => anyDefinitions || registriesInUse;

const isConnected = (id: number): boolean => (read(id, NodeField.KIND) & NodeFlag.CONNECTED) !== 0;

const elementState = (id: number): ElementState => {
  const states = nodeData(id)?.elementStates;
  let state = states?.get(id);
  if (state === undefined) {
    const undefinedState = (read(id, NodeField.KIND) & NodeFlag.NOT_DEFINED) !== 0;
    state = {
      state: undefinedState ? 'undefined' : 'uncustomized',
      definition: null,
      is: undefinedState && namespaceOf(id) === NamespaceCode.HTML ? binding.getAttributeNs(id, null, 'is') : null,
      reactions: [],
      reactionHead: 0,
    };
    states?.set(id, state);
  }
  return state;
};

const setDefined = (id: number, defined: boolean): void => {
  const kind = read(id, NodeField.KIND);
  write(id, NodeField.KIND, defined ? kind & ~NodeFlag.NOT_DEFINED : kind | NodeFlag.NOT_DEFINED);
  touchAttributes();
};

export const isCustom = (id: number): boolean =>
  anyDefinitions && peekNodeData(id)?.elementStates.get(id)?.state === 'custom';

export const registryFor = (R: Realm): CustomElementRegistryImpl => {
  const data = dataOf(R);
  let registry = data.registries.get(R.document);
  if (registry === undefined) {
    registry = Platform.unwrap(
      create(R, IFACE.CustomElementRegistry, CustomElementRegistryImpl, [newRegistryState(R, R.document)]),
    ) as CustomElementRegistryImpl;
    data.registries.set(R.document, registry);
  }
  return registry;
};

const newRegistryState = (R: Realm, document: number): RegistryState => ({
  realm: R,
  document,
  scoped: document === 0,
  documents: new Set(),
  definitions: [],
  byName: new Map(),
  byConstructor: new Map(),
  running: false,
  whenDefined: new Map(),
});

const registryState = (self: Platform): RegistryState => StateImpl.state(self as CustomElementRegistryImpl);

export const isScoped = (registry: Registry | null): boolean => registry !== null && registryState(registry).scoped;

const isGlobal = (registry: Registry | null): boolean => registry !== null && !registryState(registry).scoped;

const effectiveGlobal = (registry: Registry | null): Registry | null => (isGlobal(registry) ? registry : null);

export const useRegistries = (): void => {
  if (!registriesInUse) {
    registriesInUse = true;
    enableMutationLog();
  }
};

export const documentRegistry = (document: number): Registry | null => {
  const data = peekDocData(document);
  const explicit = data?.documentRegistries.get(document);
  if (explicit !== undefined) {
    return explicit;
  }
  const existing = data?.registries.get(document);
  if (existing !== undefined) {
    return existing;
  }
  const R = resolveDocumentRealm(document);
  return R !== undefined && R.document === document ? registryFor(R) : null;
};

const registryWith = (id: number, document: Registry | null): Registry | null => {
  const data = peekNodeData(id);
  const explicit = data?.nodeRegistries.get(id);
  if (explicit !== undefined) {
    return explicit;
  }
  const kind = read(id, NodeField.KIND);
  if ((kind & NodeFlag.INHERIT_REGISTRY) !== 0) {
    const parent = parentOf(id);
    const registry = parent === 0 ? null : lookUpRegistry(parent);
    nodeData(id)?.nodeRegistries.set(id, registry);
    return registry;
  }
  return (kind & NodeFlag.NULL_REGISTRY) !== 0 ? null : document;
};

export const registryOf = (id: number): Registry | null => registryWith(id, documentRegistry(ownerDocumentOf(id)));

const setRegistry = (id: number, registry: Registry | null): void => {
  const kind = read(id, NodeField.KIND);
  const implicit = (kind & NodeFlag.NULL_REGISTRY) !== 0 ? null : documentRegistry(ownerDocumentOf(id));
  const map = nodeData(id)?.nodeRegistries;
  if (map === undefined) {
    return;
  }
  if ((kind & NodeFlag.INHERIT_REGISTRY) === 0 && registry === implicit) {
    map.delete(id);
  } else {
    map.set(id, registry);
    useRegistries();
  }
};

export const lookUpRegistry = (id: number): Registry | null => {
  const kind = kindOf(id);
  if (kind === NodeType.ELEMENT || isShadowRootId(id)) {
    return registryOf(id);
  }
  return kind === NodeType.DOCUMENT ? documentRegistry(id) : null;
};

const keepsNullRegistry = (root: number): boolean => (read(root, NodeField.KIND) & NodeFlag.NULL_REGISTRY) !== 0;

const lookUp = (
  registry: Registry | null,
  namespaceHTML: boolean,
  localName: string,
  is: string | null,
): Definition | null => {
  if (!namespaceHTML || !anyDefinitions || registry === null) {
    return null;
  }
  const byName = registryState(registry).byName;
  const direct = byName.get(localName);
  if (direct !== undefined && direct.localName === localName) {
    return direct;
  }
  if (is !== null) {
    const customized = byName.get(is);
    if (customized !== undefined && customized.localName === localName) {
      return customized;
    }
  }
  return null;
};

const markupInsertionCounters = new Map<number, number>();

export const throwsOnDynamicMarkupInsertion = (document: number): boolean =>
  (markupInsertionCounters.get(document) ?? 0) > 0;

export const cePush = (): void => {
  reactionsStack.push(null);
};

export const cePop = (parsing = 0): void => {
  const queue = reactionsStack.pop();
  if (queue !== null && queue !== undefined) {
    invokeReactions(queue, parsing);
  }
};

const enqueueElement = (id: number): void => {
  if (reactionsStack.length === 0) {
    backupQueue.push(id);
    if (processingBackup) {
      return;
    }
    processingBackup = true;
    queueMicrotask(() => {
      invokeReactions(backupQueue);
      processingBackup = false;
    });
    return;
  }
  const top = reactionsStack.length - 1;
  (reactionsStack[top] ??= []).push(id);
};

const enqueueCallback = (id: number, name: string, args: unknown[]): void => {
  const state = elementState(id);
  const definition = state.definition;
  if (definition === null) {
    return;
  }
  let callback = definition.callbacks[name] ?? null;
  if (name === 'connectedMoveCallback' && callback === null) {
    const disconnected = definition.callbacks.disconnectedCallback;
    const connected = definition.callbacks.connectedCallback;
    if (disconnected === null && connected === null) {
      return;
    }
    callback = function (this: unknown) {
      if (disconnected !== null) {
        Reflect.apply(disconnected, this, []);
      }
      if (connected !== null) {
        Reflect.apply(connected, this, []);
      }
    };
  }
  if (callback === null) {
    return;
  }
  if (name === 'attributeChangedCallback' && !definition.observedSet.has(args[0] as string)) {
    return;
  }
  state.reactions.push({ type: 'callback', name, callback, args });
  enqueueElement(id);
};

const enqueueUpgrade = (id: number, definition: Definition): void => {
  elementState(id).reactions.push({ type: 'upgrade', definition });
  enqueueElement(id);
};

const invokeReactions = (queue: number[], parsing = 0): void => {
  const processElement = (id: number): void => {
    const state = elementState(id);
    while (state.reactionHead < state.reactions.length) {
      const reaction = state.reactions[state.reactionHead++];
      const counted = parsing !== 0 && (reaction.type === 'upgrade' || reaction.name === 'attributeChangedCallback');
      if (counted) {
        markupInsertionCounters.set(parsing, (markupInsertionCounters.get(parsing) ?? 0) + 1);
      }
      try {
        if (reaction.type === 'upgrade') {
          upgrade(reaction.definition, id);
        } else {
          Reflect.apply(reaction.callback, wrap(id), reaction.args);
        }
      } catch (error) {
        reportException(
          reaction.type === 'upgrade'
            ? (callbackRealm(reaction.definition.constructor) ?? reaction.definition.registry.realm)
            : (callbackRealm(reaction.callback) ?? realmOfNode(id)),
          error,
        );
      } finally {
        if (counted) {
          markupInsertionCounters.set(parsing, markupInsertionCounters.get(parsing)! - 1);
        }
      }
    }
    if (state.reactionHead === state.reactions.length && state.reactions.length > 0) {
      state.reactions.length = 0;
      state.reactionHead = 0;
    }
  };

  if (queue === backupQueue) {
    while (backupHead < backupQueue.length) {
      processElement(backupQueue[backupHead++]);
    }
    if (backupHead === backupQueue.length && backupQueue.length > 0) {
      backupQueue.length = 0;
      backupHead = 0;
    }
    return;
  }
  for (let i = 0; i < queue.length; i++) {
    processElement(queue[i]);
  }
  queue.length = 0;
};

const upgrade = (definition: Definition, id: number): void => {
  const state = elementState(id);
  if (state.state !== 'undefined' && state.state !== 'uncustomized') {
    return;
  }
  state.definition = definition;
  state.state = 'failed';
  for (const attribute of attributeList(id)) {
    enqueueCallback(id, 'attributeChangedCallback', [attribute.localName, null, attribute.value, attribute.namespace]);
  }
  if (isConnected(id)) {
    enqueueCallback(id, 'connectedCallback', []);
  }
  definition.constructionStack.push(id);
  const restore = activate(definition.constructor, registryOf(id));
  try {
    if (definition.disableShadow && hooks.shadowRootOf(id) !== 0) {
      throw domException(
        definition.registry.realm,
        'NotSupportedError',
        'The element has a shadow root but its definition disables shadow roots.',
      );
    }
    state.state = 'precustomized';
    const result: unknown = Reflect.construct(definition.constructor, []);
    if (result !== wrap(id)) {
      throw typeError(
        definition.registry.realm,
        'The custom element constructor did not produce the element being upgraded.',
      );
    }
  } catch (error) {
    state.definition = null;
    state.reactions.length = 0;
    throw error;
  } finally {
    restore();
    definition.constructionStack.pop();
  }
  state.state = 'custom';
  setDefined(id, true);
  if (definition.formAssociated) {
    enableMutationLog();
    formAssociated.set(id, { form: 0, disabled: false });
    if (getAttributeValue(id, 'form') !== null) {
      formAttributed.add(id);
    }
    const form = formOwner(id);
    const disabled = isDisabled(id);
    formAssociated.set(id, { form, disabled });
    bumpAttributeVersion();
    noteStateChange();
    if (form !== 0) {
      enqueueCallback(id, 'formAssociatedCallback', [wrap(form)]);
    }
    if (disabled) {
      enqueueCallback(id, 'formDisabledCallback', [true]);
    }
  }
};

const markFormAssociated = (root: number): boolean => {
  let found = false;
  for (let id = root; id !== 0; id = following(id, root)) {
    if (formAssociated.has(id)) {
      formAssociatedDirty.add(id);
      found = true;
    }
  }
  return found;
};

export const formAssociatedTreeChanged = (node: number, parent: number): void => {
  if (formAssociated.size === 0) {
    return;
  }
  if (markFormAssociated(node)) {
    noteStateChange();
  }
  for (const id of formAttributed) {
    formAssociatedDirty.add(id);
  }
  if (parent !== 0 && isHTMLElement(node) && elementLocalName(node) === 'legend' && markFormAssociated(parent)) {
    noteStateChange();
  }
};

export const syncFormAssociated = (): void => {
  for (const id of formAssociatedDirty) {
    formAssociatedDirty.delete(id);
    const last = formAssociated.get(id);
    if (last === undefined) {
      continue;
    }
    const form = formOwner(id);
    if (form !== last.form) {
      last.form = form;
      enqueueCallback(id, 'formAssociatedCallback', [form === 0 ? null : wrap(form)]);
    }
    const disabled = isDisabled(id);
    if (disabled !== last.disabled) {
      last.disabled = disabled;
      noteStateChange();
      enqueueCallback(id, 'formDisabledCallback', [disabled]);
    }
  }
};

export const enqueueFormReset = (id: number): void => enqueueCallback(id, 'formResetCallback', []);

const activate = (constructor: AnyConstructor, registry: Registry | null): (() => void) => {
  const previous = activeConstructors.get(constructor);
  activeConstructors.set(constructor, registry);
  return () => {
    if (previous === undefined || previous === null) {
      activeConstructors.delete(constructor);
    } else {
      activeConstructors.set(constructor, previous);
    }
  };
};

export const tryUpgrade = (id: number): void => {
  if (!anyDefinitions || kindOf(id) !== NodeType.ELEMENT) {
    return;
  }
  const existing = peekNodeData(id)?.elementStates.get(id);
  const is =
    existing !== undefined
      ? existing.is
      : (read(id, NodeField.KIND) & NodeFlag.NOT_DEFINED) !== 0 && namespaceOf(id) === NamespaceCode.HTML
        ? binding.getAttributeNs(id, null, 'is')
        : null;
  const definition = lookUp(registryOf(id), namespaceOf(id) === NamespaceCode.HTML, elementLocalName(id), is);
  if (definition !== null) {
    enqueueUpgrade(id, definition);
  }
};

export const cloned = (source: number, copy: number, deep: boolean, fallback: Registry | null = null): void => {
  if (kindOf(source) === NodeType.DOCUMENT && isScoped(documentRegistry(source))) {
    docData(copy)?.documentRegistries.set(copy, documentRegistry(source));
  }
  if (!anyDefinitions && !registriesInUse) {
    return;
  }
  const documentGlobal = effectiveGlobal(documentRegistry(ownerDocumentOf(copy)));
  for (
    let a = source, b = copy;
    a !== 0 && b !== 0;
    a = deep ? following(a, source) : 0, b = deep ? following(b, copy) : 0
  ) {
    if (kindOf(b) !== NodeType.ELEMENT) {
      continue;
    }
    let registry = registryOf(a) ?? fallback;
    if (isGlobal(registry)) {
      registry = documentGlobal;
    }
    setRegistry(b, registry);
    const shadow = hooks.shadowRootOf(a);
    const shadowCopy = shadow === 0 ? 0 : hooks.shadowRootOf(b);
    if (shadowCopy !== 0) {
      hooks.trackShadowRoot(shadowCopy);
      const shadowRegistry = registryOf(shadow);
      write(
        shadowCopy,
        NodeField.KIND,
        (read(shadowCopy, NodeField.KIND) & ~NodeFlag.NULL_REGISTRY) |
          (read(shadow, NodeField.KIND) & NodeFlag.NULL_REGISTRY),
      );
      setRegistry(shadowCopy, isGlobal(shadowRegistry) ? documentGlobal : shadowRegistry);
      cloned(shadow, shadowCopy, true);
    }
    if (namespaceOf(b) !== NamespaceCode.HTML) {
      continue;
    }
    const is = peekNodeData(a)?.elementStates.get(a)?.is ?? elementState(a).is;
    const definition = lookUp(registry, true, elementLocalName(b), is);
    const state = elementState(b);
    state.is = is;
    if (definition !== null) {
      state.state = 'undefined';
      setDefined(b, false);
      enqueueUpgrade(b, definition);
    }
  }
};

const shadowIncludingInclusiveDescendants = function* (node: number): Generator<number> {
  const shadows = hooks.anyShadowRoots();
  for (let id = node; id !== 0; id = following(id, node)) {
    yield id;
    const shadow = shadows && kindOf(id) === NodeType.ELEMENT ? hooks.shadowRootOf(id) : 0;
    if (shadow !== 0) {
      yield* shadowIncludingInclusiveDescendants(shadow);
    }
  }
};

export const parsed = (root: number): void => {
  if (!anyDefinitions) {
    return;
  }
  for (const id of shadowIncludingInclusiveDescendants(root)) {
    if (id !== root) {
      tryUpgrade(id);
    }
  }
};

export const connected = (node: number): void => {
  if ((!anyDefinitions && !registriesInUse) || !isConnected(node)) {
    return;
  }
  for (const id of shadowIncludingInclusiveDescendants(node)) {
    if (registriesInUse && (kindOf(id) === NodeType.ELEMENT || isShadowRootId(id))) {
      const registry = registryOf(id);
      if (isScoped(registry)) {
        registryState(registry!).documents.add(ownerDocumentOf(id));
      }
    }
    if (kindOf(id) !== NodeType.ELEMENT) {
      continue;
    }
    if (isCustom(id)) {
      enqueueCallback(id, 'connectedCallback', []);
    } else {
      tryUpgrade(id);
    }
  }
};

export const disconnected = (node: number): void => {
  if (!anyDefinitions) {
    return;
  }
  for (const id of shadowIncludingInclusiveDescendants(node)) {
    if (kindOf(id) === NodeType.ELEMENT && isCustom(id)) {
      enqueueCallback(id, 'disconnectedCallback', []);
    }
  }
};

export const moved = (node: number): void => {
  if (!anyDefinitions || !isConnected(node)) {
    return;
  }
  for (const id of shadowIncludingInclusiveDescendants(node)) {
    if (kindOf(id) === NodeType.ELEMENT && isCustom(id)) {
      enqueueCallback(id, 'connectedMoveCallback', []);
    }
  }
};

const adoptRegistry = (id: number, root: number, oldRegistry: Registry | null, newRegistry: Registry | null): void => {
  const current = registryWith(id, oldRegistry);
  if (isShadowRootId(id)) {
    setRegistry(
      id,
      (current === null && !keepsNullRegistry(id)) || isGlobal(current) ? effectiveGlobal(newRegistry) : current,
    );
    return;
  }
  if (isScoped(current)) {
    setRegistry(id, current);
    return;
  }
  const parent = id === root ? 0 : parentOf(id);
  const fromDocument =
    current !== null || parent === 0 || (kindOf(parent) === NodeType.DOCUMENT_FRAGMENT && !isShadowRootId(parent));
  setRegistry(id, effectiveGlobal(fromDocument ? newRegistry : lookUpRegistry(parent)));
};

export const migrateRealmData = (node: number, oldDocument: number): void => {
  if (!anyDefinitions && !registriesInUse) {
    return;
  }
  const oldData = peekDocData(oldDocument);
  if (oldData === undefined || (oldData.elementStates.size === 0 && oldData.nodeRegistries.size === 0)) {
    return;
  }
  const newData = docData(ownerDocumentOf(node));
  if (newData === undefined || newData === oldData) {
    return;
  }
  for (const id of shadowIncludingInclusiveDescendants(node)) {
    const state = oldData.elementStates.get(id);
    if (state !== undefined) {
      oldData.elementStates.delete(id);
      newData.elementStates.set(id, state);
    }
    if (oldData.nodeRegistries.has(id)) {
      const registry = oldData.nodeRegistries.get(id)!;
      oldData.nodeRegistries.delete(id);
      newData.nodeRegistries.set(id, registry);
    }
  }
};

export const adopted = (node: number, oldDocument: number): void => {
  if (!anyDefinitions && !registriesInUse) {
    return;
  }
  const newDocument = ownerDocumentOf(node);
  const oldRegistry = documentRegistry(oldDocument);
  const newRegistry = documentRegistry(newDocument);
  for (const id of shadowIncludingInclusiveDescendants(node)) {
    if (registriesInUse && (kindOf(id) === NodeType.ELEMENT || isShadowRootId(id))) {
      adoptRegistry(id, node, oldRegistry, newRegistry);
    }
    if (kindOf(id) === NodeType.ELEMENT && isCustom(id)) {
      enqueueCallback(id, 'adoptedCallback', [wrap(oldDocument), wrap(newDocument)]);
    }
  }
};

export const attributeChanged = (
  id: number,
  localName: string,
  namespace: string | null,
  oldValue: string | null,
  value: string | null,
): void => {
  if (isCustom(id)) {
    enqueueCallback(id, 'attributeChangedCallback', [localName, oldValue, value, namespace]);
  }
  if (formAssociated.size === 0 || namespace !== null) {
    return;
  }
  if (localName === 'form' && formAssociated.has(id)) {
    if (value === null) {
      formAttributed.delete(id);
    } else {
      formAttributed.add(id);
    }
    formAssociatedDirty.add(id);
  } else if (localName === 'id') {
    for (const face of formAttributed) {
      formAssociatedDirty.add(face);
    }
  } else if (localName === 'disabled') {
    markFormAssociated(id);
  }
  syncFormAssociated();
};

export const createElement = (
  R: Realm,
  document: number,
  localName: string,
  is: string | null,
  synchronous: boolean,
  created = 0,
  registry = documentRegistry(document),
): object => {
  const definition = lookUp(registry, true, localName, is);
  if (definition !== null && definition.name === definition.localName && synchronous) {
    const prefix = created === 0 ? null : binding.prefix(created);
    const restore = activate(definition.constructor, registry);
    try {
      const result = Reflect.construct(definition.constructor, []) as object;
      const id = nodeId(result);
      if (id === 0 || !isHTMLElementObject(result)) {
        throw typeError(R, 'The custom element constructor did not return an HTMLElement.');
      }
      if (
        binding.attributes(id).length > 0 ||
        firstChildOf(id) !== 0 ||
        parentOf(id) !== 0 ||
        ownerDocumentOf(id) !== document ||
        elementLocalName(id) !== localName
      ) {
        throw domException(R, 'NotSupportedError', 'The custom element constructor produced an invalid element.');
      }
      if (prefix !== null) {
        binding.setPrefix(id, prefix);
      }
      setRegistry(id, registry);
      return result;
    } catch (error) {
      reportException(callbackRealm(definition.constructor) ?? R, error);
      const id = created || check(R, binding.createElement(document, localName));
      const state = elementState(id);
      state.state = 'failed';
      elementInterfaces.set(id, IFACE.HTMLUnknownElement);
      setRegistry(id, registry);
      return wrap(id)!;
    } finally {
      restore();
    }
  }
  const id = created || check(R, binding.createElement(document, localName));
  setRegistry(id, registry);
  if (is !== null) {
    const state = elementState(id);
    state.is = is;
    state.state = 'undefined';
    setDefined(id, false);
    binding.setIsValue(id, is);
  }
  if (definition !== null) {
    if (synchronous) {
      try {
        upgrade(definition, id);
      } catch (error) {
        reportException(callbackRealm(definition.constructor) ?? R, error);
      }
    } else {
      enqueueUpgrade(id, definition);
    }
  }
  return wrap(id)!;
};

export const elementCreated = (R: Realm, id: number, is: string | null, registry: Registry | null): object => {
  if (namespaceOf(id) === NamespaceCode.HTML) {
    return createElement(R, ownerDocumentOf(id), elementLocalName(id), is, true, id, registry);
  }
  setRegistry(id, registry);
  return wrap(id)!;
};

export const creationOptions = (R: Realm, document: number, options: unknown): [Registry | null, string | null] => {
  let registry = documentRegistry(document);
  let is: string | null = null;
  if (typeof options === 'object' && options !== null) {
    const dictionary = options as { is?: string; customElementRegistry?: Registry | null };
    is = dictionary.is ?? null;
    if ('customElementRegistry' in dictionary) {
      if (is !== null) {
        throw domException(R, 'NotSupportedError', 'The is and customElementRegistry options cannot both be used.');
      }
      registry = dictionary.customElementRegistry ?? null;
    }
  }
  if (isGlobal(registry) && registry !== documentRegistry(document)) {
    throw domException(R, 'NotSupportedError', "The registry is not this document's global registry.");
  }
  return [registry, is];
};

const isHTMLElementObject = (value: object): boolean => {
  const target = Platform.unwrap(value);
  if (target === null) {
    return false;
  }
  const iface = Platform.iface(target);
  return (
    iface >= IFACE.HTMLElement &&
    iface < END[IFACE.HTMLElement] &&
    namespaceOf(NodeImpl.id(target as NodeImpl)) === NamespaceCode.HTML
  );
};

export const htmlConstructor = (R: Realm, newTarget: AnyConstructor, iface: number): object => {
  if (newTarget === (R.classes[iface] ?? R.ensureClass(iface))) {
    throw typeError(R, 'Illegal constructor');
  }
  const registry = activeConstructors.has(newTarget)
    ? activeConstructors.get(newTarget)!
    : documentRegistry(R.document);
  const definition = registry === null ? undefined : registryState(registry).byConstructor.get(newTarget);
  if (definition === undefined) {
    throw typeError(R, 'Illegal constructor');
  }
  let isValue: string | null = null;
  if (definition.localName === definition.name) {
    if (iface !== IFACE.HTMLElement) {
      throw typeError(R, 'Illegal constructor: autonomous custom elements must extend HTMLElement.');
    }
  } else {
    if (htmlInterface(definition.localName) !== iface) {
      throw typeError(R, `Illegal constructor: ${definition.localName} does not use this interface.`);
    }
    isValue = definition.name;
  }
  let prototype = R.intrinsics.Reflect.get(newTarget, 'prototype') as unknown;
  if (!isObject(prototype)) {
    const fallback = Object.getPrototypeOf(Reflect.construct(Object, [], newTarget)) as object;
    const owner = realmsByPrototype.get(fallback) ?? R;
    prototype = (owner.classes[iface] ?? owner.ensureClass(iface)).prototype;
  }
  if (definition.constructionStack.length === 0) {
    const id = check(R, binding.createElement(R.document, definition.localName));
    setRegistry(id, registry);
    const object = create(R, iface, NodeImpl, [id]);
    Object.setPrototypeOf(object, prototype as object);
    registerWrapper(id, object);
    const state = elementState(id);
    state.state = 'custom';
    state.definition = definition;
    state.is = isValue;
    setDefined(id, true);
    if (definition.formAssociated) {
      enableMutationLog();
      formAssociated.set(id, { form: 0, disabled: false });
    }
    if (isValue !== null) {
      binding.setIsValue(id, isValue);
    }
    return object;
  }
  const entry = definition.constructionStack[definition.constructionStack.length - 1];
  if (entry === ALREADY_CONSTRUCTED) {
    throw typeError(R, 'This element has already been constructed.');
  }
  const object = wrap(entry)!;
  Object.setPrototypeOf(object, prototype as object);
  definition.constructionStack[definition.constructionStack.length - 1] = ALREADY_CONSTRUCTED;
  return object;
};

const isConstructor = (value: unknown): value is AnyConstructor => {
  if (!isCallable(value)) {
    return false;
  }
  const probe: Callable = new Proxy<Callable>(value, {
    construct(): object {
      return probe;
    },
  });
  try {
    constructObject(probe);
    return true;
  } catch {
    return false;
  }
};

const asFunction = (R: Realm, value: unknown, name: string): Callable | null => {
  if (value === undefined) {
    return null;
  }
  if (!isCallable(value)) {
    throw typeError(R, `${name} is not a function.`);
  }
  return value;
};

const toStrings = (R: Realm, value: unknown, name: string): string[] => {
  if (value === undefined) {
    return [];
  }
  if (
    typeof value !== 'object' ||
    value === null ||
    typeof (value as Iterable<unknown>)[Symbol.iterator] !== 'function'
  ) {
    throw typeError(R, `${name} is not iterable.`);
  }
  return R.intrinsics.Array.from(value as Iterable<unknown>, (item) => `${item as string}`);
};

const upgradeWithin = (
  self: Registry,
  document: number,
  definition: Definition,
  localName: string,
  name = localName,
): void => {
  for (const id of shadowIncludingInclusiveDescendants(document)) {
    if (
      kindOf(id) !== NodeType.ELEMENT ||
      namespaceOf(id) !== NamespaceCode.HTML ||
      elementLocalName(id) !== localName
    ) {
      continue;
    }
    if ((name !== localName && elementState(id).is !== name) || registryOf(id) !== self) {
      continue;
    }
    enqueueUpgrade(id, definition);
  }
};

export const CustomElementRegistry = {
  construct(R: Realm, newTarget: AnyConstructor): object {
    useRegistries();
    return create(R, IFACE.CustomElementRegistry, CustomElementRegistryImpl, [newRegistryState(R, 0)], newTarget);
  },
  define(R: Realm, self: Platform, name: string, constructor: AnyConstructor, options: { extends?: string }): void {
    const registry = registryState(self);
    if (!isConstructor(constructor)) {
      throw typeError(R, 'The constructor is not a constructor.');
    }
    if (!isValidCustomElementName(name)) {
      throw domException(R, 'SyntaxError', `'${name}' is not a valid custom element name.`);
    }
    if (registry.byName.has(name)) {
      throw domException(R, 'NotSupportedError', `'${name}' has already been defined as a custom element.`);
    }
    if (registry.byConstructor.has(constructor)) {
      throw domException(R, 'NotSupportedError', 'This constructor has already been used with this registry.');
    }
    let localName = name;
    const extendsName = options.extends ?? null;
    if (extendsName !== null) {
      if (registry.scoped) {
        throw domException(R, 'NotSupportedError', 'A scoped registry cannot define customized built-in elements.');
      }
      if (isValidCustomElementName(extendsName)) {
        throw domException(R, 'NotSupportedError', `'${extendsName}' is a custom element name and cannot be extended.`);
      }
      if (htmlInterface(extendsName) === IFACE.HTMLUnknownElement) {
        throw domException(R, 'NotSupportedError', `'${extendsName}' is not an HTML element.`);
      }
      localName = extendsName;
    }
    if (registry.running) {
      throw domException(R, 'NotSupportedError', 'Another custom element definition is running.');
    }
    registry.running = true;
    const callbacks: Record<string, Callback> = {
      connectedCallback: null,
      disconnectedCallback: null,
      connectedMoveCallback: null,
      adoptedCallback: null,
      attributeChangedCallback: null,
    };
    let observedAttributes: string[] = [];
    let disabledFeatures: string[] = [];
    let formAssociated = false;
    try {
      const prototype = R.intrinsics.Reflect.get(constructor, 'prototype') as unknown;
      if (!isObject(prototype)) {
        throw typeError(R, "The constructor's prototype is not an object.");
      }
      for (const callbackName of Object.keys(callbacks)) {
        callbacks[callbackName] = asFunction(R, R.intrinsics.Reflect.get(prototype, callbackName), callbackName);
      }
      if (callbacks.attributeChangedCallback !== null) {
        observedAttributes = toStrings(
          R,
          R.intrinsics.Reflect.get(constructor, 'observedAttributes'),
          'observedAttributes',
        );
      }
      disabledFeatures = toStrings(R, R.intrinsics.Reflect.get(constructor, 'disabledFeatures'), 'disabledFeatures');
      formAssociated = Boolean(R.intrinsics.Reflect.get(constructor, 'formAssociated'));
      if (formAssociated) {
        for (const callbackName of [
          'formAssociatedCallback',
          'formResetCallback',
          'formDisabledCallback',
          'formStateRestoreCallback',
        ]) {
          callbacks[callbackName] = asFunction(R, R.intrinsics.Reflect.get(prototype, callbackName), callbackName);
        }
      }
    } finally {
      registry.running = false;
    }
    const definition: Definition = {
      name,
      localName,
      constructor,
      observedAttributes,
      observedSet: new Set(observedAttributes),
      callbacks,
      constructionStack: [],
      formAssociated,
      disableInternals: disabledFeatures.includes('internals'),
      disableShadow: disabledFeatures.includes('shadow'),
      registry,
    };
    registry.definitions.push(definition);
    registry.byName.set(name, definition);
    registry.byConstructor.set(constructor, definition);
    anyDefinitions = true;
    enableMutationLog();
    if (registry.scoped) {
      for (const document of registry.documents) {
        upgradeWithin(self as Registry, document, definition, localName);
      }
    } else {
      upgradeWithin(self as Registry, registry.document, definition, localName, name);
    }
    const pending = registry.whenDefined.get(name);
    if (pending !== undefined) {
      pending.resolve(constructor);
      registry.whenDefined.delete(name);
    }
  },
  get(_: Realm, self: Platform, name: string): AnyConstructor | undefined {
    return registryState(self).byName.get(name)?.constructor;
  },
  getName(_: Realm, self: Platform, constructor: AnyConstructor): string | null {
    return registryState(self).byConstructor.get(constructor)?.name ?? null;
  },
  whenDefined(R: Realm, self: Platform, name: string): Promise<unknown> {
    if (!isValidCustomElementName(name)) {
      return R.intrinsics.Promise.reject(
        domException(R, 'SyntaxError', `'${name}' is not a valid custom element name.`),
      );
    }
    const registry = registryState(self);
    const definition = registry.byName.get(name);
    if (definition !== undefined) {
      return R.intrinsics.Promise.resolve(definition.constructor);
    }
    let pending = registry.whenDefined.get(name);
    if (pending === undefined) {
      let resolve!: (value: unknown) => void;
      const promise = new R.intrinsics.Promise((fulfill) => {
        resolve = fulfill;
      });
      pending = { promise, resolve };
      registry.whenDefined.set(name, pending);
    }
    return pending.promise;
  },
  upgrade(_: Realm, self: Platform, root: object): void {
    for (const id of shadowIncludingInclusiveDescendants(nodeId(root))) {
      if (kindOf(id) === NodeType.ELEMENT && registryOf(id) === self) {
        tryUpgrade(id);
      }
    }
  },
  initialize(R: Realm, self: Platform, root: object): void {
    const id = nodeId(root);
    const registry = registryState(self);
    const isDocument = kindOf(id) === NodeType.DOCUMENT;
    if (!registry.scoped && (isDocument || documentRegistry(ownerDocumentOf(id)) !== self)) {
      throw domException(R, 'NotSupportedError', 'A global registry can only initialize nodes of its own document.');
    }
    if (isDocument && documentRegistry(id) === null) {
      docData(id)?.documentRegistries.set(id, self as Registry);
      useRegistries();
    } else if (isShadowRootId(id) && registryOf(id) === null) {
      setRegistry(id, self as Registry);
    }
    if (registry.scoped) {
      registry.documents.add(ownerDocumentOf(id));
    }
    for (let node = id; node !== 0; node = following(node, id)) {
      if (kindOf(node) !== NodeType.ELEMENT) {
        continue;
      }
      if (registryOf(node) === null) {
        setRegistry(node, self as Registry);
      }
      if (registryOf(node) === self) {
        tryUpgrade(node);
      }
    }
  },
};

export const forgetNodes = (ids: Uint32Array, realms?: ReadonlySet<Realm>): void => {
  if (formAssociated.size > 0 || formAttributed.size > 0 || formAssociatedDirty.size > 0) {
    for (const id of ids) {
      formAssociated.delete(id);
      formAttributed.delete(id);
      formAssociatedDirty.delete(id);
    }
  }
  if (realms === undefined || realms.size === 0) {
    return;
  }
  for (const R of realms) {
    const data = realmData.get(R);
    if (
      data === undefined ||
      (data.elementStates.size === 0 &&
        data.nodeRegistries.size === 0 &&
        data.documentRegistries.size === 0 &&
        data.registries.size === 0)
    ) {
      continue;
    }
    for (const id of ids) {
      data.elementStates.delete(id);
      data.nodeRegistries.delete(id);
      data.documentRegistries.delete(id);
      data.registries.delete(id);
    }
  }
};

export const internalsError = (id: number): string | null => {
  const state = elementState(id);
  if (state.is !== null) {
    return 'Customized built-in elements cannot attach internals.';
  }
  const definition = lookUp(registryOf(id), namespaceOf(id) === NamespaceCode.HTML, elementLocalName(id), null);
  if (definition === null) {
    return 'The element is not a custom element.';
  }
  if (definition.disableInternals) {
    return 'The custom element definition disables internals.';
  }
  if (state.state !== 'precustomized' && state.state !== 'custom') {
    return 'The custom element has not been constructed yet.';
  }
  return null;
};

export const isPrecustomizedOrCustom = (id: number): boolean => {
  const state = peekNodeData(id)?.elementStates.get(id)?.state;
  return state === 'precustomized' || state === 'custom';
};

export const formAssociatedCustomElements = (): Iterable<number> => formAssociated.keys();

export const isFormAssociatedCustomElement = (id: number): boolean =>
  peekNodeData(id)?.elementStates.get(id)?.definition?.formAssociated === true;

export const isCustomFormAssociated = (id: number): boolean => formAssociated.has(id) && isCustom(id);

export const registryAttributeRoots = (id: number): number[] => {
  const roots: number[] = [];
  if (!registriesInUse || !hooks.anyShadowRoots()) {
    return roots;
  }
  for (const node of shadowIncludingInclusiveDescendants(id)) {
    if (node === id || !isShadowRootId(node)) {
      continue;
    }
    const document = documentRegistry(ownerDocumentOf(node));
    const shadow = registryOf(node);
    if ((document !== null || shadow !== null) && !(isGlobal(document) && isGlobal(shadow))) {
      roots.push(node);
    }
  }
  return roots;
};

export const attachShadowRegistry = (
  R: Realm,
  host: number,
  init: { customElementRegistry?: Registry | null },
): ((root: number) => void) => {
  const document = documentRegistry(ownerDocumentOf(host));
  const registry = 'customElementRegistry' in init ? (init.customElementRegistry ?? null) : document;
  if (isGlobal(registry) && registry !== document) {
    throw domException(R, 'NotSupportedError', "The registry is not this document's global registry.");
  }
  const is = peekNodeData(host)?.elementStates.get(host)?.is ?? null;
  const definition =
    is === null && !isValidCustomElementName(elementLocalName(host))
      ? null
      : lookUp(registryOf(host), namespaceOf(host) === NamespaceCode.HTML, elementLocalName(host), is);
  if (definition?.disableShadow === true) {
    throw domException(R, 'NotSupportedError', 'The custom element definition disables shadow roots.');
  }
  return (root) => setRegistry(root, registry);
};

export const inheritParsedRegistry = (parent: number): void => {
  if (registriesInUse && peekNodeData(parent)?.nodeRegistries.has(parent) === true) {
    write(parent, NodeField.KIND, read(parent, NodeField.KIND) | NodeFlag.INHERIT_REGISTRY);
  }
};

export const parsedWithRegistry = (root: number, registry: Registry | null): void => {
  if (!registriesInUse) {
    return;
  }
  for (let id = following(root, root); id !== 0; id = following(id, root)) {
    if (
      kindOf(id) === NodeType.ELEMENT &&
      (read(id, NodeField.KIND) & (NodeFlag.NULL_REGISTRY | NodeFlag.INHERIT_REGISTRY)) === 0
    ) {
      setRegistry(id, registry);
    }
  }
};

export const fragmentRegistry = (context: number): Registry | null => {
  if (kindOf(context) === NodeType.ELEMENT) {
    return namespaceOf(context) === NamespaceCode.HTML && elementLocalName(context) === 'template'
      ? null
      : registryOf(context);
  }
  return lookUpRegistry(context);
};

const nodeOf = (self: Platform): number => NodeImpl.id(self as NodeImpl);

export const registryImplementations = {
  Element: { get_customElementRegistry: (_: Realm, self: Platform) => registryOf(nodeOf(self)) },
  Document: { get_customElementRegistry: (_: Realm, self: Platform) => documentRegistry(nodeOf(self)) },
  ShadowRoot: { get_customElementRegistry: (_: Realm, self: Platform) => registryOf(nodeOf(self)) },
};
