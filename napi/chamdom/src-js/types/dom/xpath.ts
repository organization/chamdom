import type { Realm } from '../realm';

export type XAttr = { element: number; index: number; detached?: object };
export type XNode = number | XAttr;
export type XPathValue = XNode[] | string | number | boolean;

export type XPathExpr =
  | { kind: 'number'; value: number }
  | { kind: 'string'; value: string }
  | { kind: 'variable'; name: string }
  | { kind: 'call'; name: string; args: XPathExpr[] }
  | { kind: 'binary'; op: string; left: XPathExpr; right: XPathExpr }
  | { kind: 'negate'; operand: XPathExpr }
  | { kind: 'path'; absolute: boolean; filter: XPathExpr | null; filterPredicates: XPathExpr[]; steps: XPathStep[] };

export interface XPathStep {
  axis: string;
  test: XPathNodeTest;
  predicates: XPathExpr[];
}

export type XPathNodeTest =
  | { kind: 'name'; prefix: string | null; local: string }
  | { kind: 'type'; type: 'node' | 'text' | 'comment' | 'processing-instruction'; literal: string | null };

export interface XPathContext {
  node: XNode;
  position: number;
  size: number;
  namespaces: Map<string, string>;
  order: Map<number, Map<number, number>>;
  realm: Realm;
}

export interface XPathResultState {
  type: number;
  value: object[] | string | number | boolean;
  index: number;
  version: number;
}

export interface CompiledXPath {
  expr: XPathExpr;
  namespaces: Map<string, string>;
}
