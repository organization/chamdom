import type { Realm } from '../realm';

export type PopoverType = 'auto' | 'hint' | 'manual';
export type PopoverValidity = boolean | 'NotSupportedError' | 'InvalidStateError';

export interface ToggleTracker {
  oldState: string;
  cancelled: boolean;
}

export interface CloseWatcher {
  window: Realm;
  cancelAction: (canPreventClose: boolean) => boolean;
  closeAction: () => void;
  enabled: () => boolean;
  running: boolean;
}

export interface PopoverManager {
  groups: CloseWatcher[][];
  allowed: number;
  nextAllowsGroup: boolean;
  historyActivation: number;
}

export interface PopoverState {
  document: number;
  showing: boolean;
  hiding: boolean;
  mode: 'auto' | 'hint' | null;
  type: PopoverType | null;
  trigger: number;
  previous: number;
  toggle: ToggleTracker | null;
  watcher: CloseWatcher | null;
  shownViaInterest: boolean;
}

export interface DocumentPopovers {
  showing: boolean;
  hiding: number;
  hintParent: number;
  pointerdown: number;
}
