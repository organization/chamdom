import { IFACE } from '../generated/ids';
import { domException, typeError } from '../errors';
import { NamespaceCode, NodeField, NodeFlag, NodeType, binding, elementLocalName, namespaceOf, read } from '../native';
import { NodeImpl, StateImpl } from '../objects';
import { create, Platform } from '../platform';
import { nodeId, ownerDocumentOf, realmOfNode, tie, wrap } from '../wrap';
import {
  collectionIds,
  collectionState,
  createCollection,
  HTMLCollection,
  HTMLCollectionImpl,
  liveNodeList,
  namedMatch,
  nodeListIds,
} from './collections';
import { getAttributeValue, removeAttributeValue, setAttributeValue } from './element';
import { eventState, fire } from './events';
import { documentState, parseURL } from './document';
import { createFileList } from './file';
import { enqueueFormReset, isCustomFormAssociated, isFormAssociatedCustomElement } from './custom-elements';
import { firstSummary, isBeingRendered, isEditingHost } from './html';
import { opaqueRangeReplacement } from './opaque-range';
import { hooks } from './hooks';
import { mutations } from './mutations';
import { enableMutationLog } from './observers';
import { asciiLowercase, idOfSelf } from './node';
import { parseFloatingPoint, reflect } from './reflect';
import {
  childrenOf,
  currentAttributeVersion,
  firstChildOf,
  following,
  isInclusiveAncestor,
  kindOf,
  parentOf,
  rootOf,
  treeVersion,
} from './tree';
import { resolveReferenceTarget, retarget, shadowHost } from './shadow';
import { consumeUserActivation, hasTransientActivation, sameOriginWithTop } from './window';
import { showSelectPicker } from './picker';
import { imageDimension } from './image';
import {
  checkValidity,
  isCandidateForValidation,
  isMutable,
  isValid,
  TEXT_ENTRY,
  validationMessage,
  validityOf,
} from './validation';
import {
  DATE_INPUTS,
  inputType,
  NUMERIC_INPUTS,
  sanitize,
  SELECTION_TYPES,
  stepBy,
  utcDate,
  valueMode,
} from './input-types';
import {
  addOption,
  isMultiple,
  isOptionSelected,
  optionsCollection,
  optionSelected,
  optionsOf,
  optionText,
  optionValue,
  resetSelectedness,
  runSelectedness,
  selectedIndex,
  selectedOptionsCollection,
  selectOf,
  selectOption,
  selectValue,
  setLength,
  setOptionAt,
  setSelected,
  settleSelectedness,
  updateSelectedContents,
} from './select';
import {
  constructEntryList,
  entriesOf,
  entryValue,
  FormDataImpl,
  formEnctype,
  formMethod,
  isSubmitButton,
  selectedCoordinates,
  submitForm,
  submittableElements,
} from './submission';
import { followHyperlink } from './links';
import { getProperty, isObject } from '../schemas';
import type { AnyConstructor } from '../types/common';
import type { ControlState, FormEntry as Entry, Validity } from '../types/html';
import type { Realm } from '../types/realm';

export const isHTML = (id: number, ...names: string[]): boolean =>
  kindOf(id) === NodeType.ELEMENT && namespaceOf(id) === NamespaceCode.HTML && names.includes(elementLocalName(id));

let statesVersion = 0;

export const formStatesVersion = (): number => statesVersion;

const countWrites: ProxyHandler<ControlState> = {
  set(target, key, value) {
    if (!Object.is(Reflect.get(target, key), value)) {
      statesVersion++;
    }
    return Reflect.set(target, key, value);
  },
};

export const controlState = (id: number): ControlState => {
  const element = Platform.unwrap(wrap(id)!) as NodeImpl;
  const extra = NodeImpl.extra(element);
  let state = extra.control as ControlState | undefined;
  if (state !== undefined) {
    return state;
  }
  state = {
    value: '',
    dirtyValue: false,
    checked: false,
    dirtyChecked: false,
    indeterminate: false,
    selectionStart: 0,
    selectionEnd: 0,
    selectionDirection: 'none',
    customValidity: '',
    validityFlags: null,
    selected: false,
    selectedSet: false,
    dirtySelected: false,
    checkedSet: false,
    selectionSet: false,
    files: null,
    userEdited: false,
    userValidity: false,
    userInput: false,
    type: isHTML(id, 'input') ? inputType(id) : '',
    settled: '',
  };
  if (isHTML(id, 'input', 'textarea')) {
    let value = '';
    Object.defineProperty(state, 'value', {
      enumerable: true,
      get: () => value,
      set(next: string) {
        value = next;
        binding.setControlValue(id, next);
      },
    });
  }
  state = new Proxy(state, countWrites);
  extra.control = state;
  return state;
};

export const peekState = (id: number): ControlState | undefined => {
  const object = wrapIfExists(id);
  return object === undefined
    ? undefined
    : (NodeImpl.extra(Platform.unwrap(object) as NodeImpl).control as ControlState | undefined);
};

let wrapIfExists: (id: number) => object | undefined = () => undefined;

export const setWrapperLookup = (lookup: (id: number) => object | undefined): void => {
  wrapIfExists = lookup;
};

export const inputValue = (id: number): string => {
  const type = inputType(id);
  switch (valueMode(type)) {
    case 'default':
      return getAttributeValue(id, 'value') ?? '';
    case 'default/on':
      return getAttributeValue(id, 'value') ?? 'on';
    case 'filename': {
      const files = peekState(id)?.files as { length: number; 0?: { name: string } } | null | undefined;
      return files !== null && files !== undefined && files.length > 0 ? `C:\\fakepath\\${files[0]!.name}` : '';
    }
    default: {
      const state = peekState(id);
      if (state !== undefined && state.dirtyValue) {
        return state.value;
      }
      return sanitize(type, getAttributeValue(id, 'value') ?? '', id);
    }
  }
};

export const setInputValue = (R: Realm, id: number, value: string): void => {
  const type = inputType(id);
  switch (valueMode(type)) {
    case 'default':
    case 'default/on':
      setAttributeValue(R, id, 'value', value);
      return;
    case 'filename':
      if (value !== '') {
        throw domException(R, 'InvalidStateError', 'The value of a file input can only be set to the empty string.');
      }
      controlState(id).files = null;
      return;
    default: {
      const state = controlState(id);
      const old = inputValue(id);
      state.value = sanitize(type, value, id);
      state.dirtyValue = true;
      state.userEdited = false;
      if (old !== state.value) {
        opaqueRangeReplacement(id, old, 0, old.length, state.value.length);
        state.selectionStart = state.value.length;
        state.selectionEnd = state.value.length;
        state.selectionDirection = 'none';
        state.selectionSet = true;
      }
    }
  }
};

export const isChecked = (id: number): boolean => {
  const state = peekState(id);
  return state !== undefined && state.checkedSet ? state.checked : getAttributeValue(id, 'checked') !== null;
};

export const isRadioNavigationTarget = (id: number): boolean => {
  if (!isHTML(id, 'input') || inputType(id) !== 'radio') {
    return true;
  }
  const group = radioGroup(id, true).filter((radio) => !isDisabled(radio));
  return group.length === 0 || (group.find(isChecked) ?? group[0]) === id;
};

export const nextRadio = (id: number, forward: boolean): number => {
  if (!isHTML(id, 'input') || inputType(id) !== 'radio') {
    return 0;
  }
  const group = radioGroup(id, true).filter((radio) => radio === id || !isDisabled(radio));
  const index = group.indexOf(id);
  const next = group[(index + (forward ? 1 : group.length - 1)) % group.length];
  return next === undefined || next === id ? 0 : next;
};

export const checkRadio = (R: Realm, id: number): void => {
  if (isChecked(id)) {
    return;
  }
  setChecked(id, true, true);
  fire(R, wrap(id)!, 'input', { bubbles: true, composed: true });
  fire(R, wrap(id)!, 'change', { bubbles: true });
};

const radioGroups = { tree: -1, attributes: -1, roots: new Map<number, Map<string, number[]>>() };

const radioGroupsIn = (root: number): Map<string, number[]> => {
  if (radioGroups.tree !== treeVersion() || radioGroups.attributes !== currentAttributeVersion()) {
    radioGroups.tree = treeVersion();
    radioGroups.attributes = currentAttributeVersion();
    radioGroups.roots.clear();
  }
  let groups = radioGroups.roots.get(root);
  if (groups === undefined) {
    groups = new Map();
    for (let node = root; node !== 0; node = following(node, root)) {
      const name = isHTML(node, 'input') && inputType(node) === 'radio' ? getAttributeValue(node, 'name') : null;
      if (name !== null && name !== '') {
        const key = `${formOwner(node)} ${name}`;
        const group = groups.get(key);
        if (group === undefined) {
          groups.set(key, [node]);
        } else {
          group.push(node);
        }
      }
    }
    radioGroups.roots.set(root, groups);
  }
  return groups;
};

export const radioGroup = (id: number, self = false): number[] => {
  const name = getAttributeValue(id, 'name');
  if (name === null || name === '') {
    return [];
  }
  const group = radioGroupsIn(rootOf(id)).get(`${formOwner(id)} ${name}`) ?? [];
  return self ? group : group.filter((node) => node !== id);
};

export const radiosInserted = (root: number): void => {
  if (kindOf(root) !== NodeType.ELEMENT) {
    return;
  }
  const input = isHTML(root, 'input');
  if (!input && firstChildOf(root) === 0) {
    return;
  }
  const radios = input ? [root] : (binding.querySelectorAll(root, 'input[type=radio i]') ?? []);
  for (const id of radios) {
    const changed = (read(id, NodeField.KIND) & NodeFlag.CONNECTED) !== 0 || formOwner(id) !== 0;
    if (changed && inputType(id) === 'radio' && isChecked(id)) {
      setChecked(id, true, peekState(id)?.dirtyChecked ?? false);
    }
  }
};

export const setChecked = (id: number, checked: boolean, dirty: boolean): void => {
  const state = controlState(id);
  state.checked = checked;
  state.checkedSet = true;
  if (dirty) {
    state.dirtyChecked = true;
  }
  if (checked && inputType(id) === 'radio') {
    enableMutationLog();
    for (const other of radioGroup(id)) {
      const otherState = controlState(other);
      otherState.checked = false;
      otherState.checkedSet = true;
    }
  }
};

const initializeChecked = (id: number): void => {
  const state = controlState(id);
  if (!state.checkedSet) {
    state.checked = getAttributeValue(id, 'checked') !== null;
    state.checkedSet = true;
  }
};

const LISTED = ['button', 'fieldset', 'input', 'object', 'output', 'select', 'textarea'];

const LABELABLE = ['button', 'input', 'meter', 'output', 'progress', 'select', 'textarea'];

const RESETTABLE = ['input', 'output', 'select', 'textarea'];

export const isListed = (id: number): boolean => isHTML(id, ...LISTED) || isCustomFormAssociated(id);

export const formOwner = (id: number): number => {
  const formId = getAttributeValue(id, 'form');
  if (formId !== null && isListed(id) && (read(id, NodeField.KIND) & NodeFlag.CONNECTED) !== 0) {
    let root = id;
    for (let parent = parentOf(root); parent !== 0; parent = parentOf(parent)) {
      root = parent;
    }
    const candidate = resolveReferenceTarget(binding.elementById(root, formId));
    return candidate !== 0 && isHTML(candidate, 'form') ? candidate : 0;
  }
  for (let ancestor = parentOf(id); ancestor !== 0; ancestor = parentOf(ancestor)) {
    if (isHTML(ancestor, 'form')) {
      return ancestor;
    }
  }
  return 0;
};

export const isDisabled = (id: number): boolean => {
  if (
    !isHTML(id, 'button', 'input', 'select', 'textarea', 'fieldset', 'optgroup', 'option') &&
    !isFormAssociatedCustomElement(id)
  ) {
    return false;
  }
  if (getAttributeValue(id, 'disabled') !== null) {
    return true;
  }
  if (isHTML(id, 'option')) {
    for (let ancestor = parentOf(id); ancestor !== 0; ancestor = parentOf(ancestor)) {
      if (isHTML(ancestor, 'select', 'hr', 'datalist', 'option')) {
        return false;
      }
      if (isHTML(ancestor, 'optgroup')) {
        return getAttributeValue(ancestor, 'disabled') !== null;
      }
    }
    return false;
  }
  for (let ancestor = parentOf(id); ancestor !== 0; ancestor = parentOf(ancestor)) {
    if (isHTML(ancestor, 'fieldset') && getAttributeValue(ancestor, 'disabled') !== null) {
      let legend = 0;
      for (const child of childrenOf(ancestor)) {
        if (isHTML(child, 'legend')) {
          legend = child;
          break;
        }
      }
      if (legend === 0 || !isInclusiveAncestor(legend, id)) {
        return true;
      }
    }
  }
  return false;
};

export const labeledControl = (label: number): number => {
  const target = getAttributeValue(label, 'for');
  if (target !== null) {
    let root = label;
    for (let parent = parentOf(root); parent !== 0; parent = parentOf(parent)) {
      root = parent;
    }
    const candidate = resolveReferenceTarget(binding.elementById(root, target));
    return candidate !== 0 && isLabelable(candidate) ? candidate : 0;
  }
  for (let node = following(label, label); node !== 0; node = following(node, label)) {
    const candidate = resolveReferenceTarget(node);
    if (candidate !== 0 && isLabelable(candidate)) {
      return candidate;
    }
  }
  return 0;
};

const isLabelable = (id: number): boolean =>
  (isHTML(id, ...LABELABLE) && !(isHTML(id, 'input') && inputType(id) === 'hidden')) ||
  isFormAssociatedCustomElement(id);

export const filterScope = (id: number, predicate: (node: number) => boolean): number[] => {
  const matched: number[] = [];
  for (const node of referenceScope(id)) {
    if (predicate(node)) {
      matched.push(node);
    }
  }
  return matched;
};

export const labelsOf = (id: number): number[] => {
  if (!isLabelable(id)) {
    return [];
  }
  return filterScope(id, (node) => isHTML(node, 'label') && labeledControl(node) === id);
};

export const referenceScope = function* (id: number): Generator<number> {
  const scopes = new Set<number>();
  let root = rootOf(id);
  for (let host = shadowHost(root); host !== 0; host = shadowHost(root)) {
    scopes.add(root);
    root = rootOf(host);
  }
  const walk = function* (tree: number, include: boolean): Generator<number> {
    for (let node = tree; node !== 0; node = following(node, tree)) {
      if (include) {
        yield node;
      }
      const shadow = scopes.size > 0 && kindOf(node) === NodeType.ELEMENT ? binding.shadowRoot(node) : 0;
      if (scopes.has(shadow)) {
        yield* walk(shadow, true);
      }
    }
  };
  yield* walk(root, scopes.size === 0 || kindOf(root) === NodeType.DOCUMENT);
};

export const labelsList = (R: Realm, id: number): object => {
  const extra = NodeImpl.extra(Platform.unwrap(wrap(id)!) as NodeImpl);
  return (extra.labels ??= liveNodeList(R, IFACE.NodeList, () => labelsOf(id)));
};

const textareaDefault = (id: number): string => {
  let text = '';
  for (const child of childrenOf(id)) {
    if (kindOf(child) === NodeType.TEXT) {
      text += binding.data(child);
    }
  }
  return text;
};

export const normalizeNewlines = (value: string): string => value.replace(/\r\n?/g, '\n');

export const textareaValue = (id: number): string => {
  const state = peekState(id);
  if (state !== undefined && state.dirtyValue) {
    return state.value;
  }
  return normalizeNewlines(textareaDefault(id));
};

const pendingChanges = new Set<number>();

export const setUserValidity = (id: number, value: boolean): void => {
  if (isHTML(id, 'input', 'select', 'textarea') && (value || peekState(id) !== undefined)) {
    const state = controlState(id);
    state.userValidity = value;
    state.userInput = false;
  }
};

export const noteUserInput = (id: number, committed: boolean): void => {
  if (committed) {
    pendingChanges.delete(id);
  } else if (isHTML(id, 'textarea') || (isHTML(id, 'input') && TEXT_ENTRY.has(inputType(id)))) {
    pendingChanges.add(id);
    controlState(id).userEdited = true;
  }
  if (committed || !isHTML(id, 'input', 'textarea')) {
    setUserValidity(id, true);
  } else {
    controlState(id).userInput = true;
  }
};

export const commitUserInput = (R: Realm, id: number): void => {
  if (pendingChanges.delete(id)) {
    fire(R, wrap(id)!, 'change', { bubbles: true });
  }
  if (peekState(id)?.userInput === true) {
    setUserValidity(id, true);
  }
};

export const resetControl = (R: Realm, id: number): void => {
  setUserValidity(id, false);
  if (isHTML(id, 'input')) {
    const state = controlState(id);
    state.dirtyValue = false;
    state.dirtyChecked = false;
    state.value = sanitize(inputType(id), getAttributeValue(id, 'value') ?? '', id);
    state.checked = getAttributeValue(id, 'checked') !== null;
    state.files = null;
  } else if (isHTML(id, 'textarea')) {
    const state = controlState(id);
    state.dirtyValue = false;
    state.value = normalizeNewlines(textareaDefault(id));
  } else if (isHTML(id, 'select')) {
    for (const option of optionsOf(id)) {
      setSelected(option, getAttributeValue(option, 'selected') !== null);
      controlState(option).dirtySelected = false;
    }
    runSelectedness(id);
    updateSelectedContents(R, id);
  } else if (isHTML(id, 'output')) {
    const state = controlState(id);
    if (state.dirtyValue) {
      state.dirtyValue = false;
      mutations.replaceAllWithText(R, id, state.value);
    }
  }
};

class ValidityStateImpl extends StateImpl<{ element: number }> {}

const validityElement = (self: Platform): number => StateImpl.state(self as ValidityStateImpl).element;

const validityGetter = (key: keyof Validity) => (_: Realm, self: Platform) => validityOf(validityElement(self))[key];

const ValidityState = {
  get_valueMissing: validityGetter('valueMissing'),
  get_typeMismatch: validityGetter('typeMismatch'),
  get_patternMismatch: validityGetter('patternMismatch'),
  get_tooLong: validityGetter('tooLong'),
  get_tooShort: validityGetter('tooShort'),
  get_rangeUnderflow: validityGetter('rangeUnderflow'),
  get_rangeOverflow: validityGetter('rangeOverflow'),
  get_stepMismatch: validityGetter('stepMismatch'),
  get_badInput: validityGetter('badInput'),
  get_customError: validityGetter('customError'),
  get_valid: (_: Realm, self: Platform) => isValid(validityOf(validityElement(self))),
};

const AUTOFILL_FIELDS = new Set(
  'name honorific-prefix given-name additional-name family-name honorific-suffix nickname username new-password current-password one-time-code organization-title organization street-address address-line1 address-line2 address-line3 address-level4 address-level3 address-level2 address-level1 country country-name postal-code cc-name cc-given-name cc-additional-name cc-family-name cc-number cc-exp cc-exp-month cc-exp-year cc-csc cc-type transaction-currency transaction-amount language bday bday-day bday-month bday-year sex url photo'.split(
    ' ',
  ),
);

const CONTACT_FIELDS = new Set(
  'tel tel-country-code tel-national tel-area-code tel-local tel-local-prefix tel-local-suffix tel-extension email impp'.split(
    ' ',
  ),
);

const CONTACT_HINTS = new Set(['home', 'work', 'mobile', 'fax', 'pager']);

const autofillValue = (id: number): string => {
  const tokens = asciiLowercase(getAttributeValue(id, 'autocomplete') ?? '')
    .split(/[\t\n\f\r ]+/)
    .filter((token) => token !== '');
  if (tokens.length === 1 && (tokens[0] === 'on' || tokens[0] === 'off')) {
    return isHTML(id, 'input') && inputType(id) === 'hidden' ? '' : tokens[0];
  }
  if (tokens.length === 1 && tokens[0] === 'webauthn') {
    return 'webauthn';
  }
  let index = tokens.length - (tokens.at(-1) === 'webauthn' ? 2 : 1);
  const field = tokens[index--] ?? '';
  if (!AUTOFILL_FIELDS.has(field) && !CONTACT_FIELDS.has(field)) {
    return '';
  }
  if (CONTACT_FIELDS.has(field) && CONTACT_HINTS.has(tokens[index])) {
    index--;
  }
  if (tokens[index] === 'shipping' || tokens[index] === 'billing') {
    index--;
  }
  if (index === 0 && tokens[0].startsWith('section-')) {
    index--;
  }
  return index === -1 ? tokens.join(' ') : '';
};

const actionURL = (id: number, name: string): string => {
  const action = getAttributeValue(id, name);
  const document = ownerDocumentOf(id);
  if (action === null || action === '') {
    return documentState(document).url;
  }
  return parseURL(document, action)?.href ?? action;
};

const submitterAttributes = {
  get_formAction: (_: Realm, self: Platform) => actionURL(idOfSelf(self), 'formaction'),
  get_formEnctype(_: Realm, self: Platform): string {
    const value = getAttributeValue(idOfSelf(self), 'formenctype');
    return value === null ? '' : formEnctype(value);
  },
  set_formEnctype: (R: Realm, self: Platform, value: string) =>
    setAttributeValue(R, idOfSelf(self), 'formenctype', value),
  get_formMethod(_: Realm, self: Platform): string {
    const value = getAttributeValue(idOfSelf(self), 'formmethod');
    return value === null ? '' : formMethod(value);
  },
  set_formMethod: (R: Realm, self: Platform, value: string) =>
    setAttributeValue(R, idOfSelf(self), 'formmethod', value),
};

const inputImageDimension = (self: Platform, name: 'width' | 'height'): number =>
  inputType(idOfSelf(self)) === 'image' ? imageDimension(idOfSelf(self), name) : 0;

export const validityStateOf = (R: Realm, id: number, owner: object): object =>
  tie(create(R, IFACE.ValidityState, ValidityStateImpl, [{ element: id }]), owner);

const validation = {
  get_willValidate: (_: Realm, self: Platform) => isCandidateForValidation(idOfSelf(self)),
  get_validity(R: Realm, self: Platform): object {
    const extra = NodeImpl.extra(self as NodeImpl);
    return (extra.validity ??= validityStateOf(R, idOfSelf(self), self));
  },
  get_validationMessage: (_: Realm, self: Platform) => validationMessage(idOfSelf(self)),
  checkValidity: (R: Realm, self: Platform) => checkValidity(R, idOfSelf(self)),
  reportValidity: (R: Realm, self: Platform) => checkValidity(R, idOfSelf(self)),
  setCustomValidity(_: Realm, self: Platform, error: string): void {
    controlState(idOfSelf(self)).customValidity = normalizeNewlines(error);
  },
  get_form: (_: Realm, self: Platform) => wrap(retarget(formOwner(idOfSelf(self)), idOfSelf(self))),
  get_labels: (R: Realm, self: Platform): object | null => {
    const id = idOfSelf(self);
    return isLabelable(id) ? labelsList(R, id) : null;
  },
};

const selectionTarget = (R: Realm, id: number): ControlState => {
  const state = selectionInfo(id);
  if (state === null) {
    throw domException(R, 'InvalidStateError', 'The input element does not support selection.');
  }
  return state;
};

const selectionInfo = (id: number): ControlState | null => {
  if (isHTML(id, 'input') && !SELECTION_TYPES.has(inputType(id))) {
    return null;
  }
  const state = controlState(id);
  const length = controlValue(id).length;
  state.selectionStart = Math.min(state.selectionStart, length);
  state.selectionEnd = Math.min(state.selectionEnd, length);
  return state;
};

export const controlValue = (id: number): string => (isHTML(id, 'textarea') ? textareaValue(id) : inputValue(id));

const setSelectionRange = (R: Realm, id: number, start: number, end: number, direction: string | undefined): void => {
  const state = selectionTarget(R, id);
  state.selectionSet = true;
  const length = controlValue(id).length;
  const clampedEnd = Math.min(end, length);
  const clampedStart = Math.min(start, clampedEnd);
  updateSelection(
    R,
    id,
    state,
    clampedStart,
    clampedEnd,
    direction === 'forward' || direction === 'backward' ? direction : 'none',
  );
};

const updateSelection = (
  R: Realm,
  id: number,
  state: ControlState,
  start: number,
  end: number,
  direction: ControlState['selectionDirection'],
): void => {
  if (state.selectionStart !== start || state.selectionEnd !== end || state.selectionDirection !== direction) {
    state.selectionStart = start;
    state.selectionEnd = end;
    state.selectionDirection = direction;
    queueSelectEvent(R, id);
  }
};

const queueSelectEvent = (R: Realm, id: number): void => {
  const element = wrap(id)!;
  hooks.setTimeout(R, () => fire(R, element, 'select', { bubbles: true }), 0);
};

const setRangeText = (
  R: Realm,
  id: number,
  replacement: string,
  start?: number,
  end?: number,
  mode = 'preserve',
): void => {
  const state = selectionTarget(R, id);
  const value = controlValue(id);
  if (isHTML(id, 'textarea')) {
    replacement = normalizeNewlines(replacement);
  }
  let rangeStart = start ?? state.selectionStart;
  let rangeEnd = end ?? state.selectionEnd;
  if (start !== undefined && end !== undefined && start > end) {
    throw domException(R, 'IndexSizeError', 'The start offset is greater than the end offset.');
  }
  rangeStart = Math.min(rangeStart, value.length);
  rangeEnd = Math.min(rangeEnd, value.length);
  let selectionStart = state.selectionStart;
  let selectionEnd = state.selectionEnd;
  const newValue = value.slice(0, rangeStart) + replacement + value.slice(rangeEnd);
  if (isHTML(id, 'textarea')) {
    state.value = newValue;
    state.dirtyValue = true;
  } else {
    state.value = sanitize(inputType(id), newValue, id);
    state.dirtyValue = true;
  }
  opaqueRangeReplacement(id, value, rangeStart, Math.max(0, rangeEnd - rangeStart), replacement.length);
  const newEnd = rangeStart + replacement.length;
  switch (mode) {
    case 'select':
      selectionStart = rangeStart;
      selectionEnd = newEnd;
      break;
    case 'start':
      selectionStart = rangeStart;
      selectionEnd = rangeStart;
      break;
    case 'end':
      selectionStart = newEnd;
      selectionEnd = newEnd;
      break;
    default: {
      const delta = replacement.length - (rangeEnd - rangeStart);
      if (selectionStart > rangeEnd) {
        selectionStart += delta;
      } else if (selectionStart > rangeStart) {
        selectionStart = rangeStart;
      }
      if (selectionEnd > rangeEnd) {
        selectionEnd += delta;
      } else if (selectionEnd > rangeStart) {
        selectionEnd = newEnd;
      }
    }
  }
  updateSelection(R, id, state, selectionStart, selectionEnd, 'none');
};

const selectionMembers = {
  select(R: Realm, self: Platform): void {
    const id = idOfSelf(self);
    if (
      isHTML(id, 'input') &&
      !SELECTION_TYPES.has(inputType(id)) &&
      inputType(id) !== 'email' &&
      inputType(id) !== 'number'
    ) {
      return;
    }
    const state = controlState(id);
    state.selectionSet = true;
    updateSelection(R, id, state, 0, controlValue(id).length, 'none');
  },
  get_selectionStart(_: Realm, self: Platform): number | null {
    return selectionInfo(idOfSelf(self))?.selectionStart ?? null;
  },
  set_selectionStart(R: Realm, self: Platform, value: number | null): void {
    const id = idOfSelf(self);
    const state = selectionTarget(R, id);
    const start = value ?? 0;
    setSelectionRange(R, id, start, Math.max(start, state.selectionEnd), state.selectionDirection);
  },
  get_selectionEnd(_: Realm, self: Platform): number | null {
    return selectionInfo(idOfSelf(self))?.selectionEnd ?? null;
  },
  set_selectionEnd(R: Realm, self: Platform, value: number | null): void {
    const id = idOfSelf(self);
    const state = selectionTarget(R, id);
    setSelectionRange(R, id, state.selectionStart, value ?? 0, state.selectionDirection);
  },
  get_selectionDirection(_: Realm, self: Platform): string | null {
    return selectionInfo(idOfSelf(self))?.selectionDirection ?? null;
  },
  set_selectionDirection(R: Realm, self: Platform, value: string | null): void {
    const id = idOfSelf(self);
    const state = selectionTarget(R, id);
    setSelectionRange(R, id, state.selectionStart, state.selectionEnd, value ?? undefined);
  },
  setSelectionRange(R: Realm, self: Platform, start: number, end: number, direction: string | undefined): void {
    controlState(idOfSelf(self)).selectionSet = true;
    setSelectionRange(R, idOfSelf(self), start, end, direction);
  },
  setRangeText(R: Realm, self: Platform, replacement: string, start?: number, end?: number, mode?: string): void {
    controlState(idOfSelf(self)).selectionSet = true;
    setRangeText(R, idOfSelf(self), replacement, start, end, mode);
  },
};

const HTMLInputElement = {
  ...validation,
  ...selectionMembers,
  get_type: (_: Realm, self: Platform) => inputType(idOfSelf(self)),
  set_type: (R: Realm, self: Platform, value: string) => setAttributeValue(R, idOfSelf(self), 'type', value),
  get_value: (_: Realm, self: Platform) => inputValue(idOfSelf(self)),
  set_value: (R: Realm, self: Platform, value: string) => setInputValue(R, idOfSelf(self), value),
  get_checked: (_: Realm, self: Platform) => isChecked(idOfSelf(self)),
  set_checked(_: Realm, self: Platform, value: boolean): void {
    const id = idOfSelf(self);
    initializeChecked(id);
    setChecked(id, value, true);
  },
  get_indeterminate: (_: Realm, self: Platform) => peekState(idOfSelf(self))?.indeterminate ?? false,
  set_indeterminate(_: Realm, self: Platform, value: boolean): void {
    controlState(idOfSelf(self)).indeterminate = value;
  },
  get_files(R: Realm, self: Platform): object | null {
    const id = idOfSelf(self);
    if (inputType(id) !== 'file') {
      return null;
    }
    const state = controlState(id);
    return (state.files ??= createFileList(R, []));
  },
  set_files(_: Realm, self: Platform, files: object | null): void {
    const id = idOfSelf(self);
    if (inputType(id) === 'file' && files !== null) {
      controlState(id).files = files;
    }
  },
  get_valueAsNumber(_: Realm, self: Platform): number {
    const id = idOfSelf(self);
    return NUMERIC_INPUTS[inputType(id)]?.parse(inputValue(id)) ?? Number.NaN;
  },
  set_valueAsNumber(R: Realm, self: Platform, value: number): void {
    const id = idOfSelf(self);
    if (value === Infinity || value === -Infinity) {
      throw typeError(R, 'The value is not finite.');
    }
    const input = NUMERIC_INPUTS[inputType(id)];
    if (input === undefined) {
      throw domException(R, 'InvalidStateError', 'This input element does not support valueAsNumber.');
    }
    setInputValue(R, id, Number.isNaN(value) ? '' : input.format(value));
  },
  get_valueAsDate(R: Realm, self: Platform): object | null {
    const id = idOfSelf(self);
    const type = inputType(id);
    const number = DATE_INPUTS.has(type) ? NUMERIC_INPUTS[type]!.parse(inputValue(id)) : null;
    if (number === null) {
      return null;
    }
    const RealmDate = (R.global.Date as DateConstructor | undefined) ?? Date;
    return new RealmDate(
      type === 'month' ? utcDate(Math.floor(number / 12) + 1970, ((number % 12) + 12) % 12, 1) : number,
    );
  },
  set_valueAsDate(R: Realm, self: Platform, value: object | null): void {
    const id = idOfSelf(self);
    const type = inputType(id);
    if (!DATE_INPUTS.has(type)) {
      throw domException(R, 'InvalidStateError', 'This input element does not support valueAsDate.');
    }
    let time = Number.NaN;
    if (value !== null) {
      try {
        time = Date.prototype.getTime.call(value);
      } catch {
        throw typeError(R, 'The value is not a Date object.');
      }
    }
    if (Number.isNaN(time)) {
      setInputValue(R, id, '');
      return;
    }
    const date = new Date(time);
    const number = type === 'month' ? (date.getUTCFullYear() - 1970) * 12 + date.getUTCMonth() : time;
    setInputValue(R, id, NUMERIC_INPUTS[type]!.format(number));
  },
  stepUp: (R: Realm, self: Platform, n: number) => stepBy(R, idOfSelf(self), n, true),
  stepDown: (R: Realm, self: Platform, n: number) => stepBy(R, idOfSelf(self), n, false),
  get_list(_: Realm, self: Platform): object | null {
    const id = idOfSelf(self);
    const list = getAttributeValue(id, 'list');
    if (list === null) {
      return null;
    }
    let root = id;
    for (let parent = parentOf(root); parent !== 0; parent = parentOf(parent)) {
      root = parent;
    }
    const candidate = resolveReferenceTarget(binding.elementById(root, list));
    return candidate !== 0 && isHTML(candidate, 'datalist') ? wrap(retarget(candidate, id)) : null;
  },
  showPicker: (R: Realm, self: Platform) => showPicker(R, idOfSelf(self)),
  get_width: (_: Realm, self: Platform) => inputImageDimension(self, 'width'),
  get_height: (_: Realm, self: Platform) => inputImageDimension(self, 'height'),
  get_size: (_: Realm, self: Platform) => reflect.unsignedLong(self, 'size', 20, true, undefined),
  set_size: (R: Realm, self: Platform, value: number) =>
    reflect.setUnsignedLong(R, self, 'size', value, 20, true, false),
  get_autocomplete: (_: Realm, self: Platform) => autofillValue(idOfSelf(self)),
  ...submitterAttributes,
};

const HTMLTextAreaElement = {
  ...validation,
  ...selectionMembers,
  get_autocomplete: (_: Realm, self: Platform) => autofillValue(idOfSelf(self)),
  get_type: () => 'textarea',
  get_defaultValue: (_: Realm, self: Platform) => textareaDefault(idOfSelf(self)),
  set_defaultValue: (R: Realm, self: Platform, value: string) => mutations.replaceAllWithText(R, idOfSelf(self), value),
  get_value: (_: Realm, self: Platform) => textareaValue(idOfSelf(self)),
  set_value(_: Realm, self: Platform, value: string): void {
    const id = idOfSelf(self);
    const state = controlState(id);
    const old = textareaValue(id);
    state.value = normalizeNewlines(value);
    state.dirtyValue = true;
    state.userEdited = false;
    if (old !== state.value) {
      opaqueRangeReplacement(id, old, 0, old.length, state.value.length);
      state.selectionStart = state.value.length;
      state.selectionEnd = state.value.length;
      state.selectionDirection = 'none';
      controlState(id).selectionSet = true;
    }
  },
  get_textLength: (_: Realm, self: Platform) => textareaValue(idOfSelf(self)).length,
};

class OptionsCollectionImpl extends HTMLCollectionImpl {}

const HTMLSelectElement = {
  ...validation,
  get_autocomplete: (_: Realm, self: Platform) => autofillValue(idOfSelf(self)),
  get_type: (_: Realm, self: Platform) => (isMultiple(idOfSelf(self)) ? 'select-multiple' : 'select-one'),
  get_options(R: Realm, self: Platform): object {
    const extra = NodeImpl.extra(self as NodeImpl);
    return (extra.options ??= optionsCollection(R, idOfSelf(self)));
  },
  get_length: (_: Realm, self: Platform) => optionsOf(idOfSelf(self)).length,
  set_length: (R: Realm, self: Platform, length: number) => setLength(R, idOfSelf(self), length),
  item: (_: Realm, self: Platform, index: number) => wrap(optionsOf(idOfSelf(self))[index] ?? 0),
  indexedGetter: (_: Realm, self: Platform, index: number) => wrap(optionsOf(idOfSelf(self))[index] ?? 0),
  indexedSetter: (R: Realm, self: Platform, index: number, option: object | null) =>
    setOptionAt(R, idOfSelf(self), index, option),
  namedItem(_: Realm, self: Platform, name: string): object | null {
    if (name === '') {
      return null;
    }
    const option = optionsOf(idOfSelf(self)).find(
      (id) => getAttributeValue(id, 'id') === name || getAttributeValue(id, 'name') === name,
    );
    return option === undefined ? null : wrap(option);
  },
  add: (R: Realm, self: Platform, element: object, before: object | number | null) =>
    addOption(R, idOfSelf(self), element, before),
  remove(R: Realm, self: Platform, index?: number): void {
    const id = idOfSelf(self);
    if (index === undefined) {
      mutations.remove(R, id);
      return;
    }
    const option = optionsOf(id)[index];
    if (option !== undefined) {
      mutations.remove(R, option);
      runSelectedness(id);
    }
  },
  get_selectedOptions(R: Realm, self: Platform): object {
    const extra = NodeImpl.extra(self as NodeImpl);
    return (extra.selectedOptions ??= selectedOptionsCollection(R, idOfSelf(self)));
  },
  get_selectedIndex: (_: Realm, self: Platform) => selectedIndex(idOfSelf(self)),
  set_selectedIndex(R: Realm, self: Platform, index: number): void {
    const select = idOfSelf(self);
    settleSelectedness(select);
    const options = optionsOf(select);
    for (let i = 0; i < options.length; i++) {
      setSelected(options[i], i === index);
      if (i === index) {
        controlState(options[i]).dirtySelected = true;
      }
    }
    updateSelectedContents(R, select);
  },
  get_value: (_: Realm, self: Platform) => selectValue(idOfSelf(self)),
  set_value(R: Realm, self: Platform, value: string): void {
    const select = idOfSelf(self);
    settleSelectedness(select);
    let found = false;
    for (const option of optionsOf(select)) {
      const match = !found && optionValue(option) === value;
      setSelected(option, match);
      if (match) {
        controlState(option).dirtySelected = true;
        found = true;
      }
    }
    updateSelectedContents(R, select);
  },
  showPicker: (R: Realm, self: Platform) => showPicker(R, idOfSelf(self)),
};

const HTMLOptionsCollection = {
  get_length: (_: Realm, self: Platform) => collectionIds(StateImpl.state(self as OptionsCollectionImpl)).length,
  set_length: (R: Realm, self: Platform, length: number) =>
    setLength(R, StateImpl.state(self as OptionsCollectionImpl).root, length),
  indexedSetter: (R: Realm, self: Platform, index: number, option: object | null) =>
    setOptionAt(R, StateImpl.state(self as OptionsCollectionImpl).root, index, option),
  add: (R: Realm, self: Platform, element: object, before: object | number | null) =>
    addOption(R, StateImpl.state(self as OptionsCollectionImpl).root, element, before),
  remove(R: Realm, self: Platform, index: number): void {
    const select = StateImpl.state(self as OptionsCollectionImpl).root;
    const option = optionsOf(select)[index];
    if (option !== undefined) {
      mutations.remove(R, option);
      runSelectedness(select);
    }
  },
  get_selectedIndex: (_: Realm, self: Platform) => selectedIndex(StateImpl.state(self as OptionsCollectionImpl).root),
  set_selectedIndex: (R: Realm, self: Platform, index: number) =>
    HTMLSelectElement.set_selectedIndex(
      R,
      Platform.unwrap(wrap(StateImpl.state(self as OptionsCollectionImpl).root)!)!,
      index,
    ),
};

const HTMLOptionElement = {
  get_form(_: Realm, self: Platform): object | null {
    const select = selectOf(idOfSelf(self));
    return select === 0 ? null : wrap(retarget(formOwner(select), idOfSelf(self)));
  },
  get_label(_: Realm, self: Platform): string {
    const id = idOfSelf(self);
    return getAttributeValue(id, 'label') ?? optionText(id);
  },
  get_selected: (_: Realm, self: Platform) => isOptionSelected(idOfSelf(self)),
  set_selected(R: Realm, self: Platform, value: boolean): void {
    const id = idOfSelf(self);
    const select = selectOf(id);
    if (value && select !== 0 && !isMultiple(select)) {
      selectOption(select, id);
    } else {
      setSelected(id, value);
      controlState(id).dirtySelected = true;
      if (select !== 0) {
        runSelectedness(select);
      }
    }
    if (select !== 0) {
      updateSelectedContents(R, select);
    }
  },
  get_value: (_: Realm, self: Platform) => optionValue(idOfSelf(self)),
  get_text: (_: Realm, self: Platform) => optionText(idOfSelf(self)),
  set_text: (R: Realm, self: Platform, value: string) => mutations.replaceAllWithText(R, idOfSelf(self), value),
  get_index(_: Realm, self: Platform): number {
    const id = idOfSelf(self);
    const select = selectOf(id);
    return select === 0 ? 0 : optionsOf(select).indexOf(id);
  },
  factory_Option(
    R: Realm,
    _newTarget: AnyConstructor,
    text: string,
    value: string | undefined,
    defaultSelected: boolean,
    selected: boolean,
  ): object {
    const id = binding.createElement(R.document, 'option');
    if (text !== '') {
      mutations.append(R, binding.createText(R.document, text), id);
    }
    if (value !== undefined) {
      setAttributeValue(R, id, 'value', value);
    }
    if (defaultSelected) {
      setAttributeValue(R, id, 'selected', '');
    }
    setSelected(id, selected);
    return wrap(id)!;
  },
};

export const buttonType = (id: number): string => {
  const value = asciiLowercase(getAttributeValue(id, 'type') ?? '');
  if (value === 'reset' || value === 'button' || value === 'submit') {
    return value;
  }
  const parent = parentOf(id);
  return getAttributeValue(id, 'command') === null &&
    getAttributeValue(id, 'commandfor') === null &&
    (parent === 0 || !isHTML(parent, 'select'))
    ? 'submit'
    : 'button';
};

const HTMLButtonElement = {
  ...validation,
  ...submitterAttributes,
  get_type: (_: Realm, self: Platform) => buttonType(idOfSelf(self)),
};

const formElements = (R: Realm, form: number): object => {
  const filter = (id: number): boolean =>
    isListed(id) && !(isHTML(id, 'input') && inputType(id) === 'image') && formOwner(id) === form;
  return createCollection(R, form, filter, {
    iface: IFACE.HTMLFormControlsCollection,
    attributeSensitive: true,
    source: () => filterScope(form, filter),
  });
};

export const resetForm = (R: Realm, form: number): void => {
  if (!fire(R, wrap(form)!, 'reset', { bubbles: true, cancelable: true })) {
    return;
  }
  for (const id of submittableElements(form)) {
    if (isHTML(id, ...RESETTABLE)) {
      resetControl(R, id);
    } else if (isFormAssociatedCustomElement(id)) {
      enqueueFormReset(id);
    }
  }
};

const pastNames = new Map<number, Map<string, number>>();

const pastNamesOf = (form: number): Map<string, number> => {
  let names = pastNames.get(form);
  if (names === undefined) {
    names = new Map();
    pastNames.set(form, names);
  }
  for (const [name, element] of names) {
    if (formOwner(element) !== form) {
      names.delete(name);
    }
  }
  return names;
};

export const forgetPastNames = (ids: Iterable<number>): void => {
  if (pastNames.size !== 0) {
    for (const id of ids) {
      pastNames.delete(id);
    }
  }
};

const HTMLFormElement = {
  get_elements(R: Realm, self: Platform): object {
    const extra = NodeImpl.extra(self as NodeImpl);
    return (extra.elements ??= formElements(R, idOfSelf(self)));
  },
  get_length: (R: Realm, self: Platform) =>
    collectionIds(StateImpl.state(Platform.unwrap(HTMLFormElement.get_elements(R, self))! as HTMLCollectionImpl))
      .length,
  indexedGetter(R: Realm, self: Platform, index: number): object | null {
    const ids = collectionIds(
      StateImpl.state(Platform.unwrap(HTMLFormElement.get_elements(R, self))! as HTMLCollectionImpl),
    );
    return index < ids.length ? wrap(ids[index]) : null;
  },
  namedGetter(R: Realm, self: Platform, name: string): object | null {
    const form = idOfSelf(self);
    const found = HTMLFormControlsCollection.namedItem(
      R,
      Platform.unwrap(HTMLFormElement.get_elements(R, self))!,
      name,
    );
    const past = pastNamesOf(form);
    if (found === null) {
      const element = past.get(name) ?? 0;
      return element !== 0 ? wrap(element) : null;
    }
    const element = nodeId(found);
    if (element !== 0) {
      past.set(name, element);
    }
    return found;
  },
  supportedPropertyNames(R: Realm, self: Platform): string[] {
    const names = new Set<string>(pastNamesOf(idOfSelf(self)).keys());
    const ids = collectionIds(
      StateImpl.state(Platform.unwrap(HTMLFormElement.get_elements(R, self))! as HTMLCollectionImpl),
    );
    for (const id of ids) {
      const own = getAttributeValue(id, 'id');
      if (own !== null && own !== '') {
        names.add(own);
      }
      const elementName = getAttributeValue(id, 'name');
      if (elementName !== null && elementName !== '') {
        names.add(elementName);
      }
    }
    return Array.from(names);
  },
  isSupportedPropertyName(R: Realm, self: Platform, name: string): boolean {
    if (name === '') {
      return false;
    }
    if (pastNamesOf(idOfSelf(self)).has(name)) {
      return true;
    }
    const ids = collectionIds(
      StateImpl.state(Platform.unwrap(HTMLFormElement.get_elements(R, self))! as HTMLCollectionImpl),
    );
    return ids.some((id) => getAttributeValue(id, 'id') === name || getAttributeValue(id, 'name') === name);
  },
  submit: (R: Realm, self: Platform) => submitForm(R, idOfSelf(self), idOfSelf(self), true),
  requestSubmit(R: Realm, self: Platform, submitter: object | null): void {
    const form = idOfSelf(self);
    let submitterId = form;
    if (submitter !== null) {
      submitterId = nodeId(submitter);
      if (!isSubmitButton(submitterId)) {
        throw typeError(R, 'The submitter is not a submit button.');
      }
      if (formOwner(submitterId) !== form) {
        throw domException(R, 'NotFoundError', 'The submitter is not owned by this form.');
      }
    }
    submitForm(R, form, submitterId, false);
  },
  reset: (R: Realm, self: Platform) => resetForm(R, idOfSelf(self)),
  checkValidity(R: Realm, self: Platform): boolean {
    return submittableElements(idOfSelf(self))
      .map((id) => checkValidity(R, id))
      .every(Boolean);
  },
  reportValidity(R: Realm, self: Platform): boolean {
    return HTMLFormElement.checkValidity(R, self);
  },
  get_method: (_: Realm, self: Platform) => formMethod(getAttributeValue(idOfSelf(self), 'method')),
  set_method: (R: Realm, self: Platform, value: string) => setAttributeValue(R, idOfSelf(self), 'method', value),
  get_enctype: (_: Realm, self: Platform) => formEnctype(getAttributeValue(idOfSelf(self), 'enctype')),
  set_enctype: (R: Realm, self: Platform, value: string) => setAttributeValue(R, idOfSelf(self), 'enctype', value),
  get_encoding: (_: Realm, self: Platform) => formEnctype(getAttributeValue(idOfSelf(self), 'enctype')),
  set_encoding: (R: Realm, self: Platform, value: string) => setAttributeValue(R, idOfSelf(self), 'enctype', value),
  get_autocomplete(_: Realm, self: Platform): string {
    return asciiLowercase(getAttributeValue(idOfSelf(self), 'autocomplete') ?? '') === 'off' ? 'off' : 'on';
  },
  set_autocomplete: (R: Realm, self: Platform, value: string) =>
    setAttributeValue(R, idOfSelf(self), 'autocomplete', value),
  get_action: (_: Realm, self: Platform) => actionURL(idOfSelf(self), 'action'),
};

const HTMLLabelElement = {
  get_control: (_: Realm, self: Platform) => wrap(retarget(labeledControl(idOfSelf(self)), idOfSelf(self))),
  get_form(_: Realm, self: Platform): object | null {
    const control = labeledControl(idOfSelf(self));
    return control === 0 ? null : wrap(retarget(formOwner(control), idOfSelf(self)));
  },
};

const HTMLFieldSetElement = {
  ...validation,
  get_type: () => 'fieldset',
  get_elements(R: Realm, self: Platform): object {
    const extra = NodeImpl.extra(self as NodeImpl);
    const fieldset = idOfSelf(self);
    return (extra.elements ??= createCollection(R, fieldset, (id) => isListed(id), {
      attributeSensitive: true,
    }));
  },
};

const HTMLOutputElement = {
  ...validation,
  get_type: () => 'output',
  get_defaultValue(_: Realm, self: Platform): string {
    const id = idOfSelf(self);
    const state = peekState(id);
    return state !== undefined && state.dirtyValue ? state.value : (binding.textContent(id) ?? '');
  },
  set_defaultValue(R: Realm, self: Platform, value: string): void {
    const id = idOfSelf(self);
    const state = peekState(id);
    if (state !== undefined && state.dirtyValue) {
      state.value = value;
      return;
    }
    mutations.replaceAllWithText(R, id, value);
  },
  get_value: (_: Realm, self: Platform) => binding.textContent(idOfSelf(self)) ?? '',
  set_value(R: Realm, self: Platform, value: string): void {
    const id = idOfSelf(self);
    const state = controlState(id);
    if (!state.dirtyValue) {
      state.value = binding.textContent(id) ?? '';
      state.dirtyValue = true;
    }
    mutations.replaceAllWithText(R, id, value);
  },
};

const numberAttribute = (id: number, name: string): number | null => {
  const value = getAttributeValue(id, name);
  return value === null ? null : parseFloatingPoint(value);
};

const meterValues = (id: number): Record<'min' | 'max' | 'value' | 'low' | 'high' | 'optimum', number> => {
  const min = numberAttribute(id, 'min') ?? 0;
  const max = Math.max(numberAttribute(id, 'max') ?? 1, min);
  const clamp = (value: number): number => Math.min(Math.max(value, min), max);
  const low = clamp(numberAttribute(id, 'low') ?? min);
  return {
    min,
    max,
    value: clamp(numberAttribute(id, 'value') ?? 0),
    low,
    high: Math.max(clamp(numberAttribute(id, 'high') ?? max), low),
    optimum: clamp(numberAttribute(id, 'optimum') ?? (min + max) / 2),
  };
};

const meterGetter = (key: keyof ReturnType<typeof meterValues>) => (_: Realm, self: Platform) =>
  meterValues(idOfSelf(self))[key];

const HTMLMeterElement = {
  get_value: meterGetter('value'),
  get_min: meterGetter('min'),
  get_max: meterGetter('max'),
  get_low: meterGetter('low'),
  get_high: meterGetter('high'),
  get_optimum: meterGetter('optimum'),
  get_labels: validation.get_labels,
};

const progressMax = (id: number): number => {
  const max = numberAttribute(id, 'max');
  return max !== null && max > 0 ? max : 1;
};

const progressValue = (id: number): number => {
  const value = numberAttribute(id, 'value');
  return Math.min(value !== null && value > 0 ? value : 0, progressMax(id));
};

const HTMLProgressElement = {
  get_value: (_: Realm, self: Platform) => progressValue(idOfSelf(self)),
  get_position(_: Realm, self: Platform): number {
    const id = idOfSelf(self);
    return getAttributeValue(id, 'value') === null ? -1 : progressValue(id) / progressMax(id);
  },
  get_labels: validation.get_labels,
};

const HTMLObjectElement = { ...validation };

const HTMLDataListElement = {
  get_options(R: Realm, self: Platform): object {
    const extra = NodeImpl.extra(self as NodeImpl);
    return (extra.options ??= createCollection(R, idOfSelf(self), (id) => isHTML(id, 'option')));
  },
};

const HTMLLegendElement = {
  get_form(_: Realm, self: Platform): object | null {
    const parent = parentOf(idOfSelf(self));
    return parent !== 0 && isHTML(parent, 'fieldset') ? wrap(retarget(formOwner(parent), parent)) : null;
  },
};

const HTMLFormControlsCollection = {
  namedItem(R: Realm, self: Platform, name: string): object | null {
    if (name === '') {
      return null;
    }
    const state = collectionState(self);
    const matches = (): number[] => collectionIds(state).filter((id) => namedMatch(id, name));
    const found = matches();
    if (found.length === 0) {
      return null;
    }
    return found.length === 1 ? wrap(found[0]) : liveNodeList(R, IFACE.RadioNodeList, matches);
  },
  supportedPropertyNames: HTMLCollection.supportedPropertyNames,
};

const radiosOf = (self: Platform): number[] =>
  nodeListIds(self).filter((id) => isHTML(id, 'input') && inputType(id) === 'radio');

const RadioNodeList = {
  get_value(_: Realm, self: Platform): string {
    const checked = radiosOf(self).find(isChecked);
    return checked === undefined ? '' : (getAttributeValue(checked, 'value') ?? 'on');
  },
  set_value(_: Realm, self: Platform, value: string): void {
    const element = radiosOf(self).find((id) => {
      const own = getAttributeValue(id, 'value');
      return value === 'on' ? own === null || own === value : own === value;
    });
    if (element !== undefined) {
      setChecked(element, true, true);
    }
  },
};

const FormData = {
  construct(R: Realm, newTarget: AnyConstructor, form: object | undefined, submitter: object | null): object {
    let entries: Entry[] = [];
    if (form !== undefined) {
      const formId = nodeId(form);
      const submitterId = submitter === null ? 0 : nodeId(submitter);
      if (submitterId !== 0) {
        if (!isSubmitButton(submitterId)) {
          throw typeError(R, 'The submitter is not a submit button.');
        }
        if (formOwner(submitterId) !== formId) {
          throw domException(R, 'NotFoundError', 'The submitter does not belong to the form.');
        }
      }
      const list = constructEntryList(R, formId, submitterId);
      if (list === null) {
        throw domException(R, 'InvalidStateError', 'The form is already constructing an entry list.');
      }
      entries = list;
    }
    return create(R, IFACE.FormData, FormDataImpl, [{ entries }], newTarget);
  },
  append(R: Realm, self: Platform, name: string, value: string | object, filename?: string): void {
    entriesOf(self).push([name, entryValue(R, value, filename)]);
  },
  delete(_: Realm, self: Platform, name: string): void {
    const entries = entriesOf(self);
    let write = 0;
    for (let index = 0; index < entries.length; index++) {
      if (entries[index][0] !== name) {
        entries[write++] = entries[index];
      }
    }
    entries.length = write;
  },
  get: (_: Realm, self: Platform, name: string) => entriesOf(self).find(([key]) => key === name)?.[1] ?? null,
  getAll: (_: Realm, self: Platform, name: string) =>
    entriesOf(self)
      .filter(([key]) => key === name)
      .map(([, value]) => value),
  has: (_: Realm, self: Platform, name: string) => entriesOf(self).some(([key]) => key === name),
  set(R: Realm, self: Platform, name: string, value: string | object, filename?: string): void {
    const entries = entriesOf(self);
    const entry: Entry = [name, entryValue(R, value, filename)];
    let first = -1;
    let write = 0;
    for (let index = 0; index < entries.length; index++) {
      if (entries[index][0] === name) {
        if (first === -1) {
          first = write;
          entries[write++] = entry;
        }
      } else {
        entries[write++] = entries[index];
      }
    }
    if (first === -1) {
      entries.push(entry);
    } else {
      entries.length = write;
    }
  },
  pairs: (_: Realm, self: Platform) => entriesOf(self),
};

export const formImplementations = {
  HTMLInputElement,
  HTMLTextAreaElement,
  HTMLSelectElement,
  HTMLOptionsCollection,
  HTMLOptionElement,
  HTMLButtonElement,
  HTMLFormElement,
  HTMLFormControlsCollection,
  RadioNodeList,
  FormData,
  HTMLLabelElement,
  HTMLFieldSetElement,
  HTMLOutputElement,
  HTMLMeterElement,
  HTMLProgressElement,
  HTMLObjectElement,
  HTMLDataListElement,
  HTMLLegendElement,
  ValidityState,
};

export const hasActivationBehavior = (id: number): boolean => {
  if (isHTML(id, 'input')) {
    return true;
  }
  if (isHTML(id, 'button')) {
    return !isDisabled(id);
  }
  if (isHTML(id, 'label')) {
    return labeledControl(id) !== 0;
  }
  if (isHTML(id, 'summary')) {
    return true;
  }
  return isHTML(id, 'a', 'area') && getAttributeValue(id, 'href') !== null;
};

export const legacyPreActivation = (_R: Realm, id: number): unknown => {
  if (!isHTML(id, 'input')) {
    return undefined;
  }
  const type = inputType(id);
  if (type === 'checkbox') {
    initializeChecked(id);
    const state = controlState(id);
    const old = { checked: state.checked, indeterminate: state.indeterminate };
    state.indeterminate = false;
    setChecked(id, !state.checked, true);
    return old;
  }
  if (type === 'radio') {
    initializeChecked(id);
    const previouslyChecked = [id, ...radioGroup(id)].find(isChecked) ?? 0;
    const old = { checked: isChecked(id), previous: previouslyChecked };
    if (old.checked) {
      unchangedRadios.add(id);
    }
    setChecked(id, true, true);
    return old;
  }
  return undefined;
};

export const legacyCanceledActivation = (_R: Realm, id: number, saved: unknown): void => {
  if (saved === undefined || !isHTML(id, 'input')) {
    return;
  }
  const type = inputType(id);
  const state = controlState(id);
  unchangedRadios.delete(id);
  if (type === 'checkbox') {
    const old = saved as { checked: boolean; indeterminate: boolean };
    state.checked = old.checked;
    state.indeterminate = old.indeterminate;
  } else if (type === 'radio') {
    const old = saved as { checked: boolean; previous: number };
    if (old.previous !== 0 && radioGroup(id).includes(old.previous)) {
      setChecked(old.previous, true, true);
    } else {
      state.checked = old.checked;
    }
  }
};

const isInteractive = (id: number): boolean => {
  if (kindOf(id) !== NodeType.ELEMENT || namespaceOf(id) !== NamespaceCode.HTML) {
    return false;
  }
  switch (elementLocalName(id)) {
    case 'a':
      return getAttributeValue(id, 'href') !== null;
    case 'audio':
    case 'video':
      return getAttributeValue(id, 'controls') !== null;
    case 'img':
      return getAttributeValue(id, 'usemap') !== null;
    case 'input':
      return inputType(id) !== 'hidden';
    case 'button':
    case 'details':
    case 'embed':
    case 'iframe':
    case 'label':
    case 'select':
    case 'textarea':
      return true;
    default:
      return false;
  }
};

const unchangedRadios = new Set<number>();

const PICKER_TYPES = new Set(['color', 'date', 'datetime-local', 'file', 'month', 'time', 'week']);

const showPickerIfApplicable = (id: number): boolean => {
  const global = realmOfNode(id);
  if (!hasTransientActivation(global) || !isMutable(id)) {
    return false;
  }
  consumeUserActivation(global);
  return true;
};

const skippedOrNotRendered = (id: number): boolean => {
  if (!isBeingRendered(id)) {
    return true;
  }
  for (let ancestor = parentOf(id); ancestor !== 0; ancestor = parentOf(ancestor)) {
    if (kindOf(ancestor) === NodeType.ELEMENT && binding.computedValue(ancestor, 'content-visibility') === 'hidden') {
      return true;
    }
  }
  return false;
};

const showPicker = (R: Realm, id: number): void => {
  if (!isMutable(id)) {
    throw domException(R, 'InvalidStateError', 'The element is not mutable.');
  }
  const global = realmOfNode(id);
  if (!sameOriginWithTop(global) && (isHTML(id, 'select') || !['file', 'color'].includes(inputType(id)))) {
    throw domException(R, 'SecurityError', 'showPicker() is not allowed in a cross-origin iframe.');
  }
  if (!hasTransientActivation(global)) {
    throw domException(R, 'NotAllowedError', 'showPicker() requires a user gesture.');
  }
  if (isHTML(id, 'select') && skippedOrNotRendered(id)) {
    throw domException(R, 'NotSupportedError', 'The select element is not being rendered.');
  }
  if (showPickerIfApplicable(id) && isHTML(id, 'select')) {
    showSelectPicker(R, id);
  }
};

export const activationBehavior = (R: Realm, id: number, event: Platform): boolean => {
  const connected = (read(id, NodeField.KIND) & NodeFlag.CONNECTED) !== 0;
  if (isHTML(id, 'input')) {
    const type = inputType(id);
    if (isDisabled(id) && type !== 'checkbox' && type !== 'radio') {
      return false;
    }
    if (PICKER_TYPES.has(type)) {
      return showPickerIfApplicable(id);
    }
    if (type === 'checkbox' || type === 'radio') {
      const unchanged = unchangedRadios.delete(id);
      if (connected && !unchanged) {
        fire(R, wrap(id)!, 'input', { bubbles: true, composed: true });
        fire(R, wrap(id)!, 'change', { bubbles: true });
      }
      if (eventState(event).trusted) {
        setUserValidity(id, true);
      }
      return true;
    }
    const form = connected ? formOwner(id) : 0;
    if (form !== 0 && (type === 'submit' || type === 'image')) {
      const init = event === null ? undefined : eventState(event).init;
      const origin = type === 'image' && typeof init?.clientX === 'number' ? hooks.paddingOrigin(id) : null;
      if (origin !== null) {
        selectedCoordinates.set(id, [
          Math.trunc(init!.clientX as number) - Math.trunc(origin[0]),
          Math.trunc((init!.clientY as number) ?? 0) - Math.trunc(origin[1]),
        ]);
      }
      submitForm(R, form, id, false);
      return true;
    }
    if (form !== 0 && type === 'reset') {
      resetForm(R, form);
      return true;
    }
    return false;
  }
  if (isHTML(id, 'button')) {
    const form = connected && !isDisabled(id) ? formOwner(id) : 0;
    const type = form === 0 ? '' : buttonType(id);
    if (type === 'submit') {
      submitForm(R, form, id, false);
    } else if (type === 'reset') {
      resetForm(R, form);
    }
    return type === 'submit' || type === 'reset';
  }
  if (isHTML(id, 'label', 'summary')) {
    const rawTarget = event === null ? undefined : getProperty(Platform.unwrap(event)!, 'target');
    const target = isObject(rawTarget) ? nodeId(rawTarget) : 0;
    for (let node = target; node !== 0 && node !== id; node = parentOf(node)) {
      if (isInteractive(node)) {
        return isHTML(id, 'label');
      }
    }
  }
  if (isHTML(id, 'label')) {
    const control = labeledControl(id);
    return control !== 0 && !isDisabled(control) && clickControl(R, control, event);
  }
  if (isHTML(id, 'summary')) {
    const details = parentOf(id);
    if (details === 0 || !isHTML(details, 'details') || firstSummary(details) !== id) {
      return false;
    }
    if (getAttributeValue(details, 'open') === null) {
      setAttributeValue(R, details, 'open', '');
    } else {
      removeAttributeValue(R, details, 'open');
    }
    return true;
  }
  if (isHTML(id, 'a', 'area') && !isEditingHost(id)) {
    followHyperlink(R, id);
    return true;
  }
  return false;
};

let clickControl: (R: Realm, control: number, event: Platform) => boolean = () => false;

export const setLabelClick = (handler: (R: Realm, control: number, event: Platform) => boolean): void => {
  clickControl = handler;
};

export const cloneControlState = (source: number, copy: number): void => {
  const state = peekState(source);
  if (state === undefined) {
    return;
  }
  const target = controlState(copy);
  target.value = state.value;
  target.dirtyValue = state.dirtyValue;
  target.checked = state.checked;
  target.checkedSet = state.checkedSet;
  target.dirtyChecked = state.dirtyChecked;
  target.indeterminate = state.indeterminate;
};

export const isDisabledFormControl = (id: number): boolean =>
  (isHTML(id, 'button', 'input', 'select', 'textarea') || isFormAssociatedCustomElement(id)) && isDisabled(id);

const inputTypeChanged = (R: Realm, id: number): void => {
  const after = inputType(id);
  const state = peekState(id);
  const before = state?.type ?? after;
  if (after === 'radio' && isChecked(id)) {
    setChecked(id, true, state?.dirtyChecked ?? false);
  }
  if (state === undefined || before === after) {
    return;
  }
  state.type = after;
  const value =
    before === 'file'
      ? ''
      : state.dirtyValue
        ? state.value
        : sanitize(before, getAttributeValue(id, 'value') ?? '', id);
  if (valueMode(before) === 'value' && valueMode(after).startsWith('default')) {
    if (value !== '') {
      setAttributeValue(R, id, 'value', value);
    }
  } else if (valueMode(before) !== 'value' && valueMode(after) === 'value') {
    state.dirtyValue = false;
  } else if (valueMode(after) === 'filename') {
    state.files = null;
  }
  if (state.dirtyValue) {
    state.value = sanitize(after, state.value, id);
  }
  if (!SELECTION_TYPES.has(before) && SELECTION_TYPES.has(after)) {
    state.selectionStart = 0;
    state.selectionEnd = 0;
    state.selectionDirection = 'none';
  }
};

export const controlAttributeChanged = (R: Realm, id: number, localName: string, value: string | null): void => {
  if (localName === 'type' && isHTML(id, 'input')) {
    inputTypeChanged(R, id);
  } else if (['alpha', 'colorspace', 'multiple'].includes(localName) && isHTML(id, 'input')) {
    const state = peekState(id);
    const type = inputType(id);
    if (state !== undefined && state.dirtyValue && type === (localName === 'multiple' ? 'email' : 'color')) {
      state.value = sanitize(type, state.value, id);
    }
  } else if (localName === 'name' || localName === 'form') {
    if (isHTML(id, 'input') && inputType(id) === 'radio' && isChecked(id)) {
      setChecked(id, true, peekState(id)?.dirtyChecked ?? false);
    }
  } else if (localName === 'checked' && isHTML(id, 'input')) {
    const state = peekState(id);
    if (state === undefined || !state.dirtyChecked) {
      setChecked(id, value !== null, false);
    }
  } else if (localName === 'selected' && isHTML(id, 'option')) {
    const state = peekState(id);
    if (state === undefined || !state.dirtySelected) {
      const select = selectOf(id);
      const apply = (): void => {
        if (value !== null && select !== 0 && !isMultiple(select)) {
          for (const option of optionsOf(select)) {
            setSelected(option, option === id);
          }
        } else {
          setSelected(id, value !== null);
        }
      };
      if (select === 0) {
        apply();
      } else {
        resetSelectedness(R, select, false, apply);
      }
    }
  } else if ((localName === 'size' || localName === 'multiple') && isHTML(id, 'select')) {
    resetSelectedness(R, id, localName === 'multiple', () => {
      if (localName === 'multiple' && value === null) {
        for (const option of optionsOf(id).filter(optionSelected).slice(1)) {
          setSelected(option, false);
        }
      }
    });
  } else if (localName === 'disabled' && isHTML(id, 'option', 'optgroup')) {
    const select = isHTML(id, 'option') ? selectOf(id) : isHTML(parentOf(id), 'select') ? parentOf(id) : 0;
    if (select !== 0) {
      resetSelectedness(R, select, false, () => {});
    }
  }
};
