import type vm from 'node:vm';

import type { Callable } from '../common';
import type { FetchedResource } from '../network';
import type { Realm } from './realm';

export type ModuleType = 'javascript' | 'json' | 'css' | 'text';
export type ImportAttributes = Partial<Record<string, string>>;
export type SpecifierMap = Map<string, URL | null>;

export interface FetchOptions {
  referrerPolicy: string;
  credentials: boolean;
}

export interface ModuleScript {
  realm: Realm;
  baseURL: string;
  options: FetchOptions;
  record: vm.Module | null;
  parseError: unknown;
  errorToRethrow: unknown;
  requests: [string, ModuleType][];
  children: ModuleScript[];
}

export interface ImportMap {
  imports: SpecifierMap;
  scopes: Map<string, SpecifierMap>;
  integrity: Map<string, string>;
}

export interface ImportMapResult {
  importMap: ImportMap | null;
  errorToRethrow: unknown;
}

export interface ResolvedModule {
  base: string;
  specifier: string;
  asURL: URL | null;
}

export interface ModuleState {
  map: Map<string, Promise<ModuleScript | null>>;
  importMap: ImportMap;
  resolved: Map<string, ResolvedModule>;
  resolveFunction: ((resolve: (specifier: string) => string) => Callable) | undefined;
}

export type Outcome = { error: unknown } | null | undefined;

export interface ModuleResponse {
  body: Uint8Array;
  contentType: string | undefined;
  url: string;
  result?: Uint8Array | FetchedResource;
}

export interface ActiveScript {
  base: string;
  options: FetchOptions;
}
