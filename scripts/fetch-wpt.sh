#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
target="$root/third_party/wpt"
revision="${WPT_REVISION:-cfddf189bbfee915fcc42e97592e4dfd5085e02d}"

if [ ! -d "$target/.git" ]; then
  git clone --quiet --no-checkout --depth 1 --filter=blob:none --sparse \
    https://github.com/web-platform-tests/wpt.git "$target"
fi

if [ "$(git -C "$target" rev-parse HEAD 2>/dev/null)" != "$revision" ]; then
  git -C "$target" fetch --quiet --depth 1 --filter=blob:none origin "$revision"
  git -C "$target" checkout --quiet FETCH_HEAD
fi

git -C "$target" sparse-checkout set --no-cone \
  /html/syntax/ /resources/ /dom/ /domparsing/ /html/dom/ /shadow-dom/ /custom-elements/ /common/ \
  /html/semantics/ /xhr/formdata/ /FileAPI/ /fonts/ /css/support/ /css/cssom/ /css/cssom-view/ \
  /css/css-cascade/ /css/css-nesting/ /css/css-variables/ /css/selectors/ /css/css-conditional/ \
  /css/mediaqueries/ /resize-observer/ /intersection-observer/ /html/canvas/ /images/ /css/*/parsing/ \
  /tools/ \
  /close-watcher/resources/ /compat/green-ref.html /cookies/resources/ /css/css-fonts/support/ \
  /css/css-fonts/support/css/ /css/css-grid/support/grid-child-utils.js /css/css-images/image-orientation/support/ \
  /css/css-scroll-snap/support/ /css/css-transitions/support/ /fetch/api/resources/ \
  /fullscreen/trusted-click.js /html/anonymous-iframe/resources/ \
  /html/browsers/browsing-the-web/back-forward-cache/resources/ \
  /html/browsers/browsing-the-web/remote-context-helper/resources/ \
  /html/cross-origin-embedder-policy/credentialless/resources/ \
  /html/infrastructure/urls/terminology-0/resources/ \
  /html/interaction/focus/the-autofocus-attribute/resources/ /html/resources/ /loading/resources/ \
  /media-source/mediasource-util.js /media-source/mp4/test-v-128k-320x240-24fps-8kfr.mp4 \
  /media-source/mp4/test.mp4 /media-source/webm/test-a-128k-44100Hz-1ch-manifest.json \
  /media/1x1-green.png /media/2048x1360-random.jpg /media/2x2-green.webm /media/A4.mp4 /media/A4.webm \
  /media/counting.webm /media/foo.vtt /media/movie_300.mp4 /media/movie_300.webm /media/movie_5.mp4 \
  /media/movie_5.webm /media/poster.png /media/rgb100.webm /media/sine440.mp3 /media/sound_0.mp3 \
  /media/sound_0.oga /media/sound_5.mp3 /media/sound_5.oga /media/test-1s.mp4 /media/test-1s.webm \
  /media/test.mp4 /media/test.webm /media/video.webm /media/white.mp4 /media/white.webm \
  /permissions-policy/resources/ /pointerevents/pointerevent_support.js /preload/resources/ \
  /service-workers/service-worker/resources/ /trusted-types/support/ \
  /visual-viewport/viewport_support.js /wai-aria/scripts/ /web-animations/ /css/css-animations/ /css/css-transitions/ /scroll-animations/ /css/css-anchor-position/ \
  /xhr/resources/ /websockets/ /interfaces/websockets.idl /interfaces/html.idl /interfaces/dom.idl
