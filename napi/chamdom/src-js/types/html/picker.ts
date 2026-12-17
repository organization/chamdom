export interface PickerParts {
  buttonSlot: number;
  text: number;
  popover: number;
  popoverSlot: number;
  appearance: string;
}

export type SelectAction = 'none' | 'handled' | 'focused';
