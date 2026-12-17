export interface AriaReferences {
  explicit: Map<string, WeakRef<object>[]>;
  cached: Map<string, readonly object[]>;
}
