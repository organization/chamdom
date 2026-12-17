import type { Realm } from '../realm';

export interface SelectionState {
  realm: Realm;
  document: number;
  range: object | null;
  direction: 'forwards' | 'backwards' | 'directionless';
  pending: boolean;
}
