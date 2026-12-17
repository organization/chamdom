export type Parse = (html: string) => Document;

export interface Workload {
  name: string;
  body: (parse: Parse) => Generator<unknown>;
  skip: string[];
}

export interface MiniNode {
  readonly firstChild: MiniNode | null;
  readonly nextSibling: MiniNode | null;
  readonly textContent: string | null;
  appendChild<T extends MiniNode>(node: T): T;
  insertBefore<T extends MiniNode>(node: T, child: MiniNode | null): T;
  removeChild<T extends MiniNode>(child: T): T;
}

export interface MiniElement extends MiniNode {
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
}

export interface MiniDocument {
  createElement(name: string): MiniElement;
  createTextNode(data: string): MiniNode;
}

export interface MemoryElement {
  appendChild<T>(node: T): T;
  setAttribute(name: string, value: string): void;
}

export interface MemoryDocument {
  createElement(name: string): MemoryElement;
  createTextNode(data: string): unknown;
}

export interface StartupTiming {
  importMs: number;
  windowMs: number;
}

export type SavedRatios = Record<string, Record<string, number>>;
