import type { Cursor } from '../../impl/webvtt';

export interface CueSettings {
  vertical: string;
  snapToLines: boolean;
  line: number | 'auto';
  lineAlign: string;
  position: number | 'auto';
  positionAlign: string;
  size: number;
  align: string;
}

export interface ParsedCue extends CueSettings {
  id: string;
  startTime: number;
  endTime: number;
  text: string;
}

export interface VttParser {
  cursor: Cursor;
  seenCue: boolean;
}

export type VttToken =
  | { type: 'string'; value: string }
  | { type: 'start'; name: string; classes: string[]; annotation: string | null }
  | { type: 'end'; name: string }
  | { type: 'timestamp'; value: string };

export interface CueNode {
  kind: string;
  classes: string[];
  annotation: string;
  language: string | null;
  children: (CueNode | string | number)[];
  parent: CueNode | null;
}
