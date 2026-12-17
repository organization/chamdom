import type { Realm } from '../types/realm';

const windowClosed: ((R: Realm) => void)[] = [];
const realmReleased: ((R: Realm) => void)[] = [];
const nodesFreed: ((ids: ArrayLike<number>, realms?: ReadonlySet<Realm>) => void)[] = [];
const documentsReleased: ((documents: number[]) => void)[] = [];

export const onWindowClosed = (hook: (R: Realm) => void): void => {
  windowClosed.push(hook);
};

export const onRealmReleased = (hook: (R: Realm) => void): void => {
  realmReleased.push(hook);
};

export const onNodesFreed = (hook: (ids: ArrayLike<number>, realms?: ReadonlySet<Realm>) => void): void => {
  nodesFreed.push(hook);
};

export const onDocumentsReleased = (hook: (documents: number[]) => void): void => {
  documentsReleased.push(hook);
};

export const runWindowClosed = (R: Realm): void => {
  for (const hook of windowClosed) {
    hook(R);
  }
};

export const runRealmReleased = (R: Realm): void => {
  for (const hook of realmReleased) {
    hook(R);
  }
};

export const runNodesFreed = (ids: ArrayLike<number>, realms?: ReadonlySet<Realm>): void => {
  for (const hook of nodesFreed) {
    hook(ids, realms);
  }
};

export const runDocumentsReleased = (documents: number[]): void => {
  for (const hook of documentsReleased) {
    hook(documents);
  }
};
