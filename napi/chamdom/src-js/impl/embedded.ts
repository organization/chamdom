import type { Platform } from '../platform.ts'
import type { Realm } from '../realm.ts'
import { tokenList } from './element.ts'
import { mediaImplementations } from './media.ts'
import { textTrackImplementations } from './text-tracks.ts'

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
} from './media.ts'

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
]

export const embeddedImplementations = {
  HTMLIFrameElement: {
    get_sandbox: (R: Realm, self: Platform) => tokenList(R, self, 'sandbox', SANDBOX_TOKENS),
  },
  ...mediaImplementations,
  ...textTrackImplementations,
  HTMLMediaElement: { ...mediaImplementations.HTMLMediaElement, ...textTrackImplementations.HTMLMediaElement },
  HTMLObjectElement: {
    get_contentDocument: () => null,
    get_contentWindow: () => null,
    getSVGDocument: () => null,
  },
  HTMLEmbedElement: {
    getSVGDocument: () => null,
  },
}
