export type ValueMode = 'value' | 'default' | 'default/on' | 'filename';

export interface NumericInput {
  parse: (value: string) => number | null;
  format: (value: number) => string;
  step: number;
  scale: number;
  base: number;
}
