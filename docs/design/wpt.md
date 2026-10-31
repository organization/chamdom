# Running WPT in chamdom

This note describes how chamdom checks out, serves, and runs web-platform-tests (WPT).

## Fetching tests

`scripts/fetch-wpt.sh` manages the local checkout of the test suite:

- Creates a sparse, blobless clone of `web-platform-tests` in `third_party/wpt` at a pinned revision set by `WPT_REVISION` (default: `cfddf189bbfee915fcc42e97592e4dfd5085e02d`).
- Checks out only the directories that run, helper files loaded by those tests (such as `/html/resources/`, `/css/css-transitions/support/`, and a few media files), every `css/<spec>/parsing/` folder, and `/tools/` for the local server.

## Test selection and test runner

Tests are executed with `node wpt/run.ts [directories or files]`:

- When invoked without arguments, it runs default directories: `dom`, `domparsing`, `html/dom`, `html/syntax`, `html/semantics`, `shadow-dom`, `custom-elements`, `xhr/formdata`, `FileAPI`, `css/cssom`, `css/cssom-view`, `css/css-cascade`, `css/css-nesting`, `css/css-variables`, `css/selectors`, `css/css-conditional`, `css/mediaqueries`, `resize-observer`, `intersection-observer`, `html/canvas`, and the `parsing/` directory of every other CSS spec.
- Test files include `.html`, `.htm`, `.xhtml`, or `.xht` files that load `/resources/testharness.js`, `.any.js` files whose `META` global includes `window`, and `.window.js` files.
- Reference files (`-ref`, `-notref`), manual and crash files (`-manual`, `-crash`), `.svg`, and `.xml` files are skipped.
- A file that declares variants with `<meta name=variant>` or `// META: variant=` runs once per variant. Results and expectations are keyed by the path with the variant's query or fragment appended.

## Server setup

`run.ts` starts WPT's Python server (`wptserve`) before workers start and stops it when the run finishes:

- Invokes `tools/serve/serve.py` directly instead of `./wpt serve`, avoiding virtualenv creation.
- Selects the Python binary via `WPT_PYTHON` if set, then searches from `python3.14` down to `python3.9`, falling back to `python3`. Python 3.15 is unsupported because the bundled `pywebsocket3` depends on `http.server.CGIHTTPRequestHandler`, which was removed in Python 3.15.
- If all four ports are already in use, `run.ts` assumes a server is already running and reuses it.
- Server configuration overrides live in `wpt/serve.json`: binds to `127.0.0.1`, disables subdomain checks, and serves HTTP on ports 8000 and 8001 and HTTPS on ports 8443 and 8444 using WPT's pregenerated certificates. WebSocket, HTTP/2, WebTransport, and DNS servers are disabled.
- The server processes `.py` handlers, `.sub.` variable substitutions, `.headers` files, and `pipe` query parameters, returning actual responses to tests that require them instead of timing out.

## Network and domain resolution

Tests make requests to standard WPT hosts such as `web-platform.test`, subdomains like `www1.web-platform.test`, and `not-web-platform.test` for cross-site scenarios:

- Workers load `wpt/hosts.ts` through `NODE_OPTIONS=--import`. This intercepts `dns.lookup` to return `127.0.0.1` for those hostnames without modifying `/etc/hosts`.
- Because the import is set in `NODE_OPTIONS`, the child process that chamdom spawns for synchronous `XMLHttpRequest` inherits it automatically.
- `NODE_EXTRA_CA_CERTS` points to WPT's CA certificate to validate HTTPS requests against local ports.

## Worker execution and harnesses

Each worker runs in `wpt/worker.ts`:

- Fetches test pages from `wptserve` over HTTP, or over HTTPS if the file name contains `.https.`.
- For `.any.js` and `.window.js` files, requests the corresponding generated `.any.html` or `.window.html` endpoint.
- Opens each test in an 800 by 600 window, the size wptrunner uses.
- Loads scripts, stylesheets, images, and frames through the window's `fetchResource` option. It sends the request headers that chamdom passes (`Referer`, `Accept` and `Origin`) on every hop of a redirect, and returns the response status and headers along with the body; `XMLHttpRequest` and `fetch()` connect to the network directly.
- Runs with `--experimental-vm-modules` in `NODE_OPTIONS`, so module scripts, dynamic `import()` and import maps work.
- Intercepts and replaces two harness files, served as `text/javascript; charset=utf-8`: `/resources/testharnessreport.js` to report test results back to the runner, and `/resources/testdriver-vendor.js` to provide implementations for `test_driver.click`, `send_keys`, `action_sequence`, `get_computed_role` and `get_computed_label`. The click, key and pointer actions dispatch trusted events, which is how `:hover`, `:active`, `:focus-visible` and user activation get tested.
- A click or a pointer press focuses the nearest focusable flat tree ancestor of its target. When nothing there is focusable, the focused element is blurred, so focus moves to the body.
- `send_keys` and `action_sequence` start after the calling script continues, and `click`, `send_keys` and `action_sequence` resolve only after the tasks their events queued have run, as a WebDriver round trip would allow. Keys include Home, End, Page Up and Page Down.
- Wheel actions find their target through frames, keep a wheel transaction on one target, and scroll the nearest scroller that can move. Touch pointers send `touchstart`, `touchmove` and `touchend` and scroll the same way. Touch and wheel events whose listeners are all passive are not cancelable. A touch drag or a wheel sequence is one scroll gesture: scroll snapping waits until it ends. The driver reaches the documents of cross-origin frames, as WebDriver can.

## Expectations and alternate engines

- Default runs compare outcomes against `wpt/expectations.json`. Running with `--update` rewrites the file, recording only files that do not pass completely.
- `--engine=jsdom` executes the same test pages in jsdom 30.1.3 against the same server and compares them with `wpt/expectations-jsdom.json`, which `--update` rewrites the same way.
- CI installs Python 3.12 and runs `dom`, `domparsing` and `html/syntax`.
