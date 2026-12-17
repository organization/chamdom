import type * as W from 'webidl2';

export type Member = W.IDLInterfaceMemberType | W.IDLInterfaceMixinMemberType;

export interface Interface {
  name: string;
  inheritance: string | null;
  extAttrs: W.ExtendedAttribute[];
  members: Member[];
  index: number;
  end: number;
  children: Interface[];
}

export interface Model {
  interfaces: Map<string, Interface>;
  order: Interface[];
  dictionaries: Map<string, { inheritance: string | null; members: W.FieldType[] }>;
  enums: Map<string, string[]>;
  typedefs: Map<string, W.IDLTypeDescription>;
  callbacks: Map<string, W.CallbackType>;
  callbackInterfaces: Map<string, W.CallbackInterfaceType>;
  namespaces: Map<string, Member[]>;
}

export interface Reflection {
  get: string;
  set: string;
}

export interface CssProperty {
  name: string;
  inherited?: string;
  initial?: string;
  longhands?: string[];
  styleDeclaration?: string[];
  legacyAliasOf?: string;
}

export interface CssData {
  properties: CssProperty[];
}
