# WASM fallback

## Context

The plan lists a WASM fallback for hosts that cannot load a native addon. napi-rs can build an addon for `wasm32-wasip1-threads`. chamdom's own loader, `src-js/load-binding.ts`, falls back to the `.wasm` when no native binary loads, and `NAPI_RS_FORCE_WASI` forces it (`true` prefers WASI, `error` allows only WASI), as napi-rs's generated loader does. The target now works through the JS layer and is listed in `napi.targets`.

## Setup

Tested on 2026-10-28 on macOS arm64 with Node 26.11.1, Rust 1.99.1 and @napi-rs/cli 3.10.8:

- `emnapi`, `@emnapi/core` and `@emnapi/runtime` 2.0.0-beta.2 and `@napi-rs/wasm-runtime` 1.2.6 are devDependencies of `napi/chamdom`, pinned in the pnpm catalog. The CLI reads the `emnapi` package to find its link archives and requires the three emnapi packages to have the same version. 2.0.0-beta.2 is a beta.
- No WASI SDK is needed. Nothing in the dependency tree needs a C compiler, so `rust-lld` links the module.
- A clean release build takes about 1m 22s. `chamdom.wasm32-wasi.wasm` is 7.6 MB.
- Node prints `ExperimentalWarning: WASI is an experimental feature`.
- Stylo and threads behave as before: no style thread pool starts, and nothing in chamdom spawns threads. There are no system fonts, so `sans-serif` falls back to the bundled Ahem font unless the `fonts` option gives `faces`.

## How pages reach JS

- The boundary (`docs/design/boundary.md`, variant C) keeps node records and a header of counters in pages that JS reads and writes through `Uint32Array` views.
- On native targets V8 allocates the pages: `napi/chamdom/src/pages.rs` creates an `ArrayBuffer` for each page and the tree uses its memory (`docs/design/boundary.md`, "Page memory").
- That does not work under emnapi, where an `ArrayBuffer` lives outside wasm memory and Rust only sees a copy of it. `napi_create_external_arraybuffer` gives JS a one-time copy as well. On `target_family = "wasm"`, Rust therefore allocates the pages, and `share()` in `napi/chamdom/src/lib.rs` calls `emnapi_create_memory_view`, which creates a `Uint32Array` over the page's bytes in wasm memory.
- napi-sys has no binding for `emnapi_create_memory_view`, and emnapi provides it as a JS import, not in its link archives. It is declared `extern "C"` with `#[link(wasm_import_module = "emnapi")]`.
- The view's finalizer owns a clone of the page's `Arc`, so the page outlives the view. On `wasm32-wasip1-threads` the memory is a `SharedArrayBuffer`: growing it does not detach the view, and pages never move.
- `header()` and `page()` are typed `ArrayBuffer | Uint32Array`. `src-js/native.ts` wraps an `ArrayBuffer` in a `Uint32Array` and uses a `Uint32Array` as it is.

## Buffers Rust fills for JS

- Four bindings write into a typed array that JS passes in: `layoutMetrics` (geometry such as `getBoundingClientRect`), `drainMutationLog` (records for `MutationObserver`), `canvasGetTransform` and `canvasGetImageData`.
- Under emnapi, `napi_get_typedarray_info` gives Rust a copy of the JS buffer in wasm memory, so these writes never reached JS. `getBoundingClientRect` returned all zeros.
- `write_back()` in `lib.rs` fixes this. On wasm it calls `emnapi_sync_memory` to copy the wasm copy back into the JS buffer. On native it does nothing.
- napi-rs has `TypedArray::sync` for this, but it cannot be used: it passes a `napi_value` where emnapi takes a `napi_value*`, and an element count where emnapi takes a byte length.
- Buffers that JS passes as input need nothing. When `FinalizationRegistry` exists, as in Node, emnapi copies the JS bytes into wasm memory again on every call.

## Panics

- `wasm32-wasip1-threads` aborts on panic. A panic becomes a wasm trap (`RuntimeError: unreachable`) that leaves the thread-local tree's `RefCell` borrowed, so every later call in that process fails with `RefCell already borrowed`. On native, `#[napi(catch_unwind)]` turns a panic into a JS exception and the process goes on.
- The first WPT run on wasm crashed 3 files in the CI subset this way, and 10 files when running `dom/nodes` alone, with `node type 0 is never stored`.
- The cause was also present on native, where `catch_unwind` hid it. `updateRendering` in `src-js/impl/rendering.ts` runs the `requestAnimationFrame` callbacks and then calls `syncStates` on the realm's document. When a callback closes the window, the document is already released and Rust reads a released node. The WPT worker does this in `dom/nodes/ParentNode-querySelector-All.html`, which finishes inside a frame callback. `updateRendering` now stops after the callbacks when the window is closed.
- Any other Rust panic still ends the wasm instance for that process.

## Results

- A smoke script run with `NAPI_RS_FORCE_WASI=error` passes on the `.wasm` and on the native addon: `createWindow`, `innerHTML`, `getComputedStyle` (`rgb(255, 0, 0)`), `getBoundingClientRect` (a 50x20 box at 8, 8), 5000 appended elements spread over several pages, `MutationObserver` records, and canvas `getTransform` and `getImageData`.
- `NAPI_RS_FORCE_WASI=error node wpt/run.ts dom domparsing html/syntax`, the CI subset, passes 61726 of 66335 subtests in 1004 files in 2m 40s, with no file below the native expectations. The native addon on the same machine passes 61726 in 2m 38s. The totals move by one or two between runs because a few tests depend on timing.
- Before the lone surrogate workaround below, `domparsing/DOMParser-parseFromString-xml-parsererror.html` passed 20 of 23 on wasm instead of 21 in every run. The failing subtest was "A lone surrogate is replaced with U+FFFD". It now passes 21 of 23 on both.

## Lone surrogates

- emnapi's `napi_get_value_string_utf8` (`stringToUTF8` in `@emnapi/core`) treats every surrogate as the first half of a pair and combines it with the next code unit. V8 replaces a lone surrogate with U+FFFD. `"a\uD800bc"` reaches Rust as `a`, U+10062, `c`, and a lone surrogate at the end of a string becomes U+10000.
- The bytes stay valid UTF-8, so napi-rs's `String::from_utf8_unchecked` is still sound. Rust sees a wrong character and loses the code unit after it.
- @emnapi/core 2.0.0-beta.2, 1.11.3 (the latest stable release) and emnapi's main branch as of 2026-10-16 have the same code. The fix belongs in `stringToUTF8` and `lengthBytesUTF8` in emnapi's `packages/emnapi/src/string.ts`: combine only a high surrogate followed by a low one, and write U+FFFD otherwise.
- Until then, `src-js/native.ts` works around it. When the loader reports a target other than `native`, `binding` wraps every function of the loaded module so that string arguments go through `String.prototype.toWellFormed()`, which replaces lone surrogates with U+FFFD as V8 does. Strings inside arrays and plain objects are rewritten too, because several bindings take them there: `setCustomStates`, `effectSetKeyframes`, the sanitizer configs, `canvasSetFilter`, `webSocketConnect` and `webSocketUpgrade`. Typed arrays and `ArrayBuffer`s are passed unchanged.
- On native, `binding` is the loaded module itself, so native calls do not change. Native builds cannot keep lone surrogates either (`docs/design/boundary.md`, "Lone surrogates").

## Packaging

- `napi.targets` lists `wasm32-wasip1-threads`. `napi create-npm-dirs` wrote `napi/chamdom/npm/wasm32-wasi` for the package `@chamdom/binding-wasm32-wasi`, which depends on `@napi-rs/wasm-runtime` ~1.2.6 and `@emnapi/core` and `@emnapi/runtime` 2.0.0-beta.2.
- `napi prepublish` (@napi-rs/cli 3.10.8) adds the WASI package to the root `optionalDependencies` only when WASI is the only target or `napi.wasm.optionalDependency` asks for it. With the 7 native targets it is left out, so npm does not download the `.wasm` for every user. Users who need it install `@chamdom/binding-wasm32-wasi` themselves. The loader then falls back to it when no native binary loads.
- `.github/workflows/release-build.yml` has a `wasm32-wasip1-threads` row on `ubuntu-latest`. Besides `*.wasm`, the upload step takes the loader files that `napi build` writes next to it (`*.wasi*.cjs`, `*.wasi*.d.cts`, `*.wasi*-browser.js`, `wasi-worker*.mjs`), because `napi artifacts` copies them into `npm/wasm32-wasi` and fails without them.
- Offline rehearsal: built the `.wasm` the way the workflow does (`--no-js`), put it next to stand-in native binaries, and ran `napi artifacts` on a copy of the package. `npm/wasm32-wasi` received all six files its `package.json` lists, and the root `package.json` did not change. The workflow itself has not run on GitHub.
- The wasm build writes `browser.js`, `chamdom.wasi.cjs`, `chamdom.wasi.d.cts`, `chamdom.wasi-browser.js`, `wasi-worker.mjs`, `wasi-worker-browser.mjs` and the `.wasm` files into `napi/chamdom`. Git and oxfmt ignore them.

## Not supported

- The threadless `wasm32-wasip1` target. Its memory is not shared, so growing it detaches every view, and JS would have to re-create the views after each growth.

## Reproducing

```sh
rustup target add wasm32-wasip1-threads
cd napi/chamdom
pnpm exec napi build --platform --release --target wasm32-wasip1-threads --esm --js binding.js --dts binding.d.ts
pnpm build:js
NAPI_RS_FORCE_WASI=error node <script>
```
