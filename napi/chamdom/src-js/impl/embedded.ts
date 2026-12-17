import type { Platform } from '../platform';
import { tokenList } from './element';
import { mediaImplementations } from './media';
import { textTrackImplementations } from './text-tracks';
import type { Realm } from '../types/realm';

export {
  isMediaElement,
  mediaAttributeChanged,
  mediaChildInserted,
  mediaChildRemoved,
  mediaConnected,
  mediaFlags,
  mediaParserProgress,
  mediaRemoved,
  provideStableState,
} from './media';

const SANDBOX_TOKENS = [
  'allow-downloads',
  'allow-forms',
  'allow-modals',
  'allow-orientation-lock',
  'allow-pointer-lock',
  'allow-popups',
  'allow-popups-to-escape-sandbox',
  'allow-presentation',
  'allow-same-origin',
  'allow-scripts',
  'allow-top-navigation',
  'allow-top-navigation-by-user-activation',
  'allow-top-navigation-to-custom-protocols',
];

export const embeddedImplementations = {
  HTMLIFrameElement: {
    get_sandbox: (R: Realm, self: Platform) => tokenList(R, self, 'sandbox', SANDBOX_TOKENS),
  },
  ...mediaImplementations,
  ...textTrackImplementations,
  HTMLMediaElement: { ...mediaImplementations.HTMLMediaElement, ...textTrackImplementations.HTMLMediaElement },
};
