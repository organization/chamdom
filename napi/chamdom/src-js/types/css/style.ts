import type { ComputedValues } from '../../impl/style';

export interface StyleState {
  element: number;
  readonly: boolean;
  text: string;
  names: { source: string; list: string[] } | null;
  serialized?: { source: string; text: string };
  inlineVersion?: number;
  lastProp?: string;
  lastValue?: string;
  lastPriority?: string;
  computed: ComputedValues | null;
  computedId?: number;
  context: number;
  rule: { sheet: number; key: number; fontFace?: true } | null;
}
