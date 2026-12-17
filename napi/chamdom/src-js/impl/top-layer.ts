import { ownerDocumentOf } from '../wrap';
import { flatParent } from './popover';
import { onNodesFreed } from './release';

const layers = new Map<number, number[]>();
const entries = new Map<number, { document: number; stamp: number }>();
let clock = 0;

export const topLayerOf = (document: number): readonly number[] => layers.get(document) ?? [];

const NONE: [number, readonly number[]][] = [];

export const topLayers = (): [number, readonly number[]][] => (layers.size === 0 ? NONE : [...layers]);

export const hasTopLayers = (): boolean => layers.size > 0;

export const inTopLayer = (id: number): boolean => entries.has(id);

export const addToTopLayer = (id: number): void => {
  removeFromTopLayer(id);
  const document = ownerDocumentOf(id);
  entries.set(id, { document, stamp: ++clock });
  layers.set(document, [...topLayerOf(document), id]);
};

export const removeFromTopLayer = (id: number): void => {
  const entry = entries.get(id);
  if (entry === undefined) {
    return;
  }
  entries.delete(id);
  const rest = topLayerOf(entry.document).filter((item) => item !== id);
  if (rest.length === 0) {
    layers.delete(entry.document);
  } else {
    layers.set(entry.document, rest);
  }
};

export const topLayerPosition = (node: number): number => {
  if (entries.size === 0) {
    return 0;
  }
  for (let current = node; current !== 0; current = flatParent(current)) {
    const entry = entries.get(current);
    if (entry !== undefined) {
      return entry.stamp;
    }
  }
  return 0;
};

onNodesFreed((ids) => {
  if (entries.size !== 0) {
    for (const id of Array.from(ids)) {
      removeFromTopLayer(id);
    }
  }
});
