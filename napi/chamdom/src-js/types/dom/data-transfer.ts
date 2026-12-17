export interface DataTransferItemEntry {
  kind: 'string' | 'file';
  type: string;
  data: string | object;
  wrapper?: object;
}

export interface DataTransferState {
  dropEffect: string;
  effectAllowed: string;
  items: DataTransferItemEntry[];
  version: number;
  list?: object;
  types?: [number, readonly string[]];
  files?: [number, object];
}
