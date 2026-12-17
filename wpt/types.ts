import type { LookupAddress } from 'node:dns';

import type { WindowOptions } from 'chamdom';

export type DnsLookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

export interface Expectation {
  status?: string;
  pass: number;
  total: number;
}

export type Expectations = Record<string, Expectation>;

export interface SubtestResult {
  name: string;
  status: number;
  message: string | null;
}

export interface TestResult {
  path: string;
  status: 'OK' | 'ERROR' | 'TIMEOUT' | 'CRASH';
  message: string | null;
  subtests: SubtestResult[];
}

export type CookieStore = NonNullable<WindowOptions['cookies']>;

export interface Page {
  url: string;
  html: Uint8Array;
  contentType: string;
}

export interface WorkerRequest {
  paths: string[];
}

export interface WorkerMessage {
  result?: TestResult;
  done?: boolean;
  uncaught?: string;
  path?: string;
}
