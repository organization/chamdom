import { NodeType, binding, isConnected } from '../native';
import { ownerDocumentOf, realmOfNode, wrap } from '../wrap';
import { getAttributeValue } from './element';
import { fire } from './events';
import { focus, focusedElement, isFocusable } from './focus';
import { controlState, isDisabled, isHTML, setUserValidity } from './forms';
import {
  displaySize,
  isMultiple,
  isOptionSelected,
  optionText,
  optionsOf,
  rendersAsDropDown,
  selectOf,
  selectOption,
  selectedOptionOf,
  setSelected,
  updateSelectedContents,
} from './select';
import { clientBox, metrics, scrollIntoView } from './geometry';
import { hidePopover, isShowing, showPopover } from './popover';
import { refreshSlots, setUserAgentSlottables, trackShadowRoot } from './shadow';
import { noteStateChange } from './states';
import { childrenOf, firstElementChildOf, following, followingSkippingChildren, kindOf, parentOf } from './tree';
import { queueTask } from './window';
import type { PickerParts as Parts, SelectAction } from '../types/html';
import type { Realm } from '../types/realm';

const parts = new Map<number, Parts>();
const owners = new Map<number, number>();
const nativeOpenSelects = new Set<number>();

export const isSelectPicker = (id: number): boolean =>
  parts.get(owners.get(id) ?? 0)?.popover === id && getAttributeValue(id, 'pseudo') !== null;

export const selectPickerOf = (select: number): number => parts.get(select)?.popover ?? 0;

export const isPickerOpen = (select: number): boolean => {
  const popover = parts.get(select)?.popover;
  if (popover !== undefined && isShowing(popover) && rendersAsDropDown(select)) {
    return true;
  }
  return nativeOpenSelects.has(select) && rendersAsDropDown(select) && !isDisabled(select) && isConnected(select);
};

const usesBaseAppearance = (select: number): boolean => binding.computedValue(select, 'appearance') === 'base-select';

const isDropDownBase = (select: number): boolean => rendersAsDropDown(select) && usesBaseAppearance(select);

const pickerAppearance = (popover: number): string => binding.computedValue(popover, 'appearance') ?? '';

const buttonOf = (select: number): number => {
  const first = firstElementChildOf(select);
  return first !== 0 && isHTML(first, 'button') ? first : 0;
};

export const isSelectButton = (id: number): boolean => {
  const parent = parentOf(id);
  return parent !== 0 && isHTML(parent, 'select') && buttonOf(parent) === id;
};

setUserAgentSlottables((slot) => {
  const select = owners.get(slot);
  if (select === undefined) {
    return null;
  }
  const button = buttonOf(select);
  if (slot === parts.get(select)!.buttonSlot) {
    return button === 0 ? [] : [button];
  }
  return [...childrenOf(select)].filter(
    (child) => child !== button && (kindOf(child) === NodeType.ELEMENT || kindOf(child) === NodeType.TEXT),
  );
});

const createShadow = (select: number): Parts => {
  const document = ownerDocumentOf(select);
  const root = binding.attachShadow(select, 1 | 4 | 32);
  const append = (parent: number, child: number): number => {
    binding.insertBefore(parent, child, 0);
    return child;
  };
  const buttonSlot = append(root, binding.createElement(document, 'slot'));
  const text = append(append(buttonSlot, binding.createElement(document, 'div')), binding.createText(document, ''));
  const popover = append(root, binding.createElement(document, 'div'));
  binding.setAttribute(popover, 'pseudo', 'picker(select)');
  const popoverSlot = append(popover, binding.createElement(document, 'slot'));
  const created = { buttonSlot, text, popover, popoverSlot, appearance: '' };
  parts.set(select, created);
  for (const id of [buttonSlot, popover, popoverSlot]) {
    owners.set(id, select);
  }
  trackShadowRoot(root);
  return created;
};

const syncSelect = (select: number): boolean => {
  let found = parts.get(select);
  const created = found === undefined;
  if (found === undefined) {
    if (!usesBaseAppearance(select)) {
      return false;
    }
    found = createShadow(select);
  }
  const option = selectedOptionOf(select);
  const text = option === 0 ? '' : (getAttributeValue(option, 'label') ?? optionText(option));
  if (binding.data(found.text) !== text) {
    binding.setData(found.text, text);
  }
  const dropDown = rendersAsDropDown(select);
  if (dropDown !== (getAttributeValue(found.popover, 'pseudo') !== null)) {
    if (dropDown) {
      binding.setAttribute(found.popover, 'pseudo', 'picker(select)');
    } else {
      if (isShowing(found.popover)) {
        hidePopover(realmOfNode(select), found.popover, false, true, false, 0);
      }
      binding.removeAttribute(found.popover, 'pseudo');
    }
  }
  return created;
};

export const syncSelectPickers = (root: number): void => {
  let created = isHTML(root, 'select') && syncSelect(root);
  for (const select of binding.querySelectorAll(root, 'select') ?? []) {
    created = syncSelect(select) || created;
  }
  if (created) {
    refreshSlots();
  }
};

const ensurePicker = (select: number): Parts => {
  if (syncSelect(select)) {
    refreshSlots();
  }
  return parts.get(select)!;
};

const focusOption = (R: Realm, option: number): void => {
  if (option !== 0) {
    focus(R, option, { preventScroll: true });
    scrollIntoView(R, option, { block: 'nearest', container: 'nearest' });
  }
};

const focusableOptions = (select: number): number[] => optionsOf(select).filter(isFocusable);

const pickerFocusables = (select: number): number[] => {
  const button = buttonOf(select);
  const found: number[] = [];
  for (let id = following(select, select); id !== 0;) {
    if (id === button) {
      id = followingSkippingChildren(id, select);
      continue;
    }
    if (kindOf(id) === NodeType.ELEMENT && isFocusable(id)) {
      found.push(id);
    }
    id = following(id, select);
  }
  return found;
};

const isDialogMode = (select: number): boolean => pickerFocusables(select).some((id) => !isHTML(id, 'option'));

const initialOption = (select: number): number => {
  const options = focusableOptions(select);
  const selected = selectedOptionOf(select);
  return options.includes(selected) ? selected : (options[0] ?? 0);
};

export const showSelectPicker = (R: Realm, select: number): void => {
  if (!usesBaseAppearance(select)) {
    if (rendersAsDropDown(select) && !isDisabled(select) && isConnected(select) && !nativeOpenSelects.has(select)) {
      nativeOpenSelects.add(select);
      noteStateChange();
    }
    return;
  }
  if (!isDropDownBase(select) || isDisabled(select) || isPickerOpen(select)) {
    return;
  }
  const picker = ensurePicker(select);
  showPopover(R, picker.popover, false, select);
  if (isShowing(picker.popover)) {
    picker.appearance = pickerAppearance(picker.popover);
    focusOption(R, isDialogMode(select) ? (pickerFocusables(select)[0] ?? 0) : initialOption(select));
  }
};

const hideSelectPicker = (R: Realm, select: number): void => {
  const popover = parts.get(select)?.popover;
  if (popover !== undefined && isShowing(popover)) {
    hidePopover(R, popover, true, true, false, 0);
  }
};

export const selectPickerHidden = (R: Realm, popover: number, focusPrevious: boolean): void => {
  const select = owners.get(popover) ?? 0;
  const focused = select === 0 ? 0 : focusedElement(ownerDocumentOf(select));
  if (focusPrevious && focused !== 0 && focused !== select && selectOf(focused) === select) {
    focus(R, select, {});
  }
};

export const updateSelectPickers = (R: Realm): void => {
  for (const select of nativeOpenSelects) {
    if (realmOfNode(select) === R && (!rendersAsDropDown(select) || isDisabled(select) || !isConnected(select))) {
      nativeOpenSelects.delete(select);
      noteStateChange();
    }
  }
  for (const [select, picker] of parts) {
    if (!isShowing(picker.popover) || realmOfNode(select) !== R) {
      continue;
    }
    if (!isDropDownBase(select) || pickerAppearance(picker.popover) !== picker.appearance) {
      hidePopover(R, picker.popover, true, true, false, 0);
    }
  }
};

export const forgetPickers = (ids: Iterable<number>): void => {
  if (nativeOpenSelects.size !== 0) {
    for (const id of ids) {
      nativeOpenSelects.delete(id);
    }
  }
  if (parts.size === 0) {
    return;
  }
  for (const id of ids) {
    const picker = parts.get(id);
    if (picker !== undefined) {
      parts.delete(id);
      for (const part of [picker.buttonSlot, picker.popover, picker.popoverSlot]) {
        owners.delete(part);
      }
    }
  }
};

const sendSelectUpdateNotifications = (R: Realm, select: number): void => {
  queueTask(
    R,
    () => {
      setUserValidity(select, true);
      updateSelectedContents(R, select);
      fire(R, wrap(select)!, 'input', { bubbles: true, composed: true });
      fire(R, wrap(select)!, 'change', { bubbles: true });
    },
    0,
  );
};

const pickOption = (R: Realm, select: number, option: number): void => {
  if (isMultiple(select) || isDisabled(select) || isDisabled(option)) {
    return;
  }
  selectOption(select, option);
  sendSelectUpdateNotifications(R, select);
  hideSelectPicker(R, select);
};

const owningSelect = (node: number): number => {
  for (let current = node; current !== 0; current = parentOf(current)) {
    if (isHTML(current, 'select')) {
      return current;
    }
  }
  return 0;
};

const inButton = (select: number, node: number): boolean => {
  const button = buttonOf(select);
  for (let current = node; current !== 0 && current !== select; current = parentOf(current)) {
    if (current === button) {
      return true;
    }
  }
  return node === select;
};

const optionAt = (node: number): number => {
  for (let current = node; current !== 0; current = parentOf(current)) {
    if (isHTML(current, 'option')) {
      return current;
    }
    if (isHTML(current, 'select')) {
      return 0;
    }
  }
  return 0;
};

let press: { select: number; x: number; y: number } | null = null;

const NEXT_KEYS: Record<string, number> = { ArrowDown: 1, ArrowUp: -1 };
const VERTICAL_KEYS: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1 };

const stepKey = (select: number, key: string): number => {
  const mode = binding.computedValue(select, 'writing-mode') ?? '';
  const step = VERTICAL_KEYS[key];
  if (step !== undefined && (mode.startsWith('vertical') || mode.startsWith('sideways'))) {
    return mode === 'vertical-rl' || mode === 'sideways-rl' ? -step : step;
  }
  return NEXT_KEYS[key] ?? 0;
};

let typed = { select: 0, text: '', time: 0 };

const typeahead = (select: number, from: number, key: string, options = focusableOptions(select)): number => {
  const now = performance.now();
  const text = typed.select === select && now - typed.time < 1000 ? typed.text + key.toLowerCase() : key.toLowerCase();
  typed = { select, text, time: now };
  if (options.length === 0) {
    return 0;
  }
  const start = options.indexOf(from);
  for (let offset = text.length > 1 && start >= 0 ? 0 : 1; offset <= options.length; offset++) {
    const option = options[(start + offset) % options.length];
    if (optionText(option).toLowerCase().startsWith(text)) {
      return option;
    }
  }
  return 0;
};

const pageTarget = (select: number, options: number[], index: number, forward: boolean): number => {
  const container = clientBox(isPickerOpen(select) ? selectPickerOf(select) : select);
  const visible = options.filter((option) => {
    const box = clientBox(option);
    return (
      container !== null &&
      box !== null &&
      box.y >= container.y - 0.5 &&
      box.y + box.height <= container.y + container.height + 0.5
    );
  });
  const edge = forward ? visible.at(-1) : visible[0];
  if (edge !== undefined && options.indexOf(edge) !== index) {
    return edge;
  }
  const step = Math.max(1, visible.length - 1);
  return options[Math.min(options.length - 1, Math.max(0, index + (forward ? step : -step)))] ?? 0;
};

const moveFocus = (R: Realm, select: number, option: number, init: Record<string, unknown>): boolean => {
  const key = String(init.key);
  const options = focusableOptions(select);
  const index = options.indexOf(option);
  const step = stepKey(select, key);
  if (step !== 0) {
    focusOption(R, options[index + step] ?? 0);
  } else if (key === 'Home' || key === 'End') {
    focusOption(R, (key === 'Home' ? options[0] : options.at(-1)) ?? 0);
  } else if (key === 'PageUp' || key === 'PageDown') {
    focusOption(R, pageTarget(select, options, index, key === 'PageDown'));
  } else if (Array.from(key).length === 1 && init.ctrlKey !== true && init.metaKey !== true && init.altKey !== true) {
    focusOption(R, typeahead(select, option, key));
  } else {
    return false;
  }
  return true;
};

const pickerKeydown = (R: Realm, select: number, option: number, init: Record<string, unknown>): boolean => {
  const key = String(init.key);
  if (key === 'Enter' || key === ' ') {
    pickOption(R, select, option);
    return true;
  }
  if (key === 'Tab') {
    if (!isDialogMode(select)) {
      hideSelectPicker(R, select);
    }
    return false;
  }
  return moveFocus(R, select, option, init);
};

const OPEN_KEYS = new Set([' ', 'Enter', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight']);

export const isListBoxBase = (select: number): boolean =>
  parts.has(select) && !rendersAsDropDown(select) && usesBaseAppearance(select);

export const listBoxTabStop = (select: number): number => {
  const options = focusableOptions(select);
  return options.find(isOptionSelected) ?? options[0] ?? 0;
};

const toggleOption = (R: Realm, select: number, option: number, toggle: boolean): void => {
  if (isDisabled(select) || isDisabled(option)) {
    return;
  }
  if (toggle && isOptionSelected(option)) {
    setSelected(option, false);
    controlState(option).dirtySelected = true;
  } else if (isMultiple(select)) {
    setSelected(option, true);
    controlState(option).dirtySelected = true;
  } else {
    selectOption(select, option);
  }
  sendSelectUpdateNotifications(R, select);
};

const listBoxAction = (
  R: Realm,
  select: number,
  node: number,
  type: string,
  init: Record<string, unknown>,
): SelectAction => {
  const option = optionAt(node);
  if (option === 0 || selectOf(option) !== select) {
    return 'none';
  }
  if (type === 'mousedown') {
    if ((init.button ?? 0) !== 0) {
      return 'none';
    }
    toggleOption(R, select, option, isMultiple(select));
    return 'handled';
  }
  if (type !== 'keydown') {
    return 'none';
  }
  const key = String(init.key);
  if (key === 'Enter' || key === ' ') {
    toggleOption(R, select, option, true);
    return 'handled';
  }
  return key !== 'Tab' && moveFocus(R, select, option, init) ? 'handled' : 'none';
};

export const optionAccessKey = (R: Realm, option: number): boolean => {
  const select = isHTML(option, 'option') ? selectOf(option) : 0;
  if (select === 0) {
    return false;
  }
  if (!isDisabled(select) && !isDisabled(option)) {
    focus(R, select, {});
    toggleOption(R, select, option, isMultiple(select));
  }
  return true;
};

const rowsOf = (select: number): number[] => {
  const rows: number[] = [];
  for (let node = following(select, select); node !== 0;) {
    if (isHTML(node, 'option', 'optgroup')) {
      rows.push(node);
    }
    node = isHTML(node, 'optgroup') ? following(node, select) : followingSkippingChildren(node, select);
  }
  return rows;
};

const nativeAction = (R: Realm, select: number, type: string, init: Record<string, unknown>): SelectAction => {
  if (isDisabled(select)) {
    return 'none';
  }
  if (type === 'mousedown' && rendersAsDropDown(select) && (init.button ?? 0) === 0 && isConnected(select)) {
    if (nativeOpenSelects.has(select)) {
      nativeOpenSelects.delete(select);
    } else {
      nativeOpenSelects.add(select);
    }
    noteStateChange();
    return 'none';
  }
  if (type === 'keydown' && String(init.key) === 'Escape' && nativeOpenSelects.delete(select)) {
    noteStateChange();
    return 'handled';
  }
  if (type === 'mousedown' && !rendersAsDropDown(select) && (init.button ?? 0) === 0) {
    const box = clientBox(select);
    const found = metrics(select);
    if (box === null || found === null) {
      return 'none';
    }
    const inner = found.height - found.border[0] - found.border[2];
    const row = Math.floor((Number(init.clientY ?? 0) - box.y - found.border[0]) / (inner / displaySize(select)));
    const option = rowsOf(select)[row] ?? 0;
    if (option !== 0 && isHTML(option, 'option') && !isDisabled(option)) {
      selectOption(select, option);
      sendSelectUpdateNotifications(R, select);
    }
    return 'none';
  }
  const key = String(init.key);
  if (
    type === 'keydown' &&
    rendersAsDropDown(select) &&
    Array.from(key).length === 1 &&
    key !== ' ' &&
    init.ctrlKey !== true &&
    init.altKey !== true &&
    init.metaKey !== true
  ) {
    const selected = selectedOptionOf(select);
    const option = typeahead(
      select,
      selected,
      key,
      optionsOf(select).filter((id) => !isDisabled(id)),
    );
    if (option !== 0 && option !== selected) {
      selectOption(select, option);
      sendSelectUpdateNotifications(R, select);
    }
    return 'handled';
  }
  return 'none';
};

export const selectDefaultAction = (
  R: Realm,
  node: number,
  type: string,
  init: Record<string, unknown>,
): SelectAction => {
  const select = owningSelect(node);
  if (select !== 0 && !parts.has(select) && !usesBaseAppearance(select)) {
    return nativeAction(R, select, type, init);
  }
  if (select !== 0 && isListBoxBase(select)) {
    return listBoxAction(R, select, node, type, init);
  }
  if (select === 0 || !isDropDownBase(select)) {
    return 'none';
  }
  if (type === 'mousedown') {
    if ((init.button ?? 0) !== 0 || !inButton(select, node) || isDisabled(select)) {
      return 'none';
    }
    if (isPickerOpen(select)) {
      hideSelectPicker(R, select);
      return 'handled';
    }
    showSelectPicker(R, select);
    press = { select, x: Number(init.clientX ?? 0), y: Number(init.clientY ?? 0) };
    return isPickerOpen(select) ? 'focused' : 'handled';
  }
  if (type === 'mouseup') {
    const opened = press;
    press = null;
    const option = optionAt(node);
    if ((init.button ?? 0) !== 0 || option === 0 || selectOf(option) !== select || !isPickerOpen(select)) {
      return 'none';
    }
    if (opened?.select === select && opened.x === Number(init.clientX ?? 0) && opened.y === Number(init.clientY ?? 0)) {
      return 'none';
    }
    pickOption(R, select, option);
    return 'handled';
  }
  if (type !== 'keydown') {
    return 'none';
  }
  const key = String(init.key);
  if (isPickerOpen(select)) {
    const option = node === select ? 0 : optionAt(node);
    if (option !== 0 && selectOf(option) === select) {
      return pickerKeydown(R, select, option, init) ? 'handled' : 'none';
    }
    if (node !== select) {
      return 'none';
    }
    if (stepKey(select, key) !== 0) {
      focusOption(R, initialOption(select));
    } else if (key === 'Enter' || key === ' ') {
      hideSelectPicker(R, select);
    } else {
      return 'none';
    }
    return 'handled';
  }
  if (node === select && OPEN_KEYS.has(key) && !isDisabled(select)) {
    showSelectPicker(R, select);
    return 'handled';
  }
  return 'none';
};
