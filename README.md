# chamdom

A DOM implementation for Node.js and Bun, written in Rust.

chamdom aims to replace jsdom, happy-dom and linkedom, mainly as a test environment for Vitest and Jest. It is loaded through Node-API (napi-rs). The node tree lives in Rust: JavaScript reads the tree structure directly from shared memory pages without calling into Rust, and calls into Rust for writes and whole-tree work.

HTML parsing uses html5ever. Selectors and the CSS cascade use Stylo and the selectors crate from Servo and Firefox. Layout uses taffy for block, flex, grid and tables (emulated as grids), with Parley for inline text. Canvas 2D draws with vello_cpu, and images decode with zune-png, zune-jpeg, gif and image-webp.

## What it covers

- DOM, events, ranges, traversal, mutation observers, shadow DOM, custom elements and observables
- HTML parser and serializer, including `setHTML` with the default sanitizer and the streaming insertion methods
- Forms, dialogs, popovers, `details` and the Fullscreen API
- CSSOM, `getComputedStyle`, `@scope`, `@layer` and container queries, including `scroll-state()`
- Geometry from layout: `getBoundingClientRect`, `getBoxQuads`, `offset*`, `client*`, `scroll*`, `elementFromPoint`, `innerText`
- `ResizeObserver` and `IntersectionObserver`
- Canvas 2D in sRGB and Display P3 with 8-bit or float16 storage, including filters, layers, `getImageData`, `toDataURL` and `ImageBitmap`
- Image loading and `FontFace`
- `XMLHttpRequest`, `localStorage` and `sessionStorage`
- Optional script execution in an isolated `vm` context, with module scripts and import maps when Node runs with `--experimental-vm-modules`
- Vitest and Jest environments
- Compatibility modules for the jsdom, linkedom and happy-dom APIs

## Usage

chamdom is not published to npm yet. It needs Node.js 22.14 or later.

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

`createWindow` also takes options for running scripts, loading subresources, cookies and storage. They are listed in [docs/design/compat.md](docs/design/compat.md#resource-loading-options).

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

### Compatibility modules

```js
import { JSDOM } from 'chamdom/compat/jsdom'

const dom = new JSDOM('<p>Hi</p>', { url: 'https://example.com/' })
console.log(dom.serialize()) // <html><head></head><body><p>Hi</p></body></html>
```

`chamdom/compat/linkedom` provides `parseHTML` and `DOMParser`, and `chamdom/compat/happy-dom` provides `Window` and `GlobalRegistrator`. How each module is checked against its library's own tests is in [docs/design/compat.md](docs/design/compat.md).

## Status

As of 2026-10-31, 232,380 of 237,175 web platform test subtests pass in 9,153 test files. The test suites of these libraries run against chamdom:

| Suite                 | Result              |
| --------------------- | ------------------- |
| user-event            | 515 of 520 pass     |
| dom-testing-library   | 652 of 657 pass     |
| jest-dom              | 312 of 316 pass     |
| React Testing Library | 248 pass, 3 skipped |

Benchmarks against jsdom, happy-dom and linkedom are in [docs/benchmarks/baseline.md](docs/benchmarks/baseline.md), and design notes are in [docs/design](docs/design).

## Limitations

- Only the Ahem test font is bundled and system fonts are off, so every glyph is 1em wide. Text sizes are the same on every machine but differ from browsers.
- Bun has not been tested. A WebAssembly fallback build for `wasm32-wasi` exists and is described in [docs/design/wasm.md](docs/design/wasm.md).
- Running scripts is not a security boundary. Page scripts run in a `node:vm` context, and a script can reach Node.js from there, for example through a function constructor. XMLHttpRequest in a page can read `file:` URLs. Only run pages you trust.
- `:hover` and `:active` follow only trusted pointer input, which the WPT runner sends through its WebDriver stand-in. Events dispatched from scripts, including those from user-event, do not change them.
- `position: sticky` is laid out as static, and scroll snapping is missing.
- CSS animations, transitions and Web Animations are not implemented.
- Module scripts need Node's `--experimental-vm-modules` flag. Without it, `<script type=module>` does not run and `import()` rejects.
- Restyle and relayout redo the whole document instead of the changed parts.
- Canvas filters that reference SVG filters with `url()` draw without a filter, and media elements never decode audio or video.

## License

MIT. The user agent stylesheets copied from Servo keep their MPL-2.0 license, and the Stylo, selectors and cssparser crates are MPL-2.0.
