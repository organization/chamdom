# JS/Rust boundary

## Context

A native addon pays a fixed cost on every call from JS into Rust. Measured elsewhere on Node 26.9: a Node-API call costs 34.1-35.8 ns, while the same call in plain JS costs 2.2-3.0 ns. Creating 100k JS objects from native code took 49.0 ms versus 2.7 ms in JS ([nodejs/node#45905](https://github.com/nodejs/node/issues/45905)).

DOM code makes many tiny calls (`firstChild`, `nextSibling`, `getAttribute`), so the boundary design decides whether chamdom can beat pure-JS DOMs.

## Variants

Variants measured in the M0 spike (`bench/spike/dom.ts` at commit 5769f7b; it now keeps only variant C). All of them share one Rust tree in `crates/chamdom/src/tree.rs`:

- B (calls): JS wrappers call Rust for every read and write.
- C (shared reads): node links live in Rust-owned pages that JS also reads as `Uint32Array` views, so `parentNode`, `firstChild`, `nextSibling`, and `nodeType` never call Rust. Writes call Rust with integer ids.
- D (shared reads, JS create): C, plus `createElement` writes the new node record into the shared pages from JS without calling Rust.

Node record layout: 8 `u32` fields per node (parent, first child, last child, previous sibling, next sibling, kind, name atom, child version) = 32 bytes. Pages start at 256 nodes and double; a page never moves, so JS views stay valid. A shared header holds the next free slot and the page count.

## Results

Node 26.11.1, Apple M5 Pro, mitata 1.0.34, average time per iteration:

| workload                                       | B calls   | C shared  | D JS create | linkedom 0.18.13 | happy-dom 21.0.3 | jsdom 30.1.3 |
| ---------------------------------------------- | --------- | --------- | ----------- | ---------------- | ---------------- | ------------ |
| `createElement` + `appendChild` x10000         | 2.56 ms   | 2.24 ms   | 1.93 ms     | 6.08 ms          | 12.96 ms         | 14.37 ms     |
| `firstChild`/`nextSibling` over 10000 children | 451.33 µs | 82.85 µs  | 125.68 µs   | 436.78 µs        | 8.32 ms          | 2.00 ms      |
| `setAttribute` x10000                          | 736.59 µs | 779.72 µs | 759.79 µs   | 543.37 µs        | 17.74 ms         | 3.65 ms      |
| `getAttribute` x10000                          | 768.34 µs | 790.77 µs | 927.38 µs   | 253.23 µs        | 1.72 ms          | 3.04 ms      |
| `textContent` of 1000 text children            | 6.39 µs   | 6.33 µs   | 6.37 µs     | 12.39 µs         | 6.38 µs          | 10.89 µs     |
| `insertBefore` into the middle x1000           | 78.27 µs  | 74.29 µs  | 79.44 µs    | 63.33 µs         | 3.35 ms          | 1.32 ms      |
| `removeChild` x10000                           | 949.35 µs | 505.12 µs | 490.11 µs   | 272.08 µs        | 83.02 ms         | 6.46 ms      |

## Memory

18000 nodes (6000 rows of `div > span > text`, `class` attribute on each `div`), built with the same DOM calls in every library, delta after forced GC, Node 26.11.1, three runs at commit 1e7570d. `heapUsed` and `external` were identical across runs; RSS varied.

| library   | heapUsed | external               | per node (heap + external) |
| --------- | -------- | ---------------------- | -------------------------- |
| chamdom   | 3.88 MB  | 1.23 MB (shared pages) | about 300 bytes            |
| linkedom  | 9.94 MB  | 0                      | about 580 bytes            |
| jsdom     | 24.2 MB  | 0                      | about 1.4 KB               |
| happy-dom | 75.1 MB  | 0                      | about 4.4 KB               |

Rust side tables (attribute lists, text data) are not visible to V8; RSS growth for chamdom was 9.8-11.0 MB.

The M0 spike (variant C) used 0.94 MB of heap and 0.99 MB of shared pages, about 112 bytes per node. Since then the node record has grown from 8 to 10 fields (40 bytes, adding `Data` and `OwnerDocument` in `crates/chamdom/src/tree.rs`), which accounts for the larger shared pages.

## Decision

- Use C as the base. Shared reads make traversal 5.4x faster than B and 5.3x faster than linkedom; with calls for reads (B), traversal is no faster than linkedom.
- Do not adopt D now. It is 16% faster than C on create + append but duplicates node allocation in JS. C already beats linkedom by 2.7x there. Revisit if real test suites show creation as a bottleneck.

## Gaps and follow-ups

C loses to linkedom on single small writes and on `getAttribute`; each costs one Node-API call plus string conversion:

- `insertBefore` 1.17x slower, `removeChild` 1.86x slower, `setAttribute` 1.43x slower, `getAttribute` 3.12x slower than linkedom.
- Fewer arguments per call: every call passes a store id plus node ids, and napi-rs converts each argument with a separate Node-API call. Try one node space per JS thread so the store argument disappears.
- Strings into Rust: napi-rs reads a `String` with two `napi_get_value_string_utf8` calls and a zero-filled buffer. Try a single call into a reused buffer, or `TextEncoder.encodeInto` into a shared buffer.
- Strings out of Rust: return ASCII values as Latin-1 strings, and add a JS-side attribute value cache invalidated by an attribute version kept in shared memory.
- Attribute names: JS maps names to atom ids with a `Map` lookup on every call; try remembering the last name per call site.

## Byte search threshold

`crates/chamdom/benches/escape.rs`, divan 0.1.21, median ns to collect all match positions:

| length | text memchr-n | text scalar | attribute memchr-n      | attribute scalar | whitespace memchr-n | whitespace scalar |
| ------ | ------------- | ----------- | ----------------------- | ---------------- | ------------------- | ----------------- |
| 4      | 2.33          | 2.11        | (not measured reliably) | 1.06             | 2.35                | 1.17              |
| 8      | 2.09          | 3.51        | 2.15                    | 3.51             | 2.62                | 2.13              |
| 16     | 1.88          | 8.88        | 1.88                    | 8.60             | 2.33                | 5.26              |
| 128    | 4.85          | 71.71       | 2.96                    | 69.42            | 13.68               | 42.41             |
| 1024   | 49.57         | 588.3       | 23.69                   | 583.1            | 115.0               | 323.9             |
| 16384  | 833           | 10410       | 382.5                   | 8832             | 2145                | 5207              |

- Decision: inputs shorter than 8 bytes use a scalar loop, longer inputs use memchr-n (`SIMD_MIN_LEN = 8` in `crates/chamdom/src/escape.rs`). Escaping follows the current HTML Standard: `&`, U+00A0, `<` and `>` in all modes, plus `"` in attribute mode.
- The attribute memchr-n run at 4 bytes reported 40.76 ns in two runs with only 100 iterations; it was the first benchmark in the run and the number is a measurement artifact.

## Page memory

- Pages are Rust-owned `Arc<[AtomicU32]>` exposed once per page as external ArrayBuffers (napi-rs `ArrayBuffer::from_external`); the finalizer holds an `Arc` clone, so memory outlives the ArrayBuffer. V8 reports these pages under external memory.
- This differs from the plan, which proposed JS-created ArrayBuffers. Rust-owned pages keep the core crate free of a page allocator abstraction, so non-JS users get the same tree. Runtimes that forbid external ArrayBuffers (Electron) would receive a copy; the binding detects this and throws instead of silently desynchronizing.

## Reproducing

```bash
pnpm install
pnpm build
cd bench && node boundary.ts && node memory.ts
cargo bench -p chamdom --bench escape
```
