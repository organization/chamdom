import { typeError } from '../errors';
import { wrap } from '../wrap';
import { getAttributeValue } from './element';
import { fire } from './events';
import { isFormAssociatedCustomElement } from './custom-elements';
import { asciiLowercase } from './node';
import { parseNonNegativeInteger } from './reflect';
import { following, parentOf } from './tree';
import {
  buttonType,
  controlState,
  formOwner,
  inputValue,
  isChecked,
  isDisabled,
  isHTML,
  normalizeNewlines,
  peekState,
  radioGroup,
  textareaValue,
} from './forms';
import { allowedStep, inputLimits, inputType, isStepAligned, NUMERIC_INPUTS, stepBase, valueMode } from './input-types';
import {
  displaySize,
  isMultiple,
  optgroupBetween,
  optionsOf,
  optionSelected,
  optionValue,
  selectedIndex,
  selectOf,
  settleSelectedness,
} from './select';
import { isSubmitButton, submittableElements } from './submission';
import type { Validity } from '../types/html';
import type { SyncCache } from '../types/html/forms';
import type { Realm } from '../types/realm';

export const isCandidateForValidation = (id: number): boolean => {
  if (isDisabled(id)) {
    return false;
  }
  if (isFormAssociatedCustomElement(id)) {
    if (getAttributeValue(id, 'readonly') !== null) {
      return false;
    }
  } else if (!isHTML(id, 'input', 'select', 'textarea', 'button')) {
    return false;
  }
  if (isHTML(id, 'input')) {
    const type = inputType(id);
    if (type === 'hidden' || type === 'reset' || type === 'button') {
      return false;
    }
    if (getAttributeValue(id, 'readonly') !== null) {
      return false;
    }
  }
  if (isHTML(id, 'button')) {
    const type = asciiLowercase(getAttributeValue(id, 'type') ?? 'submit');
    if (type === 'reset' || type === 'button') {
      return false;
    }
  }
  if (isHTML(id, 'textarea') && getAttributeValue(id, 'readonly') !== null) {
    return false;
  }
  for (let ancestor = parentOf(id); ancestor !== 0; ancestor = parentOf(ancestor)) {
    if (isHTML(ancestor, 'datalist')) {
      return false;
    }
  }
  return true;
};

const NO_ERRORS: Validity = {
  valueMissing: false,
  typeMismatch: false,
  patternMismatch: false,
  tooLong: false,
  tooShort: false,
  rangeUnderflow: false,
  rangeOverflow: false,
  stepMismatch: false,
  badInput: false,
  customError: false,
};

export const setElementValidity = (R: Realm, id: number, flags: Validity, message = ''): void => {
  const invalid = Object.values(flags).some(Boolean);
  if (invalid && message === '') {
    throw typeError(R, 'A message is required when a validity flag is set.');
  }
  const state = controlState(id);
  state.validityFlags = { ...flags };
  state.customValidity = invalid ? normalizeNewlines(message) : '';
};

export const elementValidationMessage = (id: number): string => peekState(id)?.customValidity ?? '';

const EMAIL =
  /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;

const isRequired = (id: number): boolean => getAttributeValue(id, 'required') !== null;

export const isMutable = (id: number): boolean =>
  !isDisabled(id) &&
  (getAttributeValue(id, 'readonly') === null ||
    isHTML(id, 'select') ||
    (isHTML(id, 'input') && !TEXT_ENTRY.has(inputType(id))));

const patternRegExp = (id: number): RegExp | null => {
  const pattern = getAttributeValue(id, 'pattern');
  if (pattern === null) {
    return null;
  }
  try {
    new RegExp(pattern, 'v');
    return new RegExp(`^(?:${pattern})$`, 'v');
  } catch {
    return null;
  }
};

export const validityOf = (id: number): Validity => {
  if (isFormAssociatedCustomElement(id)) {
    return { ...NO_ERRORS, ...peekState(id)?.validityFlags };
  }
  const result: Validity = {
    valueMissing: false,
    typeMismatch: false,
    patternMismatch: false,
    tooLong: false,
    tooShort: false,
    rangeUnderflow: false,
    rangeOverflow: false,
    stepMismatch: false,
    badInput: false,
    customError: (peekState(id)?.customValidity ?? '') !== '',
  };
  const required = getAttributeValue(id, 'required') !== null;
  if (isHTML(id, 'input')) {
    const type = inputType(id);
    const value = inputValue(id);
    if (type === 'radio') {
      const group = [id, ...radioGroup(id)];
      result.valueMissing = group.some(isRequired) && !group.some(isChecked);
    } else if (required) {
      if (type === 'checkbox') {
        result.valueMissing = !isChecked(id);
      } else if (type === 'file') {
        const files = peekState(id)?.files as { length: number } | null | undefined;
        result.valueMissing = files === null || files === undefined || files.length === 0;
      } else if (valueMode(type) === 'value') {
        result.valueMissing = isMutable(id) && value === '';
      }
    }
    if (value !== '') {
      if (type === 'email') {
        const addresses = getAttributeValue(id, 'multiple') !== null ? value.split(',') : [value];
        result.typeMismatch = addresses.some((address) => !EMAIL.test(address));
      } else if (type === 'url') {
        try {
          new URL(value);
        } catch {
          result.typeMismatch = true;
        }
      }
      const regex = patternRegExp(id);
      if (regex !== null && ['text', 'search', 'url', 'tel', 'email', 'password'].includes(type)) {
        const values = type === 'email' && getAttributeValue(id, 'multiple') !== null ? value.split(',') : [value];
        result.patternMismatch = values.some((item) => !regex.test(item));
      }
      const state = peekState(id);
      if (state !== undefined && state.dirtyValue && state.userEdited) {
        const maxLength = parseNonNegativeInteger(getAttributeValue(id, 'maxlength') ?? '');
        const minLength = parseNonNegativeInteger(getAttributeValue(id, 'minlength') ?? '');
        result.tooLong = maxLength !== null && value.length > maxLength;
        result.tooShort = minLength !== null && value.length < minLength;
      }
      const input = NUMERIC_INPUTS[type];
      const number = input?.parse(value) ?? null;
      if (input !== undefined && number !== null) {
        const [min, max] = inputLimits(id, type, input);
        if (type === 'time' && min !== null && max !== null && min > max) {
          result.rangeUnderflow = result.rangeOverflow = number > max && number < min;
        } else {
          result.rangeUnderflow = min !== null && number < min;
          result.rangeOverflow = max !== null && number > max;
        }
        const step = allowedStep(id, input);
        result.stepMismatch = step !== null && !isStepAligned(number, stepBase(id, input), step);
      }
    }
  } else if (isHTML(id, 'textarea')) {
    const value = textareaValue(id);
    result.valueMissing = required && isMutable(id) && value === '';
    const state = peekState(id);
    if (state !== undefined && state.dirtyValue && state.userEdited) {
      const maxLength = parseNonNegativeInteger(getAttributeValue(id, 'maxlength') ?? '');
      const minLength = parseNonNegativeInteger(getAttributeValue(id, 'minlength') ?? '');
      result.tooLong = maxLength !== null && value.length > maxLength;
      result.tooShort = value !== '' && minLength !== null && value.length < minLength;
    }
  } else if (isHTML(id, 'select')) {
    if (required && !isMultiple(id) && displaySize(id) === 1) {
      const options = optionsOf(id);
      const index = selectedIndex(id);
      const placeholder =
        options[0] !== undefined && optionValue(options[0]) === '' && !optgroupBetween(options[0], id) ? options[0] : 0;
      result.valueMissing = index === -1 || (placeholder !== 0 && options[index] === placeholder);
    } else if (required) {
      result.valueMissing = selectedIndex(id) === -1;
    }
  }
  return result;
};

export const isValid = (validity: Validity): boolean => !Object.values(validity).some(Boolean);

export const validationMessage = (id: number): string => {
  if (!isCandidateForValidation(id)) {
    return '';
  }
  const validity = validityOf(id);
  if (validity.customError) {
    return peekState(id)!.customValidity;
  }
  if (validity.valueMissing) {
    return 'Please fill out this field.';
  }
  if (validity.typeMismatch) {
    return inputType(id) === 'email' ? 'Please enter an email address.' : 'Please enter a URL.';
  }
  if (validity.patternMismatch) {
    return 'Please match the requested format.';
  }
  if (validity.tooLong) {
    return 'Please shorten this text.';
  }
  if (validity.tooShort) {
    return 'Please lengthen this text.';
  }
  if (validity.rangeUnderflow) {
    return `Value must be greater than or equal to ${getAttributeValue(id, 'min')}.`;
  }
  if (validity.rangeOverflow) {
    return `Value must be less than or equal to ${getAttributeValue(id, 'max')}.`;
  }
  if (validity.stepMismatch) {
    return 'Please enter a valid value.';
  }
  return '';
};

export const checkValidity = (R: Realm, id: number): boolean => {
  if (!isCandidateForValidation(id) || isValid(validityOf(id))) {
    return true;
  }
  fire(R, wrap(id)!, 'invalid', { cancelable: true });
  return false;
};

const STATE = {
  enabled: 8,
  disabled: 16,
  checked: 32,
  indeterminate: 64,
  placeholderShown: 128,
  valid: 1024,
  invalid: 2048,
  userValid: 4096,
  userInvalid: 8192,
  required: 32768,
  optional: 65536,
  inRange: 2097152,
  outOfRange: 4194304,
  readOnly: 8388608,
  readWrite: 16777216,
  default: 33554432,
};

export const TEXT_ENTRY = new Set([
  'text',
  'search',
  'url',
  'tel',
  'email',
  'password',
  'number',
  'date',
  'month',
  'week',
  'time',
  'datetime-local',
]);

const REQUIRABLE = new Set([...TEXT_ENTRY, 'checkbox', 'radio', 'file']);

const candidatesValidity = (id: number, scope: (candidate: number) => boolean): number => {
  for (const candidate of descendantsOf(id)) {
    if (scope(candidate) && isCandidateForValidation(candidate) && !isValid(validityOf(candidate))) {
      return STATE.invalid;
    }
  }
  return STATE.valid;
};

const descendantsOf = (root: number): number[] => {
  const result: number[] = [];
  for (let node = following(root, root); node !== 0; node = following(node, root)) {
    result.push(node);
  }
  return result;
};

const defaultSubmitter = (form: number, cache?: SyncCache): number => {
  const cached = cache?.defaultSubmitters.get(form);
  if (cached !== undefined) {
    return cached;
  }
  const found = submittableElements(form).find(isSubmitButton) ?? 0;
  cache?.defaultSubmitters.set(form, found);
  return found;
};

const radioGroupHasChecked = (id: number, cache?: SyncCache): boolean => {
  const name = getAttributeValue(id, 'name');
  if (name === null || name === '') {
    return false;
  }
  if (cache === undefined) {
    return radioGroup(id).some(isChecked);
  }
  const key = `${formOwner(id)}\0${name}`;
  const cached = cache.radioChecked.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const checked = radioGroup(id).some(isChecked);
  cache.radioChecked.set(key, checked);
  return checked;
};

export const stateBits = (id: number, cache?: SyncCache): number => {
  let bits = 0;
  let ownerSelect = 0;
  if (
    isHTML(id, 'input', 'select', 'textarea', 'button', 'fieldset', 'optgroup', 'option') ||
    isFormAssociatedCustomElement(id)
  ) {
    ownerSelect = isHTML(id, 'option') ? selectOf(id) : isHTML(id, 'optgroup') ? selectOf(id, 1) : 0;
    bits += isDisabled(id) || (ownerSelect !== 0 && isDisabled(ownerSelect)) ? STATE.disabled : STATE.enabled;
  }
  let mutable = false;
  if (isHTML(id, 'input')) {
    const type = inputType(id);
    if ((type === 'checkbox' || type === 'radio') && isChecked(id)) {
      bits += STATE.checked;
    }
    if (type === 'checkbox' && peekState(id)?.indeterminate === true && getAttributeValue(id, 'switch') === null) {
      bits += STATE.indeterminate;
    }
    if (type === 'radio' && !isChecked(id) && !radioGroupHasChecked(id, cache)) {
      bits += STATE.indeterminate;
    }
    if ((type === 'checkbox' || type === 'radio') && getAttributeValue(id, 'checked') !== null) {
      bits += STATE.default;
    }
    if (REQUIRABLE.has(type)) {
      bits += getAttributeValue(id, 'required') !== null ? STATE.required : STATE.optional;
    }
    if (TEXT_ENTRY.has(type) || type === 'textarea') {
      mutable = getAttributeValue(id, 'readonly') === null && !isDisabled(id);
      if (getAttributeValue(id, 'placeholder') !== null && inputValue(id) === '') {
        bits += STATE.placeholderShown;
      }
    }
    const input = NUMERIC_INPUTS[type];
    if (
      input !== undefined &&
      isCandidateForValidation(id) &&
      inputLimits(id, type, input).some((limit) => limit !== null)
    ) {
      const validity = validityOf(id);
      bits += validity.rangeUnderflow || validity.rangeOverflow ? STATE.outOfRange : STATE.inRange;
    }
    if (type === 'submit' || type === 'image') {
      const form = formOwner(id);
      if (form !== 0 && defaultSubmitter(form, cache) === id) {
        bits += STATE.default;
      }
    }
  } else if (isHTML(id, 'textarea')) {
    bits += getAttributeValue(id, 'required') !== null ? STATE.required : STATE.optional;
    mutable = getAttributeValue(id, 'readonly') === null && !isDisabled(id);
    if (getAttributeValue(id, 'placeholder') !== null && textareaValue(id) === '') {
      bits += STATE.placeholderShown;
    }
  } else if (isHTML(id, 'select')) {
    bits += getAttributeValue(id, 'required') !== null ? STATE.required : STATE.optional;
  } else if (isHTML(id, 'progress')) {
    if (getAttributeValue(id, 'value') === null) {
      bits += STATE.indeterminate;
    }
  } else if (isHTML(id, 'option')) {
    if (ownerSelect !== 0) {
      if (cache === undefined) {
        settleSelectedness(ownerSelect);
      } else if (!cache.settledSelects.has(ownerSelect)) {
        settleSelectedness(ownerSelect);
        cache.settledSelects.add(ownerSelect);
      }
    }
    if (optionSelected(id)) {
      bits += STATE.checked;
    }
    if (getAttributeValue(id, 'selected') !== null) {
      bits += STATE.default;
    }
  } else if (isHTML(id, 'button')) {
    const form = formOwner(id);
    if (buttonType(id) === 'submit' && form !== 0 && defaultSubmitter(form, cache) === id) {
      bits += STATE.default;
    }
  }
  bits += mutable ? STATE.readWrite : STATE.readOnly;
  if (isCandidateForValidation(id)) {
    const valid = isValid(validityOf(id));
    bits += valid ? STATE.valid : STATE.invalid;
    if (peekState(id)?.userValidity === true) {
      bits += valid ? STATE.userValid : STATE.userInvalid;
    }
  } else if (isHTML(id, 'form')) {
    bits += candidatesValidity(id, (candidate) => formOwner(candidate) === id);
  } else if (isHTML(id, 'fieldset')) {
    bits += candidatesValidity(id, () => true);
  }
  return bits;
};
