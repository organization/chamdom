import type { CANCELED } from '../../loader';
import type { ModuleScript } from './modules';
import type { Realm } from './realm';

export type ResourceLoader = (url: string) => string | null;
export type LoadedResource = string | null | typeof CANCELED;
export type ScriptResult = LoadedResource | ModuleScript;

export interface PreparedScript {
  element: object;
  document: number;
  url: string;
  code: ScriptResult | undefined;
  module?: Promise<ScriptResult>;
  line?: number;
  muted?: boolean;
  encoding?: string;
  release?: () => void;
}

export interface ParserSession {
  nesting: number;
  pending: number;
  deferred: number[];
  async: number[];
  scriptCreated: boolean;
  fetching: boolean;
  writes: string;
  steps: number[] | undefined;
}

export interface ParserInput {
  version: number;
  speculated: number;
  tail: string;
  shadowRoots: boolean;
}

export interface HTMLStream {
  R: Realm;
  parser: number;
  parent: number;
  runScripts: boolean;
  session: ParserSession;
  running: boolean;
  stopped: boolean;
  abortRequested: boolean;
  closed?: () => void;
  aborted?: () => void;
}
