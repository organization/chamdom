export interface Pointer {
  pressed: boolean;
  pending: number;
  override: number;
  over: number[];
}

export interface TrustedInput {
  pointers: Map<number, Pointer>;
  mouseOver: number[];
}
