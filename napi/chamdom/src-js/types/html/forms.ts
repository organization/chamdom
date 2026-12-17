import type { Validity } from './validation';

export interface ControlState {
  value: string;
  dirtyValue: boolean;
  checked: boolean;
  dirtyChecked: boolean;
  indeterminate: boolean;
  selectionStart: number;
  selectionEnd: number;
  selectionDirection: 'forward' | 'backward' | 'none';
  customValidity: string;
  validityFlags: Validity | null;
  selected: boolean;
  selectedSet: boolean;
  dirtySelected: boolean;
  checkedSet: boolean;
  selectionSet: boolean;
  files: object | null;
  userEdited: boolean;
  userValidity: boolean;
  userInput: boolean;
  type: string;
  settled: string;
  settledTree?: number;
  settledAttr?: number;
}

export interface SyncCache {
  defaultSubmitters: Map<number, number>;
  radioChecked: Map<string, boolean>;
  settledSelects: Set<number>;
}
