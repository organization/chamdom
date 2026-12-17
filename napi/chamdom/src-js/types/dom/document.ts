export interface DocumentState {
  url: string;
  contentType: string;
  encoding: string;
  readyState: 'loading' | 'interactive' | 'complete';
  referrer: string;
  aboutBaseURL?: string;
  baseURLOverride?: string;
  origin?: string;
  lastModified?: Date;
  cookie: string[];
  implementation?: object;
  browsingContext: boolean;
  activeElement: number;
  focusVisible: boolean;
  currentScript: number;
  designMode: boolean;
  navigationStart?: number;
  loadDelay: number;
  loadReady?: () => void;
  completed?: number;
  afterCompleted?: (() => void)[];
  willRefresh?: boolean;
  sandbox?: string[];
  domain?: string;
  ignoreDestructiveWrites: number;
  firstPaint?: number;
  base?: BaseCache;
}

export interface BaseCache {
  version: number;
  url: string;
  aboutBaseURL?: string;
  baseURLOverride?: string;
  value: string;
}

export interface NamedItemCache {
  tree: number;
  attributes: number;
  names: string[];
  byName: Map<string, number[]>;
}
