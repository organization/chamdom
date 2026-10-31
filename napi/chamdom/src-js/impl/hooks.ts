import type { Platform } from '../platform.ts'
import type { Realm } from '../realm.ts'

const unset = (name: string) => (): never => {
  throw new Error(`chamdom: hook ${name} is not installed`)
}

export interface FormRequest {
  body: Uint8Array
  contentType: string
}

export const hooks = {
  isRootOrBody: (_id: number): boolean => false,
  renderBlocked: (_document: number): boolean => false,
  assignedSlot: (_id: number): number => 0,
  shadowHost: (_id: number): number => 0,
  shadowMode: (_id: number): string => 'open',
  delegatesFocus: (_root: number): boolean => false,
  hasActivationBehavior: (_id: number): boolean => false,
  disabledFormControl: (_id: number): boolean => false,
  activationBehavior: (_R: Realm, _id: number, _event: Platform, _target: object): boolean => false,
  legacyPreActivation: (_R: Realm, _id: number, _event: Platform): unknown => undefined,
  legacyCanceledActivation: (_R: Realm, _id: number, _event: Platform, _state: unknown): void => {},
  windowDocument: (target: object): object => target,
  reportException: (_R: Realm, error: unknown): void => {
    console.error(error)
  },
  setTimeout: (_R: Realm, callback: () => void, milliseconds: number): void => {
    setTimeout(callback, milliseconds)
  },
  baseURL: unset('baseURL') as (document: number) => string,
  createAttr: unset('createAttr') as (
    R: Realm,
    document: number,
    namespace: string | null,
    prefix: string | null,
    localName: string,
    value: string,
  ) => object,
  isTemplateContents: (_id: number): boolean => false,
  afterAdopt: (_R: Realm, _id: number): void => {},
  createUninitializedEvent: unset('createUninitializedEvent') as (R: Realm, iface: number) => object,
  documentLocation: (_document: number): unknown => null,
  getCookie: (_document: number): string => '',
  setCookie: (_document: number, _value: string): void => {},
  nodeListOf: unset('nodeListOf') as (R: Realm, self: Platform, key: string, filter: (id: number) => boolean) => object,
  defaultView: (_document: number): object | null => null,
  hasFocus: (_document: number): boolean => true,
  designMode: (_document: number): boolean => false,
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
  afterClone: (_R: Realm, _source: number, _copy: number, _deep: boolean, _fallback?: object | null): void => {},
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
  removedFromLog: (_node: number, _parent: number, _previous: number, _next: number): void => {},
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
  trackShadowRoot: (_root: number): void => {},
  takeSignalSlots: (): number[] => [],
  fireSlotChanges: (_slots: number[]): void => {},
  registerRealm: (_document: number, _R: Realm): void => {},
  reconcileFrames: (): void => {},
  anyShadowRoots: (): boolean => false,
  frames: (_R: Realm): Realm[] => [],
  contentWindow: (_element: number): object | null => null,
  frameAttributeChanged: (_element: number): void => {},
  frameResized: (_element: number): void => {},
  navigateForm: (
    _document: number,
    _target: string,
    _url: string,
    _request: FormRequest | undefined,
    _noopener?: boolean,
  ): void => {},
  navigateDocument: (_document: number, _url: string): void => {},
  allowedToNavigate: (_source: Realm, _target: Realm): boolean => true,
  followHyperlink: (_document: number, _target: string, _url: string, _noopener: boolean): void => {},
  openWindow: (_R: Realm, _url: string, _target: string, _features: string): object | null => null,
  downloadHyperlink: (_document: number, _url: string): void => {},
  planFormNavigation: (_document: number, _target: string): void => {},
  declarativeRefresh: (_document: number, _input: string, _meta: boolean): void => {},
  forgetFrames: (_R: Realm): void => {},
}
