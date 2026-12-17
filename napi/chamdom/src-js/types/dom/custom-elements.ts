import type { ALREADY_CONSTRUCTED, CustomElementRegistryImpl } from '../../impl/custom-elements';
import type { AnyConstructor, Callable } from '../common';
import type { Realm } from '../realm';

export type CustomElementCallback = Callable | null;

export interface CustomElementDefinition {
  name: string;
  localName: string;
  constructor: AnyConstructor;
  observedAttributes: string[];
  observedSet: Set<string>;
  callbacks: Record<string, CustomElementCallback>;
  constructionStack: (number | typeof ALREADY_CONSTRUCTED)[];
  formAssociated: boolean;
  disableInternals: boolean;
  disableShadow: boolean;
  registry: CustomElementRegistryState;
}

export interface CustomElementRegistryState {
  realm: Realm;
  document: number;
  scoped: boolean;
  documents: Set<number>;
  definitions: CustomElementDefinition[];
  byName: Map<string, CustomElementDefinition>;
  byConstructor: Map<AnyConstructor, CustomElementDefinition>;
  running: boolean;
  whenDefined: Map<string, { promise: Promise<unknown>; resolve: (value: unknown) => void }>;
}

export type CustomElementReaction =
  | { type: 'upgrade'; definition: CustomElementDefinition }
  | { type: 'callback'; name: string; callback: Callable; args: unknown[] };

export interface CustomElementState {
  state: 'undefined' | 'failed' | 'uncustomized' | 'precustomized' | 'custom';
  definition: CustomElementDefinition | null;
  is: string | null;
  reactions: CustomElementReaction[];
  reactionHead: number;
}

export type CustomElementRegistry = CustomElementRegistryImpl;
