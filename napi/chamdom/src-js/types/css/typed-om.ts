export type ValueState =
  | { kind: 'unit'; value: number; unit: string }
  | { kind: 'keyword'; value: string }
  | { kind: 'other'; text: string };

export interface MapState {
  style: () => object;
}
