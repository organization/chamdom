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
  /css/mediaqueries/ /resize-observer/ /intersection-observer/ /html/canvas/ /images/
