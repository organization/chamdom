import { IFACE } from '../generated/ids';
import { domException, typeError } from '../errors';
import {
  Namespace,
  NamespaceCode,
  NodeField,
  NodeFlag,
  NodeType,
  binding,
  elementLocalName,
  isXMLDocument,
  namespaceOf,
  read,
} from '../native';
import { NodeImpl, StateImpl } from '../objects';
import { Platform, create } from '../platform';
import { ownerDocumentOf, tie, wrap } from '../wrap';
import { attrState, attrValue } from './attr';
import { attributeList } from './element';
import { callUserObject } from './events';
import { childrenOf, following, kindOf, nextSiblingOf, parentOf, previousSiblingOf, rootOf, treeVersion } from './tree';
import { applyCallable, getProperty, isCallable, isObject } from '../schemas';
import type { AnyConstructor } from '../types/common';
import type {
  CompiledXPath as Compiled,
  XAttr,
  XNode,
  XPathContext as Context,
  XPathExpr as Expr,
  XPathNodeTest as NodeTest,
  XPathResultState as ResultState,
  XPathStep as Step,
  XPathValue as Value,
} from '../types/dom';
import type { Realm } from '../types/realm';

const AXES = new Set([
  'ancestor',
  'ancestor-or-self',
  'attribute',
  'child',
  'descendant',
  'descendant-or-self',
  'following',
  'following-sibling',
  'namespace',
  'parent',
  'preceding',
  'preceding-sibling',
  'self',
]);

class ParseError extends Error {}

const tokenize = (input: string): string[] => {
  const tokens: string[] = [];
  let i = 0;
  const nameStart = /[A-Za-z_À-￿]/;
  const nameChar = /[A-Za-z0-9_.\-·À-￿]/;
  while (i < input.length) {
    const char = input[i];
    if (/\s/.test(char)) {
      i++;
      continue;
    }
    const two = input.slice(i, i + 2);
    if (['//', '::', '..', '!=', '<=', '>='].includes(two)) {
      tokens.push(two);
      i += 2;
      continue;
    }
    if ('/()[]@,|+-=<>*$'.includes(char)) {
      tokens.push(char);
      i++;
      continue;
    }
    if (char === '.' && !/[0-9]/.test(input[i + 1] ?? '')) {
      tokens.push('.');
      i++;
      continue;
    }
    if (char === '"' || char === "'") {
      const end = input.indexOf(char, i + 1);
      if (end === -1) {
        throw new ParseError('unterminated string literal');
      }
      tokens.push(input.slice(i, end + 1));
      i = end + 1;
      continue;
    }
    if (/[0-9.]/.test(char)) {
      const match = /^(\d+(\.\d*)?|\.\d+)/.exec(input.slice(i))!;
      tokens.push(match[0]);
      i += match[0].length;
      continue;
    }
    if (nameStart.test(char)) {
      let j = i + 1;
      while (j < input.length && nameChar.test(input[j])) {
        j++;
      }
      if (input[j] === ':' && input[j + 1] !== ':') {
        if (input[j + 1] === '*') {
          j += 2;
        } else if (nameStart.test(input[j + 1] ?? '')) {
          j += 2;
          while (j < input.length && nameChar.test(input[j])) {
            j++;
          }
        }
      }
      tokens.push(input.slice(i, j));
      i = j;
      continue;
    }
    throw new ParseError(`unexpected character ${char}`);
  }
  return tokens;
};

class Parser {
  tokens: string[];
  position = 0;

  constructor(tokens: string[]) {
    this.tokens = tokens;
  }

  peek(offset = 0): string | undefined {
    return this.tokens[this.position + offset];
  }

  next(): string {
    const token = this.tokens[this.position++];
    if (token === undefined) {
      throw new ParseError('unexpected end of expression');
    }
    return token;
  }

  expect(token: string): void {
    if (this.next() !== token) {
      throw new ParseError(`expected ${token}`);
    }
  }

  isOperatorContext(): boolean {
    const previous = this.tokens[this.position - 1];
    return (
      previous !== undefined &&
      ![
        '@',
        '::',
        '(',
        '[',
        ',',
        '/',
        '//',
        '|',
        '+',
        '-',
        '=',
        '!=',
        '<',
        '<=',
        '>',
        '>=',
        'and',
        'or',
        'mod',
        'div',
        '*',
      ].includes(previous)
    );
  }

  parseExpr(): Expr {
    return this.parseBinary(0);
  }

  static LEVELS = [['or'], ['and'], ['=', '!='], ['<', '<=', '>', '>='], ['+', '-'], ['*', 'div', 'mod']];

  parseBinary(level: number): Expr {
    if (level === Parser.LEVELS.length) {
      return this.parseUnary();
    }
    let left = this.parseBinary(level + 1);
    for (;;) {
      const token = this.peek();
      if (token === undefined || !Parser.LEVELS[level].includes(token)) {
        return left;
      }
      if (
        (token === '*' || token === 'div' || token === 'mod' || token === 'and' || token === 'or') &&
        !this.isOperatorContext()
      ) {
        return left;
      }
      this.next();
      left = { kind: 'binary', op: token, left, right: this.parseBinary(level + 1) };
    }
  }

  parseUnary(): Expr {
    if (this.peek() === '-') {
      this.next();
      return { kind: 'negate', operand: this.parseUnary() };
    }
    return this.parseUnion();
  }

  parseUnion(): Expr {
    let left = this.parsePath();
    while (this.peek() === '|') {
      this.next();
      left = { kind: 'binary', op: '|', left, right: this.parsePath() };
    }
    return left;
  }

  isFilterStart(): boolean {
    const token = this.peek();
    if (token === undefined) {
      return false;
    }
    if (token === '$' || token === '(' || /^["']/.test(token) || /^(\d|\.\d)/.test(token)) {
      return true;
    }
    if (
      this.peek(1) === '(' &&
      !['node', 'text', 'comment', 'processing-instruction'].includes(token) &&
      /^[A-Za-z_]/.test(token)
    ) {
      return true;
    }
    return false;
  }

  parsePrimary(): Expr {
    const token = this.next();
    if (token === '$') {
      return { kind: 'variable', name: this.next() };
    }
    if (token === '(') {
      const expr = this.parseExpr();
      this.expect(')');
      return expr;
    }
    if (/^["']/.test(token)) {
      return { kind: 'string', value: token.slice(1, -1) };
    }
    if (/^(\d|\.\d)/.test(token)) {
      return { kind: 'number', value: Number(token) };
    }
    this.expect('(');
    const args: Expr[] = [];
    if (this.peek() !== ')') {
      args.push(this.parseExpr());
      while (this.peek() === ',') {
        this.next();
        args.push(this.parseExpr());
      }
    }
    this.expect(')');
    return { kind: 'call', name: token, args };
  }

  parsePath(): Expr {
    if (this.isFilterStart()) {
      const filter = this.parsePrimary();
      const filterPredicates = this.parsePredicates();
      const steps: Step[] = [];
      if (this.peek() === '/' || this.peek() === '//') {
        this.parseRelative(steps);
      }
      if (steps.length === 0 && filterPredicates.length === 0) {
        return filter;
      }
      return { kind: 'path', absolute: false, filter, filterPredicates, steps };
    }
    const steps: Step[] = [];
    let absolute = false;
    if (this.peek() === '/') {
      absolute = true;
      this.next();
      if (!this.isStepStart()) {
        return { kind: 'path', absolute, filter: null, filterPredicates: [], steps };
      }
    } else if (this.peek() === '//') {
      absolute = true;
      this.next();
      steps.push({ axis: 'descendant-or-self', test: { kind: 'type', type: 'node', literal: null }, predicates: [] });
    }
    steps.push(this.parseStep());
    if (this.peek() === '/' || this.peek() === '//') {
      this.parseRelative(steps);
    }
    return { kind: 'path', absolute, filter: null, filterPredicates: [], steps };
  }

  isStepStart(): boolean {
    const token = this.peek();
    return (
      token !== undefined &&
      (token === '.' || token === '..' || token === '@' || token === '*' || /^[A-Za-z_À-￿]/.test(token))
    );
  }

  parseRelative(steps: Step[]): void {
    while (this.peek() === '/' || this.peek() === '//') {
      if (this.next() === '//') {
        steps.push({ axis: 'descendant-or-self', test: { kind: 'type', type: 'node', literal: null }, predicates: [] });
      }
      steps.push(this.parseStep());
    }
  }

  parsePredicates(): Expr[] {
    const predicates: Expr[] = [];
    while (this.peek() === '[') {
      this.next();
      predicates.push(this.parseExpr());
      this.expect(']');
    }
    return predicates;
  }

  parseStep(): Step {
    const token = this.peek();
    if (token === '.') {
      this.next();
      return { axis: 'self', test: { kind: 'type', type: 'node', literal: null }, predicates: [] };
    }
    if (token === '..') {
      this.next();
      return { axis: 'parent', test: { kind: 'type', type: 'node', literal: null }, predicates: [] };
    }
    let axis = 'child';
    if (token === '@') {
      this.next();
      axis = 'attribute';
    } else if (token !== undefined && this.peek(1) === '::') {
      if (!AXES.has(token)) {
        throw new ParseError(`unknown axis ${token}`);
      }
      axis = token;
      this.next();
      this.next();
    }
    const test = this.parseNodeTest();
    return { axis, test, predicates: this.parsePredicates() };
  }

  parseNodeTest(): NodeTest {
    const token = this.next();
    if (token === '*') {
      return { kind: 'name', prefix: null, local: '*' };
    }
    if (['node', 'text', 'comment', 'processing-instruction'].includes(token) && this.peek() === '(') {
      this.next();
      let literal: string | null = null;
      if (token === 'processing-instruction' && this.peek() !== ')') {
        literal = this.next().slice(1, -1);
      }
      this.expect(')');
      return { kind: 'type', type: token as 'node', literal };
    }
    if (!/^[A-Za-z_À-￿]/.test(token)) {
      throw new ParseError(`unexpected token ${token}`);
    }
    const colon = token.indexOf(':');
    return colon === -1
      ? { kind: 'name', prefix: null, local: token }
      : { kind: 'name', prefix: token.slice(0, colon), local: token.slice(colon + 1) };
  }
}

const isAttribute = (node: XNode): node is XAttr => typeof node === 'object';

const idScope = (node: XNode): number => {
  if (isAttribute(node) && node.detached !== undefined) {
    return attrState(Platform.unwrap(node.detached)!).document;
  }
  const element = isAttribute(node) ? node.element : node;
  const root = rootOf(element);
  return kindOf(root) === NodeType.DOCUMENT || (read(root, NodeField.KIND) & NodeFlag.SHADOW_ROOT) !== 0
    ? root
    : ownerDocumentOf(element);
};

const attributeOf = (
  node: XAttr,
): {
  namespace: string | null;
  prefix: string | null;
  localName: string;
  value: string;
} => {
  if (node.detached === undefined) {
    return attributeList(node.element)[node.index];
  }
  const target = Platform.unwrap(node.detached)!;
  return { ...attrState(target), value: attrValue(target) };
};

const nodeKind = (node: XNode): number => (isAttribute(node) ? NodeType.ATTRIBUTE : kindOf(node));

const stringValue = (node: XNode): string => {
  if (isAttribute(node)) {
    return attributeOf(node)?.value ?? '';
  }
  switch (kindOf(node)) {
    case NodeType.ELEMENT:
    case NodeType.DOCUMENT:
    case 11: {
      let text = '';
      for (let current = following(node, node); current !== 0; current = following(current, node)) {
        const kind = kindOf(current);
        if (kind === NodeType.TEXT || kind === NodeType.CDATA_SECTION) {
          text += binding.data(current);
        }
      }
      return text;
    }
    case NodeType.TEXT:
    case NodeType.CDATA_SECTION:
    case NodeType.COMMENT:
    case NodeType.PROCESSING_INSTRUCTION:
      return binding.data(node);
    default:
      return '';
  }
};

const toNumber = (value: Value): number => {
  if (typeof value === 'number') {
    return value;
  }
  if (typeof value === 'boolean') {
    return value ? 1 : 0;
  }
  const text = typeof value === 'string' ? value : value.length === 0 ? '' : stringValue(value[0]);
  return /^\s*-?(\d+(\.\d*)?|\.\d+)\s*$/.test(text) ? Number(text) : Number.NaN;
};

const toString = (value: Value): string => {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (typeof value === 'number') {
    if (Number.isNaN(value)) {
      return 'NaN';
    }
    if (!Number.isFinite(value)) {
      return value > 0 ? 'Infinity' : '-Infinity';
    }
    return Number.isInteger(value) ? `${value === 0 ? 0 : value}` : `${value}`;
  }
  return value.length === 0 ? '' : stringValue(value[0]);
};

const toBoolean = (value: Value): boolean => {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return value !== 0 && !Number.isNaN(value);
  }
  if (typeof value === 'string') {
    return value.length > 0;
  }
  return value.length > 0;
};

const positionIn = (context: Context, root: number, node: number): number => {
  let order = context.order.get(root);
  if (order === undefined) {
    order = new Map();
    let index = 0;
    for (let current = root; current !== 0; current = following(current, root)) {
      order.set(current, index++);
    }
    context.order.set(root, order);
  }
  return order.get(node) ?? 0;
};

const unique = (nodes: XNode[]): XNode[] => {
  const result: XNode[] = [];
  const seen = new Set<string>();
  for (const node of nodes) {
    const key = isAttribute(node) ? `${node.element}@${node.index}` : `${node}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(node);
    }
  }
  return result;
};

const sortNodes = (nodes: XNode[], context: Context): XNode[] => {
  if (nodes.length < 2) {
    return nodes;
  }
  return unique(nodes)
    .map((node) => {
      const element = isAttribute(node) ? node.element : node;
      const root = element === 0 ? 0 : rootOf(element);
      const position = element === 0 ? 0 : positionIn(context, root, element);
      return { node, root, position, attribute: isAttribute(node) ? node.index : -1 };
    })
    .sort((a, b) => a.root - b.root || a.position - b.position || a.attribute - b.attribute)
    .map(({ node }) => node);
};

const axisNodes = (axis: string, node: XNode): XNode[] => {
  const element = isAttribute(node) ? node.element : node;
  const result: XNode[] = [];
  if (element === 0) {
    return axis === 'self' || axis === 'ancestor-or-self' || axis === 'descendant-or-self' ? [node] : [];
  }
  switch (axis) {
    case 'self':
      return [node];
    case 'child': {
      if (isAttribute(node)) {
        return [];
      }
      for (const child of childrenOf(node)) {
        result.push(child);
      }
      return result;
    }
    case 'attribute':
      if (isAttribute(node) || kindOf(node) !== NodeType.ELEMENT) {
        return [];
      }
      return attributeList(node)
        .map((attribute, index) => ({ attribute, index }))
        .filter(({ attribute }) => attribute.namespace !== 'http://www.w3.org/2000/xmlns/')
        .map(({ index }) => ({ element: node, index }));
    case 'parent':
      if (isAttribute(node)) {
        return [node.element];
      }
      return parentOf(node) === 0 ? [] : [parentOf(node)];
    case 'ancestor':
    case 'ancestor-or-self': {
      if (axis === 'ancestor-or-self') {
        result.push(node);
      }
      for (
        let current = isAttribute(node) ? node.element : parentOf(node);
        current !== 0;
        current = parentOf(current)
      ) {
        result.push(current);
      }
      return result;
    }
    case 'descendant':
    case 'descendant-or-self':
      if (axis === 'descendant-or-self') {
        result.push(node);
      }
      if (isAttribute(node)) {
        return result;
      }
      for (let current = following(node, node); current !== 0; current = following(current, node)) {
        result.push(current);
      }
      return result;
    case 'following-sibling':
      if (isAttribute(node)) {
        return [];
      }
      for (let current = nextSiblingOf(node); current !== 0; current = nextSiblingOf(current)) {
        result.push(current);
      }
      return result;
    case 'preceding-sibling':
      if (isAttribute(node)) {
        return [];
      }
      for (let current = previousSiblingOf(node); current !== 0; current = previousSiblingOf(current)) {
        result.push(current);
      }
      return result;
    case 'following': {
      const root = rootOf(element);
      let start = isAttribute(node) ? following(element, root) : 0;
      if (!isAttribute(node)) {
        for (let current = node; current !== 0; current = parentOf(current)) {
          const next = nextSiblingOf(current);
          if (next !== 0) {
            start = next;
            break;
          }
        }
      }
      for (let current = start; current !== 0; current = following(current, root)) {
        result.push(current);
      }
      return result;
    }
    case 'preceding': {
      const ancestors = new Set<number>();
      for (let current = element; current !== 0; current = parentOf(current)) {
        ancestors.add(current);
      }
      const root = rootOf(element);
      for (let current: number = root; current !== 0 && current !== element; current = following(current, root)) {
        if (!ancestors.has(current)) {
          result.push(current);
        }
      }
      return result.reverse();
    }
    default:
      return [];
  }
};

const REVERSE_AXES = new Set(['ancestor', 'ancestor-or-self', 'preceding', 'preceding-sibling']);

const elementNamespace = (id: number): string | null => {
  switch (namespaceOf(id)) {
    case NamespaceCode.HTML:
      return Namespace.HTML;
    case NamespaceCode.SVG:
      return Namespace.SVG;
    case NamespaceCode.MATHML:
      return 'http://www.w3.org/1998/Math/MathML';
    default:
      return binding.namespaceUri(id);
  }
};

const matchesTest = (test: NodeTest, node: XNode, axis: string, context: Context): boolean => {
  const kind = nodeKind(node);
  if (test.kind === 'type') {
    switch (test.type) {
      case 'node':
        return true;
      case 'text':
        return kind === NodeType.TEXT || kind === NodeType.CDATA_SECTION;
      case 'comment':
        return kind === NodeType.COMMENT;
      default:
        return (
          kind === NodeType.PROCESSING_INSTRUCTION &&
          (test.literal === null || binding.processingInstructionTarget(node as number) === test.literal)
        );
    }
  }
  const principal = axis === 'attribute' ? NodeType.ATTRIBUTE : axis === 'namespace' ? -1 : NodeType.ELEMENT;
  if (kind !== principal) {
    return false;
  }
  if (test.prefix === null && test.local === '*') {
    return true;
  }
  let namespace: string | null;
  let local: string;
  if (isAttribute(node)) {
    const attribute = attributeOf(node);
    namespace = attribute.namespace;
    local = attribute.localName;
  } else {
    namespace = elementNamespace(node);
    local = elementLocalName(node);
  }
  if (test.prefix !== null) {
    return namespace === context.namespaces.get(test.prefix) && (test.local === '*' || test.local === local);
  }
  if (principal === NodeType.ELEMENT) {
    const html =
      !isAttribute(node) && namespaceOf(node) === NamespaceCode.HTML && !isXMLDocument(ownerDocumentOf(node));
    if (html) {
      return local === test.local.toLowerCase();
    }
    return namespace === null && local === test.local;
  }
  return namespace === null && local === test.local;
};

const hasAncestorIn = (node: XNode, ancestors: Set<number>): boolean => {
  if (isAttribute(node)) {
    return false;
  }
  for (let parent = parentOf(node); parent !== 0; parent = parentOf(parent)) {
    if (ancestors.has(parent)) {
      return true;
    }
  }
  return false;
};

const evaluateSteps = (start: XNode[], steps: Step[], context: Context): XNode[] => {
  let nodes = start;
  for (const step of steps) {
    const next: XNode[] = [];
    const dedupDescendants = (step.axis === 'descendant' || step.axis === 'descendant-or-self') && nodes.length > 1;
    let nodeIds: Set<number> | undefined;
    if (dedupDescendants) {
      nodeIds = new Set<number>();
      for (const node of nodes) {
        if (!isAttribute(node)) {
          nodeIds.add(node);
        }
      }
    }
    for (const node of nodes) {
      if (nodeIds !== undefined && hasAncestorIn(node, nodeIds)) {
        continue;
      }
      let candidates = axisNodes(step.axis, node).filter((candidate) =>
        matchesTest(step.test, candidate, step.axis, context),
      );
      for (const predicate of step.predicates) {
        candidates = applyPredicate(candidates, predicate, context);
      }
      if (REVERSE_AXES.has(step.axis)) {
        candidates.reverse();
      }
      for (const candidate of candidates) {
        next.push(candidate);
      }
    }
    nodes = sortNodes(next, context);
  }
  return nodes;
};

const applyPredicate = (nodes: XNode[], predicate: Expr, context: Context): XNode[] => {
  return nodes.filter((node, index) => {
    const result = evaluate(predicate, { ...context, node, position: index + 1, size: nodes.length });
    return typeof result === 'number' ? result === index + 1 : toBoolean(result);
  });
};

const compare = (op: string, left: Value, right: Value): boolean => {
  const leftSet = Array.isArray(left);
  const rightSet = Array.isArray(right);
  if (leftSet && rightSet) {
    if (left.length === 0 || right.length === 0) {
      return false;
    }
    if (op === '=') {
      const [smaller, larger] = left.length <= right.length ? [left, right] : [right, left];
      const set = new Set<string>();
      for (const node of smaller) {
        set.add(stringValue(node));
      }
      for (const node of larger) {
        if (set.has(stringValue(node))) {
          return true;
        }
      }
      return false;
    }
    if (op === '!=') {
      const first = stringValue(right[0]);
      for (let i = 1; i < right.length; i++) {
        if (stringValue(right[i]) !== first) {
          return true;
        }
      }
      for (const node of left) {
        if (stringValue(node) !== first) {
          return true;
        }
      }
      return false;
    }
    let minL = Number.POSITIVE_INFINITY;
    let maxL = Number.NEGATIVE_INFINITY;
    let hasL = false;
    for (const node of left) {
      const value = toNumber(stringValue(node));
      if (!Number.isNaN(value)) {
        hasL = true;
        if (value < minL) {
          minL = value;
        }
        if (value > maxL) {
          maxL = value;
        }
      }
    }
    if (!hasL) {
      return false;
    }
    let minR = Number.POSITIVE_INFINITY;
    let maxR = Number.NEGATIVE_INFINITY;
    let hasR = false;
    for (const node of right) {
      const value = toNumber(stringValue(node));
      if (!Number.isNaN(value)) {
        hasR = true;
        if (value < minR) {
          minR = value;
        }
        if (value > maxR) {
          maxR = value;
        }
      }
    }
    if (!hasR) {
      return false;
    }
    switch (op) {
      case '<':
        return minL < maxR;
      case '<=':
        return minL <= maxR;
      case '>':
        return maxL > minR;
      default:
        return maxL >= minR;
    }
  }
  if (leftSet || rightSet) {
    const set = (leftSet ? left : right) as XNode[];
    const other = leftSet ? right : left;
    return set.some((node) => {
      const value = stringValue(node);
      const atom: Value =
        typeof other === 'number' ? toNumber(value) : typeof other === 'boolean' ? toBoolean([node]) : value;
      return leftSet
        ? compareAtoms(op, atom, other as string | number | boolean)
        : compareAtoms(op, other as string | number | boolean, atom);
    });
  }
  return compareAtoms(op, left, right);
};

const compareAtoms = (op: string, left: string | number | boolean, right: string | number | boolean): boolean => {
  if (op === '=' || op === '!=') {
    let equal: boolean;
    if (typeof left === 'boolean' || typeof right === 'boolean') {
      equal = toBoolean(left) === toBoolean(right);
    } else if (typeof left === 'number' || typeof right === 'number') {
      equal = toNumber(left) === toNumber(right);
    } else {
      equal = left === right;
    }
    return op === '=' ? equal : !equal;
  }
  const a = toNumber(left);
  const b = toNumber(right);
  switch (op) {
    case '<':
      return a < b;
    case '<=':
      return a <= b;
    case '>':
      return a > b;
    default:
      return a >= b;
  }
};

const nodeSet = (value: Value, context: Context): XNode[] => {
  if (!Array.isArray(value)) {
    throw typeError(context.realm, 'The expression does not evaluate to a node-set.');
  }
  return value;
};

const nameOf = (node: XNode, part: 'local' | 'namespace' | 'name'): string => {
  if (isAttribute(node)) {
    const attribute = attributeOf(node);
    if (part === 'local') {
      return attribute.localName;
    }
    if (part === 'namespace') {
      return attribute.namespace ?? '';
    }
    return attribute.prefix === null ? attribute.localName : `${attribute.prefix}:${attribute.localName}`;
  }
  const kind = kindOf(node);
  if (kind === NodeType.ELEMENT) {
    if (part === 'namespace') {
      return elementNamespace(node) ?? '';
    }
    return part === 'local' ? elementLocalName(node) : binding.qualifiedName(node);
  }
  if (kind === NodeType.PROCESSING_INSTRUCTION && part !== 'namespace') {
    return binding.processingInstructionTarget(node);
  }
  return '';
};

const callFunction = (name: string, args: Expr[], context: Context): Value => {
  const arg = (index: number): Value => evaluate(args[index], context);
  const contextNodeSet = (): XNode[] => (args.length > 0 ? nodeSet(arg(0), context) : [context.node]);
  switch (name) {
    case 'last':
      return context.size;
    case 'position':
      return context.position;
    case 'count':
      return nodeSet(arg(0), context).length;
    case 'id': {
      const value = arg(0);
      const ids = (Array.isArray(value) ? value.map(stringValue).join(' ') : toString(value))
        .split(/\s+/)
        .filter(Boolean);
      const root = idScope(context.node);
      const result: XNode[] = [];
      for (const id of ids) {
        const found = binding.elementById(root, id);
        if (found !== 0) {
          result.push(found);
        }
      }
      return sortNodes(result, context);
    }
    case 'local-name': {
      const nodes = sortNodes(contextNodeSet(), context);
      return nodes.length === 0 ? '' : nameOf(nodes[0], 'local');
    }
    case 'namespace-uri': {
      const nodes = sortNodes(contextNodeSet(), context);
      return nodes.length === 0 ? '' : nameOf(nodes[0], 'namespace');
    }
    case 'name': {
      const nodes = sortNodes(contextNodeSet(), context);
      return nodes.length === 0 ? '' : nameOf(nodes[0], 'name');
    }
    case 'string':
      return args.length === 0 ? stringValue(context.node) : toString(arg(0));
    case 'concat':
      return args.map((_, index) => toString(arg(index))).join('');
    case 'starts-with':
      return toString(arg(0)).startsWith(toString(arg(1)));
    case 'contains':
      return toString(arg(0)).includes(toString(arg(1)));
    case 'substring-before': {
      const text = toString(arg(0));
      const index = text.indexOf(toString(arg(1)));
      return index === -1 ? '' : text.slice(0, index);
    }
    case 'substring-after': {
      const text = toString(arg(0));
      const search = toString(arg(1));
      const index = text.indexOf(search);
      return index === -1 ? '' : text.slice(index + search.length);
    }
    case 'substring': {
      const text = Array.from(toString(arg(0)));
      const start = Math.round(toNumber(arg(1)));
      const end = args.length > 2 ? start + Math.round(toNumber(arg(2))) : Number.POSITIVE_INFINITY;
      return text.filter((_, index) => index + 1 >= start && index + 1 < end).join('');
    }
    case 'string-length':
      return Array.from(args.length === 0 ? stringValue(context.node) : toString(arg(0))).length;
    case 'normalize-space':
      return (args.length === 0 ? stringValue(context.node) : toString(arg(0))).replace(/[\t\n\r ]+/g, ' ').trim();
    case 'translate': {
      const text = toString(arg(0));
      const from = Array.from(toString(arg(1)));
      const to = Array.from(toString(arg(2)));
      return Array.from(text)
        .map((char) => {
          const index = from.indexOf(char);
          return index === -1 ? char : (to[index] ?? '');
        })
        .join('');
    }
    case 'boolean':
      return toBoolean(arg(0));
    case 'not':
      return !toBoolean(arg(0));
    case 'true':
      return true;
    case 'false':
      return false;
    case 'lang': {
      const wanted = toString(arg(0)).toLowerCase();
      for (
        let current = isAttribute(context.node) ? context.node.element : context.node;
        current !== 0;
        current = parentOf(current)
      ) {
        if (kindOf(current) !== NodeType.ELEMENT) {
          continue;
        }
        const value =
          binding.getAttributeNs(current, 'http://www.w3.org/XML/1998/namespace', 'lang') ??
          binding.getAttributeNs(current, null, 'lang');
        if (value !== null) {
          const lowered = value.toLowerCase();
          return lowered === wanted || lowered.startsWith(`${wanted}-`);
        }
      }
      return false;
    }
    case 'number':
      return args.length === 0 ? toNumber(stringValue(context.node)) : toNumber(arg(0));
    case 'sum':
      return nodeSet(arg(0), context).reduce<number>((total, node) => total + toNumber(stringValue(node)), 0);
    case 'floor':
      return Math.floor(toNumber(arg(0)));
    case 'ceiling':
      return Math.ceil(toNumber(arg(0)));
    case 'round': {
      const value = toNumber(arg(0));
      return Number.isFinite(value) ? Math.floor(value + 0.5) : value;
    }
    default:
      throw domException(context.realm, 'SyntaxError', `Unknown XPath function ${name}().`);
  }
};

const evaluate = (expr: Expr, context: Context): Value => {
  switch (expr.kind) {
    case 'number':
      return expr.value;
    case 'string':
      return expr.value;
    case 'variable':
      throw domException(context.realm, 'SyntaxError', 'XPath variables are not supported.');
    case 'negate':
      return -toNumber(evaluate(expr.operand, context));
    case 'call':
      return callFunction(expr.name, expr.args, context);
    case 'binary': {
      if (expr.op === 'or') {
        return toBoolean(evaluate(expr.left, context)) || toBoolean(evaluate(expr.right, context));
      }
      if (expr.op === 'and') {
        return toBoolean(evaluate(expr.left, context)) && toBoolean(evaluate(expr.right, context));
      }
      const left = evaluate(expr.left, context);
      const right = evaluate(expr.right, context);
      switch (expr.op) {
        case '|': {
          const union = nodeSet(left, context).slice();
          for (const item of nodeSet(right, context)) {
            union.push(item);
          }
          return sortNodes(union, context);
        }
        case '+':
          return toNumber(left) + toNumber(right);
        case '-':
          return toNumber(left) - toNumber(right);
        case '*':
          return toNumber(left) * toNumber(right);
        case 'div':
          return toNumber(left) / toNumber(right);
        case 'mod':
          return toNumber(left) % toNumber(right);
        default:
          return compare(expr.op, left, right);
      }
    }
    case 'path': {
      let start: XNode[];
      if (expr.filter !== null) {
        let value = evaluate(expr.filter, context);
        if (expr.filterPredicates.length > 0 || expr.steps.length > 0) {
          let nodes = nodeSet(value, context);
          for (const predicate of expr.filterPredicates) {
            nodes = applyPredicate(nodes, predicate, context);
          }
          value = nodes;
        }
        if (expr.steps.length === 0) {
          return value;
        }
        start = value as XNode[];
      } else if (expr.absolute) {
        start = [rootOf(isAttribute(context.node) ? context.node.element : context.node)];
      } else {
        start = [context.node];
      }
      return evaluateSteps(start, expr.steps, context);
    }
    default:
      return [];
  }
};

const compile = (R: Realm, expression: string): Expr => {
  try {
    const parser = new Parser(tokenize(expression));
    const expr = parser.parseExpr();
    if (parser.position !== parser.tokens.length) {
      throw new ParseError(`unexpected token ${parser.peek()}`);
    }
    return expr;
  } catch (error) {
    if (error instanceof ParseError) {
      throw domException(R, 'SyntaxError', `The string '${expression}' is not a valid XPath expression.`);
    }
    throw error;
  }
};

class XPathResultImpl extends StateImpl<ResultState> {}
class XPathExpressionImpl extends StateImpl<Compiled> {}

const resultState = (self: Platform): ResultState => StateImpl.state(self as XPathResultImpl);

const iteratorInvalid = (state: ResultState): boolean =>
  (state.type === 4 || state.type === 5) && state.version !== treeVersion();

const prefixesOf = (expr: Expr, prefixes: Set<string>): Set<string> => {
  switch (expr.kind) {
    case 'call':
      expr.args.forEach((arg) => prefixesOf(arg, prefixes));
      break;
    case 'binary':
      prefixesOf(expr.left, prefixes);
      prefixesOf(expr.right, prefixes);
      break;
    case 'negate':
      prefixesOf(expr.operand, prefixes);
      break;
    case 'path':
      if (expr.filter !== null) {
        prefixesOf(expr.filter, prefixes);
      }
      for (const step of expr.steps) {
        if (step.test.kind === 'name' && step.test.prefix !== null) {
          prefixes.add(step.test.prefix);
        }
        step.predicates.forEach((predicate) => prefixesOf(predicate, prefixes));
      }
      expr.filterPredicates.forEach((predicate) => prefixesOf(predicate, prefixes));
      break;
  }
  return prefixes;
};

const compileWith = (R: Realm, expression: string, resolver: object | null): Compiled => {
  const expr = compile(R, expression);
  const namespaces = new Map<string, string>();
  for (const prefix of prefixesOf(expr, new Set())) {
    const result =
      resolver === null
        ? prefix === 'xml'
          ? 'http://www.w3.org/XML/1998/namespace'
          : null
        : callUserObject(R, resolver, 'lookupNamespaceURI', undefined, [prefix]);
    if (result === null || result === undefined) {
      throw domException(R, 'NamespaceError', `The prefix '${prefix}' is not bound to a namespace.`);
    }
    namespaces.set(prefix, `${result as string}`);
  }
  return { expr, namespaces };
};

const objectOf = (node: XNode): object => {
  if (isAttribute(node) && node.detached !== undefined) {
    return node.detached;
  }
  if (isAttribute(node)) {
    const element = wrap(node.element)!;
    const attribute = attributeOf(node);
    const getAttributeNodeNS = getProperty(element, 'getAttributeNodeNS');
    if (isCallable(getAttributeNodeNS)) {
      const result = applyCallable(getAttributeNodeNS, element, [attribute.namespace, attribute.localName]);
      if (isObject(result)) {
        return result;
      }
    }
    throw new TypeError('Failed to resolve attribute node.');
  }
  return wrap(node)!;
};

const contextNodeOf = (node: object): XNode => {
  const target = Platform.unwrap(node)!;
  const id = NodeImpl.id(target as NodeImpl);
  if (id !== 0) {
    return id;
  }
  const state = attrState(target);
  if (state.element === 0) {
    return { element: 0, index: -1, detached: node };
  }
  const index = attributeList(state.element).findIndex(
    (attribute) => attribute.namespace === state.namespace && attribute.localName === state.localName,
  );
  return { element: state.element, index };
};

const run = (R: Realm, { expr, namespaces }: Compiled, contextNode: object, type: number): object => {
  const node = contextNodeOf(contextNode);
  const context: Context = { node, position: 1, size: 1, namespaces, order: new Map(), realm: R };
  let value = evaluate(expr, context);
  let resultType = type;
  if (type === 0) {
    resultType = Array.isArray(value) ? 4 : typeof value === 'number' ? 1 : typeof value === 'string' ? 2 : 3;
  }
  switch (resultType) {
    case 1:
      value = toNumber(value);
      break;
    case 2:
      value = toString(value);
      break;
    case 3:
      value = toBoolean(value);
      break;
    default:
      if (!Array.isArray(value)) {
        throw typeError(R, 'The expression does not evaluate to a node-set.');
      }
  }
  const stored = Array.isArray(value) ? (resultType >= 8 ? value.slice(0, 1) : value).map(objectOf) : value;
  return tie(
    create(R, IFACE.XPathResult, XPathResultImpl, [
      { type: resultType, value: stored, index: 0, version: treeVersion() },
    ]),
    contextNode,
  );
};

export const XPathResult = {
  get_resultType: (_: Realm, self: Platform) => resultState(self).type,
  get_numberValue(R: Realm, self: Platform): number {
    const state = resultState(self);
    if (state.type !== 1) {
      throw typeError(R, 'The result is not a number.');
    }
    return state.value as number;
  },
  get_stringValue(R: Realm, self: Platform): string {
    const state = resultState(self);
    if (state.type !== 2) {
      throw typeError(R, 'The result is not a string.');
    }
    return state.value as string;
  },
  get_booleanValue(R: Realm, self: Platform): boolean {
    const state = resultState(self);
    if (state.type !== 3) {
      throw typeError(R, 'The result is not a boolean.');
    }
    return state.value as boolean;
  },
  get_singleNodeValue(R: Realm, self: Platform): object | null {
    const state = resultState(self);
    if (state.type !== 8 && state.type !== 9) {
      throw typeError(R, 'The result is not a single node.');
    }
    return (state.value as object[])[0] ?? null;
  },
  get_invalidIteratorState: (_: Realm, self: Platform) => iteratorInvalid(resultState(self)),
  get_snapshotLength(R: Realm, self: Platform): number {
    const state = resultState(self);
    if (state.type !== 6 && state.type !== 7) {
      throw typeError(R, 'The result is not a snapshot.');
    }
    return (state.value as object[]).length;
  },
  iterateNext(R: Realm, self: Platform): object | null {
    const state = resultState(self);
    if (state.type !== 4 && state.type !== 5) {
      throw typeError(R, 'The result is not an iterator.');
    }
    if (iteratorInvalid(state)) {
      throw domException(R, 'InvalidStateError', 'The document has been mutated since the result was returned.');
    }
    return (state.value as object[])[state.index++] ?? null;
  },
  snapshotItem(R: Realm, self: Platform, index: number): object | null {
    const state = resultState(self);
    if (state.type !== 6 && state.type !== 7) {
      throw typeError(R, 'The result is not a snapshot.');
    }
    return (state.value as object[])[index] ?? null;
  },
};

export const XPathExpression = {
  evaluate(R: Realm, self: Platform, contextNode: object, type: number): object {
    return run(R, StateImpl.state(self as XPathExpressionImpl), contextNode, type);
  },
};

export const XPathEvaluatorBase = {
  createExpression(R: Realm, _: Platform, expression: string, resolver: object | null): object {
    return create(R, IFACE.XPathExpression, XPathExpressionImpl, [compileWith(R, expression, resolver)]);
  },
  createNSResolver: (_: Realm, __: Platform, node: object) => node,
  evaluate(
    R: Realm,
    _: Platform,
    expression: string,
    contextNode: object,
    resolver: object | null,
    type: number,
  ): object {
    return run(R, compileWith(R, expression, resolver), contextNode, type);
  },
};

class XPathEvaluatorImpl extends StateImpl<object> {}

export const XPathEvaluator = {
  construct: (R: Realm, newTarget: AnyConstructor) =>
    create(R, IFACE.XPathEvaluator, XPathEvaluatorImpl, [{}], newTarget),
  ...XPathEvaluatorBase,
};
