# chamdom

A DOM implementation for Node.js and Bun, written in Rust.

chamdom aims to replace jsdom, happy-dom and linkedom, mainly as a test environment for Vitest and Jest. It is loaded through Node-API (napi-rs). The node tree lives in Rust: JavaScript reads the tree structure directly from shared memory pages without calling into Rust, and calls into Rust for writes and whole-tree work.

HTML parsing uses html5ever. Selectors and the CSS cascade use Stylo and the selectors crate from Servo and Firefox. Layout uses taffy for block, flex, grid and tables (emulated as grids), with Parley for inline text. Canvas 2D draws with vello_cpu, and images decode with zune-png, zune-jpeg, gif and image-webp. The WebSocket protocol runs in tungstenite, over a socket that Node opens.

## What it covers

- DOM, events (including touch events), ranges, traversal, mutation observers, shadow DOM, custom elements and observables
- HTML parser and serializer, including `setHTML` with the default sanitizer and the streaming insertion methods
- Forms and the customizable `select`, dialogs, popovers, interest invokers (`interestfor`), the permission elements, `details` and the Fullscreen API
- Sequential focus navigation across shadow trees, slots and frames, following `reading-flow` and `reading-order`, with keyboard-focusable scroll containers
- CSSOM, `getComputedStyle`, a minimal CSS Typed OM, `@scope`, `@layer` and container queries, including `scroll-state()`
- CSS animations, CSS transitions, Web Animations and scroll-driven animations
- CSS anchor positioning, including `position-area`, `position-try-fallbacks` and `anchored()` container queries
- Geometry from layout: `getBoundingClientRect`, `getBoxQuads`, `offset*`, `client*`, `scroll*`, `elementFromPoint`, `caretPositionFromPoint`, `innerText`, with sticky positioning, scroll snapping and SVG geometry
- `ResizeObserver` and `IntersectionObserver`
- Canvas 2D in sRGB and Display P3 with 8-bit or float16 storage, including filters, layers, `getImageData`, `toDataURL`, `ImageBitmap`, `transferControlToOffscreen` and HTML-in-canvas (`drawElementImage` and the `paint` event)
- Image loading and `FontFace`, including WOFF fonts
- Media elements that read WebM, MP4, Ogg, WAV, FLAC and MP3 headers and play on a clock without decoding, with text tracks and WebVTT
- Frame navigation, `window.open`, `<object>` and `<embed>` documents, `BroadcastChannel` and `MessageChannel`
- Resource loading, `fetch` and `XMLHttpRequest` that stream bodies and run CORS checks, credentials modes, redirects and cookies in chamdom, without CORS preflight requests
- `WebSocket`, `localStorage` and `sessionStorage`
- Optional script execution in an isolated `vm` context, with module scripts and import maps when Node runs with `--experimental-vm-modules`
- `<link rel=preload>`, and speculative fetches of later resources while the parser waits for a script
- Vitest and Jest environments
- Compatibility modules for the jsdom, linkedom and happy-dom APIs

## Usage

chamdom is not published to npm yet. It needs Node.js 22.14 or later. The native addon also loads in Electron.

```js
import { closeWindow, createWindow } from 'chamdom'

const window = createWindow({
  url: 'https://example.com/',
  html: '<style>p { width: 120px }</style><p class="greeting">Hello</p>',
})
const greeting = window.document.querySelector('.greeting')
console.log(greeting.textContent, greeting.getBoundingClientRect().width) // Hello 120
closeWindow(window)
```

`createWindow` also takes options for running scripts, loading subresources, cookies, storage and fonts. They are listed in [docs/design/compat.md](docs/design/compat.md#resource-loading-options).

### Test environments

With the `vitest-environment-chamdom` package installed:

```js
// vitest.config.js
export default {
  test: {
    environment: 'chamdom',
    environmentOptions: { chamdom: { url: 'http://localhost:3000' } },
  },
}
```

With the `jest-environment-chamdom` package installed, set `testEnvironment: 'chamdom'` and put options such as `url` directly in `testEnvironmentOptions`.

### Bundling

chamdom can be bundled with the rest of an application; it does not need to be marked external. It finds its native addon at run time without paths that a bundler rewrites: in the `chamdom-<platform>` package, resolved from the bundle, the entry script or the working directory, as `chamdom.<platform>.node` next to the bundle, or at `NAPI_RS_NATIVE_LIBRARY_PATH`. `@chamdom/fonts-liberation` finds its font files the same way, and the `fonts` option also takes font bytes, for a bundle that ships without `node_modules`. Synchronous `XMLHttpRequest` runs in a worker thread from inline code.

### Compatibility modules

```js
import { JSDOM } from 'chamdom/compat/jsdom'

const dom = new JSDOM('<p>Hi</p>', { url: 'https://example.com/' })
console.log(dom.serialize()) // <html><head></head><body><p>Hi</p></body></html>
```

`chamdom/compat/linkedom` provides `parseHTML` and `DOMParser`, and `chamdom/compat/happy-dom` provides `Window` and `GlobalRegistrator`. How each module is checked against its library's own tests is in [docs/design/compat.md](docs/design/compat.md).

## Status

As of 2026-12-15, 235,573 of 237,311 web platform test subtests pass in 9,501 test files. The test suites of these libraries run against chamdom:

| Suite                 | Result              |
| --------------------- | ------------------- |
| user-event            | 515 of 520 pass     |
| dom-testing-library   | 652 of 657 pass     |
| jest-dom              | 312 of 316 pass     |
| React Testing Library | 248 pass, 3 skipped |

Benchmarks against jsdom, happy-dom and linkedom are in [docs/benchmarks/baseline.md](docs/benchmarks/baseline.md), and design notes are in [docs/design](docs/design).

## Limitations

- Text uses the machine's fonts by default, so text sizes differ between machines. `createWindow({ fonts })` takes `system`, `faces` (font files) and `generic` (generic family names mapped to family names), and the Vitest and Jest environments take the same option. The `@chamdom/fonts-liberation` package maps `sans-serif`, `serif` and `monospace` to fonts with the metrics of Arial, Times New Roman and Courier New; with `fonts: { ...liberation, system: false }`, as the WPT runner uses, sizes are the same everywhere, and characters that Liberation lacks, such as CJK, draw as its missing-glyph box.
- Bun has not been tested. A WebAssembly fallback build for `wasm32-wasi` exists and is described in [docs/design/wasm.md](docs/design/wasm.md).
- Running scripts is not a security boundary. Page scripts run in a `node:vm` context, and a script can reach Node.js from there, for example through a function constructor. XMLHttpRequest in a page can read `file:` URLs. Only run pages you trust.
- `:hover` and `:active` follow only trusted pointer input, which the WPT runner sends through its WebDriver stand-in. Events dispatched from scripts, including those from user-event, do not change them.
- `WebSocket` offers no extensions, so messages are never compressed with permessage-deflate, and it does not connect over HTTP/2.
- Module scripts need Node's `--experimental-vm-modules` flag. Without it, `<script type=module>` does not run and `import()` rejects.
- Restyle and relayout cover only the changed parts, but restyle redoes the whole document when it has `:has()` rules or while any shadow root exists in the process, and relayout redoes it after font or viewport changes or when anchor-positioned boxes or drawable canvases are present.
- Canvas filters that reference SVG filters with `url()` draw without a filter.
- Media elements have no frames or sound. They read the resource as it arrives and fire `progress` and `stalled`, but the buffered range and ready state are estimated from the share of bytes received.
- The window that `createWindow` returns only navigates within its document. Frames and windows from `window.open` navigate to other documents.
- Anchor positioning does not handle multicolumn fragments, inline anchors or right-to-left and vertical viewport scrolling, and `position-visibility` does not hide boxes.

## License

MIT. The user agent stylesheets copied from Servo keep their MPL-2.0 license, and the Stylo, selectors and cssparser crates are MPL-2.0.
