import { IFACE } from '../generated/ids';
import { NodeField, NodeFlag, binding, read } from '../native';
import { StateImpl } from '../objects';
import { create, Platform } from '../platform';
import { documentRealm, ownerDocumentOf, wrap } from '../wrap';
import { getAttributeValue } from './element';
import { createEvent, dispatch } from './events';
import { documentState, parseURL } from './document';
import { File as HostFile } from 'node:buffer';
import { blobLastModifiedOf, createBlob, hostBlobOf } from './file';
import { isFormAssociatedCustomElement } from './custom-elements';
import { closeDialog } from './dialog';
import { multipart, outputEncoding, textPlain, urlencoded } from './form-encoding';
import { hooks } from './hooks';
import { asciiLowercase } from './node';
import { parseNonNegativeInteger } from './reflect';
import { following, parentOf } from './tree';
import { queueTask } from './window';
import {
  buttonType,
  filterScope,
  formOwner,
  inputValue,
  isChecked,
  isDisabled,
  isHTML,
  isListed,
  peekState,
  setUserValidity,
  textareaValue,
} from './forms';
import { checkValidity } from './validation';
import { inputType } from './input-types';
import { elementNoopener } from './links';
import { isOptionSelected, optionsOf, optionValue } from './select';
import type { FormEntry as Entry, FormRequest } from '../types/html';
import type { Realm } from '../types/realm';

export const submittableElements = (form: number): number[] =>
  filterScope(form, (node) => isListed(node) && formOwner(node) === form);

export const formMethod = (value: string | null): string => {
  const lowered = asciiLowercase(value ?? '');
  return lowered === 'post' || lowered === 'dialog' ? lowered : 'get';
};

export const formEnctype = (value: string | null): string => {
  const lowered = asciiLowercase(value ?? '');
  return lowered === 'multipart/form-data' || lowered === 'text/plain' ? lowered : 'application/x-www-form-urlencoded';
};

export const submitForm = (R: Realm, form: number, submitter: number, fromMethod: boolean): void => {
  if ((read(form, NodeField.KIND) & NodeFlag.CONNECTED) === 0) {
    return;
  }
  if (!fromMethod) {
    if (firingSubmissionEvents.has(form)) {
      return;
    }
    firingSubmissionEvents.add(form);
    try {
      if (!fireSubmissionEvents(R, form, submitter)) {
        return;
      }
    } finally {
      firingSubmissionEvents.delete(form);
    }
  }
  submitWithoutEvents(R, form, submitter);
};

const firingSubmissionEvents = new Set<number>();

const fireSubmissionEvents = (R: Realm, form: number, submitter: number): boolean => {
  for (const id of submittableElements(form)) {
    setUserValidity(id, true);
  }
  const novalidate =
    getAttributeValue(form, 'novalidate') !== null ||
    (submitter !== form && getAttributeValue(submitter, 'formnovalidate') !== null);
  if (!novalidate) {
    const invalid = submittableElements(form).filter((id) => !checkValidity(R, id));
    if (invalid.length > 0) {
      return false;
    }
  }
  const event = createEvent(
    R,
    IFACE.SubmitEvent,
    'submit',
    { bubbles: true, cancelable: true, composed: false, submitter: submitter === form ? null : wrap(submitter) },
    undefined,
    true,
  );
  return dispatch(R, Platform.unwrap(event)!, wrap(form)!);
};

const submitWithoutEvents = (R: Realm, form: number, submitter: number): void => {
  const override = submitter !== form ? getAttributeValue(submitter, 'formmethod') : null;
  if (formMethod(override ?? getAttributeValue(form, 'method')) === 'dialog') {
    let dialog = parentOf(form);
    while (dialog !== 0 && !isHTML(dialog, 'dialog')) {
      dialog = parentOf(dialog);
    }
    if (dialog !== 0) {
      const result =
        submitter === form
          ? null
          : isHTML(submitter, 'input') && inputType(submitter) === 'image'
            ? (selectedCoordinates.get(submitter) ?? [0, 0]).join(',')
            : getAttributeValue(submitter, 'value');
      closeDialog(R, dialog, result, 0);
    }
    return;
  }
  const document = ownerDocumentOf(form);
  const encoding = formEncoding(form, document);
  const entries = constructEntryList(R, form, submitter, encoding);
  if (entries === null || (read(form, NodeField.KIND) & NodeFlag.CONNECTED) === 0) {
    return;
  }
  const attribute = (name: string): string | null =>
    (submitter !== form ? getAttributeValue(submitter, `form${name}`) : null) ?? getAttributeValue(form, name);
  const action = attribute('action') ?? '';
  const url = action === '' ? new URL(documentState(document).url) : parseURL(document, action);
  if (url === null) {
    return;
  }
  const target = attribute('target') ?? baseTarget(document);
  const post = formMethod(attribute('method')) === 'post';
  if (url.protocol === 'javascript:') {
    planNavigation(R, form, target, url.href, undefined);
    return;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:' && url.protocol !== 'data:') {
    R.notImplemented?.(`HTMLFormElement form submission to ${url.protocol} URLs`);
    return;
  }
  if (!post || url.protocol === 'data:') {
    if (!post) {
      const fragment = url.hash;
      url.hash = '';
      url.href = `${url.href.replace(/\?.*$/, '')}?${urlencoded(entries, encoding)}${fragment}`;
    }
    planNavigation(R, form, target, url.href, undefined);
    return;
  }
  const enctype = formEnctype(attribute('enctype'));
  if (enctype === 'multipart/form-data') {
    const token = {};
    plannedNavigations.set(form, token);
    multipart(entries, encoding).then(({ body, boundary }) => {
      if (plannedNavigations.get(form) === token) {
        planNavigation(R, form, target, url.href, { body, contentType: `multipart/form-data; boundary=${boundary}` });
      }
    });
    return;
  }
  const body =
    enctype === 'text/plain' ? textPlain(entries, encoding) : new TextEncoder().encode(urlencoded(entries, encoding));
  planNavigation(R, form, target, url.href, { body, contentType: enctype });
};

const plannedNavigations = new Map<number, object>();

const planNavigation = (
  R: Realm,
  form: number,
  target: string,
  url: string,
  request: FormRequest | undefined,
): void => {
  const token = {};
  plannedNavigations.set(form, token);
  hooks.planFormNavigation(ownerDocumentOf(form), target);
  queueTask(
    R,
    () => {
      if (plannedNavigations.get(form) !== token) {
        return;
      }
      plannedNavigations.delete(form);
      hooks.navigateForm(ownerDocumentOf(form), target, url, request, elementNoopener(form, target));
    },
    0,
  );
};

const formEncoding = (form: number, document: number): string => {
  for (const label of (getAttributeValue(form, 'accept-charset') ?? '').split(/[\t\n\f\r ]+/)) {
    const encoding = label === '' ? '' : outputEncoding(label);
    if (encoding !== '') {
      return encoding;
    }
  }
  return outputEncoding(documentState(document).encoding) || 'UTF-8';
};

export const baseTarget = (document: number): string => {
  for (let id = document; id !== 0; id = following(id, document)) {
    if (isHTML(id, 'base')) {
      const target = getAttributeValue(id, 'target');
      if (target !== null) {
        return target;
      }
    }
  }
  return '';
};

const BLOCKS_IMPLICIT_SUBMISSION = new Set([
  'text',
  'search',
  'tel',
  'url',
  'email',
  'password',
  'date',
  'month',
  'week',
  'time',
  'datetime-local',
  'number',
]);

export const implicitSubmission = (R: Realm, id: number): boolean => {
  const form = isHTML(id, 'input') && BLOCKS_IMPLICIT_SUBMISSION.has(inputType(id)) ? formOwner(id) : 0;
  if (form === 0) {
    return false;
  }
  const button = submittableElements(form).find(isSubmitButton);
  if (button !== undefined) {
    if (!isDisabled(button)) {
      hooks.click(R, button);
    }
    return true;
  }
  const blocking = submittableElements(form).filter(
    (field) => isHTML(field, 'input') && BLOCKS_IMPLICIT_SUBMISSION.has(inputType(field)),
  );
  if (blocking.length <= 1) {
    submitForm(R, form, form, false);
  }
  return true;
};

export const isSubmitButton = (id: number): boolean =>
  (isHTML(id, 'button') && buttonType(id) === 'submit') ||
  (isHTML(id, 'input') && ['submit', 'image'].includes(inputType(id)));

export class FormDataImpl extends StateImpl<{ entries: Entry[] }> {
  #formData = true;

  static [Symbol.hasInstance](value: unknown): boolean {
    return typeof value === 'object' && value !== null && #formData in value && value.#formData;
  }
}

const submissionValues = new WeakMap<Realm, Map<number, Entry[] | string | object | null>>();

export const setSubmissionValue = (id: number, value: string | object | null): void => {
  const R = documentRealm(ownerDocumentOf(id));
  if (R === undefined) {
    return;
  }
  let values = submissionValues.get(R);
  if (values === undefined) {
    values = new Map();
    submissionValues.set(R, values);
  }
  const target = typeof value === 'object' && value !== null ? Platform.unwrap(value) : null;
  values.set(
    id,
    target instanceof FormDataImpl
      ? StateImpl.state(target).entries.map((entry): Entry => [entry[0], entry[1]])
      : value,
  );
};

export const forgetSubmissionValues = (ids: Uint32Array, realms?: ReadonlySet<Realm>): void => {
  if (realms !== undefined) {
    for (const R of realms) {
      const values = submissionValues.get(R);
      if (values !== undefined && values.size > 0) {
        for (const id of ids) {
          values.delete(id);
        }
      }
    }
  }
  if (selectedCoordinates.size !== 0) {
    for (const id of ids) {
      selectedCoordinates.delete(id);
    }
  }
};

export const entriesOf = (self: Platform): Entry[] => StateImpl.state(self as FormDataImpl).entries;

export const formDataEntries = (value: Platform): Entry[] | null =>
  Platform.iface(value) === IFACE.FormData ? entriesOf(value) : null;

const constructing = new Set<number>();

export const entryValue = (R: Realm, value: string | object, filename: string | undefined): string | object => {
  if (typeof value === 'string') {
    return value;
  }
  const iface = Platform.iface(Platform.unwrap(value)!);
  if (iface === IFACE.File && filename === undefined) {
    return value;
  }
  const blob = hostBlobOf(value);
  const name = filename ?? (iface === IFACE.File ? (blob as HostFile).name : 'blob');
  const lastModified = iface === IFACE.File ? blobLastModifiedOf(value) : undefined;
  return createBlob(
    R,
    new HostFile([blob], name, lastModified === undefined ? { type: blob.type } : { type: blob.type, lastModified }),
    name,
    lastModified,
  );
};

const wrappedTextareaValue = (id: number): string => {
  const value = textareaValue(id);
  if (asciiLowercase(getAttributeValue(id, 'wrap') ?? '') !== 'hard') {
    return value;
  }
  const width = parseNonNegativeInteger(getAttributeValue(id, 'cols') ?? '') || 20;
  return value
    .split('\n')
    .map((line) => {
      const wrapped: string[] = [];
      while (line.length > width) {
        const space = line.lastIndexOf(' ', width);
        wrapped.push(line.slice(0, space > 0 ? space : width));
        line = line.slice(space > 0 ? space + 1 : width);
      }
      return [...wrapped, line].join('\n');
    })
    .join('\n');
};

const DIRNAME_TYPES = new Set([
  'hidden',
  'text',
  'search',
  'tel',
  'url',
  'email',
  'password',
  'submit',
  'reset',
  'button',
]);

const isEntryList = (value: unknown): value is Entry[] => Array.isArray(value);

export const constructEntryList = (R: Realm, form: number, submitter: number, encoding = 'UTF-8'): Entry[] | null => {
  if (constructing.has(form)) {
    return null;
  }
  constructing.add(form);
  const entries: Entry[] = [];
  for (const field of submittableElements(form)) {
    if (isFormAssociatedCustomElement(field)) {
      const value = submissionValues.get(R)?.get(field);
      const name = getAttributeValue(field, 'name') ?? '';
      if (isDisabled(field) || value === undefined || value === null) {
        continue;
      }
      if (isEntryList(value)) {
        entries.push(...value.map((entry): Entry => [entry[0], entry[1]]));
      } else if (name !== '') {
        entries.push([name, value]);
      }
      continue;
    }
    if (!isHTML(field, 'button', 'input', 'select', 'textarea') || isDisabled(field)) {
      continue;
    }
    let inDatalist = false;
    for (let ancestor = parentOf(field); ancestor !== 0; ancestor = parentOf(ancestor)) {
      inDatalist ||= isHTML(ancestor, 'datalist');
    }
    const type = isHTML(field, 'input') ? inputType(field) : '';
    const isButton = isHTML(field, 'button') || ['submit', 'reset', 'button', 'image'].includes(type);
    if (
      inDatalist ||
      (isButton && field !== submitter) ||
      ((type === 'checkbox' || type === 'radio') && !isChecked(field))
    ) {
      continue;
    }
    const name = getAttributeValue(field, 'name') ?? '';
    if (type === 'image') {
      const prefix = name === '' ? '' : `${name}.`;
      const [x, y] = selectedCoordinates.get(field) ?? [0, 0];
      entries.push([`${prefix}x`, String(x)], [`${prefix}y`, String(y)]);
      continue;
    }
    if (name === '') {
      continue;
    }
    if (isHTML(field, 'select')) {
      for (const option of optionsOf(field)) {
        if (isOptionSelected(option) && !isDisabled(option)) {
          entries.push([name, optionValue(option)]);
        }
      }
    } else if (type === 'checkbox' || type === 'radio') {
      entries.push([name, getAttributeValue(field, 'value') ?? 'on']);
    } else if (type === 'file') {
      const files = peekState(field)?.files as { length: number; [index: number]: object } | null | undefined;
      if (files === null || files === undefined || files.length === 0) {
        entries.push([name, createBlob(R, new HostFile([], '', { type: 'application/octet-stream' }), '')]);
      } else {
        for (let index = 0; index < files.length; index++) {
          entries.push([name, files[index]]);
        }
      }
    } else if (type === 'hidden' && asciiLowercase(name) === '_charset_') {
      entries.push([name, encoding]);
    } else if (isHTML(field, 'textarea')) {
      entries.push([name, wrappedTextareaValue(field)]);
    } else if (isHTML(field, 'button')) {
      entries.push([name, getAttributeValue(field, 'value') ?? '']);
    } else {
      entries.push([name, inputValue(field)]);
    }
    const dirname = getAttributeValue(field, 'dirname');
    if (dirname !== null && dirname !== '' && (isHTML(field, 'textarea') || DIRNAME_TYPES.has(type))) {
      entries.push([dirname, binding.matches(field, ':dir(rtl)') === 1 ? 'rtl' : 'ltr']);
    }
  }
  for (const entry of entries) {
    entry[0] = entry[0].toWellFormed();
    if (typeof entry[1] === 'string') {
      entry[1] = entry[1].toWellFormed();
    }
  }
  const formData = create(R, IFACE.FormData, FormDataImpl, [{ entries }]);
  const event = createEvent(R, IFACE.FormDataEvent, 'formdata', { bubbles: true, formData }, undefined, true);
  dispatch(R, Platform.unwrap(event)!, wrap(form)!);
  constructing.delete(form);
  return entries;
};

export const selectedCoordinates = new Map<number, [number, number]>();
