import { IFACE } from '../generated/ids';
import { domException } from '../errors';
import { NodeField, NodeFlag, NodeType, binding, elementLocalName, namespaceOf, read } from '../native';
import { nodeId, ownerDocumentOf, realmOfNode, wrap } from '../wrap';
import { createCollection } from './collections';
import { getAttributeValue } from './element';
import { fire } from './events';
import { mutations } from './mutations';
import { enableMutationLog } from './observers';
import {
  bumpAttributeVersion,
  childrenOf,
  currentAttributeVersion,
  firstChildOf,
  following,
  followingSkippingChildren,
  isInclusiveAncestor,
  kindOf,
  parentOf,
  treeVersion,
} from './tree';
import { controlState, isDisabled, isHTML, peekState } from './forms';
import type { Realm } from '../types/realm';

export const optionsOf = (select: number): number[] => {
  const options: number[] = [];
  let node = following(select, select);
  while (node !== 0) {
    if (isHTML(node, 'option')) {
      options.push(node);
    }
    const skip =
      isHTML(node, 'select', 'hr', 'option', 'datalist', 'selectedcontent') ||
      (isHTML(node, 'optgroup') && optgroupBetween(node, select));
    node = skip ? followingSkippingChildren(node, select) : following(node, select);
  }
  return options;
};

export const optgroupBetween = (node: number, select: number): boolean => {
  for (let ancestor = parentOf(node); ancestor !== select && ancestor !== 0; ancestor = parentOf(ancestor)) {
    if (isHTML(ancestor, 'optgroup')) {
      return true;
    }
  }
  return false;
};

export const selectOf = (option: number, optgroups = 0): number => {
  for (let ancestor = parentOf(option); ancestor !== 0; ancestor = parentOf(ancestor)) {
    if (isHTML(ancestor, 'select')) {
      return ancestor;
    }
    if (isHTML(ancestor, 'hr', 'option', 'datalist') || (isHTML(ancestor, 'optgroup') && ++optgroups > 1)) {
      return 0;
    }
  }
  return 0;
};

export const isMultiple = (select: number): boolean => getAttributeValue(select, 'multiple') !== null;

export const displaySize = (select: number): number => {
  const size = getAttributeValue(select, 'size');
  const parsed = size === null ? Number.NaN : Number.parseInt(size, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : isMultiple(select) ? 4 : 1;
};

export const rendersAsDropDown = (select: number): boolean => !isMultiple(select) && displaySize(select) === 1;

export const setSelected = (option: number, selected: boolean): void => {
  if (selected) {
    enableMutationLog();
  }
  const state = controlState(option);
  if (state.selected !== selected || !state.selectedSet) {
    bumpAttributeVersion();
  }
  state.selected = selected;
  state.selectedSet = true;
};

export const optionSelected = (option: number): boolean => {
  const state = peekState(option);
  return state !== undefined && state.selectedSet ? state.selected : getAttributeValue(option, 'selected') !== null;
};

const selectednessKey = (select: number, options: number[]): string =>
  `${isMultiple(select)} ${displaySize(select)} ${options.map((option) => (isDisabled(option) ? -option : option)).join(',')}`;

export const runSelectedness = (select: number, cachedOptions?: number[]): void => {
  const options = cachedOptions ?? optionsOf(select);
  const state = controlState(select);
  state.settled = selectednessKey(select, options);
  if (isMultiple(select)) {
    state.settledTree = treeVersion();
    state.settledAttr = currentAttributeVersion();
    return;
  }
  const selected = options.filter(optionSelected);
  if (selected.length === 0 && displaySize(select) === 1) {
    const first = options.find((option) => !isDisabled(option));
    if (first !== undefined) {
      for (const option of options) {
        setSelected(option, option === first);
      }
    }
  } else if (selected.length > 1) {
    const last = selected[selected.length - 1];
    for (const option of options) {
      setSelected(option, option === last);
    }
  }
  state.settledTree = treeVersion();
  state.settledAttr = currentAttributeVersion();
};

export const settleSelectedness = (select: number): void => {
  const state = peekState(select);
  const tree = treeVersion();
  const attr = currentAttributeVersion();
  if (state !== undefined && state.settledTree === tree && state.settledAttr === attr) {
    return;
  }
  const options = optionsOf(select);
  if (state !== undefined && state.settled === selectednessKey(select, options)) {
    state.settledTree = tree;
    state.settledAttr = attr;
    return;
  }
  runSelectedness(select, options);
};

export const isOptionSelected = (option: number): boolean => {
  const select = selectOf(option);
  if (select !== 0) {
    settleSelectedness(select);
  }
  return optionSelected(option);
};

export const selectOption = (select: number, target: number): void => {
  settleSelectedness(select);
  for (const option of optionsOf(select)) {
    if (option === target) {
      setSelected(option, true);
      controlState(option).dirtySelected = true;
    } else if (!isMultiple(select)) {
      setSelected(option, false);
    }
  }
};

export const optionText = (id: number): string => {
  let text = '';
  for (let node = following(id, id); node !== 0; node = following(node, id)) {
    if (kindOf(node) === NodeType.TEXT) {
      let ancestor = parentOf(node);
      let skip = false;
      while (ancestor !== id && ancestor !== 0) {
        if (isHTML(ancestor, 'script') || (namespaceOf(ancestor) === 2 && elementLocalName(ancestor) === 'script')) {
          skip = true;
          break;
        }
        ancestor = parentOf(ancestor);
      }
      if (!skip) {
        text += binding.data(node);
      }
    }
  }
  return text.replace(/[\t\n\f\r ]+/g, ' ').replace(/^ | $/g, '');
};

export const optionValue = (id: number): string => getAttributeValue(id, 'value') ?? optionText(id);

export const selectValue = (select: number): string => {
  const option = optionsOf(select).find(isOptionSelected);
  return option === undefined ? '' : optionValue(option);
};

export const selectedOptionOf = (select: number): number => {
  return optionsOf(select).find(isOptionSelected) ?? 0;
};

export const selectedIndex = (select: number): number => {
  return optionsOf(select).findIndex(isOptionSelected);
};

const selectedContentSelect = (id: number): number => {
  let select = 0;
  for (let ancestor = parentOf(id); ancestor !== 0; ancestor = parentOf(ancestor)) {
    if (isHTML(ancestor, 'option', 'selectedcontent') || (select !== 0 && isHTML(ancestor, 'select'))) {
      return 0;
    }
    if (isHTML(ancestor, 'select')) {
      select = ancestor;
    }
  }
  return select;
};

const updateSelectedContent = (R: Realm, select: number, selectedContent: number): void => {
  pendingSelectedContents.delete(selectedContent);
  const option = optionsOf(select).find(isOptionSelected);
  if (option === undefined) {
    mutations.replaceAll(R, 0, selectedContent);
    return;
  }
  const fragment = binding.createDocumentFragment(ownerDocumentOf(option));
  for (const child of childrenOf(option)) {
    mutations.append(R, mutations.clone(R, child, true), fragment);
  }
  mutations.replaceAll(R, fragment, selectedContent);
};

const selectedContentsOf = (select: number): number[] =>
  Array.from(binding.querySelectorAll(select, 'selectedcontent') ?? []).filter(
    (id) => isHTML(id, 'selectedcontent') && selectedContentSelect(id) === select,
  );

export const updateSelectedContents = (R: Realm, select: number): void => {
  pendingSelects.delete(select);
  if (isMultiple(select)) {
    return;
  }
  for (const selectedContent of selectedContentsOf(select)) {
    updateSelectedContent(R, select, selectedContent);
  }
};

const selectedOptions = (select: number): string => optionsOf(select).filter(optionSelected).join();

const selectionChanged = (select: number): boolean => {
  const before = selectedOptions(select);
  runSelectedness(select);
  return selectedOptions(select) !== before;
};

export const resetSelectedness = (R: Realm, select: number, changed: boolean, mutate: () => void): void => {
  const before = selectedOptions(select);
  mutate();
  runSelectedness(select);
  if (changed || selectedOptions(select) !== before) {
    updateSelectedContents(R, select);
  }
};

export const stepSelect = (R: Realm, select: number, forward: boolean): void => {
  if (!isHTML(select, 'select') || isMultiple(select) || isDisabled(select)) {
    return;
  }
  const options = optionsOf(select).filter((option) => !isDisabled(option));
  const index = options.findIndex(isOptionSelected);
  const next = index === -1 ? options[forward ? 0 : options.length - 1] : options[index + (forward ? 1 : -1)];
  if (next === undefined) {
    return;
  }
  selectOption(select, next);
  updateSelectedContents(R, select);
  fire(R, wrap(select)!, 'input', { bubbles: true, composed: true });
  fire(R, wrap(select)!, 'change', { bubbles: true });
};

const pendingSelects = new Set<number>();

const pendingSelectedContents = new Set<number>();

const insertedRoots: number[] = [];

const queueSelectUpdate = (select: number): void => {
  if (pendingSelects.has(select)) {
    return;
  }
  pendingSelects.add(select);
  queueMicrotask(() => {
    if (pendingSelects.has(select)) {
      updateSelectedContents(realmOfNode(select), select);
    }
  });
};

export const selectedContentInserted = (node: number): void => {
  if (kindOf(node) === NodeType.ELEMENT && (firstChildOf(node) !== 0 || isHTML(node, 'option', 'selectedcontent'))) {
    insertedRoots.push(node);
  }
};

export const selectedContentConnected = (id: number): void => {
  enableMutationLog();
  insertedRoots.push(id);
};

const optionsAndSelectedContents = (root: number): number[] => [
  ...(isHTML(root, 'option', 'selectedcontent') ? [root] : []),
  ...(firstChildOf(root) === 0 ? [] : (binding.querySelectorAll(root, 'option, selectedcontent') ?? [])),
];

export const selectedContentRemoved = (node: number, parent: number): void => {
  if (kindOf(node) !== NodeType.ELEMENT) {
    return;
  }
  const select = isHTML(parent, 'select') ? parent : selectOf(parent);
  if (select === 0) {
    return;
  }
  const removed = optionsAndSelectedContents(node).filter((id) => isHTML(id, 'option'));
  if (removed.length > 0 && (removed.some(optionSelected) || selectionChanged(select))) {
    queueSelectUpdate(select);
  }
};

export const selectedContentMoved = (node: number): void => {
  if (kindOf(node) !== NodeType.ELEMENT) {
    return;
  }
  for (const id of optionsAndSelectedContents(node)) {
    if (isHTML(id, 'option')) {
      const select = selectOf(id);
      if (select !== 0 && !isInclusiveAncestor(node, select)) {
        if (!isMultiple(select) && optionSelected(id)) {
          for (const other of optionsOf(select)) {
            if (other !== id && optionSelected(other)) {
              setSelected(other, false);
            }
          }
          runSelectedness(select);
          queueSelectUpdate(select);
        } else if (optionSelected(id) || selectionChanged(select)) {
          queueSelectUpdate(select);
        }
      }
      continue;
    }
    const select = selectedContentSelect(id);
    if (select === 0 || isMultiple(select) || isInclusiveAncestor(node, select) || pendingSelectedContents.has(id)) {
      continue;
    }
    pendingSelectedContents.add(id);
    queueMicrotask(() => {
      const current = selectedContentSelect(id);
      if (pendingSelectedContents.delete(id) && current !== 0 && !isMultiple(current)) {
        updateSelectedContent(realmOfNode(id), current, id);
      }
    });
  }
};

export const flushSelectedContent = (R: Realm): void => {
  if (insertedRoots.length === 0) {
    return;
  }
  const roots = insertedRoots.splice(0);
  const seen = new Set<number>();
  const flat: number[] = [];
  const batches: number[][] = [];
  for (const root of roots) {
    const batch: number[] = [];
    for (const id of optionsAndSelectedContents(root)) {
      if (!seen.has(id)) {
        seen.add(id);
        batch.push(id);
        flat.push(id);
      }
    }
    batches.push(batch);
  }
  const changed = new Map<number, boolean>();
  const winners = new Map<number, number>();
  const contentsBySelect = new Map<number, number[]>();
  const getContents = (select: number): number[] => {
    let list = contentsBySelect.get(select);
    if (list === undefined) {
      list = selectedContentsOf(select);
      contentsBySelect.set(select, list);
    }
    return list;
  };
  for (const option of flat) {
    const select = isHTML(option, 'option') ? selectOf(option) : 0;
    if (select !== 0 && !isMultiple(select) && optionSelected(option)) {
      winners.set(select, option);
    }
  }
  for (const [select, winner] of winners) {
    for (const other of optionsOf(select)) {
      if (other !== winner && optionSelected(other)) {
        setSelected(other, false);
        changed.set(select, true);
      }
    }
  }
  for (let index = 0; index < roots.length; index++) {
    const root = roots[index];
    const batch = batches[index];
    const presentCache = new Map<number, boolean>();
    for (const option of batch) {
      const select = isHTML(option, 'option') ? selectOf(option) : 0;
      if (select === 0 || isInclusiveAncestor(root, select)) {
        continue;
      }
      if (!changed.has(select)) {
        changed.set(select, selectionChanged(select));
      }
      let present = presentCache.get(select);
      if (present === undefined) {
        present = false;
        for (const id of getContents(select)) {
          let movedLater = false;
          for (let laterIndex = index + 1; laterIndex < roots.length; laterIndex++) {
            if (isInclusiveAncestor(roots[laterIndex], id)) {
              movedLater = true;
              break;
            }
          }
          if (!movedLater) {
            present = true;
            break;
          }
        }
        presentCache.set(select, present);
      }
      if (present && (changed.get(select) || isOptionSelected(option))) {
        queueSelectUpdate(select);
      }
    }
  }
  for (const id of flat) {
    if ((read(id, NodeField.KIND) & NodeFlag.CONNECTED) === 0) {
      continue;
    }
    if (isHTML(id, 'option')) {
      const select = selectOf(id);
      if (select !== 0 && pendingSelects.has(select)) {
        updateSelectedContents(R, select);
      }
      continue;
    }
    const select = selectedContentSelect(id);
    if (select !== 0 && !isMultiple(select) && !pendingSelects.has(select)) {
      updateSelectedContent(R, select, id);
    }
  }
};

const isListedOption = (id: number, select: number): boolean => {
  if (!isHTML(id, 'option') || selectOf(id) !== select) {
    return false;
  }
  for (let ancestor = parentOf(id); ancestor !== select; ancestor = parentOf(ancestor)) {
    if (isHTML(ancestor, 'selectedcontent')) {
      return false;
    }
  }
  return true;
};

export const optionsCollection = (R: Realm, select: number): object => {
  return createCollection(R, select, (id) => isListedOption(id, select), {
    iface: IFACE.HTMLOptionsCollection,
  });
};

export const selectedOptionsCollection = (R: Realm, select: number): object => {
  return createCollection(R, select, (id) => isListedOption(id, select) && isOptionSelected(id), {
    attributeSensitive: true,
  });
};

export const addOption = (R: Realm, select: number, element: object, before: object | number | null): void => {
  const id = nodeId(element);
  if (isInclusiveAncestor(id, select)) {
    throw domException(R, 'HierarchyRequestError', 'The element is an ancestor of the select element.');
  }
  let reference = 0;
  if (typeof before === 'number') {
    reference = optionsOf(select)[before] ?? 0;
  } else if (before !== null) {
    reference = nodeId(before);
  }
  if (reference !== 0 && !isInclusiveAncestor(select, reference)) {
    throw domException(R, 'NotFoundError', 'The reference element is not a descendant of the select element.');
  }
  if (reference === id) {
    return;
  }
  const parent = reference === 0 ? select : parentOf(reference);
  mutations.preInsert(R, id, parent, reference);
  runSelectedness(select);
};

export const setLength = (R: Realm, select: number, length: number): void => {
  const options = optionsOf(select);
  if (length > 100000) {
    return;
  }
  if (length > options.length) {
    const document = ownerDocumentOf(select);
    for (let i = options.length; i < length; i++) {
      mutations.append(R, binding.createElement(document, 'option'), select);
    }
  } else {
    for (const option of options.slice(length)) {
      mutations.remove(R, option);
    }
  }
  runSelectedness(select);
};

export const setOptionAt = (R: Realm, select: number, index: number, option: object | null): void => {
  const options = optionsOf(select);
  if (option === null) {
    if (options[index] !== undefined) {
      mutations.remove(R, options[index]);
    }
    return;
  }
  const id = nodeId(option);
  if (index >= options.length) {
    setLength(R, select, index);
    mutations.append(R, id, select);
  } else {
    mutations.replace(R, options[index], id, parentOf(options[index]));
  }
  runSelectedness(select);
};
