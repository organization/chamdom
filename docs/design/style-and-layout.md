# Style and layout spike

## Context

- M0 step 5 of the plan: check that chamdom's node store can drive Stylo (Firefox's style engine, crate `stylo` 0.22.0, library name `style`) and taffy 0.15.0 before M2 builds CSS and layout for real.
- The spike lived in `spikes/style` at commit 5769f7b and used the core `Tree` from that commit unchanged, except for one new accessor `Tree::attributes`. It was removed when the M1 core replaced that `Tree`; M2 builds the Stylo integration inside `crates/chamdom`.

## What was built

- `document.rs`: wraps a `Tree` and adds a per-element record (local name, namespace, id and class atoms, attributes, Stylo element data, selector flags, dirty-descendants, and snapshot bits).
- `stylo.rs`: implements Stylo's `TNode`, `TDocument`, `TShadowRoot`, `NodeInfo`, `TElement`, and the `selectors::Element` trait, plus a sequential `DomTraversal`. About 70 methods. Shadow DOM, pseudo-elements, animations, and presentational hints are stubbed.
- `layout.rs`: implements taffy's low-level traits (`TraversePartialTree`, `LayoutPartialTree`, `CacheTree`, `LayoutContainingBlock`, `LayoutFlexboxContainer`, `LayoutBlockContainer`, `RoundTree`) directly over the tree. Styles come from `stylo_taffy::TaffyStyloStyle`, which wraps Stylo's `Arc<ComputedValues>` without copying.
- `main.rs`: builds `html > body > div#app > (div.a, div.b)`, applies a small user-agent sheet and an author sheet, then prints computed values and layout boxes. Author CSS:

```css
body {
  margin: 0;
  color: rgb(255, 0, 0);
}
#app {
  display: flex;
  width: 300px;
  height: 50px;
  padding: 5px;
}
.a {
  flex: 1;
}
.b {
  width: 100px;
}
div:has(> .b) {
  border-left: 2px solid;
}
```

## Results

Computed values read with `ComputedValues::computed_value_to_string`, boxes after taffy rounding, viewport 800x600:

| element   | display | width   | color            | border-left-width | x   | y   | w   | h   |
| --------- | ------- | ------- | ---------------- | ----------------- | --- | --- | --- | --- |
| `html`    | `block` | `auto`  | `rgb(0, 0, 0)`   | `0px`             | 0   | 0   | 800 | 60  |
| `body`    | `block` | `auto`  | `rgb(255, 0, 0)` | `0px`             | 0   | 0   | 800 | 60  |
| `div#app` | `flex`  | `300px` | `rgb(255, 0, 0)` | `2px`             | 0   | 0   | 312 | 60  |
| `div.a`   | `block` | `auto`  | `rgb(255, 0, 0)` | `0px`             | 7   | 5   | 200 | 50  |
| `div.b`   | `block` | `100px` | `rgb(255, 0, 0)` | `0px`             | 207 | 5   | 100 | 50  |

Inheritance, cascade order between the user-agent and author sheets, `:has()`, flex sizing, padding, and border match browser behavior: `#app` is 300 + 2 * 5 padding + 2 border = 312 wide and 50 + 10 = 60 tall; `.a` takes the remaining 200px.

## Cost

| item                                                                                 | value                                                       |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------- |
| clean release build of `stylo` (`cargo --timings`, Apple M5 Pro)                     | 40.5 s for the crate, 46.5 s wall clock for the whole spike |
| stripped release binary of the spike (Stylo, taffy, chamdom, std)                    | 4.03 MiB                                                    |
| current napi addon without Stylo                                                     | 0.37 MiB                                                    |
| style pass, release, 5 elements, including `Stylist` creation and stylesheet parsing | 0.13-0.75 ms over runs (first run slowest)                  |
| layout pass, release                                                                 | 0.02-0.08 ms                                                |

## Findings

- Stylo requires a pointer-sized element handle. Its style sharing cache asserts that `size_of::<SharingCache<E>>()` equals the size of an internal pointer-sized layout. The first spike used a (document reference, node id) pair (16 bytes), causing a runtime assertion failure. The fix: each styled element gets a record storing its node id and a pointer back to the document, and the `TElement` handle is a reference to that record (8 bytes). `TNode` remains a (document, id) pair. Blitz uses `&Node` for the same reason.
- Because records point back to the document, the document must not move; the spike returns `Pin<Box<Document>>`.
- `update_animations` and `needs_transitions_update` are Gecko-only and must not be implemented in the Servo build.
- `stylo_taffy` 0.3.0-beta.4 fails to compile against taffy 0.15.0 unless its `floats` feature is enabled, because taffy enables float layout by default.
- `:has()` requires `style_config::set_pref!("layout.css.has-selector.enabled", true)` before the `Stylist` is created. Without it the spike's `div:has(> .b)` rule did not apply.
- taffy reads Stylo styles through `TaffyStyloStyle` without a conversion step.

## Next steps

- Move the per-element style record into the core crate and allocate it only when styles are first requested.
- Record attribute and state snapshots so that restyles touch only affected elements.
- Build a CSS box tree (`display: none`, `display: contents`, anonymous boxes, `::before`, and `::after`) instead of laying out DOM elements directly, and lay out inline content with Parley.
- Keep parallel traversal off by default and measure it with large documents.
