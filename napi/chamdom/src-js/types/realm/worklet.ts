import type vm from 'node:vm';

import type { Realm } from './realm';

export interface WorkletState {
  realm: Realm;
  scope: vm.Context | null;
  paints: Set<string>;
}
