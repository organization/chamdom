import { NodeField, NodeFlag, NodeType, binding, elementLocalName, isHTMLElement, read, treeVersion } from '../native';
import { ownerDocumentOf } from '../wrap';
import { documentState } from './document';
import { getAttributeValue } from './element';
import { isModal, modalVersion } from './dialog';
import { activeElements, focusVersion, focusedElement } from './focus';
import { formStatesVersion, labeledControl } from './forms';
import { stateBits } from './validation';
import { contentEditable } from './html';
import { isMediaElement, mediaFlags } from './embedded';
import { formAssociatedCustomElements } from './custom-elements';
import { hooks } from './hooks';
import { syncMutationLog } from './observers';
import { onNodesFreed } from './release';
import { fullscreenElements, isFullscreen } from './fullscreen';
import { flatParent as flatTreeParent, isPopoverOpen, showingPopovers } from './popover';
import { inTopLayer } from './top-layer';
import { interestParticipants, isInterestSource, isInterestTarget } from './interest';
import { firstChildOf, forEachDescendant, isShadowRootId, kindOf, parentOf, parentOrHost, rootOf } from './tree';
import { isPickerOpen, selectPickerOf, syncSelectPickers } from './picker';
import type { Synced } from '../types/css';
import type { SyncCache } from '../types/html/forms';

const ElementState = {
  ACTIVE: 1,
  FOCUS: 2,
  HOVER: 4,
  URL_TARGET: 256,
  FULLSCREEN: 2 ** 9,
  READ_ONLY: 8388608,
  READ_WRITE: 16777216,
  FOCUS_RING: 1073741824,
  FOCUS_WITHIN: 2147483648,
  MODAL: 2 ** 40,
  POPOVER_OPEN: 2 ** 47,
  OPEN: 2 ** 49,
} as const;

const ExtendedState = {
  PAUSED: 2n ** 52n,
  SEEKING: 2n ** 53n,
  BUFFERING: 2n ** 54n,
  STALLED: 2n ** 55n,
  MUTED: 2n ** 56n,
  INTEREST_SOURCE: 2n ** 62n,
  INTEREST_TARGET: 2n ** 63n,
} as const;
const SELECTOR = 'input,select,textarea,button,form,fieldset,option,optgroup,dialog,progress,audio,video';
const STATEFUL = `${SELECTOR},[contenteditable],link,style`;
const CONTENT_STATES = new Set(['datalist', 'fieldset', 'optgroup', 'option', 'select', 'style', 'textarea']);

export const STATE_ATTRIBUTES = new Set([
  'checked',
  'contenteditable',
  'dir',
  'disabled',
  'form',
  'hidden',
  'id',
  'inert',
  'list',
  'max',
  'maxlength',
  'min',
  'minlength',
  'multiple',
  'muted',
  'name',
  'novalidate',
  'open',
  'pattern',
  'placeholder',
  'popover',
  'readonly',
  'required',
  'selected',
  'size',
  'step',
  'switch',
  'type',
  'value',
]);

let stateChanges = 0;
let treeChanges = 0;
let checkingTree = false;

const mediaBits = (id: number): bigint => {
  const { paused, seeking, buffering, stalled, muted } = mediaFlags(id);
  return (
    (paused ? ExtendedState.PAUSED : 0n) +
    (seeking ? ExtendedState.SEEKING : 0n) +
    (buffering ? ExtendedState.BUFFERING : 0n) +
    (stalled ? ExtendedState.STALLED : 0n) +
    (muted ? ExtendedState.MUTED : 0n)
  );
};

export const noteAttribute = (localName: string): void => {
  if (STATE_ATTRIBUTES.has(localName)) {
    stateChanges++;
  }
};

export const noteStateChange = (): void => {
  stateChanges++;
};

const STATEFUL_TAGS = new Set([
  'input',
  'select',
  'textarea',
  'button',
  'form',
  'fieldset',
  'option',
  'optgroup',
  'dialog',
  'progress',
  'audio',
  'video',
  'link',
  'style',
]);

let lastRoot = 0;
let lastTree = -1;
let lastChanges = -1;
let lastForms = -1;
let lastFocus = -1;
let lastModal = -1;

export const hasStateSync = (): boolean => checkingTree && synced.size > 0;

const changesStates = (node: number, parent: number): boolean => {
  if (
    kindOf(node) === NodeType.ELEMENT &&
    (STATEFUL_TAGS.has(elementLocalName(node)) ||
      getAttributeValue(node, 'contenteditable') !== null ||
      (firstChildOf(node) !== 0 && binding.querySelector(node, STATEFUL) > 0))
  ) {
    return true;
  }
  if (parent === 0) {
    return false;
  }
  for (let ancestor = parent; ancestor !== 0; ancestor = parentOf(ancestor)) {
    if (
      kindOf(ancestor) === NodeType.ELEMENT &&
      ((isHTMLElement(ancestor) && CONTENT_STATES.has(elementLocalName(ancestor))) ||
        getAttributeValue(ancestor, 'contenteditable') !== null)
    ) {
      return true;
    }
  }
  return hooks.designMode(ownerDocumentOf(parent));
};

export const noteTreeChange = (node: number, parent: number): void => {
  if (!checkingTree) {
    return;
  }
  if (synced.size === 0) {
    checkingTree = false;
    syncMutationLog();
    return;
  }
  const nodeLive = (read(node, NodeField.KIND) & NodeFlag.CONNECTED) !== 0 || synced.has(rootOf(node));
  const parentLive =
    parent !== 0 && ((read(parent, NodeField.KIND) & NodeFlag.CONNECTED) !== 0 || synced.has(rootOf(parent)));
  if (!nodeLive && !parentLive) {
    return;
  }
  if (changesStates(node, parent)) {
    treeChanges++;
    checkingTree = false;
    syncMutationLog();
  }
};

const synced = new Map<number, Synced>();

const current = (previous: Synced | undefined): boolean =>
  previous !== undefined &&
  previous.tree === treeVersion() &&
  previous.changes === stateChanges &&
  previous.forms === formStatesVersion() &&
  previous.focus === focusVersion() &&
  previous.modal === modalVersion();

export const targetElement = (document: number, url: string): number => {
  const hash = url.indexOf('#');
  if (hash < 0 || hash === url.length - 1) {
    return 0;
  }
  let fragment = url.slice(hash + 1);
  try {
    fragment = decodeURIComponent(fragment);
  } catch {}
  return binding.elementById(document, fragment) ?? 0;
};

const stateTargets = (root: number, designMode: boolean): Set<number> => {
  if (designMode) {
    return new Set(binding.querySelectorAll(root, '*') ?? []);
  }
  const targets = new Set<number>();
  const addDescendants = (host: number): void =>
    forEachDescendant(host, (id) => {
      if (kindOf(id) === NodeType.ELEMENT) {
        targets.add(id);
      }
    });
  if (kindOf(root) === NodeType.ELEMENT && getAttributeValue(root, 'contenteditable') !== null) {
    addDescendants(root);
  } else {
    for (const host of binding.querySelectorAll(root, '[contenteditable]') ?? []) {
      if (!targets.has(host)) {
        targets.add(host);
        addDescendants(host);
      }
    }
  }
  if (kindOf(root) === NodeType.ELEMENT) {
    targets.add(root);
  }
  for (const id of binding.querySelectorAll(root, SELECTOR) ?? []) {
    targets.add(id);
  }
  for (const id of formAssociatedCustomElements()) {
    if (rootOf(id) === root) {
      targets.add(id);
    }
  }
  return targets;
};

const editability = (): ((id: number) => boolean) => {
  const known = new Map<number, boolean>();
  return (id) => {
    const path: number[] = [];
    let editable: boolean | undefined;
    for (let current = id; current !== 0 && kindOf(current) === NodeType.ELEMENT; current = parentOf(current)) {
      editable = known.get(current);
      if (editable !== undefined) {
        break;
      }
      path.push(current);
      editable = contentEditable(current);
      if (editable !== undefined) {
        break;
      }
    }
    editable ??= hooks.designMode(ownerDocumentOf(id));
    for (const node of path) {
      known.set(node, editable);
    }
    return editable;
  };
};

let focusTargets = new Set<number>();
let popoverTargets = new Set<number>();
let interestTargets = new Set<number>();
let pointedTargets = new Set<number>();
let fullscreenTargets = new Set<number>();
const pointed = { hover: new Map<number, number>(), active: new Map<number, number>() };

onNodesFreed((ids) => {
  if (synced.size === 0 && pointed.hover.size === 0 && pointed.active.size === 0) {
    return;
  }
  const freed = new Set(Array.from(ids));
  if (freed.has(lastRoot)) {
    lastRoot = 0;
  }
  for (const id of freed) {
    synced.delete(id);
  }
  if (synced.size === 0 && checkingTree) {
    checkingTree = false;
    syncMutationLog();
  }
  for (const targets of [
    ...Array.from(synced.values(), (entry) => entry.targets),
    focusTargets,
    popoverTargets,
    interestTargets,
    pointedTargets,
    fullscreenTargets,
  ]) {
    for (const id of freed) {
      targets.delete(id);
    }
  }
  for (const entry of synced.values()) {
    if (freed.has(entry.target)) {
      entry.target = 0;
    }
  }
  for (const map of [pointed.hover, pointed.active]) {
    for (const [document, node] of map) {
      if (freed.has(document) || freed.has(node)) {
        map.delete(document);
      }
    }
  }
});

export const setPointedElement = (kind: 'hover' | 'active', document: number, node: number): void => {
  const map = pointed[kind];
  if ((map.get(document) ?? 0) === node) {
    return;
  }
  if (node === 0) {
    map.delete(document);
  } else {
    map.set(document, node);
  }
  stateChanges++;
};

const pointedChain = (node: number): Set<number> => {
  const chain = new Set<number>();
  for (let current = node; current !== 0; current = flatTreeParent(current)) {
    if (kindOf(current) === NodeType.ELEMENT) {
      chain.add(current);
      if (elementLocalName(current) === 'label') {
        const control = labeledControl(current);
        if (control !== 0) {
          chain.add(control);
        }
      }
    }
    if (inTopLayer(current)) {
      break;
    }
  }
  return chain;
};

let syncEpoch = 1;

export const isSyncCurrent = (tree: number): number =>
  !hooks.anyShadowRoots() &&
  lastRoot !== 0 &&
  lastTree === tree &&
  lastChanges === stateChanges &&
  lastForms === formStatesVersion() &&
  lastFocus === focusVersion() &&
  lastModal === modalVersion()
    ? syncEpoch
    : 0;

export const syncStates = (context: number): void => {
  const root =
    (read(context, NodeField.KIND) & NodeFlag.CONNECTED) !== 0 && !hooks.anyShadowRoots()
      ? ownerDocumentOf(context)
      : rootOf(context);
  const tree = treeVersion();
  const forms = formStatesVersion();
  const focus = focusVersion();
  const modal = modalVersion();
  if (
    root === lastRoot &&
    lastTree === tree &&
    lastChanges === stateChanges &&
    lastForms === forms &&
    lastFocus === focus &&
    lastModal === modal
  ) {
    return;
  }
  const previous = synced.get(root);
  if (current(previous)) {
    if (lastRoot !== root) {
      syncEpoch++;
    }
    lastRoot = root;
    lastTree = tree;
    lastChanges = stateChanges;
    lastForms = forms;
    lastFocus = focus;
    lastModal = modal;
    return;
  }
  const rescan =
    previous === undefined ||
    previous.treeChanges !== treeChanges ||
    previous.changes !== stateChanges ||
    previous.forms !== formStatesVersion() ||
    previous.focus !== focusVersion() ||
    previous.modal !== modalVersion();
  if (rescan) {
    syncSelectPickers(root);
  }
  const document = ownerDocumentOf(root);
  const url = documentState(document).url;
  const focused = focusedElement(document);
  if (
    !rescan &&
    previous !== undefined &&
    previous.target === 0 &&
    !url.includes('#') &&
    focused === 0 &&
    focusTargets.size === 0 &&
    popoverTargets.size === 0 &&
    interestTargets.size === 0 &&
    pointedTargets.size === 0 &&
    fullscreenTargets.size === 0 &&
    pointed.hover.size === 0 &&
    pointed.active.size === 0 &&
    activeElements().size === 0 &&
    showingPopovers().length === 0 &&
    interestParticipants().length === 0 &&
    fullscreenElements().length === 0
  ) {
    previous.tree = tree;
    if (lastRoot !== root) {
      syncEpoch++;
    }
    lastRoot = root;
    lastTree = tree;
    lastChanges = stateChanges;
    lastForms = forms;
    lastFocus = focus;
    lastModal = modal;
    return;
  }
  const designMode = hooks.designMode(document);
  const focusHosts = new Set<number>();
  for (let top = focused === 0 ? 0 : rootOf(focused); top !== 0 && isShadowRootId(top);) {
    const host = hooks.shadowHost(top);
    focusHosts.add(host);
    top = rootOf(host);
  }
  const chain = new Set<number>();
  for (let node = focused; node !== 0; node = parentOrHost(node)) {
    chain.add(node);
    if (inTopLayer(node)) {
      break;
    }
  }
  const targets = rescan ? stateTargets(root, designMode) : new Set<number>();
  const isEditingHost = editability();
  const active = activeElements();
  for (const id of [...focusTargets, ...chain, ...focusHosts, ...active]) {
    targets.add(id);
  }
  focusTargets = new Set([...chain, ...focusHosts, ...active]);
  for (const id of popoverTargets) {
    targets.add(id);
  }
  popoverTargets = new Set(showingPopovers());
  for (const id of popoverTargets) {
    targets.add(id);
  }
  for (const id of interestTargets) {
    targets.add(id);
  }
  interestTargets = new Set(interestParticipants());
  for (const id of interestTargets) {
    targets.add(id);
  }
  for (const id of fullscreenTargets) {
    targets.add(id);
  }
  const hoverChain = pointedChain(pointed.hover.get(document) ?? 0);
  const activeChain = pointedChain(pointed.active.get(document) ?? 0);
  for (const id of pointedTargets) {
    targets.add(id);
  }
  pointedTargets = new Set([...hoverChain, ...activeChain]);
  for (const id of pointedTargets) {
    targets.add(id);
  }
  fullscreenTargets = new Set(fullscreenElements());
  for (const id of fullscreenTargets) {
    targets.add(id);
  }
  const target = targetElement(document, url);
  if (target !== 0) {
    targets.add(target);
  }
  const updated = rescan ? new Set(targets) : previous.targets;
  if (rescan) {
    for (const id of previous?.targets ?? []) {
      targets.add(id);
    }
  } else if (previous.target !== 0) {
    targets.add(previous.target);
  }
  const syncCache: SyncCache = {
    defaultSubmitters: new Map(),
    radioChecked: new Map(),
    settledSelects: new Set(),
  };
  for (const id of targets) {
    if (kindOf(id) !== NodeType.ELEMENT) {
      continue;
    }
    let bits = stateBits(id, syncCache);
    const readWrite = Math.floor(bits / ElementState.READ_WRITE) % 2 === 1;
    const control = elementLocalName(id) === 'input' || elementLocalName(id) === 'textarea';
    if (!readWrite && !control && isEditingHost(id)) {
      bits += ElementState.READ_WRITE - ElementState.READ_ONLY;
    }
    if (chain.has(id)) {
      bits += ElementState.FOCUS_WITHIN;
    }
    if (id === target) {
      bits += ElementState.URL_TARGET;
    }
    if (isModal(id) || isFullscreen(id)) {
      bits += ElementState.MODAL;
    }
    if (isPopoverOpen(id)) {
      bits += ElementState.POPOVER_OPEN;
    }
    if (isPickerOpen(id)) {
      bits += ElementState.OPEN;
    }
    if (isFullscreen(id)) {
      bits += ElementState.FULLSCREEN;
    }
    if (hoverChain.has(id)) {
      bits += ElementState.HOVER;
    }
    if (active.has(id) || activeChain.has(id)) {
      bits += ElementState.ACTIVE;
    }
    if (id === focused || focusHosts.has(id)) {
      bits += ElementState.FOCUS;
    }
    if (
      id === focused &&
      (documentState(document).focusVisible ||
        readWrite ||
        isEditingHost(id) ||
        (elementLocalName(id) === 'select' && selectPickerOf(id) === 0))
    ) {
      bits += ElementState.FOCUS_RING;
    }
    binding.setElementState(
      id,
      BigInt(bits) +
        (isMediaElement(id) ? mediaBits(id) : 0n) +
        (isInterestSource(id) ? ExtendedState.INTEREST_SOURCE : 0n) +
        (isInterestTarget(id) ? ExtendedState.INTEREST_TARGET : 0n),
    );
  }
  if (synced.size > 1024) {
    synced.clear();
  }
  checkingTree = true;
  const syncedTree = treeVersion();
  const syncedForms = formStatesVersion();
  const syncedFocus = focusVersion();
  const syncedModal = modalVersion();
  synced.set(root, {
    tree: syncedTree,
    treeChanges,
    target,
    changes: stateChanges,
    forms: syncedForms,
    focus: syncedFocus,
    modal: syncedModal,
    targets: updated,
  });
  if (lastRoot !== root) {
    syncEpoch++;
  }
  lastRoot = root;
  lastTree = syncedTree;
  lastChanges = stateChanges;
  lastForms = syncedForms;
  lastFocus = syncedFocus;
  lastModal = syncedModal;
  syncMutationLog();
};
