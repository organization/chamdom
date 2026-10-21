#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
target="$root/third_party/wpt"
revision="${WPT_REVISION:-master}"

if [ ! -d "$target/.git" ]; then
  git clone --quiet --depth 1 --filter=blob:none --sparse --branch "$revision" \
    https://github.com/web-platform-tests/wpt.git "$target"
fi

git -C "$target" sparse-checkout set --no-cone \
  /html/syntax/ /resources/ /dom/ /domparsing/ /html/dom/ /shadow-dom/ /custom-elements/ /common/ \
  /html/semantics/ /xhr/formdata/ /FileAPI/ /fonts/ /css/support/ /css/cssom/ /css/cssom-view/ \
  /css/css-cascade/ /css/css-nesting/ /css/css-variables/ /css/selectors/ /css/css-conditional/ \
  /css/mediaqueries/ /resize-observer/ /intersection-observer/ /html/canvas/ /images/
