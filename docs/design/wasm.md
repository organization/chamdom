# WASM fallback

## Context

The plan lists a WASM fallback for hosts that cannot load a native addon. napi-rs can build an addon for `wasm32-wasip1-threads`. Its generated loader falls back to the `.wasm` when no native binary loads, and `NAPI_RS_FORCE_WASI` forces it.

## What was tried

Tested on 2026-10-28 on macOS arm64 with Node 26.11.1, Rust 1.99.1 and @napi-rs/cli 3.10.8:

- `rustup target add wasm32-wasip1-threads`.
- Added `emnapi`, `@emnapi/core` and `@emnapi/runtime` 2.0.0-beta.2 and `@napi-rs/wasm-runtime` 1.2.6 as devDependencies of `napi/chamdom`. The CLI reads the `emnapi` package to find its link archives and requires the three emnapi packages to have the same version.
- `napi build --platform --release --target wasm32-wasip1-threads --esm --js binding.js --dts binding.d.ts`.
- No WASI SDK was installed. Nothing in the dependency tree needs a C compiler (there is no `cc` crate), so `rust-lld` links the module.

## Results

- Build: a clean build compiles and links in about 1m 36s. The release `chamdom.wasm32-wasi.wasm` is 7.6 MB. The CLI also writes `chamdom.wasi.cjs`, `chamdom.wasi-browser.js`, `wasi-worker.mjs` and `wasi-worker-browser.mjs`.
- Stylo: builds. It depends on rayon, but chamdom computes styles without the parallel traversal (`crates/chamdom/src/styling.rs`), so no style thread pool starts. Calling the raw binding (`parseHtml`, `querySelectorAll`, `computedValue`, `layoutClientRects`) on the `.wasm` returns the same values as the native addon: `rgb(255, 0, 0)`, a 50x20 box at (8, 8), and the same text line boxes.
- Fonts: no issue. Only the bundled Ahem font is registered (`include_bytes!`) and system fonts are off, so nothing touches the file system or system font APIs.
- Threads: the threaded target builds and loads. Node prints `ExperimentalWarning: WASI is an experimental feature`. Nothing in chamdom spawns threads today.
- The JS layer does not work: `createWindow()` throws `TypeError: Cannot read properties of undefined (reading '15')` in `read()` in `dist/native.js`, called from `kindOf` in `impl/tree.js`.

## Why it does not work yet

- The boundary (`docs/design/boundary.md`, variant C) keeps node records and a header of counters in Rust-owned pages. Rust hands each page to JS once with `ArrayBuffer::from_external` (`share()` in `napi/chamdom/src/lib.rs`). JS then reads `parentNode`, `firstChild`, `nextSibling`, `nodeType`, the page count and the tree version from `Uint32Array` views without calling Rust, and bumps the attribute version in the header itself.
- Under emnapi, `napi_create_external_arraybuffer` returns `napi_ok`, but the `ArrayBuffer` is a copy of the bytes at that moment, not a view of wasm memory. A header view taken before creating a document and 300 elements still read `[0,0,0,0,0,0]` afterwards, while a fresh `header()` read `[2,0,0,0,0,0]`. On the native addon the old view followed the change.
- `share()` compares `buffer.as_ptr()` with the source pointer to detect a copying runtime, but napi-rs returns the source pointer on the emnapi path. The check passes, JS keeps a page count of 0, and `read()` indexes a page it never loaded.

## Decision

- Do not add `wasm32-wasip1-threads` to `napi.targets` yet. Publishing it would ship a `chamdom-wasm32-wasi` package that fails in `createWindow()`, and the generated loader would pick it whenever the native binary is missing, so users would see this crash instead of the loader's missing-binding error.
- Keep the emnapi devDependencies out of the repo until the target is enabled.

## What a fix needs

- On `target_family = "wasm"`, hand pages to JS as views of wasm linear memory instead of external `ArrayBuffer`s. emnapi exports `emnapi_create_memory_view(env, type, external_data, byte_length, finalize_cb, hint, result)` for this. napi-sys does not bind it, so it needs an `extern "C"` declaration.
- On `wasm32-wasip1-threads` the memory is a `SharedArrayBuffer`. Growing it does not detach existing views, and pages never move, so the views stay valid. On the threadless `wasm32-wasip1` target growth detaches every view, so JS would have to re-create views after growth.
- Replace the pointer check in `share()` on wasm, because it cannot see emnapi's copy.
- napi-rs keeps the threaded heap below 2 GiB.
- Once JS works, run the CI WPT subset once with `NAPI_RS_FORCE_WASI=error`.

## Reproducing

Run the steps above, then run a script with `NAPI_RS_FORCE_WASI=error node <script>` to force the `.wasm`.
