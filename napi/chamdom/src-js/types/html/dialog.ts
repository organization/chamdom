import type { CloseWatcher, ToggleTracker } from './popover';

export interface DialogState {
  returnValue: string;
  previous: number;
  watcher: CloseWatcher | null;
  requestCloseReturnValue: string | null;
  requestCloseSource: number;
  enableForRequestClose: boolean;
  toggle: ToggleTracker | null;
}
