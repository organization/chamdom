export interface InternalsState {
  element: object;
  validity?: object;
  states?: object;
  values: Map<string, string>;
  elements: Map<string, WeakRef<object>[]>;
  cached: Map<string, readonly object[]>;
}
