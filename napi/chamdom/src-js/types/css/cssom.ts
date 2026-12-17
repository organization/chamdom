import type { Platform } from '../../platform';

export interface SheetState {
  sheet: number;
  document: number;
  constructed: boolean;
  rules: object | null;
  media: object | null;
  objects: Map<number, object>;
  parent?: object;
  ownerRule?: object;
}

export interface RuleState {
  sheet: number;
  key: number;
  type: number;
  parentRule: object | null;
  parentSheet: object;
  detached?: boolean;
  rules: object | null;
  style: object | null;
  media: object | null;
  names?: readonly string[];
  child?: object;
}

export interface ListState {
  sheet: number;
  parent: number;
  parentRule: object | null;
  parentSheet: object;
}

export interface MediaListState {
  read: () => string;
  write: (text: string) => void;
}

export type FeatureValues = [string, number[]][];

export interface FeatureMapState {
  rule: Platform;
  block: number;
}

export interface ContainerQueryListState {
  element: number;
  query: string;
  matches: boolean;
}

export interface ContainerEntry {
  list: WeakRef<object>;
  held: object | undefined;
}
