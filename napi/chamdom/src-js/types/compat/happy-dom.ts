export type ChamdomWindow = Window & typeof globalThis & { [Symbol.dispose](): void };

export interface HappyDOMWindowOptions {
  url?: string;
  width?: number;
  height?: number;
  innerWidth?: number;
  innerHeight?: number;
  console?: Console;
  settings?: { navigator?: { userAgent?: string } };
}

export interface DetachedWindowAPI {
  close(): Promise<void>;
  abort(): Promise<void>;
  waitUntilComplete(): Promise<void>;
  setURL(url: string): void;
}
