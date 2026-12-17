import type { Realm } from '../realm';

export interface TraversalState {
  realm: Realm;
  root: number;
  whatToShow: number;
  filter: object | null;
  active: boolean;
  current: number;
  pointerBeforeReference: boolean;
  candidate?: NodePointer | null;
  keep?: object;
}

export interface NodePointer {
  node: number;
  before: boolean;
}
