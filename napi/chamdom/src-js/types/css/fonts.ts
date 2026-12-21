import type { Platform } from '../../platform';
import type { Realm } from '../realm';

export type FontDescriptorKey =
  | 'style'
  | 'weight'
  | 'stretch'
  | 'unicodeRange'
  | 'variant'
  | 'featureSettings'
  | 'variationSettings'
  | 'display'
  | 'ascentOverride'
  | 'descentOverride'
  | 'lineGapOverride'
  | 'sizeAdjust';

export interface FaceState {
  realm: Realm;
  family: string;
  descriptors: Record<FontDescriptorKey, string>;
  status: 'unloaded' | 'loading' | 'loaded' | 'error';
  source: string | Uint8Array;
  base: string;
  css: boolean;
  loaded: Promise<object>;
  resolve: (face: object) => void;
  reject: (error: unknown) => void;
  sets: Set<SetState>;
  handle: number | null;
  release: (() => void) | null;
}

export interface SetState {
  realm: Realm;
  document: number;
  added: object[];
  css: Map<string, object>;
  order: object[];
  winners: Map<string, object>;
  pending: number;
  ready: Promise<object> | null;
  resolveReady: ((value: object) => void) | null;
  self: Platform | null;
  stamp: string;
  fonts: number;
}
