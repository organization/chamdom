import { domException } from '../errors';
import { NamespaceCode, NodeType, binding, elementLocalName, namespaceOf } from '../native';
import type { Platform } from '../platform';
import { nodeId, ownerDocumentOf, wrap } from '../wrap';
import { createCollection } from './collections';
import { mutations } from './mutations';
import { idOfSelf } from './node';
import { firstChildOf, kindOf, nextSiblingOf, parentOf } from './tree';
import type { Realm } from '../types/realm';

const isHTML = (id: number, ...names: string[]): boolean =>
  kindOf(id) === NodeType.ELEMENT && namespaceOf(id) === NamespaceCode.HTML && names.includes(elementLocalName(id));

const firstChild = (parent: number, ...names: string[]): number => {
  for (let child = firstChildOf(parent); child !== 0; child = nextSiblingOf(child)) {
    if (isHTML(child, ...names)) {
      return child;
    }
  }
  return 0;
};

const appendChildren = (parent: number, out: number[], ...names: string[]): void => {
  for (let child = firstChildOf(parent); child !== 0; child = nextSiblingOf(child)) {
    if (isHTML(child, ...names)) {
      out.push(child);
    }
  }
};

const children = (parent: number, ...names: string[]): number[] => {
  const found: number[] = [];
  appendChildren(parent, found, ...names);
  return found;
};

const create = (table: number, name: string): number =>
  binding.createElementNs(ownerDocumentOf(table), 'http://www.w3.org/1999/xhtml', name);

const headPosition = (table: number): number => {
  for (let child = firstChildOf(table); child !== 0; child = nextSiblingOf(child)) {
    if (kindOf(child) === NodeType.ELEMENT && !isHTML(child, 'caption', 'colgroup')) {
      return child;
    }
  }
  return 0;
};

const removeFirst = (R: Realm, table: number, name: string): void => {
  const child = firstChild(table, name);
  if (child !== 0) {
    mutations.remove(R, child);
  }
};

const tableRows = (table: number): number[] => {
  const head: number[] = [];
  const body: number[] = [];
  const foot: number[] = [];
  for (let child = firstChildOf(table); child !== 0; child = nextSiblingOf(child)) {
    if (isHTML(child, 'tr')) {
      body.push(child);
    } else if (isHTML(child, 'thead')) {
      appendChildren(child, head, 'tr');
    } else if (isHTML(child, 'tbody')) {
      appendChildren(child, body, 'tr');
    } else if (isHTML(child, 'tfoot')) {
      appendChildren(child, foot, 'tr');
    }
  }
  for (const row of body) {
    head.push(row);
  }
  for (const row of foot) {
    head.push(row);
  }
  return head;
};

const collections = new WeakMap<Platform, Record<string, object>>();

const cached = (self: Platform, name: string, make: () => object): object => {
  let entry = collections.get(self);
  if (entry === undefined) {
    entry = {};
    collections.set(self, entry);
  }
  entry[name] ??= make();
  return entry[name];
};

const childCollection = (R: Realm, self: Platform, ...names: string[]): object =>
  cached(self, names[0], () =>
    createCollection(R, idOfSelf(self), (id) => isHTML(id, ...names), { childrenOnly: true }),
  );

const checkIndex = (R: Realm, index: number, length: number, inclusive: boolean): void => {
  if (index < -1 || (inclusive ? index > length : index >= length)) {
    throw domException(R, 'IndexSizeError', `The index ${index} is outside the allowed range.`);
  }
};

const insertChild = (R: Realm, parent: number, name: string, index: number, ...matchNames: string[]): object => {
  if (index === -1) {
    const element = create(parent, name);
    mutations.append(R, element, parent);
    return wrap(element)!;
  }
  const items = children(parent, ...matchNames);
  checkIndex(R, index, items.length, true);
  const element = create(parent, name);
  if (index === items.length) {
    mutations.append(R, element, parent);
  } else {
    mutations.preInsert(R, element, parent, items[index]);
  }
  return wrap(element)!;
};

const deleteChild = (R: Realm, items: number[], index: number): void => {
  checkIndex(R, index, items.length, false);
  const target = index === -1 ? items.at(-1) : items[index];
  if (target !== undefined) {
    mutations.remove(R, target);
  }
};

const HTMLTableElement = {
  get_caption: (_: Realm, self: Platform) => wrap(firstChild(idOfSelf(self), 'caption')),
  set_caption(R: Realm, self: Platform, value: object | null): void {
    const table = idOfSelf(self);
    removeFirst(R, table, 'caption');
    if (value !== null) {
      mutations.preInsert(R, nodeId(value), table, firstChildOf(table));
    }
  },
  createCaption(R: Realm, self: Platform): object {
    const table = idOfSelf(self);
    const existing = firstChild(table, 'caption');
    if (existing !== 0) {
      return wrap(existing)!;
    }
    const caption = create(table, 'caption');
    mutations.preInsert(R, caption, table, firstChildOf(table));
    return wrap(caption)!;
  },
  deleteCaption: (R: Realm, self: Platform) => removeFirst(R, idOfSelf(self), 'caption'),
  get_tHead: (_: Realm, self: Platform) => wrap(firstChild(idOfSelf(self), 'thead')),
  set_tHead(R: Realm, self: Platform, value: object | null): void {
    const table = idOfSelf(self);
    if (value !== null && !isHTML(nodeId(value), 'thead')) {
      throw domException(R, 'HierarchyRequestError', 'The value must be a thead element.');
    }
    removeFirst(R, table, 'thead');
    if (value !== null) {
      mutations.preInsert(R, nodeId(value), table, headPosition(table));
    }
  },
  createTHead(R: Realm, self: Platform): object {
    const table = idOfSelf(self);
    const existing = firstChild(table, 'thead');
    if (existing !== 0) {
      return wrap(existing)!;
    }
    const head = create(table, 'thead');
    mutations.preInsert(R, head, table, headPosition(table));
    return wrap(head)!;
  },
  deleteTHead: (R: Realm, self: Platform) => removeFirst(R, idOfSelf(self), 'thead'),
  get_tFoot: (_: Realm, self: Platform) => wrap(firstChild(idOfSelf(self), 'tfoot')),
  set_tFoot(R: Realm, self: Platform, value: object | null): void {
    const table = idOfSelf(self);
    if (value !== null && !isHTML(nodeId(value), 'tfoot')) {
      throw domException(R, 'HierarchyRequestError', 'The value must be a tfoot element.');
    }
    removeFirst(R, table, 'tfoot');
    if (value !== null) {
      mutations.append(R, nodeId(value), table);
    }
  },
  createTFoot(R: Realm, self: Platform): object {
    const table = idOfSelf(self);
    const existing = firstChild(table, 'tfoot');
    if (existing !== 0) {
      return wrap(existing)!;
    }
    const foot = create(table, 'tfoot');
    mutations.append(R, foot, table);
    return wrap(foot)!;
  },
  deleteTFoot: (R: Realm, self: Platform) => removeFirst(R, idOfSelf(self), 'tfoot'),
  get_tBodies: (R: Realm, self: Platform) => childCollection(R, self, 'tbody'),
  createTBody(R: Realm, self: Platform): object {
    const table = idOfSelf(self);
    const body = create(table, 'tbody');
    const last = children(table, 'tbody').at(-1);
    mutations.preInsert(R, body, table, last === undefined ? 0 : nextSiblingOf(last));
    return wrap(body)!;
  },
  get_rows: (R: Realm, self: Platform) =>
    cached(self, 'rows', () => {
      const table = idOfSelf(self);
      return createCollection(R, table, () => true, { source: () => tableRows(table) });
    }),
  insertRow(R: Realm, self: Platform, index: number): object {
    const table = idOfSelf(self);
    if (index === -1) {
      let lastHead = 0;
      let lastBody = 0;
      let lastFoot = 0;
      let lastTBody = 0;
      for (let child = firstChildOf(table); child !== 0; child = nextSiblingOf(child)) {
        if (isHTML(child, 'tr')) {
          lastBody = table;
        } else if (isHTML(child, 'thead')) {
          if (firstChild(child, 'tr') !== 0) {
            lastHead = child;
          }
        } else if (isHTML(child, 'tbody')) {
          lastTBody = child;
          if (firstChild(child, 'tr') !== 0) {
            lastBody = child;
          }
        } else if (isHTML(child, 'tfoot')) {
          if (firstChild(child, 'tr') !== 0) {
            lastFoot = child;
          }
        }
      }
      const row = create(table, 'tr');
      const targetParent = lastFoot || lastBody || lastHead;
      if (targetParent !== 0) {
        mutations.append(R, row, targetParent);
      } else if (lastTBody === 0) {
        const created = create(table, 'tbody');
        mutations.append(R, row, created);
        mutations.append(R, created, table);
      } else {
        mutations.append(R, row, lastTBody);
      }
      return wrap(row)!;
    }
    const rows = tableRows(table);
    checkIndex(R, index, rows.length, true);
    const row = create(table, 'tr');
    if (rows.length === 0) {
      const body = children(table, 'tbody').at(-1);
      if (body === undefined) {
        const created = create(table, 'tbody');
        mutations.append(R, row, created);
        mutations.append(R, created, table);
      } else {
        mutations.append(R, row, body);
      }
    } else if (index === rows.length) {
      mutations.append(R, row, parentOf(rows.at(-1)!));
    } else {
      mutations.preInsert(R, row, parentOf(rows[index]), rows[index]);
    }
    return wrap(row)!;
  },
  deleteRow: (R: Realm, self: Platform, index: number) => deleteChild(R, tableRows(idOfSelf(self)), index),
};

const HTMLTableSectionElement = {
  get_rows: (R: Realm, self: Platform) => childCollection(R, self, 'tr'),
  insertRow: (R: Realm, self: Platform, index: number) => insertChild(R, idOfSelf(self), 'tr', index, 'tr'),
  deleteRow: (R: Realm, self: Platform, index: number) => deleteChild(R, children(idOfSelf(self), 'tr'), index),
};

const HTMLTableRowElement = {
  get_rowIndex(_: Realm, self: Platform): number {
    const row = idOfSelf(self);
    const parent = parentOf(row);
    if (isHTML(parent, 'table')) {
      return tableRows(parent).indexOf(row);
    }
    if (isHTML(parent, 'thead', 'tbody', 'tfoot') && isHTML(parentOf(parent), 'table')) {
      return tableRows(parentOf(parent)).indexOf(row);
    }
    return -1;
  },
  get_sectionRowIndex(_: Realm, self: Platform): number {
    const row = idOfSelf(self);
    const parent = parentOf(row);
    if (isHTML(parent, 'table')) {
      return tableRows(parent).indexOf(row);
    }
    return isHTML(parent, 'thead', 'tbody', 'tfoot') ? children(parent, 'tr').indexOf(row) : -1;
  },
  get_cells: (R: Realm, self: Platform) => childCollection(R, self, 'td', 'th'),
  insertCell: (R: Realm, self: Platform, index: number) => insertChild(R, idOfSelf(self), 'td', index, 'td', 'th'),
  deleteCell: (R: Realm, self: Platform, index: number) => deleteChild(R, children(idOfSelf(self), 'td', 'th'), index),
};

const HTMLTableCellElement = {
  get_cellIndex(_: Realm, self: Platform): number {
    const cell = idOfSelf(self);
    const parent = parentOf(cell);
    return isHTML(parent, 'tr') ? children(parent, 'td', 'th').indexOf(cell) : -1;
  },
};

export const tableImplementations = {
  HTMLTableElement,
  HTMLTableSectionElement,
  HTMLTableRowElement,
  HTMLTableCellElement,
};
