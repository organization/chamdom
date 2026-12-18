export interface NodeListState {
  parent: number;
  version: number;
  treeVersion?: number;
  ids: number[] | null;
  collection?: CollectionState;
}

export interface CollectionState {
  root: number;
  treeRoot: boolean;
  filter: (id: number) => boolean;
  childrenOnly: boolean;
  attributeSensitive: boolean;
  attributes: readonly string[] | undefined;
  treeVersion: number;
  attributeVersion: number;
  ids: number[] | null;
  source?: () => number[];
  names?: { ids: number[]; version: number; names: string[] };
  firstByName?: { ids: number[]; version: number; map: Map<string, number> };
}

export interface CollectionOptions {
  childrenOnly?: boolean;
  attributeSensitive?: boolean;
  attributes?: readonly string[];
  iface?: number;
  treeRoot?: boolean;
  source?: () => number[];
}
