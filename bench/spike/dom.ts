import * as native from '../../napi/chamdom/binding.js';

const NodeField = {
  COUNT: 10,
  PARENT: 0,
  FIRST_CHILD: 1,
  LAST_CHILD: 2,
  PREVIOUS_SIBLING: 3,
  NEXT_SIBLING: 4,
  KIND: 5,
  NAME: 6,
} as const;

const HeaderField = {
  PAGE_COUNT: 0,
} as const;

const NodeType = {
  TEXT: 3,
} as const;

const ERRORS = ['HierarchyRequestError', 'NotFoundError', 'InvalidCharacterError'] as const;

const header = new Uint32Array(native.header());
const pages: Uint32Array[] = [];
const names: string[] = [];

const sync = (): void => {
  while (pages.length < header[HeaderField.PAGE_COUNT]) {
    pages.push(new Uint32Array(native.page(pages.length)));
  }
};

const read = (id: number, field: number): number => {
  const page = 31 - Math.clz32((id >>> 8) + 1);
  return pages[page][(id - (((1 << page) - 1) << 8)) * NodeField.COUNT + field];
};

const check = (status: number): void => {
  if (status < 0) {
    throw new DOMException('The operation would yield an incorrect node tree.', ERRORS[-status - 1]);
  }
};

export const createDom = () => {
  class Document {
    readonly id = native.createDocument(false);
    readonly wrappers: (Node | undefined)[] = [];

    wrap(id: number): Node | null {
      if (id === 0) {
        return null;
      }
      return (this.wrappers[id] ??=
        read(id, NodeField.KIND) === NodeType.TEXT ? new Text(this, id) : new Element(this, id));
    }

    createElement(name: string): Element {
      const id = native.createElement(this.id, `${name}`);
      check(id);
      sync();
      return this.wrap(id) as Element;
    }

    createTextNode(data: string): Text {
      const id = native.createText(this.id, `${data}`);
      sync();
      return this.wrap(id) as Text;
    }
  }

  class Node {
    readonly doc: Document;
    readonly id: number;

    constructor(doc: Document, id: number) {
      this.doc = doc;
      this.id = id;
    }

    get nodeType(): number {
      return read(this.id, NodeField.KIND) & 0xf;
    }

    get parentNode(): Node | null {
      return this.doc.wrap(read(this.id, NodeField.PARENT));
    }

    get firstChild(): Node | null {
      return this.doc.wrap(read(this.id, NodeField.FIRST_CHILD));
    }

    get lastChild(): Node | null {
      return this.doc.wrap(read(this.id, NodeField.LAST_CHILD));
    }

    get previousSibling(): Node | null {
      return this.doc.wrap(read(this.id, NodeField.PREVIOUS_SIBLING));
    }

    get nextSibling(): Node | null {
      return this.doc.wrap(read(this.id, NodeField.NEXT_SIBLING));
    }

    get textContent(): string | null {
      return native.textContent(this.id);
    }

    set textContent(value: string | null) {
      native.setTextContent(this.id, value ?? '');
      sync();
    }

    appendChild<T extends Node>(node: T): T {
      return this.insertBefore(node, null);
    }

    insertBefore<T extends Node>(node: T, child: Node | null): T {
      check(native.insertBefore(this.id, node.id, child === null ? 0 : child.id));
      return node;
    }

    removeChild<T extends Node>(child: T): T {
      check(native.removeChild(this.id, child.id));
      return child;
    }
  }

  class Element extends Node {
    get localName(): string {
      const name = read(this.id, NodeField.NAME);
      return (names[name] ??= native.localName(name));
    }

    getAttribute(name: string): string | null {
      return native.getAttribute(this.id, `${name}`);
    }

    setAttribute(name: string, value: string): void {
      check(native.setAttribute(this.id, `${name}`, `${value}`));
    }
  }

  class Text extends Node {}

  return { Document, Node, Element, Text };
};
