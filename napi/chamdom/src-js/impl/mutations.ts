import { check, domException } from '../errors';
import { NamespaceCode, NodeField, NodeFlag, NodeType, binding, isConnected, localNameOf, read } from '../native';
import type { Platform } from '../platform';
import { hasDetached, noteRemoval, ownerDocumentOf, regroup } from '../wrap';
import { attrState } from './attr';
import { fragmentRegistry, parsed, parsedWithRegistry } from './custom-elements';
import { hooks } from './hooks';
import { noteMarkup } from './dialog';
import {
  enableMutationLog,
  isMutationLogActive,
  liveRanges,
  processMutationLog,
  queueCharacterDataRecord,
} from './observers';
import { indexOf, nextSiblingOf, parentOf } from './tree';
import type { SanitizerConfig } from '../types/dom';
import type { Realm } from '../types/realm';

const watchMedia = (parent: number): void => {
  if (isMutationLogActive()) {
    return;
  }
  const kind = read(parent, NodeField.KIND);
  if (
    (kind & NodeFlag.TYPE_MASK) === NodeType.ELEMENT &&
    (kind & NodeFlag.NAMESPACE_MASK) >>> NodeFlag.NAMESPACE_SHIFT === NamespaceCode.HTML
  ) {
    const name = localNameOf(read(parent, NodeField.NAME));
    if (name === 'audio' || name === 'video') {
      enableMutationLog();
    }
  }
};

const after = (R: Realm, target = 0): void => {
  processMutationLog();
  hooks.afterMutation(R, target === 0 || isConnected(target));
};

export const instructionAttributes = new Map<number, Map<string, string>>();

export const forgetInstructionAttributes = (ids: Iterable<number>): void => {
  if (instructionAttributes.size === 0) {
    return;
  }
  for (const id of ids) {
    instructionAttributes.delete(id);
  }
};

export const mutations = {
  preInsert(R: Realm, node: number, parent: number, child: number): void {
    watchMedia(parent);
    if (hasDetached()) {
      noteRemoval(parentOf(node));
    }
    check(R, binding.insertBefore(parent, node, child));
    if (hasDetached()) {
      regroup(node, parent);
    }
    after(R, parent);
  },
  append(R: Realm, node: number, parent: number): void {
    watchMedia(parent);
    if (hasDetached()) {
      noteRemoval(parentOf(node));
    }
    check(R, binding.insertBefore(parent, node, 0));
    if (hasDetached()) {
      regroup(node, parent);
    }
    after(R, parent);
  },
  ensurePreInsertValidity(R: Realm, node: number, parent: number, child: number): void {
    check(R, binding.ensurePreInsertValidity(node, parent, child));
  },
  ensureReplaceAllValidity(R: Realm, node: number, parent: number): void {
    check(R, binding.ensureReplaceAllValidity(node, parent));
  },
  replaceAll(R: Realm, node: number, parent: number): void {
    if (hasDetached()) {
      noteRemoval(parent, node === 0 ? 0 : parentOf(node));
    }
    binding.replaceAll(parent, node);
    if (hasDetached()) {
      regroup(node, parent);
    }
    after(R, parent);
  },
  replaceChecked(R: Realm, node: number, parent: number, child: number): void {
    watchMedia(parent);
    if (hasDetached()) {
      noteRemoval(parent, parentOf(node));
    }
    check(R, binding.replaceChild(parent, node, child));
    if (hasDetached()) {
      regroup(node, parent);
    }
    after(R, parent);
  },
  replace(R: Realm, child: number, node: number, parent: number): void {
    watchMedia(parent);
    if (hasDetached()) {
      noteRemoval(parent, parentOf(node));
    }
    check(R, binding.replaceChild(parent, node, child));
    if (hasDetached()) {
      regroup(node, parent);
    }
    after(R, parent);
  },
  move(R: Realm, node: number, parent: number, child: number): void {
    if (node === 0) {
      throw domException(R, 'HierarchyRequestError', 'Attr nodes cannot be moved.');
    }
    watchMedia(parent);
    check(R, binding.moveBefore(parent, node, child));
    if (hasDetached()) {
      regroup(node, parent);
    }
    after(R, parent);
  },
  remove(R: Realm, id: number): void {
    const parent = parentOf(id);
    if (parent !== 0) {
      if (hasDetached()) {
        noteRemoval(parent);
      }
      check(R, binding.removeChild(parent, id));
      after(R, parent);
    }
  },
  replaceAllWithText(R: Realm, id: number, text: string): void {
    if (hasDetached()) {
      noteRemoval(id);
    }
    binding.setTextContent(id, text);
    after(R, id);
  },
  setInnerHTML(R: Realm, id: number, html: string, fragment = 0): void {
    const registry = fragmentRegistry(id);
    watchMedia(id);
    const contents = binding.templateContents(id);
    if (hasDetached()) {
      noteRemoval(id, contents);
    }
    noteMarkup(html);
    if (fragment === 0) {
      binding.setInnerHtml(id, html);
    } else {
      binding.replaceAll(contents || id, fragment);
    }
    parsedWithRegistry(id, registry);
    parsed(id);
    after(R, id);
  },
  parseFragment(
    context: number,
    html: string,
    allowShadowRoots = false,
    runScripts = false,
    sanitizer: SanitizerConfig | null = null,
    registryContext: number | null = context,
  ): number {
    const registry = registryContext === null ? null : fragmentRegistry(registryContext);
    noteMarkup(html);
    const fragment = binding.parseFragment(context, html, allowShadowRoots, runScripts, sanitizer);
    if (registryContext !== null) {
      parsedWithRegistry(fragment, registry);
      parsed(fragment);
    }
    return fragment;
  },
  adopt(R: Realm, id: number, document: number): void {
    if (hasDetached()) {
      noteRemoval(parentOf(id));
    }
    binding.adopt(id, document);
    after(R);
  },
  replaceData(R: Realm, id: number, offset: number, count: number, data: string): void {
    const current = binding.data(id);
    if (offset > current.length) {
      throw domException(R, 'IndexSizeError', 'The offset is greater than the length of the data.');
    }
    const removed = Math.min(count, current.length - offset);
    queueCharacterDataRecord(id, current);
    instructionAttributes.delete(id);
    binding.setData(id, current.slice(0, offset) + data + current.slice(offset + removed));
    for (const range of liveRanges(id)) {
      if (range.start === id && range.startOffset > offset && range.startOffset <= offset + removed) {
        range.startOffset = offset;
      }
      if (range.end === id && range.endOffset > offset && range.endOffset <= offset + removed) {
        range.endOffset = offset;
      }
      if (range.start === id && range.startOffset > offset + removed) {
        range.startOffset += data.length - removed;
      }
      if (range.end === id && range.endOffset > offset + removed) {
        range.endOffset += data.length - removed;
      }
    }
    hooks.childrenChanged(R, parentOf(id));
  },
  setAttrValue(R: Realm, attr: Platform, value: string): void {
    const state = attrState(attr);
    if (state.element === 0) {
      state.value = value;
      return;
    }
    hooks.setAttributeValue(R, state.element, state.localName, value, state.prefix, state.namespace);
  },
  clone(R: Realm, id: number, deep: boolean): number {
    const copy = binding.cloneNode(id, deep);
    processMutationLog();
    hooks.afterClone(R, id, copy, deep, null);
    return copy;
  },
  splitText(R: Realm, id: number, offset: number): number {
    const data = binding.data(id);
    if (offset > data.length) {
      throw domException(R, 'IndexSizeError', 'The offset is greater than the length of the data.');
    }
    const newData = data.slice(offset);
    const created = binding.createText(ownerDocumentOf(id), newData);
    const parent = parentOf(id);
    if (parent !== 0) {
      check(R, binding.insertBefore(parent, created, nextSiblingOf(id)));
      if (hasDetached()) {
        regroup(created, parent);
      }
      after(R, parent);
      const index = indexOf(id);
      for (const range of liveRanges(id)) {
        if (range.start === id && range.startOffset > offset) {
          range.start = created;
          range.startOffset -= offset;
        }
        if (range.end === id && range.endOffset > offset) {
          range.end = created;
          range.endOffset -= offset;
        }
        if (range.start === parent && range.startOffset === index + 1) {
          range.startOffset++;
        }
        if (range.end === parent && range.endOffset === index + 1) {
          range.endOffset++;
        }
      }
    }
    mutations.replaceData(R, id, offset, newData.length, '');
    return created;
  },
};
