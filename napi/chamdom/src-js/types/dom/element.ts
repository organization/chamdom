import type { Platform } from '../../platform';

export interface GetHTMLOptions {
  serializableShadowRoots?: boolean;
  shadowRoots?: object[];
}

export interface TokenListState {
  element: number;
  localName: string;
  supported: readonly string[] | undefined;
}

export interface NamedNodeMapState {
  element: Platform;
}
