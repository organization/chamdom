export interface SanitizerName {
  name: string;
  namespace: string | null;
}

export interface SanitizerElementName extends SanitizerName {
  attributes?: SanitizerName[];
  removeAttributes?: SanitizerName[];
}

export interface SanitizerTarget {
  target: string;
}

export interface SanitizerConfig {
  elements?: SanitizerElementName[];
  removeElements?: SanitizerName[];
  replaceWithChildrenElements?: SanitizerName[];
  processingInstructions?: SanitizerTarget[];
  removeProcessingInstructions?: SanitizerTarget[];
  attributes?: SanitizerName[];
  removeAttributes?: SanitizerName[];
  comments?: boolean;
  dataAttributes?: boolean;
  javascriptURLs?: boolean;
}

export type SanitizerInput =
  | string
  | { name: string; namespace: string | null; attributes?: SanitizerInput[]; removeAttributes?: SanitizerInput[] };

export type SanitizerTargetInput = string | SanitizerTarget;

export interface SanitizerConfigInput {
  elements?: SanitizerInput[];
  removeElements?: SanitizerInput[];
  replaceWithChildrenElements?: SanitizerInput[];
  processingInstructions?: SanitizerTargetInput[];
  removeProcessingInstructions?: SanitizerTargetInput[];
  attributes?: SanitizerInput[];
  removeAttributes?: SanitizerInput[];
  comments?: boolean;
  dataAttributes?: boolean;
  javascriptURLs?: boolean;
}
