import type { EventTargetImpl } from '../objects.ts'
import type { Platform } from '../platform.ts'
import type { Realm } from '../realm.ts'

const unset = (name: string) => (): never => {
  throw new Error(`chamdom: hook ${name} is not installed`)
}

export const hooks = {
  isRootOrBody: (_id: number): boolean => false,
  assignedSlot: (_id: number): number => 0,
  shadowHost: (_id: number): number => 0,
  shadowMode: (_id: number): string => 'open',
  hasActivationBehavior: (_id: number): boolean => false,
  activationBehavior: (_R: Realm, _id: number, _event: Platform): void => {},
  legacyPreActivation: (_R: Realm, _id: number, _event: Platform): unknown => undefined,
  legacyCanceledActivation: (_R: Realm, _id: number, _event: Platform, _state: unknown): void => {},
  windowDocument: (target: object): object => target,
  reportException: (_R: Realm, error: unknown): void => {
    console.error(error)
  },
  setTimeout: (_R: Realm, callback: () => void, milliseconds: number): void => {
    setTimeout(callback, milliseconds)
  },
  eventHandlerOwner: (_R: Realm, target: EventTargetImpl, _type: string): EventTargetImpl => target,
  baseURL: unset('baseURL') as (document: number) => string,
  creatorBaseURL: (_document: number): string => 'about:blank',
  createAttr: unset('createAttr') as (
    R: Realm,
    document: number,
    namespace: string | null,
    prefix: string | null,
    localName: string,
    value: string,
  ) => object,
  afterCreateElement: unset('afterCreateElement') as (R: Realm, id: number, is: string | null) => object,
  isTemplateContents: (_id: number): boolean => false,
  afterAdopt: (_R: Realm, _id: number): void => {},
  createUninitializedEvent: unset('createUninitializedEvent') as (R: Realm, iface: number) => object,
  uninitialize: (_event: object): void => {},
  documentLocation: (_document: number): unknown => null,
  getCookie: (_document: number): string => '',
  setCookie: (_document: number, _value: string): void => {},
  nodeListOf: unset('nodeListOf') as (R: Realm, self: Platform, key: string, filter: (id: number) => boolean) => object,
  defaultView: (_document: number): object | null => null,
  hasFocus: (_document: number): boolean => true,
  activeElement: (_document: number): object | null => null,
  allCollection: unset('allCollection') as (R: Realm, self: Platform) => object,
  afterInsert: (_R: Realm, _node: number, _parent: number): void => {},
  afterRemove: (_R: Realm, _node: number, _parent: number): void => {},
  afterReplaceData: (_R: Realm, _id: number, _offset: number, _count: number, _length: number): void => {},
  setAttributeValue: unset('setAttributeValue') as (
    R: Realm,
    id: number,
    localName: string,
    value: string,
    prefix: string | null,
    namespace: string | null,
  ) => void,
  afterClone: (_R: Realm, _source: number, _copy: number, _deep: boolean): void => {},
  afterSplit: (_R: Realm, _node: number, _created: number, _offset: number): void => {},
  attributeChanged: (
    _R: Realm,
    _id: number,
    _localName: string,
    _namespace: string | null,
    _oldValue: string | null,
    _value: string | null,
  ): void => {},
  wantsOldValue: (_id: number): boolean => false,
  htmlConstructor: unset('htmlConstructor') as (R: Realm, newTarget: Function, iface: number) => object,
  click: (_R: Realm, _id: number): void => {},
  adoptRealm: (_document: number, _R: Realm): void => {},
  removedFromLog: (_node: number, _parent: number): void => {},
  afterMutation: (_R: Realm): void => {},
  childrenChanged: (_R: Realm, _parent: number): void => {},
  insertedFromLog: (_node: number): void => {},
  adoptedFromLog: (_node: number, _oldDocument: number): void => {},
  movedFromLog: (_node: number): void => {},
  shadowRootOf: (_id: number): number => 0,
  shadowActiveElement: (_root: number): object | null => null,
  shadowDisabled: (_host: number): boolean => false,
  afterShadowAttached: (_R: Realm, _root: number): void => {},
  registerParsedShadowRoots: (_root: number): void => {},
  afterObservers: (): void => {},
  registerRealm: (_document: number, _R: Realm): void => {},
}
