import { IFACE } from './generated/ids';
import { StateImpl } from './objects';
import { create } from './platform';
import { ERROR_NAMES } from './native';
import type { DOMExceptionState } from './types/common';
import type { Realm } from './types/realm';

export class DOMExceptionImpl extends StateImpl<DOMExceptionState> {}

export const domException = (R: Realm, name: string, message: string): Error => {
  const exception = create(R, IFACE.DOMException, DOMExceptionImpl, [{ name, message }]);
  Error.captureStackTrace(exception, domException);
  return exception as unknown as Error;
};

export const nativeError = (R: Realm, code: number, message = ''): Error => {
  const name = ERROR_NAMES[-code - 1];
  return domException(R, name, message === '' ? defaultMessage(name) : message);
};

const defaultMessage = (name: string): string => {
  switch (name) {
    case 'HierarchyRequestError':
      return 'The operation would yield an incorrect node tree.';
    case 'NotFoundError':
      return 'The object can not be found here.';
    case 'InvalidCharacterError':
      return 'The string contains invalid characters.';
    case 'NamespaceError':
      return 'The operation is not allowed by Namespaces in XML.';
    case 'SyntaxError':
      return 'The string did not match the expected pattern.';
    case 'InUseAttributeError':
      return 'The attribute is in use by another element.';
    case 'NotSupportedError':
      return 'The operation is not supported.';
    default:
      return 'The object is in an invalid state.';
  }
};

export const check = (R: Realm, status: number, message?: string): number => {
  if (status < 0) {
    throw nativeError(R, status, message);
  }
  return status;
};

export const typeError = (R: Realm, message: string): TypeError => new R.intrinsics.TypeError(message);
