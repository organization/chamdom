<img src="https://raw.githubusercontent.com/organization/chamdom/main/docs/assets/chamdom.svg" alt="chamdom" width="180" />

# chamdom

A DOM implementation for Node.js written in Rust, designed as a replacement for jsdom, happy-dom, and linkedom in Vitest and Jest test suites. The native addon also loads in Electron.

> _chamdom_ (참돔) is Korean for red sea bream, and also a pun on "true DOM" (_cham_ = true).

chamdom connects to Node.js through Node-API (napi-rs). The node tree lives in Rust memory and is mapped into V8 as shared memory pages (`Uint32Array` views), so JavaScript reads tree links (`parentNode`, `firstChild`, `nextSibling`, `nodeType`) without calling into Rust. Writes and whole-tree operations call into Rust.

| Subsystem                    | Engine / Crates                                           |
| ---------------------------- | --------------------------------------------------------- |
| HTML parsing                 | `html5ever`                                               |
| Selectors and CSS cascade    | `Stylo`, `selectors` (from Servo and Firefox)             |
| Layout and inline text       | `taffy` (block, flex, grid, emulated tables), `Parley`    |
| Canvas 2D and image decoding | `vello_cpu`, `zune-png`, `zune-jpeg`, `gif`, `image-webp` |
| WebSocket protocol           | `tungstenite` (over Node sockets)                         |

## Status and benchmarks

As of 2026-12-15, 235,573 of 237,311 web platform test subtests pass across 9,501 test files (806 non-WebSocket files have failures, compared to 6,975 in jsdom).

| Suite                 | Result              |
| --------------------- | ------------------- |
| `user-event`          | 515 of 520 pass     |
| `dom-testing-library` | 652 of 657 pass     |
| `jest-dom`            | 312 of 316 pass     |
| React Testing Library | 248 pass, 3 skipped |
| jsdom `test/api`      | 630 of 634 pass     |

Selected benchmarks from [docs/benchmarks/baseline.md](https://github.com/organization/chamdom/blob/main/docs/benchmarks/baseline.md) (Apple M5 Pro, Node 26.15.0, fat-LTO release build):

| Workload                               | chamdom       | linkedom                      | happy-dom           | jsdom           |
| -------------------------------------- | ------------- | ----------------------------- | ------------------- | --------------- |
| `import`                               | 46.0 ms       | 27.1 ms                       | 73.6 ms             | 146.7 ms        |
| Parse 2,000-row table                  | 13.38 ms      | 22.90 ms                      | 82.58 ms            | 97.34 ms        |
| Serialize article (`outerHTML`)        | 114.16 µs     | 405.18 µs                     | 808.26 µs           | 712.09 µs       |
| `getAllByRole(body, 'button')`         | 725.49 µs     | fails (no `getComputedStyle`) | 357.08 µs           | 3.70 ms         |
| Toggle class + `getComputedStyle` x100 | 693.45 µs     | fails (no `getComputedStyle`) | 17.96 ms            | 7.80 ms         |
| Parse 11.4 MB document                 | 159 ms        | 348 ms                        | 1,134 ms            | 1,103 ms        |
| 11.4 MB document heap / RSS growth     | 3 MB / 149 MB | 199 MB / 278 MB               | 1,690 MB / 5,480 MB | 467 MB / 527 MB |

linkedom, happy-dom, and jsdom do no layout and return zeros from `getBoundingClientRect` and `offsetHeight`, whereas chamdom computes box layout incrementally with taffy and Parley. See [docs/benchmarks/baseline.md](https://github.com/organization/chamdom/blob/main/docs/benchmarks/baseline.md) for all workloads, including cases such as event dispatch where chamdom is slower.

## Usage

```bash
npm install chamdom
```

### Building from source

Building from source requires Node.js 22.14 or later and the Rust toolchain listed in [rust-toolchain.toml](https://github.com/organization/chamdom/blob/main/rust-toolchain.toml):

```bash
pnpm install
pnpm build
```

```js
import { closeWindow, createWindow } from 'chamdom';

const window = createWindow({
  url: 'https://example.com/',
  html: '<style>p { width: 120px }</style><p class="greeting">Hello</p>',
});

const greeting = window.document.querySelector('.greeting');
console.log(greeting.textContent, greeting.getBoundingClientRect().width); // Hello 120

closeWindow(window);
```

`createWindow` also accepts options for running scripts, loading subresources, cookies, storage, and fonts. See [docs/design/compat.md](https://github.com/organization/chamdom/blob/main/docs/design/compat.md#resource-loading-options) for the full list.

### Test environments

With `vitest-environment-chamdom` installed:

```js
// vitest.config.js
export default {
  test: {
    environment: 'chamdom',
    environmentOptions: { chamdom: { url: 'http://localhost:3000' } },
  },
};
```

With `jest-environment-chamdom` installed, set `testEnvironment: 'chamdom'` and put options such as `url` directly in `testEnvironmentOptions`.

### Compatibility modules

```js
import { JSDOM } from 'chamdom/compat/jsdom';

const dom = new JSDOM('<p>Hi</p>', { url: 'https://example.com/' });
console.log(dom.serialize()); // <html><head></head><body><p>Hi</p></body></html>
```

`chamdom/compat/linkedom` provides `parseHTML` and `DOMParser`, and `chamdom/compat/happy-dom` provides `Window` and `GlobalRegistrator`. Details and results against each library's own test suite are in [docs/design/compat.md](https://github.com/organization/chamdom/blob/main/docs/design/compat.md).

### Bundling

chamdom can be bundled with an application without marking it external. At runtime it looks for the native addon in `@chamdom/binding-<platform>` (resolved from the bundle, the entry script, or the working directory), as `chamdom.<platform>.node` next to the bundle, or at `NAPI_RS_NATIVE_LIBRARY_PATH`. `@chamdom/fonts-liberation` locates its font files the same way, and the `fonts` option also accepts raw font bytes when shipping without `node_modules`. Synchronous `XMLHttpRequest` runs in a worker thread from inline code so it does not depend on external worker files.

## What it covers

- DOM core, events (including touch), ranges, traversal, `MutationObserver`, shadow DOM, custom elements, observables, HTML5 and XML parsing and serialization (including `setHTML` with the default sanitizer and streaming insertion), forms and customizable `select`, dialogs, popovers, interest invokers (`interestfor`), permission elements, `details`, the Fullscreen API, and sequential focus navigation across shadow trees, slots, and frames (`reading-flow`, `reading-order`, keyboard-focusable scroll containers)
- CSSOM, `getComputedStyle`, a minimal CSS Typed OM, `@scope`, `@layer`, container queries (including `scroll-state()`), CSS animations and transitions, Web Animations, scroll-driven animations, anchor positioning (`position-area`, `position-try-fallbacks`, `anchored()`), layout-backed geometry (`getBoundingClientRect`, `getBoxQuads`, `offset*`, `client*`, `scroll*`, `elementFromPoint`, `caretPositionFromPoint`, `innerText`, sticky positioning, scroll snapping, SVG geometry), `ResizeObserver`, and `IntersectionObserver`
- Canvas 2D in sRGB and Display P3 with 8-bit or float16 storage (filters, layers, `getImageData`, `toDataURL`, `ImageBitmap`, `transferControlToOffscreen`, HTML-in-canvas with `drawElementImage` and `paint`), image decoding, `FontFace` loading (including WOFF), and media elements that read WebM, MP4, Ogg, WAV, FLAC, and MP3 headers on a playback clock without decoding, with text tracks and WebVTT
- Frame navigation, `window.open`, `<object>` and `<embed>` documents, `BroadcastChannel`, `MessageChannel`, streaming `fetch` and `XMLHttpRequest` (CORS checks without preflight requests, credentials modes, redirects, cookies), `WebSocket`, `localStorage`, `sessionStorage`, optional script execution in `node:vm` (module scripts and import maps with `--experimental-vm-modules`), `<link rel=preload>`, and speculative fetches while waiting on a script

Design notes for each subsystem live in [docs/design](https://github.com/organization/chamdom/tree/main/docs/design).

## Limitations

Running scripts is not a security boundary. Page scripts run in a `node:vm` context and can reach Node.js (for instance through a function constructor). Only run pages you trust.

- Text uses system fonts by default, so metrics differ across machines. `createWindow({ fonts })` accepts `system`, `faces`, and `generic` (and the Vitest and Jest environments take the same option). Using `@chamdom/fonts-liberation` with `fonts: { ...liberation, system: false }`, as the WPT runner does, keeps sizes identical across environments; characters missing from Liberation (such as CJK) draw as missing-glyph boxes.
- Bun has not been tested. A `wasm32-wasi` fallback build exists and is described in [docs/design/wasm.md](https://github.com/organization/chamdom/blob/main/docs/design/wasm.md).
- Module scripts (`<script type=module>`) and dynamic `import()` require Node's `--experimental-vm-modules` flag; without it, module scripts do not run and `import()` rejects.
- `:hover` and `:active` follow only trusted pointer input (sent by the WPT runner's WebDriver stand-in), not script-dispatched events such as those from `user-event`.
- `WebSocket` offers no extensions (`permessage-deflate` compression is unavailable) and does not connect over HTTP/2.
- Restyle and relayout are incremental by default, but restyle falls back to the whole document when `:has()` rules are present or while any shadow root exists in the process. Relayout falls back to the whole document after font or viewport changes, or when anchor-positioned boxes or drawable canvases are present.
- Canvas filters referencing SVG filters with `url()` draw without a filter. Media elements produce no video frames or audio output; they read incoming bytes to fire `progress` and `stalled` and estimate `buffered` and `readyState` from the share of bytes received.
- The window returned by `createWindow` only navigates within its own document; frames and windows opened by `window.open` navigate to other documents.
- Anchor positioning does not handle multicolumn fragments, inline anchors, right-to-left or vertical viewport scrolling, or hiding boxes via `position-visibility`.

## License

MIT ([LICENSE](https://github.com/organization/chamdom/blob/main/LICENSE)). The user agent stylesheets copied from Servo keep their MPL-2.0 license, and the Stylo, selectors, and cssparser crates are MPL-2.0.
