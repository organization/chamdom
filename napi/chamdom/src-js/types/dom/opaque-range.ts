export interface OpaqueRangeState {
  element: number;
  connected: boolean;
  document: number;
  type: string;
  value: string;
  start: number;
  end: number;
  ref?: WeakRef<OpaqueRangeState>;
}
