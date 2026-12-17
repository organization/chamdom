export interface Synced {
  tree: number;
  treeChanges: number;
  changes: number;
  forms: number;
  focus: number;
  modal: number;
  target: number;
  targets: Set<number>;
}
